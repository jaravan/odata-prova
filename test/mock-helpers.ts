// What the mock data tests share: loading a model, and small models of one set Docs
// whose rows and --explain sources a test checks.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../lib/app.ts";
import type { Row } from "../lib/model.ts";
import { loadConfig } from "../lib/config.ts";
import { resolveMockRules } from "../lib/mock-rules.ts";
import { sourceOf } from "../lib/mock-sources.ts";

const FIXTURES = path.join(import.meta.dirname, "fixtures");
const NORTHWIND_V4 = path.join(FIXTURES, "real", "NorthwindV4");

function load(modelDir: string, mockRows?: number) {
  return createApp({
    modelDir,
    v2Path: "/v2",
    v4Path: "/v4",
    log: () => {},
    mockRows,
  });
}

// A copy of a model in a temporary folder, with only the given seed files
function modelCopy(from: string, seedFiles: string[] = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mock-"));
  fs.copyFileSync(
    path.join(from, "metadata.xml"),
    path.join(dir, "metadata.xml"),
  );
  if (seedFiles.length) fs.mkdirSync(path.join(dir, "data"));
  for (const f of seedFiles)
    fs.copyFileSync(path.join(from, "data", f), path.join(dir, "data", f));
  return dir;
}

// Asserts that each value of column a always comes with the same value of column b, and
// returns how many values of a there are
function together(rows: readonly Row[], a: string, b: string): number {
  const seen = new Map<unknown, unknown>();
  for (const row of rows) {
    if (seen.has(row[a]))
      assert.equal(row[b], seen.get(row[a]), `${a} ${String(row[a])}`);
    seen.set(row[a], row[b]);
  }
  return seen.size;
}

// The rows of a set Docs of the given properties, and where each one's value comes from
const docs = (props: string, rows = 40) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mock-"));
  fs.writeFileSync(
    path.join(dir, "metadata.xml"),
    `<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">
<edmx:DataServices>
  <Schema Namespace="Z" xmlns="http://docs.oasis-open.org/odata/ns/edm">
    <EntityType Name="Doc">
      <Key><PropertyRef Name="Id"/></Key>
      <Property Name="Id" Type="Edm.Int32" Nullable="false"/>${props}
    </EntityType>
    <EntityContainer Name="C">
      <EntitySet Name="Docs" EntityType="Z.Doc"/>
    </EntityContainer>
  </Schema>
</edmx:DataServices>
</edmx:Edmx>`,
  );
  try {
    const { model, store } = load(dir, rows);
    const rules = resolveMockRules(model, []);
    return {
      rows: store.rows("Docs"),
      how: (p: string) => sourceOf(model, rules, "Docs", p).how,
    };
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
};

// The rows of Docs in a document, and where each one's value comes from
const from = (xml: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mock-"));
  fs.writeFileSync(path.join(dir, "metadata.xml"), xml);
  try {
    const { model, store } = load(dir, 200);
    const rules = resolveMockRules(model, []);
    return {
      rows: store.rows("Docs"),
      how: (p: string) => sourceOf(model, rules, "Docs", p).how,
    };
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
};

// The rows of a set Docs keyed by keys, of the given properties (the keys' among them), with
// config.json's mock rules, and where each one's value comes from
const keyed = (keys: string[], props: string, mock?: object) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mock-"));
  fs.writeFileSync(
    path.join(dir, "metadata.xml"),
    `<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">
<edmx:DataServices>
  <Schema Namespace="Z" xmlns="http://docs.oasis-open.org/odata/ns/edm">
    <EntityType Name="Doc">
      <Key>${keys.map((k) => `<PropertyRef Name="${k}"/>`).join("")}</Key>${props}
    </EntityType>
    <EntityContainer Name="C">
      <EntitySet Name="Docs" EntityType="Z.Doc"/>
    </EntityContainer>
  </Schema>
</edmx:DataServices>
</edmx:Edmx>`,
  );
  if (mock)
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ mock }));
  try {
    const { model, store } = load(dir, 30);
    const rules = resolveMockRules(model, loadConfig(dir).mock);
    return {
      rows: store.rows("Docs"),
      how: (p: string) => sourceOf(model, rules, "Docs", p).how,
    };
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
};

export { FIXTURES, NORTHWIND_V4, load, modelCopy, together, docs, from, keyed };
