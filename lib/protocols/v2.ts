// v2 response characteristics: the {d: ...} envelope, __metadata/__deferred,
// /Date()/ timestamps, typed URL literals (datetime'...', guid'...', 12L), $inlinecount
// instead of $count, and $expand/$select written as slash-separated paths.
import { fromHex, toBase64 } from "../bytes.ts";
import type {
  EntityType,
  Literal,
  ODataResponse,
  Property,
  PropertyValue,
  QueryNode,
  ResponseOptions,
  Row,
} from "../model.ts";
import type { ODataService } from "../service.ts";
import type { Protocol } from "../protocol.ts";
import { v2Messages } from "../messages.ts";
import {
  binaryBytes,
  inIntegerRange,
  toInternal,
  timeOfDayToV2,
  specialFloat,
} from "../types.ts";
import { toMillis } from "../types-compare.ts";
import { expandLink } from "../paging.ts";
import {
  HttpError,
  own,
  newNode,
  addExpandPath,
  addSelectPath,
  checkSelect,
  parseInt10,
  rejectUnsupported,
  errorCode,
} from "../query.ts";

const version = "2.0";
const headers: Record<string, string> = { DataServiceVersion: "2.0" };
const typedLiteralPrefixes = new Set([
  "datetime",
  "datetimeoffset",
  "guid",
  "time",
  "binary",
  "x",
]);

// INF and NaN, which a property can't be named after a literal of: a whole word only
function matchBareLiteral(
  text: string,
): (Literal & { length: number }) | undefined {
  const m = text.match(/^(INF|NaN)[dDfF]?(?![\w./])/);
  if (!m) return undefined;
  return {
    value: m[1] === "INF" ? Infinity : NaN,
    type: "Edm.Double",
    length: m[0].length,
  };
}

// A binary literal's text as the base64 values are held in. V2 writes it in hex; what isn't
// hex is taken as base64, as links this server wrote before it wrote hex.
function binaryValue(text: string): string {
  return /^(?:[0-9a-f]{2})*$/i.test(text) ? toBase64(fromHex(text)) : text;
}

// URL / $filter literal -> { value (internal), type }.
function parseLiteral(text: string): Literal {
  const t = text.trim();
  let m: RegExpMatchArray | null;
  if ((m = t.match(/^'((?:[^']|'')*)'$/)))
    return { value: m[1].replace(/''/g, "'"), type: "Edm.String" };
  if ((m = t.match(/^guid'([^']+)'$/i)))
    return { value: m[1], type: "Edm.Guid" };
  if ((m = t.match(/^datetime'([^']+)'$/i)))
    return {
      value: toInternal(m[1], "Edm.DateTimeOffset"),
      type: "Edm.DateTimeOffset",
    };
  if ((m = t.match(/^datetimeoffset'([^']+)'$/i)))
    return {
      value: toInternal(m[1], "Edm.DateTimeOffset"),
      type: "Edm.DateTimeOffset",
    };
  if ((m = t.match(/^time'([^']+)'$/i)))
    return { value: toInternal(m[1], "Edm.TimeOfDay"), type: "Edm.TimeOfDay" };
  if ((m = t.match(/^X'([^']*)'$/i))) {
    if (!/^(?:[0-9a-f]{2})*$/i.test(m[1]))
      throw new HttpError(400, `${text}: X takes pairs of hex digits`);
    return { value: binaryValue(m[1]), type: "Edm.Binary" };
  }
  if ((m = t.match(/^binary'([^']*)'$/i)))
    return { value: binaryValue(m[1]), type: "Edm.Binary" };
  if (t === "true" || t === "false")
    return { value: t === "true", type: "Edm.Boolean" };
  if (t === "null") return { value: null, type: null };
  if ((m = t.match(/^(-?\d+)[lL]$/))) return { value: m[1], type: "Edm.Int64" };
  // Without its L, a whole number is an integer, as in V4: an Int64 if it's too large for an
  // Int32
  if (/^-?\d+$/.test(t))
    return inIntegerRange(BigInt(t), "Edm.Int32")
      ? { value: Number(t), type: "Edm.Int32" }
      : { value: t, type: "Edm.Int64" };
  if ((m = t.match(/^(-?\d+(?:\.\d+)?)[mM]$/)))
    return { value: m[1], type: "Edm.Decimal" };
  if ((m = t.match(/^(-?INF|NaN)[dDfF]?$/)))
    return {
      value: m[1] === "NaN" ? NaN : m[1] === "INF" ? Infinity : -Infinity,
      type: "Edm.Double",
    };
  if ((m = t.match(/^(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)[dDfF]?$/)))
    return { value: Number(m[1]), type: "Edm.Double" };
  throw new HttpError(400, `Cannot parse literal: ${text}`);
}

// Internal -> key literal in a URL, e.g. 'abc', 42, guid'...', datetime'2025-01-01T00:00:00'.
// Internal date and time values are ISO strings.
function keyLiteral(value: PropertyValue, prop: Property): string {
  switch (prop.v2Type) {
    case "Edm.String":
      // Percent-encoded, so that a / or a ? in it stays part of the key (see decodePath)
      return `'${encodeURIComponent(String(value).replace(/'/g, "''"))}'`;
    case "Edm.Guid":
      return `guid'${value}'`;
    case "Edm.DateTime":
      return `datetime'${new Date(toMillis(value as string))
        .toISOString()
        .replace(/\.000Z$/, "")
        .replace(/Z$/, "")}'`;
    case "Edm.DateTimeOffset":
      return `datetimeoffset'${value}'`;
    case "Edm.Time":
      return `time'${timeOfDayToV2(value as string)}'`;
    case "Edm.Int64":
      return `${value}L`;
    case "Edm.Decimal":
      return `${value}M`;
    case "Edm.Binary":
      return `binary'${binaryBytes(String(value)).toUpperCase()}'`;
    default:
      return specialFloat(value) ?? String(value);
  }
}

// Internal -> V2 JSON value. A complex value carries its type in __metadata, as SAP
// Gateway sends it; collection-valued properties do not exist in V2 (v2Omit).
// Returns a JSON value.
function toWire(value: PropertyValue | undefined, prop: Property): unknown {
  if (value === null || value === undefined) return null;
  if (specialFloat(value)) return specialFloat(value);
  if (prop.complexType) {
    const fields = value as Record<string, PropertyValue>;
    const out: Record<string, unknown> = {
      __metadata: { type: prop.complexType.fullName },
    };
    for (const p of Object.values(prop.complexType.properties))
      if (!p.v2Omit) out[p.name] = toWire(own(fields, p.name), p);
    return out;
  }
  // Internal date and time values are ISO strings
  switch (prop.v2Type) {
    case "Edm.DateTime":
      return `/Date(${toMillis(value as string)})/`;
    case "Edm.DateTimeOffset":
      return `/Date(${toMillis(value as string)}+0000)/`;
    case "Edm.Time":
      return timeOfDayToV2(value as string);
    default:
      return value;
  }
}

const SYSTEM_OPTIONS = new Set([
  "$filter",
  "$orderby",
  "$top",
  "$skip",
  "$skiptoken",
  "$inlinecount",
  "$select",
  "$expand",
  "$format",
]);

function parseQueryOptions(query: Record<string, unknown>): QueryNode {
  // V4's, which V2 has no counterpart for: a 501 rather than an unknown option's 400
  for (const name of ["$apply", "$compute", "$deltatoken"])
    if (query[name] !== undefined)
      throw new HttpError(501, `${name} is not supported in OData V2`);
  rejectUnsupported(query, SYSTEM_OPTIONS);
  // Query string values are text (a repeated option isn't supported)
  const q = query as Record<string, string | undefined>;
  if (![undefined, "allpages", "none"].includes(q.$inlinecount))
    throw new HttpError(400, `Invalid $inlinecount: ${q.$inlinecount}`);
  const root = newNode();
  for (const path of (q.$expand || "").split(",")) addExpandPath(root, path);
  if (q.$select)
    for (const path of q.$select.split(",")) addSelectPath(root, path);
  return {
    filter: q.$filter,
    orderby: q.$orderby,
    top: parseInt10(q.$top, "$top"),
    skip: parseInt10(q.$skip, "$skip"),
    skiptoken: parseInt10(q.$skiptoken, "$skiptoken"),
    // SAP Gateway's delta token, quoted: !deltatoken='...' (see delta.ts)
    deltatoken: q["!deltatoken"]?.replace(/^'(.*)'$/, "$1"),
    count: q.$inlinecount === "allpages",
    // SAP Gateway's basic search, a custom option, which UI5's V2 model sends
    search: q.search,
    select: root.select,
    expand: root.expand,
  };
}

function serialize(
  svc: ODataService,
  row: Row,
  setName: string,
  type: EntityType,
  node: QueryNode,
  opts?: ResponseOptions,
): Record<string, unknown> {
  const uri = svc.entityUri(setName, type, row);
  const etag = svc.etag(setName, row);
  const out: Record<string, unknown> = {
    __metadata: {
      id: uri,
      uri,
      type: type.fullName,
      ...(etag ? { etag } : {}),
    },
  };
  const selectAll = !node.select || node.select.has("*");

  for (const p of Object.values(type.properties)) {
    if (!p.v2Omit && (selectAll || node.select?.has(p.name)))
      out[p.name] = toWire(row[p.name], p);
  }
  const navs = { ...type.navigations, ...type.draftNavigations };
  for (const nav of Object.values(navs)) {
    // Containment isn't in V2 (see resolveContainment in navigations.ts)
    if ("contained" in nav && nav.contained) continue;
    const expanded = Object.hasOwn(node.expand, nav.name);
    if (!selectAll && !node.select?.has(nav.name) && !expanded) continue;
    if (expanded) {
      const child = node.expand[nav.name];
      // Paged as the response is (see paging.ts), with a __next link to the rest
      const page = opts?.page && {
        size: opts.page.size,
        link: (skiptoken: number) =>
          expandLink(uri, nav.name, pathsOf(child), skiptoken),
      };
      const {
        rows,
        type: targetType,
        nextLink,
      } = svc.expandRows(row, type, nav, child, page);
      const nested = (r: Row) =>
        serialize(svc, r, nav.targetSet, targetType, child, opts);
      out[nav.name] = nav.isCollection
        ? {
            results: rows.map(nested),
            ...(nextLink ? { __next: nextLink } : {}),
          }
        : rows[0]
          ? nested(rows[0])
          : null;
    } else {
      out[nav.name] = { __deferred: { uri: `${uri}/${nav.name}` } };
    }
  }
  return out;
}

// An $expand node's $select and $expand as V2 writes them, paths from the node, for the link
// to the rest of an expanded collection
function pathsOf(node: QueryNode): [string, string][] {
  const select: string[] = [];
  const expand: string[] = [];
  const walk = (at: QueryNode, prefix: string) => {
    for (const name of at.select ?? []) select.push(prefix + name);
    for (const [name, child] of Object.entries(at.expand)) {
      expand.push(prefix + name);
      walk(child, `${prefix}${name}/`);
    }
  };
  walk(node, "");
  const out: [string, string][] = [];
  if (expand.length) out.push(["$expand", expand.join(",")]);
  if (select.length) out.push(["$select", select.join(",")]);
  return out;
}

function json(
  status: number,
  body: unknown,
  extra?: Record<string, string>,
): ODataResponse {
  return {
    status,
    body,
    contentType: "application/json;charset=utf-8",
    headers: extra,
  };
}

const v2: Protocol = {
  version,
  headers,
  typedLiteralPrefixes,
  parseLiteral,
  matchBareLiteral,
  keyLiteral,
  parseQueryOptions,
  serviceDocument(svc) {
    const sets = Object.values(svc.model.entitySets)
      .filter((es) => !es.contained && !es.unlisted)
      .map((es) => es.name);
    // The draft administrative data's, which only V2 has (see draftAdminSetV2 in draft.ts)
    const adminSet = svc.model.draftAdminSetV2?.name;
    return json(200, {
      d: { EntitySets: adminSet ? [...sets, adminSet] : sets },
    });
  },
  collection(
    svc,
    { rows, count, nextLink, deltaLink },
    setName,
    type,
    node,
    opts,
  ) {
    checkSelect(svc, type, node);
    const d: Record<string, unknown> = {
      results: rows.map((r) => serialize(svc, r, setName, type, node, opts)),
    };
    if (count !== undefined) d.__count = String(count);
    if (nextLink) d.__next = nextLink;
    if (deltaLink) d.__delta = deltaLink;
    return json(200, { d });
  },
  deltaOption(token) {
    return { "!deltatoken": `'${token}'` };
  },
  // A delta response, as SAP Gateway writes one: the entities added or changed in results,
  // and the next delta link. The deleted ones, and those that no longer match the link's
  // $filter, are in __deleted, each with its URI, type and keys: SAP's own JSON for those
  // isn't public, so this is the mock's (see docs/odata-support.md).
  delta(svc, { rows, removed, deltaLink }, setName, type, node, opts) {
    checkSelect(svc, type, node);
    return json(200, {
      d: {
        results: rows.map((r) => serialize(svc, r, setName, type, node, opts)),
        __deleted: removed.map(({ row }) => {
          const uri = svc.entityUri(setName, type, row);
          return {
            __metadata: { id: uri, uri, type: type.fullName },
            ...Object.fromEntries(
              type.keys.map((k) => [k, toWire(row[k], type.properties[k])]),
            ),
          };
        }),
        __delta: deltaLink,
      },
    });
  },
  entity(svc, row, setName, type, node, status = 200, extra, opts) {
    checkSelect(svc, type, node);
    const etag = svc.etag(setName, row);
    return json(
      status,
      { d: serialize(svc, row, setName, type, node, opts) },
      etag ? { ...extra, ETag: etag } : extra,
    );
  },
  nullEntity() {
    return json(200, { d: null });
  },
  references(svc, uris, single) {
    if (single) return json(200, { d: { uri: uris[0] } });
    return json(200, { d: { results: uris.map((uri) => ({ uri })) } });
  },
  // Non-entity result of a function import, as SAP Gateway sends it:
  // { d: { <FunctionName>: value } }, or { d: { results: [...] } } for a collection
  operationValue(svc, op, returnType, value) {
    const element: Property = {
      ...returnType,
      isCollection: false,
      v2Type: returnType.v2Type.replace(/^Collection\((.+)\)$/, "$1"),
    };
    if (returnType.isCollection)
      return json(200, {
        d: {
          results: (value as PropertyValue[]).map((v) => toWire(v, element)),
        },
      });
    return json(200, { d: { [op.name]: toWire(value, element) } });
  },
  property(svc, entityUri, prop, value) {
    if (prop.v2Omit)
      throw new HttpError(
        404,
        `${prop.name} is a collection-valued property, not available in OData V2`,
      );
    return json(200, { d: { [prop.name]: toWire(value, prop) } });
  },
  // SAP Gateway's form: the other messages in innererror.errordetails, as UI5 reads them
  error(status, message, code = errorCode(status), { target, details } = {}) {
    return json(status, {
      error: {
        code,
        message: { lang: "en", value: message },
        ...(target !== undefined && { target }),
        ...(details && { innererror: { errordetails: v2Messages(details) } }),
      },
    });
  },
};

export default v2;
