// The data files a store is seeded from: CSV (RFC 4180, semicolon or comma separated) and
// JSON, found by entity set or entity type name, with the checks that name the file and row
// of a mistake.

import fs from "node:fs";
import path from "node:path";
import type { EntityType, LinkSet, Model, Row } from "./model.ts";
import { propToInternal } from "./types.ts";
import { own } from "./query.ts";
import { valuesKey } from "./store.ts";

// Quoting follows RFC 4180, as spreadsheets write it: a field in double quotes can hold the
// separator, line breaks and "" for a quote. Unquoted fields are trimmed, blank lines skipped.
function parseCsv(text: string): Record<string, string | null>[] {
  text = text.replace(/^\uFEFF/, ""); // Excel starts a UTF-8 CSV with a byte order mark
  const sep = /^[^\r\n]*;/.test(text) ? ";" : ",";
  const records: string[][] = [];
  let fields: string[] = [],
    i = 0,
    line = 1;
  for (;;) {
    let value: string;
    while (text[i] === " " || text[i] === "\t") i++;
    if (text[i] === '"') {
      const start = line;
      value = "";
      for (i++; ; i++) {
        if (i >= text.length)
          throw new Error(`line ${start}: quoted field is never closed`);
        if (text[i] === '"') {
          if (text[i + 1] !== '"') break;
          i++;
        } else if (text[i] === "\n") line++;
        value += text[i];
      }
      i++;
      while (text[i] === " " || text[i] === "\t") i++;
      if (i < text.length && !/[\r\n]/.test(text[i]) && text[i] !== sep)
        throw new Error(
          `line ${line}: text after a closing quote (quote the whole field, and double the quotes in it)`,
        );
    } else {
      let end = i;
      while (
        end < text.length &&
        text[end] !== sep &&
        text[end] !== "\r" &&
        text[end] !== "\n"
      )
        end++;
      value = text.slice(i, end).trim();
      i = end;
    }
    fields.push(value);
    if (text[i] === sep) {
      i++;
      continue;
    }
    if (fields.length > 1 || fields[0] !== "") records.push(fields);
    fields = [];
    if (text[i] === "\r") i++;
    if (text[i] === "\n") i++;
    line++;
    if (i >= text.length) break;
  }
  if (records.length === 0) return [];
  const [headers, ...rows] = records;
  return rows.map((cells, r) => {
    // A row is its header's: what's past it would be left out unseen
    if (cells.slice(headers.length).some(Boolean))
      throw new Error(`row ${r + 2} has more cells than its header`);
    // A cell left empty is no value: a CSV can't tell null from a blank
    const row: Record<string, string | null> = {};
    headers.forEach((h, i) => (row[h] = cells[i] || null));
    return row;
  });
}

// Startup errors in seed files carry code ESEED: shown as a plain message, not a stack trace
function seedError(message: string): Error {
  return Object.assign(new Error(message), { code: "ESEED" });
}

// A JSON data file's rows: a list of objects
// A number that a double can't hold as written (9007199254740993, an Int64; 1.50, whose
// zero a Decimal keeps) is read as its text, which the property's type then reads: the
// source text is JSON.parse's third reviver argument (Node 21 and later)
const keepDigits = ((
  _key: string,
  value: unknown,
  context?: { source?: string },
) =>
  typeof value === "number" &&
  context?.source !== undefined &&
  context.source !== String(value)
    ? context.source
    : value) as (key: string, value: unknown) => unknown;

function jsonRows(text: string): Record<string, unknown>[] {
  const rows: unknown = JSON.parse(text.replace(/^\uFEFF/, ""), keepDigits);
  if (!Array.isArray(rows))
    throw new Error('a JSON data file is a list of rows: [{ "ID": 1 }, ...]');
  rows.forEach((row, i) => {
    if (row === null || typeof row !== "object" || Array.isArray(row))
      throw new Error(`row ${i + 1}: a row is an object, { "ID": 1 }`);
  });
  return rows as Record<string, unknown>[];
}

function loadSeedFile(
  dataDir: string,
  candidates: string[],
): { file: string | undefined; rows: Record<string, unknown>[] } {
  for (const base of candidates) {
    for (const ext of ["csv", "json"]) {
      const file = path.join(dataDir, `${base}.${ext}`);
      if (fs.existsSync(file)) {
        const text = fs.readFileSync(file, "utf8");
        try {
          return {
            file,
            rows: ext === "csv" ? parseCsv(text) : jsonRows(text),
          };
        } catch (e) {
          throw seedError(`${file}: ${(e as Error).message}`);
        }
      }
    }
  }
  return { file: undefined, rows: [] };
}

// The columns of a data file's rows that metadata.xml doesn't have. They're ignored, as
// metadata.xml says what an entity has; one may be a typo, so the log names them.
function ignoredColumns(type: EntityType, rows: Row[]): string[] {
  const names = new Set(rows.flatMap((row) => Object.keys(row)));
  return [...names].filter(
    (name) =>
      !name.includes("@") &&
      name !== "__metadata" &&
      !own(type.properties, name) &&
      !own(type.hiddenKeys, name) &&
      !own(type.navigations, name) &&
      !own(type.disabledNavigations, name),
  );
}

// Throws when two rows of a data file have the same key (columns): a request could reach only
// the first, and persistence, which keeps rows by key, one of them
function assertUnique(rows: Row[], columns: string[], file: string): void {
  const line = (i: number) => (file.endsWith(".csv") ? i + 2 : i + 1);
  const seen = new Map<string, number>();
  rows.forEach((row, i) => {
    const key = valuesKey(columns.map((c) => row[c]));
    const first = seen.get(key);
    if (first !== undefined)
      throw seedError(
        `${file}: rows ${line(first)} and ${line(i)} have the same key, ${columns.map((c) => `${c} ${JSON.stringify(row[c])}`).join(", ")}`,
      );
    seen.set(key, i);
  });
}

// A link set's rows: its data file's, each end's columns as its keys' types. None without a
// file (see generateLinks).
function linkRows(
  model: Model,
  dataDir: string,
  set: LinkSet,
): { file: string | undefined; rows: Row[] } {
  const { file, rows } = loadSeedFile(dataDir, [set.name]);
  const links = rows.map((row, r) => {
    const link: Row = {};
    try {
      for (const end of set.ends) {
        const type = model.entityTypes[model.entitySets[end.set].entityType];
        // A contained type's parent keys are hidden keys (see resolveContainment)
        end.columns.forEach((c, i) => {
          const k = end.keys[i];
          const prop = type.properties[k] ?? type.hiddenKeys![k];
          link[c] = propToInternal(row[c], prop);
        });
      }
    } catch (e) {
      throw seedError(
        `${file}: row ${file?.endsWith(".csv") ? r + 2 : r + 1}: ${(e as Error).message}`,
      );
    }
    return link;
  });
  if (file)
    assertUnique(
      links,
      set.ends.flatMap((end) => end.columns),
      file,
    );
  return { file, rows: links };
}

// The data files in dataDir that none of read is: maybe a typo. By the file itself, not its
// name: a filesystem may not tell Rows.json from rows.json.
function unreadFiles(dataDir: string, read: (string | undefined)[]): string[] {
  const fileId = (file: string) => {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    return stat && `${stat.dev}:${stat.ino}`;
  };
  const ids = new Set(read.filter((file) => file !== undefined).map(fileId));
  const out: string[] = [];
  for (const name of fs.existsSync(dataDir) ? fs.readdirSync(dataDir) : []) {
    const file = path.join(dataDir, name);
    // A link to nothing is an editor's lock on a file, .#Rows.json
    const id = /\.(csv|json)$/.test(name) ? fileId(file) : undefined;
    if (id && !ids.has(id)) out.push(file);
  }
  return out;
}

export {
  assertUnique,
  ignoredColumns,
  linkRows,
  loadSeedFile,
  seedError,
  unreadFiles,
};
