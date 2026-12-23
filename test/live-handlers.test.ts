// Live handlers (see live-handlers.ts): a changed handlers.js runs from the next request on,
// with the data as it was

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { start, get, send, type TestServer } from "./helpers.ts";

const OPS = path.join(import.meta.dirname, "fixtures", "OperationsV2");
const TEXT = "GetStatusText(Status='Open')";
const ORDER = "PurchaseOrderSet('4500000001')";

// A handlers.js whose GetStatusText answers with this text
const answering = (text: string) =>
  `export default { operations: { GetStatusText: () => ${JSON.stringify(text)} } };`;

describe("live handlers", () => {
  let dir: string;
  let s: TestServer;
  let logged: string[];
  const write = (text: string, name = "handlers.js") =>
    fs.writeFileSync(path.join(dir, name), text);
  const text = async () => (await get(`${s.v4}/${TEXT}`)).body.value;
  // What the reload logged
  const reload = async () => {
    logged = [];
    await s.reloadHandlers!();
    return logged.join("\n");
  };

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "live-handlers-"));
    fs.cpSync(OPS, dir, { recursive: true });
    write(answering("first"));
    logged = [];
    s = await start(dir, { watchHandlers: true, log: (m) => logged.push(m) });
  });
  afterEach(async () => {
    await s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("runs the changed handlers from the next request on, with the data as it was", async () => {
    assert.equal(await text(), "first");
    await send("PATCH", `${s.v4}/${ORDER}`, { Status: "Changed" });
    write(answering("second"));
    assert.equal(
      await reload(),
      "handlers.js changed: 1 operation (GetStatusText)",
    );
    assert.equal(await text(), "second");
    assert.equal((await get(`${s.v4}/${ORDER}`)).body.Status, "Changed");
  });

  it("keeps the handlers it has when the file has a mistake", async () => {
    write("export default { operations: { GetStatusTxt: () => 'x' } };");
    assert.match(
      await reload(),
      /operations\.GetStatusTxt: the model has no operation of that name\. Did you mean "GetStatusText"\?\n {2}The handlers are as they were: fix it and save again/,
    );
    write("export default { operations: { GetStatusText( } };");
    assert.match(await reload(), /The handlers are as they were/);
    assert.equal(await text(), "first");
  });

  it("answers without handlers when the file is removed, and loads one written later", async () => {
    fs.rmSync(path.join(dir, "handlers.js"));
    assert.equal(
      await reload(),
      "handlers.js and handlers.mjs removed: the operations answer without handlers",
    );
    // The answer without a handler: a neutral value
    assert.equal(await text(), "");
    write(answering("from mjs"), "handlers.mjs");
    assert.equal(
      await reload(),
      "handlers.mjs changed: 1 operation (GetStatusText)",
    );
    assert.equal(await text(), "from mjs");
  });

  it("sees a saved file by itself", async () => {
    write(answering("saved again"));
    const until = Date.now() + 5000;
    while ((await text()) !== "saved again" && Date.now() < until)
      await new Promise((r) => setTimeout(r, 50));
    assert.equal(await text(), "saved again");
    assert.deepEqual(
      logged.filter((m) => m.includes("changed")),
      ["handlers.js changed: 1 operation (GetStatusText)"],
    );
  });

  it("isn't on without watchHandlers", async () => {
    const off = await start(dir);
    try {
      assert.equal(off.reloadHandlers, undefined);
    } finally {
      await off.close();
    }
  });
});
