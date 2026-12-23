import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../lib/app.ts";
import {
  start,
  get,
  send,
  batch,
  batchResponses,
  PO_MODEL,
  type TestServer,
} from "./helpers.ts";

// Live mock rules (see live-rules.ts), on PO_MODEL's metadata without its data files: its
// orders and their items are generated, an item's key holding its order's
describe("live mock rules", () => {
  let dir: string;
  let s: TestServer;
  let logged: string[];
  const config = (mock: Record<string, unknown>) =>
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ mock }));
  // What the last reload logged
  const reload = async () => {
    logged = [];
    await s.reloadRules!();
    return logged.join("\n");
  };
  const orders = () => s.store.rows("PurchaseOrderSet");
  const items = () => s.store.rows("PurchaseOrderItemSet");

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "live-"));
    fs.copyFileSync(
      path.join(PO_MODEL, "metadata.xml"),
      path.join(dir, "metadata.xml"),
    );
    logged = [];
    s = await start(dir, {
      mockRows: 5,
      watchRules: true,
      log: (m) => logged.push(m),
    });
  });
  afterEach(async () => {
    await s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("regenerates a set when its rules change, as a start with them would", async () => {
    const itemsBefore = structuredClone(items());
    config({ "PurchaseOrderSet.Status": ["Approved"] });
    assert.equal(
      await reload(),
      `${path.join(dir, "config.json")}: mock rules changed\n  PurchaseOrderSet: regenerated`,
    );
    assert.ok(orders().every((o) => o.Status === "Approved"));
    // The same rows as a start with the rule
    const fresh = createApp({ modelDir: dir, mockRows: 5, log: () => {} });
    assert.deepEqual(orders(), fresh.store.rows("PurchaseOrderSet"));
    // The items' rules didn't change, nor their rows
    assert.deepEqual(items(), itemsBefore);
    // Served at once
    const r = await get(`${s.v4}/PurchaseOrderSet?$select=Status`);
    assert.deepEqual(
      [...new Set(r.body.value.map((o: { Status: string }) => o.Status))],
      ["Approved"],
    );
  });

  it("does nothing when the rules come out the same", async () => {
    const before = structuredClone(orders());
    config({ "PurchaseOrderSet.Plant": [] }); // a mistake...
    await reload();
    config({}); // ...fixed: the rules are as they were
    assert.equal(await reload(), "");
    assert.deepEqual(orders(), before);
  });

  it("keeps a set with a write, and says so", async () => {
    const order = orders()[0].PurchaseOrderId;
    const r = await send(
      "PATCH",
      `${s.v4}/PurchaseOrderItemSet(PurchaseOrderId='${items()[0].PurchaseOrderId}',ItemPosition='${items()[0].ItemPosition}')`,
      { Description: "mine" },
    );
    assert.equal(r.status, 204);
    config({ Currency: "EUR" });
    assert.equal(
      await reload(),
      [
        `${path.join(dir, "config.json")}: mock rules changed`,
        "  PurchaseOrderSet: regenerated",
        "  PurchaseOrderItemSet: has your changes, kept (restart to regenerate it)",
      ].join("\n"),
    );
    assert.ok(orders().every((o) => o.Currency === "EUR"));
    assert.ok(items().some((i) => i.Description === "mine"));
    assert.ok(items().some((i) => i.Currency !== "EUR"));
    assert.equal(orders()[0].PurchaseOrderId, order);
  });

  it("leaves the rows that point at a set with a write as they are", async () => {
    const itemsBefore = structuredClone(items());
    const r = await send(
      "PATCH",
      `${s.v4}/PurchaseOrderSet('${orders()[0].PurchaseOrderId}')`,
      { Supplier: "mine" },
    );
    assert.equal(r.status, 204);
    config({ "PurchaseOrderSet.Status": ["Approved"] });
    assert.equal(
      await reload(),
      [
        `${path.join(dir, "config.json")}: mock rules changed`,
        "  PurchaseOrderSet: has your changes, kept (restart to regenerate it)",
      ].join("\n"),
    );
    // Its items' generation didn't change: they aren't picked again from the orders
    assert.deepEqual(items(), itemsBefore);
  });

  it("a write that was rolled back doesn't count as a write", async () => {
    // A changeset whose second request fails: its first, done, is undone
    const item = items()[0];
    const key = `PurchaseOrderId='${item.PurchaseOrderId}',ItemPosition='${item.ItemPosition}'`;
    const r = await batch(s.v4, [
      [
        {
          method: "PATCH",
          url: `PurchaseOrderItemSet(${key})`,
          body: { Description: "mine" },
        },
        {
          method: "PATCH",
          url: `PurchaseOrderItemSet(${key})`,
          body: { Quantity: "lots" },
        },
      ],
    ]);
    assert.equal(r.status, 200);
    assert.equal(batchResponses(r.text)[0].status, 400);
    assert.notEqual(items()[0].Description, "mine");
    config({ Currency: "EUR" });
    assert.match(await reload(), /PurchaseOrderItemSet: regenerated/);
  });

  it("keeps a set whose keys would change under rows that point at them", async () => {
    const before = structuredClone(orders());
    const item = items()[0];
    await send(
      "PATCH",
      `${s.v4}/PurchaseOrderItemSet(PurchaseOrderId='${item.PurchaseOrderId}',ItemPosition='${item.ItemPosition}')`,
      { Description: "mine" },
    );
    config({ "PurchaseOrderSet.PurchaseOrderId": "46########" });
    assert.equal(
      await reload(),
      [
        `${path.join(dir, "config.json")}: mock rules changed`,
        "  PurchaseOrderSet: kept, PurchaseOrderItemSet refers to it and has your changes (restart to regenerate it)",
        // Its items hold the orders' keys: theirs would change too
        "  PurchaseOrderItemSet: has your changes, kept (restart to regenerate it)",
      ].join("\n"),
    );
    assert.deepEqual(orders(), before);
  });

  it("regenerates the rows that point at a set with them, when nothing was written", async () => {
    config({ "PurchaseOrderSet.PurchaseOrderId": "46########" });
    assert.match(await reload(), /PurchaseOrderSet: regenerated/);
    const keys = new Set(orders().map((o) => o.PurchaseOrderId));
    assert.ok([...keys].every((k) => String(k).startsWith("46")));
    // Every item still has its order
    assert.ok(items().every((i) => keys.has(i.PurchaseOrderId)));
  });

  it("logs a mistake with its fix, and keeps the rows", async () => {
    const before = structuredClone(orders());
    config({ "PurchaseOrderSet.Staus": ["Open"] });
    assert.equal(
      await reload(),
      [
        `${path.join(dir, "config.json")}: a mock rule that doesn't fit the model:`,
        '  mock "PurchaseOrderSet.Staus": PurchaseOrderSet has no property Staus. Did you mean "Status"?',
        "  The rules and rows are as they were: fix it and save again",
      ].join("\n"),
    );
    assert.deepEqual(orders(), before);
    fs.writeFileSync(path.join(dir, "config.json"), "{ not json");
    assert.match(await reload(), /The rules and rows are as they were/);
  });

  it("a regenerated set's delta links are gone, the others' still work", async () => {
    const tracked = async (set: string) =>
      (await get(`${s.v4}/${set}`, { prefer: "odata.track-changes" })).body[
        "@odata.deltaLink"
      ] as string;
    const orderLink = await tracked("PurchaseOrderSet");
    const itemLink = await tracked("PurchaseOrderItemSet");
    config({ "PurchaseOrderSet.Status": ["Approved"] });
    await reload();
    assert.equal((await get(s.base + orderLink)).status, 410);
    assert.equal((await get(s.base + itemLink)).status, 200);
  });

  it("follows a file config.json extends, and one written after the start", async () => {
    // Written after the start: seen by the watch on the model's folder
    const shared = path.join(dir, "shared.json");
    fs.writeFileSync(shared, JSON.stringify({ mock: {} }));
    fs.writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({ extends: "./shared.json" }),
    );
    const until = async (done: () => boolean, again = () => {}) => {
      for (let i = 0; i < 100 && !done(); i++) {
        if (i % 10 === 9) again();
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(done());
    };
    logged = [];
    // On macOS a watch misses what's written just after it starts, as a test does and an
    // editor doesn't: saved again until it's seen
    const save = () =>
      fs.writeFileSync(
        shared,
        JSON.stringify({ mock: { "PurchaseOrderSet.Status": ["Approved"] } }),
      );
    save();
    await until(() => orders().every((o) => o.Status === "Approved"), save);
    await until(() =>
      logged.some((l) => l.includes("PurchaseOrderSet: regenerated")),
    );
  });
});

describe("live rules: off, or with persistence", () => {
  it("is off without watchRules", async () => {
    const off = createApp({ modelDir: PO_MODEL, mockRows: 5, log: () => {} });
    try {
      assert.equal(off.reloadRules, undefined);
    } finally {
      await off.close();
    }
  });

  // OperationsV2 has an action, ApprovePurchaseOrder, on a generated set
  const OPS = path.join(import.meta.dirname, "fixtures", "OperationsV2");
  const APPROVE = "PurchaseOrderSet('4500000001')/ZPO_SRV.ApprovePurchaseOrder";
  const serve = async (options: Parameters<typeof start>[1]) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "live-ops-"));
    fs.cpSync(OPS, dir, { recursive: true });
    const logged: string[] = [];
    const s = await start(dir, {
      watchRules: true,
      log: (m) => logged.push(m),
      ...options,
    });
    const config = (cfg: object) =>
      fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify(cfg));
    const reload = async () => {
      logged.length = 0;
      await s.reloadRules!();
      return logged.join("\n");
    };
    return { s, dir, config, reload };
  };

  it("applies changed operation rules from the next call on, and keeps a mistake out", async () => {
    const { s, dir, config, reload } = await serve({ mockRows: 5 });
    try {
      const own = path.join(dir, "config.json");
      config({
        operations: { ApprovePurchaseOrder: { set: { Status: "Approved" } } },
      });
      assert.equal(await reload(), `${own}: operation rules changed`);
      assert.equal(
        (await send("POST", `${s.v4}/${APPROVE}`, {})).body.Status,
        "Approved",
      );
      // Saved again unchanged: nothing to say
      config({
        operations: { ApprovePurchaseOrder: { set: { Status: "Approved" } } },
      });
      assert.equal(await reload(), "");
      // A mistake: the rule it had stays
      config({
        operations: { ApprovePurchaseOrder: { set: { Colour: "Red" } } },
      });
      assert.match(
        await reload(),
        /set: PurchaseOrder has no property Colour\n {2}The rules and rows are as they were/,
      );
      const r = await send(
        "POST",
        `${s.v4}/PurchaseOrderSet('4500000002')/ZPO_SRV.ApprovePurchaseOrder`,
        {},
      );
      assert.equal(r.body.Status, "Approved");
    } finally {
      await s.close();
    }
  });

  it("applies operation rules with persistence, without generating rows again", async () => {
    const { s, config, reload } = await serve({
      mockRows: 5,
      persist: ":memory:",
    });
    try {
      const before = structuredClone(s.store.rows("PurchaseOrderSet"));
      config({
        operations: {
          ApprovePurchaseOrder: { message: { success: "Approved" } },
        },
        mock: { "PurchaseOrderSet.Status": ["Closed"] },
      });
      assert.match(await reload(), /operation rules changed$/);
      assert.deepEqual(s.store.rows("PurchaseOrderSet"), before);
      const r = await send("POST", `${s.v4}/${APPROVE}`, {});
      assert.equal(
        JSON.parse(r.headers.get("sap-messages")!)[0].message,
        "Approved",
      );
    } finally {
      await s.close();
    }
  });
});
