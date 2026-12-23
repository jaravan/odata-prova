// --types: handlers.d.ts from a model's metadata (see handler-types.ts), checked by
// TypeScript itself: every fixture's compiles, and a handlers.js is checked against it.
// --scaffold: a first handlers.js with them (see handler-scaffold.ts).

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import ts from "typescript";
import { handlerTypes, writeHandlerTypes } from "../lib/handler-types.ts";
import { writeScaffold } from "../lib/handler-scaffold.ts";
import { loadHandlers } from "../lib/handlers.ts";
import { readModelXml } from "../lib/annotation-files.ts";
import { parseMetadata } from "../lib/metadata.ts";
import { start, send } from "./helpers.ts";

const ROOT = path.join(import.meta.dirname, "..");
const OPS = path.join(import.meta.dirname, "fixtures", "OperationsV2");

// The model folders under a folder: those with a metadata.xml
function modelDirs(dir: string): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .flatMap((e) => {
      const sub = path.join(dir, e.name);
      return fs.existsSync(path.join(sub, "metadata.xml"))
        ? [sub]
        : modelDirs(sub);
    });
}

// TypeScript's errors for these files, as "file: message", checked strictly and with
// handlers.js's JSDoc read as types, as an editor does
function typeErrors(files: string[]): string[] {
  const program = ts.createProgram(files, {
    strict: true,
    noEmit: true,
    allowJs: true,
    checkJs: true,
    types: [],
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.Node16,
    moduleResolution: ts.ModuleResolutionKind.Node16,
  });
  return ts
    .getPreEmitDiagnostics(program)
    .map(
      (d) =>
        `${path.basename(d.file?.fileName ?? "")}: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`,
    );
}

// A copy of every fixture and example's model, in a temporary folder each
function everyModel(): string[] {
  const dirs = [
    ...modelDirs(path.join(ROOT, "test", "fixtures")),
    ...modelDirs(path.join(ROOT, "examples")),
  ];
  assert.ok(dirs.length > 40, `${dirs.length} models`);
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "models-"));
  return dirs.map((dir, i) => {
    const copy = path.join(out, String(i));
    fs.cpSync(dir, copy, { recursive: true });
    return copy;
  });
}

// A temporary folder with these files
function folder(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "types-"));
  for (const [name, text] of Object.entries(files))
    fs.writeFileSync(path.join(dir, name), text);
  return dir;
}

describe("handler types", () => {
  it("compiles for every fixture and example", () => {
    const files = everyModel().map((dir) => writeHandlerTypes(dir));
    assert.deepEqual(typeErrors(files), []);
  });

  it("types a handler's input, its db and its result, and finds the mistakes", () => {
    const dir = folder({});
    fs.cpSync(OPS, dir, { recursive: true });
    writeHandlerTypes(dir);
    const header = `/** @type {import("./handlers.d.ts").Handlers} */\n`;
    fs.writeFileSync(
      path.join(dir, "handlers.js"),
      `${header}export default {
  operations: {
    async ApprovePurchaseOrder({ entity, db, msg, fail }) {
      if (entity.Status === "Approved") fail(409, "Already approved");
      const order = db.PurchaseOrderSet.update(entity, { Status: "Approved" });
      db.PurchaseOrderSet.find("4500000002");
      msg.success("Approved", { target: "Status" });
      return order;
    },
    GetStatusText: ({ params }) => "Status is " + params.Status,
    GetOpenOrders: ({ db }) => db.PurchaseOrderSet.where((o) => o.Status === "Open"),
  },
};
`,
    );
    fs.writeFileSync(
      path.join(dir, "wrong.js"),
      `${header}export default {
  operations: {
    ApprovePurchaseOrder({ entity, db }) {
      db.PurchaseOrderSett.all();
      if (entity.Statuss) return;
    },
    GetStatusText: () => 5,
  },
};
`,
    );
    fs.writeFileSync(
      path.join(dir, "misspelt.js"),
      `${header}export default { operations: { ApprovePurchaseOrders() {} } };\n`,
    );
    const errors = typeErrors(
      ["handlers.js", "wrong.js", "misspelt.js"].map((f) => path.join(dir, f)),
    );
    const of = (file: string) => errors.filter((e) => e.startsWith(file));
    assert.deepEqual(of("handlers.js"), []);
    const wrong = of("wrong.js").join("\n");
    assert.match(
      wrong,
      /'PurchaseOrderSett' does not exist on type 'Data'. Did you mean 'PurchaseOrderSet'\?/,
    );
    assert.match(
      wrong,
      /'Statuss' does not exist on type 'PurchaseOrder'. Did you mean 'Status'\?/,
    );
    assert.match(
      wrong,
      /Type 'number' is not assignable to type 'Result<string \| null>'/,
    );
    assert.match(
      of("misspelt.js").join("\n"),
      /'ApprovePurchaseOrders' does not exist in type .*Did you mean to write 'ApprovePurchaseOrder'\?/,
    );
  });

  it("types values as the store holds them, and names types that clash", () => {
    const text = handlerTypes(
      parseMetadata(`<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">
  <edmx:DataServices>
    <Schema Namespace="A" xmlns="http://docs.oasis-open.org/odata/ns/edm">
      <EnumType Name="Color"><Member Name="Red"/><Member Name="Green"/></EnumType>
      <ComplexType Name="Data"><Property Name="City" Type="Edm.String" Nullable="false"/></ComplexType>
      <EntityType Name="Item">
        <Key><PropertyRef Name="ID"/></Key>
        <Property Name="ID" Type="Edm.Int64" Nullable="false"/>
        <Property Name="Price" Type="Edm.Decimal"/>
        <Property Name="Count" Type="Edm.Int32" Nullable="false"/>
        <Property Name="Done" Type="Edm.Boolean"/>
        <Property Name="On" Type="Edm.Date"/>
        <Property Name="Color" Type="A.Color"/>
        <Property Name="Where" Type="A.Data"/>
        <Property Name="Tags" Type="Collection(Edm.String)"/>
      </EntityType>
      <EntityContainer Name="C">
        <EntitySet Name="Items" EntityType="A.Item"/>
      </EntityContainer>
    </Schema>
    <Schema Namespace="B" xmlns="http://docs.oasis-open.org/odata/ns/edm">
      <ComplexType Name="Item"><Property Name="Note" Type="Edm.String"/></ComplexType>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>`),
      "metadata.xml",
    );
    assert.match(text, /export type Color = "Red" \| "Green";/);
    // Data is the file's own type, and Item is two types': each gets its namespace
    assert.match(text, /export interface A_Data \{\n {2}City: string;\n\}/);
    assert.match(text, /export interface A_Item \{/);
    assert.match(text, /export interface B_Item \{/);
    for (const line of [
      "ID: string;",
      "Price: string | null;",
      "Count: number;",
      "Done: boolean | null;",
      "On: string | null;",
      "Color: Color | null;",
      "Where: A_Data | null;",
      "Tags: string[];",
    ])
      assert.ok(text.includes(`  ${line}`), line);
    assert.match(text, /Items: EntitySet<A_Item, \{ ID: string \} \| string>;/);
    const dir = folder({ "handlers.d.ts": text });
    assert.deepEqual(typeErrors([path.join(dir, "handlers.d.ts")]), []);
  });

  it("is written by --types, which exits instead of serving", () => {
    const dir = folder({});
    fs.cpSync(OPS, dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "handlers.d.ts"), "old");
    const r = spawnSync(
      process.execPath,
      [path.join(ROOT, "server.ts"), dir, "--types"],
      { encoding: "utf8" },
    );
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /wrote .*handlers\.d\.ts/);
    assert.doesNotMatch(r.stdout, /listening/);
    // Replaced: it's generated
    assert.match(
      fs.readFileSync(path.join(dir, "handlers.d.ts"), "utf8"),
      /export interface Handlers/,
    );
  });
});

describe("handler scaffold", () => {
  const scaffold = (dir: string) =>
    spawnSync(
      process.execPath,
      [path.join(ROOT, "server.ts"), dir, "--scaffold"],
      { encoding: "utf8" },
    );

  it("compiles, and loads, for every fixture and example", async () => {
    const dirs = everyModel();
    for (const dir of dirs) writeScaffold(dir);
    assert.deepEqual(
      typeErrors(dirs.map((dir) => path.join(dir, "handlers.js"))),
      [],
    );
    for (const dir of dirs) {
      const model = parseMetadata(readModelXml(dir).xml);
      await loadHandlers(dir, model, () => {});
    }
  });

  it("answers as the operations do without it", async () => {
    const dir = folder({});
    fs.cpSync(OPS, dir, { recursive: true });
    const calls = async () => {
      const t = await start(dir);
      try {
        return [
          await send(
            "POST",
            `${t.v2}/ApprovePurchaseOrder?PurchaseOrderId='4500000001'`,
          ),
          await send(
            "POST",
            `${t.v4}/PurchaseOrderSet('4500000001')/ZPO_SRV.ApprovePurchaseOrder`,
            {},
          ),
          await send("GET", `${t.v4}/GetStatusText(Status='Open')`),
        ].map((r) => [r.status, r.body]);
      } finally {
        await t.close();
      }
    };
    const without = await calls();
    writeScaffold(dir);
    assert.deepEqual(await calls(), without);
  });

  it("is written by --scaffold, which keeps a handlers file that's there", () => {
    const dir = folder({});
    fs.cpSync(OPS, dir, { recursive: true });
    const first = scaffold(dir);
    assert.equal(first.status, 0, first.stderr);
    assert.match(
      first.stdout,
      /wrote .*handlers\.js\r?\nwrote .*handlers\.d\.ts/,
    );
    assert.doesNotMatch(first.stdout, /listening/);
    const text = fs.readFileSync(path.join(dir, "handlers.js"), "utf8");
    assert.ok(text.startsWith("// @ts-check\n"), text);
    assert.match(
      text,
      /\/\*\* @type \{import\("\.\/handlers\.d\.ts"\)\.Handlers\} \*\//,
    );
    assert.match(
      text,
      /\/\/ action on PurchaseOrder, returns PurchaseOrder\n {4}ApprovePurchaseOrder\(\{ entity, db, msg, fail \}\) \{/,
    );

    // Again, with the file changed: kept, the types written again
    fs.writeFileSync(path.join(dir, "handlers.js"), "mine");
    const again = scaffold(dir);
    assert.match(
      again.stdout,
      /kept .*handlers\.js, which is there\r?\nwrote .*handlers\.d\.ts/,
    );
    assert.equal(
      fs.readFileSync(path.join(dir, "handlers.js"), "utf8"),
      "mine",
    );

    // A handlers.mjs is a handlers file too: no handlers.js next to it
    fs.rmSync(path.join(dir, "handlers.js"));
    fs.writeFileSync(path.join(dir, "handlers.mjs"), "mine");
    assert.match(scaffold(dir).stdout, /kept .*handlers\.mjs/);
    assert.equal(fs.existsSync(path.join(dir, "handlers.js")), false);
  });
});
