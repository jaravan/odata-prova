// A request to a service, from its path to its answer (see dispatch in service.ts): handle
// reads the request and walks its resource path, the entity set and then its navigations,
// and hands it to what answers on where the walk ends: an operation (operations.ts), links
// ($ref and $links, see references.ts), a property, a collection, or an entity (see
// dispatch-answers.ts).

import { utf8 } from "./bytes.ts";
import { HttpError, checkFormat, decodeUrl, own } from "./query.ts";
import { parseSegments, parseKey, type Segment } from "./resource-path.ts";
import { deltaResponse } from "./delta.ts";
import { referenceRequest } from "./references.ts";
import { pageSizeFor, requestLink } from "./paging.ts";
import {
  operationImport,
  boundOperation,
  callOperation,
} from "./operations.ts";
import type { RequestHeaders } from "./protocol.ts";
import type { ODataService } from "./service.ts";
import type {
  AnyNavigation,
  EntityType,
  ODataResponse,
  Property,
  QueryNode,
  ResponseOptions,
  Row,
} from "./model.ts";
import {
  checkOneEntity,
  collectionRequest,
  countRequest,
  entityRequest,
  propertyRequest,
} from "./dispatch-answers.ts";

// A URL as a header can hold it: a key's spaces, control and non-ASCII characters
// percent-encoded, as UTF-8 bytes (a lone surrogate too, as U+FFFD)
const headerUrl = (url: string) =>
  url.replace(/[^\x21-\x7E]/gu, (c) =>
    [...utf8(c)]
      .map((b) => `%${b.toString(16).toUpperCase().padStart(2, "0")}`)
      .join(""),
  );

// The request as handle has read it
interface Request {
  svc: ODataService;
  method: string;
  path: string;
  query: Record<string, unknown>;
  body: unknown;
  headers: RequestHeaders;
  q: QueryNode;
  opts: ResponseOptions;
  segments: Segment[];
  pageSize: { size: number; applied: boolean };
  wantsMinimal: boolean;
  wantsRepresentation: boolean;
}

// Where the walk ended: an entity set's or a navigation's rows, and parent, the entity the
// last navigation started from
interface Position {
  setName: string;
  type: EntityType;
  rows: readonly Row[];
  parent?: { row: Row; type: EntityType; nav: AnyNavigation; setName: string };
}

function handle(
  svc: ODataService,
  method: string,
  path: string,
  query: Record<string, unknown>,
  body: unknown,
  headers: RequestHeaders,
): ODataResponse | Promise<ODataResponse> {
  // Both decoded alike: a service path is encoded for the URLs it goes in
  const root = decodeUrl(svc.servicePath);
  if (!path.startsWith(root)) throw new HttpError(404, `Not found: ${path}`);
  const resourcePath = path
    .slice(root.length)
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
  const protocol = svc.protocol;
  const opts: ResponseOptions = {
    ieee754: /IEEE754Compatible=true/i.test(
      `${String(headers.accept || "")} ${String(query.$format || "")}`,
    ),
    prefer: String(headers.prefer || ""),
  };
  const pageSize = pageSizeFor(svc.pageSize, protocol.version, opts.prefer);
  if (method === "GET" && pageSize.size)
    opts.page = {
      size: pageSize.size,
      link: (skiptoken) => requestLink(path, query, { $skiptoken: skiptoken }),
    };
  const wantsMinimal = /return=minimal/i.test(opts.prefer);
  const wantsRepresentation = /return=representation/i.test(opts.prefer);

  if (resourcePath === "") {
    if (method !== "GET") throw new HttpError(405, "Method not allowed");
    checkFormat(query);
    return protocol.serviceDocument(svc);
  }
  // A POST has its own route: one here is inside a $batch, where it names nothing
  if (resourcePath === "$batch" && method !== "POST")
    throw new HttpError(405, "$batch is a POST");
  if (resourcePath === "$metadata") {
    if (method !== "GET") throw new HttpError(405, "Method not allowed");
    checkFormat(query, "XML");
    return {
      status: 200,
      contentType: "application/xml",
      body: svc.metadataXml,
    };
  }

  for (const [name, value] of Object.entries(query))
    if (Array.isArray(value) && /^[$!]/.test(name))
      throw new HttpError(400, `${name} is given more than once`);
  const q = protocol.parseQueryOptions(query);
  const segments = parseSegments(resourcePath);
  let wantCount = false,
    wantValue = false;
  if (segments[segments.length - 1]?.name === "$count") {
    wantCount = true;
    segments.pop();
  }
  if (segments[segments.length - 1]?.name === "$value") {
    wantValue = true;
    segments.pop();
  }
  // The links of a navigation rather than its entities: V4's Nav/$ref, V2's $links/Nav
  let wantRefs = false;
  if (protocol.version === "4.0" && segments.at(-1)?.name === "$ref") {
    wantRefs = true;
    segments.pop();
  }
  const linksAt = segments.findIndex((s) => s.name === "$links");
  if (protocol.version === "2.0" && linksAt !== -1) {
    if (linksAt === 0 || linksAt !== segments.length - 2)
      throw new HttpError(
        400,
        "$links goes between an entity and a navigation",
      );
    wantRefs = true;
    segments.splice(linksAt, 1);
  }

  // /$count, /$value and /$ref alone: what's left names nothing
  if (!segments.length)
    throw new HttpError(404, `${resourcePath} needs a resource to apply to`);

  const request: Request = {
    svc,
    method,
    path,
    query,
    body,
    headers,
    q,
    opts,
    segments,
    pageSize,
    wantsMinimal,
    wantsRepresentation,
  };

  // Operation imports: /Name, /Name(a=1) (V4 functions), /Name?a=1 (V2)
  const first = segments[0].name;
  const imported =
    !own(svc.model.entitySets, first) && operationImport(svc, first);
  if (imported) {
    if (segments.length > 1 || wantCount || wantValue)
      throw new HttpError(
        501,
        `Path segments after ${first} are not supported`,
      );
    return callOperation(
      svc,
      method,
      imported,
      undefined,
      segments[0].keyText,
      body,
      query,
      q,
      opts,
      headers,
    );
  }
  if (
    protocol.version === "2.0" &&
    first === svc.model.draftAdminSetV2?.name &&
    !wantCount &&
    !wantValue &&
    !wantRefs
  )
    return draftAdminRequest(request);
  // A contained set is reached only through its navigation (see resolveContainment)
  if (
    !own(svc.model.entitySets, first) ||
    svc.model.entitySets[first].contained
  )
    throw new HttpError(404, `${first} is not an entity set or operation`);

  // Walk: entity set, then navigation properties, keeping the current row/collection.
  const start = svc.entitySet(first);
  let type = start.type;
  let setName = start.set.name;
  let rows = svc.store.rows(setName);
  let row: Row | undefined = undefined; // defined when the current position is a single entity
  const key = parseKey(segments[0].keyText, type, svc.protocol, svc.model);
  // When POSTing to Parent(key)/Nav
  let parentForCreate:
    | { row: Row; type: EntityType; nav: AnyNavigation; setName: string }
    | undefined = undefined;
  if (key) {
    row = svc.store.find(setName, type, key);
    if (!row) throw new HttpError(404, `${type.name} not found`);
  }

  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i];
    // Bound operations: Set(key)/NS.Name or Set/NS.Name, with (a=1) for V4 functions
    const op =
      !svc.navigation(type, seg.name) &&
      !own(type.properties, seg.name) &&
      boundOperation(svc, seg.name, type, row === undefined);
    if (op) {
      if (i !== segments.length - 1 || wantCount || wantValue)
        throw new HttpError(
          501,
          `Path segments after ${seg.name} are not supported`,
        );
      return callOperation(
        svc,
        method,
        op,
        { setName, type, row, rows },
        seg.keyText,
        body,
        query,
        q,
        opts,
        headers,
      );
    }
    if (row === undefined)
      throw new HttpError(400, `Cannot navigate ${seg.name} on a collection`);
    const nav = svc.navigation(type, seg.name);
    if (!nav) {
      // Plain property access: Set(key)/Prop or Set(key)/Prop/$value, and on through a
      // complex value: Set(key)/Address/City
      let prop = own(type.properties, seg.name);
      let holder: Row | null = row;
      let field = "";
      if (prop?.isCollection && i < segments.length - 1)
        throw new HttpError(
          400,
          `${prop.name} is a collection: a path can't go on through it`,
        );
      while (prop?.complexType && i < segments.length - 1) {
        const next: Property | undefined = own(
          prop.complexType.properties,
          segments[i + 1].name,
        );
        if (!next)
          throw new HttpError(
            404,
            `${segments[i + 1].name} is not a field of ${prop.complexType.name}`,
          );
        holder = (holder?.[prop.name] ?? null) as Row | null;
        field += `/${prop.name}`;
        prop = next;
        i++;
        if (prop.isCollection && i < segments.length - 1)
          throw new HttpError(
            400,
            `${prop.name} is a collection: a path can't go on through it`,
          );
      }
      if (!prop || i !== segments.length - 1)
        throw new HttpError(
          404,
          `${seg.name} is not a property or navigation of ${type.name}`,
        );
      if (wantRefs)
        throw new HttpError(400, `${seg.name} is a property, not a navigation`);
      return propertyRequest(
        request,
        { setName, type, row, holder, field },
        prop,
        wantValue,
        wantCount,
      );
    }
    if (nav.draft === "admin" && method !== "GET")
      throw new HttpError(405, `${nav.name} is read-only`);
    const related = svc.related(row, type, nav);
    parentForCreate = { row, type, nav, setName };
    setName = nav.targetSet;
    type = related.type;
    rows = related.rows;
    row = undefined;
    const segKey = parseKey(seg.keyText, type, svc.protocol, svc.model);
    if (segKey) {
      const segType = type;
      row = rows.find((r) => svc.store.matchesKey(segType, r, segKey));
      if (!row) throw new HttpError(404, `${type.name} not found`);
    } else if (!nav.isCollection) {
      row = rows[0];
      checkOneEntity(q);
      if (!row && method === "GET") return protocol.nullEntity();
    }
  }

  if (wantRefs) {
    if (!parentForCreate || segments.length < 2)
      throw new HttpError(400, "Links are a navigation's: Set(key)/Nav/$ref");
    return referenceRequest(
      svc,
      method,
      parentForCreate,
      row,
      !!segments.at(-1)!.keyText,
      body,
      query,
    );
  }

  // A property's /$value was answered above: this is an entity's or a collection's, a media
  // resource's content, which the server has none of
  if (wantValue)
    throw new HttpError(
      501,
      "$value of an entity (its media content) is not supported; a property's /$value is",
    );

  if (q.deltatoken !== undefined) {
    if (method !== "GET" || row !== undefined || segments.length !== 1)
      throw new HttpError(
        400,
        "A delta token applies to reading an entity set",
      );
    return deltaResponse(svc, setName, type, q, opts, (token) =>
      requestLink(path, query, {
        $skiptoken: undefined,
        ...protocol.deltaOption!(token),
      }),
    );
  }

  if (q.apply && (method !== "GET" || row !== undefined))
    throw new HttpError(400, "$apply applies to reading a collection only");
  if (row !== undefined) checkOneEntity(q);

  if (wantCount && row !== undefined)
    throw new HttpError(400, "$count applies to a collection, not an entity");
  if (wantCount) return countRequest(request, { setName, type, rows });

  const at = { setName, type, rows, parent: parentForCreate };
  return row === undefined
    ? collectionRequest(request, at)
    : entityRequest(request, { ...at, row });
}

// V2's set of the draft administrative data CAP contains in each draft (see draftAdminSetV2
// in draft.ts): its records, read-only, as an entity's DraftAdministrativeData links to them
function draftAdminRequest(request: Request): ODataResponse {
  const { svc, method, segments, q, opts } = request;
  const { name, entityType } = svc.model.draftAdminSetV2!;
  if (method !== "GET") throw new HttpError(405, `${name} is read-only`);
  if (segments.length > 1)
    throw new HttpError(
      404,
      `${segments[1].name} is not a property or navigation of ${name}`,
    );
  const type = svc.model.entityTypes[entityType];
  const rows = svc.drafts.admins();
  const key = parseKey(segments[0].keyText, type, svc.protocol, svc.model);
  if (!key) return svc.collectionResponse(rows, name, type, q, opts);
  const row = rows.find((r) => svc.store.matchesKey(type, r, key));
  if (!row) throw new HttpError(404, `${type.name} not found`);
  return entityRequest(request, { setName: name, type, rows, row });
}

export { handle, headerUrl };
export type { Position, Request };
