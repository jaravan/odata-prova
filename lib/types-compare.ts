// Comparing values in $filter and $orderby: each type's values made comparable (numbers,
// timestamps in ms, Int64 exactly), and the order of two of them.

import type { PrimitiveValue } from "./model.ts";
import {
  INT64,
  binaryBytes,
  decimalOrder,
  durationMillis,
  isNumericType,
  readOnce,
} from "./types.ts";

// Internal -> value comparable in $filter / $orderby (numbers for numeric types, ms for
// timestamps; dates and times compare correctly as strings).
// Other values are compared as they are.
function toComparable(
  value: unknown,
  type: string | null | undefined,
): PrimitiveValue | bigint {
  if (value === null || value === undefined) return null;
  // Every digit, which a double would round from 2^53 on. < and > compare a bigint with a
  // number exactly, so a literal of another numeric type compares with it too.
  if (type === "Edm.Int64") {
    const n = readOnce(INT64, String(value), int64Order);
    if (n !== undefined) return n;
  }
  if (type === "Edm.Decimal") return decimalOrder(value);
  if (type && isNumericType(type)) return Number(value);
  // Hex digits, in either case
  if (type === "Edm.Guid") return String(value).toLowerCase();
  if (type === "Edm.DateTimeOffset") return momentOrder(value);
  if (type === "Edm.Date") return String(value).slice(0, 10);
  // Zeros ending a fraction don't change a time
  if (type === "Edm.TimeOfDay")
    return String(value).replace(/\.(\d*?)0*$/, (_, digits: string) =>
      digits ? `.${digits}` : "",
    );
  if (type === "Edm.Duration") return durationMillis(String(value));
  if (type === "Edm.Binary") return binaryBytes(String(value));
  return value as PrimitiveValue;
}

const int64Order = (text: string) =>
  INT64.test(text) ? BigInt(text) : undefined;

// A moment as a number to compare, in picoseconds so that every digit of a time counts, which
// a double's wouldn't. What isn't a moment is NaN, as Date has it.
function momentOrder(value: unknown): bigint | number {
  const ms = new Date(value as string | number).getTime();
  if (Number.isNaN(ms)) return NaN;
  const finer = typeof value === "string" && value.match(/\.\d{3}(\d+)/);
  const digits = finer ? finer[1].padEnd(9, "0").slice(0, 9) : "0";
  return BigInt(ms) * 1000000000n + BigInt(digits);
}

// The order of two values toComparable gave, neither null. NaN isn't less or greater than
// anything, and a sort that's told so of some values and not of others leaves the rest out of
// order too, so it has a place of its own: after every number, as PostgreSQL has it.
function compareValues(a: unknown, b: unknown): number {
  if (Number.isNaN(a) || Number.isNaN(b))
    return Number(Number.isNaN(a)) - Number(Number.isNaN(b));
  const [x, y] = [a as number, b as number];
  return x < y ? -1 : x > y ? 1 : 0;
}

// Milliseconds since epoch for a DateTimeOffset or Date internal value.
function toMillis(value: string | number | Date): number {
  return new Date(
    /^\d{4}-\d{2}-\d{2}$/.test(String(value)) ? `${value}T00:00:00Z` : value,
  ).getTime();
}

export { compareValues, toComparable, toMillis };
