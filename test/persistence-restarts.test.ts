// Restarts, against every backend (see persistence-helpers.ts): writes are kept, generated
// rows are saved once and regenerated only when the mock rules change and no write holds them,
// and requests queued on a slow backend are all saved, in order.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { start, get, send, ORDER, PO_MODEL } from "./helpers.ts";
import { createApp } from "../lib/app.ts";
import { everything, shapeOf } from "../lib/persistence.ts";
import type { Persistence } from "../lib/persistence.ts";
import { FIXTURES, BACKENDS, serve } from "./persistence-helpers.ts";

for (const backend of BACKENDS) {
  describe(`persistence (${backend.name}): restarts`, () => {
    it("a restart keeps the writes, and further writes are saved on top", async () => {
      const { db, reopen, done } = backend.open();
      const first = await start(PO_MODEL, { persistence: db });
      await first.ready;
      await send("POST", `${first.v4}/PurchaseOrderSet`, {
        ...ORDER,
        PurchaseOrderId: "R1",
      });
      await first.close();

      const again = reopen();
      const second = await start(PO_MODEL, { persistence: again });
      try {
        await second.ready;
        assert.equal(
          (await get(`${second.v4}/PurchaseOrderSet('R1')`)).status,
          200,
        );
        await send("PATCH", `${second.v4}/PurchaseOrderSet('R1')`, {
          Status: "Again",
        });
        assert.equal(
          (await again.state()).PurchaseOrderSet.find(
            (o) => o.PurchaseOrderId === "R1",
          )?.Status,
          "Again",
        );
      } finally {
        await second.close();
        done();
      }
    });

    it("generated rows are saved at the first start, and loaded, not generated again, after", async () => {
      const { db, reopen, emptySet, done } = backend.open();
      const dir = path.join(FIXTURES, "SapAnnotationsV2"); // no data files
      const app = (persistence: Persistence) =>
        createApp({
          modelDir: dir,
          v4Path: "/v4",
          log: () => {},
          mockRows: 5,
          persistence,
        });
      try {
        const first = app(db);
        await first.ready;
        const generated = first.store.generated;
        assert.ok(generated.length > 0, "a set without a data file");
        for (const set of generated)
          assert.equal(
            (await db.state())[set].length,
            first.store.rows(set).length,
          );
        await first.close();
        // Generating is deterministic, so the same rows again prove nothing: empty one set in
        // what was saved, and the second start has to come up with it empty
        const [emptied, ...kept] = generated;
        await emptySet(emptied);
        const second = app(reopen());
        await second.ready;
        await second.close();
        assert.deepEqual(second.store.rows(emptied), []);
        for (const set of kept)
          assert.deepEqual(second.store.rows(set), first.store.rows(set));
      } finally {
        done();
      }
    });

    // PO_MODEL's metadata without its data files, so its orders and items are generated, and
    // a config.json with these mock rules
    const generatedPo = () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rules-"));
      fs.copyFileSync(
        path.join(PO_MODEL, "metadata.xml"),
        path.join(dir, "metadata.xml"),
      );
      return {
        dir,
        rules: (mock: Record<string, unknown>) =>
          fs.writeFileSync(
            path.join(dir, "config.json"),
            JSON.stringify({ mock }),
          ),
      };
    };
    // A start on what persistence saved: its app, closed, and what it logged
    const startOn = async (dir: string, persistence: Persistence) => {
      const logged: string[] = [];
      const app = createApp({
        modelDir: dir,
        v4Path: "/v4",
        log: (m) => logged.push(m),
        mockRows: 5,
        persistence,
      });
      await app.ready;
      await app.close();
      const at = logged.findIndex((l) => l.startsWith("The mock rules"));
      return { app, notes: at === -1 ? [] : logged.slice(at) };
    };

    it("changed mock rules: the generated sets without writes are regenerated, the others kept", async () => {
      const { db, reopen, done } = backend.open();
      const { dir, rules } = generatedPo();
      try {
        const first = await start(dir, { persistence: db, mockRows: 5 });
        await first.ready;
        const item = first.store.rows("PurchaseOrderItemSet")[0];
        const r = await send(
          "PATCH",
          `${first.v4}/PurchaseOrderItemSet(PurchaseOrderId='${item.PurchaseOrderId}',ItemPosition='${item.ItemPosition}')`,
          { Description: "mine" },
        );
        assert.equal(r.status, 204);
        await first.close();

        rules({ Currency: "EUR" });
        const second = await startOn(dir, reopen());
        assert.deepEqual(second.notes, [
          "The mock rules or the generator changed since the state was saved:",
          "  PurchaseOrderSet: regenerated",
          "  PurchaseOrderItemSet: has your changes, kept (--persist-reset to regenerate it)",
        ]);
        const orders = second.app.store.rows("PurchaseOrderSet");
        assert.ok(orders.every((o) => o.Currency === "EUR"));
        // Saved, and the start after has nothing more to do or say
        const third = await startOn(dir, reopen());
        assert.deepEqual(third.notes, []);
        assert.deepEqual(third.app.store.rows("PurchaseOrderSet"), orders);
        assert.ok(
          third.app.store
            .rows("PurchaseOrderItemSet")
            .some((i) => i.Description === "mine"),
        );
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        done();
      }
    });

    it("a write to a set: the next start regenerates nothing, not the rows that point at it either", async () => {
      const { db, reopen, done } = backend.open();
      const { dir } = generatedPo();
      try {
        const first = await start(dir, { persistence: db, mockRows: 5 });
        await first.ready;
        const order = first.store.rows("PurchaseOrderSet")[0];
        await send(
          "DELETE",
          `${first.v4}/PurchaseOrderSet('${first.store.rows("PurchaseOrderSet")[4].PurchaseOrderId}')`,
        );
        await send(
          "PATCH",
          `${first.v4}/PurchaseOrderSet('${order.PurchaseOrderId}')`,
          {
            Supplier: "mine",
          },
        );
        const items = structuredClone(first.store.rows("PurchaseOrderItemSet"));
        await first.close();
        const again = reopen();
        const second = await startOn(dir, again);
        assert.deepEqual(second.notes, []);
        assert.equal(again.commits, 0);
        assert.deepEqual(second.app.store.rows("PurchaseOrderItemSet"), items);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        done();
      }
    });

    it("unchanged mock rules: nothing regenerated, nothing saved", async () => {
      const { db, reopen, done } = backend.open();
      const { dir } = generatedPo();
      try {
        await startOn(dir, db);
        const again = reopen();
        const second = await startOn(dir, again);
        assert.deepEqual(second.notes, []);
        assert.equal(again.commits, 0);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        done();
      }
    });

    it("a set whose keys would change under rows with writes that point at them is kept", async () => {
      const { db, reopen, done } = backend.open();
      const { dir, rules } = generatedPo();
      try {
        const first = await start(dir, { persistence: db, mockRows: 5 });
        await first.ready;
        const orders = structuredClone(first.store.rows("PurchaseOrderSet"));
        const item = first.store.rows("PurchaseOrderItemSet")[0];
        await send(
          "PATCH",
          `${first.v4}/PurchaseOrderItemSet(PurchaseOrderId='${item.PurchaseOrderId}',ItemPosition='${item.ItemPosition}')`,
          { Description: "mine" },
        );
        await first.close();

        rules({ "PurchaseOrderSet.PurchaseOrderId": "46########" });
        const second = await startOn(dir, reopen());
        assert.deepEqual(second.notes, [
          "The mock rules or the generator changed since the state was saved:",
          "  PurchaseOrderSet: kept, PurchaseOrderItemSet refers to it and has your changes (--persist-reset to regenerate it)",
          "  PurchaseOrderItemSet: has your changes, kept (--persist-reset to regenerate it)",
        ]);
        assert.deepEqual(second.app.store.rows("PurchaseOrderSet"), orders);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        done();
      }
    });

    it("a state saved without fingerprints (0.20.0 and before): every set kept", async () => {
      const { db, reopen, done } = backend.open();
      const { dir, rules } = generatedPo();
      try {
        const { app } = await startOn(dir, db);
        // Saved again as 0.20.0 saved it: the shape alone
        const old = reopen();
        await old.load(app.model);
        await old.replace(
          everything(app.model, app.store.sets()),
          shapeOf(app.model),
        );
        await old.close();

        rules({ Currency: "EUR" });
        const second = await startOn(dir, reopen());
        assert.deepEqual(second.notes, []);
        assert.deepEqual(
          second.app.store.rows("PurchaseOrderSet"),
          app.store.rows("PurchaseOrderSet"),
        );
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        done();
      }
    });

    it("with an async backend, requests piling up in the queue are all saved, in order", async () => {
      const { s, step, restarted, close } = await serve(backend, PO_MODEL, 15);
      try {
        const url = `${s.v4}/PurchaseOrderSet('4500000001')`;
        const writes = ["a", "b", "c", "d"].map((v) =>
          send("PATCH", url, { Supplier: v }),
        );
        for (const w of writes) assert.equal((await w).status, 204);
        await step(200, get(url));
        await restarted();
      } finally {
        await close();
      }
    });
  });
}
