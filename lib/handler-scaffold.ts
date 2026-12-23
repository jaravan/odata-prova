// --scaffold: a model folder's first handlers.js, with an empty handler for every operation,
// typed by the handlers.d.ts written with it (see handler-types.ts). An empty handler
// returns nothing, so each operation answers as it does without one: fill in the ones you
// need, and delete the others.

import fs from "node:fs";
import path from "node:path";
import { readModelXml } from "./annotation-files.ts";
import { parseMetadata } from "./metadata.ts";
import {
  describe,
  entityOf,
  field,
  handlerOperations,
  paramsOf,
  typeNames,
  writeHandlerTypes,
} from "./handler-types.ts";
import type { Model } from "./model.ts";

// The names a handlers file may have (see handlers.ts): either one there is kept
const FILES = ["handlers.js", "handlers.mjs"];

// The handlers.js text for a model
function scaffold(model: Model): string {
  const names = typeNames(model);
  const stubs = [...handlerOperations(model)].map(([name, ops]) => {
    const input = [
      ...(ops.some((op) => entityOf(op)) ? ["entity"] : []),
      ...(ops.some((op) => paramsOf(op).length) ? ["params"] : []),
      "db",
      "msg",
      "fail",
    ];
    return [
      `    // ${describe(ops, names)}`,
      `    ${field(name)}({ ${input.join(", ")} }) {`,
      "      // Nothing returned: the answer it has without a handler",
      "    },",
    ].join("\n");
  });
  // @ts-check first: an editor checks a JavaScript file against its types only when asked
  return [
    "// @ts-check",
    "// Code for this folder's operations, written by odata-prova --scaffold. A handler runs",
    "// instead of the answer an operation has without one: fill in those you need, and",
    '// delete the others. See "Code for an operation" in odata-prova\'s docs/operations.md.',
    "// The types are in handlers.d.ts: run odata-prova --types when the metadata changes.",
    "",
    '/** @type {import("./handlers.d.ts").Handlers} */',
    "export default {",
    stubs.length
      ? `  operations: {\n${stubs.join("\n\n")}\n  },`
      : "  operations: {},",
    "};",
    "",
  ].join("\n");
}

// Writes modelDir's handlers.js, unless it has a handlers file, and its handlers.d.ts.
// Returns what it did, a line each.
function writeScaffold(modelDir: string): string[] {
  const kept = FILES.find((name) => fs.existsSync(path.join(modelDir, name)));
  const done: string[] = [];
  if (kept) done.push(`kept ${path.join(modelDir, kept)}, which is there`);
  else {
    const file = path.join(modelDir, FILES[0]);
    fs.writeFileSync(file, scaffold(parseMetadata(readModelXml(modelDir).xml)));
    done.push(`wrote ${file}`);
  }
  done.push(`wrote ${writeHandlerTypes(modelDir)}`);
  return done;
}

export { scaffold, writeScaffold };
