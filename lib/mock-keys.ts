// Keys and foreign keys of generated rows: which sets join which, the order they're generated
// in, and the key part that counts up so every row's key is different.

import { toBase64, utf8 } from "./bytes.ts";
import type { Model, PrimitiveValue, Property, Row } from "./model.ts";
import type { MockRule } from "./config.ts";
import type { MockRules } from "./mock-rules.ts";
import { INTEGER_RANGES } from "./types.ts";
import { DATE_FROM, DAY } from "./mock-samples.ts";
import {
  anchors,
  measuresOf,
  pad,
  ruleFor,
  type Ctx,
  type Rng,
} from "./mock-anchors.ts";
import { uuid } from "./mock-text.ts";
import { decimalScale, primitiveValue } from "./mock-values.ts";

// "props of set hold principalProps of principal" (see foreignKeys)
interface ForeignKey {
  set: string;
  props: string[];
  principal: string;
  principalProps: string[];
}

// An accounting document's number (lower case): AccountingDocument, Belnr
const isAccountingDocument = (name: string) =>
  /^(accountingdocument|belnr)$/.test(name);

// Every join the model knows, as "props of set hold principalProps of principal". A
// navigation and its partner describe the same foreign key, so each is listed once.
function foreignKeys(model: Model): ForeignKey[] {
  const setsOfType: Record<string, string[]> = {};
  for (const es of Object.values(model.entitySets))
    (setsOfType[es.entityType] ||= []).push(es.name);
  const out = new Map<string, ForeignKey>();
  for (const et of Object.values(model.entityTypes)) {
    for (const nav of Object.values(et.navigations)) {
      if (nav.links) continue; // see generateLinks
      // A target that isn't an entity set (a binding to nothing) joins nothing
      if (!model.entitySets[nav.targetSet]) continue;
      for (const source of setsOfType[et.fullName] || []) {
        const fromSource = nav.dependentSide === "source";
        const fk = {
          set: fromSource ? source : nav.targetSet,
          props: nav.join.map((pair) => pair[fromSource ? 0 : 1]),
          principal: fromSource ? nav.targetSet : source,
          principalProps: nav.join.map((pair) => pair[fromSource ? 1 : 0]),
        };
        out.set(JSON.stringify(fk), fk);
      }
    }
  }
  return [...out.values()];
}

// A foreign key that is part of the dependent's key: its values have to be known before the
// rest of the key can be made unique, so the principal is generated first.
function isKeyPart(model: Model, fk: ForeignKey): boolean {
  const type = model.entityTypes[model.entitySets[fk.set].entityType];
  return fk.principal !== fk.set && fk.props.some((p) => type.keys.includes(p));
}

// Principals before the sets whose keys depend on them. A cycle is broken wherever it is
// found; the foreign key that closes it is then filled like any non-key one.
function generationOrder(
  model: Model,
  sets: string[],
  fks: ForeignKey[],
): string[] {
  const order: string[] = [];
  const state = Object.create(null) as Record<string, string>;
  const visit = (set: string) => {
    if (state[set]) return;
    state[set] = "visiting";
    for (const fk of fks)
      if (fk.set === set && sets.includes(fk.principal) && isKeyPart(model, fk))
        visit(fk.principal);
    state[set] = "done";
    order.push(set);
  };
  sets.forEach(visit);
  return order;
}

function copyForeignKey(row: Row, fk: ForeignKey, parent: Row): void {
  fk.props.forEach((p, i) => (row[p] = parent[fk.principalProps[i]]));
}

// What a key value is made for: the key alone, numbered seq, no row around it yet
function keyCtx(prop: Property, rng: Rng, seq: number): Ctx {
  return {
    prop,
    rng,
    index: seq,
    typeName: "",
    measures: measuresOf({}),
    anchors: anchors(rng, seq, seq),
    rules: {},
    path: "",
  };
}

// An item's number under its parent, as SAP keys a document's items (EBELP, POSNR): a short
// string, which counts by 10, 00010, 00020, so items can be put in between
const isItemNumber = (prop: Property) =>
  prop.type === "Edm.String" &&
  [5, 6].includes(Number(prop.maxLength)) &&
  /item|position|posnr|ebelp/i.test(prop.name);

// A key part a row has a value of its own for, which a document's key holds next to its
// number: BKPF's Bukrs and Gjahr around Belnr, a text's language
const OWN_VALUE_KEY =
  /companycode|bukrs|year|gjahr|language|langu|spras|currency|waers|country|land1/;

// Of a key's parts that aren't its parent's (free), the one that counts up, so every row's key
// is different: the one a rule numbers, else the last one that has no rule nor a value of its
// own (CompanyCode, FiscalYear), else the last. The others take values as any property does:
// a journal entry is 1010, 2025, 0100000001, not 0001, 0001, 0000000001.
function countedPart(
  rules: MockRules,
  set: string,
  free: string[],
): string | undefined {
  const rule = (k: string) => ruleFor(rules, set, k);
  return (
    free.find((k) => rule(k)?.value.kind === "count") ??
    free
      .filter((k) => !rule(k) && !OWN_VALUE_KEY.test(k.toLowerCase()))
      .at(-1) ??
    free.filter((k) => !rule(k)).at(-1) ??
    free.at(-1)
  );
}

// An accounting document's number that counts up in its type's range, as SAP numbers them: a
// vendor invoice 1900000001, a G/L posting 0100000001. Unique still, as the count is.
const numberedByType = (prop: Property, rule: MockRule | undefined) =>
  !rule &&
  prop.type === "Edm.String" &&
  isAccountingDocument(prop.name.toLowerCase()) &&
  !(Number(prop.maxLength) < 10);

// A key value that is unique by construction: seq counts up per set (or per parent, when
// the key also holds a foreign key).
function keyValue(prop: Property, seq: number, rng: Rng): PrimitiveValue {
  switch (prop.type) {
    case "Edm.Byte":
    case "Edm.SByte":
    case "Edm.Int16":
    case "Edm.Int32":
      // Past what the type holds there are no more keys, and so no more rows
      return seq > INTEGER_RANGES[prop.type][1] ? null : seq;
    case "Edm.Double":
    case "Edm.Single":
      return seq;
    case "Edm.Int64":
      return String(seq);
    case "Edm.Decimal":
      return seq.toFixed(decimalScale(prop));
    case "Edm.Guid":
      return uuid(rng);
    case "Edm.DateTimeOffset":
      return new Date(DATE_FROM + seq * DAY).toISOString();
    case "Edm.Date":
      return new Date(DATE_FROM + seq * DAY).toISOString().slice(0, 10);
    case "Edm.TimeOfDay":
      return `${pad(Math.floor(seq / 60) % 24, 2)}:${pad(seq % 60, 2)}:00`;
    case "Edm.Binary":
      // Base64, as binary values are kept
      return toBase64(utf8(String(seq)));
    case "Edm.String": {
      // Short string keys are zero-padded the way SAP shows document numbers: 0000000001
      const max = Number(prop.maxLength);
      if (String(seq).length > max) return null;
      return max > 0 && max <= 12 ? pad(seq, max) : String(seq);
    }
    default:
      return primitiveValue(keyCtx(prop, rng, seq), prop.type);
  }
}

const typeOfSet = (model: Model, set: string) =>
  model.entityTypes[model.entitySets[set].entityType];

export {
  copyForeignKey,
  countedPart,
  foreignKeys,
  generationOrder,
  isItemNumber,
  isKeyPart,
  keyCtx,
  keyValue,
  numberedByType,
  typeOfSet,
};
export type { ForeignKey };
