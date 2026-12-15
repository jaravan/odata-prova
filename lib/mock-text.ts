// Text values: what a property's name says it holds (see STRING_RULES), and the helpers that
// fit a text to its property.

import type { Property } from "./model.ts";
import {
  COMPANIES,
  CRITICALITIES,
  FIRST_NAMES,
  JOB_TITLES,
  LAST_NAMES,
  ORG_UNITS,
  STREETS,
  WORDS,
} from "./mock-samples.ts";
import {
  int,
  pad,
  pick,
  type Ctx,
  type How,
  type Rng,
} from "./mock-anchors.ts";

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

const isCriticality = (name: string) => /criticality$/.test(name);

// A fiscal year and period (lower case): FiscalYear, Gjahr; FiscalPeriod, Monat, Poper. They
// follow the row's date, a calendar fiscal year: period 001 is January.
const isFiscalYear = (name: string) => /(fiscal|^)year$|gjahr$/.test(name);

const isFiscalPeriod = (name: string) =>
  /fiscalperiod$|^period$|monat$|poper$/.test(name);

const yearOf = (date: number) => new Date(date).getUTCFullYear();

const monthOf = (date: number) => new Date(date).getUTCMonth() + 1;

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

export {
  fit,
  humanize,
  isCriticality,
  isFiscalPeriod,
  isFiscalYear,
  isRareFlag,
  isTextFlag,
  monthOf,
  nameRule,
  namedByType,
  stringRule,
  stringValue,
  uuid,
  yearOf,
};
