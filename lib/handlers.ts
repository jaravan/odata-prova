// Operation handlers: a model folder's handlers.js (or handlers.mjs), JavaScript that runs an
// action or function instead of the neutral answer (see callOperation in operations.ts):
//
//   export default {
//     operations: {
//       async ApprovePurchaseOrder({ entity, params, fail }) {
//         if (entity.Status === "Approved") fail(409, "Already approved");
//       },
//     },
//   };
//
// Loaded once at startup, before the first request (see ready in app.ts). A handler gets the
// same input on V2 and V4, and its changes are undone with the request's when it fails.

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { configError } from "./config.ts";
import { suggest } from "./mock-rules.ts";
import { HttpError } from "./query.ts";
import { propToInternal } from "./types.ts";
import { checkProperty } from "./writes.ts";
import { handlerData, type Data } from "./handlers-db.ts";
import {
  errorFrom,
  messageCollector,
  withMessages,
  type Message,
  type Messages,
} from "./messages.ts";
import type {
  Model,
  ODataResponse,
  Operation,
  PropertyValue,
  QueryNode,
  ResponseOptions,
  Row,
} from "./model.ts";
import type { ODataService } from "./service.ts";
import type { Binding } from "./operations.ts";

// The names the file may have, in the model folder
const FILES = ["handlers.js", "handlers.mjs"];
// The longest a handler may run, in ms: every other request waits for it (see queue.ts). The
// tests shorten it (see setHandlerTimeout).
let timeoutMs = 10_000;
function setHandlerTimeout(ms: number): void {
  timeoutMs = ms;
}

// What a handler gets. entity is a copy of the entity it's called on: changing it changes no
// data. params are its parameters, the same on V2 and V4 (without a V2 import's key
// parameters, which name entity). fail answers with an error status instead. msg adds a
// message for the user, sent with the answer (see messages.ts).
interface HandlerInput {
  operation: string;
  entity?: Row;
  params: Record<string, PropertyValue>;
  // The model's entity sets, to read and change (see handlers-db.ts)
  db: Data;
  fail(status: number, message: string): never;
  msg: Messages;
}
type Handler = (input: HandlerInput) => unknown;
type Handlers = Record<string, Handler>;

// The model folder's handlers file, if it has one
function handlersFile(modelDir: string): string | undefined {
  const found = FILES.map((name) => path.join(modelDir, name)).filter((file) =>
    fs.existsSync(file),
  );
  if (found.length > 1)
    throw configError(
      `${modelDir}: has both ${FILES.join(" and ")}: keep one of them`,
    );
  return found[0];
}

// Every operation's name, as either protocol serves it
function operationNames(model: Model): Set<string> {
  return new Set(
    Object.values(model.operationViews).flatMap((view) =>
      [...view.bound, ...Object.values(view.imports)].map((op) => op.name),
    ),
  );
}

// The draft actions' names (draftEdit, draftActivate, ...): the server runs those itself
function draftActionNames(model: Model): Set<string> {
  return new Set(
    Object.values(model.entitySets).flatMap((es) =>
      Object.values(es.draft?.actions ?? {})
        .filter((ref): ref is string => !!ref)
        .map((ref) => ref.split(/[/.]/).pop()!),
    ),
  );
}

// How many times a handlers file has been imported: a reload imports it under a new URL, as
// Node keeps a module it has imported under its URL for good (see live-handlers.ts)
let imports = 0;

// The model folder's handlers, checked: each is a function, named after an operation of the
// model. A mistake stops the start, as one in config.json does. None without the file.
async function loadHandlers(
  modelDir: string,
  model: Model,
  log: (message: string) => void,
): Promise<Handlers> {
  const file = handlersFile(modelDir);
  if (!file) return {};
  let loaded: { default?: { operations?: unknown } };
  try {
    const url = `${pathToFileURL(file).href}${imports++ ? `?reload=${imports}` : ""}`;
    loaded = (await import(url)) as typeof loaded;
  } catch (e) {
    throw configError(`${file}: ${(e as Error).message}`, { cause: e });
  }
  const operations = loaded.default?.operations;
  if (!operations || typeof operations !== "object")
    throw configError(
      `${file}: has no operations: write export default { operations: { <Name>(input) { ... } } }`,
    );
  const names = operationNames(model);
  const drafts = draftActionNames(model);
  for (const [name, handler] of Object.entries(operations)) {
    if (typeof handler !== "function")
      throw configError(`${file}: operations.${name} isn't a function`);
    if (drafts.has(name))
      throw configError(
        `${file}: operations.${name} is a draft action, which the server runs itself`,
      );
    if (!names.has(name))
      throw configError(
        `${file}: operations.${name}: the model has no operation of that name.${suggest(name, [...names])}`,
      );
  }
  const list = Object.keys(operations);
  log(
    `  ${path.basename(file)}: ${list.length} ${list.length === 1 ? "operation" : "operations"} (${list.join(", ")})`,
  );
  return operations as Handlers;
}

// fail(status, message): stops the handler, and the request answers with that status
function fail(status: number, message: string): never {
  if (!Number.isInteger(status) || status < 400 || status > 599)
    throw new Error(
      `fail(${status}, ...): the status is an error's, 400 to 599`,
    );
  throw new HttpError(status, message);
}

// Runs an operation's handler, and answers with what it returns: nothing, the answer the
// operation has without one (fallback); an entity or a list of them, those entities as the
// store holds them; anything else, that value, as the return type has it. A wrong one is the
// handler's mistake: a 500 that says what's wrong.
async function runHandler(
  svc: ODataService,
  op: Operation,
  handler: Handler,
  binding: Binding | undefined,
  params: Record<string, PropertyValue>,
  // The rule's messages, which the handler's follow
  first: readonly Message[],
  q: QueryNode,
  opts: ResponseOptions,
  fallback: () => ODataResponse,
  resultSet: (type: NonNullable<Operation["returnType"]>) => {
    setName: string;
    rows: readonly Row[];
  },
): Promise<ODataResponse> {
  // db works while the request runs: not after it has answered, which a handler still
  // running after a timeout would otherwise change data outside of
  let open = true;
  const messages = messageCollector(first);
  const input: HandlerInput = {
    operation: op.name,
    entity: binding?.row && structuredClone(binding.row),
    params: { ...params },
    db: handlerData(svc, () => open),
    fail,
    msg: messages.msg,
  };
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new HttpError(
            504,
            `${op.name}'s handler didn't finish in ${timeoutMs / 1000} s`,
          ),
        ),
      timeoutMs,
    );
  });
  const running = Promise.resolve().then(() => handler(input));
  // A handler that fails after its request has answered (after a timeout) has no one to
  // tell but the log: unawaited, its failure would stop the server
  running.catch((e: unknown) => {
    if (!open)
      svc.log(
        `${op.name}'s handler, after its request answered: ${(e as Error)?.message ?? String(e)}`,
      );
  });
  let result: unknown;
  try {
    result = await Promise.race([running, timeout]);
  } catch (e) {
    // fail's error, or the timeout's: with the messages added so far. Any other error is a
    // mistake in the handler, a 500 whose messages don't matter.
    if (e instanceof HttpError && !e.details && messages.list.length)
      e.details = [...messages.list];
    throw e;
  } finally {
    clearTimeout(timer);
    open = false;
  }
  // An error message fails the request, as fail does: its changes are undone
  const failed = errorFrom(messages.list);
  if (failed) throw failed;
  return withMessages(
    answer(svc, op, result, q, opts, fallback, resultSet),
    svc.protocol.version,
    messages.list,
  );
}

// The answer for what a handler returned (see runHandler)
function answer(
  svc: ODataService,
  op: Operation,
  result: unknown,
  q: QueryNode,
  opts: ResponseOptions,
  fallback: () => ODataResponse,
  resultSet: (type: NonNullable<Operation["returnType"]>) => {
    setName: string;
    rows: readonly Row[];
  },
): ODataResponse {
  if (result === undefined) return fallback();

  const rt = op.returnType;
  const wrong = (what: string) =>
    new Error(`${op.name}'s handler returned ${what}`);
  if (!rt) throw wrong(`a value, but ${op.name} returns nothing`);
  if (!rt.entityType) {
    let value: PropertyValue;
    try {
      // Checked as a request body's value is: 5 isn't a string
      checkProperty(rt, result);
      value = propToInternal(result, rt);
    } catch (e) {
      throw wrong(
        `a value that doesn't fit its return type: ${(e as Error).message}`,
      );
    }
    return svc.protocol.operationValue(svc, op, rt, value, opts);
  }

  // Entities: found in the store by their key, as the server answers with them
  const type = rt.entityType;
  const { setName, rows } = resultSet(rt);
  if (result === null && !rt.isCollection) return svc.protocol.nullEntity();
  if (rt.isCollection !== Array.isArray(result))
    throw wrong(
      rt.isCollection
        ? `no list, but ${op.name} returns a collection of ${type.name}`
        : `a list, but ${op.name} returns one ${type.name}`,
    );
  const list: unknown[] = Array.isArray(result)
    ? (result as unknown[])
    : [result];
  const found = list.map((entity): Row => {
    const row =
      entity && typeof entity === "object"
        ? rows.find((r) => svc.store.matchesKey(type, r, entity as Row))
        : undefined;
    if (!row)
      throw wrong(
        `a ${type.name} that ${setName} doesn't hold: return an entity of it, with its key`,
      );
    return row;
  });
  if (rt.isCollection)
    return svc.collectionResponse(found, setName, type, q, opts);
  return svc.protocol.entity(
    svc,
    found[0],
    setName,
    type,
    q,
    200,
    undefined,
    opts,
  );
}

export {
  FILES as HANDLER_FILES,
  draftActionNames,
  loadHandlers,
  runHandler,
  setHandlerTimeout,
};
export type { Handler, HandlerInput, Handlers };
