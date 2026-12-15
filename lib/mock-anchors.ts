// What every value is generated with: the seeded random numbers, the row's anchors (its place,
// product, person, date, ...: see Anchors), and what the metadata says a type's properties
// measure.

import type { Property } from "./model.ts";
import type { MockRule } from "./config.ts";
import type { MockRules } from "./mock-rules.ts";
import { own } from "./query.ts";
import {
  ACCOUNTS,
  DATE_FROM,
  DAY,
  DOCUMENT_TYPES,
  EMAIL_DOMAINS,
  FIRST_NAMES,
  LAST_NAMES,
  LOCATIONS,
  PRODUCTS,
  QUARTER_HOUR,
  SIDES,
  STATUSES,
  type DocumentType,
  type Location,
  type Person,
  type Posting,
  type Product,
  type Status,
} from "./mock-samples.ts";
import { numberRange } from "./mock-values.ts";

// A seeded random number generator, uniform in [0, 1)
type Rng = () => number;

// What a value is generated for: the property, the set's generator, the row's number (1..),
// the entity or complex type's name and what the metadata says its properties are, the row's
// anchors, and the set's mock rules (see mock-rules.ts), with path, the complex property the
// value is inside ("Address/"), "" at the top
interface Ctx {
  prop: Property;
  rng: Rng;
  index: number;
  typeName: string;
  measures: Measures;
  anchors: Anchors;
  rules: Record<string, MockRule>;
  path: string;
}

// A type's properties that the metadata marks as the currency of an amount, the unit of a
// quantity, or a quantity (see measure in model.ts); sap:semantics marks a currency or unit
// code on its own
interface Measures {
  currencies: Set<string>;
  units: Set<string>;
  quantities: Set<string>;
  // The units of quantities that are percentages: they hold %
  percentUnits: Set<string>;
}

// A row's location, product, person and date, each picked when a property first asks for
// it, so every location-like, product-like and person-like property of the row (complex
// members included) agrees, and its dates are in order (see DATE_ROLES). The date is in ms.
// email gives the person's next address: one per domain, so a collection's are different.
interface Anchors {
  location(): Location;
  product(): Product;
  person(): Person;
  email(): string;
  date(): number;
  // The row's status of a name (OverallStatus, and its OverallStatusText): one per name
  status(name: string): Status;
  documentType(): DocumentType;
  posting(): Posting;
  // The row's user of a name (CreatedByUser, and its CreatedByUserDescription): one per name
  user(name: string): Person;
}

// FNV-1a: a string -> 32-bit seed
function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++)
    h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

// mulberry32: a small seeded generator, uniform in [0, 1)
function random(seed: string): Rng {
  let a = hash(seed);
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const int = (rng: Rng, n: number) => Math.floor(rng() * n); // 0 .. n-1

const pick = <T>(rng: Rng, list: T[]): T => list[int(rng, list.length)];

const pad = (n: number, width: number) => String(n).padStart(width, "0");

const measuresOfType = new WeakMap<Record<string, Property>, Measures>();

function measuresOf(properties: Record<string, Property>): Measures {
  let m = measuresOfType.get(properties);
  if (m) return m;
  m = {
    currencies: new Set(),
    units: new Set(),
    quantities: new Set(),
    percentUnits: new Set(),
  };
  for (const p of Object.values(properties)) {
    if (p.measure?.currency) m.currencies.add(p.measure.currency);
    if (p.measure?.unit) {
      m.units.add(p.measure.unit);
      m.quantities.add(p.name);
      if (isNumber(p) && numberRange(p)[2] === "a percentage")
        m.percentUnits.add(p.measure.unit);
    }
    if (p.sap.semantics === "currency-code") m.currencies.add(p.name);
    if (p.sap.semantics === "unit-of-measure") m.units.add(p.name);
  }
  measuresOfType.set(properties, m);
  return m;
}

// A new row's anchors: nothing is picked until a property asks. The date grows with the row,
// row index of count, across the year, a few days either way: documents made later have
// higher numbers, as an SAP number range assigns them.
function anchors(rng: Rng, index: number, count: number): Anchors {
  let location: Location | undefined;
  let product: Product | undefined;
  let person: Person | undefined;
  let emails = 0;
  let date: number | undefined;
  let documentType: DocumentType | undefined;
  let posting: Posting | undefined;
  const statuses = new Map<string, Status>();
  const users = new Map<string, Person>();
  const personOf = () =>
    (person ??= { first: pick(rng, FIRST_NAMES), last: pick(rng, LAST_NAMES) });
  return {
    location: () => (location ??= pick(rng, LOCATIONS)),
    product: () => (product ??= pick(rng, PRODUCTS)),
    person: personOf,
    email: () => {
      const { first, last } = personOf();
      const domain = EMAIL_DOMAINS[emails++ % EMAIL_DOMAINS.length];
      return `${first}.${last}@${domain}`.toLowerCase();
    },
    date: () =>
      (date ??=
        DATE_FROM +
        (Math.floor(((index - 1) / Math.max(count, 1)) * 330) + int(rng, 7)) *
          DAY +
        int(rng, 24 * 4) * QUARTER_HOUR),
    status: (name) => {
      let s = statuses.get(name);
      if (!s) statuses.set(name, (s = pick(rng, STATUSES)));
      return s;
    },
    documentType: () => (documentType ??= pick(rng, DOCUMENT_TYPES)),
    user: (name) => {
      let u = users.get(name);
      if (!u)
        users.set(
          name,
          (u = { first: pick(rng, FIRST_NAMES), last: pick(rng, LAST_NAMES) }),
        );
      return u;
    },
    posting: () => {
      if (posting) return posting;
      const side = int(rng, 2);
      const { code, text, keys } = pick(rng, ACCOUNTS);
      return (posting = {
        side: SIDES[side],
        account: { code, text },
        key: keys[side],
      });
    },
  };
}

// The rule for a set's property: both are names of the model's, toString or valueOf too
function ruleFor(
  rules: MockRules,
  set: string,
  path: string,
): MockRule | undefined {
  return own(own(rules, set), path);
}

// How a value is made, as --explain says it (see sourceOf): filler, a stand-in a rule would
// do better (the property's name and a number, random digits)
interface How {
  how: string;
  filler?: boolean;
}

const NUMBER_TYPES = ["Edm.Decimal", "Edm.Double", "Edm.Single"];

const isNumber = (p: Property) => NUMBER_TYPES.includes(p.type);

// A whole number's type
const isWhole = (p: Property) => /^Edm\.(S?Byte|Int(16|32|64))$/.test(p.type);

export {
  anchors,
  int,
  isNumber,
  isWhole,
  measuresOf,
  pad,
  pick,
  random,
  ruleFor,
};
export type { Anchors, Ctx, How, Measures, Rng };
