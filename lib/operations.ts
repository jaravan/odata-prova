// Calls an action or function: finds it, reads its parameters, applies the model's rule
// for it (config.json) and answers by its return type. Draft actions go to draft.ts.

import { propToInternal } from "./types.ts";
import { literalValue } from "./resource-path.ts";
import { isDeepStrictEqual } from "node:util";
import { HttpError, decodeUrl, own, splitTopLevel } from "./query.ts";
import { draftAction } from "./draft.ts";
import { checkIfMatch, renewETag } from "./etag.ts";
import { checkProperty } from "./writes.ts";
import { runHandler } from "./handlers.ts";
import { errorFrom, withMessages } from "./messages.ts";
import type {
  EntityType,
  ODataResponse,
  Operation,
  Property,
  PropertyValue,
  QueryNode,
  ResponseOptions,
  Row,
} from "./model.ts";
import type { ODataService } from "./service.ts";
import type { RequestHeaders } from "./protocol.ts";

// The calls of each operation with a rule that fails (fail.every), by the rule: the services
// share the rules, and a changed config.json makes new ones, which count from 0
const calls = new WeakMap<object, number>();

// What an operation is called on: an entity (row) or a collection (rows)
interface Binding {
  setName: string;
  type: EntityType;
  row?: Row;
  rows: readonly Row[];
}

// Neutral value of a (property-shaped) type: the result of an operation that returns no
// entity, since the mock can't compute the real one.
function defaultValue(p: Property, depth = 0): PropertyValue {
  if (p.isCollection) return [];
  if (p.complexType) {
    if (depth > 3) return null; // a complex type that contains itself
    const out: Record<string, PropertyValue> = {};
    for (const c of Object.values(p.complexType.properties))
      out[c.name] = defaultValue(c, depth + 1);
    return out;
  }
  if (p.enumType) return p.enumType.members[0]?.name ?? null;
  switch (p.elementType) {
    case "Edm.Boolean":
      return false;
    case "Edm.Byte":
    case "Edm.SByte":
    case "Edm.Int16":
    case "Edm.Int32":
    case "Edm.Double":
    case "Edm.Single":
      return 0;
    case "Edm.Int64":
    case "Edm.Decimal":
      return "0";
    case "Edm.Guid":
      return "00000000-0000-0000-0000-000000000000";
    case "Edm.Date":
      return new Date().toISOString().slice(0, 10);
    case "Edm.DateTimeOffset":
      return new Date().toISOString().replace(/\.\d+Z$/, "Z");
    case "Edm.TimeOfDay":
      return "00:00:00";
    case "Edm.Duration":
      return "PT0S";
    case "Edm.String":
      return "";
    default:
      return null;
  }
}

function operationImport(
  svc: ODataService,
  name: string,
): Operation | undefined {
  return own(svc.operations.imports, name);
}

// The operation `name` (qualified or not) bound to `type` or a base type, on an entity
// or a collection.
function boundOperation(
  svc: ODataService,
  name: string,
  type: EntityType,
  onCollection: boolean,
): Operation | undefined {
  const types = new Set<string>();
  for (
    let t: EntityType | undefined = type;
    t;
    t = t.baseType ? svc.model.entityTypes[t.baseType] : undefined
  )
    types.add(t.fullName);
  // A schema's alias stands for its namespace here too
  const dot = name.lastIndexOf(".");
  const namespace = own(svc.model.aliases, name.slice(0, Math.max(dot, 0)));
  const qualified = namespace ? `${namespace}${name.slice(dot)}` : name;
  // A bound operation has a binding parameter (see parseOperations)
  const near = [...types];
  const [first, ...others] = svc.operations.bound
    .filter(
      (op) =>
        (op.fullName === qualified || op.name === name) &&
        types.has(op.binding!.elementType) &&
        op.binding!.isCollection === onCollection,
    )
    // The entity's own type first, then its bases: a derived type's overload wins
    .sort(
      (a, b) =>
        near.indexOf(a.binding!.elementType) -
        near.indexOf(b.binding!.elementType),
    );
  return others.length ? { ...first, overloads: others } : first;
}

// The declaration of a function with the parameters the call names, as OData tells overloads
// apart. None has them: the first, whose check then says what's wrong.
function overloaded(
  svc: ODataService,
  op: Operation,
  paramText: string | undefined,
  query: Record<string, unknown>,
): Operation {
  if (!op.overloads || op.kind !== "function") return op;
  // V4 names them in the path, V2 in the query string, with the query's own options
  const given = (
    svc.protocol.version === "4.0"
      ? splitTopLevel(paramText || "", ",")
          .filter((part) => part.trim())
          .map((part) => part.slice(0, part.indexOf("=")).trim())
      : Object.keys(query).filter((name) => !/^[$!]/.test(name))
  ).sort();
  const match = [op, ...op.overloads].find((o) =>
    isDeepStrictEqual(o.parameters.map((p) => p.name).sort(), given),
  );
  return match
    ? { ...op, parameters: match.parameters, returnType: match.returnType }
    : op;
}

// Parameters: V4 actions from the JSON body, V4 functions from the path (Fn(a=1,b='x')),
// V2 from the query string (?a=1&b='x'). Missing ones are null.
function operationParameters(
  svc: ODataService,
  op: Operation,
  paramText: string | undefined,
  body: unknown,
  query: Record<string, unknown>,
): Record<string, PropertyValue> {
  const params: Record<string, PropertyValue> = {};
  if (svc.protocol.version === "4.0" && op.kind === "action") {
    const input = (body && typeof body === "object" ? body : {}) as Record<
      string,
      unknown
    >;
    // Checked as an entity's body is (see checkFields in writes.ts): a parameter the action
    // doesn't have, or a value of the wrong JSON type, is a 400. A field with an @ is an
    // annotation.
    for (const [name, value] of Object.entries(input)) {
      if (name.includes("@")) continue;
      const p = op.parameters.find((p) => p.name === name);
      if (!p)
        throw new HttpError(
          400,
          `${op.name} has no parameter ${name}`,
          "InvalidParameter",
        );
      checkProperty(p, value);
    }
    for (const p of op.parameters) {
      params[p.name] = propToInternal(own(input, p.name), p);
      if (params[p.name] === null) checkNullable(op, p);
    }
    return params;
  }
  let raw: Record<string, unknown> = query;
  if (svc.protocol.version === "4.0") {
    raw = {};
    // As a key's: split on , and =, then each value decoded (see decodePath)
    for (const part of splitTopLevel(paramText || "", ",")) {
      const eq = part.indexOf("=");
      if (eq === -1)
        throw new HttpError(400, `Invalid parameter ${part} for ${op.name}`);
      const name = decodeUrl(part.slice(0, eq).trim(), decodeURIComponent);
      if (!op.parameters.some((p) => p.name === name))
        throw new HttpError(
          400,
          `${op.name} has no parameter ${name}`,
          "InvalidParameter",
        );
      raw[name] = decodeUrl(part.slice(eq + 1).trim(), decodeURIComponent);
    }
    // A function's parameters are all in its path (OData 4.0 has no optional ones): one that
    // can't be null can't be left out either
    for (const p of op.parameters)
      if (own(raw, p.name) === undefined && !p.nullable)
        throw new HttpError(
          400,
          `${op.name} needs its parameter ${p.name}`,
          "RequiredProperty",
        );
  }
  for (const p of op.parameters) {
    // Text from the query string or the path
    const text = own(raw, p.name) as string | string[] | undefined;
    if (Array.isArray(text))
      throw new HttpError(400, `${p.name} is given more than once`);
    if (text === undefined) params[p.name] = null;
    else if (text.startsWith("@"))
      throw new HttpError(
        501,
        `Parameter aliases (${p.name}=${text}) are not supported`,
      );
    else if (p.complexType || p.isCollection)
      params[p.name] = propToInternal(text, p);
    else {
      params[p.name] = literalValue(text, p, svc.protocol, svc.model);
      if (params[p.name] === null) checkNullable(op, p);
    }
  }
  return params;
}

function checkNullable(
  op: Operation,
  p: Operation["parameters"][number],
): void {
  if (!p.nullable)
    throw new HttpError(
      400,
      `${op.name} needs its parameter ${p.name}, which can't be null`,
      "RequiredProperty",
    );
}

// binding: { setName, type, row, rows } a bound operation was called on. A V2 import with
// bindsTo gets its entity from the key parameters instead. Logs the call, applies the
// model's rule for the operation if any, and answers per operationResult. An If-Match
// header is checked against the entity's ETag, but none is required, even in strict mode
// (see etag.ts). The answer may be a promise, for code that runs the operation and may be
// async; the request awaits it in its turn (see execute in service.ts). A rule's delay is
// put on the answer, an error's too: it's sent that much later, once the request's turn is
// over (see dispatch in service.ts, and batch.ts), so other requests run meanwhile.
function callOperation(
  ...args: Parameters<typeof runOperation>
): ODataResponse | Promise<ODataResponse> {
  const [svc, , op] = args;
  const delay = svc.rules[op.name]?.delay;
  if (!delay) return runOperation(...args);
  return (async () => {
    try {
      return { ...(await runOperation(...args)), delay };
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      return { ...svc.protocol.error(e.status, e.message, e.code, e), delay };
    }
  })();
}

function runOperation(
  svc: ODataService,
  method: string,
  op: Operation,
  binding: Binding | undefined,
  paramText: string | undefined,
  body: unknown,
  query: Record<string, unknown>,
  q: QueryNode,
  opts: ResponseOptions,
  headers: RequestHeaders,
): ODataResponse | Promise<ODataResponse> {
  op = overloaded(svc, op, paramText, query);
  // Checked before the operation runs: an action's changes would stay otherwise
  const rt = op.returnType;
  if (q.apply && !(rt?.entityType && rt.isCollection))
    throw new HttpError(
      400,
      `$apply applies to a collection of entities, which ${op.name} doesn't return`,
    );
  const expected = op.httpMethod || (op.kind === "action" ? "POST" : "GET");
  if (method !== expected)
    throw new HttpError(
      405,
      `${op.name} is ${
        op.kind === "action" ? "an action" : "a function"
      }: call it with ${expected}`,
    );
  const params = operationParameters(svc, op, paramText, body, query);
  if (op.bindsTo) {
    const { type, setName, isCollection } = op.bindsTo;
    if (isCollection)
      binding = { setName, type, rows: svc.store.rows(setName) };
    else {
      const row = svc.store.find(setName, type, svc.keyOf(type, params));
      if (!row) throw new HttpError(404, `${type.name} not found`);
      binding = { setName, type, row, rows: [row] };
    }
  }
  if (binding?.row)
    checkIfMatch(
      svc.model,
      binding.setName,
      binding.row,
      headers,
      svc.etags,
      false,
    );
  const on = binding?.row
    ? ` on ${svc.entityUri(binding.setName, binding.type, binding.row)}`
    : "";
  svc.log(`${op.kind} ${op.name}${on} ${JSON.stringify(params)}`);
  // A rule's fail: the call answers an error, and nothing runs, not the rule's set nor the
  // model's code. Each call counts, a failed one too.
  const rule = svc.rules[op.name];
  if (rule?.fail) {
    const count = (calls.get(rule) ?? 0) + 1;
    calls.set(rule, count);
    if (count % rule.fail.every === 0) {
      svc.log(`${op.name} fails with ${rule.fail.status}, as its rule says`);
      throw new HttpError(rule.fail.status, rule.fail.message);
    }
  }
  const draftKind = binding
    ? draftAction(svc.model, binding.setName, op)
    : undefined;
  if (binding && draftKind) {
    const row = svc.drafts.action(draftKind, op, binding, params, body);
    return svc.protocol.entity(
      svc,
      row,
      binding.setName,
      binding.type,
      q,
      draftKind === "new" ? 201 : 200,
      undefined,
      opts,
    );
  }
  if (rule?.set && binding?.row) {
    const values: Row = {};
    for (const [name, value] of Object.entries(rule.set))
      values[name] = propToInternal(value, binding.type.properties[name]);
    svc.store.update(binding.setName, binding.row, values);
    renewETag(svc.store, binding.setName, binding.type, binding.row);
  }
  // The rule's messages come first, then the handler's (see messages.ts)
  const messages = rule?.messages ?? [];
  // The model's code for it, after the rule, which it sees (see handlers.ts). A V2 import's
  // key parameters name the entity it acts on, so they're not among its parameters. It may
  // return any entity of the binding's set, not only the one it's called on.
  const handler = svc.handlers[op.name];
  if (handler) {
    const input = { ...params };
    if (op.bindsTo) for (const k of op.bindsTo.type.keys) delete input[k];
    return runHandler(
      svc,
      op,
      handler,
      binding,
      input,
      messages,
      q,
      opts,
      () => operationResult(svc, op, binding, params, q, opts),
      (rt) =>
        binding && binding.type.fullName === rt.entityType!.fullName
          ? {
              setName: binding.setName,
              rows: svc.store.rows(binding.setName),
            }
          : resultSet(svc, op, undefined, rt.entityType!),
    );
  }
  // An error message fails the request, undoing the rule's change
  const failed = errorFrom(messages);
  if (failed) throw failed;
  return withMessages(
    operationResult(svc, op, binding, params, q, opts),
    svc.protocol.version,
    messages,
  );
}

// Response by return type: none -> 204; the binding's entity type -> that entity (Approve
// returns the order); an entity type whose key the parameters carry -> that entity; any
// other entity type, or a collection of one -> rows of its entity set, query options
// applied; anything else -> defaultValue.
function operationResult(
  svc: ODataService,
  op: Operation,
  binding: Binding | undefined,
  params: Record<string, PropertyValue>,
  q: QueryNode,
  opts: ResponseOptions,
): ODataResponse {
  const rt = op.returnType;
  if (!rt) return { status: 204 };
  if (!rt.entityType)
    return svc.protocol.operationValue(svc, op, rt, defaultValue(rt), opts);

  const type = rt.entityType;
  const { setName, rows } = resultSet(svc, op, binding, type);
  if (rt.isCollection)
    return svc.collectionResponse(rows, setName, type, q, opts);
  let row: Row | undefined = rows[0];
  if (
    !binding &&
    type.keys.length &&
    type.keys.every((k) => params[k] != null)
  ) {
    row = rows.find((r) => svc.store.matchesKey(type, r, params));
    if (!row) throw new HttpError(404, `${type.name} not found`);
  }
  if (!row) return svc.protocol.nullEntity();
  return svc.protocol.entity(svc, row, setName, type, q, 200, undefined, opts);
}

// The entity set an operation's entities of type come from, and its rows: the binding's, when
// it's of that type (Approve returns the order it approves), else the operation's entity set
// or the type's first
function resultSet(
  svc: ODataService,
  op: Operation,
  binding: Binding | undefined,
  type: EntityType,
): { setName: string; rows: readonly Row[] } {
  if (binding && binding.type.fullName === type.fullName)
    return {
      setName: binding.setName,
      rows: binding.row ? [binding.row] : binding.rows,
    };
  const found =
    op.entitySet ||
    Object.values(svc.model.entitySets).find(
      (es) => es.entityType === type.fullName,
    )?.name;
  // No entity set of that type: only ever an empty result
  return {
    setName: found || type.name,
    rows: found ? svc.store.rows(found) : [],
  };
}

export { operationImport, boundOperation, callOperation };
export type { Binding };
