// Creates, updates and deletes entities in the store: required values, deep insert and its
// rollback, links to existing entities (see references.ts), and cascading deletes. Drafts
// write through here too (see draft.ts).

import {
  LongNumber,
  isObject,
  isNumericType,
  joinText,
  propToInternal,
} from "./types.ts";
import { randomUUID } from "node:crypto";
import { HttpError, own } from "./query.ts";
import { nextETag } from "./etag.ts";
import type {
  AnyNavigation,
  ComplexType,
  EntitySet,
  EntityType,
  Key,
  Model,
  Navigation,
  Property,
  Row,
  TypedElement,
} from "./model.ts";
import type { Store } from "./store.ts";
import { addLink, unlink } from "./links.ts";
import {
  changeable,
  link,
  resolveReference,
  unlink as removeLink,
  type ReferenceHost,
} from "./references.ts";

// What the writes use of the service (the ODataService in service.ts)
export interface WriteHost extends ReferenceHost {
  model: Model;
  store: Store;
  entitySet(name: string): { set: EntitySet; type: EntityType };
  keyOf(type: EntityType, row: Row): Key;
  related(
    row: Row,
    type: EntityType,
    nav: AnyNavigation,
  ): { type: EntityType; rows: Row[] };
}

// V2's reference to an entity in a body: {"__metadata": {"uri": "Photos(2)"}} and nothing else
function isUri(value: unknown): value is { __metadata: { uri: string } } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  const meta = (value as { __metadata?: { uri?: unknown } }).__metadata;
  return keys.length === 1 && typeof meta?.uri === "string";
}

// The links a body sets to existing entities: Nav@odata.bind (V4: a URL, or a list of them
// for a collection), or, in a V2 create, a navigation holding only references. field: the
// body's field the link came from.
function bindsOf(
  svc: WriteHost,
  type: EntityType,
  fields: Record<string, unknown>,
): { field: string; nav: Navigation; targets: Row[] }[] {
  const out: { field: string; nav: Navigation; targets: Row[] }[] = [];
  for (const [field, value] of Object.entries(fields)) {
    // Nav@bind is OData 4.01's spelling
    const bind = /^(.+)@(?:odata\.)?bind$/.exec(field);
    let name: string, urls: unknown;
    if (bind) [name, urls] = [bind[1], value];
    else {
      // V2: {"Nav": {"__metadata": {"uri": ...}}}, or a list (or {results}) of them
      const list = Array.isArray(value)
        ? value
        : (value as { results?: unknown[] } | null)?.results;
      if (!own(type.navigations, field)) continue;
      if (isUri(value)) [name, urls] = [field, value.__metadata.uri];
      else if (Array.isArray(list) && list.length && list.every(isUri))
        [name, urls] = [field, list.map((u) => u.__metadata.uri)];
      else continue;
    }
    const nav = own(type.navigations, name);
    if (!nav)
      throw new HttpError(
        400,
        `${name} is not a navigation of ${type.name}`,
        "InvalidReference",
      );
    changeable(type, nav);
    // null removes a single-valued navigation's link: no target
    if (urls === null && !nav.isCollection) {
      out.push({ field, nav, targets: [] });
      continue;
    }
    if (nav.isCollection !== Array.isArray(urls))
      throw new HttpError(
        400,
        `${field} must be ${nav.isCollection ? "a list of URLs" : "one URL"}`,
        "InvalidReference",
      );
    const targets = (Array.isArray(urls) ? urls : [urls]).map((url: unknown) =>
      resolveReference(svc, url, nav),
    );
    out.push({ field, nav, targets });
  }
  return out;
}

// A link's foreign key on the entity's own side, as values to create it with
function boundValues(binds: ReturnType<typeof bindsOf>): Row {
  const values: Row = {};
  for (const { nav, targets } of binds)
    if (!nav.links && nav.dependentSide === "source" && targets.length)
      for (const [src, tgt] of nav.join) values[src] = targets[0][tgt];
  return values;
}

// A body is checked against its type before anything in it is converted, as a real service
// does: a field the type doesn't have, or a value of the wrong JSON type (123 for a string,
// "true" for a boolean), is a 400. The conversion alone would drop the one and store the
// other as "123", since it also reads CSV cells, where every value is a string. A field
// with an @ is an annotation (@odata.etag, Nav@odata.bind), and __metadata is V2's.
// An open type may hold undeclared properties, and so may a value naming its own type with
// @odata.type (a derived type's): those are let through, and not stored, as before.
function checkFields(
  type: EntityType | ComplexType,
  fields: Record<string, unknown>,
): void {
  const open = type.openType || "@odata.type" in fields;
  for (const [name, value] of Object.entries(fields)) {
    if (name.includes("@") || name === "__metadata") continue;
    if ("navigations" in type) {
      if (own(type.navigations, name)) continue;
      if (type.disabledNavigations && own(type.disabledNavigations, name))
        continue;
    }
    const prop = own(type.properties, name);
    if (!prop && open) continue;
    if (!prop)
      throw new HttpError(
        400,
        `${type.name} has no property ${name}`,
        "InvalidProperty",
      );
    checkProperty(prop, value);
  }
}

// A property's value in a body, or an action parameter's (see operations.ts): a collection
// is an array, and each of its items is checked
function checkProperty(prop: TypedElement, value: unknown): void {
  if (prop.isCollection && value !== null && !Array.isArray(value))
    throw new HttpError(400, `${prop.name}: expected an array`, "InvalidValue");
  for (const v of prop.isCollection ? (value as unknown[]) || [] : [value])
    checkValue(prop, v);
}

// Numbers may come as strings: Int64 and Decimal do in V2 and with IEEE754Compatible, and
// V2 clients send the others so too. Whether the text is a number is the conversion's check.
// A string longer than its MaxLength is a 400 too, as CAP has it ("max" has no limit).
function checkValue(prop: TypedElement, value: unknown): void {
  if (value === null) return;
  // A complex type's value, or an entity's (an action's parameter can be one)
  const structured = prop.complexType || prop.entityType;
  if (structured) {
    if (
      typeof value !== "object" ||
      Array.isArray(value) ||
      value instanceof LongNumber
    )
      throw new HttpError(
        400,
        `${prop.name}: expected an object`,
        "InvalidValue",
      );
    checkFields(structured, value as Record<string, unknown>);
    return;
  }
  const max = Number(prop.maxLength);
  if (
    prop.elementType === "Edm.String" &&
    typeof value === "string" &&
    [...value].length > max
  )
    throw new HttpError(
      400,
      `${prop.name}: longer than its MaxLength of ${max}`,
      "InvalidValue",
    );
  const expected =
    prop.elementType === "Edm.Boolean"
      ? ["boolean"]
      : isNumericType(prop.elementType)
        ? ["number", "string"]
        : ["string"];
  if (!expected.includes(value instanceof LongNumber ? "number" : typeof value))
    throw new HttpError(
      400,
      `${prop.name}: expected ${expected.map((t) => `a ${t}`).join(" or ")}, got ${JSON.stringify(value)}`,
      "InvalidValue",
    );
}

// A Nullable="false" property a write leaves null is a 400. Keys are checked on their own,
// and a property the client may not set (Core.Computed, sap:creatable or sap:updatable
// "false") is left to the server. Only `names` are checked: an update can't fail on a
// value it didn't touch.
function checkRequired(
  entityType: EntityType,
  row: Row,
  names: string[],
  creating: boolean,
): void {
  const settable = creating ? "creatable" : "updatable";
  for (const name of names) {
    const p = entityType.properties[name];
    // A hidden key (see hiddenKey in navigations.ts) is the server's, never required
    if (!p || entityType.keys.includes(name)) continue;
    if (p.computed || p.sap?.[settable] === "false" || isSpatial(p.type))
      continue;
    if (row[name] === null && !p.nullable) throw required(name);
    checkComplex(p, row[name], name);
  }
}

// What the server can't hold (see generate.ts): the row has none to give, nor can a client send
// one, so one that's required is left alone rather than blocking every write of the row
const isSpatial = (type: string) => /^Edm\.(Geography|Geometry)/.test(type);

function required(name: string): HttpError {
  return new HttpError(400, `Property ${name} is required`, "RequiredProperty");
}

// The required fields of a complex value, or of each in a collection of them. A value that
// isn't there has none to miss: the property's own Nullable says if it may be.
function checkComplex(prop: Property, value: unknown, at: string): void {
  if (!prop.complexType) return;
  const fields = Object.values(prop.complexType.properties);
  for (const item of (prop.isCollection ? value : [value]) as Row[]) {
    if (item === null) continue;
    for (const field of fields) {
      const path = `${at}/${field.name}`;
      if (
        item[field.name] === null &&
        !field.nullable &&
        !field.computed &&
        !isSpatial(field.type)
      )
        throw required(path);
      checkComplex(field, item[field.name], path);
    }
  }
}

// A deep insert is all or nothing: when a related entity fails (a duplicate key, an
// invalid value), what this create already changed is rolled back.
// draft: a draft may be incomplete until it is activated, so required values aren't checked.
function create(
  svc: WriteHost,
  setName: string,
  entityType: EntityType,
  body: unknown,
  presetValues: Row = {},
  draft = false,
): Row {
  const mark = svc.store.begin();
  try {
    const row = insertTree(svc, setName, entityType, body, presetValues, draft);
    svc.store.commit(mark);
    return row;
  } catch (e) {
    svc.store.rollback(mark);
    throw e;
  }
}

// Whether a navigation's foreign key is on the entity it's in
const keptOnThisSide = (nav: Navigation) =>
  !nav.isCollection && !nav.links && nav.dependentSide === "source";

// Deep insert through a navigation whose foreign key is on the entity: what it leads to is
// created first, and gives the key. A foreign key sent as well may name it, and may not name
// another: which of the two was meant can't be told. given: the entity's values so far.
function insertPrincipals(
  svc: WriteHost,
  type: EntityType,
  fields: Record<string, unknown>,
  binds: ReturnType<typeof bindsOf>,
  given: Record<string, unknown>,
  draft: boolean,
): Row {
  const values: Row = {};
  for (const nav of Object.values(type.navigations)) {
    const payload = own(fields, nav.name);
    if (!payload || isDeferred(payload) || !keptOnThisSide(nav)) continue;
    if (binds.some((b) => b.field === nav.name)) continue;
    const preset: Row = {};
    for (const [src, tgt] of nav.join) {
      const key = own(given, src);
      if (key === undefined || key === null) continue;
      const sent = own(payload as Record<string, unknown>, tgt);
      const prop = type.properties[src];
      if (
        sent !== undefined &&
        sent !== null &&
        joinText(propToInternal(sent, prop), prop) !==
          joinText(propToInternal(key, prop), prop)
      )
        throw new HttpError(
          400,
          `${src} is ${String(key)}, and ${nav.name} is the entity whose ${tgt} is ${String(sent)}`,
          "InvalidValue",
        );
      preset[tgt] = key as Row[string];
    }
    const made = insertTree(
      svc,
      nav.targetSet,
      svc.entitySet(nav.targetSet).type,
      payload,
      preset,
      draft,
    );
    for (const [src, tgt] of nav.join) values[src] = made[tgt];
  }
  return values;
}

// V2's list of related entities, { results: [...] }; V4's is the array itself
const listOf = (value: unknown): unknown =>
  (value as { results?: unknown } | null)?.results ?? value;

// V2's link to what's related, in place of its content: reading an entity gives it
const isDeferred = (value: unknown) =>
  !!value && typeof value === "object" && "__deferred" in value;

const wrongShape = (nav: Navigation) =>
  new HttpError(
    400,
    `${nav.name}: expected ${nav.isCollection ? "an array" : "an object"}`,
    "InvalidValue",
  );

// A navigation's value in a create: an entity, or a list of them for a collection. Each is
// checked as it's created.
function checkInline(nav: Navigation, value: unknown): void {
  if (value === undefined || value === null || isDeferred(value)) return;
  const isList = Array.isArray(listOf(value));
  if (nav.isCollection ? !isList : typeof value !== "object" || isList)
    throw wrongShape(nav);
}

// An update changes this entity and its links. Related entities in the body would be left out
// without a word, so they're a 400, and so is an empty value on a row that has some, which
// reads as removing them: that's for $ref. Otherwise it says what the row already has, as does
// V2's deferred link. The draft navigations are the server's, whatever a body says of them.
function checkNoInline(
  svc: WriteHost,
  type: EntityType,
  row: Row,
  fields: Record<string, unknown>,
  binds: ReturnType<typeof bindsOf>,
): void {
  for (const nav of Object.values(type.navigations)) {
    const value = own(fields, nav.name);
    if (value === undefined || isDeferred(value)) continue;
    const list = listOf(value);
    if (!nav.isCollection && Array.isArray(list)) throw wrongShape(nav);
    if (binds.some((b) => b.field === nav.name)) continue;
    if (value === null || (Array.isArray(list) && !list.length)) {
      if (nav.draft || !svc.related(row, type, nav).rows.length) continue;
      throw new HttpError(
        400,
        `${nav.name}: an update doesn't remove links: DELETE them with $ref`,
        "InvalidValue",
      );
    }
    throw new HttpError(
      400,
      `${nav.name}: an update can't hold related entities: link them with @odata.bind, or POST them to ${nav.name}`,
      "InvalidValue",
    );
  }
}

// A delta of a collection, Kids@delta: OData 4.01's, which isn't done here, so it isn't let
// through as an annotation is
function checkNoDelta(fields: Record<string, unknown>): void {
  for (const name of Object.keys(fields))
    if (/@(?:odata\.)?delta$/.test(name))
      throw new HttpError(501, `${name}: a delta in a body is not supported`);
}

// A foreign key sent with a link to the entity it should hold, which it has to name. Which of
// the two was meant can't be told otherwise.
function checkBoundKeys(
  type: EntityType,
  fields: Record<string, unknown>,
  binds: ReturnType<typeof bindsOf>,
): void {
  for (const { field, nav, targets } of binds) {
    if (nav.links || nav.dependentSide !== "source") continue;
    for (const [src, tgt] of nav.join) {
      if (targets.length)
        checkAgrees(type, fields, src, targets[0][tgt], field);
      else if (own(fields, src) !== undefined && own(fields, src) !== null)
        throw new HttpError(
          400,
          `${src} is ${String(own(fields, src))}, and ${field} removes the link`,
          "InvalidValue",
        );
    }
  }
}

// A value the body sends against the one its context gives: agreeing is fine, and so is
// leaving it out
function checkAgrees(
  type: EntityType,
  fields: Record<string, unknown>,
  name: string,
  value: unknown,
  context: string,
): void {
  const sent = own(fields, name);
  const prop = own(type.properties, name);
  if (
    sent !== undefined &&
    sent !== null &&
    value !== undefined &&
    value !== null &&
    joinText(prop ? propToInternal(sent, prop) : sent, prop) !==
      joinText(value, prop)
  )
    throw new HttpError(
      400,
      `${name} is ${String(sent)}, and ${context} says ${String(value)}`,
      "InvalidValue",
    );
}

// A single-valued navigation has one entity: bound and given inline, which was meant can't be
// told. A collection can take both.
function checkOneOfBindAndInline(
  fields: Record<string, unknown>,
  binds: ReturnType<typeof bindsOf>,
): void {
  for (const { field, nav } of binds) {
    const inline = own(fields, nav.name);
    if (nav.isCollection || field === nav.name) continue;
    if (inline !== undefined && inline !== null && !isDeferred(inline))
      throw new HttpError(
        400,
        `${nav.name} is given inline, and bound with ${field}: send one of them`,
        "InvalidValue",
      );
  }
}

// The DefaultValues of the properties a body leaves out: one it sets to null it has set
function defaultsOf(
  type: EntityType,
  fields: Record<string, unknown>,
): Record<string, string> {
  const defaults: Record<string, string> = {};
  for (const p of Object.values(type.properties))
    if (p.defaultValue !== undefined && !Object.hasOwn(fields, p.name))
      defaults[p.name] = p.defaultValue;
  return defaults;
}

const INTEGER_TYPES = [
  "Edm.Byte",
  "Edm.SByte",
  "Edm.Int16",
  "Edm.Int32",
  "Edm.Int64",
];

// The number after the highest of these values that are all digits, as wide as the widest
// of them: after 4500000060 comes 4500000061, after 0042 comes 0043, and with none, 1
function nextNumber(values: unknown[]): string {
  const numbers = values.filter(
    (v): v is string => typeof v === "string" && /^\d+$/.test(v),
  );
  const next =
    numbers.reduce((max, v) => (BigInt(v) > max ? BigInt(v) : max), 0n) + 1n;
  return String(next).padStart(
    Math.max(0, ...numbers.map((v) => v.length)),
    "0",
  );
}

// The keys a new entity's input leaves out (or sets to null), generated, as the SAP service would number it:
// Fiori Elements sends no key for a new draft, nor for a new entity whose create form
// doesn't show it. A Guid key gets a GUID, and so does a string one long enough for one; an
// integer key or a shorter string counts up, as an SAP number range does. A key of another
// type, or a string too short for the next number, is left out.
function newKey(
  store: Store,
  setName: string,
  type: EntityType,
  input: Record<string, unknown>,
): Row {
  const key: Row = {};
  for (const k of type.keys) {
    const given = own(input, k);
    if (given !== undefined && given !== null) continue;
    const prop = type.properties[k];
    if (
      prop.type === "Edm.Guid" ||
      (prop.type === "Edm.String" && !(Number(prop.maxLength) < 36))
    )
      key[k] = randomUUID();
    else if (INTEGER_TYPES.includes(prop.type))
      key[k] =
        Math.max(0, ...store.rows(setName).map((r) => Number(r[k]) || 0)) + 1;
    else if (prop.type === "Edm.String") {
      const next = nextNumber(store.rows(setName).map((r) => r[k]));
      if (next.length <= Number(prop.maxLength)) key[k] = next;
    }
  }
  return key;
}

function insertTree(
  svc: WriteHost,
  setName: string,
  entityType: EntityType,
  body: unknown,
  presetValues: Row,
  draft: boolean,
): Row {
  if (!isObject(body))
    throw new HttpError(400, "Request body must be a JSON object");
  const fields = body;
  checkFields(entityType, fields);
  checkNoDelta(fields);
  for (const nav of Object.values(entityType.navigations))
    checkInline(nav, own(fields, nav.name));
  // Links to existing entities: a foreign key on this side before the required values are
  // checked, the others once the entity exists
  const binds = bindsOf(svc, entityType, fields);
  checkOneOfBindAndInline(fields, binds);
  checkBoundKeys(entityType, fields, binds);
  for (const [name, value] of Object.entries(presetValues))
    checkAgrees(entityType, fields, name, value, "where it's created");
  const given = { ...fields, ...presetValues };
  const row = svc.store.normalize(entityType, {
    ...defaultsOf(entityType, fields),
    ...body,
    ...boundValues(binds),
    ...insertPrincipals(svc, entityType, fields, binds, given, draft),
    ...presetValues,
  });
  // A draft's keys are generated before (see Drafts.create)
  if (!draft)
    for (const [k, value] of Object.entries(
      newKey(svc.store, setName, entityType, row),
    ))
      row[k] = propToInternal(value, entityType.properties[k]);
  for (const k of entityType.keys) {
    if (row[k] === null || row[k] === "")
      throw new HttpError(
        400,
        `Key property ${k} is required`,
        "RequiredProperty",
      );
  }
  if (!draft) checkRequired(entityType, row, Object.keys(row), true);
  if (svc.store.find(setName, entityType, svc.keyOf(entityType, row))) {
    throw new HttpError(
      409,
      `${entityType.name} with this key already exists`,
      "DuplicateKey",
    );
  }
  Object.assign(row, nextETag(svc.model, setName, entityType, row));
  svc.store.insert(setName, row);

  // Deep insert: navigation payloads become related entities with the foreign key filled
  // in. V4 sends arrays, V2 either arrays or { results: [...] }.
  for (const nav of Object.values(entityType.navigations)) {
    const payload = own(fields, nav.name);
    if (
      !payload ||
      keptOnThisSide(nav) ||
      binds.some((b) => b.field === nav.name)
    )
      continue;
    if (isDeferred(payload)) continue;
    const children = nav.isCollection
      ? (listOf(payload) as unknown[])
      : [payload];
    const target = svc.entitySet(nav.targetSet);
    const fk = Object.fromEntries(
      nav.join.map(([src, tgt]) => [tgt, row[src]]),
    );
    for (const child of children) {
      const made = insertTree(
        svc,
        nav.targetSet,
        target.type,
        child,
        fk,
        draft,
      );
      if (nav.links) addLink(svc.model, svc.store, nav, row, made);
    }
  }
  for (const { nav, targets } of binds)
    if (nav.links || nav.dependentSide === "target")
      for (const target of targets)
        link(svc, setName, entityType, row, nav, target);
  return row;
}

// PATCH/MERGE merge the given properties; PUT replaces the entity (absent properties
// become null, or an empty collection). Key properties are immutable either way. Every value is converted before
// any is written, so an invalid one leaves the entity as it was. draft: as for create.
function update(
  svc: WriteHost,
  setName: string,
  entityType: EntityType,
  key: Key,
  body: unknown,
  replace: boolean,
  draft = false,
): Row {
  const row = svc.store.find(setName, entityType, key);
  if (!row) throw new HttpError(404, `${entityType.name} not found`);
  if (!isObject(body))
    throw new HttpError(400, "Request body must be a JSON object");
  const fields = body;
  checkNoDelta(fields);
  checkFields(entityType, fields);
  const changes: Row = {};
  for (const p of Object.values(entityType.properties)) {
    if (entityType.keys.includes(p.name)) continue;
    if (Object.hasOwn(fields, p.name))
      changes[p.name] = propToInternal(fields[p.name], p);
    // A V2 client can't see a collection property, nor so send it: it's not being left out
    else if (replace && !(svc.protocol.version === "2.0" && p.v2Omit))
      changes[p.name] = propToInternal(p.defaultValue, p);
  }
  if (!draft) checkRequired(entityType, changes, Object.keys(changes), false);
  // Links to existing entities: a single-valued navigation's instead of the one before, a
  // collection's besides the others. Resolved before anything changes, so a bad one changes
  // nothing.
  const binds = bindsOf(svc, entityType, fields);
  checkBoundKeys(entityType, fields, binds);
  checkNoInline(svc, entityType, row, fields, binds);
  svc.store.update(setName, row, changes);
  for (const { nav, targets } of binds) {
    if (!nav.isCollection && !targets.length)
      removeLink(svc, setName, entityType, row, nav);
    for (const target of targets)
      link(svc, setName, entityType, row, nav, target);
  }
  return row;
}

// deleting: the rows this DELETE is already removing. Cascades can lead back to one (a
// one-to-one link whose ends both cascade), which is then left to the delete in progress.
function deleteEntity(
  svc: WriteHost,
  setName: string,
  entityType: EntityType,
  key: Key,
  deleting = new Set<Row>(),
): void {
  const row = svc.store.find(setName, entityType, key);
  if (!row) throw new HttpError(404, `${entityType.name} not found`);
  deleting.add(row);
  for (const nav of Object.values(entityType.navigations)) {
    if (!nav.cascadeDelete) continue;
    const { rows, type } = svc.related(row, entityType, nav);
    for (const child of rows)
      if (!deleting.has(child))
        deleteEntity(
          svc,
          nav.targetSet,
          type,
          svc.keyOf(type, child),
          deleting,
        );
  }
  unlink(svc.model, svc.store, setName, row);
  svc.store.remove(setName, entityType, key);
}

export { checkProperty, checkRequired, create, newKey, update, deleteEntity };
