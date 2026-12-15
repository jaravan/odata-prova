// The annotations of metadata.xml that the server acts on, read into the Model: Core.Computed,
// an amount's currency and a quantity's unit (Measures), and what says what a property's
// values are like (Common.Label, Validation.Minimum and Maximum, UI.DataPoint).

import type {
  Bound,
  ComplexType,
  EntityType,
  Model,
  Property,
} from "./model.ts";
import { own } from "./query.ts";
import { list, type Qualify, type Xml } from "./metadata.ts";

// Core.Computed on an entity type's property, inline or in an <Annotations> block targeting
// it ("Ns.Type/Prop"), sets p.computed: the service fills the value in, so a write doesn't
// need to carry it. V2 documents can carry these V4 annotations too.
function parseComputed(model: Model, schemas: Xml[], qualify: Qualify): void {
  const computed = (annotations: Xml) =>
    list(annotations).some(
      (a: Xml) =>
        !a.Qualifier &&
        qualify(a.Term) === "Org.OData.Core.V1.Computed" &&
        a.Bool !== "false",
    );
  for (const schema of schemas) {
    for (const et of schema.EntityType || [])
      for (const p of et.Property || [])
        if (computed(p.Annotation))
          model.entityTypes[`${schema.Namespace}.${et.Name}`].properties[
            p.Name
          ].computed = true;
    for (const block of list(schema.Annotations)) {
      const [typeName, propName, ...rest] = String(block.Target).split("/");
      const p = model.entityTypes[qualify(typeName)]?.properties[propName];
      if (p && !rest.length && computed(block.Annotation)) p.computed = true;
    }
  }
}

// Which property holds an amount's currency or a quantity's unit, into p.measure: V4's
// Measures.ISOCurrency and Measures.Unit with a Path (inline, or in an <Annotations> block
// targeting "Ns.Type/Prop"), and V2's sap:unit, which names the property either way: it's a
// currency when that property says so (sap:semantics="currency-code") or is named like one.
// The mock data generator reads them (see generate.ts).
function parseMeasures(model: Model, schemas: Xml[], qualify: Qualify): void {
  const TERMS: Record<string, "currency" | "unit"> = {
    "Org.OData.Measures.V1.ISOCurrency": "currency",
    "Org.OData.Measures.V1.Unit": "unit",
  };
  const read = (p: Property | undefined, annotations: Xml) => {
    for (const a of list(annotations)) {
      const kind = TERMS[qualify(a.Term)];
      // A Path, as an attribute or an element; a String (a fixed currency) names no property
      if (p && kind && !a.Qualifier && typeof a.Path === "string")
        (p.measure ??= {})[kind] = a.Path;
      // A fixed unit, the same in every row: a percentage's %
      else if (
        p &&
        kind === "unit" &&
        !a.Qualifier &&
        typeof a.String === "string"
      )
        (p.measure ??= {}).unitValue = a.String;
    }
  };
  const types = { ...model.entityTypes, ...model.complexTypes };
  for (const schema of schemas) {
    for (const t of [
      ...(schema.EntityType || []),
      ...(schema.ComplexType || []),
    ])
      for (const p of t.Property || [])
        read(
          types[`${schema.Namespace}.${t.Name}`]?.properties[p.Name],
          p.Annotation,
        );
    for (const block of list(schema.Annotations)) {
      const [typeName, propName, ...rest] = String(block.Target).split("/");
      if (!rest.length)
        read(
          own(types, qualify(typeName))?.properties[propName],
          block.Annotation,
        );
    }
  }
  for (const t of Object.values(types))
    for (const p of Object.values(t.properties)) {
      const target = p.sap.unit && t.properties[p.sap.unit];
      if (!target || p.measure?.currency || p.measure?.unit) continue;
      const currency =
        target.sap.semantics === "currency-code" ||
        (target.sap.semantics !== "unit-of-measure" &&
          /currency|waers|curr|cuky/i.test(target.name));
      p.measure = { [currency ? "currency" : "unit"]: target.name };
    }
}

// What says what a property's values are like, inline or in an <Annotations> block targeting
// "Ns.Type/Prop": its Common.Label with a String, into p.commonLabel, and its
// Validation.Minimum and Maximum, into p.minimum and p.maximum. The mock data generator reads
// them (see generate.ts).
function parseValueHints(model: Model, schemas: Xml[], qualify: Qualify): void {
  const VALIDATION = "Org.OData.Validation.V1";
  const bound = (a: Xml): Bound | undefined => {
    const value = Number(a.Decimal ?? a.Int ?? a.Float ?? a.Double);
    if (!Number.isFinite(value)) return undefined;
    const exclusive = list(a.Annotation).some(
      (e: Xml) =>
        qualify(e.Term) === `${VALIDATION}.Exclusive` && e.Bool !== "false",
    );
    return { value, exclusive };
  };
  const read = (p: Property | undefined, annotations: Xml) => {
    if (!p) return;
    for (const a of list(annotations)) {
      if (a.Qualifier) continue;
      const term = qualify(a.Term);
      if (
        term === "com.sap.vocabularies.Common.v1.Label" &&
        typeof a.String === "string"
      )
        p.commonLabel ??= a.String;
      else if (term === `${VALIDATION}.Minimum`) p.minimum ??= bound(a);
      else if (term === `${VALIDATION}.Maximum`) p.maximum ??= bound(a);
    }
  };
  const types = { ...model.entityTypes, ...model.complexTypes };
  for (const schema of schemas) {
    for (const t of [
      ...(schema.EntityType || []),
      ...(schema.ComplexType || []),
    ])
      for (const p of t.Property || [])
        read(
          types[`${schema.Namespace}.${t.Name}`]?.properties[p.Name],
          p.Annotation,
        );
    for (const block of list(schema.Annotations)) {
      const [typeName, propName, ...rest] = String(block.Target).split("/");
      if (!rest.length)
        read(
          own(types, qualify(typeName))?.properties[propName],
          block.Annotation,
        );
    }
  }
}

// A type's UI.DataPoints (any qualifier) drawn as a progress bar or a rating, inline or in an
// <Annotations> block targeting the type, into p.dataPoint of the property their Value is.
// The mock data generator reads them (see generate.ts).
function parseDataPoints(model: Model, schemas: Xml[], qualify: Qualify): void {
  const read = (t: EntityType | ComplexType | undefined, annotations: Xml) => {
    if (!t) return;
    for (const a of list(annotations)) {
      if (qualify(a.Term) !== "com.sap.vocabularies.UI.v1.DataPoint") continue;
      const fields = Object.fromEntries(
        list(a.Record?.PropertyValue).map((v: Xml) => [v.Property, v]),
      );
      const p = own(t.properties, String(fields.Value?.Path));
      const visualization = String(fields.Visualization?.EnumMember ?? "")
        .split("/")
        .at(-1);
      if (!p || (visualization !== "Progress" && visualization !== "Rating"))
        continue;
      const target = fields.TargetValue;
      const value = Number(
        target?.Decimal ?? target?.Int ?? target?.Float ?? target?.Double,
      );
      p.dataPoint ??= {
        visualization,
        target:
          typeof target?.Path === "string"
            ? target.Path
            : Number.isFinite(value)
              ? value
              : undefined,
      };
    }
  };
  const types = { ...model.entityTypes, ...model.complexTypes };
  for (const schema of schemas) {
    for (const t of [
      ...(schema.EntityType || []),
      ...(schema.ComplexType || []),
    ])
      read(types[`${schema.Namespace}.${t.Name}`], t.Annotation);
    for (const block of list(schema.Annotations))
      if (!String(block.Target).includes("/"))
        read(own(types, qualify(String(block.Target))), block.Annotation);
  }
}

export { parseComputed, parseDataPoints, parseMeasures, parseValueHints };
