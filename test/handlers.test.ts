// Operation handlers: a model folder's handlers.js runs an action or function (see
// handlers.ts). Each test writes one next to a copy of a fixture.

import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../lib/app.ts";
import { setHandlerTimeout } from "../lib/handlers.ts";
import {
  start,
  get,
  send,
  batch,
  batchResponses,
  type TestServer,
} from "./helpers.ts";

const FIXTURES = path.join(import.meta.dirname, "fixtures");
const OPS = path.join(FIXTURES, "OperationsV2");

// A copy of a fixture's model in a temporary folder, with files written into it
// ({ "handlers.js": "..." }, { "config.json": "..." })
function modelWith(fixture: string, files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "handlers-"));
  fs.cpSync(fixture, dir, { recursive: true });
  for (const [name, text] of Object.entries(files))
    fs.writeFileSync(path.join(dir, name), text);
  return dir;
}

const APPROVE_V2 = "ApprovePurchaseOrder?PurchaseOrderId='4500000001'";
const APPROVE_V4 =
  "PurchaseOrderSet('4500000001')/ZPO_SRV.ApprovePurchaseOrder";
const ORDER = "PurchaseOrderSet('4500000001')";

describe("operation handlers: running", () => {
  let s: TestServer | undefined;
  afterEach(async () => {
    await s?.close();
    s = undefined;
    setHandlerTimeout(10_000);
  });
  const serve = async (handlers: string, config?: object) => {
    s = await start(
      modelWith(OPS, {
        "handlers.js": handlers,
        ...(config && { "config.json": JSON.stringify(config) }),
      }),
    );
    return s;
  };

  it("runs the same handler on V2 and V4, with the entity and its parameters", async () => {
    const t = await serve(`export default { operations: {
      ApprovePurchaseOrder({ operation, entity, params, fail }) {
        // A V2 import's key parameter names the entity: it isn't a parameter
        if (Object.keys(params).length) fail(500, "params: " + Object.keys(params));
        if (operation !== "ApprovePurchaseOrder" || entity.Status !== "Open")
          fail(500, "input: " + operation + " " + entity.Status);
      },
      GetStatusText: ({ params }) => "Status is " + params.Status,
    } };`);
    const v2 = await send("POST", `${t.v2}/${APPROVE_V2}`);
    assert.equal(v2.status, 200, JSON.stringify(v2.body));
    const v4 = await send("POST", `${t.v4}/${APPROVE_V4}`, {});
    assert.equal(v4.status, 200, JSON.stringify(v4.body));
    // Nothing returned: the answer it has without a handler, the entity
    assert.equal(v4.body.PurchaseOrderId, "4500000001");
    assert.deepEqual((await get(`${t.v2}/GetStatusText?Status='Open'`)).body, {
      d: { GetStatusText: "Status is Open" },
    });
    assert.equal(
      (await get(`${t.v4}/GetStatusText(Status='Open')`)).body.value,
      "Status is Open",
    );
  });

  it("answers fail's status and message, after the rule, and undoes the rule's change", async () => {
    const t = await serve(
      `export default { operations: {
        ApprovePurchaseOrder({ entity, fail }) {
          // The rule has set it
          if (entity.Status === "Approved") fail(409, "Already approved");
        },
      } };`,
      { operations: { ApprovePurchaseOrder: { set: { Status: "Approved" } } } },
    );
    const v4 = await send("POST", `${t.v4}/${APPROVE_V4}`, {});
    assert.equal(v4.status, 409);
    assert.equal(v4.body.error.message, "Already approved");
    const v2 = await send("POST", `${t.v2}/${APPROVE_V2}`);
    assert.equal(v2.status, 409);
    assert.equal(v2.body.error.message.value, "Already approved");
    assert.equal((await get(`${t.v4}/${ORDER}`)).body.Status, "Open");
  });

  it("undoes the changes of a handler that fails after an await, and answers 500", async () => {
    const t = await serve(
      `export default { operations: {
        async ApprovePurchaseOrder() {
          await new Promise((resolve) => setTimeout(resolve, 10));
          throw new Error("Something broke");
        },
      } };`,
      { operations: { ApprovePurchaseOrder: { set: { Status: "Approved" } } } },
    );
    const r = await send("POST", `${t.v4}/${APPROVE_V4}`, {});
    assert.equal(r.status, 500);
    assert.equal(r.body.error.message, "Something broke");
    assert.equal((await get(`${t.v4}/${ORDER}`)).body.Status, "Open");
  });

  it("answers with the entities, the value or the complex value it returns", async () => {
    const t = await serve(`export default { operations: {
      ApprovePurchaseOrder: () => ({ PurchaseOrderId: "4500000002" }),
      GetOpenOrders: () => [{ PurchaseOrderId: "4500000002" }],
      GetTotals: () => ({ Count: 2, Amount: "1650.50" }),
    } };`);
    // Another entity of the set than the one it's called on
    const order = await send("POST", `${t.v4}/${APPROVE_V4}`, {});
    assert.equal(order.body.PurchaseOrderId, "4500000002");
    const open = await get(`${t.v4}/GetOpenOrders()?$select=PurchaseOrderId`);
    assert.deepEqual(
      open.body.value.map(
        (o: { PurchaseOrderId: string }) => o.PurchaseOrderId,
      ),
      ["4500000002"],
    );
    const totals = (await get(`${t.v2}/GetTotals`)).body.d.GetTotals;
    assert.equal(totals.Count, 2);
    assert.equal(totals.Amount, "1650.50");
  });

  it("answers 500, saying what's wrong, when it returns what the operation can't", async () => {
    const t = await serve(`export default { operations: {
      ApprovePurchaseOrder: () => ({ PurchaseOrderId: "nope" }),
      GetOpenOrders: () => ({ PurchaseOrderId: "4500000002" }),
      GetStatusText: () => 5,
      ReleaseAll: () => "done",
    } };`);
    const message = async (r: Promise<{ status: number; body: any }>) => {
      const { status, body } = await r;
      assert.equal(status, 500);
      return body.error.message as string;
    };
    assert.match(
      await message(send("POST", `${t.v4}/${APPROVE_V4}`, {})),
      /handler returned a PurchaseOrder that PurchaseOrderSet doesn't hold/,
    );
    assert.match(
      await message(get(`${t.v4}/GetOpenOrders()`)),
      /handler returned no list, but GetOpenOrders returns a collection/,
    );
    assert.match(
      await message(get(`${t.v4}/GetStatusText(Status='x')`)),
      /handler returned a value that doesn't fit its return type/,
    );
    assert.match(
      await message(send("POST", `${t.v4}/ReleaseAll`, {})),
      /handler returned a value, but ReleaseAll returns nothing/,
    );
  });

  it("gives it a copy of the entity: changing it changes no data", async () => {
    const t = await serve(`export default { operations: {
      ApprovePurchaseOrder({ entity }) { entity.Status = "Changed"; },
    } };`);
    assert.equal((await send("POST", `${t.v4}/${APPROVE_V4}`, {})).status, 200);
    assert.equal((await get(`${t.v4}/${ORDER}`)).body.Status, "Open");
  });

  it("answers 504 when it doesn't finish in time, and undoes the rule's change", async () => {
    setHandlerTimeout(50);
    const t = await serve(
      `export default { operations: {
        ApprovePurchaseOrder: () => new Promise((resolve) => setTimeout(resolve, 1000)),
      } };`,
      { operations: { ApprovePurchaseOrder: { set: { Status: "Approved" } } } },
    );
    const r = await send("POST", `${t.v4}/${APPROVE_V4}`, {});
    assert.equal(r.status, 504);
    assert.match(r.body.error.message, /didn't finish in 0.05 s/);
    assert.equal((await get(`${t.v4}/${ORDER}`)).body.Status, "Open");
  });
});

describe("operation handlers: loading", () => {
  // The app's ready promise: rejected with the mistake in the handlers file
  const load = (fixture: string, files: Record<string, string>) => {
    const logs: string[] = [];
    const built = createApp({
      modelDir: modelWith(fixture, files),
      v2Path: "/v2",
      v4Path: "/v4",
      log: (line) => logs.push(line),
    });
    return { ready: built.ready, logs };
  };

  it("logs the file and its operations", async () => {
    const { ready, logs } = load(OPS, {
      "handlers.mjs": `export default { operations: { ReleaseAll() {}, GetTotals() {} } };`,
    });
    await ready;
    assert.ok(
      logs.includes("  handlers.mjs: 2 operations (ReleaseAll, GetTotals)"),
      logs.join("\n"),
    );
  });

  it("stops the start for a name the model has no operation of, with a suggestion", async () => {
    await assert.rejects(
      load(OPS, {
        "handlers.js": `export default { operations: { ApprovePurchaseOrdr() {} } };`,
      }).ready,
      /handlers\.js: operations\.ApprovePurchaseOrdr: the model has no operation of that name\. Did you mean "ApprovePurchaseOrder"\?/,
    );
  });

  it("stops the start for a draft action, which the server runs itself", async () => {
    await assert.rejects(
      load(path.join(FIXTURES, "DraftSrv"), {
        "handlers.js": `export default { operations: { draftEdit() {} } };`,
      }).ready,
      /operations\.draftEdit is a draft action, which the server runs itself/,
    );
  });

  it("stops the start for a file it can't use", async () => {
    await assert.rejects(
      load(OPS, {
        "handlers.js": `export default { operations: { ReleaseAll: 5 } };`,
      }).ready,
      /operations\.ReleaseAll isn't a function/,
    );
    await assert.rejects(
      load(OPS, { "handlers.js": `export default {};` }).ready,
      /handlers\.js: has no operations/,
    );
    await assert.rejects(
      load(OPS, { "handlers.js": `export default { operations: {` }).ready,
      /handlers\.js: /,
    );
    await assert.rejects(
      load(OPS, { "handlers.js": "", "handlers.mjs": "" }).ready,
      /has both handlers\.js and handlers\.mjs: keep one of them/,
    );
  });
});

describe("operation handlers: the data", () => {
  let s: TestServer | undefined;
  let logs: string[] = [];
  afterEach(async () => {
    await s?.close();
    s = undefined;
    logs = [];
    setHandlerTimeout(10_000);
  });
  const serve = async (handlers: string) => {
    s = await start(modelWith(OPS, { "handlers.js": handlers }), {
      log: (line) => logs.push(line),
    });
    return s;
  };
  const ids = (body: { value: { PurchaseOrderId: string }[] }) =>
    body.value.map((o) => o.PurchaseOrderId);

  it("reads entities by key, all of them, or those a test keeps, as copies", async () => {
    const t = await serve(`export default { operations: {
      GetOpenOrders({ db, fail }) {
        const one = db.PurchaseOrderSet.find("4500000001");
        const same = db.PurchaseOrderSet.find({ PurchaseOrderId: "4500000001" });
        if (one.Status !== "Open" || same.Status !== "Open") fail(500, "find");
        if (db.PurchaseOrderSet.find("nope") !== undefined) fail(500, "find nope");
        if (db.PurchaseOrderSet.all().length !== 2) fail(500, "all");
        one.Status = "Changed";
        return db.PurchaseOrderSet.where((o) => o.Status === "Open");
      },
    } };`);
    const r = await get(`${t.v4}/GetOpenOrders()`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(ids(r.body), ["4500000001"]);
  });

  it("inserts, updates and removes, as OData requests do, and answers with them", async () => {
    const t = await serve(`export default { operations: {
      ApprovePurchaseOrder({ entity, db }) {
        db.PurchaseOrderSet.update(entity, { Status: "Approved" });
        // No key: the number after the highest, as a create's
        const copy = db.PurchaseOrderSet.insert({ Status: "Copy", Amount: "1.00" });
        db.PurchaseOrderSet.remove("4500000002");
        return copy;
      },
    } };`);
    const r = await send("POST", `${t.v4}/${APPROVE_V4}`, {});
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.PurchaseOrderId, "4500000003");
    assert.equal(r.body.Status, "Copy");
    const all = (await get(`${t.v4}/PurchaseOrderSet?$orderby=PurchaseOrderId`))
      .body;
    assert.deepEqual(ids(all), ["4500000001", "4500000003"]);
    assert.equal(all.value[0].Status, "Approved");
  });

  it("undoes its changes when the handler fails", async () => {
    const t = await serve(`export default { operations: {
      ApprovePurchaseOrder({ entity, db, fail }) {
        db.PurchaseOrderSet.update(entity, { Status: "Approved" });
        db.PurchaseOrderSet.insert({ Status: "Copy" });
        fail(409, "No");
      },
    } };`);
    assert.equal((await send("POST", `${t.v4}/${APPROVE_V4}`, {})).status, 409);
    const all = (await get(`${t.v4}/PurchaseOrderSet`)).body;
    assert.deepEqual(ids(all), ["4500000001", "4500000002"]);
    assert.equal(all.value[0].Status, "Open");
  });

  it("answers a refused write with its own status, as an OData request gets it", async () => {
    const t = await serve(`export default { operations: {
      ApprovePurchaseOrder: ({ db }) => { db.PurchaseOrderSet.insert({ PurchaseOrderId: "4500000002" }); },
      GetOpenOrders: ({ db }) => { db.PurchaseOrderSet.update("nope", { Status: "x" }); },
      GetTotals: ({ db }) => { db.PurchaseOrderSet.insert({ Amount: "much" }); },
    } };`);
    assert.equal((await send("POST", `${t.v4}/${APPROVE_V4}`, {})).status, 409);
    assert.equal((await get(`${t.v4}/GetOpenOrders()`)).status, 404);
    assert.equal((await get(`${t.v4}/GetTotals()`)).status, 400);
  });

  it("names an entity set that isn't there, with the closest one", async () => {
    const t = await serve(`export default { operations: {
      ReleaseAll: ({ db }) => { db.PurchaseOrderSett.all(); },
    } };`);
    const r = await send("POST", `${t.v4}/ReleaseAll`, {});
    assert.equal(r.status, 500);
    assert.match(
      r.body.error.message,
      /db\.PurchaseOrderSett: the model has no entity set of that name\. Did you mean "PurchaseOrderSet"\?/,
    );
  });

  it("saves its changes with --persist, as any write's", async () => {
    const dir = modelWith(OPS, {
      "handlers.js": `export default { operations: {
        ApprovePurchaseOrder({ entity, db }) {
          db.PurchaseOrderSet.update(entity, { Status: "Approved" });
        },
      } };`,
    });
    const persist = path.join(dir, "state.db");
    s = await start(dir, { persist });
    assert.equal((await send("POST", `${s.v4}/${APPROVE_V4}`, {})).status, 200);
    await s.close();
    s = await start(dir, { persist });
    assert.equal((await get(`${s.v4}/${ORDER}`)).body.Status, "Approved");
  });

  it("refuses a write after its request has answered, and logs it", async () => {
    setHandlerTimeout(50);
    const t = await serve(`export default { operations: {
      async ApprovePurchaseOrder({ entity, db }) {
        await new Promise((resolve) => setTimeout(resolve, 150));
        db.PurchaseOrderSet.update(entity, { Status: "Late" });
      },
    } };`);
    assert.equal((await send("POST", `${t.v4}/${APPROVE_V4}`, {})).status, 504);
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal((await get(`${t.v4}/${ORDER}`)).body.Status, "Open");
    assert.ok(
      logs.some((line) =>
        /ApprovePurchaseOrder's handler, after its request answered: db\.PurchaseOrderSet\.update: the request has already answered/.test(
          line,
        ),
      ),
      logs.join("\n"),
    );
  });
});

describe("operation handlers: in a $batch changeset", () => {
  let s: TestServer | undefined;
  afterEach(async () => {
    await s?.close();
    s = undefined;
  });

  it("succeeds or fails with the whole changeset, after an await", async () => {
    const t = (s = await start(
      modelWith(OPS, {
        "handlers.js": `export default { operations: {
          async ApprovePurchaseOrder({ entity, db, fail }) {
            await new Promise((resolve) => setTimeout(resolve, 10));
            db.PurchaseOrderSet.update(entity, { Status: "Approved" });
            // The changeset's PATCH before it decides
            if (db.PurchaseOrderSet.find("4500000002").Status === "Fail")
              fail(409, "Not now");
          },
        } };`,
      }),
    ));
    const changeset = (status: string) => [
      {
        method: "PATCH",
        url: "PurchaseOrderSet('4500000002')",
        body: { Status: status },
      },
      { method: "POST", url: APPROVE_V4, body: {} },
    ];
    const statuses = async () =>
      (
        await get(`${t.v4}/PurchaseOrderSet?$orderby=PurchaseOrderId`)
      ).body.value.map((o: { Status: string }) => o.Status);

    // Failing: one error for the changeset, and nothing of it kept, the PATCH before the
    // handler included
    const failed = batchResponses(
      (await batch(t.v4, [changeset("Fail")])).text,
    );
    assert.equal(failed.length, 1);
    assert.equal(failed[0].status, 409);
    assert.deepEqual(await statuses(), ["Open", "Approved"]);

    // Succeeding: both kept (a V4 PATCH answers 204, with no body)
    const done = batchResponses(
      (await batch(t.v4, [changeset("Changed")])).text,
    );
    assert.deepEqual(
      done.map((r) => r.status),
      [204, 200],
    );
    assert.deepEqual(await statuses(), ["Approved", "Changed"]);
  });
});
