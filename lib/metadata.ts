// Reads a metadata.xml, V2 or V4, into the Model (see model.ts): its types (metadata-types.ts),
// operations (metadata-operations.ts) and annotations (metadata-annotations.ts, and the
// modules of each feature). navigations.ts resolves the navigations, operation-views.ts
// translates the operations for the other protocol, and emit-v2.ts and emit-v4.ts write the
// Model out as the other protocol's $metadata.

import { disk, text as utf8, type ModelFiles } from "./model-files.ts";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import type {
  Container,
  Model,
  NavigationProperty,
  Property,
} from "./model.ts";
import { propToInternal } from "./types.ts";
import { parseConcurrency } from "./etag.ts";
import { parseCustomAggregates } from "./aggregates.ts";
import { parseHierarchies } from "./hierarchy.ts";
import { inlineAnnotations } from "./annotations-v2.ts";
import { parseDraftAnnotations, resolveDraftNavigations } from "./draft.ts";
import {
  resolveNavigationsV2,
  resolveNavigationsV4,
  resolvePartners,
} from "./navigations.ts";
import type { JoinMode } from "./navigations.ts";
import { v2ViewOfV2, v4ViewOfV2, v2ViewOfV4 } from "./operation-views.ts";
import {
  parseComputed,
  parseDataPoints,
  parseMeasures,
  parseValueHints,
} from "./metadata-annotations.ts";
import {
  enumMembers,
  flattenInheritance,
  normalizeProperty,
  resolvePropertyTypes,
  resolveTypeNames,
  sapAttributes,
} from "./metadata-types.ts";
import {
  parseOperations,
  resolveOperationTypes,
} from "./metadata-operations.ts";

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "",
  removeNSPrefix: true,
  // Every element that can repeat is forced into an array so callers never special-case
  // the one-child situation. Elements only: EntitySet has an attribute that is also
  // called EntityType.
  isArray: (name, jpath, isLeaf, isAttribute) =>
    !isAttribute &&
    [
      "Schema",
      "EntityType",
      "Property",
      "PropertyRef",
      "NavigationProperty",
      "Association",
      "End",
      "EntitySet",
      "AssociationSet",
      "EntityContainer",
      "ReferentialConstraint",
      "Key",
      "ComplexType",
      "EnumType",
      "Member",
      "NavigationPropertyBinding",
      "Annotation",
      "Action",
      "Function",
      "ActionImport",
      "FunctionImport",
      "Parameter",
      "Singleton",
      "TypeDefinition",
    ].includes(name),
});

// The parsed XML: elements and attributes by name, repeating elements as arrays (see
// isArray above). Untyped: the parser below reads what it needs and builds the typed Model.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Xml = any;

// Resolves a term's vocabulary alias (see termQualifier)
export type Qualify = (name: string) => string;

// joins: how a navigation without a ReferentialConstraint is joined (see navigations.ts)
// metadata.xml's text. It's read as UTF-8, or UTF-16 by its byte order mark: PowerShell 5.1's
// > writes that. The declaration is then changed to what the text is served as.
function readMetadata(file: string, files: ModelFiles = disk): string {
  const bytes = files.read(file);
  const bigEndian = bytes[0] === 0xfe && bytes[1] === 0xff;
  if (!bigEndian && !(bytes[0] === 0xff && bytes[1] === 0xfe))
    return utf8(bytes);
  const text = new TextDecoder(bigEndian ? "utf-16be" : "utf-16le").decode(
    bytes,
  );
  return text.replace(/^(<\?xml[^>]*encoding=["'])utf-16/i, "$1utf-8");
}

function parseMetadata(
  xml: string,
  { joins = "guess" }: { joins?: JoinMode } = {},
): Model {
  // removeNSPrefix would turn sap:label into label; keep the SAP attributes recognisable.
  // The parser reads what it can; where it can't, its own message doesn't say where.
  let doc: Xml;
  try {
    doc = parser.parse(xml.replace(/(\s)sap:([A-Za-z-]+=)/g, "$1sap__$2"));
  } catch (e) {
    const valid = XMLValidator.validate(xml);
    throw new Error(
      valid === true
        ? `metadata.xml can't be read: ${(e as Error).message}`
        : `metadata.xml isn't well-formed XML, line ${valid.err.line}: ${valid.err.msg}`,
      { cause: e },
    );
  }
  const edmx: Xml = doc.Edmx;
  if (!edmx) throw new Error("metadata.xml: no <edmx:Edmx> root element");
  const schemas: Xml[] = edmx.DataServices?.Schema;
  if (!schemas)
    throw new Error("metadata.xml: no <edmx:DataServices><Schema> found");
  const isV4 = String(edmx.Version || "").startsWith("4");
  resolveTypeNames(schemas);
  checkAttributes(schemas, isV4);

  // Collected first; the model is put together once there is a container
  // No prototype: a name is any text, constructor and __proto__ included
  const entityTypes: Model["entityTypes"] = Object.create(null);
  const complexTypes: Model["complexTypes"] = Object.create(null);
  const enumTypes: Model["enumTypes"] = Object.create(null);
  const entitySets: Model["entitySets"] = Object.create(null);
  const associations: Model["associations"] = {};
  const associationSets: Model["associationSets"] = [];
  let container: Container | undefined;
  const singletons: string[] = [];

  for (const schema of schemas) {
    const ns = schema.Namespace;

    for (const et of schema.EntityType || []) {
      const fullName = `${ns}.${et.Name}`;
      const properties: Record<string, Property> = {};
      for (const p of et.Property || [])
        properties[p.Name] = normalizeProperty(p, isV4);
      entityTypes[fullName] = {
        name: et.Name,
        fullName,
        namespace: ns,
        baseType: et.BaseType,
        openType: et.OpenType === "true",
        keys: (et.Key?.[0]?.PropertyRef || []).map((k: Xml) => k.Name),
        properties,
        navigationProperties: (et.NavigationProperty || []).map(
          (n: Xml): NavigationProperty =>
            isV4
              ? {
                  name: n.Name,
                  type: n.Type,
                  partner: n.Partner,
                  containsTarget: n.ContainsTarget === "true",
                  onDeleteCascade: n.OnDelete?.Action === "Cascade",
                  constraints: (n.ReferentialConstraint || []).map(
                    (c: Xml) => ({
                      property: c.Property,
                      referencedProperty: c.ReferencedProperty,
                    }),
                  ),
                }
              : {
                  name: n.Name,
                  relationship: n.Relationship,
                  fromRole: n.FromRole,
                  toRole: n.ToRole,
                },
        ),
        // Resolved after inheritance (see navigations.ts)
        navigations: {},
        sap: sapAttributes(et),
      };
    }

    for (const ct of schema.ComplexType || []) {
      const fullName = `${ns}.${ct.Name}`;
      const properties: Record<string, Property> = {};
      for (const p of ct.Property || [])
        properties[p.Name] = normalizeProperty(p, isV4);
      complexTypes[fullName] = {
        name: ct.Name,
        fullName,
        namespace: ns,
        baseType: ct.BaseType,
        openType: ct.OpenType === "true",
        properties,
      };
    }

    for (const en of schema.EnumType || []) {
      const fullName = `${ns}.${en.Name}`;
      enumTypes[fullName] = {
        name: en.Name,
        fullName,
        namespace: ns,
        underlyingType: en.UnderlyingType,
        isFlags: en.IsFlags === "true",
        members: enumMembers(fullName, en.Member || []),
      };
    }

    for (const assoc of schema.Association || []) {
      const fullName = `${ns}.${assoc.Name}`;
      const constraint = assoc.ReferentialConstraint?.[0];
      associations[fullName] = {
        name: assoc.Name,
        fullName,
        ends: (assoc.End || []).map((e: Xml) => ({
          role: e.Role,
          type: e.Type,
          multiplicity: e.Multiplicity,
        })),
        referentialConstraint: constraint
          ? {
              principal: {
                role: constraint.Principal.Role,
                properties: (constraint.Principal.PropertyRef || []).map(
                  (p: Xml) => p.Name,
                ),
              },
              dependent: {
                role: constraint.Dependent.Role,
                properties: (constraint.Dependent.PropertyRef || []).map(
                  (p: Xml) => p.Name,
                ),
              },
            }
          : undefined,
      };
    }

    for (const c of schema.EntityContainer || []) {
      container ||= { name: c.Name, namespace: ns };
      for (const es of c.EntitySet || []) {
        entitySets[es.Name] = {
          name: es.Name,
          entityType: es.EntityType,
          bindings: (es.NavigationPropertyBinding || []).map((b: Xml) => ({
            path: b.Path,
            target: b.Target,
          })),
          unlisted: es.IncludeInServiceDocument === "false" || undefined,
          sap: sapAttributes(es),
        };
      }
      for (const single of c.Singleton || []) singletons.push(single.Name);
      for (const as of c.AssociationSet || []) {
        associationSets.push({
          name: as.Name,
          association: as.Association,
          ends: (as.End || []).map((e: Xml) => ({
            role: e.Role,
            entitySet: e.EntitySet,
          })),
        });
      }
    }
  }
  if (!container) throw new Error("metadata.xml: no <EntityContainer> found");

  const model: Model = {
    sourceVersion: isV4 ? "4.0" : "2.0",
    // Parts of the metadata the server skipped (see disableOnError in navigations.ts),
    // logged at startup
    warnings: singletons.map(
      (name) => `not served: Singleton ${name} (singletons aren't supported)`,
    ),
    singletons,
    entityTypes,
    complexTypes,
    enumTypes,
    entitySets,
    container,
    associations,
    associationSets,
    // Actions and functions (V4) and function imports (V2), see parseOperations
    operations: { bound: [], imports: {} },
    // Operations per protocol, translated for the one the metadata wasn't written in; set
    // below, once the operations are resolved
    operationViews: {
      "2.0": { bound: [], imports: {} },
      "4.0": { bound: [], imports: {} },
    },
    referencesXml: extractBlocks(xml, "edmx:Reference"),
    annotationsXml: [
      ...extractBlocks(xml, "Annotations"),
      ...inlineAnnotations(xml),
    ],
    aliases: parseAliases(edmx, schemas),
    // Filled in as the navigations are resolved (see linkSet in navigations.ts)
    linkSets: {},
  };

  const qualify = termQualifier(model.aliases);
  // Before flattenInheritance: derived types share them
  parseComputed(model, schemas, qualify);
  parseMeasures(model, schemas, qualify);
  parseValueHints(model, schemas, qualify);
  parseDataPoints(model, schemas, qualify);

  parseOperations(model, schemas, isV4);
  flattenInheritance(model.complexTypes, "ComplexType");
  flattenInheritance(model.entityTypes, "EntityType");
  // V2 writes a time to the millisecond, whatever its Precision, so a key read from it is that
  // exact: a key has to read the same on V4, to find the entity there too
  if (!isV4)
    for (const type of Object.values(model.entityTypes))
      for (const key of type.keys) {
        const p = type.properties[key];
        if (["Edm.DateTimeOffset", "Edm.TimeOfDay"].includes(p?.type))
          p.precision ??= "3";
      }
  resolvePropertyTypes(model);
  // Inherited keys included: a key names a property, of a type a key can have
  for (const type of Object.values(model.entityTypes))
    for (const k of type.keys) {
      const p = type.properties[k];
      if (!p)
        throw new Error(
          `metadata.xml: EntityType ${type.name}: its key ${k} isn't one of its properties`,
        );
      if (
        p.isCollection ||
        p.complexType ||
        (!p.enumType &&
          !/^Edm\.(Binary|Boolean|Byte|Date|DateTimeOffset|Decimal|Double|Duration|Guid|Int16|Int32|Int64|SByte|Single|String|TimeOfDay)$/.test(
            p.type,
          ))
      )
        throw new Error(
          `metadata.xml: EntityType ${type.name}: its key ${k} is ${p.isCollection ? "a collection" : p.complexType ? "a complex type" : p.type}, which a key can't be`,
        );
    }
  resolveOperationTypes(model);
  checkDefaults(model);
  model.operationViews = {
    "2.0": isV4 ? v2ViewOfV4(model) : v2ViewOfV2(model),
    "4.0": isV4 ? model.operations : v4ViewOfV2(model),
  };

  for (const es of Object.values(model.entitySets)) {
    if (!model.entityTypes[es.entityType])
      throw new Error(
        `EntitySet ${es.name}: unknown entity type ${es.entityType}`,
      );
    if (!model.entityTypes[es.entityType].keys.length)
      throw new Error(
        `metadata.xml: EntitySet ${es.name}: its type ${model.entityTypes[es.entityType].name} has no Key`,
      );
  }

  parseDraftAnnotations(model, schemas, qualify);
  parseConcurrency(model, schemas, qualify);
  parseCustomAggregates(model, schemas, qualify);
  parseHierarchies(model, schemas, qualify);
  if (isV4) resolveNavigationsV4(model, joins);
  else resolveNavigationsV2(model, joins);
  resolvePartners(model);
  resolveDraftNavigations(model);
  return model;
}

const list = (x: Xml): Xml[] =>
  x === undefined ? [] : Array.isArray(x) ? x : [x];

// Throws, naming the element, when one lacks an attribute the model can't do without: a
// Property its Type, a navigation its target, a key its property's name
function checkAttributes(schemas: Xml[], isV4: boolean): void {
  const need = (el: Xml, attributes: string[], what: string) => {
    for (const a of attributes) {
      if (typeof el?.[a] !== "string" || !el[a])
        throw new Error(`metadata.xml: ${what} has no ${a}`);
      // The store's rows, and its maps by set, are plain objects: it would set their prototype
      if (a === "Name" && el[a] === "__proto__")
        throw new Error(`metadata.xml: ${what} can't be named __proto__`);
    }
  };
  const named = (kind: string, el: Xml) =>
    typeof el?.Name === "string" && el.Name
      ? `${kind} ${el.Name}`
      : `a ${kind}`;
  const params = (op: Xml, where: string) => {
    for (const p of list(op.Parameter))
      need(p, ["Name", "Type"], `${where}: ${named("Parameter", p)}`);
  };
  for (const schema of schemas) {
    need(schema, ["Namespace"], "a Schema");
    for (const kind of ["EntityType", "ComplexType"]) {
      for (const t of list(schema[kind])) {
        need(t, ["Name"], `a ${kind} of ${schema.Namespace}`);
        const where = `${kind} ${t.Name}`;
        for (const p of list(t.Property))
          need(p, ["Name", "Type"], `${where}: ${named("Property", p)}`);
        // A / goes between a property and its member, a navigation and the next
        for (const p of [...list(t.Property), ...list(t.NavigationProperty)])
          if (String(p.Name).includes("/"))
            throw new Error(
              `metadata.xml: ${where}: ${p.Name} isn't a name: a name has no /`,
            );
        for (const n of list(t.NavigationProperty))
          need(
            n,
            isV4
              ? ["Name", "Type"]
              : ["Name", "Relationship", "FromRole", "ToRole"],
            `${where}: ${named("NavigationProperty", n)}`,
          );
        for (const n of list(t.NavigationProperty))
          for (const c of list(n.ReferentialConstraint))
            need(
              c,
              ["Property", "ReferencedProperty"],
              `${where}: NavigationProperty ${n.Name}: a ReferentialConstraint`,
            );
        for (const k of list(t.Key).flatMap((key) => list(key.PropertyRef)))
          need(k, ["Name"], `${where}: a key's PropertyRef`);
      }
    }
    for (const t of list(schema.EnumType)) {
      need(t, ["Name"], `an EnumType of ${schema.Namespace}`);
      for (const m of list(t.Member))
        need(m, ["Name"], `EnumType ${t.Name}: a Member`);
    }
    for (const a of list(schema.Association)) {
      need(a, ["Name"], `an Association of ${schema.Namespace}`);
      const ends = list(a.End);
      if (ends.length !== 2)
        throw new Error(
          `metadata.xml: Association ${a.Name} has ${ends.length} Ends, not 2`,
        );
      for (const e of ends)
        need(e, ["Role", "Type"], `Association ${a.Name}: an End`);
      for (const side of ["Principal", "Dependent"]) {
        const c = list(a.ReferentialConstraint)[0];
        if (!c) continue;
        const what = `Association ${a.Name}: its ReferentialConstraint's ${side}`;
        need(c[side], ["Role"], what);
        for (const ref of list(c[side].PropertyRef))
          need(ref, ["Name"], `${what}: a PropertyRef`);
      }
    }
    for (const kind of ["Action", "Function"])
      for (const o of list(schema[kind])) {
        need(o, ["Name"], `an ${kind} of ${schema.Namespace}`);
        params(o, `${kind} ${o.Name}`);
      }
    for (const c of list(schema.EntityContainer)) {
      for (const es of list(c.EntitySet))
        need(es, ["Name", "EntityType"], named("EntitySet", es));
      for (const as of list(c.AssociationSet)) {
        need(as, ["Name", "Association"], named("AssociationSet", as));
        for (const e of list(as.End))
          need(e, ["Role", "EntitySet"], `AssociationSet ${as.Name}: an End`);
      }
      for (const fi of list(c.FunctionImport)) {
        need(
          fi,
          isV4 ? ["Name", "Function"] : ["Name"],
          named("FunctionImport", fi),
        );
        params(fi, `FunctionImport ${fi.Name}`);
      }
      for (const ai of list(c.ActionImport))
        need(ai, ["Name", "Action"], named("ActionImport", ai));
    }
  }
}

// The namespace of each alias in the document's <edmx:Include Alias> and <Schema Alias>
function parseAliases(edmx: Xml, schemas: Xml[]): Record<string, string> {
  const aliases: Record<string, string> = Object.create(null);
  for (const ref of list(edmx.Reference))
    for (const inc of list(ref.Include))
      if (inc.Alias) aliases[inc.Alias] = inc.Namespace;
  for (const schema of schemas)
    if (schema.Alias) aliases[schema.Alias] = schema.Namespace;
  return aliases;
}

// A function that resolves a term's alias to its namespace:
// "Common.DraftRoot" -> "com.sap.vocabularies.Common.v1.DraftRoot"
function termQualifier(aliases: Record<string, string>): Qualify {
  return (name) => {
    if (!name) return name;
    const dot = name.lastIndexOf(".");
    const prefix = name.slice(0, dot);
    return `${aliases[prefix] || prefix}${name.slice(dot)}`;
  };
}

// A DefaultValue that isn't a value of its property would turn up as a client's 400 on every
// create, for a mistake that's the metadata's. It's no reason to refuse the rest of a model
// either, so it's dropped, and the startup log says so.
function checkDefaults(model: Model): void {
  const types = [
    ...Object.values(model.entityTypes),
    ...Object.values(model.complexTypes),
  ];
  for (const type of types)
    for (const p of Object.values(type.properties)) {
      if (p.defaultValue === undefined) continue;
      let wrong: string | undefined;
      try {
        propToInternal(p.defaultValue, p);
        if ([...p.defaultValue].length > Number(p.maxLength))
          wrong = "longer than its MaxLength";
      } catch (e) {
        wrong = (e as Error).message;
      }
      if (!wrong) continue;
      model.warnings.push(
        `DefaultValue ignored: ${type.name}.${p.name}: "${p.defaultValue}": ${wrong}`,
      );
      delete p.defaultValue;
    }
}

// Raw "<Tag ...>...</Tag>" (or self-closing) blocks, kept verbatim for re-emission.
function extractBlocks(xml: string, tag: string): string[] {
  const re = new RegExp(
    `<${tag}\\b[^>]*/>|<${tag}\\b[^>]*>[\\s\\S]*?</${tag}>`,
    "g",
  );
  return xml.match(re) || [];
}

export { list, parseMetadata, readMetadata };
