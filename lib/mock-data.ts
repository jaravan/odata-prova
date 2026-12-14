// Writes the generated mock data of a model to its data/ folder, one file per entity set
// (and link set, see linkSet in navigations.ts) that has no seed file yet, so it can be edited by hand. Existing files are never touched.
// Used by the odata-prova-mock-data CLI (mock-data.ts).
//
// An entity set is written as CSV, or as JSON when a row holds a complex or collection
// value, or a text that would need quoting in CSV (this writer doesn't quote).

import fs from "node:fs";
import path from "node:path";
import type { EntityType, PropertyValue, Row } from "./model.ts";
import { parseMetadata } from "./metadata.ts";
import { readModelXml } from "./annotation-files.ts";
import { Store } from "./store.ts";
import { loadConfig } from "./config.ts";
import { resolveMockRules } from "./mock-rules.ts";

function toCsv(columns: string[], rows: readonly Row[]): string {
  const cell = (v: PropertyValue | undefined) =>
    v === null || v === undefined ? "" : String(v);
  return (
    [columns, ...rows.map((row) => columns.map((c) => cell(row[c])))]
      .map((cells) => cells.join(";"))
      .join("\n") + "\n"
  );
}

// The CSV reader takes ";" as the separator when the header has one, "," otherwise. A text
// holding the separator, a line break or a quote would have to be quoted, which this
// writer doesn't do.
function csvSafe(type: EntityType, rows: readonly Row[]): boolean {
  const props = Object.values(type.properties);
  if (props.some((p) => p.isCollection || p.complexType)) return false;
  const bad = props.length > 1 ? /[;"\r\n]/ : /[;,"\r\n]/;
  return rows.every((row) =>
    props.every((p) => !bad.test(String(row[p.name] ?? ""))),
  );
}

// Returns the files written, relative to the model folder
function writeMockData(
  modelDir: string,
  rows: number,
): { file: string; rows: number }[] {
  const model = parseMetadata(readModelXml(modelDir).xml);
  // The rows the server would generate: by config.json's mock rules too, checked the same way
  const mockRules = resolveMockRules(model, loadConfig(modelDir).mock, rows);
  const store = new Store(model, modelDir, () => {}, {
    mockRows: rows,
    mockRules,
  });
  const dataDir = path.join(modelDir, "data");
  const written: { file: string; rows: number }[] = [];
  const write = (file: string, text: string) => {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(path.join(dataDir, file), text, { flag: "wx" });
    } catch (e) {
      // A read-only mount shows up as EROFS, or as ENOENT on Docker Desktop
      const err = e as Error;
      err.message = `cannot write ${path.join(dataDir, file)}: ${err.message} (is the model folder read-only?)`;
      throw err;
    }
  };
  for (const set of store.generated) {
    const type = model.entityTypes[model.entitySets[set].entityType];
    const data = store.rows(set);
    const file = csvSafe(type, data) ? `${set}.csv` : `${set}.json`;
    const text = file.endsWith(".csv")
      ? toCsv(
          [
            ...Object.keys(type.properties),
            ...Object.keys(type.hiddenKeys ?? {}),
          ],
          data,
        )
      : JSON.stringify(data, null, 2) + "\n";
    write(file, text);
    written.push({ file: path.join("data", file), rows: data.length });
  }
  // The link sets of many-to-many navigations (see linkSet in navigations.ts)
  for (const name of store.generatedLinks) {
    const columns = model.linkSets[name].ends.flatMap((end) => end.columns);
    const file = `${name}.csv`;
    write(file, toCsv(columns, store.rows(name)));
    written.push({
      file: path.join("data", file),
      rows: store.rows(name).length,
    });
  }
  return written;
}

export { writeMockData };
