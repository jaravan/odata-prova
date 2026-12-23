import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { start, get, send, batch, batchResponses } from "./helpers.ts";

const GATEWAY_OPS = path.join(import.meta.dirname, "fixtures", "OperationsV2");
const APPROVE_V2 = "ApprovePurchaseOrder?PurchaseOrderId='4500000001'";
const ORDER = "PurchaseOrderSet('4500000001')";

// A rule's fail: the call answers an error instead of running
describe("config.json rules: an operation that fails", () => {
  // A copy of the V2 fixture with the given config.json (and handlers.js), removed after the
  // tests
  const dirs: string[] = [];
  function modelWith(config: object, handlers?: string) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fail-"));
    dirs.push(dir);
    fs.cpSync(GATEWAY_OPS, dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify(config));
    if (handlers) fs.writeFileSync(path.join(dir, "handlers.js"), handlers);
    return dir;
  }
  after(() =>
    dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })),
  );

  it("answers the status on every call, running neither the rule's set nor the handler", async () => {
    const ran = globalThis as { approvals?: number };
    ran.approvals = 0;
    const s = await start(
      modelWith(
        {
          operations: {
            ApprovePurchaseOrder: {
              set: { Status: "Approved" },
              fail: { status: 503 },
            },
          },
        },
        `export default { operations: {
          ApprovePurchaseOrder() { globalThis.approvals++; },
        } };`,
      ),
    );
    try {
      for (let i = 0; i < 2; i++) {
        const v2 = await send("POST", `${s.v2}/${APPROVE_V2}`);
        assert.equal(v2.status, 503);
        assert.equal(
          v2.body.error.message.value,
          "ApprovePurchaseOrder failed, as its rule in config.json says",
        );
      }
      const v4 = await send(
        "POST",
        `${s.v4}/${ORDER}/ZPO_SRV.ApprovePurchaseOrder`,
      );
      assert.equal(v4.status, 503);
      assert.equal(
        v4.body.error.message,
        "ApprovePurchaseOrder failed, as its rule in config.json says",
      );
      assert.equal(ran.approvals, 0);
      assert.notEqual((await get(`${s.v4}/${ORDER}`)).body.Status, "Approved");
    } finally {
      await s.close();
      delete ran.approvals;
    }
  });

  it("with every, fails every nth call, counted on V2 and V4 together", async () => {
    const s = await start(
      modelWith({
        operations: {
          GetStatusText: {
            fail: { status: 500, message: "Backend down", every: 3 },
          },
        },
      }),
    );
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 6; i++) {
        const res = await get(
          i % 2
            ? `${s.v4}/GetStatusText(Status='Open')`
            : `${s.v2}/GetStatusText?Status='Open'`,
        );
        statuses.push(res.status);
        if (res.status === 500)
          assert.equal(
            i % 2 ? res.body.error.message : res.body.error.message.value,
            "Backend down",
          );
      }
      assert.deepEqual(statuses, [200, 200, 500, 200, 200, 500]);
    } finally {
      await s.close();
    }
  });

  it("waits for the rule's delay, and fails the changeset it's in", async () => {
    const s = await start(
      modelWith({
        operations: {
          ApprovePurchaseOrder: { fail: { status: 409 }, delay: 300 },
        },
      }),
    );
    try {
      const started = Date.now();
      const res = await send("POST", `${s.v2}/${APPROVE_V2}`);
      assert.equal(res.status, 409);
      assert.ok(Date.now() - started >= 290);
      const answer = await batch(s.v2, [
        [
          { method: "MERGE", url: ORDER, body: { Status: "Changed" } },
          { method: "POST", url: APPROVE_V2 },
        ],
      ]);
      assert.equal(batchResponses(answer.text).at(-1)?.status, 409);
      assert.notEqual((await get(`${s.v4}/${ORDER}`)).body.Status, "Changed");
    } finally {
      await s.close();
    }
  });

  it("a fail that isn't one is a startup error, saying what's wrong", async () => {
    const fails = (fail: unknown, error: RegExp) =>
      assert.rejects(
        start(modelWith({ operations: { GetTotals: { fail } } })),
        error,
      );
    await fails(
      503,
      /operations\.GetTotals\.fail: a fail is \{ "status": 503, "message": "\.\.\.", "every": 3 \}, with a status from 400 to 599/,
    );
    await fails(
      { status: 503, often: 2 },
      /operations\.GetTotals\.fail\.often: a fail is \{/,
    );
    for (const status of [undefined, 302, 600, "503"])
      await fails(
        { status },
        /operations\.GetTotals\.fail\.status: a status is a number from 400 to 599/,
      );
    await fails(
      { status: 503, message: "" },
      /operations\.GetTotals\.fail\.message: a message is a text/,
    );
    for (const every of [0, 1.5, "3"])
      await fails(
        { status: 503, every },
        /operations\.GetTotals\.fail\.every: every is a whole number of calls, from 1/,
      );
  });
});
