// V4's responses: values as JSON writes them, @odata.context, the paths $select and
// $expand pick, and the response body.

import type {
  EntityType,
  ODataResponse,
  Property,
  PropertyValue,
  QueryNode,
  ResponseOptions,
  Row,
} from "../model.ts";
import type { ODataService } from "../service.ts";
import { specialFloat, withPrecision } from "../types.ts";
import { HttpError, own } from "../query.ts";
import { expandLink } from "../paging.ts";

// A number JSON.stringify writes as the given text, every digit kept (Node 21 and later; not
// in TypeScript's lib yet)
const rawJSON = (text: string): unknown =>
  (JSON as unknown as { rawJSON(text: string): unknown }).rawJSON(text);

// Internal -> V4 JSON value: arrays for collections, objects for complex types (converted
// field by field), member names for enums. Int64/Decimal go out as strings when the client
// asked for IEEE754Compatible=true (UI5's V4 model always does), as numbers otherwise: their
// stored digits, which a double would round (9007199254740993, 12345678901234567890.12).
// Returns a JSON value.
function toWire(
  value: PropertyValue | undefined,
  prop: Property,
  opts: Partial<ResponseOptions> = {},
): unknown {
  if (value === null || value === undefined) return null;
  if (prop.isCollection)
    return (value as PropertyValue[]).map((v) => elementToWire(v, prop, opts));
  return elementToWire(value, prop, opts);
}

function elementToWire(
  value: PropertyValue,
  prop: Property,
  opts: Partial<ResponseOptions>,
): unknown {
  if (value === null || value === undefined) return null;
  if (prop.complexType) {
    const fields = value as Record<string, PropertyValue>;
    const out: Record<string, unknown> = {};
    for (const p of Object.values(prop.complexType.properties))
      out[p.name] = toWire(own(fields, p.name), p, opts);
    return out;
  }
  const type = prop.elementType || prop.type;
  if (specialFloat(value)) return specialFloat(value);
  if ((type === "Edm.Int64" || type === "Edm.Decimal") && !opts.ieee754)
    return /^-?\d+(\.\d+)?$/.test(String(value))
      ? rawJSON(String(value))
      : Number(value);
  if (type === "Edm.DateTimeOffset" || type === "Edm.TimeOfDay")
    return withPrecision(value, prop.precision);
  return value;
}

function serialize(
  svc: ODataService,
  row: Row,
  setName: string,
  type: EntityType,
  node: QueryNode,
  opts?: ResponseOptions,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const selectAll = !node.select || node.select.has("*");
  const etag = svc.etag(setName, row);
  if (etag) out["@odata.etag"] = etag;
  for (const p of Object.values(type.properties)) {
    // An entity's key is always in it, whatever $select says, as CAP has it: UI5's V4 model
    // reads which entity it is from its key properties, and fails without them
    if (selectAll || node.select?.has(p.name) || type.keys.includes(p.name))
      out[p.name] = toWire(row[p.name], p, opts);
    else {
      const into = pathsInto(p.name, [...(node.select ?? [])]);
      if (into.length)
        out[p.name] = pickPaths(toWire(row[p.name], p, opts), into);
    }
  }
  for (const [navName, child] of Object.entries(node.expand)) {
    const nav = svc.navigation(type, navName);
    if (!nav)
      throw new HttpError(
        400,
        `${navName} is not a navigation property of ${type.name}`,
      );
    // Paged as the response is (see paging.ts), with a link to the rest
    const page = opts?.page && {
      size: opts.page.size,
      link: (skiptoken: number) =>
        expandLink(
          svc.entityUri(setName, type, row),
          navName,
          optionsOf(child),
          skiptoken,
        ),
    };
    const {
      rows,
      count,
      type: targetType,
      nextLink,
    } = svc.expandRows(row, type, nav, child, page);
    const nested = (r: Row) =>
      serialize(svc, r, nav.targetSet, targetType, child, opts);
    if (nav.isCollection) {
      if (child.count) out[`${navName}@odata.count`] = count;
      out[navName] = rows.map(nested);
      if (nextLink) out[`${navName}@odata.nextLink`] = nextLink;
    } else {
      out[navName] = rows[0] ? nested(rows[0]) : null;
    }
  }
  return out;
}

// The rest of the paths that go into name: "Addr", ["Addr/City", "Name"] -> ["City"]. A
// path that is name itself is "".
const pathsInto = (name: string, paths: string[]) =>
  paths
    .filter((p) => p === name || p.startsWith(`${name}/`))
    .map((p) => p.slice(name.length + 1));

// A complex value as $select's paths into it leave it: the fields they name, at any depth,
// in each item of a collection. A field a path ends at is whole.
function pickPaths(value: unknown, paths: string[]): unknown {
  if (value === null) return null;
  if (Array.isArray(value)) return value.map((v) => pickPaths(v, paths));
  const out: Record<string, unknown> = {};
  for (const [name, field] of Object.entries(
    value as Record<string, unknown>,
  )) {
    const into = pathsInto(name, paths);
    if (into.length)
      out[name] = into.includes("") ? field : pickPaths(field, into);
  }
  return out;
}

// An $expand node's options as a request writes them, for the link to the rest of an expanded
// collection: [["$filter", "..."], ["$expand", "Items($select=A;$top=2)"], ...]
function optionsOf(node: QueryNode): [string, string][] {
  const out: [string, string][] = [];
  if (node.filter) out.push(["$filter", node.filter]);
  if (node.search) out.push(["$search", node.search]);
  if (node.compute)
    out.push([
      "$compute",
      node.compute.map((c) => `${c.expression} as ${c.alias}`).join(","),
    ]);
  if (node.orderby) out.push(["$orderby", node.orderby]);
  if (node.skip !== undefined) out.push(["$skip", String(node.skip)]);
  if (node.top !== undefined) out.push(["$top", String(node.top)]);
  if (node.count) out.push(["$count", "true"]);
  if (node.select) out.push(["$select", [...node.select].join(",")]);
  const expand = Object.entries(node.expand).map(([name, child]) => {
    const inner = optionsOf(child).map(([k, v]) => `${k}=${v}`);
    return inner.length ? `${name}(${inner.join(";")})` : name;
  });
  if (expand.length) out.push(["$expand", expand.join(",")]);
  return out;
}

// What a context URL names setName's entities by: the set, or for a contained one, the path
// through its parent (OData 4.01 Part 1, 10.1 and 10.3): People('x')/Trips, as the set it's in
// is the server's own, in no $metadata. A collection's path comes with the request
// (opts.containedPath); an entity's, from its URL without its key: People('x')/Trips(1001).
function contextSet(
  svc: ODataService,
  setName: string,
  opts: ResponseOptions | undefined,
  entity?: { type: EntityType; row: Row },
): string {
  const contained = svc.model.entitySets[setName]?.contained;
  if (!contained) return setName;
  if (!entity) return opts?.containedPath ?? setName;
  const uri = svc
    .entityUri(setName, entity.type, entity.row)
    .slice(svc.servicePath.length + 1);
  const at = uri.lastIndexOf(`/${contained.navigation}(`);
  return at === -1
    ? setName
    : uri.slice(0, at + contained.navigation.length + 1);
}

// The select-list of a context URL, as $select and $expand shape the response (OData 4.01
// Part 1, 10.9 and 10.10): "(Name,Total,Category(Name))" for $select=Name,Total&$expand=
// Category($select=Name), with $compute's aliases among the names when they're selected. An
// expanded navigation is always listed, with what it selects or expands, or "()" when it
// does neither: $expand=Items($expand=Order) is "(Items(Order()))". A level with only
// expanded navigations has every property besides; one with neither has no list.
function selectList(node: QueryNode): string {
  if (!node.select && !Object.keys(node.expand).length) return "";
  const names = [...(node.select ?? [])].filter(
    (name) => !Object.hasOwn(node.expand, name),
  );
  for (const [name, child] of Object.entries(node.expand))
    names.push(`${name}(${selectList(child).slice(1, -1)})`);
  return `(${names.join(",")})`;
}

// ["Supplier/Name", "Supplier/City", "Total"] -> "Supplier(Name,City),Total"
function contextList(paths: string[]): string {
  const nested = new Map<string, string[]>();
  for (const path of paths) {
    const [head, ...rest] = path.split("/");
    const tails = nested.get(head) ?? [];
    if (rest.length) tails.push(rest.join("/"));
    nested.set(head, tails);
  }
  return [...nested]
    .map(([head, tails]) =>
      tails.length ? `${head}(${contextList(tails)})` : head,
    )
    .join(",");
}

// Sets out.Supplier.Name for "Supplier/Name". A collection navigation on the way is a list
// of the one entity the row was copied for (see withPaths in aggregation.ts):
// "Items/Material" is {"Items":[{"Material":...}]}
function setPath(
  out: Record<string, unknown>,
  path: string,
  value: unknown,
  collectionSegments: number[] = [],
) {
  const parts = path.split("/");
  let at = out;
  for (const [i, part] of parts.slice(0, -1).entries())
    at = collectionSegments.includes(i)
      ? ((at[part] ??= [{}]) as Record<string, unknown>[])[0]
      : ((at[part] ??= {}) as Record<string, unknown>);
  at[parts[parts.length - 1]] = value;
}

function json(
  status: number,
  body: unknown,
  opts: Partial<ResponseOptions> = {},
  extra?: Record<string, string>,
): ODataResponse {
  const ieee = opts.ieee754 ? ";IEEE754Compatible=true" : "";
  return {
    status,
    body,
    contentType: `application/json;odata.metadata=minimal${ieee}`,
    headers: extra,
  };
}

export {
  contextList,
  contextSet,
  json,
  pathsInto,
  pickPaths,
  selectList,
  serialize,
  setPath,
  toWire,
};
