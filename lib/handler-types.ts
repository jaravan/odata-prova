// --types: a model's handlers.d.ts, TypeScript types for its handlers.js (see handlers.ts),
// from its metadata: an interface per entity and complex type, a type per enum, db with each
// entity set, and each operation's input and result. handlers.js uses them with one JSDoc
// line, so an editor completes entity.Status and flags a misspelt operation:
//
//   /** @type {import("./handlers.d.ts").Handlers} */
//   export default { operations: { ... } };
//
// The file needs nothing else: the shapes of msg, fail and db are written into it too, as a
// model folder served with npx has no odata-prova to import them from. Values are typed as
// the store holds them (see toInternal in types.ts): Int64 and Decimal as strings, dates and
// times as ISO strings, an enum as its member's name.

import fs from "node:fs";
import path from "node:path";
import { readModelXml } from "./annotation-files.ts";
import { parseMetadata } from "./metadata.ts";
import { draftActionNames } from "./handlers.ts";
import type {
  EntityType,
  Model,
  Operation,
  Property,
  TypedElement,
} from "./model.ts";

const FILE = "handlers.d.ts";

// The Edm types the store holds as numbers or booleans; the others it holds as text
const NUMBERS = new Set([
  "Edm.Byte",
  "Edm.SByte",
  "Edm.Int16",
  "Edm.Int32",
  "Edm.Single",
  "Edm.Double",
]);

// What the file's own types are called, and the TypeScript types it uses: a model type of
// the same name gets another (see typeNames)
const TAKEN = new Set([
  "Handlers",
  "Input",
  "Result",
  "Data",
  "EntitySet",
  "Messages",
  "MessageOptions",
  "Partial",
  "Promise",
  "Array",
]);
// Words a type can't be named
const RESERVED = new Set(
  (
    "any bigint boolean never null number object string symbol undefined unknown void " +
    "break case catch class const continue debugger default delete do else enum export " +
    "extends false finally for function if import in instanceof new return super switch " +
    "this throw true try typeof var while with implements interface let package private " +
    "protected public static yield await type"
  ).split(" "),
);
const IDENTIFIER = /^[\p{L}_$][\p{L}\p{N}_$]*$/u;

// A name for each entity, complex and enum type, by qualified name: its own, unless another
// type or the file has it, then with its namespace (ZPO_SRV_Message)
function typeNames(model: Model): Map<string, string> {
  const names = new Map<string, string>();
  const used = new Set(TAKEN);
  const all = [
    ...Object.values(model.entityTypes),
    ...Object.values(model.complexTypes),
    ...Object.values(model.enumTypes),
  ];
  const count = new Map<string, number>();
  for (const t of all) count.set(t.name, (count.get(t.name) ?? 0) + 1);
  for (const t of all) {
    const qualified = `${t.namespace.replace(/\W/g, "_")}_${t.name}`;
    let name =
      count.get(t.name) === 1 && !used.has(t.name) && !RESERVED.has(t.name)
        ? t.name
        : qualified;
    if (!IDENTIFIER.test(name)) name = name.replace(/[^\p{L}\p{N}_$]/gu, "_");
    for (let n = 2; used.has(name); n++) name = `${qualified}_${n}`;
    used.add(name);
    names.set(t.fullName, name);
  }
  return names;
}

// A property's name in an interface, quoted when it isn't an identifier
const field = (name: string) =>
  IDENTIFIER.test(name) ? name : JSON.stringify(name);

// The TypeScript type of a property, a parameter or a result: one value of it, or an array
function valueType(p: Property, names: Map<string, string>): string {
  const t = p.elementType || p.type;
  const one =
    (p.complexType && names.get(p.complexType.fullName)) ||
    (p.enumType && names.get(p.enumType.fullName)) ||
    ((p as TypedElement).entityType &&
      names.get((p as TypedElement).entityType!.fullName)) ||
    (t === "Edm.Boolean" ? "boolean" : NUMBERS.has(t) ? "number" : "string");
  return p.isCollection ? `${one}[]` : one;
}

// As a property's or parameter's type: null too when it may be null (a collection is [])
const nullable = (p: Property, names: Map<string, string>) =>
  valueType(p, names) + (p.nullable && !p.isCollection ? " | null" : "");

// An interface's lines: its properties, each with its Edm type where the type alone doesn't
// say it (a Decimal is a string)
function members(
  props: Record<string, Property>,
  names: Map<string, string>,
): string[] {
  return Object.values(props).map((p) => {
    const edm = p.elementType || p.type;
    const note =
      edm.startsWith("Edm.") && !["Edm.String", "Edm.Boolean"].includes(edm)
        ? `  /** ${p.isCollection ? `Collection(${edm})` : edm} */\n`
        : "";
    return `${note}  ${field(p.name)}: ${nullable(p, names)};`;
  });
}

// An entity's key, as an object: what find, update and remove take, and a handler returns
function keyObject(type: EntityType, names: Map<string, string>): string {
  return `{ ${type.keys
    .map((k) => `${field(k)}: ${valueType(type.properties[k], names)}`)
    .join("; ")} }`;
}

// The operations a handler can be written for, by name, as both protocols serve them: V4's,
// then V2's that V4 doesn't have. Draft actions aren't among them (see loadHandlers).
function handlerOperations(model: Model): Map<string, Operation[]> {
  const drafts = draftActionNames(model);
  const byName = new Map<string, Operation[]>();
  for (const version of ["4.0", "2.0"] as const) {
    const view = model.operationViews[version];
    const seen = new Set(byName.keys());
    const ops = [...view.bound, ...Object.values(view.imports)].flatMap(
      (op) => [op, ...(op.overloads ?? [])],
    );
    for (const op of ops) {
      if (drafts.has(op.name) || seen.has(op.name)) continue;
      const list = byName.get(op.name) ?? [];
      // Two imports of one operation are one operation
      if (!list.includes(op)) list.push(op);
      byName.set(op.name, list);
    }
  }
  return byName;
}

// The entity type a handler's entity has, for an operation called on one entity
function entityOf(op: Operation): EntityType | undefined {
  if (op.bindsTo) return op.bindsTo.isCollection ? undefined : op.bindsTo.type;
  if (op.binding && !op.binding.isCollection) return op.binding.entityType;
  return undefined;
}

// The parameters a handler gets: a V2 import's key parameters name its entity instead
function paramsOf(op: Operation): Property[] {
  const keys = op.bindsTo?.type.keys ?? [];
  return op.parameters.filter((p) => !keys.includes(p.name));
}

// What a handler may return for an operation (nothing is always allowed, see Result)
function resultOf(op: Operation, names: Map<string, string>): string {
  const rt = op.returnType;
  if (!rt) return "undefined";
  if (rt.entityType) {
    const one = `Partial<${names.get(rt.entityType.fullName)}> & ${keyObject(rt.entityType, names)}`;
    return rt.isCollection ? `(${one})[]` : `(${one}) | null`;
  }
  return nullable(rt, names);
}

// The input and result of the operations of one name, joined: a function's overloads, or
// actions of that name bound to several types. A parameter only some of them have is optional.
function signature(ops: Operation[], names: Map<string, string>) {
  const entities = [
    ...new Set(
      ops.map((op) => {
        const type = entityOf(op);
        return type ? names.get(type.fullName)! : "undefined";
      }),
    ),
  ];
  const params = new Map<string, { types: Set<string>; count: number }>();
  for (const op of ops)
    for (const p of paramsOf(op)) {
      const known = params.get(p.name) ?? { types: new Set(), count: 0 };
      known.types.add(nullable(p, names));
      known.count++;
      params.set(p.name, known);
    }
  const paramText = params.size
    ? `{ ${[...params]
        .map(
          ([name, { types, count }]) =>
            `${field(name)}${count < ops.length ? "?" : ""}: ${[...types].join(" | ")}`,
        )
        .join("; ")} }`
    : "{}";
  const results = [...new Set(ops.map((op) => resultOf(op, names)))];
  return {
    entity: entities.join(" | "),
    params: paramText,
    result: results.join(" | "),
  };
}

// The comment above an operation: what it is, on what, and what it returns
function describe(ops: Operation[], names: Map<string, string>): string {
  return ops
    .map((op) => {
      const type = entityOf(op);
      const collection = op.bindsTo?.type ?? op.binding?.entityType;
      const on = type
        ? ` on ${names.get(type.fullName)}`
        : collection
          ? ` on a collection of ${names.get(collection.fullName)}`
          : "";
      const rt = op.returnType;
      const returns = rt
        ? `, returns ${rt.isCollection ? "a list of " : ""}${valueType({ ...rt, isCollection: false }, names)}`
        : "";
      return `${op.kind}${on}${returns}`;
    })
    .join("; ");
}

// The shapes every handlers.d.ts has: the input, msg, db and the file's export
const COMMON = `/** What a handler gets (see "Code for an operation" in odata-prova's docs/operations.md) */
export interface Input<E, P> {
  /** The operation's name */
  operation: string;
  /** A copy of the entity it's called on: changing it changes no data, write with db */
  entity: E;
  /** Its parameters, the same on V2 and V4 */
  params: P;
  /** The entity sets, to read and change */
  db: Data;
  /** Stops the handler: the request answers with this status, 400 to 599, and message */
  fail(status: number, message: string): never;
  /** Messages for the user, sent with the answer; an error one makes it fail with 400 */
  msg: Messages;
}

/** Nothing: the answer the operation has without a handler */
export type Result<R> = R | undefined | void | Promise<R | undefined | void>;

export interface MessageOptions {
  /** What it's about, relative to the requested resource: "DeliveryDate" */
  target?: string;
  code?: string;
}
export interface Messages {
  success(message: string, options?: MessageOptions): void;
  info(message: string, options?: MessageOptions): void;
  warning(message: string, options?: MessageOptions): void;
  error(message: string, options?: MessageOptions): void;
}

/** An entity set, read and changed as OData requests do. Every entity it returns is a copy. */
export interface EntitySet<T, K> {
  /** The entity with this key, or undefined */
  find(key: K): T | undefined;
  all(): T[];
  where(test: (entity: T) => unknown): T[];
  /** Creates it, as a POST does: a missing key is generated */
  insert(entity: Partial<T>): T;
  /** Changes it, as a PATCH does */
  update(entity: K, changes: Partial<T>): T;
  /** Deletes it, as a DELETE does, with what it cascades to */
  remove(entity: K): void;
}
`;

// The handlers.d.ts text for a model
function handlerTypes(model: Model, source: string): string {
  const names = typeNames(model);
  const out: string[] = [
    `// Types for this folder's handlers.js, written by odata-prova --types from ${source}.`,
    "// Don't edit it: run --types again when the metadata changes.",
    "",
    COMMON,
  ];

  for (const t of Object.values(model.enumTypes))
    out.push(
      `/** ${t.fullName}${t.isFlags ? ": flags, the members' names joined with commas" : ""} */`,
      `export type ${names.get(t.fullName)} = ${
        t.isFlags || !t.members.length
          ? "string"
          : t.members.map((m) => JSON.stringify(m.name)).join(" | ")
      };`,
      "",
    );
  for (const t of [
    ...Object.values(model.complexTypes),
    ...Object.values(model.entityTypes),
  ])
    out.push(
      `/** ${t.fullName} */`,
      `export interface ${names.get(t.fullName)} {`,
      ...members(t.properties, names),
      "}",
      "",
    );

  // Contained sets are reached through their parent: db hasn't got them
  const sets = Object.values(model.entitySets).filter((es) => !es.contained);
  out.push("export interface Data {");
  for (const es of sets) {
    const type = model.entityTypes[es.entityType];
    const key = keyObject(type, names);
    const single =
      type.keys.length === 1
        ? ` | ${valueType(type.properties[type.keys[0]], names)}`
        : "";
    out.push(
      `  ${field(es.name)}: EntitySet<${names.get(type.fullName)}, ${key}${single}>;`,
    );
  }
  out.push("}", "");

  out.push(
    "/** What handlers.js exports, typed by a JSDoc @type line above it */",
    "export interface Handlers {",
  );
  const operations = [...handlerOperations(model)].flatMap(([name, ops]) => {
    const { entity, params, result } = signature(ops, names);
    return [
      `    /** ${describe(ops, names)} */`,
      `    ${field(name)}?(input: Input<${entity}, ${params}>): Result<${result}>;`,
    ];
  });
  out.push(
    ...(operations.length
      ? ["  operations: {", ...operations, "  };"]
      : ["  operations: {};"]),
    "}",
    "",
  );
  return out.join("\n");
}

// Writes modelDir's handlers.d.ts, replacing the one there: it's generated. Returns its path.
function writeHandlerTypes(modelDir: string): string {
  const { xml } = readModelXml(modelDir);
  const file = path.join(modelDir, FILE);
  fs.writeFileSync(file, handlerTypes(parseMetadata(xml), "metadata.xml"));
  return file;
}

export {
  describe,
  entityOf,
  field,
  handlerOperations,
  handlerTypes,
  paramsOf,
  typeNames,
  writeHandlerTypes,
};
