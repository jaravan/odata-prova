// Builds the Express app: one model, one store, and a V2 and/or V4 service on top of it.
import express from "express";
import type { ErrorRequestHandler, Express, Request, Response } from "express";
import fs from "node:fs";
import path from "node:path";
import { parseMetadata } from "./metadata.ts";
import {
  catalogAnnotations,
  catalogName,
  checkTargets,
  describeFiles,
  readModelXml,
} from "./annotation-files.ts";
import { emitV2 } from "./emit-v2.ts";
import { emitV4 } from "./emit-v4.ts";
import { Store } from "./store.ts";
import { ODataService } from "./service.ts";
import { Queue } from "./queue.ts";
import {
  open,
  sharedTurn,
  LostError,
  type Persistence,
} from "./persistence.ts";
import { SqlitePersistence } from "./sqlite.ts";
import { PostgresPersistence, isPostgresUrl } from "./postgres.ts";
import type { Protocol, Rules } from "./protocol.ts";
import { configError, loadConfig, type Config } from "./config.ts";
import { resolveMockRules, suggest } from "./mock-rules.ts";
import { liveRules } from "./live-rules.ts";
import { liveHandlers } from "./live-handlers.ts";
import type { Model, ODataResponse } from "./model.ts";
import { createBatchHandler } from "./batch.ts";
import { responseText } from "./work.ts";
import { ETAG_MODES } from "./etag.ts";
import type { ETagMode } from "./etag.ts";
import { JOIN_MODES } from "./navigations.ts";
import type { JoinMode } from "./navigations.ts";
import { HttpError, decodeUrl, serviceUrlPath } from "./query.ts";
import { keepLongNumbers } from "./types.ts";
import v2 from "./protocols/v2.ts";
import v4 from "./protocols/v4.ts";
import { loadHandlers, type Handlers } from "./handlers.ts";
import { ruleMessages } from "./messages.ts";

const protocols: Record<"v2" | "v4", Protocol> = { v2, v4 };

// MODEL_DIR is either a model folder (it has a metadata.xml) or a folder holding exactly
// one model folder. Kubernetes uses the second form: the model image decides the name.
function findModelDir(dir: string): string {
  if (fs.existsSync(path.join(dir, "metadata.xml")) || !fs.existsSync(dir))
    return dir;
  const models = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter(
      (d) =>
        d.isDirectory() &&
        fs.existsSync(path.join(dir, d.name, "metadata.xml")),
    )
    .map((d) => d.name)
    .sort(); // listing order depends on the filesystem
  if (models.length === 1) return path.join(dir, models[0]);
  throw Object.assign(
    new Error(
      models.length
        ? `${dir} holds ${models.length} models (${models.join(", ")}): point MODEL_DIR at one of them`
        : `${dir} has no metadata.xml and no model folder`,
    ),
    { code: "ENOMODEL" }, // a plain message at startup, not a stack trace
  );
}

// What an operation's rule may hold
const RULE_KEYS = ["set", "message", "delay", "fail"];
// The longest delay a rule may ask for: past it, a client or a test would have given up
const MAX_DELAY = 60_000;

function ruleDelay(written: unknown, where: string): number {
  if (
    typeof written !== "number" ||
    !Number.isInteger(written) ||
    written < 0 ||
    written > MAX_DELAY
  )
    throw configError(
      `${where}: a delay is a whole number of milliseconds, from 0 to ${MAX_DELAY}`,
    );
  return written;
}

// "fail": { "status": 503, "message": "...", "every": 3 } answers that status instead of
// running the operation, on every 3rd call (every call without every)
function ruleFail(
  written: unknown,
  where: string,
  name: string,
): { status: number; message: string; every: number } {
  const shape = `${where}: a fail is { "status": 503, "message": "...", "every": 3 }, with a status from 400 to 599`;
  if (!written || typeof written !== "object" || Array.isArray(written))
    throw configError(shape);
  const { status, message, every, ...others } = written as Record<
    string,
    unknown
  >;
  const extra = Object.keys(others)[0];
  if (extra)
    throw configError(`${where}.${extra}: ${shape.slice(where.length + 2)}`);
  if (
    typeof status !== "number" ||
    !Number.isInteger(status) ||
    status < 400 ||
    status > 599
  )
    throw configError(`${where}.status: a status is a number from 400 to 599`);
  if (message !== undefined && (typeof message !== "string" || !message))
    throw configError(`${where}.message: a message is a text`);
  if (
    every !== undefined &&
    (typeof every !== "number" || !Number.isInteger(every) || every < 1)
  )
    throw configError(
      `${where}.every: every is a whole number of calls, from 1`,
    );
  return {
    status,
    message: message ?? `${name} failed, as its rule in config.json says`,
    every: every ?? 1,
  };
}

// config.json's operations (see config.ts): { "<Name>": { "set": { "<Prop>": value } } } sets
// properties on the entity an operation acts on (Approve sets Status to Approved), and
// "message": { "success": "Approved" } answers with messages (see messages.ts), and
// "delay": 2000 sends the answer that many milliseconds later (see callOperation), and
// "fail": { "status": 503 } answers an error instead of running it (see ruleFail).
// Validated at startup, so a typo fails there instead of never applying.
function operationRules(model: Model, config: Config): Rules {
  const rules: Rules = {};
  const views = Object.values(model.operationViews);
  for (const [name, { file, ...rule }] of Object.entries(config.operations)) {
    const where = `${file}: operations.${name}`;
    for (const key of Object.keys(rule))
      if (!RULE_KEYS.includes(key))
        throw configError(
          `${where}.${key}: a rule has ${RULE_KEYS.slice(0, -1).join(", ")} and ${RULE_KEYS.at(-1)}`,
        );
    const ops = views
      .flatMap((v) => [...v.bound, ...Object.values(v.imports)])
      .filter((op) => op.name === name);
    if (!ops.length)
      throw configError(
        `${where}: the model has no operation of that name.${suggest(
          name,
          views.flatMap((v) =>
            [...v.bound, ...Object.values(v.imports)].map((op) => op.name),
          ),
        )}`,
      );
    rules[name] = {
      set: rule.set,
      ...(rule.message !== undefined && {
        messages: ruleMessages(rule.message, `${where}.message`),
      }),
      ...(rule.delay !== undefined && {
        delay: ruleDelay(rule.delay, `${where}.delay`),
      }),
      ...(rule.fail !== undefined && {
        fail: ruleFail(rule.fail, `${where}.fail`, name),
      }),
    };
    if (!rule.set) continue;
    // The entity type the operation acts on, from whichever protocol has it
    const type = ops
      .map((op) => op.binding?.entityType || op.bindsTo?.type)
      .find(Boolean);
    if (!type)
      throw configError(
        `${where}: no operation of that name acts on an entity, which set changes`,
      );
    for (const prop of Object.keys(rule.set || {}))
      if (!type.properties[prop])
        throw configError(
          `${file}: operations.${name}.set: ${type.name} has no property ${prop}`,
        );
      else if (type.keys.includes(prop))
        throw configError(
          `${file}: operations.${name}.set: ${prop} is a key of ${type.name}, which an operation can't change`,
        );
  }
  return rules;
}

// The method a request stands for. HEAD is GET without a body (Node drops the body itself):
// UI5 sends HEAD to the service root, e.g. to fetch a CSRF token. A POST with X-HTTP-Method
// is that method, sent by a client that can't send it as it is: UI5's V2 model does so for
// a MERGE outside a $batch.
function requestMethod(req: Request): string {
  if (req.method === "HEAD") return "GET";
  const tunnelled = req.get("x-http-method")?.trim().toUpperCase();
  return req.method === "POST" && tunnelled && TUNNELLED.has(tunnelled)
    ? tunnelled
    : req.method;
}

// A path no request can reach, or that takes another's requests, would only show as 404s
function checkServicePaths(
  v2Path: string | undefined,
  v4Path: string | undefined,
): void {
  const paths = [v2Path, v4Path].filter(Boolean) as string[];
  for (const p of paths)
    if (!p.startsWith("/"))
      throw configError(`A service path starts with /, got ${p}`);
  if (paths.length < 2) return;
  const [v2, v4] = paths.map((p) => p.replace(/\/+$/, ""));
  if (v2 === v4)
    throw configError(`V2 and V4 can't have the same path, ${v2Path}`);
  if (v2.startsWith(`${v4}/`) || v4.startsWith(`${v2}/`))
    throw configError(
      `One service path can't be inside the other: ${v2Path} and ${v4Path}`,
    );
}

// A service path as a request may write it: an escape's hex digits come in either case
function pathPattern(servicePath: string): string {
  return escapeRegex(servicePath).replace(/%[0-9A-F]{2}/g, (escape) =>
    [...escape]
      .map((c) => (c.toLowerCase() === c ? c : `[${c}${c.toLowerCase()}]`))
      .join(""),
  );
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// The methods X-HTTP-Method can stand for (see requestMethod)
const TUNNELLED = new Set(["PUT", "PATCH", "MERGE", "DELETE"]);

export interface AppOptions {
  // The folder with metadata.xml, and data/, annotations/ and config.json if any
  modelDir: string;
  // Where each protocol is served; a falsy path disables it
  v2Path?: string;
  v4Path?: string;
  log?: (message: string) => void;
  // Rows to generate for each entity set without a seed file (0, the default: none)
  mockRows?: number;
  // How strictly If-Match is checked (see etag.ts): lenient, the default, strict or off
  etags?: ETagMode;
  // How a navigation without a ReferentialConstraint is joined (see navigations.ts): guess,
  // the default, or strict
  joins?: JoinMode;
  // The most rows a collection's response holds, with a next link to the rest (server-driven
  // paging, see service.ts); 0, the default: every row
  pageSize?: number;
  // Where the data is kept, so writes survive a restart: a SQLite file (created if there's
  // none), or a postgres:// URL (see postgres.ts); none: in memory only
  persist?: string;
  // With persist: replace what was saved with the seed data, rather than load it
  persistReset?: boolean;
  // Whose rows they are in a database persist names, which other services may use too: the
  // model folder's name, by default
  serviceName?: string;
  // What saves each commit, instead of persist's file (see persistence.ts): for the tests
  persistence?: Persistence;
  // Watch config.json and the files it extends: changed operation rules apply from the next
  // request on, and changed mock rules generate the rows again, only without persistence
  // (see live-rules.ts)
  watchRules?: boolean;
  // Watch handlers.js (or handlers.mjs), and run the new handlers when it changes (see
  // live-handlers.ts)
  watchHandlers?: boolean;
}

function createApp({
  modelDir,
  v2Path,
  v4Path,
  log = console.log,
  mockRows = 0,
  etags = "lenient",
  joins = "guess",
  pageSize = 0,
  persist,
  persistReset = false,
  serviceName = path.basename(path.resolve(modelDir)),
  persistence = !persist
    ? undefined
    : isPostgresUrl(persist)
      ? new PostgresPersistence(persist, serviceName)
      : new SqlitePersistence(persist),
  watchRules = false,
  watchHandlers = false,
}: AppOptions): {
  app: Express;
  model: Model;
  store: Store;
  services: ODataService[];
  // Settles once requests can be answered: rejected when the saved state couldn't be loaded
  ready: Promise<void>;
  close: () => Promise<void>;
  // With watchRules: reads the mock rules again, as a change to config.json does
  reloadRules?: () => Promise<void>;
  // With watchHandlers: imports the handlers again, as a change to handlers.js does
  reloadHandlers?: () => Promise<void>;
} {
  // Read input metadata file, with the annotation files merged in (see annotation-files.ts)
  const { xml: metadataXml, files: annotationFiles } = readModelXml(modelDir);

  // Parse metadata file info
  const model = parseMetadata(metadataXml, { joins });
  model.warnings.push(...checkTargets(model, annotationFiles));

  log(
    `Model ${modelDir} (OData V${model.sourceVersion} document): ${Object.keys(model.entitySets).length} entity sets`,
  );
  for (const line of describeFiles(annotationFiles)) log(`  ${line}`);
  for (const warning of model.warnings) log(`  ${warning}`);
  const drafts = Object.values(model.entitySets).filter((es) => es.draft);
  if (drafts.length)
    log(
      `  draft-enabled: ${drafts.map((es) => (es.draft?.root ? `${es.name} (root)` : es.name)).join(", ")}`,
    );
  const config = loadConfig(modelDir);
  const rules = operationRules(model, config);
  // Checked at startup, a mistake stopping it with how to fix it
  const mockRules = resolveMockRules(model, config.mock, mockRows);

  // Instantiate storage
  const store = new Store(model, modelDir, log, { mockRows, mockRules });

  // Whichever flavour the model was written in is served verbatim on that protocol's
  // $metadata; the other one is generated from the model.
  const metadata = {
    v2: model.sourceVersion === "2.0" ? metadataXml : emitV2(model),
    v4: model.sourceVersion === "4.0" ? metadataXml : emitV4(model),
  };

  // The model's code for its operations (see handlers.ts): loaded before the first request,
  // into the object the services share
  const handlers: Handlers = {};
  const handlersLoaded = loadHandlers(modelDir, model, log).then((loaded) => {
    Object.assign(handlers, loaded);
  });
  // One queue for every service on the store (see queue.ts). With persistence, the saved state
  // replaces the seeded one first, or the seeded one is saved: requests wait for that, and for
  // the handlers.
  const ready = Promise.all([
    persistence
      ? open(persistence, store, log, { reset: persistReset })
      : undefined,
    handlersLoaded,
  ]).then(() => undefined);
  // A backend several servers share catches the store up with what the others saved, first
  const shared = persistence?.since ? persistence : undefined;
  // Set when the saved state is gone (see LostError): /healthz fails from then on, for a
  // liveness probe to restart the server
  let lost: Error | undefined;
  const queue = new Queue(
    ready,
    shared &&
      (async (task, writes) => {
        try {
          return await sharedTurn(shared, store, task, writes);
        } catch (e) {
          if (e instanceof LostError) lost = e;
          throw e;
        }
      }),
  );
  checkServicePaths(v2Path, v4Path);
  const services: ODataService[] = [];
  for (const [name, servicePath] of [
    ["v2", v2Path],
    ["v4", v4Path],
  ] as const) {
    if (!servicePath) continue;
    services.push(
      new ODataService({
        model,
        store,
        protocol: protocols[name],
        servicePath: serviceUrlPath(servicePath.replace(/\/+$/, "")),
        metadataXml: metadata[name],
        log,
        rules,
        etags,
        pageSize,
        queue,
        persistence,
        handlers,
      }),
    );
  }

  const live = watchRules
    ? liveRules({
        modelDir,
        model,
        store,
        queue,
        services,
        mockRows,
        rules: mockRules,
        regenerate: !persistence && mockRows > 0,
        operations: {
          rules,
          read: (changed) => operationRules(model, changed),
        },
        log,
      })
    : undefined;

  const liveCode = watchHandlers
    ? liveHandlers({ modelDir, model, handlers, queue, log })
    : undefined;

  const app = express();
  app.disable("x-powered-by");

  // Allow calling the service from a locally-served UI5 app during development.
  app.use((req, res, next) => {
    res.header("Access-Control-Allow-Origin", "*");
    res.header(
      "Access-Control-Allow-Methods",
      "GET,HEAD,POST,PUT,MERGE,PATCH,DELETE,OPTIONS",
    );
    // Whatever headers the preflight asks for: clients send their own (UI5's V2 model sends
    // sap-cancel-on-close, sap-contextid-accept and MaxDataServiceVersion), and a refused
    // one fails the request
    res.header(
      "Access-Control-Allow-Headers",
      req.headers["access-control-request-headers"] ||
        "Content-Type,Accept,X-Requested-With,X-CSRF-Token,OData-Version,OData-MaxVersion,Prefer,If-Match,Content-ID",
    );
    res.vary("Access-Control-Request-Headers");
    res.header(
      "Access-Control-Expose-Headers",
      "X-CSRF-Token,OData-Version,DataServiceVersion,Location,Preference-Applied,ETag",
    );
    if (req.method === "OPTIONS") return res.sendStatus(204);
    next();
  });

  // UI5 fetches a CSRF token before write requests; a fixed dummy token is enough for a mock.
  app.use((req, res, next) => {
    if (req.headers["x-csrf-token"] === "Fetch")
      res.header("X-CSRF-Token", "mock-csrf-token");
    next();
  });

  app.get("/healthz", (req, res) =>
    lost ? res.status(503).send(lost.message) : res.status(200).send("ok"),
  );

  // A V2 app's manifest.json may name an annotation file in SAP's catalog service (a VAN):
  // answered here, so the app's request doesn't fail (see catalogAnnotations). Logged once
  // per file, saying where the answer came from.
  const catalogLogged = new Set<string>();
  app.get(
    /^\/sap\/opu\/odata\/iwfnd\/catalogservice;v=2\//i,
    (req, res, next) => {
      const name = catalogName(decodeUrl(req.path));
      if (name === undefined) return next();
      const { xml, file } = catalogAnnotations(
        name,
        annotationFiles,
        metadata.v2,
      );
      if (!catalogLogged.has(name.toLowerCase())) {
        catalogLogged.add(name.toLowerCase());
        log(
          file
            ? `catalog service: annotation file ${name} served from annotations/${file}`
            : `catalog service: no annotations/${name}.xml, annotation file ${name} served with the annotations of the V2 $metadata`,
        );
      }
      res.status(200).setHeader("Content-Type", "application/xml");
      res.end(xml);
    },
  );

  app.get("/", (req, res) =>
    res.json({
      model: path.basename(modelDir),
      services: services.map((s) => ({
        odataVersion: s.protocol.version,
        root: `${s.servicePath}/`,
      })),
    }),
  );

  // $batch bodies are multipart and must stay raw; everything else is JSON.
  for (const service of services) {
    app.post(
      new RegExp(`^${pathPattern(service.servicePath)}/(?:\\$|%24)batch$`),
      express.raw({ type: () => true, limit: "10mb" }),
      createBatchHandler(service),
    );
  }

  // The body parser gives {} for a request with no body, which a PUT would take for "every
  // property empty". verify sees the bytes it read.
  const sentBody = new WeakSet<object>();
  app.use(
    express.json({
      type: ["application/json", "text/plain"],
      limit: "10mb",
      reviver: keepLongNumbers,
      verify: (req, _res, bytes) => {
        if (bytes.length) sentBody.add(req);
      },
    }),
    (req, res, next) => {
      if (!sentBody.has(req)) req.body = undefined;
      next();
    },
  );

  function sendResult(
    res: Response,
    protocol: Protocol,
    result: ODataResponse,
  ) {
    res.set(protocol.headers);
    if (result.headers) res.set(result.headers);
    if (result.status === 204 || result.body === undefined)
      return res.status(result.status).send();
    // setHeader + end rather than res.type()/res.send(): express would lowercase the
    // parameters and append a charset, and UI5 looks for IEEE754Compatible=true in the
    // response Content-Type as is.
    const body =
      typeof result.body === "string" || result.body instanceof Uint8Array
        ? result.body
        : responseText(result.body);
    res
      .status(result.status)
      .setHeader("Content-Type", result.contentType || "application/json");
    return res.end(body);
  }

  // Express treats "$", "(" and ")" specially in string patterns, so match on a prefix
  // regex and let the service parse the rest of the path itself.
  for (const service of services) {
    app.all(
      new RegExp(`^${pathPattern(service.servicePath)}(/|$)`),
      async (req, res) => {
        sendResult(
          res,
          service.protocol,
          await service.dispatch(
            requestMethod(req),
            decodeUrl(req.path),
            req.query,
            req.body,
            req.headers,
            () => req.socket.destroyed,
          ),
        );
      },
    );
  }

  // Errors raised before the service sees the request: a malformed URL, a body that is not
  // JSON or is too large (express.json sets the status), or a bug. Answered in the error
  // format of the service the request was for, instead of Express's HTML page with a
  // stack trace.
  // err: an HttpError, or an Error from Express or body-parser, which sets status and
  // expose (true for a client error)
  const onError: ErrorRequestHandler = (
    err: Error & { status?: number; expose?: boolean },
    req,
    res,
    next,
  ) => {
    if (res.headersSent) return next(err);
    // JSON too deep for the parser: the stack's end is no business of the client's
    if (/call stack/i.test(err.message))
      Object.assign(err, {
        status: 400,
        expose: true,
        message: "The request is nested too deeply",
      });
    const status = err instanceof HttpError || err.expose ? err.status : 500;
    if (status === 500) console.error(err);
    const service =
      services.find((s) =>
        new RegExp(`^${pathPattern(s.servicePath)}(/|$)`).test(req.path),
      ) || services[0];
    const protocol = service?.protocol || protocols.v4;
    const code = err instanceof HttpError ? err.code : undefined;
    sendResult(res, protocol, protocol.error(status ?? 500, err.message, code));
  };
  app.use(onError);

  // Once every request so far has been answered and saved: closes persistence
  async function close(): Promise<void> {
    live?.close();
    liveCode?.close();
    await queue.idle();
    await persistence?.close();
  }

  return {
    app,
    model,
    store,
    services,
    ready,
    close,
    reloadRules: live?.reload,
    reloadHandlers: liveCode?.reload,
  };
}

export type { ETagMode, JoinMode };
export { createApp, findModelDir, ETAG_MODES, JOIN_MODES };
