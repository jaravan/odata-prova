// Number and date values, and how a property's value is made: by its mock rule, its type, its
// name, or what the metadata says (labels, units, Validation bounds, UI.DataPoint).

import type {
  EntityType,
  PrimitiveValue,
  Property,
  PropertyValue,
} from "./model.ts";
import type { MockValue } from "./config.ts";
import type { MockRules } from "./mock-rules.ts";
import { own } from "./query.ts";
import { propToInternal } from "./types.ts";
import {
  CRITICALITIES,
  DATE_FROM,
  DATE_YEAR,
  DAY,
  QUARTER_HOUR,
} from "./mock-samples.ts";
import {
  int,
  isNumber,
  measuresOf,
  pad,
  pick,
  ruleFor,
  type Ctx,
  type How,
  type Rng,
} from "./mock-anchors.ts";
import {
  isCriticality,
  isFiscalPeriod,
  isFiscalYear,
  isRareFlag,
  monthOf,
  stringValue,
  uuid,
  yearOf,
} from "./mock-text.ts";
import { only } from "./mock-documents.ts";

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

export {
  DATE_ROLES,
  amountsOf,
  asNumber,
  currencyDecimals,
  decimalScale,
  fitsPrecision,
  inCurrency,
  isExchangeRate,
  isRate,
  numberRange,
  primitiveValue,
  propertyValue,
  ruleValue,
  saysPercent,
  toTarget,
};
