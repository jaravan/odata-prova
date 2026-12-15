// Types in metadata.xml, read into the Model: type names and aliases resolved, inheritance
// flattened, each property's type, facets and sap: attributes.

import type {
  ComplexType,
  EntityType,
  Model,
  EnumType,
  Property,
  TypedElement,
} from "./model.ts";
import { V2_TO_CANONICAL, CANONICAL_TO_V2 } from "./types.ts";
import { own } from "./query.ts";
import type { Xml } from "./metadata.ts";

// An enum's members, each with its number: one with no Value follows the one before, from 0
function enumMembers(type: string, members: Xml[]): EnumType["members"] {
  let next = 0n;
  return members.map((m) => {
    const value = m.Value ?? String(next);
    // Unlike a DefaultValue this can't be left out: it's what the member compares and sorts by
    if (!/^-?\d+$/.test(value))
      throw new Error(
        `metadata.xml: ${type}.${m.Name}: Value "${value}" is not a whole number`,
      );
    next = BigInt(value) + 1n;
    return { name: m.Name, value };
  });
}

// The attributes that name a type, an association, an action or a function
const TYPE_ATTRIBUTES = [
  "Type",
  "BaseType",
  "EntityType",
  "ReturnType",
  "UnderlyingType",
  "Relationship",
  "Association",
  "Action",
  "Function",
  "sap__action-for",
];

// The facets a TypeDefinition passes on to the elements of its type that don't set their own
const FACETS = ["MaxLength", "Precision", "Scale", "SRID", "Unicode"];

// Type references by their namespace, on the parsed document before anything reads one:
//   - a schema's alias replaced (T.Order is a.types.Order, as CAP's SAP__self.Order is)
//   - a TypeDefinition replaced by its underlying type (T.Amount is Edm.Decimal), with its
//     facets where the element has none of its own: the model, and the V2 metadata, which
//     has no TypeDefinition, know only Edm types
function resolveTypeNames(schemas: Xml[]): void {
  const aliases = new Map<string, string>(
    schemas
      .filter((s) => s.Alias)
      .map((s): [string, string] => [s.Alias, s.Namespace]),
  );
  const qualified = (name: string) =>
    name.replace(
      /^(Collection\()?([^.()]+)\.(?=[^()]+\)?$)/,
      (all, collection = "", prefix: string) =>
        aliases.has(prefix) ? `${collection}${aliases.get(prefix)}.` : all,
    );
  const definitions = new Map<string, Xml>();
  for (const schema of schemas)
    for (const td of schema.TypeDefinition || []) {
      if (!td.UnderlyingType)
        throw new Error(
          `metadata.xml: TypeDefinition ${td.Name} has no UnderlyingType`,
        );
      definitions.set(`${schema.Namespace}.${td.Name}`, td);
    }

  const visit = (node: Xml): void => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node !== "object") return;
    for (const attr of TYPE_ATTRIBUTES)
      if (typeof node[attr] === "string") node[attr] = qualified(node[attr]);
    // An empty one is for checkAttributes to say
    if (typeof node.Type === "string" && node.Type) {
      const m = node.Type.match(/^(Collection\()?(.+?)(\))?$/)!;
      const td = definitions.get(m[2]);
      if (td) {
        node.Type = `${m[1] ?? ""}${qualified(td.UnderlyingType)}${m[3] ?? ""}`;
        for (const facet of FACETS)
          if (node[facet] === undefined && td[facet] !== undefined)
            node[facet] = td[facet];
      }
    }
    for (const [key, child] of Object.entries(node))
      if (key !== "Annotation" && key !== "Annotations") visit(child);
  };
  visit(schemas);
}

// A derived type (BaseType) gets its base's key, properties and navigations copied in, so
// every type stands on its own and the generated $metadata needs no BaseType.
// Entity and complex types alike; only entity types have keys and navigation properties
type Structured = ComplexType &
  Partial<Pick<EntityType, "keys" | "navigationProperties">>;

function flattenInheritance(
  types: Record<string, Structured>,
  kind: string,
): void {
  const done = new Set<string>();
  const flatten = (type: Structured, seen: Set<string>) => {
    if (!type.baseType || done.has(type.fullName)) return;
    if (seen.has(type.fullName))
      throw new Error(`${kind} ${type.fullName}: BaseType cycle`);
    seen.add(type.fullName);
    const base = types[type.baseType];
    if (!base)
      throw new Error(
        `${kind} ${type.fullName}: unknown BaseType ${type.baseType}`,
      );
    flatten(base, seen);
    type.properties = { ...base.properties, ...type.properties };
    // A type derived from an open type is open too
    if (base.openType) type.openType = true;
    // An entity type's base is an entity type, so it has both
    if (type.keys && type.keys.length === 0) type.keys = [...base.keys!];
    if (type.navigationProperties)
      type.navigationProperties = [
        ...base.navigationProperties!,
        ...type.navigationProperties,
      ];
    done.add(type.fullName);
  };
  for (const type of Object.values(types)) flatten(type, new Set());
}

// Each property points at its complex or enum type, so values can be converted and emitted.
// V2 has no collection-valued properties: those are left out of the V2 service.
function resolvePropertyTypes(model: Model): void {
  const types = [
    ...Object.values(model.entityTypes),
    ...Object.values(model.complexTypes),
  ];
  const done = new Set<Property>(); // inherited properties are shared with the base type
  for (const type of types) {
    for (const p of Object.values(type.properties)) {
      if (done.has(p)) continue;
      done.add(p);
      resolveTypeRef(model, p);
      if (p.isCollection) {
        p.v2Omit = true;
        model.warnings.push(
          `not in V2: ${type.name}.${p.name} is a collection-valued property`,
        );
      }
    }
  }
}

// Sets isCollection, elementType, complexType and enumType on a property, parameter or return type
function resolveTypeRef(model: Model, p: Property): void {
  const m = p.type.match(/^Collection\((.+)\)$/);
  p.isCollection = !!m;
  p.elementType = m ? m[1] : p.type;
  p.complexType = model.complexTypes[p.elementType];
  p.enumType = model.enumTypes[p.elementType];
  if (p.enumType) p.v2Type = "Edm.String"; // V2 has no enums: the member name
}

// An element's sap: attributes, without the prefix (see parseMetadata)
function sapAttributes(el: Xml): Record<string, string> {
  const sap: Record<string, string> = {};
  for (const [k, v] of Object.entries<string>(el))
    if (k.startsWith("sap__")) sap[k.slice(5)] = v;
  return sap;
}

// isCollection and elementType are set again by resolveTypeRef, once all types are known
function normalizeProperty(p: Xml, isV4: boolean): TypedElement {
  const sap = sapAttributes(p);
  let type: string = p.Type,
    v2Type: string;
  if (isV4) {
    v2Type = own(CANONICAL_TO_V2, type) || type;
  } else {
    v2Type = type;
    type = own(V2_TO_CANONICAL, type) || type;
    if (v2Type === "Edm.DateTime" && sap["display-format"] === "Date")
      type = "Edm.Date";
  }
  // CSDL has Scale at most Precision: past it, no value but 0 would fit
  if (/^\d+$/.test(p.Precision ?? "") && Number(p.Scale) > Number(p.Precision))
    throw new Error(
      `metadata.xml: ${p.Name} has a Scale of ${p.Scale}, more than its Precision of ${p.Precision}`,
    );
  return {
    name: p.Name,
    type,
    v2Type,
    nullable: p.Nullable !== "false",
    defaultValue: p.DefaultValue,
    maxLength: p.MaxLength,
    precision: p.Precision,
    scale: p.Scale,
    label: sap.label,
    sap,
    isCollection: false,
    elementType: type,
    concurrency: p.ConcurrencyMode === "Fixed" || undefined,
  };
}

export {
  enumMembers,
  flattenInheritance,
  normalizeProperty,
  resolvePropertyTypes,
  resolveTypeNames,
  resolveTypeRef,
  sapAttributes,
};
