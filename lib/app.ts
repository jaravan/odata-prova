// Builds the Express app: one model, one store, and a V2 and/or V4 service on top of it.
import express from "express";
import type { ErrorRequestHandler, Express, Response } from "express";
import fs from "node:fs";
import path from "node:path";
import { catalogAnnotations, catalogName } from "./annotation-files.ts";
import type { Store } from "./store.ts";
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
import type { Protocol } from "./protocol.ts";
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
import { operationRules } from "./operation-rules.ts";
import {
  checkServicePaths,
  loadModel,
  methodOf,
  pathPattern,
  protocols,
} from "./load-model.ts";
import { keepLongNumbers } from "./types.ts";
import { loadHandlers, type Handlers } from "./handlers.ts";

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
  const { model, store, rules, mockRules, metadata, annotationFiles } =
    loadModel({ modelDir, joins, mockRows, log });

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
            methodOf(req.method, req.get("x-http-method")),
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
