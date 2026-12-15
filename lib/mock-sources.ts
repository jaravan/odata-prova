// Where a generated value comes from, for --explain: how it's made, and what decided it.

import type { Model, Property } from "./model.ts";
import type { MockRule, MockValue } from "./config.ts";
import type { MockRules } from "./mock-rules.ts";
import { RATES_DATE } from "./exchange-rates.ts";
import { DATE_YEAR } from "./mock-samples.ts";
import {
  isWhole,
  measuresOf,
  ruleFor,
  type How,
  type Measures,
} from "./mock-anchors.ts";
import {
  countedPart,
  foreignKeys,
  isItemNumber,
  isKeyPart,
  numberedByType,
} from "./mock-keys.ts";
import {
  humanize,
  isCriticality,
  isFiscalPeriod,
  isFiscalYear,
  isRareFlag,
  isTextFlag,
  nameRule,
  namedByType,
  stringRule,
} from "./mock-text.ts";
import {
  DATE_ROLES,
  isExchangeRate,
  numberRange,
  saysPercent,
} from "./mock-values.ts";
import {
  currencyPair,
  fromHeader,
  headerTotal,
  lineValue,
} from "./mock-documents.ts";
import { codeOf, flagOf, pairedCode } from "./generate.ts";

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

export { sourceOf };
export type { Source };
