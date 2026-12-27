// What answers a request where its resource path ends (see handle in dispatch.ts): a
// property or its value, a $count, a collection, or an entity, read or written.

import { fromBase64 } from "./bytes.ts";
import { specialFloat, withPrecision } from "./types.ts";
import { HttpError, checkSelect, newNode, own } from "./query.ts";
import { checkIfMatch, notModified, renewETag } from "./etag.ts";
import { applyQuery } from "./apply-query.ts";
import { snapshot, tracksChanges } from "./delta.ts";
import { addLink } from "./links.ts";
import { requestLink } from "./paging.ts";
import { create, update, deleteEntity } from "./writes.ts";
import type { ODataService } from "./service.ts";
import type {
  EntityType,
  ODataResponse,
  Property,
  PropertyValue,
  QueryNode,
  Row,
} from "./model.ts";
import { headerUrl, type Position, type Request } from "./dispatch.ts";

// The navigations a deep insert's body created entities through, nested as in the body: its
// response is expanded as deep (OData 4.01), so the client gets them as the server set them.
// A navigation $expand names keeps its options; V2's links by reference ({ __metadata })
// create nothing.
function deepInsertExpand(
  svc: ODataService,
  type: EntityType,
  body: unknown,
  node: QueryNode,
): QueryNode {
  if (!body || typeof body !== "object") return node;
  const fields = body as Record<string, unknown>;
  const expand = { ...node.expand };
  for (const nav of Object.values(type.navigations)) {
    let value = own(fields, nav.name);
    if (
      value &&
      typeof value === "object" &&
      Array.isArray((value as { results?: unknown }).results)
    )
      value = (value as { results: unknown[] }).results;
    const created = (
      Array.isArray(value) ? (value as unknown[]) : [value]
    ).filter(
      (v): v is object =>
        !!v &&
        typeof v === "object" &&
        Object.keys(v).some((k) => k !== "__metadata"),
    );
    if (!created.length || expand[nav.name]) continue;
    const target = svc.model.entityTypes[nav.targetType];
    expand[nav.name] = created.reduce<QueryNode>(
      (n, v) => deepInsertExpand(svc, target, v, n),
      newNode(),
    );
  }
  return { ...node, expand };
}

// A property of an entity: Set(key)/Prop, its raw value with /$value, or a collection's size
// with /$count
// What only a collection has. Left to pass on one entity, a mistake in it would go unseen.
const COLLECTION_OPTIONS = [
  "filter",
  "orderby",
  "search",
  "top",
  "skip",
  "skiptoken",
] as const;

function checkOneEntity(q: QueryNode): void {
  for (const option of COLLECTION_OPTIONS)
    if (q[option] !== undefined)
      throw new HttpError(400, `$${option} applies to a collection`);
  if (q.count) throw new HttpError(400, "$count applies to a collection");
}

function propertyRequest(
  request: Request,
  at: {
    setName: string;
    type: EntityType;
    row: Row;
    // What holds the property, a complex value on the way to it, and the path to that
    holder: Row | null;
    field: string;
  },
  prop: Property,
  wantValue: boolean,
  wantCount: boolean,
): ODataResponse {
  const { svc, method, q, opts } = request;
  const { setName, type, row, holder, field } = at;
  if (method !== "GET") throw new HttpError(405, "Method not allowed");
  if (q.apply)
    throw new HttpError(400, "$apply applies to reading a collection only");
  // A collection property pages; there's nothing else to do to a value
  const refused = prop.isCollection
    ? (["filter", "orderby", "search"] as const)
    : COLLECTION_OPTIONS;
  for (const option of refused)
    if (q[option] !== undefined)
      throw new HttpError(400, `$${option} doesn't apply to ${prop.name}`);
  if (q.count)
    throw new HttpError(400, `$count=true doesn't apply to ${prop.name}`);
  if (q.select || Object.keys(q.expand).length)
    throw new HttpError(400, `$select and $expand don't apply to ${prop.name}`);
  let value = holder?.[prop.name] ?? null;
  if (prop.isCollection && Array.isArray(value) && !wantCount) {
    const start = q.skip ?? 0;
    value = value.slice(start, q.top === undefined ? undefined : start + q.top);
  }
  if (wantCount && !prop.isCollection)
    throw new HttpError(
      400,
      `$count applies to a collection, not ${prop.name}`,
    );
  // V2 has no collection properties: its property() answers for that
  if (wantCount && svc.protocol.version === "4.0")
    return {
      status: 200,
      contentType: "text/plain",
      body: String((value as PropertyValue[]).length),
    };
  if (wantValue && (prop.isCollection || prop.complexType))
    throw new HttpError(400, `$value applies to a primitive, not ${prop.name}`);
  // V4's null property has no body; V2 keeps its { d: { Name: null } }
  if (value === null && svc.protocol.version === "4.0") return { status: 204 };
  if (
    wantValue &&
    value !== null &&
    /^Edm\.(DateTimeOffset|TimeOfDay)$/.test(prop.type)
  )
    return {
      status: 200,
      contentType: "text/plain",
      body: withPrecision(value, prop.precision),
    };
  if (wantValue && prop.type === "Edm.Binary" && value !== null)
    return {
      status: 200,
      contentType: "application/octet-stream",
      body: fromBase64(String(value)),
    };
  if (wantValue)
    return {
      status: 200,
      contentType: "text/plain",
      body: value === null ? "" : specialFloat(value) || String(value),
    };
  return svc.protocol.property(
    svc,
    `${svc.entityUri(setName, type, row)}${field}`,
    prop,
    value,
    opts,
  );
}

// A collection's /$count: the rows its $filter, $search and $apply leave, without $top and
// $skip
function countRequest(request: Request, at: Position): ODataResponse {
  const { svc, method, q } = request;
  if (method !== "GET") throw new HttpError(405, "Method not allowed");
  checkSelect(svc, at.type, q);
  const { rows, type } = svc.computed(at, q);
  const applied = svc.applied(rows, type, q);
  const { results } = applyQuery(svc, applied.rows, applied.type, {
    ...q,
    top: undefined,
    skip: undefined,
  });
  return {
    status: 200,
    contentType: "text/plain",
    body: String(results.length),
  };
}

// A collection: GET reads it, POST creates an entity in it
function collectionRequest(request: Request, at: Position): ODataResponse {
  const {
    svc,
    method,
    path,
    query,
    body,
    q,
    opts,
    segments,
    pageSize,
    wantsMinimal,
  } = request;
  const { setName, type, rows, parent: parentForCreate } = at;
  const protocol = svc.protocol;
  switch (method) {
    case "GET": {
      const tracked =
        segments.length === 1 && tracksChanges(svc, setName, opts.prefer, q);
      if (tracked)
        opts.deltaLink = () =>
          requestLink(path, query, {
            $skiptoken: undefined,
            ...protocol.deltaOption!(
              svc.deltaTokens.issue(
                snapshot(svc, setName, type, svc.store.rows(setName), q),
              ),
            ),
          });
      if (svc.model.entitySets[setName]?.contained && parentForCreate)
        opts.containedPath = `${svc
          .entityUri(
            parentForCreate.setName,
            parentForCreate.type,
            parentForCreate.row,
          )
          .slice(svc.servicePath.length + 1)}/${parentForCreate.nav.name}`;
      const response = svc.collectionResponse(rows, setName, type, q, opts);
      const applied = [
        ...(pageSize.applied ? [`odata.maxpagesize=${pageSize.size}`] : []),
        ...(tracked ? ["odata.track-changes"] : []),
      ];
      if (applied.length)
        response.headers = {
          ...response.headers,
          "Preference-Applied": applied.join(", "),
        };
      return response;
    }
    case "POST": {
      checkOneEntity(q);
      checkSelect(svc, type, q);
      const parent = parentForCreate;
      const preset: Row = parent
        ? Object.fromEntries(
            parent.nav.join.map(([src, tgt]) => [tgt, parent.row[src]]),
          )
        : {};
      const created = svc.model.entitySets[setName].draft
        ? svc.drafts.create(setName, type, parentForCreate, body, preset)
        : create(svc, setName, type, body, preset);
      // Through a link set: the new entity is linked to the one it's created under
      if (parent && "links" in parent.nav && parent.nav.links)
        addLink(svc.model, svc.store, parent.nav, parent.row, created);
      const location = headerUrl(svc.entityUri(setName, type, created));
      if (wantsMinimal)
        return {
          status: 204,
          headers: {
            Location: location,
            // With no body, this says which entity it is, in V4
            ...(protocol.version === "4.0"
              ? { "OData-EntityId": location }
              : {}),
            "Preference-Applied": "return=minimal",
          },
        };
      return protocol.entity(
        svc,
        created,
        setName,
        type,
        deepInsertExpand(svc, type, body, q),
        201,
        { Location: location },
        opts,
      );
    }
    default:
      throw new HttpError(405, `${method} not allowed on a collection`);
  }
}

// One entity: GET reads it, PUT, PATCH and MERGE change it, DELETE deletes it
function entityRequest(
  request: Request,
  at: Position & { row: Row },
): ODataResponse {
  const {
    svc,
    method,
    body,
    headers,
    q,
    opts,
    wantsMinimal,
    wantsRepresentation,
  } = request;
  const { setName, type, row } = at;
  const protocol = svc.protocol;
  switch (method) {
    case "GET": {
      if (notModified(svc.model, setName, row, headers, svc.etags))
        return {
          status: 304,
          headers: {
            ...(svc.etag(setName, row)
              ? { ETag: svc.etag(setName, row)! }
              : {}),
          },
        };
      const computed = svc.computed({ rows: [row], type }, q);
      return protocol.entity(
        svc,
        computed.rows[0],
        setName,
        computed.type,
        q,
        200,
        undefined,
        opts,
      );
    }
    case "PUT":
    case "PATCH":
    case "MERGE": {
      checkSelect(svc, type, q);
      const draft = svc.model.entitySets[setName].draft;
      checkIfMatch(svc.model, setName, row, headers, svc.etags, !draft);
      const updated = update(
        svc,
        setName,
        type,
        svc.keyOf(type, row),
        draft ? svc.drafts.beforeUpdate(setName, type, row, body) : body,
        method === "PUT",
        !!draft,
      );
      renewETag(svc.store, setName, type, updated);
      if (draft) svc.drafts.afterUpdate(updated);
      if (wantsRepresentation)
        return protocol.entity(
          svc,
          updated,
          setName,
          type,
          q,
          200,
          { "Preference-Applied": "return=representation" },
          opts,
        );
      // The new ETag, so the client can send the next change without reading it first
      const etag = svc.etag(setName, updated);
      return {
        status: 204,
        headers: {
          ...(wantsMinimal ? { "Preference-Applied": "return=minimal" } : {}),
          ...(etag ? { ETag: etag } : {}),
        },
      };
    }
    case "DELETE": {
      if (q.select || Object.keys(q.expand).length)
        throw new HttpError(400, "$select and $expand don't apply to a DELETE");
      const draft = svc.model.entitySets[setName].draft;
      checkIfMatch(svc.model, setName, row, headers, svc.etags, !draft);
      if (draft) svc.drafts.delete(setName, type, row);
      else deleteEntity(svc, setName, type, svc.keyOf(type, row));
      return { status: 204 };
    }
    default:
      throw new HttpError(405, `${method} not allowed on an entity`);
  }
}

export {
  checkOneEntity,
  collectionRequest,
  countRequest,
  entityRequest,
  propertyRequest,
};
