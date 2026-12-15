// Mock rows for the entity sets that have no seed file, generated from the model alone.
//
// The data is deterministic: each entity set's random numbers are seeded from its name, so
// every restart (and every CI run) sees the same rows. What makes it usable, not just random:
//   - values fit their property: MaxLength, Precision and Scale, enum members, complex types
//   - property names pick plausible values: *Currency -> EUR, *Email -> an address, ...
//   - the values that go together agree: a row's city, postal code, region, country,
//     currency, language and company code come from one location, its product and unit
//     from one product, its names and email addresses from one person (see Anchors)
//   - foreign keys hold the keys of real rows, so navigation and $expand return something.
//     When the foreign key is part of the key (an order's items), the rest of the key counts
//     up per parent: items 00010, 00020 of one order, 00010 of the next (an item number
//     counts by 10, as SAP's do; see isItemNumber).
//   - an SAP document's values agree too: its type, number range and transaction, its
//     posting key, users, org units, fiscal period, and its currencies at the ECB's rates
//   - items agree with their header: they take its currency, exchange rate, company code and
//     plant, and its total is the sum of theirs, when it's clear which properties those are
//     (see itemsInherit, headerTotals)
//   - an amount has its currency's decimals: none in JPY, three in KWD (see inCurrency)
//
// Values are produced in the store's internal representation (see types.ts).

import type {
  EntityType,
  LinkSet,
  Model,
  PrimitiveValue,
  Property,
  PropertyValue,
  Row,
} from "./model.ts";
import type { MockRule, MockValue } from "./config.ts";
import type { MockRules } from "./mock-rules.ts";
import { EUR_RATES, PEGGED_TO_USD, RATES_DATE } from "./exchange-rates.ts";
import { own } from "./query.ts";
import { INTEGER_RANGES, propToInternal } from "./types.ts";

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

// A place, and what goes with it. postal is the place's format: # is a random digit, @ a
// random letter. Company codes in the style of SAP Best Practices (1010 Germany, 1710 United
// States); language is SAP's language key.
interface Location {
  city: string;
  postal: string;
  region: string;
  regionName: string;
  country: string;
  countryName: string;
  currency: string;
  language: string;
  companyCode: string;
}

// A product, and its unit of measure. price is the usual range of its unit price; integral
// units are counted (5 PC), the others measured (41.650 L).
interface Product {
  name: string;
  unit: string;
  price: [number, number];
  integral: boolean;
}

// A person: a row's first and last name, contact name and email addresses
interface Person {
  first: string;
  last: string;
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

// "props of set hold principalProps of principal" (see foreignKeys)
interface ForeignKey {
  set: string;
  props: string[];
  principal: string;
  principalProps: string[];
}

// The most rows generated under one parent (see generateData): an order's items
const ITEMS_PER_PARENT = 5;
const DAY = 24 * 60 * 60 * 1000;
const QUARTER_HOUR = 15 * 60 * 1000;
// Dates fall in last year, a whole calendar year: the data looks recent, and only changes on
// January 1st. A year (FiscalYear, ModelYear) is the dates' year or one of the three before.
const DATE_YEAR = new Date().getUTCFullYear() - 1;
const DATE_FROM = Date.UTC(DATE_YEAR, 0, 1);

const COMPANIES = [
  "Acme Components",
  "Nordic Steel",
  "Globex Industries",
  "Initech Systems",
  "Umbrella Supplies",
  "Stark Manufacturing",
  "Wayne Logistics",
  "Soylent Foods",
  "Hooli Electronics",
  "Vandelay Imports",
];
const DE = {
  country: "DE",
  countryName: "Germany",
  currency: "EUR",
  language: "DE",
  companyCode: "1010",
};
const US = {
  country: "US",
  countryName: "United States",
  currency: "USD",
  language: "EN",
  companyCode: "1710",
};
const GB = {
  country: "GB",
  countryName: "United Kingdom",
  currency: "GBP",
  language: "EN",
  companyCode: "1110",
};
const FR = {
  country: "FR",
  countryName: "France",
  currency: "EUR",
  language: "FR",
  companyCode: "1210",
};
const LOCATIONS: Location[] = [
  {
    ...DE,
    city: "Walldorf",
    postal: "69###",
    region: "BW",
    regionName: "Baden-Württemberg",
  },
  {
    ...DE,
    city: "Berlin",
    postal: "10###",
    region: "BE",
    regionName: "Berlin",
  },
  {
    ...DE,
    city: "Munich",
    postal: "80###",
    region: "BY",
    regionName: "Bavaria",
  },
  {
    ...DE,
    city: "Hamburg",
    postal: "20###",
    region: "HH",
    regionName: "Hamburg",
  },
  {
    ...US,
    city: "Palo Alto",
    postal: "943##",
    region: "CA",
    regionName: "California",
  },
  {
    ...US,
    city: "New York",
    postal: "100##",
    region: "NY",
    regionName: "New York",
  },
  {
    ...US,
    city: "Chicago",
    postal: "606##",
    region: "IL",
    regionName: "Illinois",
  },
  {
    ...GB,
    city: "London",
    postal: "EC#A #@@",
    region: "ENG",
    regionName: "England",
  },
  {
    ...GB,
    city: "Manchester",
    postal: "M# #@@",
    region: "ENG",
    regionName: "England",
  },
  {
    ...FR,
    city: "Paris",
    postal: "750##",
    region: "IDF",
    regionName: "Île-de-France",
  },
  {
    ...FR,
    city: "Lyon",
    postal: "690##",
    region: "ARA",
    regionName: "Auvergne-Rhône-Alpes",
  },
  {
    city: "Madrid",
    postal: "280##",
    region: "MD",
    regionName: "Madrid",
    country: "ES",
    countryName: "Spain",
    currency: "EUR",
    language: "ES",
    companyCode: "1310",
  },
  {
    city: "Milan",
    postal: "201##",
    region: "MI",
    regionName: "Lombardy",
    country: "IT",
    countryName: "Italy",
    currency: "EUR",
    language: "IT",
    companyCode: "1410",
  },
  {
    city: "Amsterdam",
    postal: "10## @@",
    region: "NH",
    regionName: "North Holland",
    country: "NL",
    countryName: "Netherlands",
    currency: "EUR",
    language: "NL",
    companyCode: "1510",
  },
  {
    city: "Zurich",
    postal: "80##",
    region: "ZH",
    regionName: "Zurich",
    country: "CH",
    countryName: "Switzerland",
    currency: "CHF",
    language: "DE",
    companyCode: "1610",
  },
  {
    city: "Tokyo",
    postal: "1##-####",
    region: "13",
    regionName: "Tokyo",
    country: "JP",
    countryName: "Japan",
    currency: "JPY",
    language: "JA",
    companyCode: "1810",
  },
];
const PRODUCTS: Product[] = [
  { name: "Steel Bracket", unit: "PC", price: [2, 20], integral: true },
  { name: "Aluminum Housing", unit: "PC", price: [15, 80], integral: true },
  { name: "Copper Wire", unit: "M", price: [0.5, 4], integral: false },
  { name: "Hex Bolt M8", unit: "PC", price: [0.1, 2], integral: true },
  { name: "Rubber Gasket", unit: "PC", price: [0.5, 5], integral: true },
  { name: "Circuit Board", unit: "EA", price: [20, 150], integral: true },
  { name: "Hydraulic Pump", unit: "EA", price: [300, 2500], integral: true },
  { name: "Ball Bearing", unit: "PC", price: [3, 40], integral: true },
  { name: "LED Panel", unit: "EA", price: [40, 300], integral: true },
  { name: "Safety Valve", unit: "EA", price: [50, 400], integral: true },
  { name: "Hydraulic Oil", unit: "L", price: [3, 15], integral: false },
  { name: "Steel Sheet", unit: "KG", price: [1, 6], integral: false },
];
const FIRST_NAMES = [
  "Anna",
  "Ben",
  "Clara",
  "David",
  "Elena",
  "Felix",
  "Grace",
  "Hugo",
  "Iris",
  "Jonas",
];
const LAST_NAMES = [
  "Schmidt",
  "Miller",
  "Rossi",
  "Dubois",
  "Novak",
  "Jensen",
  "Garcia",
  "Kowalski",
  "Tanaka",
  "Silva",
];
// Reserved for examples (RFC 2606)
const EMAIL_DOMAINS = ["example.com", "example.org", "example.net"];
const STREETS = [
  "Main Street",
  "Market Square",
  "Station Road",
  "Park Avenue",
  "Harbour Lane",
];
// A status's code and text: a one-letter code is a status's, not its text's first letter
// (Completed and Cancelled would both be C)
interface Status {
  code: string;
  text: string;
}
const STATUSES: Status[] = [
  { code: "O", text: "Open" },
  { code: "P", text: "In Process" },
  { code: "A", text: "Approved" },
  { code: "C", text: "Completed" },
  { code: "X", text: "Cancelled" },
];
// An accounting document's type, and what follows it in S/4HANA Best Practices: its number
// range's first digits, the transaction that posts it, the reference document's type
// (Awtyp) and the business transaction (Glvor). G/L postings and invoices most often.
interface DocumentType {
  code: string;
  text: string;
  range: string;
  transaction: string;
  reference: string;
  business: string;
}
const DOCUMENT_TYPES: DocumentType[] = [
  ["SA", "G/L Account Document", "01", "FB50", "BKPF", "RFBU"],
  ["SA", "G/L Account Document", "01", "FB50", "BKPF", "RFBU"],
  ["KR", "Vendor Invoice", "19", "FB60", "BKPF", "RFBU"],
  ["KR", "Vendor Invoice", "19", "FB60", "BKPF", "RFBU"],
  ["DR", "Customer Invoice", "18", "FB70", "BKPF", "RFBU"],
  ["RE", "Invoice - Gross", "51", "MIRO", "RMRP", "RMRP"],
  ["RV", "Billing Doc. Transfer", "90", "VF01", "VBRK", "SD00"],
  ["WE", "Goods Receipt", "50", "MIGO", "MKPF", "RMWE"],
].map(([code, text, range, transaction, reference, business]) => ({
  code,
  text,
  range,
  transaction,
  reference,
  business,
}));
// A journal entry item's side and account: debit (S, Soll) or credit (H, Haben), on a G/L
// account (S), a customer (D) or a supplier (K), and the posting key they make: 40 and 50 on a
// G/L account, 01 and 11 on a customer, 21 and 31 on a supplier. G/L lines most often.
interface Posting {
  side: { code: string; text: string };
  account: { code: string; text: string };
  key: string;
}
const SIDES = [
  { code: "S", text: "Debit" },
  { code: "H", text: "Credit" },
];
const ACCOUNTS = [
  { code: "S", text: "G/L Account", keys: ["40", "50"] },
  { code: "S", text: "G/L Account", keys: ["40", "50"] },
  { code: "S", text: "G/L Account", keys: ["40", "50"] },
  { code: "D", text: "Customer", keys: ["01", "11"] },
  { code: "K", text: "Supplier", keys: ["21", "31"] },
];
// An accounting document's number (lower case): AccountingDocument, Belnr
const isAccountingDocument = (name: string) =>
  /^(accountingdocument|belnr)$/.test(name);
const JOB_TITLES = [
  "Sales Manager",
  "Buyer",
  "Accountant",
  "Purchasing Agent",
  "Sales Representative",
  "Owner",
];
const WORDS = [
  "standard",
  "delivery",
  "urgent",
  "quality",
  "checked",
  "spare",
  "part",
  "bulk",
  "order",
  "replacement",
  "maintenance",
  "service",
  "annual",
  "contract",
  "sample",
];

// --- Randomness ---------------------------------------------------------------------------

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

// --- Foreign keys -------------------------------------------------------------------------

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

// --- Values -------------------------------------------------------------------------------

// "PurchaseOrderId" -> "Purchase Order Id"
function humanize(name: string): string {
  return name
    .replace(/_/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
    .trim();
}

function fit(s: string, maxLength: string | undefined): string {
  const max = Number(maxLength);
  return max > 0 && s.length > max ? s.slice(0, max) : s;
}

// A label made of a name and the row's number ("Category 3"), or digits as long as the
// property, when the label wouldn't fit whole: Extension, MaxLength 4, is 4521, not "Exte"
function labelOr(c: Ctx, name: string): string {
  const s = `${humanize(name)} ${c.index}`;
  const max = Number(c.prop.maxLength);
  if (!(max > 0 && s.length > max)) return s;
  const width = Math.min(max, 10);
  return pad(int(c.rng, 10 ** width), width);
}

// A postal code of the row's location, in its country's format: 69190, EC1A 4BX, 1012 KX
function postalCode(c: Ctx): string {
  return c.anchors
    .location()
    .postal.replace(/[#@]/g, (ch) =>
      ch === "#"
        ? String(int(c.rng, 10))
        : String.fromCharCode(65 + int(c.rng, 26)),
    );
}

// A code (at most 3 long: DE, BW) or a name (Germany), whichever the property can hold
const codeOrName = (c: Ctx, code: string, name: string) =>
  Number(c.prop.maxLength) <= 3 ? code : name;

function uuid(rng: Rng): string {
  const hex = Array.from({ length: 32 }, () => int(rng, 16).toString(16));
  hex[12] = "4";
  hex[16] = (8 + int(rng, 4)).toString(16);
  const s = hex.join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}

// How a value is made, as --explain says it (see sourceOf): filler, a stand-in a rule would
// do better (the property's name and a number, random digits)
interface How {
  how: string;
  filler?: boolean;
}

// A criticality (UI.Criticality): 0 neutral, 1 negative, 2 critical, 3 positive. Mostly
// neutral or positive, as most documents are fine.
const CRITICALITIES = [0, 0, 0, 1, 2, 3, 3, 3];
const isCriticality = (name: string) => /criticality$/.test(name);

// A fiscal year and period (lower case): FiscalYear, Gjahr; FiscalPeriod, Monat, Poper. They
// follow the row's date, a calendar fiscal year: period 001 is January.
const isFiscalYear = (name: string) => /(fiscal|^)year$|gjahr$/.test(name);
const isFiscalPeriod = (name: string) =>
  /fiscalperiod$|^period$|monat$|poper$/.test(name);
const yearOf = (date: number) => new Date(date).getUTCFullYear();
const monthOf = (date: number) => new Date(date).getUTCMonth() + 1;

// An org unit's name, by the names of its code (a regex's alternatives)
const ORG_UNITS: Record<string, string> = {
  "companycode|bukrs": "Company Code",
  "plant|werks": "Plant",
  "salesorganization|vkorg": "Sales Organization",
  "purchasingorganization|ekorg": "Purchasing Organization",
};

// The name or text of something: CompanyCodeName, CurrencyText, UnitTxt
const TEXT_SUFFIX = /(name|text|txt|desc|descr|description)$/;

// A deletion or blocked flag (lower case): IsDeleted, DeletionIndicator, IsBlocked, Loekz,
// Sperr. Set on about 1 row in 10, as most documents are neither: true, or as a text of one
// character, SAP's X (and empty for not set).
const isRareFlag = (name: string) =>
  /deleted|deletion|loekz|lvorm|blocked|sperr/.test(name) &&
  !TEXT_SUFFIX.test(name);
const isTextFlag = (prop: Property) =>
  Number(prop.maxLength) === 1 && isRareFlag(prop.name.toLowerCase());

// A string that suits the property's name, and how it's made. Checked in order: the specific
// names come before the generic ones (CurrencyCode is a currency, not a code; CompanyCode is a
// code). One marked "code" gives a code, so a name or text of it skips it (see stringRule):
// a CompanyCodeName is a company's name, not 1010.
const STRING_RULES: [RegExp, (c: Ctx) => string, How, "code"?][] = [
  [
    /criticality$/,
    (c) => String(pick(c.rng, CRITICALITIES)),
    { how: "a criticality, 0 to 3" },
  ],
  [/e-?mail/, (c) => c.anchors.email(), { how: "follows the row's person" }],
  [
    /phone|mobile|fax|telephone|^tel/,
    (c) => `+1 555 01${pad(int(c.rng, 100), 2)}`,
    { how: "a phone number" },
  ],
  [
    /url|website|homepage/,
    (c) => `https://example.com/${c.index}`,
    { how: "a web address" },
  ],
  [
    /photo|image|picture|path/,
    (c) => `/images/${c.index}.jpg`,
    { how: "an image path" },
  ],
  [
    /courtesy|salutation|anrede/,
    (c) => pick(c.rng, ["Mr.", "Ms.", "Dr."]),
    { how: "a courtesy title" },
  ],
  [
    /currency|waers/,
    (c) => c.anchors.location().currency,
    { how: "follows the row's place" },
    "code",
  ],
  [
    /country|land1/,
    (c) => {
      const l = c.anchors.location();
      return codeOrName(c, l.country, l.countryName);
    },
    { how: "follows the row's place" },
  ],
  [
    /city|town|ort01/,
    (c) => c.anchors.location().city,
    { how: "follows the row's place" },
  ],
  [/postal|zip|postcode|pstlz/, postalCode, { how: "follows the row's place" }],
  [
    /street|address/,
    (c) => `${1 + int(c.rng, 200)} ${pick(c.rng, STREETS)}`,
    { how: "a street" },
  ],
  [
    /region|state/,
    (c) => {
      const l = c.anchors.location();
      return codeOrName(c, l.region, l.regionName);
    },
    { how: "follows the row's place" },
  ],
  [
    /language|langu|spras/,
    (c) => c.anchors.location().language,
    { how: "follows the row's place" },
    "code",
  ],
  [
    /companycode|bukrs/,
    (c) => c.anchors.location().companyCode,
    { how: "follows the row's place" },
    "code",
  ],
  [
    // As S/4HANA Best Practices sets them up: company code 1010's plant, sales and purchasing
    // organization are 1010 too
    /(plant|werks|salesorganization|vkorg|purchasingorganization|ekorg)$/,
    (c) => c.anchors.location().companyCode,
    { how: "the row's company code" },
    "code",
  ],
  [
    // A plant's storage locations, as Best Practices numbers them: 101A and 101B in 1010
    /(storagelocation|lgort)$/,
    (c) =>
      `${c.anchors.location().companyCode.slice(0, 3)}${pick(c.rng, ["A", "B"])}`,
    { how: "a storage location of the row's plant" },
    "code",
  ],
  [
    // Their names, as Best Practices has them: Company Code 1010, Plant 1010
    /(companycode|bukrs|plant|werks|salesorganization|vkorg|purchasingorganization|ekorg)_?(name|text|txt|desc|descr|description)$/,
    (c) => {
      const name = c.prop.name.toLowerCase();
      const unit = Object.entries(ORG_UNITS).find(([re]) =>
        new RegExp(`(${re})_?[a-z]*$`).test(name),
      )![1];
      return `${unit} ${c.anchors.location().companyCode}`;
    },
    { how: "its unit and the row's company code, such as Plant 1010" },
  ],
  [
    // AccountingDocumentType SA, and its AccountingDocumentTypeName G/L Account Document
    /^(accountingdocumenttype_?(name|text|txt|desc|descr|description)?|blart)$/,
    (c) =>
      TEXT_SUFFIX.test(c.prop.name.toLowerCase())
        ? c.anchors.documentType().text
        : c.anchors.documentType().code,
    { how: "the row's document type" },
  ],
  [
    // DebitCreditCode S, and its DebitCreditCodeName Debit
    /^(debitcreditcode|shkzg)(_?(name|text|txt|desc|descr|description))?$/,
    (c) =>
      TEXT_SUFFIX.test(c.prop.name.toLowerCase())
        ? c.anchors.posting().side.text
        : c.anchors.posting().side.code,
    { how: "the row's debit or credit" },
  ],
  [
    /^(financialaccounttype|koart)(_?(name|text|txt|desc|descr|description))?$/,
    (c) =>
      TEXT_SUFFIX.test(c.prop.name.toLowerCase())
        ? c.anchors.posting().account.text
        : c.anchors.posting().account.code,
    { how: "the row's account type" },
  ],
  [
    /^(postingkey|bschl)$/,
    (c) => c.anchors.posting().key,
    { how: "follows the row's debit or credit and account type" },
  ],
  [
    // A rate typed as text: 0.5 to 2, or the real one between a document's currencies (see
    // currencyPair)
    /(exchangerate|ukurs|kursf)$/,
    (c) => (0.5 + c.rng() * 1.5).toFixed(5),
    { how: "an exchange rate, 0.5 to 2" },
  ],
  [
    // SAP's standard rate type (Kurst), and its text: what an S/4HANA document is posted at
    /^(exchangeratetype|kurst)(_?(name|text|txt|desc|descr|description))?$/,
    (c) =>
      TEXT_SUFFIX.test(c.prop.name.toLowerCase())
        ? "Standard translation at average rate"
        : "M",
    { how: "M, the standard rate type" },
  ],
  [
    // A supplier's own invoice number, which the document refers to: not one of SAP's
    /^(documentreferenceid|xblnr)$/,
    (c) => `INV-${pad(int(c.rng, 10 ** 6), 6)}`,
    { how: "a supplier's invoice number, INV-######" },
  ],
  [
    /^(transactioncode|tcode)$/,
    (c) => c.anchors.documentType().transaction,
    { how: "follows the row's document type" },
  ],
  [
    /^(referencedocumenttype|awtyp)$/,
    (c) => c.anchors.documentType().reference,
    { how: "follows the row's document type" },
  ],
  [
    /^(businesstransactiontype|glvor)$/,
    (c) => c.anchors.documentType().business,
    { how: "follows the row's document type" },
  ],
  [
    // Not a key: some document of the type's range
    /^(accountingdocument|belnr)$/,
    (c) => c.anchors.documentType().range + pad(1 + int(c.rng, 99999), 8),
    { how: "a number in its document type's range" },
  ],
  [
    /(fiscal|^)year$|gjahr$/,
    (c) => String(yearOf(c.anchors.date())),
    { how: "the year of the row's date" },
  ],
  [
    /fiscalyearperiod$/,
    (c) => {
      const date = c.anchors.date();
      return `${yearOf(date)}${pad(monthOf(date), 3)}`;
    },
    { how: "the year and month of the row's date" },
  ],
  [
    /fiscalperiod$|^period$|monat$|poper$/,
    (c) =>
      pad(
        monthOf(c.anchors.date()),
        Math.min(Number(c.prop.maxLength) || 3, 3),
      ),
    { how: "the month of the row's date" },
  ],
  [
    /status/,
    (c) => {
      // A status and its text are one: OverallStatus O, OverallStatusText Open
      const name = c.prop.name.toLowerCase();
      const text = TEXT_SUFFIX.test(name);
      const status = c.anchors.status(
        name.replace(/_?(name|text|txt|desc|descr|description|code)$/, ""),
      );
      return text || Number(c.prop.maxLength) > 2 ? status.text : status.code;
    },
    { how: "a status" },
  ],
  [
    /unit|uom|meins/,
    (c) => c.anchors.product().unit,
    { how: "follows the row's product" },
    "code",
  ],
  [
    /first ?name|given ?name/,
    (c) => c.anchors.person().first,
    { how: "follows the row's person" },
  ],
  [
    /last ?name|surname|family ?name/,
    (c) => c.anchors.person().last,
    { how: "follows the row's person" },
  ],
  [
    // A user's name next to its ID: CreatedByUserDescription, CreatedByName
    /(user|userid|by|ernam|aenam|usnam)_?(fullname|name|text|txt|desc|descr|description)$/,
    (c) => {
      const { first, last } = c.anchors.user(
        c.prop.name
          .toLowerCase()
          .replace(/_?(fullname|name|text|txt|desc|descr|description)$/, ""),
      );
      return `${first} ${last}`;
    },
    { how: "the name of the row's user" },
  ],
  [
    // A user as SAP has one, not a person's name: CreatedByUser, LastChangedBy, Ernam
    /(user|userid|by|ernam|aenam|usnam|uname)$/,
    (c) => {
      const { first, last } = c.anchors.user(c.prop.name.toLowerCase());
      return `${first[0]}${last}`.toUpperCase().slice(0, 12);
    },
    { how: "a user ID, such as HSILVA" },
  ],
  [
    /(code|id|number|no|nr)$/,
    (c) => {
      const width = Math.min(Number(c.prop.maxLength) || 6, 10);
      return pad(int(c.rng, 10 ** width), width);
    },
    { how: "random digits", filler: true },
  ],
  [
    /^title$|(contact|job)title$/,
    (c) => pick(c.rng, JOB_TITLES),
    { how: "a job title" },
  ],
  [/contact|person/, fullName, { how: "follows the row's person" }],
  // Someone else than the row's person: an employee is not its contact
  [
    /employee|user|owner|manager/,
    (c) => `${pick(c.rng, FIRST_NAMES)} ${pick(c.rng, LAST_NAMES)}`,
    { how: "a person's name" },
  ],
  [
    /company|supplier|vendor|customer|partner|manufacturer|shipper|shipname/,
    (c) => pick(c.rng, COMPANIES),
    { how: "a company's name" },
  ],
  [
    /product|material|article/,
    (c) => c.anchors.product().name,
    { how: "follows the row's product" },
  ],
  [
    /desc|text|note|comment|remark|memo/,
    (c) => {
      const pool = [...WORDS];
      const words = Array.from(
        { length: 3 + int(c.rng, 4) },
        () => pool.splice(int(c.rng, pool.length), 1)[0],
      ).join(" ");
      return words[0].toUpperCase() + words.slice(1);
    },
    { how: "a few words" },
  ],
  [/name$|title$/, nameRule, { how: "its name and a number", filler: true }],
];

// The rule for a string named name (lower case): the first that matches, skipping the ones
// that give a code when it's a name or text
function stringRule(name: string) {
  const text = TEXT_SUFFIX.test(name);
  return STRING_RULES.find(
    ([re, , , code]) => re.test(name) && !(text && code),
  );
}

function fullName(c: Ctx): string {
  const { first, last } = c.anchors.person();
  return `${first} ${last}`;
}

// What a plain "Name" is, by its type's name: a City's is the row's city
const NAMED_BY_TYPE: [RegExp, (c: Ctx) => string, How][] = [
  [
    /(city|town)$/,
    (c) => c.anchors.location().city,
    { how: "follows the row's place" },
  ],
  [
    /country$/,
    (c) => {
      const l = c.anchors.location();
      return codeOrName(c, l.country, l.countryName);
    },
    { how: "follows the row's place" },
  ],
  [
    /region$/,
    (c) => {
      const l = c.anchors.location();
      return codeOrName(c, l.region, l.regionName);
    },
    { how: "follows the row's place" },
  ],
  [
    /(company|supplier|vendor|customer|partner|manufacturer|shipper)$/,
    (c) => pick(c.rng, COMPANIES),
    { how: "a company's name" },
  ],
  [/(person|employee|contact)$/, fullName, { how: "follows the row's person" }],
  [
    /(product|material|article)$/,
    (c) => c.anchors.product().name,
    { how: "follows the row's product" },
  ],
];

const namedByType = (propName: string, typeName: string) =>
  /^name$/i.test(propName)
    ? NAMED_BY_TYPE.find(([re]) => re.test(typeName.toLowerCase()))
    : undefined;

// "CategoryName" -> "Category 3"; a plain "Name" is named after its entity type, or is what
// its type says it is (see NAMED_BY_TYPE)
function nameRule(c: Ctx): string {
  const byType = namedByType(c.prop.name, c.typeName);
  if (byType) return byType[1](c);
  const base = c.prop.name.replace(/(Name|Title)$/i, "");
  return labelOr(c, base || c.typeName);
}

function stringValue(c: Ctx): string {
  // What the metadata says comes before what the name suggests
  if (c.measures.currencies.has(c.prop.name))
    return fit(c.anchors.location().currency, c.prop.maxLength);
  if (c.measures.percentUnits.has(c.prop.name))
    return fit("%", c.prop.maxLength);
  if (c.measures.units.has(c.prop.name))
    return fit(c.anchors.product().unit, c.prop.maxLength);
  if (isTextFlag(c.prop)) return c.rng() < 0.1 ? "X" : "";
  const name = c.prop.name.toLowerCase();
  const rule = stringRule(name);
  return fit(rule ? rule[1](c) : labelOr(c, c.prop.name), c.prop.maxLength);
}

// A quantity: one the metadata gives a unit, or one named like it
const isQuantity = (c: Ctx) =>
  c.measures.quantities.has(c.prop.name) ||
  /quantity|qty|menge/.test(c.prop.name.toLowerCase());

// An exchange rate (ExchangeRate, SAP's Ukurs and Kursf): about what one major currency is in
// another. Not a percentage, though it's named a rate.
const isExchangeRate = (name: string) => /exchangerate|ukurs|kursf/.test(name);
// A property that holds a rate: a number named so, or a text, as some Gateway services type
// Kursf (not its date or type)
const isRate = (p: Property) =>
  isNumber(p)
    ? isExchangeRate(p.name.toLowerCase())
    : p.type === "Edm.String" && /(exchangerate|ukurs|kursf)$/i.test(p.name);

// A share of a whole, by its name: a percentage (DiscountPercent, Confidence, TaxRate), or a
// fraction of 1 (Ratio, Factor). A rate is a percentage only with such a word: an
// ExchangeRate or HourlyRate isn't one.
type Share = "a percentage" | "a fraction" | "a rating";
function shareOf(name: string): Share | undefined {
  if (
    /percent|pct|confidence|probability|likelihood|progress|completion|utili[sz]ation|share|taxrate|discount/.test(
      name,
    )
  )
    return "a percentage";
  if (/ratio|fraction|factor/.test(name)) return "a fraction";
  return undefined;
}

// What the metadata says is a percentage: a label that says percent ("Confidence Level [%]",
// "Discount in Percent", "Rabatt Prozent"; V2's sap:label or V4's Common.Label), or a fixed
// unit of percent (Measures.Unit "%", or SAP's P1 or PCT). It says more than the name, so it
// comes first.
const saysPercent = (prop: Property) =>
  /%|percent|prozent/i.test(prop.label ?? prop.commonLabel ?? "") ||
  /^(%|p1|pct)$/i.test(prop.measure?.unitValue ?? "");

// What a number named so ranges over, and whether it's a share (see spread). A whole number
// isn't a fraction of 1.
function numberRange(prop: Property, whole = false): [number, number, Share?] {
  // A data point is out of its target; one in a property is first made out of the default,
  // then scaled to the row's (see toTarget)
  if (prop.dataPoint) {
    const rating = prop.dataPoint.visualization === "Rating";
    const target = prop.dataPoint.target;
    return [
      0,
      typeof target === "number" && target > 0 ? target : rating ? 5 : 100,
      rating ? "a rating" : "a percentage",
    ];
  }
  if (saysPercent(prop)) return [0, 100, "a percentage"];
  const name = prop.name.toLowerCase();
  if (isExchangeRate(name)) return [0.5, 2];
  if (
    /price|amount|cost|value|total|net|gross|salary|revenue|freight/.test(name)
  )
    return [10, 5000];
  if (/quantity|qty|count|stock|units|menge/.test(name)) return [1, 100];
  const share = shareOf(name);
  if (share === "a percentage") return [0, 100, share];
  if (share === "a fraction" && !whole) return [0, 1, share];
  if (/year/.test(name)) return [DATE_YEAR - 3, DATE_YEAR];
  return [1, 1000];
}

// A range within the bounds the metadata sets (Validation.Minimum, Maximum), which every
// value keeps to, whatever its name suggests. One bound cuts the range, or moves it to its
// side, as wide as it was, when the range is all on the other: 10 to 5000 at most 100 is 10
// to 100, at least 10000 is 10000 to 14990. step: the least a number can grow by (1, or 0.01 at Scale 2), to leave out
// an exclusive bound.
function bounded(
  prop: Property,
  [min, max]: [number, number],
  step: number,
): [number, number] {
  const width = max - min;
  const lo = prop.minimum
    ? prop.minimum.value + (prop.minimum.exclusive ? step : 0)
    : undefined;
  const hi = prop.maximum
    ? prop.maximum.value - (prop.maximum.exclusive ? step : 0)
    : undefined;
  if (lo !== undefined && hi !== undefined) return [lo, Math.max(lo, hi)];
  if (lo !== undefined) return [Math.max(min, lo), max > lo ? max : lo + width];
  if (hi !== undefined) return [min < hi ? min : hi - width, Math.min(max, hi)];
  return [min, max];
}

// Where in its range a share falls, as real ones do: mostly 40 to 100 %, some lower, and now
// and then at either end, which a UI must show too (a full progress bar, an empty one)
function spread(rng: Rng): number {
  const r = rng();
  if (r < 0.05) return 0;
  if (r < 0.1) return 1;
  if (r < 0.25) return rng() * 0.4;
  return 0.4 + rng() * 0.6;
}

const INT_LIMITS: Record<string, [number, number]> = {
  "Edm.Byte": [0, 255],
  "Edm.SByte": [-128, 127],
  "Edm.Int16": [-32768, 32767],
};

function integerValue(c: Ctx, type: string): number {
  const name = c.prop.name.toLowerCase();
  if (isCriticality(name)) return pick(c.rng, CRITICALITIES);
  if (isFiscalYear(name)) return yearOf(c.anchors.date());
  if (isFiscalPeriod(name)) return monthOf(c.anchors.date());
  const [low, high, share] = numberRange(c.prop, true);
  let [min, max] = bounded(c.prop, [low, high], 1);
  const limits = INT_LIMITS[type];
  if (limits) [min, max] = [Math.max(min, limits[0]), Math.min(max, limits[1])];
  [min, max] = [Math.ceil(min), Math.floor(max)];
  if (share) return Math.round(min + spread(c.rng) * (max - min));
  return min + int(c.rng, max - min + 1);
}

// Scale is the number of decimals (2 when the metadata leaves it open); Precision caps the
// digits in total, so it also caps the integer part.
function decimalScale(prop: Property): number {
  // More digits than a double has are only noise, and a decimal holds so many at most
  return /^\d+$/.test(prop.scale ?? "") ? Math.min(Number(prop.scale), 20) : 2;
}

function decimalValue(c: Ctx): string {
  const scale = decimalScale(c.prop);
  // A price is the row's product's: a bolt costs cents, a pump thousands
  const [low, high, share]: [number, number, Share?] =
    /price/i.test(c.prop.name) && !saysPercent(c.prop)
      ? c.anchors.product().price
      : numberRange(c.prop);
  let [min, max] = bounded(c.prop, [low, high], 10 ** -scale);
  if (/^\d+$/.test(c.prop.precision ?? "")) {
    const top = 10 ** (Number(c.prop.precision) - scale) - 1;
    max = Math.min(max, top);
    min = Math.min(min, max);
  }
  // Pieces are counted: 5.000 PC, where litres are measured: 41.650 L
  if (!share && isQuantity(c) && c.anchors.product().integral)
    return (min + int(c.rng, Math.floor(max - min) + 1)).toFixed(scale);
  if (share === "a rating")
    return asNumber(c.prop, min + spread(c.rng) * (max - min)) as string;
  return (min + (share ? spread(c.rng) : c.rng()) * (max - min)).toFixed(scale);
}

// A number in the store's form of prop's type: a rating in steps of 0.5 (whole ones in a
// whole number), a decimal with its Scale
function asNumber(prop: Property, n: number): PrimitiveValue {
  const x =
    prop.dataPoint?.visualization === "Rating" ? Math.round(n * 2) / 2 : n;
  switch (prop.type) {
    case "Edm.Decimal":
      return x.toFixed(decimalScale(prop));
    case "Edm.Double":
    case "Edm.Single":
      return Number(x.toFixed(decimalScale(prop)));
    case "Edm.Int64":
      return String(Math.round(x));
    default:
      return Math.round(x);
  }
}

// A data point out of a target its row holds, made out of its default (see numberRange):
// scaled to the row's target. None that a mock rule sets.
function toTarget(
  type: EntityType,
  rules: MockRules,
  set: string,
): { value: Property; target: Property; base: number }[] {
  return Object.values(type.properties).flatMap((value) => {
    const path = value.dataPoint?.target;
    const target =
      typeof path === "string" ? own(type.properties, path) : undefined;
    if (!target || !isNumber(target) || !isNumber(value)) return [];
    if (ruleFor(rules, set, value.name)) return [];
    return [
      {
        value,
        target,
        base: value.dataPoint!.visualization === "Rating" ? 5 : 100,
      },
    ];
  });
}

// The currencies whose amounts don't have two decimals
// A currency that isn't here has two.
const CURRENCY_DECIMALS: Record<string, number> = Object.fromEntries(
  (
    [
      [
        0,
        "BIF CLP DJF GNF JPY KMF KRW LAK LUF MGF MZM PTE PYG ROL RWF TJR TMM TPE TRL UGX VND VUV XAF XOF XPF",
      ],
      [3, "BHD DEM3 IQD JOD KWD LYD OMR TND"],
      [5, "AU5 USDN"],
    ] as const
  ).flatMap(([decimals, codes]) =>
    codes.split(" ").map((code) => [code, decimals]),
  ),
);
const currencyDecimals = (code: PropertyValue | undefined): number =>
  own(CURRENCY_DECIMALS, String(code).toUpperCase()) ?? 2;

// Whether a decimal's text has no more digits than the property's Precision
function fitsPrecision(prop: Property, text: string): boolean {
  return (
    !/^\d+$/.test(prop.precision ?? "") ||
    text.replace(/\D/g, "").replace(/^0+(?=\d)/, "").length <=
      Number(prop.precision)
  );
}

// The amounts of a type, each with the property that holds its currency: the one the metadata
// gives it (see measure in model.ts), or, for a number named like an amount, the type's only
// currency. Not a key, nor a quantity, which has a unit.
function amountsOf(type: EntityType): { amount: Property; currency: string }[] {
  const props = Object.values(type.properties);
  const measures = measuresOf(type.properties);
  const sole = only(
    props,
    (p) =>
      measures.currencies.has(p.name) ||
      (p.type === "Edm.String" && /currency|waers/i.test(p.name)),
  );
  return props.flatMap((p) => {
    if (!isNumber(p) || p.isCollection || type.keys.includes(p.name)) return [];
    const named =
      !p.measure?.unit &&
      /price|amount|cost|value|salary|revenue|freight/i.test(p.name);
    const currency = p.measure?.currency ?? (named ? sole?.name : undefined);
    return currency && Object.hasOwn(type.properties, currency)
      ? [{ amount: p, currency }]
      : [];
  });
}

// A generated amount as its currency has it: with the currency's decimals, and the number that
// SAP shows for them, which keeps its digits and moves the point (254.87 is 25487 JPY and
// 25.487 KWD). So a price in yen is a price in yen, not a euro's cut short. A Scale too short
// for the decimals cuts them, and a number too long for the Precision keeps its point.
function inCurrency(
  prop: Property,
  value: PropertyValue,
  code: PropertyValue | undefined,
): PropertyValue {
  const n = Number(value);
  if (value === null || !Number.isFinite(n)) return value;
  const decimals = currencyDecimals(code);
  const moved = n * 10 ** (2 - decimals);
  if (prop.type !== "Edm.Decimal")
    return Math.round(moved * 10 ** decimals) / 10 ** decimals;
  const scale = decimalScale(prop);
  const write = (x: number) =>
    Number(x.toFixed(Math.min(decimals, scale))).toFixed(scale);
  return fitsPrecision(prop, write(moved)) ? write(moved) : write(n);
}

// A date's role, from its name, in order: the first that matches. A document is created,
// ordered or posted on the row's date; it's changed, shipped or due after it; an open
// validity ends on 9999-12-31, as SAP writes "no end".
const DATE_ROLES: [RegExp, (c: Ctx) => number, How][] = [
  [
    /validto|validityend|validuntil/,
    () => Date.UTC(9999, 11, 31),
    { how: "9999-12-31, open" },
  ],
  [
    /birth/,
    (c) => Date.UTC(1960, 0, 1) + int(c.rng, 40 * 365) * DAY,
    { how: "a birth date" },
  ],
  [
    // The exchange rate's date (Wwert) too, the day its rate is of (see rateOn)
    /creat|order|document|posting|exchangerate|wwert|start|begin|validfrom/,
    (c) => c.anchors.date(),
    { how: "the row's date" },
  ],
  [
    /chang|modif|required|requested|delivery|due|ship|end/,
    (c) => c.anchors.date() + (1 + int(c.rng, 30)) * DAY,
    { how: "after the row's date" },
  ],
];

function dateTimeValue(c: Ctx): Date {
  const name = c.prop.name.toLowerCase();
  const role = DATE_ROLES.find(([re]) => re.test(name));
  return new Date(
    role
      ? role[1](c)
      : DATE_FROM + int(c.rng, 365) * DAY + int(c.rng, 24 * 4) * QUARTER_HOUR,
  );
}

function primitiveValue(c: Ctx, type: string): PrimitiveValue {
  switch (type) {
    case "Edm.String":
      return stringValue(c);
    case "Edm.Boolean":
      return c.rng() < (isRareFlag(c.prop.name.toLowerCase()) ? 0.1 : 0.5);
    case "Edm.Byte":
    case "Edm.SByte":
    case "Edm.Int16":
    case "Edm.Int32":
      return integerValue(c, type);
    case "Edm.Int64":
      return String(integerValue(c, type));
    case "Edm.Decimal":
      return decimalValue(c);
    case "Edm.Double":
    case "Edm.Single":
      return Number(decimalValue(c));
    case "Edm.DateTimeOffset":
      return dateTimeValue(c).toISOString();
    case "Edm.Date":
      return dateTimeValue(c).toISOString().slice(0, 10);
    case "Edm.TimeOfDay":
      return `${pad(8 + int(c.rng, 10), 2)}:${pad(int(c.rng, 4) * 15, 2)}:00`;
    case "Edm.Guid":
      return uuid(c.rng);
    case "Edm.Duration":
      return `PT${1 + int(c.rng, 8)}H`;
    default:
      // Binary, Stream, the Geography and Geometry types: nothing sensible to make up
      return null;
  }
}

function elementValue(c: Ctx, depth: number): PropertyValue {
  const { prop } = c;
  if (prop.complexType) {
    // A complex type can contain itself; stop at some depth
    if (depth > 2) return null;
    const out: Record<string, PropertyValue> = {};
    for (const p of Object.values(prop.complexType.properties))
      out[p.name] = propertyValue(
        {
          ...c,
          prop: p,
          typeName: prop.complexType.name,
          measures: measuresOf(prop.complexType.properties),
          path: `${c.path}${prop.name}/`,
        },
        depth + 1,
      );
    return out;
  }
  if (prop.enumType) return pick(c.rng, prop.enumType.members).name;
  return primitiveValue(c, prop.elementType || prop.type);
}

function propertyValue(c: Ctx, depth = 0): PropertyValue {
  const rule = own(c.rules, `${c.path}${c.prop.name}`);
  if (rule && !c.prop.isCollection) return ruleValue(c, rule.value);
  if (rule) {
    // A collection of values: two, each by the rule
    const each = { ...c, prop: { ...c.prop, isCollection: false } };
    return [ruleValue(each, rule.value), ruleValue(each, rule.value)];
  }
  if (!c.prop.isCollection) return elementValue(c, depth);
  return depth > 2 ? [] : [elementValue(c, depth), elementValue(c, depth)];
}

// The value a mock rule gives (see config.ts), in the store's form of the property's type.
// seq numbers a running number: the row's, or for a key, its number among its parent's.
function ruleValue(c: Ctx, value: MockValue, seq = c.index): PropertyValue {
  switch (value.kind) {
    case "count":
      return propToInternal(
        `${value.prefix}${pad(seq, value.width)}${value.suffix}`,
        c.prop,
      );
    case "range":
      return value.type === "number"
        ? numberIn(c, value.min, value.max)
        : dateIn(c, value.min, value.max);
    case "constant":
      return propToInternal(value.value, c.prop);
    case "list":
      return propToInternal(pick(c.rng, value.values), c.prop);
    case "codes":
      return propToInternal(pick(c.rng, value.codes)[0], c.prop);
  }
}

// A number from min to max, with the property's decimals: its Scale, none for an integer, or
// for a text the most either end was written with ("0.5..2.25": 2). A quantity of a counted
// unit is whole, as without a rule (see decimalValue).
function numberIn(c: Ctx, min: string, max: string): PropertyValue {
  const type = c.prop.elementType || c.prop.type;
  const [low, high] = [Number(min), Number(max)];
  const decimals =
    type === "Edm.Decimal"
      ? decimalScale(c.prop)
      : type === "Edm.Double" || type === "Edm.Single"
        ? 2
        : type === "Edm.String"
          ? Math.max(...[min, max].map((s) => s.split(".")[1]?.length ?? 0))
          : 0;
  const whole = !decimals || (isQuantity(c) && c.anchors.product().integral);
  const n = whole
    ? Math.ceil(low) + int(c.rng, Math.floor(high) - Math.ceil(low) + 1)
    : low + c.rng() * (high - low);
  return propToInternal(n.toFixed(decimals), c.prop);
}

// A day from min to max (YYYY-MM-DD), with a time of day when the property has one
function dateIn(c: Ctx, min: string, max: string): PropertyValue {
  const [low, high] = [Date.parse(min), Date.parse(max)];
  const day = low + int(c.rng, Math.round((high - low) / DAY) + 1) * DAY;
  const type = c.prop.elementType || c.prop.type;
  const date = new Date(
    type === "Edm.DateTimeOffset"
      ? day + int(c.rng, 24 * 4) * QUARTER_HOUR
      : day,
  ).toISOString();
  return propToInternal(
    type === "Edm.DateTimeOffset" ? date : date.slice(0, 10),
    c.prop,
  );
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
      return Buffer.from(String(seq)).toString("base64");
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

// --- Generation ---------------------------------------------------------------------------

// data: every entity set's rows so far (seeded ones included, the missing ones empty).
// Returns { <set>: rows } for each set in `sets`, `rows` per set at most: rows whose key
// comes out the same as an earlier one are dropped (a key made only of foreign keys can
// run out of combinations).
function generateData(
  model: Model,
  data: Record<string, Row[]>,
  sets: string[],
  rows: number,
  rules: MockRules = {},
): Record<string, Row[]> {
  const fks = foreignKeys(model);
  const all = Object.assign(Object.create(null) as Record<string, Row[]>, data);
  const rngs = Object.fromEntries(
    sets.map((set) => [set, random(`${model.container.namespace}/${set}`)]),
  );
  const typeOf = (set: string) =>
    model.entityTypes[model.entitySets[set].entityType];
  const keyFksDone = new Set<ForeignKey>();
  // The anchors of a row whose key has parts of its own besides its number (see countedPart),
  // so its other properties agree with them: a CompanyCode key and the row's currency
  const anchorsOf = new Map<Row, Anchors>();

  // Keys first, parents before children, so a child's key can hold its parent's
  for (const set of generationOrder(model, sets, fks)) {
    const type = typeOf(set);
    const rng = rngs[set];
    const keyFks = fks.filter(
      (fk) =>
        fk.set === set && isKeyPart(model, fk) && all[fk.principal]?.length,
    );
    keyFks.forEach((fk) => keyFksDone.add(fk));
    const free = type.keys.filter(
      (k) => !keyFks.some((fk) => fk.props.includes(k)),
    );
    const counted = countedPart(rules, set, free);
    // A number in its type's range: the row keeps the type it was numbered by
    const byType =
      counted !== undefined &&
      numberedByType(type.properties[counted], ruleFor(rules, set, counted));
    const seqs = new Map<string, number>();
    const seen = new Set<string>();
    const out: Row[] = [];
    // A key that is its parent's whole (a product's detail, 1:1): each parent at most once, in
    // order. Picked at random, some would be left out, and a set pointing back at this one
    // (Product.Detail) would point at nothing.
    const sole =
      keyFks.length === 1 &&
      type.keys.every((k) => keyFks[0].props.includes(k));
    // A key that is its parent's and a number of its own (an order's items): 1 to 5 under each
    // parent, rather than rows spread at random, which would leave some parents with none, as
    // no SAP document is. The parent of each row, in order.
    const under =
      keyFks.length === 1 && !sole
        ? all[keyFks[0].principal].flatMap((p) =>
            Array<Row>(1 + int(rng, ITEMS_PER_PARENT)).fill(p),
          )
        : undefined;
    // A key that a code list gives (a value help: AccountingDocumentType): a row per code, in
    // order, so the value help offers what the other sets hold
    const keyRule =
      type.keys.length === 1 && !keyFks.length
        ? ruleFor(rules, set, type.keys[0])
        : undefined;
    const codes =
      keyRule?.value.kind === "codes" ? keyRule.value.codes : undefined;
    const count = codes
      ? codes.length
      : under
        ? under.length
        : sole
          ? Math.min(rows, all[keyFks[0].principal].length)
          : rows;
    for (let i = 0; i < count; i++) {
      const row: Row = {};
      for (const fk of keyFks)
        copyForeignKey(
          row,
          fk,
          under
            ? under[i]
            : sole
              ? all[fk.principal][i]
              : pick(rng, all[fk.principal]),
        );
      const parent = JSON.stringify(type.keys.map((k) => row[k]));
      const seq = (seqs.get(parent) || 0) + 1;
      seqs.set(parent, seq);
      // The other parts' values follow the row, as its other properties do (see below)
      const rowAnchors = anchors(rng, i + 1, count);
      if (free.length > 1 || byType) anchorsOf.set(row, rowAnchors);
      for (const k of type.keys) {
        if (Object.hasOwn(row, k)) continue;
        const prop = type.properties[k];
        if (k !== counted) {
          row[k] =
            propertyValue({
              prop,
              rng,
              index: i + 1,
              typeName: type.name,
              measures: measuresOf(type.properties),
              anchors: rowAnchors,
              rules: own(rules, set) ?? {},
              path: "",
            }) ?? keyValue(prop, seq, rng);
          continue;
        }
        // A rule's running number, as written: "####0" counts by 10 itself. Any other rule
        // can't make the key unique, so the counted part keeps its number (see mock-rules.ts).
        const rule = ruleFor(rules, set, k);
        row[k] = codes
          ? propToInternal(codes[i][0], prop)
          : rule?.value.kind === "count"
            ? ruleValue(keyCtx(prop, rng, seq), rule.value, seq)
            : byType
              ? rowAnchors.documentType().range + pad(seq, 8)
              : keyValue(
                  prop,
                  keyFks.length && isItemNumber(prop) ? seq * 10 : seq,
                  rng,
                );
      }
      const key = JSON.stringify(type.keys.map((k) => row[k]));
      // A key that couldn't be made (joined to a column its parent doesn't have): no row,
      // which no request could find, nor a data file hold
      if (type.keys.some((k) => row[k] === null || row[k] === undefined))
        continue;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(row);
    }
    all[set] = out;
  }

  // Then the other properties. A flag's text says Yes or No as the flag does, and a code's
  // text is its code list's for it, unless a mock rule sets the text.
  for (const set of sets) {
    const type = typeOf(set);
    const flagTexts = Object.values(type.properties).flatMap((text) => {
      const flag = flagOf(type, text);
      return flag && !ruleFor(rules, set, text.name) ? [{ text, flag }] : [];
    });
    const codeTexts = Object.values(type.properties).flatMap((text) => {
      const code = codeOf(type, text, rules, set);
      if (!code || ruleFor(rules, set, text.name)) return [];
      // The text of each code, as the code's property holds it ("01", or 1 for a number)
      const value = ruleFor(rules, set, code.name)!.value;
      const texts = new Map(
        value.kind === "codes"
          ? value.codes.map(([k, t]) => [String(propToInternal(k, code)), t])
          : [],
      );
      return [{ text, code, texts }];
    });
    const targeted = toTarget(type, rules, set);
    all[set].forEach((row, i) => {
      const rowAnchors =
        anchorsOf.get(row) ?? anchors(rngs[set], i + 1, all[set].length);
      // Kept for what follows the row's date later (see rateOn)
      anchorsOf.set(row, rowAnchors);
      for (const prop of Object.values(type.properties)) {
        if (Object.hasOwn(row, prop.name)) continue;
        row[prop.name] = propertyValue({
          prop,
          rng: rngs[set],
          index: i + 1,
          typeName: type.name,
          measures: measuresOf(type.properties),
          anchors: rowAnchors,
          rules: own(rules, set) ?? {},
          path: "",
        });
      }
      for (const { text, flag } of flagTexts)
        row[text.name] = fit(row[flag.name] ? "Yes" : "No", text.maxLength);
      for (const { value, target, base } of targeted) {
        const [v, t] = [Number(row[value.name]), Number(row[target.name])];
        if (
          row[value.name] !== null &&
          Number.isFinite(v) &&
          Number.isFinite(t)
        )
          row[value.name] = asNumber(value, (v / base) * t);
      }
      for (const { text, code, texts } of codeTexts) {
        const t = texts.get(String(row[code.name]));
        if (t !== undefined) row[text.name] = fit(t, text.maxLength);
      }
    });
  }

  // Then the foreign keys outside the key, which may point anywhere, including at the same
  // set. One that overlaps the key and was not filled above (a cycle, or a set pointing at
  // itself) is left as generated: copying into it could make two keys the same.
  for (const fk of fks) {
    if (
      keyFksDone.has(fk) ||
      !sets.includes(fk.set) ||
      !all[fk.principal]?.length
    )
      continue;
    if (fk.props.some((p) => typeOf(fk.set).keys.includes(p))) continue;
    for (const row of all[fk.set])
      copyForeignKey(row, fk, pick(rngs[fk.set], all[fk.principal]));
  }

  // Last, items agree with their header. Generated items take its currency, exchange rate,
  // company code and plant. Then every generated amount gets its currency's decimals, now
  // that each row has the currency it keeps; an amount a mock rule sets keeps the rule's
  // value. Then a generated header totals its items, generated or not (regenerated alone, see Store.regenerate).
  // A code's text, where no code list gives it, is the same for the same code: the first
  // row's. Before items take their header's, so they take a pair that agrees.
  for (const set of sets) {
    const type = typeOf(set);
    for (const text of Object.values(type.properties)) {
      const code = pairedCode(type, text, rules, set, fks);
      if (!code) continue;
      const first = new Map<string, PropertyValue>();
      for (const row of all[set]) {
        const value = row[code.name];
        if (value === null || value === undefined) continue;
        const k = JSON.stringify(value);
        if (first.has(k)) row[text.name] = first.get(k)!;
        else first.set(k, row[text.name]);
      }
    }
  }
  // A document in a foreign currency now and then, before items take their header's
  const pairs = new Map<string, CurrencyPair>();
  for (const set of sets) {
    const pair = currencyPair(typeOf(set), rules, set);
    if (!pair) continue;
    pairs.set(set, pair);
    foreignCurrencies(all[set], pair, rngs[set], anchorsOf);
  }
  const headed = fks.filter((fk) => isKeyPart(model, fk));
  for (const fk of headed)
    if (sets.includes(fk.set)) itemsInherit(model, all, fk, rules);
  for (const set of sets) {
    const amounts = amountsOf(typeOf(set)).filter(
      ({ amount }) => !ruleFor(rules, set, amount.name),
    );
    for (const row of all[set])
      for (const { amount, currency } of amounts)
        row[amount.name] = inCurrency(amount, row[amount.name], row[currency]);
    const pair = pairs.get(set);
    if (pair) convertedAmounts(all[set], pair, rngs[set], anchorsOf);
  }
  for (const fk of headed)
    if (sets.includes(fk.principal)) headerTotals(model, all, fk, rules);

  return Object.fromEntries(sets.map((set) => [set, all[set]]));
}

// The flag a text of type shows: IsBlockedText, IsBlocked_Text or BlockedTxt is the text of
// a boolean IsBlocked
function flagOf(type: EntityType, text: Property): Property | undefined {
  if (
    text.type !== "Edm.String" ||
    text.isCollection ||
    type.keys.includes(text.name)
  )
    return undefined;
  const base = /^(.+?)_?(text|txt)$/i.exec(text.name)?.[1].toLowerCase();
  if (!base) return undefined;
  return Object.values(type.properties).find(
    (p) =>
      p.type === "Edm.Boolean" &&
      !p.isCollection &&
      [base, `is${base}`].includes(p.name.toLowerCase()),
  );
}

// The code whose text a property of type is, when a code list (a mock rule, see config.ts)
// gives the code: AccountingDocumentTypeName, …Text, …_Text, …Txt, …Desc, …Descr or
// …Description is AccountingDocumentType's
function codeOf(
  type: EntityType,
  text: Property,
  rules: MockRules,
  set: string,
): Property | undefined {
  if (
    text.type !== "Edm.String" ||
    text.isCollection ||
    type.keys.includes(text.name)
  )
    return undefined;
  const base = /^(.+?)_?(name|text|txt|desc|descr|description)$/i
    .exec(text.name)?.[1]
    .toLowerCase();
  const code = Object.values(type.properties).find(
    (p) => p.name.toLowerCase() === base,
  );
  return code && ruleFor(rules, set, code.name)?.value.kind === "codes"
    ? code
    : undefined;
}

// The code whose text a property of type is, when no code list gives the code nor a rule the
// text (see codeOf): CompanyCodeName is CompanyCode's, SupplierName Supplier's. Not a flag's
// (see flagOf), nor a foreign key, which holds what it points at.
function pairedCode(
  type: EntityType,
  text: Property,
  rules: MockRules,
  set: string,
  fks: ForeignKey[],
): Property | undefined {
  if (
    text.type !== "Edm.String" ||
    text.isCollection ||
    type.keys.includes(text.name) ||
    ruleFor(rules, set, text.name) ||
    fks.some((f) => f.set === set && f.props.includes(text.name))
  )
    return undefined;
  const base = /^(.+?)_?(name|text|txt|desc|descr|description)$/i
    .exec(text.name)?.[1]
    .toLowerCase();
  const code = Object.values(type.properties).find(
    (p) =>
      p.name.toLowerCase() === base &&
      p.type !== "Edm.Boolean" &&
      !p.isCollection &&
      !p.complexType,
  );
  return code && ruleFor(rules, set, code.name)?.value.kind !== "codes"
    ? code
    : undefined;
}

// --- Headers and items --------------------------------------------------------------------

const NUMBER_TYPES = ["Edm.Decimal", "Edm.Double", "Edm.Single"];
const isNumber = (p: Property) => NUMBER_TYPES.includes(p.type);
// A whole number's type
const isWhole = (p: Property) => /^Edm\.(S?Byte|Int(16|32|64))$/.test(p.type);

// The one property of props that matches, or undefined when none or several do
function only(
  props: Property[],
  test: (p: Property) => boolean,
): Property | undefined {
  const found = props.filter(test);
  return found.length === 1 ? found[0] : undefined;
}

// What an item adds to its header's total: its price times its quantity, or its amount;
// undefined when its type doesn't say which properties those are, unambiguously
function lineValue(item: EntityType): ((row: Row) => number) | undefined {
  const props = Object.values(item.properties).filter(
    (p) => !item.keys.includes(p.name),
  );
  const measures = measuresOf(item.properties);
  const price = only(props, (p) => isNumber(p) && /price/i.test(p.name));
  const quantity = only(
    props,
    (p) =>
      isNumber(p) &&
      (measures.quantities.has(p.name) || /quantity|qty|menge/i.test(p.name)),
  );
  if (price && quantity)
    return (row) => Number(row[price.name]) * Number(row[quantity.name]);
  const amount = only(
    props,
    (p) => isNumber(p) && /amount|value|total/i.test(p.name),
  );
  if (amount) return (row) => Number(row[amount.name]);
}

// A header's total: its one amount named like a total (TotalAmount, NetValue, GrossAmount)
function headerTotal(header: EntityType): Property | undefined {
  return only(
    Object.values(header.properties),
    (p) => isNumber(p) && /^(total|net|gross).*(amount|value)$/i.test(p.name),
  );
}

// A document's two currencies, as a journal entry has them: the one it's posted in
// (TransactionCurrency, BKPF's Waers next to Hwaer) and its company code's
// (CompanyCodeCurrency, Hwaer), with the rate between them and the amounts in each, paired by
// name: AmountInTransactionCurrency and AmountInCompanyCodeCurrency, Wrbtr and Dmbtr. None
// that a mock rule sets, nor a key.
interface CurrencyPair {
  transaction: Property;
  companyCode: Property;
  rate?: Property;
  amounts: [transaction: Property, companyCode: Property][];
}
const FOREIGN_CURRENCIES = ["EUR", "USD", "GBP", "CHF", "JPY"];
// An amount's name without its currency: AmountInTransactionCurrency, DebitAmountInCoCodeCrcy
const amountBase = (name: string) =>
  /^(wrbtr|dmbtr)$/i.test(name)
    ? "btr"
    : name
        .toLowerCase()
        .replace(
          /in(transaction|trans|document|doc|companycode|cocode|local)(currency|crcy)$/,
          "",
        );

function currencyPair(
  type: EntityType,
  rules: MockRules,
  set: string,
): CurrencyPair | undefined {
  const props = Object.values(type.properties).filter(
    (p) =>
      !p.isCollection &&
      !type.keys.includes(p.name) &&
      !ruleFor(rules, set, p.name),
  );
  const named = (re: RegExp) =>
    props.find((p) => p.type === "Edm.String" && re.test(p.name));
  const companyCode = named(/^(companycodecurrency|localcurrency|hwaer)$/i);
  const transaction = named(
    companyCode && /^hwaer$/i.test(companyCode.name)
      ? /^(transactioncurrency|documentcurrency|waers)$/i
      : /^(transactioncurrency|documentcurrency)$/i,
  );
  if (!companyCode || !transaction) return undefined;
  const amounts = amountsOf(type).filter(({ amount }) =>
    props.includes(amount),
  );
  const inCurrency = (p: Property) =>
    amounts.filter((a) => a.currency === p.name).map((a) => a.amount);
  return {
    transaction,
    companyCode,
    rate: props.find((p) => isRate(p)),
    amounts: inCurrency(transaction).flatMap((t) => {
      const c = inCurrency(companyCode).find(
        (c) => amountBase(c.name) === amountBase(t.name),
      );
      return c ? [[t, c] as [Property, Property]] : [];
    }),
  };
}

// What 1 EUR is in a currency
function perEuro(currency: string): number | undefined {
  const ecb = own(EUR_RATES, currency);
  if (ecb !== undefined) return ecb;
  const pegged = own(PEGGED_TO_USD, currency);
  return pegged === undefined ? undefined : pegged * EUR_RATES.USD;
}

// What 1 unit of from is in to on a day (ms): a cross rate through the euro, as SAP converts
// through a base currency, from the ECB's rates of RATES_DATE (see exchange-rates.ts). It
// drifts by the day, up to 2 % either way, the same on the same day, so documents posted on
// different days have different rates, as in a ledger. Undefined for a currency neither
// list knows.
function rateOn(from: string, to: string, day: number): number | undefined {
  if (from === to) return 1;
  const [a, b] = [perEuro(from), perEuro(to)];
  if (a === undefined || b === undefined) return undefined;
  const phase = [...from, ...to].reduce((n, ch) => n + ch.charCodeAt(0), 0);
  const drift = 0.02 * Math.sin(day / DAY / 9 + phase);
  return (b / a) * (1 + drift);
}

// A rate as prop holds it: a decimal to its Scale, a text to five decimals, else six
// significant digits
function rateValue(prop: Property, rate: number): PrimitiveValue {
  if (prop.type === "Edm.Decimal") return rate.toFixed(decimalScale(prop));
  if (prop.type === "Edm.String") return fit(rate.toFixed(5), prop.maxLength);
  return Number(rate.toPrecision(6));
}

// About 1 document in 5 is posted in a foreign currency, at the rate between them on the
// row's date; the others in their company code's, at the rate 1. A currency with no known
// rate gets 0.5 to 2.
function foreignCurrencies(
  rows: Row[],
  pair: CurrencyPair,
  rng: Rng,
  anchorsOf: Map<Row, Anchors>,
): void {
  for (const row of rows) {
    const own = row[pair.companyCode.name];
    if (rng() < 0.2)
      row[pair.transaction.name] = fit(
        pick(
          rng,
          FOREIGN_CURRENCIES.filter((c) => c !== own),
        ),
        pair.transaction.maxLength,
      );
    else row[pair.transaction.name] = own;
    if (!pair.rate) continue;
    const date = anchorsOf.get(row)?.date() ?? DATE_FROM;
    const rate =
      rateOn(String(row[pair.transaction.name]), String(own), date) ??
      0.5 + rng() * 1.5;
    row[pair.rate.name] = rateValue(pair.rate, rate);
  }
}

// An amount in the company code's currency is the transaction's at the row's rate: the same
// in the same currency. Without a rate property, the rate between them on the row's date.
function convertedAmounts(
  rows: Row[],
  pair: CurrencyPair,
  rng: Rng,
  anchorsOf: Map<Row, Anchors>,
): void {
  if (!pair.amounts.length) return;
  for (const row of rows) {
    const [from, to] = [
      String(row[pair.transaction.name]),
      String(row[pair.companyCode.name]),
    ];
    const rate =
      from === to
        ? 1
        : pair.rate
          ? Number(row[pair.rate.name])
          : (rateOn(from, to, anchorsOf.get(row)?.date() ?? DATE_FROM) ??
            0.5 + rng() * 1.5);
    if (!Number.isFinite(rate)) continue;
    const decimals = currencyDecimals(row[pair.companyCode.name]);
    for (const [t, c] of pair.amounts) {
      const n = Number(row[t.name]);
      if (row[t.name] === null || !Number.isFinite(n)) continue;
      const value = totalValue(c, n * rate, decimals);
      if (value !== undefined) row[c.name] = value;
    }
  }
}

// The properties an item takes from its header, as an SAP document's items have them: its
// currency, exchange rate and its date, company code and plant. The ones both have, that
// the metadata marks as a currency or that are named like one of those, and that no mock
// rule sets.
function fromHeader(
  header: EntityType,
  item: EntityType,
  fk: ForeignKey,
  rules: MockRules,
): Property[] {
  const measures = measuresOf(item.properties);
  return Object.values(item.properties).filter(
    (p) =>
      Object.hasOwn(header.properties, p.name) &&
      !fk.props.includes(p.name) &&
      !ruleFor(rules, fk.set, p.name) &&
      (measures.currencies.has(p.name) ||
        isRate(p) ||
        /^(exchangeratedate|wwert)$/i.test(p.name) ||
        (p.type === "Edm.String" &&
          /currency|waers|companycode|bukrs|plant|werks/i.test(p.name))),
  );
}

// A sum, in the store's form of the property's type, with the decimals of its currency;
// undefined when it doesn't fit the property's Precision
function totalValue(
  prop: Property,
  sum: number,
  decimals: number,
): PrimitiveValue | undefined {
  if (prop.type !== "Edm.Decimal")
    return Math.round(sum * 10 ** decimals) / 10 ** decimals;
  const scale = decimalScale(prop);
  const text = Number(sum.toFixed(Math.min(decimals, scale))).toFixed(scale);
  return fitsPrecision(prop, text) ? text : undefined;
}

// The items of a header (fk: their foreign key, part of their key), each with its header
function* itemsWithHeader(
  all: Record<string, Row[]>,
  fk: ForeignKey,
): Generator<[item: Row, header: Row]> {
  const keyOf = (row: Row, props: string[]) =>
    JSON.stringify(props.map((p) => row[p]));
  const headers = new Map(
    (all[fk.principal] ?? []).map((h) => [keyOf(h, fk.principalProps), h]),
  );
  for (const row of all[fk.set]) {
    const h = headers.get(keyOf(row, fk.props));
    if (h) yield [row, h];
  }
}

const typeOfSet = (model: Model, set: string) =>
  model.entityTypes[model.entitySets[set].entityType];

// Generated items agree with their header: they take its currency, exchange rate, company
// code and plant
// (see fromHeader). A property a mock rule sets keeps the rule's value.
function itemsInherit(
  model: Model,
  all: Record<string, Row[]>,
  fk: ForeignKey,
  rules: MockRules,
): void {
  const inherited = fromHeader(
    typeOfSet(model, fk.principal),
    typeOfSet(model, fk.set),
    fk,
    rules,
  );
  if (!inherited.length) return;
  for (const [row, h] of itemsWithHeader(all, fk))
    for (const p of inherited) row[p.name] = h[p.name];
}

// A generated header's total is the sum of its items', in its currency's decimals. Only when
// it's clear which properties those are (see lineValue, headerTotal); a header with no items
// keeps its total, and so does one whose total a mock rule sets.
function headerTotals(
  model: Model,
  all: Record<string, Row[]>,
  fk: ForeignKey,
  rules: MockRules,
): void {
  const header = typeOfSet(model, fk.principal);
  const line = lineValue(typeOfSet(model, fk.set));
  const total = headerTotal(header);
  if (!line || !total || ruleFor(rules, fk.principal, total.name)) return;
  const currency = amountsOf(header).find(
    ({ amount }) => amount === total,
  )?.currency;
  const sums = new Map<Row, number>();
  for (const [row, h] of itemsWithHeader(all, fk))
    sums.set(h, (sums.get(h) ?? 0) + line(row));
  for (const [h, sum] of sums) {
    const decimals = currency ? currencyDecimals(h[currency]) : 2;
    const value = totalValue(total, sum, decimals);
    if (value !== undefined) h[total.name] = value;
  }
}

// --- Where a value comes from -------------------------------------------------------------

// Where a property's generated value comes from, for --explain: how it's made, and what
// decided it: rule, the mock rule (from config.json, a file it extends, or built in), or
// from, the metadata or the set a value is taken from
interface Source extends How {
  rule?: MockRule;
  from?: string;
}

// A mock rule's value, as written: "45########", "100..500", "EUR", or a list's length
function ruleHow(value: MockValue): string {
  switch (value.kind) {
    case "count":
      return `"${value.prefix}${"#".repeat(value.width)}${value.suffix}"`;
    case "range":
      return `"${value.min}..${value.max}"`;
    case "constant":
      return JSON.stringify(value.value);
    case "list":
      return value.values.length === 1
        ? JSON.stringify(value.values[0])
        : `one of ${value.values.length} values`;
    case "codes":
      return value.codes.length === 1
        ? `${JSON.stringify(value.codes[0][0])}, ${value.codes[0][1]}`
        : `one of ${value.codes.length} codes`;
  }
}

// Where the value of path ("Status", or "Address/City") of set's rows comes from, deciding as
// generateData does, in the same order. rules: the resolved mock rules (see mock-rules.ts).
function sourceOf(
  model: Model,
  rules: MockRules,
  set: string,
  path: string,
): Source {
  const typeOf = (name: string) =>
    model.entityTypes[model.entitySets[name].entityType];
  const type = typeOf(set);
  const [name, member] = path.split("/");
  const top = type.properties[name];
  const props = member ? top.complexType!.properties : type.properties;
  const prop = props[member ?? name];

  // A key part that counts up, or one that takes a value as any property does (see
  // countedPart)
  const fks = foreignKeys(model);
  const parentFks = fks.filter((f) => f.set === set && isKeyPart(model, f));
  const counted =
    !member &&
    type.keys.includes(name) &&
    countedPart(
      rules,
      set,
      type.keys.filter((k) => !parentFks.some((f) => f.props.includes(k))),
    ) === name;

  const rule = ruleFor(rules, set, path);
  if (counted && rule?.value.kind === "codes" && type.keys.length === 1)
    return {
      how:
        rule.value.codes.length === 1
          ? "a row for its one code"
          : `a row for each of its ${rule.value.codes.length} codes`,
      rule,
      from: rule.builtin ? "built-in" : rule.file,
    };
  if (rule && !(counted && rule.value.kind !== "count"))
    return {
      how: prop.isCollection
        ? `two values, each ${ruleHow(rule.value)}`
        : ruleHow(rule.value),
      rule,
      from: rule.builtin ? "built-in" : rule.file,
    };

  if (!member) {
    const fk = fks.find((f) => f.set === set && f.props.includes(name));
    if (fk) return { how: `the row it points at`, from: fk.principal };
    if (counted) {
      const underParent = parentFks.length > 0;
      return {
        how:
          prop.type === "Edm.Guid"
            ? "a GUID"
            : numberedByType(prop, rule)
              ? "a running number in its document type's range"
              : underParent && isItemNumber(prop)
                ? "a running number per parent, by 10"
                : underParent
                  ? "a running number per parent"
                  : "a running number",
      };
    }
    // An item's currency, exchange rate, company code and plant are its header's; a header's total,
    // the sum of its items
    for (const f of fks) {
      if (!isKeyPart(model, f)) continue;
      if (
        f.set === set &&
        fromHeader(typeOf(f.principal), type, f, rules).some(
          (p) => p.name === name,
        )
      )
        return { how: "its header's", from: f.principal };
      if (
        f.principal === set &&
        headerTotal(type)?.name === name &&
        lineValue(typeOf(f.set))
      )
        return { how: "the sum of its items", from: f.set };
    }
    const pair = currencyPair(type, rules, set);
    if (pair?.transaction === prop)
      return {
        how: `${pair.companyCode.name}, or another on about 1 row in 5`,
      };
    if (pair?.rate === prop)
      return {
        how: `1 in ${pair.companyCode.name}, else the ECB's rate of ${RATES_DATE}, within 2 % by date`,
      };
    const converted = pair?.amounts.find(([, c]) => c === prop);
    if (converted)
      return { how: `${converted[0].name} at the row's exchange rate` };
    const flag = flagOf(type, prop);
    if (flag) return { how: `Yes or No, as ${flag.name}` };
    const code = codeOf(type, prop, rules, set);
    if (code) return { how: `the text of its ${code.name}` };
    const paired = pairedCode(type, prop, rules, set, fks);
    if (paired) {
      const each = elementSource(prop, props, type.name);
      return {
        ...each,
        how: `${each.how}, the same for the same ${paired.name}`,
      };
    }
  }

  // A collection holds two such values (see propertyValue)
  const each = elementSource(
    prop,
    props,
    member ? top.complexType!.name : type.name,
  );
  return prop.isCollection
    ? { ...each, how: `two values, each ${each.how}` }
    : each;
}

// A decimal's how, when no rule decides it (see decimalValue)
function decimalHow(prop: Property, measures: Measures): How {
  const lower = prop.name.toLowerCase();
  if (prop.dataPoint) return dataPointHow(prop);
  if (saysPercent(prop)) return shareHow(prop)!;
  if (/price/.test(lower)) return { how: "the row's product's price" };
  if (isExchangeRate(lower)) return { how: "an exchange rate, 0.5 to 2" };
  const share = shareHow(prop);
  if (share) return share;
  if (measures.quantities.has(prop.name) || /quantity|qty|menge/.test(lower))
    return { how: "a quantity, whole for counted units" };
  return { how: "a number" };
}

// A number's how, with the bounds the metadata sets it (see bounded)
function withBounds(prop: Property, how: How): How {
  const { minimum: lo, maximum: hi } = prop;
  const bounds = [
    lo && `${lo.exclusive ? "more than" : "at least"} ${lo.value}`,
    hi && `${hi.exclusive ? "less than" : "at most"} ${hi.value}`,
  ].filter(Boolean);
  return bounds.length
    ? { ...how, how: `${how.how}, ${bounds.join(" and ")}` }
    : how;
}

// A data point's how: "a rating, 0 to 5 in steps of 0.5", "a progress, mostly 40 to 100 % of
// Target"
function dataPointHow(prop: Property): How {
  const { visualization, target } = prop.dataPoint!;
  const rating = visualization === "Rating";
  const out =
    typeof target === "string"
      ? target
      : typeof target === "number" && target > 0
        ? String(target)
        : rating
          ? "5"
          : "100";
  return {
    how: rating
      ? `a rating, 0 to ${out}${isWhole(prop) ? "" : " in steps of 0.5"}`
      : `a progress, mostly 40 to 100 % of ${out}`,
  };
}

// A share's how (see spread)
function shareHow(prop: Property, whole = false): How | undefined {
  const share = numberRange(prop, whole)[2];
  if (share === "a percentage")
    return { how: "a percentage, mostly 40 to 100" };
  if (share === "a fraction")
    return { how: "a fraction of 1, mostly 0.4 to 1" };
  return undefined;
}

// Where one value of prop comes from, of props, its type's (typeName) properties, when no
// rule, key or header decides it
function elementSource(
  prop: Property,
  props: Record<string, Property>,
  typeName: string,
): Source {
  if (prop.complexType) return { how: "member by member" };
  if (prop.enumType) return { how: "one of its members" };
  const measures = measuresOf(props);
  if (measures.currencies.has(prop.name))
    return { how: "follows the row's place", from: "metadata" };
  if (measures.percentUnits.has(prop.name))
    return { how: "%, a percentage's unit", from: "metadata" };
  if (measures.units.has(prop.name))
    return { how: "follows the row's product", from: "metadata" };
  const lower = prop.name.toLowerCase();
  switch (prop.elementType || prop.type) {
    case "Edm.String": {
      if (isTextFlag(prop))
        return { how: "X on about 1 row in 10, else empty" };
      const match = stringRule(lower);
      if (match && match[1] !== nameRule) return match[2];
      const byType = match && namedByType(prop.name, typeName);
      if (byType) return byType[2];
      // A label, or digits when it doesn't fit (see labelOr)
      const base = match
        ? prop.name.replace(/(Name|Title)$/i, "") || typeName
        : prop.name;
      const max = Number(prop.maxLength);
      return {
        how:
          max > 0 && `${humanize(base)} 1`.length > max
            ? "random digits"
            : "its name and a number",
        filler: true,
      };
    }
    case "Edm.Date":
    case "Edm.DateTimeOffset":
      return (
        DATE_ROLES.find(([re]) => re.test(lower))?.[2] ?? {
          how: `a date in ${DATE_YEAR}`,
        }
      );
    case "Edm.Decimal":
    case "Edm.Double":
    case "Edm.Single":
      return withBounds(prop, decimalHow(prop, measures));
    case "Edm.Byte":
    case "Edm.SByte":
    case "Edm.Int16":
    case "Edm.Int32":
    case "Edm.Int64":
      if (isCriticality(lower)) return { how: "a criticality, 0 to 3" };
      if (isFiscalYear(lower)) return { how: "the year of the row's date" };
      if (isFiscalPeriod(lower)) return { how: "the month of the row's date" };
      return withBounds(
        prop,
        prop.dataPoint
          ? dataPointHow(prop)
          : (shareHow(prop, true) ?? { how: "a number" }),
      );
    case "Edm.Boolean":
      return isRareFlag(lower)
        ? { how: "true on about 1 row in 10" }
        : { how: "true or false" };
    case "Edm.Guid":
      return { how: "a GUID" };
    case "Edm.TimeOfDay":
      return { how: "a time of day" };
    case "Edm.Duration":
      return { how: "a few hours" };
    default:
      return { how: "none, empty" };
  }
}

// The rows of a link set without a data file (see linkSet in navigations.ts): each row of its
// first end linked to up to three of the second's, never to itself
function generateLinks(
  model: Model,
  data: Record<string, Row[]>,
  set: LinkSet,
): Row[] {
  const rng = random(`${model.container.namespace}/${set.name}`);
  const [from, to] = set.ends;
  const targets = own(data, to.set) ?? [];
  const links: Row[] = [];
  for (const row of own(data, from.set) ?? []) {
    const pool = targets.filter((t) => t !== row);
    for (let n = int(rng, 4); n > 0 && pool.length; n--) {
      const target = pool.splice(int(rng, pool.length), 1)[0];
      const link: Row = {};
      from.columns.forEach((c, i) => (link[c] = row[from.keys[i]]));
      to.columns.forEach((c, i) => (link[c] = target[to.keys[i]]));
      links.push(link);
    }
  }
  return links;
}

export { generateData, generateLinks, foreignKeys, sourceOf, humanize };
export type { ForeignKey, Source };
