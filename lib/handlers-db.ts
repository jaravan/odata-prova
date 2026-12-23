// What a handler reads and writes the data with (see handlers.ts): db.<EntitySet>, with find,
// all, where, insert, update and remove. Writes go through the server's own create, update and
// delete (see writes.ts): checked as an OData request is, with its status when refused (409
// for a key taken, 400 for a value that doesn't fit, 404 for an entity that isn't there), in
// the request's transaction, so they're undone with it and saved with it.
//
// Every entity db gives is a copy: changing it changes no data. Once the request has answered
// (after a timeout, a handler may still be running), db refuses every call.

import { suggest } from "./mock-rules.ts";
import { renewETag } from "./etag.ts";
import { isObject, propToInternal } from "./types.ts";
import { create, deleteEntity, update } from "./writes.ts";
import type { EntityType, Key, Row } from "./model.ts";
import type { ODataService } from "./service.ts";

// One entity set's entities, as a handler reads and writes them
interface EntitySetData {
  find(key: unknown): Row | undefined;
  all(): Row[];
  where(test: (entity: Row) => unknown): Row[];
  insert(entity: Record<string, unknown>): Row;
  update(entity: unknown, changes: Record<string, unknown>): Row;
  remove(entity: unknown): void;
}
type Data = Record<string, EntitySetData>;

const copy = (row: Row): Row => structuredClone(row);

// Names JavaScript looks up on any object it's given, which aren't a handler's mistake
const UNASKED = new Set(["then", "toJSON", "constructor", "inspect"]);

// The key of an entity a handler names: the entity itself (or any object with its key
// properties), or, for a key of one property, its value
function keyFrom(type: EntityType, entity: unknown, call: string): Key {
  if (isObject(entity)) {
    const missing = type.keys.filter((k) => entity[k] == null);
    if (missing.length)
      throw new Error(`${call}: the entity has no ${missing.join(", ")}`);
    return Object.fromEntries(
      type.keys.map((k) => [k, propToInternal(entity[k], type.properties[k])]),
    );
  }
  if (type.keys.length !== 1)
    throw new Error(
      `${call}: ${type.name}'s key has several properties (${type.keys.join(", ")}): give an object with them`,
    );
  const [k] = type.keys;
  return { [k]: propToInternal(entity, type.properties[k]) };
}

// The data API for one handler call. open(): whether its request is still running.
function handlerData(svc: ODataService, open: () => boolean): Data {
  const names = Object.values(svc.model.entitySets)
    .filter((es) => !es.contained)
    .map((es) => es.name);
  const sets = Object.create(null) as Data;
  for (const name of names) {
    const { type } = svc.entitySet(name);
    // Every call checks first that the request is still running
    const call = <T>(method: string, run: () => T): T => {
      if (!open())
        throw new Error(
          `db.${name}.${method}: the request has already answered, and its changes are done`,
        );
      return run();
    };
    sets[name] = {
      find: (key) =>
        call("find", () => {
          const row = svc.store.find(
            name,
            type,
            keyFrom(type, key, `db.${name}.find`),
          );
          return row && copy(row);
        }),
      all: () => call("all", () => svc.store.rows(name).map(copy)),
      where: (test) =>
        call("where", () => svc.store.rows(name).map(copy).filter(test)),
      insert: (entity) =>
        call("insert", () => copy(create(svc, name, type, entity))),
      update: (entity, changes) =>
        call("update", () => {
          const row = update(
            svc,
            name,
            type,
            keyFrom(type, entity, `db.${name}.update`),
            changes,
            false,
          );
          renewETag(svc.store, name, type, row);
          return copy(row);
        }),
      remove: (entity) =>
        call("remove", () =>
          deleteEntity(
            svc,
            name,
            type,
            keyFrom(type, entity, `db.${name}.remove`),
          ),
        ),
    };
  }
  // A name that isn't an entity set: said so, with the closest one, rather than JavaScript's
  // "Cannot read properties of undefined"
  // "then", "toJSON" and the like, which JavaScript itself looks for (await, console.log),
  // are simply not there.
  return new Proxy(sets, {
    get(target, prop) {
      if (typeof prop !== "string" || prop in target || UNASKED.has(prop))
        return target[prop as string];
      throw new Error(
        `db.${prop}: the model has no entity set of that name.${suggest(prop, names)}`,
      );
    },
  });
}

export { handlerData };
export type { Data, EntitySetData };
