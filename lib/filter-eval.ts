// Running a parsed $filter on a row: comparisons, arithmetic, lambdas (any, all) and the
// built-in functions, with OData's null logic.

import type { PrimitiveValue, PropertyValue, Row } from "./model.ts";
import { own } from "./query.ts";
import {
  DECIMAL_DIGITS,
  INT64,
  decimalText,
  decimalUnits,
  inIntegerRange,
  isNumericType,
  isObject,
  withPrecision,
} from "./types.ts";
import { toComparable, toMillis } from "./types-compare.ts";
import { enumNumber } from "./types-enums.ts";
import { spend } from "./work.ts";
import {
  fieldAt,
  type Collection,
  type Node,
  type Resolve,
  type Value,
} from "./filter-syntax.ts";
import { FUNCTION_TYPES } from "./filter-check.ts";

// Checks the AST against one row. We don't know how to read a property off the row
// ourselves - that's what `resolve(row, path)` is for, since only the caller knows the
// entity type and how to "walk" a navigation property to get there.
function evaluate(node: Node, row: Row, resolve: Resolve): Value {
  spend();
  if ("literal" in node)
    return { value: node.literal, type: node.type, enumOf: node.enumOf };
  // Before node.path: lambda nodes also have a path (the collection)
  if ("lambda" in node)
    return { value: evaluateLambda(node, row, resolve), type: "Edm.Boolean" };
  if ("path" in node) return resolve(row, node.path);
  if ("these" in node) {
    if (!resolve.aggregate)
      throw new Error(
        "$these/aggregate(...) is only allowed in a groupby's filter in $apply",
      );
    return resolve.aggregate(node.these);
  }
  if ("not" in node) return not(evaluate(node.expr, row, resolve));
  if ("neg" in node) {
    const v = evaluate(node.expr, row, resolve);
    // 0 - 0 is 0, and a double's negated zero is -0, which dividing by shows
    if (/^Edm\.(Double|Single)$/.test(v.type ?? "") && !isNull(v))
      return { value: -num(v), type: v.type };
    return arithmetic("sub", { value: 0, type: v.type }, v);
  }
  if ("func" in node)
    return callFunction(
      node.func,
      node.args.map((a) => evaluate(a, row, resolve)),
    );

  const l = evaluate(node.left, row, resolve);
  if ("in" in node) {
    return {
      value: node.list.some(
        (item) => compare(l, evaluate(item, row, resolve)) === 0,
      ),
      type: "Edm.Boolean",
    };
  }
  switch (node.op) {
    case "and":
      return logical(false, l, () => evaluate(node.right, row, resolve));
    case "or":
      return logical(true, l, () => evaluate(node.right, row, resolve));
  }
  const r = evaluate(node.right, row, resolve);
  switch (node.op) {
    case "has":
      return { value: hasFlags(l, r), type: "Edm.Boolean" };
    case "eq":
      return { value: compare(l, r) === 0, type: "Edm.Boolean" };
    case "ne":
      return { value: compare(l, r) !== 0, type: "Edm.Boolean" };
    case "gt":
      return { value: compare(l, r) > 0, type: "Edm.Boolean" };
    case "ge":
      return { value: compare(l, r) >= 0, type: "Edm.Boolean" };
    case "lt":
      return { value: compare(l, r) < 0, type: "Edm.Boolean" };
    case "le":
      return { value: compare(l, r) <= 0, type: "Edm.Boolean" };
    case "add":
    case "sub":
    case "mul":
    case "div":
    case "divby":
    case "mod":
      return arithmetic(node.op, l, r);
  }
  throw new Error(`Unsupported operator ${node.op}`);
}

const LAMBDA_WORK = 50;

const INTEGER = /^Edm\.(Byte|SByte|Int16|Int32|Int64)$/;

// The type of an arithmetic result, by the spec's numeric promotion: a Double or Single
// operand makes it an Edm.Double, then a Decimal one (or divby) an Edm.Decimal, and integers
// stay integers, Edm.Int64 if either is one. A null literal takes the other side's type.
// Anything else (a string compared as a number) is an Edm.Double, as it always was.
function arithmeticType(
  op: string,
  left: string | null,
  right: string | null,
): string {
  const types = [left, right].filter((t): t is string => t !== null);
  if (types.some((t) => /^Edm\.(Double|Single)$/.test(t))) return "Edm.Double";
  if (op === "divby" || types.includes("Edm.Decimal")) return "Edm.Decimal";
  if (types.length && types.every((t) => INTEGER.test(t)))
    return types.includes("Edm.Int64") ? "Edm.Int64" : "Edm.Int32";
  return "Edm.Double";
}

// An integer result, every digit kept: an Int64 is text internally (see toInternal), and JS's
// / and % on bigints round towards zero and keep the dividend's sign, as OData's do. One that
// isn't a value of its type is an error, as in a database.
function integerArithmetic(
  op: string,
  a: bigint,
  b: bigint,
  type: string,
): PrimitiveValue {
  if ((op === "div" || op === "mod") && b === 0n)
    throw new Error("Division by zero");
  const value =
    op === "add"
      ? a + b
      : op === "sub"
        ? a - b
        : op === "mul"
          ? a * b
          : op === "mod"
            ? a % b
            : a / b;
  if (!inIntegerRange(value, type))
    throw new Error(`${a} ${op} ${b} is out of range for ${type}`);
  return type === "Edm.Int64" ? String(value) : Number(value);
}

// A decimal result of add, sub, mul or mod, as text without trailing zeros; undefined when an
// operand isn't a decimal
function decimalArithmetic(op: string, l: Value, r: Value): string | undefined {
  const a = decimalUnits(l.value),
    b = decimalUnits(r.value);
  if (a === undefined || b === undefined) return undefined;
  const value =
    op === "add"
      ? a + b
      : op === "sub"
        ? a - b
        : op === "mul"
          ? (a * b) / 10n ** BigInt(DECIMAL_DIGITS)
          : a % b;
  const text = decimalText(value, DECIMAL_DIGITS);
  return text.replace(/\.?0+$/, "");
}

// add, sub, mul, div, divby, mod. Null when either side is null. Integers and decimals keep
// every digit. div of two integers rounds towards zero (5 div 2 is 2), divby doesn't (5 divby
// 2 is 2.5), and dividing an integer or a decimal by zero is an error. A quotient of decimals
// has no end, so it's cut to 15 significant digits.
function arithmetic(op: string, l: Value, r: Value): Value {
  spend(longText(l.value) + longText(r.value));
  const type = arithmeticType(op, l.type, r.type);
  if (l.value === null || l.value === undefined) return { value: null, type };
  if (r.value === null || r.value === undefined) return { value: null, type };
  if (
    INTEGER.test(type) &&
    INT64.test(String(l.value)) &&
    INT64.test(String(r.value))
  )
    return {
      value: integerArithmetic(
        op,
        BigInt(String(l.value)),
        BigInt(String(r.value)),
        type,
      ),
      type,
    };
  const a = num(l),
    b = num(r);
  const exact = INTEGER.test(type) || type === "Edm.Decimal";
  if ((op === "div" || op === "divby" || op === "mod") && b === 0 && exact)
    throw new Error("Division by zero");
  if (type === "Edm.Decimal" && ["add", "sub", "mul", "mod"].includes(op)) {
    const value = decimalArithmetic(op, l, r);
    if (value === undefined)
      throw new Error(
        `A number here has more digits than a ${type} can calculate with`,
      );
    return { value, type };
  }
  let value: number;
  switch (op) {
    case "add":
      value = a + b;
      break;
    case "sub":
      value = a - b;
      break;
    case "mul":
      value = a * b;
      break;
    case "mod":
      value = a % b;
      break;
    default:
      value = INTEGER.test(type) ? Math.trunc(a / b) : a / b;
  }
  if (type === "Edm.Decimal") {
    if (!Number.isFinite(value))
      throw new Error(
        `A number here has more digits than a ${type} can calculate with`,
      );
    value = Number(value.toPrecision(15));
  }
  return { value, type };
}

// any: pred holds for at least one item; all: for every item (true when there are none);
// any(): there is an item. In pred, <variable>/... reads the item (the variable alone is the
// item, in a primitive collection); $it/... and other paths read the outer entity.
function evaluateLambda(
  node: Extract<Node, { lambda: string }>,
  row: Row,
  resolve: Resolve,
): boolean {
  const coll = resolve.collection(row, node.path);
  const items: unknown[] = "rows" in coll ? coll.rows : coll.values;
  // Following a navigation is far more than a step of an expression (see work.ts)
  spend(LAMBDA_WORK);
  const { variable, predicate } = node;
  if (!variable || !predicate) return items.length > 0;
  const prop = "prop" in coll ? coll.prop : undefined;

  const split = (path: string) => {
    const [head, ...rest] = path.split("/");
    return { head, rest: rest.join("/") };
  };
  // Value of a collection-valued property's item: the item, or a field of a complex item
  const itemValue = (item: unknown, rest: string): Value => {
    if (!rest)
      return {
        value: item,
        type: prop?.elementType ?? null,
        enumOf: prop?.enumType,
      };
    const { field, holder } = fieldAt(prop?.complexType, rest, item);
    if (!field)
      throw new Error(`Unknown property ${node.variable}/${rest} in $filter`);
    return {
      value: (isObject(holder) ? holder[field.name] : null) ?? null,
      type: field.type,
      enumOf: field.enumType,
    };
  };
  const scoped = (item: unknown): Resolve => {
    const inner = (_: Row, path: string): Value => {
      const { head, rest } = split(path);
      if (head === variable)
        return "rows" in coll
          ? coll.resolve(item as Row, rest)
          : itemValue(item, rest);
      return resolve(row, head === "$it" ? rest : path);
    };
    inner.collection = (_: Row, path: string): Collection => {
      const { head, rest } = split(path);
      if (head === variable) {
        if (!("rows" in coll))
          throw new Error(`${path} is not a collection in $filter`);
        return coll.resolve.collection(item as Row, rest);
      }
      return resolve.collection(row, head === "$it" ? rest : path);
    };
    inner.aggregate = resolve.aggregate;
    return inner;
  };
  // The item reaches its own fields through scoped(item), which ignores the row argument
  const holds = (item: unknown) =>
    truthy(evaluate(predicate, item as Row, scoped(item)));
  return node.lambda === "any" ? items.some(holds) : items.every(holds);
}

function truthy(v: Value): boolean {
  return v.value === true;
}

function isNull(v: Value): boolean {
  return v.value === null || v.value === undefined;
}

// null is unknown: not null is null
function not(v: Value): Value {
  return { value: isNull(v) ? null : !truthy(v), type: "Edm.Boolean" };
}

// and, or. decides: the value that settles it whatever the other side is, null included (false
// for and, true for or). Otherwise a null leaves it unknown, and the right side isn't read
// once the left one has settled it.
function logical(decides: boolean, l: Value, right: () => Value): Value {
  const settles = (v: Value) => !isNull(v) && truthy(v) === decides;
  if (settles(l)) return { value: decides, type: "Edm.Boolean" };
  const r = right();
  if (settles(r)) return { value: decides, type: "Edm.Boolean" };
  return {
    value: isNull(l) || isNull(r) ? null : !decides,
    type: "Edm.Boolean",
  };
}

// A value as a number. A string may hold one (see arithmeticType); text that doesn't would be
// NaN, and a date or a boolean isn't one.
function num(v: Value): number {
  const n = Number(v.value);
  if (
    !isNumericType(v.type ?? "") &&
    (Number.isNaN(n) || typeof v.value === "boolean")
  )
    throw new Error(`Expected a number, not ${str(v)}`);
  return n;
}

function str(v: Value): string {
  return typeof v.value === "object"
    ? JSON.stringify(v.value)
    : String(v.value);
}

// The type two sides compare in. Between numbers the widest, so that a Decimal keeps its
// digits against an Int64 and a Double is compared as doubles, which it is
function comparedAs(left: string | null, right: string | null): string | null {
  if (left && right && isNumericType(left) && isNumericType(right)) {
    const float = [left, right].find((t) => /Double|Single/.test(t));
    return (
      float ?? ([left, right].includes("Edm.Decimal") ? "Edm.Decimal" : left)
    );
  }
  return left && left !== "Edm.String" ? left : right;
}

// What comparing a value costs past a step of an expression: a text long enough to matter is
// read again for every row
const longText = (value: unknown) =>
  typeof value === "string" && value.length > 256 ? value.length : 0;

// Whichever side is an actual property sets the type - that's what lets us compare
// a plain string literal against a Decimal or DateTime property, or a bare V4 date against
// a full timestamp, without the caller having to know or care.
function compare(l: Value, r: Value): number {
  spend(longText(l.value) + longText(r.value));
  // A complex value or a collection is only ever null or not
  for (const [side, other] of [
    [l, r],
    [r, l],
  ])
    if (typeof side.value === "object" && !isNull(side) && !isNull(other))
      throw new Error(`${str(side)} can only be compared with null`);
  // An enum is its number, whatever its members are called
  const enumOf = l.enumOf ?? r.enumOf;
  if (enumOf && !isNull(l) && !isNull(r)) {
    const a = enumNumber(l.value, enumOf),
      b = enumNumber(r.value, enumOf);
    return a < b ? -1 : a > b ? 1 : 0;
  }
  const type = comparedAs(l.type, r.type);
  const fraction = l.fraction ?? r.fraction;
  const shown = (value: unknown) =>
    fraction === undefined || value === null || value === undefined
      ? value
      : withPrecision(value as PropertyValue, fraction);
  const a = toComparable(shown(l.value), type);
  const b = toComparable(shown(r.value), type);
  // What can't be read as the type isn't null, which it would equal
  for (const [side, comparable] of [
    [l, a],
    [r, b],
  ] as const)
    if (comparable === null && !isNull(side))
      throw new Error(`${str(side)} is not a value of ${type}`);
  if (a === null || b === null) return a === b ? 0 : NaN;
  // Not a - b, which is NaN for INF and INF. NaN itself stays equal to nothing.
  if (
    (typeof a === "number" || typeof a === "bigint") &&
    (typeof b === "number" || typeof b === "bigint")
  )
    return a < b ? -1 : a > b ? 1 : a >= b ? 0 : NaN;
  const sa = String(a),
    sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

const COMPARISONS = ["eq", "ne", "gt", "ge", "lt", "le"];

// Whether an enum's value holds all the members of another: a flags value is several, Read,Write
function hasFlags(l: Value, r: Value): boolean | null {
  if (isNull(l) || isNull(r)) return null;
  spend(longText(l.value) + longText(r.value));
  const enumOf = l.enumOf ?? r.enumOf;
  if (enumOf) {
    const flags = enumNumber(r.value, enumOf);
    return (enumNumber(l.value, enumOf) & flags) === flags;
  }
  const held = String(l.value).split(",");
  return String(r.value)
    .split(",")
    .every((member) => held.includes(member));
}

// A decimal as a whole number, every digit kept. units: see decimalUnits. The / of bigints goes
// towards zero, so what's left has the sign of units.
function wholeUnits(name: string, units: bigint): bigint {
  const one = 10n ** BigInt(DECIMAL_DIGITS);
  const whole = units / one,
    rest = units % one;
  if (rest === 0n) return whole;
  const away = rest < 0n ? -1n : 1n;
  if (name === "floor") return rest < 0n ? whole - 1n : whole;
  if (name === "ceiling") return rest > 0n ? whole + 1n : whole;
  return rest * away * 2n >= one ? whole + away : whole;
}

// round, floor and ceiling: a value of the type they're given, as expressionType says
function rounded(name: string, v: Value): Value {
  spend(longText(v.value));
  if (v.type && INTEGER.test(v.type)) return v;
  const units = v.type === "Edm.Decimal" ? decimalUnits(v.value) : undefined;
  if (units !== undefined)
    return { value: String(wholeUnits(name, units)), type: "Edm.Decimal" };
  const n = num(v);
  // The spec rounds a midpoint away from zero, Math.round towards +Infinity (-2.5 -> -2)
  const value =
    name === "round"
      ? Math.sign(n) * Math.round(Math.abs(n))
      : name === "floor"
        ? Math.floor(n)
        : Math.ceil(n);
  return {
    value,
    type: v.type && isNumericType(v.type) ? v.type : "Edm.Double",
  };
}

// A character as MaxLength counts it: a pair of surrogates is one, which substring doesn't cut
// in half. Text without any, by far most of it, is read as it is.
const SURROGATE = /[\ud800-\udfff]/;

function charCount(text: string): number {
  if (!SURROGATE.test(text)) return text.length;
  spend(text.length);
  return [...text].length;
}

function substring(text: string, start: number, end?: number): string {
  if (!SURROGATE.test(text)) return text.substring(start, end);
  spend(text.length);
  // A negative end would count from the end of the text
  const stop = end === undefined ? end : Math.max(end, 0);
  return [...text].slice(Math.max(start, 0), stop).join("");
}

function callFunction(name: string, args: Value[]): Value {
  for (const arg of args)
    if (typeof arg.value === "object" && !isNull(arg))
      throw new Error(`${name} takes a primitive value, not ${str(arg)}`);
  // The spec's rule for all of them. Round, floor and ceiling give their argument's type.
  if (args.some(isNull))
    return { value: null, type: own(FUNCTION_TYPES, name) ?? args[0].type };
  const S = (i: number) => str(args[i]);
  const N = (i: number) => num(args[i]);
  const bool = (value: boolean): Value => ({ value, type: "Edm.Boolean" });
  const string = (value: string): Value => ({ value, type: "Edm.String" });
  const number = (value: number): Value => ({ value, type: "Edm.Int32" });
  const date = (i: number) => {
    const { value } = args[i];
    const moment = new Date(typeof value === "string" ? toMillis(value) : NaN);
    if (Number.isNaN(moment.getTime()))
      throw new Error(`${name} needs a date or a time, not ${S(i)}`);
    return moment;
  };
  // Of a time of day, whose text is all it has; of anything else, its date
  const clock = (index: number, ofDate: (d: Date) => number) =>
    args[0].type === "Edm.TimeOfDay"
      ? Math.trunc(Number(String(args[0].value).split(":")[index]))
      : ofDate(date(0));
  switch (name) {
    case "substringof":
      return bool(S(1).includes(S(0))); // V2 flipped the args: substringof(needle, haystack)
    case "contains":
      return bool(S(0).includes(S(1))); // V4 fixed it: contains(haystack, needle)
    case "startswith":
      return bool(S(0).startsWith(S(1)));
    case "endswith":
      return bool(S(0).endsWith(S(1)));
    case "tolower":
      return string(S(0).toLowerCase());
    case "toupper":
      return string(S(0).toUpperCase());
    case "trim":
      return string(S(0).trim());
    case "length":
      return number(charCount(S(0)));
    case "indexof": {
      const at = S(0).indexOf(S(1));
      return number(at === -1 ? -1 : charCount(S(0).slice(0, at)));
    }
    case "concat":
      spend(S(0).length + S(1).length);
      return string(S(0) + S(1));
    case "substring":
      return string(
        args.length > 2
          ? substring(S(0), N(1), N(1) + Math.max(N(2), 0)) // it would swap them
          : substring(S(0), N(1)),
      );
    case "replace": {
      // Before the split as well as the join: a split of text long enough ends the process,
      // beyond any catch
      spend(S(0).length);
      const parts = S(0).split(S(1));
      spend((parts.length - 1) * S(2).length);
      return string(parts.join(S(2)));
    }
    case "year":
      return number(date(0).getUTCFullYear());
    case "month":
      return number(date(0).getUTCMonth() + 1);
    case "day":
      return number(date(0).getUTCDate());
    case "hour":
      return number(clock(0, (d) => d.getUTCHours()));
    case "minute":
      return number(clock(1, (d) => d.getUTCMinutes()));
    case "second":
      return number(clock(2, (d) => d.getUTCSeconds()));
    case "date":
      return { value: date(0).toISOString().slice(0, 10), type: "Edm.Date" };
    case "time":
      return {
        // As fine as the moment: Date's milliseconds, or the digits past them in its text
        value: (
          String(args[0].value).match(/T(\d{2}:\d{2}:\d{2}\.\d{4,})/)?.[1] ??
          date(0).toISOString().slice(11, 23)
        ).replace(/\.(\d*?)0*$/, (_, digits: string) =>
          digits ? `.${digits}` : "",
        ),
        type: "Edm.TimeOfDay",
      };
    case "now":
      return { value: new Date().toISOString(), type: "Edm.DateTimeOffset" };
    case "round":
    case "floor":
    case "ceiling":
      return rounded(name, args[0]);
    default:
      throw new Error(`Unsupported $filter function ${name}`);
  }
}

// Parsing and evaluating recurse once per level of the expression, so one nested deeply
// enough - thousands of parentheses, or of ors in a row - runs out of stack. That's the
// client's expression, not a bug here: say so instead of passing V8's message on.
function bounded<T>(run: () => T): T {
  try {
    return run();
  } catch (e) {
    if (e instanceof RangeError && /call stack/i.test(e.message))
      throw new Error("Expression nested too deeply in $filter", { cause: e });
    throw e;
  }
}

export { COMPARISONS, arithmeticType, bounded, evaluate, truthy };
