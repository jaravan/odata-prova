// v4 response characteristics: @odata.context/@odata.count/value, plain ISO dates,
// bare URL literals with no type prefix (2025-01-20, raw GUIDs), $count=true, $search, and
// $expand with its own options nested in parens. Its URLs are read in v4-query.ts, its
// responses written in v4-payload.ts.

import type { Protocol } from "../protocol.ts";
import { v4Details } from "../messages.ts";
import {
  HttpError,
  checkSelect,
  checkSelectPath,
  errorCode,
} from "../query.ts";
import {
  expandAll,
  keyLiteral,
  matchBareLiteral,
  parseLiteral,
  parseQueryOptions,
  typedLiteralPrefixes,
} from "./v4-query.ts";
import {
  contextList,
  contextSet,
  json,
  pathsInto,
  pickPaths,
  selectList,
  serialize,
  setPath,
  toWire,
} from "./v4-payload.ts";

const version = "4.0";

const headers: Record<string, string> = { "OData-Version": "4.0" };

const v4: Protocol = {
  version,
  headers,
  typedLiteralPrefixes,
  matchBareLiteral,
  parseLiteral,
  keyLiteral,
  parseQueryOptions,
  serviceDocument(svc) {
    return json(200, {
      "@odata.context": `${svc.servicePath}/$metadata`,
      value: Object.values(svc.model.entitySets)
        .filter((es) => !es.contained && !es.unlisted)
        .map(({ name }) => ({
          name,
          kind: "EntitySet",
          url: name,
        })),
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
    node = expandAll(svc, type, node);
    checkSelect(svc, type, node);
    const body: Record<string, unknown> = {
      "@odata.context": `${svc.servicePath}/$metadata#${contextSet(svc, setName, opts)}${selectList(node)}`,
    };
    if (count !== undefined) body["@odata.count"] = count;
    body.value = rows.map((r) => serialize(svc, r, setName, type, node, opts));
    if (nextLink) body["@odata.nextLink"] = nextLink;
    if (deltaLink) body["@odata.deltaLink"] = deltaLink;
    return json(200, body, opts);
  },
  deltaOption(token) {
    return { $deltatoken: token };
  },
  // A delta response, in the OData 4.0 JSON format: the entities added or changed, then one
  // $deletedEntity entry for each that's gone, and the next delta link
  delta(svc, { rows, removed, deltaLink }, setName, type, node, opts) {
    node = expandAll(svc, type, node);
    checkSelect(svc, type, node);
    const context = `${svc.servicePath}/$metadata#${setName}`;
    return json(
      200,
      {
        "@odata.context": `${context}/$delta`,
        value: [
          ...rows.map((r) => serialize(svc, r, setName, type, node, opts)),
          ...removed.map(({ row, reason }) => ({
            "@odata.context": `${context}/$deletedEntity`,
            id: svc.entityUri(setName, type, row),
            reason,
          })),
        ],
        "@odata.deltaLink": deltaLink,
      },
      opts,
    );
  },
  // Rows of an $apply's result type: no key and so no ETag, and the context lists the
  // properties, e.g. $metadata#PurchaseOrderSet(Currency,Total). Each row has the ones it
  // holds: a concat's rows come from different sequences. A path a groupby grouped by is
  // nested, as the navigations it follows: "Supplier/Name" is {"Supplier":{"Name":...}},
  // and Supplier(Name) in the context. A row that is one of the entities is written as one,
  // with its ETag and node's $select and $expand (see the Protocol interface).
  aggregated(
    svc,
    { rows, count, nextLink },
    setName,
    type,
    node,
    entities,
    opts,
  ) {
    node = expandAll(svc, entities.type, node);
    const select = node.select;
    const paths = [...(select ?? [])];
    const names = Object.keys(type.properties);
    // A $select of a navigation (Supplier) picks the paths through it; one of a path into a
    // complex value (Addr/City), that field of it
    const whole = (name: string) =>
      !select || select.has("*") || select.has(name.split("/")[0]);
    const fields = (name: string) =>
      whole(name) ? [] : pathsInto(name, paths);
    for (const name of paths)
      if (name.includes("/")) checkSelectPath(svc, type, name);
      else if (
        name !== "*" &&
        !names.some((n) => n.split("/")[0] === name) &&
        !svc.navigation(entities.type, name)
      )
        throw new HttpError(
          400,
          `${name} is not a property of the $apply result`,
        );
    const props = Object.values(type.properties).filter(
      (p) => whole(p.name) || fields(p.name).length,
    );
    // Supplier(Name) for the paths through a navigation, Addr/City as it is
    const listed = [
      contextList(props.filter((p) => whole(p.name)).map((p) => p.name)),
      ...props.flatMap((p) => fields(p.name).map((f) => `${p.name}/${f}`)),
    ].filter(Boolean);
    const body: Record<string, unknown> = {
      "@odata.context": `${svc.servicePath}/$metadata#${contextSet(svc, setName, opts)}(${listed.join(",")})`,
    };
    if (count !== undefined) body["@odata.count"] = count;
    body.value = rows.map((r) => {
      if (entities.has(r))
        return serialize(svc, r, setName, entities.type, node, opts);
      const out: Record<string, unknown> = {};
      for (const p of props)
        if (Object.hasOwn(r, p.name)) {
          const value = toWire(r[p.name], p, opts);
          const into = fields(p.name);
          setPath(
            out,
            p.name,
            into.length ? pickPaths(value, into) : value,
            p.collectionSegments,
          );
        }
      return out;
    });
    if (nextLink) body["@odata.nextLink"] = nextLink;
    return json(200, body, opts);
  },
  entity(svc, row, setName, type, node, status = 200, extra, opts) {
    node = expandAll(svc, type, node);
    checkSelect(svc, type, node);
    const body = {
      "@odata.context": `${svc.servicePath}/$metadata#${contextSet(svc, setName, opts, { type, row })}${selectList(node)}/$entity`,
      ...serialize(svc, row, setName, type, node, opts),
    };
    const etag = svc.etag(setName, row);
    return json(status, body, opts, etag ? { ...extra, ETag: etag } : extra);
  },
  nullEntity() {
    return { status: 204 };
  },
  references(svc, uris, single) {
    const context = `${svc.servicePath}/$metadata#`;
    if (single)
      return json(200, {
        "@odata.context": `${context}$ref`,
        "@odata.id": uris[0],
      });
    return json(200, {
      "@odata.context": `${context}Collection($ref)`,
      value: uris.map((uri) => ({ "@odata.id": uri })),
    });
  },
  // Non-entity result of an operation: a complex value is the body; a primitive or a
  // collection is in "value"
  operationValue(svc, op, returnType, value, opts) {
    const context = `${svc.servicePath}/$metadata#${returnType.type}`;
    const wire = toWire(value, returnType, opts);
    if (returnType.complexType && !returnType.isCollection)
      return json(
        200,
        { "@odata.context": context, ...(wire as object) },
        opts,
      );
    return json(200, { "@odata.context": context, value: wire }, opts);
  },
  property(svc, entityUri, prop, value, opts) {
    return json(
      200,
      {
        "@odata.context": `${svc.servicePath}/$metadata#${entityUri.slice(svc.servicePath.length + 1)}/${prop.name}`,
        value: toWire(value, prop, opts),
      },
      opts,
    );
  },
  error(status, message, code = errorCode(status), { target, details } = {}) {
    return json(status, {
      error: {
        code,
        message,
        ...(target !== undefined && { target }),
        ...(details && { details: v4Details(details) }),
      },
    });
  },
};

export default v4;
