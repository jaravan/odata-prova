// V4's URLs: literals written bare (2025-01-20, raw GUIDs), keys, and the query options,
// $expand with its own options nested in parens.

import type {
  EntityType,
  Literal,
  Property,
  PropertyValue,
  QueryNode,
} from "../model.ts";
import type { ODataService } from "../service.ts";
import { inIntegerRange, toInternal, specialFloat } from "../types.ts";
import {
  HttpError,
  own,
  newNode,
  addExpandPath,
  addSelectPath,
  splitTopLevel,
  parseInt10,
  parseBoolean,
  rejectUnsupported,
} from "../query.ts";
import { parseApply } from "../apply-parse.ts";
import { parseCompute } from "../compute.ts";

// More than any response could use: each level of $expand or $apply reads the text of those
// below it, so a body-sized one, which a $batch can hold, would take seconds and then the
// whole stack
const MAX_NESTING = 1000;

const typedLiteralPrefixes = new Set(["duration", "binary"]);

const GUID =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/;

const DATETIMEOFFSET =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?/;

const DATE = /^\d{4}-\d{2}-\d{2}/;

const TIME = /^\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?![\d:])/;

// Bare literals that can start with a letter or a digit. The $filter tokenizer tries this
// before words and numbers. Returns { value, type, length } or undefined.
function matchBareLiteral(
  text: string,
): (Literal & { length: number }) | undefined {
  let m: RegExpMatchArray | null;
  if ((m = text.match(GUID)))
    return { value: m[0], type: "Edm.Guid", length: m[0].length };
  // INF and NaN, which a property can't be named after a literal of: a whole word only
  if ((m = text.match(/^(INF|NaN)(?![\w./])/)))
    return {
      value: m[1] === "INF" ? Infinity : NaN,
      type: "Edm.Double",
      length: m[0].length,
    };
  if ((m = text.match(DATETIMEOFFSET)))
    return {
      value: toInternal(m[0], "Edm.DateTimeOffset"),
      type: "Edm.DateTimeOffset",
      length: m[0].length,
    };
  if ((m = text.match(DATE)))
    return {
      value: toInternal(m[0], "Edm.Date"),
      type: "Edm.Date",
      length: m[0].length,
    };
  if ((m = text.match(TIME)))
    return {
      value: toInternal(m[0], "Edm.TimeOfDay"),
      type: "Edm.TimeOfDay",
      length: m[0].length,
    };
  return undefined;
}

// URL / $filter literal -> { value (internal), type }.
function parseLiteral(text: string): Literal {
  const t = text.trim();
  let m: RegExpMatchArray | null;
  if ((m = t.match(/^'((?:[^']|'')*)'$/)))
    return { value: m[1].replace(/''/g, "'"), type: "Edm.String" };
  if (t === "true" || t === "false")
    return { value: t === "true", type: "Edm.Boolean" };
  if (t === "null") return { value: null, type: null };
  if ((m = t.match(/^duration'([^']+)'$/i)))
    return { value: toInternal(m[1], "Edm.Duration"), type: "Edm.Duration" };
  if ((m = t.match(/^binary'([^']*)'$/i)))
    return { value: m[1], type: "Edm.Binary" };
  // An enum's: its member, which the property reads as it does a string
  if ((m = t.match(/^([A-Za-z_][\w.]*\.\w+)'((?:[^']|'')*)'$/)))
    return {
      value: m[2].replace(/''/g, "'"),
      type: "Edm.String",
      enumType: m[1],
    };
  if (t === "-INF") return { value: -Infinity, type: "Edm.Double" };
  const bare = matchBareLiteral(t);
  if (bare && bare.length === t.length)
    return { value: bare.value, type: bare.type };
  // Numbers. Decimal/Int64 literals stay strings internally, so keep the text when it has a
  // fraction and let the comparison coerce. The property's type prevails
  if (/^-?\d+$/.test(t))
    return inIntegerRange(BigInt(t), "Edm.Int32")
      ? { value: Number(t), type: "Edm.Int32" }
      : { value: t, type: "Edm.Int64" };
  if (/^-?\d+\.\d+$/.test(t)) return { value: t, type: "Edm.Decimal" };
  if (/^-?\d+(?:\.\d+)?[eE][+-]?\d+$/.test(t))
    return { value: Number(t), type: "Edm.Double" };
  if (/^-?\d+(?:\.\d+)?[lLmMdDfF]$/.test(t))
    return { value: t.slice(0, -1), type: "Edm.Decimal" };
  throw new HttpError(400, `Cannot parse literal: ${text}`);
}

// Internal -> key literal in a URL. Only strings are quoted in V4, and percent-encoded, so
// that a / or a ? in one stays part of the key (see decodePath).
function keyLiteral(value: PropertyValue, prop: Property): string {
  if (prop.enumType) return `${prop.type}'${String(value)}'`;
  switch (prop.type) {
    case "Edm.String":
      return `'${encodeURIComponent(String(value).replace(/'/g, "''"))}'`;
    case "Edm.Duration":
      return `duration'${String(value)}'`;
    // base64's + / and = are a URL's own characters
    case "Edm.Binary":
      return `binary'${encodeURIComponent(String(value))}'`;
    default:
      return specialFloat(value) ?? String(value);
  }
}

// One item of a $select. A path ("Addr/City") goes into a complex value, kept whole in the
// level's select, and checked with its type (see checkSelectPath). V4 has no path through a
// navigation, which $expand's own $select does instead (V2 does, see addSelectPath).
function addSelect(node: QueryNode, item: string): void {
  const path = item.trim();
  if (path.includes("/")) (node.select ||= new Set()).add(path);
  else addSelectPath(node, path);
}

function parseExpand(text: string | undefined, node: QueryNode): void {
  for (const item of splitTopLevel(text || "", ",")) {
    const open = item.indexOf("(");
    const name = open === -1 ? item : item.slice(0, open);
    if (!name.trim() || (open !== -1 && !item.endsWith(")")))
      throw new HttpError(400, `Invalid $expand: ${item}`);
    const options = open === -1 ? undefined : item.slice(open + 1, -1);
    // * expands every navigation (see expandAll). The spec's */$ref and *($levels=n) need
    // $ref and $levels in $expand, which aren't supported.
    if (
      name.trim().startsWith("*") &&
      (name.trim() !== "*" || options !== undefined)
    )
      throw new HttpError(
        501,
        `$expand=${item.trim()} is not supported: only * on its own`,
      );
    // Nav/$ref, the links rather than the entities: valid OData the server doesn't run. $ref
    // ends the path, so with a segment after it the path is the mistake (a 400 further on).
    if (/(?:^|\/)\$ref$/.test(name.trim()))
      throw new HttpError(
        501,
        `$expand=${item.trim()} is not supported: $ref in $expand`,
      );
    // Nav/$count, the related entities' count instead of them (OData 4.01): the same
    if (/(?:^|\/)\$count$/.test(name.trim()))
      throw new HttpError(
        501,
        `$expand=${item.trim()} is not supported: $count in $expand`,
      );
    const child = addExpandPath(node, name.trim());
    if (options !== undefined) applyNestedOptions(child, options);
  }
}

// $expand=*: every navigation of the type, as if each were named on its own, with no options.
// A navigation also named on its own keeps its options (*,Items($top=2)), and one the server
// can't serve (disabled, see navigations.ts) is left out, rather than fail the request. Done
// for each level's type, before the response is written, so nothing after sees the *.
function expandAll(
  svc: ODataService,
  type: EntityType,
  node: QueryNode,
): QueryNode {
  // No prototype, as newNode's: a name like __proto__ stays a name, which is then refused
  const expand = newNode().expand;
  for (const [name, child] of Object.entries(node.expand)) {
    if (name === "*") continue;
    const nav = svc.navigation(type, name);
    expand[name] = nav
      ? expandAll(svc, svc.model.entityTypes[nav.targetType], child)
      : child;
  }
  if ("*" in node.expand)
    for (const name of [
      ...Object.keys(type.navigations),
      ...Object.keys(type.draftNavigations ?? {}),
    ])
      if (!Object.hasOwn(expand, name) && !own(type.disabledNavigations, name))
        expand[name] = newNode();
  return { ...node, expand };
}

function applyNestedOptions(node: QueryNode, text: string): void {
  for (const opt of splitTopLevel(text, ";")) {
    const eq = opt.indexOf("=");
    if (eq === -1) throw new HttpError(400, `Invalid $expand option: ${opt}`);
    const name = opt.slice(0, eq).trim(),
      value = opt.slice(eq + 1).trim();
    switch (name) {
      case "$select":
        for (const p of splitTopLevel(value, ",")) addSelect(node, p);
        break;
      case "$expand":
        parseExpand(value, node);
        break;
      case "$filter":
        node.filter = value;
        break;
      case "$orderby":
        node.orderby = value;
        break;
      case "$top":
        node.top = parseInt10(value, "$top");
        break;
      case "$skip":
        node.skip = parseInt10(value, "$skip");
        break;
      case "$count":
        node.count = parseBoolean(value, "$count");
        break;
      case "$search":
        node.search = value;
        break;
      case "$compute":
        node.compute = parseCompute(value);
        break;
      // Valid OData (a positive integer or max) that the server doesn't run: a 501, not the
      // 400 of an option OData doesn't have
      case "$levels":
        if (!/^(?:[1-9]\d*|max)$/.test(value))
          throw new HttpError(
            400,
            `$levels must be a positive integer or max, got ${value}`,
          );
        throw new HttpError(501, "$levels in $expand is not supported");
      default:
        throw new HttpError(400, `Unsupported $expand option: ${name}`);
    }
  }
}

const SYSTEM_OPTIONS = new Set([
  "$filter",
  "$orderby",
  "$top",
  "$skip",
  "$skiptoken",
  "$count",
  "$search",
  "$select",
  "$expand",
  "$apply",
  "$compute",
  "$deltatoken",
  "$format",
  "$id",
]);

// How deep a text's parentheses go
function nesting(text: string): number {
  let depth = 0,
    deepest = 0;
  for (const c of text) {
    if (c === "(") deepest = Math.max(deepest, ++depth);
    else if (c === ")") depth--;
  }
  return deepest;
}

function parseQueryOptions(query: Record<string, unknown>): QueryNode {
  rejectUnsupported(query, SYSTEM_OPTIONS);
  // Query string values are text (a repeated option isn't supported)
  const q = query as Record<string, string | undefined>;
  for (const name of ["$expand", "$apply"])
    if (q[name] && nesting(q[name]) > MAX_NESTING)
      throw new HttpError(400, `${name} is nested too deeply`);
  const root = newNode();
  parseExpand(q.$expand, root);
  if (q.$select)
    for (const p of splitTopLevel(q.$select, ",")) addSelect(root, p);
  return {
    filter: q.$filter,
    orderby: q.$orderby,
    top: parseInt10(q.$top, "$top"),
    skip: parseInt10(q.$skip, "$skip"),
    skiptoken: parseInt10(q.$skiptoken, "$skiptoken"),
    count: parseBoolean(q.$count, "$count"),
    search: q.$search,
    select: root.select,
    expand: root.expand,
    apply: q.$apply ? parseApply(q.$apply) : undefined,
    compute: q.$compute ? parseCompute(q.$compute) : undefined,
    deltatoken: q.$deltatoken,
  };
}

export {
  expandAll,
  keyLiteral,
  matchBareLiteral,
  parseLiteral,
  parseQueryOptions,
  typedLiteralPrefixes,
};
