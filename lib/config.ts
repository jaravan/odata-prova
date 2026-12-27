// A model's optional config.json: what operations change, and rules for its mock data.
//
//   {
//     "extends": "../shared/config.json",           (or a list of them)
//     "operations": { "Approve": { "set": { "Status": "Approved" },
//                                  "message": { "success": "Order approved" } } },
//     "mock": {
//       "PurchaseOrderSet.PurchaseOrderId": "45########",
//       "Status": ["Open", "Open", "Approved"],
//       "TotalAmount": "100..50000",
//       "Currency": "EUR"
//     }
//   }
//
// extends names other config.json files, relative to the file that names it: shared rules.
// The files are merged per key, operation or mock rule, the nearer file winning: the model's
// own over what it extends, a later file of the list over an earlier one.
//
// A mock rule's key is "Set.Property" for one entity set, or "Property" for every set that
// has it; a complex property's member is "Set.Address/City" or "Address/City". Its value is
// one of (see MockValue):
//   "45########"        #s are a running number, zero-padded to their count, the rest stays
//   "100..50000"        a range, when both ends are numbers, or both dates (YYYY-MM-DD)
//   "EUR", 5, true      always this value
//   ["1000", "2000"]    one of these, a value repeated being more likely; never parsed, so
//                       ["A#1"] is the way to write a value with a # or .. in it
//   { "KR": "Vendor Invoice", ... }
//                       a code list: one of the codes, and the property named as its text
//                       (AccountingDocumentTypeName, StatusText) gets the code's text
// Here they're read and their shape checked; that they fit the model is checked where they're
// applied.

import { disk, text, type ModelFiles } from "./model-files.ts";

// What an operation changes on the entity it acts on, and the messages it answers with (see
// operations.ts)
export interface OperationRule {
  set?: Record<string, unknown>;
  message?: unknown;
  delay?: unknown;
  fail?: unknown;
}

export type MockValue =
  | { kind: "count"; prefix: string; width: number; suffix: string }
  | { kind: "range"; type: "number" | "date"; min: string; max: string }
  | { kind: "constant"; value: string | number | boolean | null }
  | { kind: "list"; values: (string | number | boolean | null)[] }
  // [code, text], in the order written
  | { kind: "codes"; codes: [string, string][] };

export interface MockRule {
  // As written, and split: set undefined for a rule on every set; path is the property, or
  // Property/Member for a complex property's member
  key: string;
  set?: string;
  path: string;
  value: MockValue;
  // The config.json it comes from, for messages; shared: not the model's own, so a rule for a
  // set or property the model doesn't have is skipped there, not an error
  file: string;
  shared: boolean;
  // One of the built-in rules (see sap-fields.ts)
  builtin?: boolean;
}

export interface Config {
  operations: Record<string, OperationRule & { file: string }>;
  mock: MockRule[];
  // The files read: config.json, then what it extends (see live-rules.ts)
  files: string[];
}

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
type Scalar = string | number | boolean | null;
// A mock rule's value as written in config.json: a value, a running number or range in a
// string, or a list (see parseMockValue)
export type MockWritten = Scalar | Scalar[] | Record<string, string>;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const NUMBER = /^-?\d+(\.\d+)?$/;

// A mistake in config.json: its code makes the startup show the message alone, not a stack
// trace (see server.ts)
function configError(message: string, options?: ErrorOptions): Error {
  return Object.assign(new Error(message, options), { code: "ECONFIG" });
}

// A rule's value, from what's written; throws with what's wrong. file and key are for the
// message.
function parseMockValue(written: Json, where: string): MockValue {
  if (Array.isArray(written)) {
    if (!written.length)
      throw configError(`${where}: an empty list, give at least one value`);
    for (const v of written)
      if (v !== null && typeof v === "object")
        throw configError(
          `${where}: a list holds values, not ${Array.isArray(v) ? "lists" : "objects"}`,
        );
    return { kind: "list", values: written as Scalar[] };
  }
  if (written !== null && typeof written === "object") {
    const codes = Object.entries(written);
    if (!codes.length)
      throw configError(
        `${where}: an empty code list, give at least one code and its text: { "KR": "Vendor Invoice" }`,
      );
    for (const [code, text] of codes)
      if (typeof text !== "string")
        throw configError(
          `${where}: a code list gives each code a text, "${code}" has ${JSON.stringify(text)}: { "KR": "Vendor Invoice" }`,
        );
    return { kind: "codes", codes: codes as [string, string][] };
  }
  if (typeof written !== "string") return { kind: "constant", value: written };

  const runs = written.match(/#+/g) ?? [];
  if (runs.length > 1)
    throw configError(
      `${where}: "${written}" has ${runs.length} runs of #, a running number has one ("45########"); for a value with a # in it, write a list: ["${written}"]`,
    );
  if (runs.length === 1) {
    const at = written.indexOf(runs[0]);
    return {
      kind: "count",
      prefix: written.slice(0, at),
      width: runs[0].length,
      suffix: written.slice(at + runs[0].length),
    };
  }

  const range = written.split("..");
  if (range.length === 2) {
    const [min, max] = range.map((s) => s.trim());
    const type =
      NUMBER.test(min) && NUMBER.test(max)
        ? "number"
        : DATE.test(min) && DATE.test(max)
          ? "date"
          : undefined;
    // A date of the calendar: 2025-02-30 is shaped like one, and isn't
    const bad =
      type === "date" &&
      [min, max].find(
        (d) =>
          Number.isNaN(Date.parse(d)) ||
          new Date(d).toISOString().slice(0, 10) !== d,
      );
    if (bad)
      throw configError(`${where}: "${bad}" isn't a date, write YYYY-MM-DD`);
    if (type) {
      const lower = type === "number" ? Number(min) <= Number(max) : min <= max;
      if (!lower)
        throw configError(
          `${where}: "${written}" starts after it ends, write "${max}..${min}"`,
        );
      return { kind: "range", type, min, max };
    }
  }
  return { kind: "constant", value: written };
}

// A rule's key: "Set.Property", "Property", "Set.Address/City" or "Address/City"
function parseMockKey(key: string): { set?: string; path: string } {
  const dot = key.indexOf(".");
  return dot === -1
    ? { path: key }
    : { set: key.slice(0, dot), path: key.slice(dot + 1) };
}

// Reads one file and what it extends, the nearer file's keys last so they win. chain: the
// files being read, to tell a cycle.
function readChain(
  file: string,
  shared: boolean,
  chain: string[],
  source: ModelFiles,
): Config {
  if (chain.includes(file))
    throw configError(
      `${chain[chain.length - 1]}: extends ${file}, which extends it back: ${[...chain, file].join(" -> ")}`,
    );
  let config: { [key: string]: Json };
  try {
    // A byte order mark starts what Notepad saves, as in a data file (see store.ts)
    config = JSON.parse(
      text(source.read(file)).replace(/^\uFEFF/, ""),
    ) as typeof config;
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    const reason =
      err.code === "ENOENT"
        ? `no such file, extended by ${chain[chain.length - 1]}`
        : err.message;
    throw configError(`${file}: ${reason}`, { cause: e });
  }
  if (config === null || typeof config !== "object" || Array.isArray(config))
    throw configError(`${file}: an object is expected, { "mock": { ... } }`);

  const operations: Config["operations"] = {};
  const mock: MockRule[] = [];
  const files = [file];
  const bases = config.extends ?? [];
  for (const base of Array.isArray(bases) ? bases : [bases]) {
    if (typeof base !== "string")
      throw configError(
        `${file}: extends names files: "../shared/config.json"`,
      );
    const from = readChain(
      source.beside(file, base),
      true,
      [...chain, file],
      source,
    );
    Object.assign(operations, from.operations);
    mock.push(...from.mock);
    files.push(...from.files);
  }

  for (const [name, rule] of Object.entries(
    (config.operations ?? {}) as Record<string, OperationRule>,
  )) {
    if (!rule || typeof rule !== "object" || Array.isArray(rule))
      throw configError(
        `${file}: operations.${name}: a rule is an object, { "set": { ... }, "message": { ... } }`,
      );
    operations[name] = { ...rule, file };
  }

  const rules = config.mock ?? {};
  if (rules === null || typeof rules !== "object" || Array.isArray(rules))
    throw configError(
      `${file}: mock is an object of rules, { "PurchaseOrderSet.Status": ["Open", "Approved"] }`,
    );
  for (const [key, written] of Object.entries(rules)) {
    const parsed = parseMockKey(key);
    if (parsed.set === "" || !parsed.path)
      throw configError(
        `${file}: mock "${key}": a key is "Set.Property" or "Property", e.g. "PurchaseOrderSet.Status"`,
      );
    mock.push({
      key,
      ...parsed,
      value: parseMockValue(written, `${file}: mock "${key}"`),
      file,
      shared,
    });
  }
  return { operations, mock: mergeRules(mock), files };
}

// One rule per key, the last one written winning; keys match whatever their case
function mergeRules(rules: MockRule[]): MockRule[] {
  const byKey = new Map<string, MockRule>();
  for (const rule of rules) {
    const key = rule.key.toLowerCase();
    byKey.delete(key); // keeps the order a later rule was written in
    byKey.set(key, rule);
  }
  return [...byKey.values()];
}

// The model's config.json and what it extends; none: nothing configured
function loadConfig(modelDir: string, source: ModelFiles = disk): Config {
  const file = source.join(modelDir, "config.json");
  if (!source.exists(file)) return { operations: {}, mock: [], files: [] };
  return readChain(file, false, [], source);
}

export { loadConfig, parseMockValue, parseMockKey, configError };
