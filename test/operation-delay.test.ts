import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { start, get, send, batch, batchResponses } from "./helpers.ts";

const GATEWAY_OPS = path.join(import.meta.dirname, "fixtures", "OperationsV2");
const ORDER = "PurchaseOrderId='4500000001'";

// A rule's delay: the answer waits after the request's turn in the queue
describe("config.json rules: an operation's delay", () => {
  // A copy of the V2 fixture with the given config.json, removed after the tests
  const dirs: string[] = [];
  function modelWith(config: object) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "delay-"));
    dirs.push(dir);
    fs.cpSync(GATEWAY_OPS, dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify(config));
    return dir;
  }
  after(() =>
    dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })),
  );

  it("answers that much later, and other requests run meanwhile", async () => {
    const s = await start(
      modelWith({
        operations: {
          ApprovePurchaseOrder: { set: { Status: "Approved" }, delay: 400 },
        },
      }),
    );
    try {
      const started = Date.now();
      const order: string[] = [];
      const approve = send(
        "POST",
        `${s.v2}/ApprovePurchaseOrder?${ORDER}`,
      ).then((r) => (order.push("approve"), r));
      // Sent after the approval: its turn comes second, its answer first
      await new Promise((resolve) => setTimeout(resolve, 50));
      const read = await get(`${s.v4}/PurchaseOrderSet('4500000001')`);
      order.push("read");
      assert.equal(read.body.Status, "Approved"); // the change is made before the wait
      const approved = await approve;
      assert.equal(approved.status, 200);
      assert.equal(approved.body.d.Status, "Approved");
      assert.ok(Date.now() - started >= 390);
      assert.deepEqual(order, ["read", "approve"]);
    } finally {
      await s.close();
    }
  });

  it("an error answer waits too, and its change is undone", async () => {
    const s = await start(
      modelWith({
        operations: {
          ApprovePurchaseOrder: {
            set: { Status: "Approved" },
            message: { error: "Not now" },
            delay: 300,
          },
        },
      }),
    );
    try {
      const started = Date.now();
      const failed = await send(
        "POST",
        `${s.v2}/ApprovePurchaseOrder?${ORDER}`,
      );
      assert.equal(failed.status, 400);
      assert.equal(failed.body.error.message.value, "Not now");
      assert.ok(Date.now() - started >= 290);
      const missing = await send(
        "POST",
        `${s.v2}/ApprovePurchaseOrder?PurchaseOrderId='nope'`,
      );
      assert.equal(missing.status, 404);
      const row = await get(`${s.v4}/PurchaseOrderSet('4500000001')`);
      assert.notEqual(row.body.Status, "Approved");
    } finally {
      await s.close();
    }
  });

  it("a $batch answers once its longest delay is over, not their sum", async () => {
    const s = await start(
      modelWith({
        operations: {
          GetStatusText: { delay: 300 },
          GetTotals: { delay: 600 },
        },
      }),
    );
    try {
      const started = Date.now();
      const res = await batch(s.v2, [
        { method: "GET", url: "GetStatusText?Status='Open'" },
        { method: "GET", url: "GetTotals" },
        { method: "GET", url: "PurchaseOrderSet?$top=1" },
      ]);
      const took = Date.now() - started;
      assert.deepEqual(
        batchResponses(res.text).map((r) => r.status),
        [200, 200, 200],
      );
      assert.ok(took >= 590, `took ${took} ms`);
      assert.ok(took < 900, `took ${took} ms`);
    } finally {
      await s.close();
    }
  });

  it("a delay that isn't a whole number of milliseconds up to 60 s is a startup error", async () => {
    for (const delay of [-1, 1.5, "2000", 60_001])
      await assert.rejects(
        start(modelWith({ operations: { GetTotals: { delay } } })),
        /operations\.GetTotals\.delay: a delay is a whole number of milliseconds, from 0 to 60000/,
      );
    await assert.rejects(
      start(modelWith({ operations: { GetTotals: { wait: 1 } } })),
      /operations\.GetTotals\.wait: a rule has set, message, delay and fail/,
    );
  });
});
