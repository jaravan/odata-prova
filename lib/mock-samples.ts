// The sample values generated rows are made of: places, products, people, companies, words,
// and the codes an SAP document holds (statuses, document types, posting keys). Data only.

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

// A criticality (UI.Criticality): 0 neutral, 1 negative, 2 critical, 3 positive. Mostly
// neutral or positive, as most documents are fine.
const CRITICALITIES = [0, 0, 0, 1, 2, 3, 3, 3];

// An org unit's name, by the names of its code (a regex's alternatives)
const ORG_UNITS: Record<string, string> = {
  "companycode|bukrs": "Company Code",
  "plant|werks": "Plant",
  "salesorganization|vkorg": "Sales Organization",
  "purchasingorganization|ekorg": "Purchasing Organization",
};

const FOREIGN_CURRENCIES = ["EUR", "USD", "GBP", "CHF", "JPY"];

export {
  ACCOUNTS,
  COMPANIES,
  CRITICALITIES,
  DATE_FROM,
  DATE_YEAR,
  DAY,
  DOCUMENT_TYPES,
  EMAIL_DOMAINS,
  FIRST_NAMES,
  FOREIGN_CURRENCIES,
  JOB_TITLES,
  LAST_NAMES,
  LOCATIONS,
  ORG_UNITS,
  PRODUCTS,
  QUARTER_HOUR,
  SIDES,
  STATUSES,
  STREETS,
  WORDS,
};
export type { DocumentType, Location, Person, Posting, Product, Status };
