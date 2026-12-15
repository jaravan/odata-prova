// Every kind of write, each followed by the same check: what persistence holds is what the
// store holds, row for row. Then a restart: a new app on what was saved sees all of it. Run
// against every backend: the in-memory one the others are measured by, SQLite, and
// PostgreSQL when POSTGRES_URL names one (yarn test:postgres starts one in Docker).

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  get,
  send,
  batch,
  batchResponses,
  ORDER,
  ITEM,
  PO_MODEL,
} from "./helpers.ts";
import { FIXTURES, BACKENDS, serve } from "./persistence-helpers.ts";

for (const backend of BACKENDS) {
  describe(`persistence (${backend.name}): every kind of write is saved as the store holds it`, () => {
    it("creates, deep inserts, updates, replaces and deletes; a refused write saves nothing", async () => {
      const { s, db, step, restarted, close } = await serve(backend, PO_MODEL);
      try {
        const orders = `${s.v4}/PurchaseOrderSet`;
        await step(
          201,
          send("POST", orders, { ...ORDER, PurchaseOrderId: "P1" }),
        );
        await step(
          201,
          send("POST", orders, {
            ...ORDER,
            PurchaseOrderId: "P2",
            Items: [
              { ...ITEM, ItemPosition: "0010" },
              { ...ITEM, ItemPosition: "0020" },
            ],
          }),
        );
        await step(
          204,
          send("PATCH", `${orders}('P1')`, { Status: "Patched" }),
        );
        await step(
          204,
          send("PUT", `${orders}('P1')`, { ...ORDER, Supplier: "Put" }),
        );
        await step(
          204,
          send(
            "DELETE",
            `${s.v4}/PurchaseOrderItemSet(PurchaseOrderId='P2',ItemPosition='0010')`,
          ),
        );
        await step(204, send("DELETE", `${orders}('P1')`));
        const commits = db.commits;
        await step(400, send("PATCH", `${orders}('P2')`, { Status: null }));
        await step(200, get(`${orders}?$expand=Items`));
        assert.equal(db.commits, commits);

        const again = await restarted();
        assert.equal(
          again.store
            .rows("PurchaseOrderSet")
            .some((o) => o.PurchaseOrderId === "P1"),
          false,
        );
      } finally {
        await close();
      }
    });

    it("a V2 MERGE, and a changeset with a Content-ID reference, saved as one", async () => {
      const { s, db, step, restarted, close } = await serve(backend, PO_MODEL);
      try {
        await step(
          204,
          send("MERGE", `${s.v2}/PurchaseOrderSet('4500000001')`, {
            Status: "Merged",
          }),
        );
        const commits = db.commits;
        const r = await step(
          200,
          batch(s.v4, [
            [
              {
                method: "POST",
                url: "PurchaseOrderSet",
                body: { ...ORDER, PurchaseOrderId: "B1" },
                contentId: "1",
              },
              {
                method: "POST",
                url: "$1/Items",
                body: { ...ITEM, ItemPosition: "0001" },
              },
              {
                method: "PATCH",
                url: "PurchaseOrderSet('4500000002')",
                body: { Status: "In batch" },
              },
            ],
          ]).then((b) => ({ status: b.status, body: b.text })),
        );
        assert.deepEqual(
          batchResponses(r.body as string).map((p) => p.status),
          [201, 201, 204],
        );
        assert.equal(db.commits, commits + 1);
        await restarted();
      } finally {
        await close();
      }
    });

    it("links: @odata.bind, $ref and V2 $links on a link set", async () => {
      const { s, step, restarted, close } = await serve(
        backend,
        path.join(FIXTURES, "ManyToMany"),
      );
      try {
        await step(
          201,
          send("POST", `${s.v4}/Students`, {
            StudentId: 5,
            "Courses@odata.bind": ["Courses(10)", "Courses(20)"],
          }),
        );
        await step(
          204,
          send("POST", `${s.v4}/Students(2)/Courses/$ref`, {
            "@odata.id": "Courses(20)",
          }),
        );
        await step(204, send("DELETE", `${s.v4}/Students(1)/Courses(10)/$ref`));
        await step(
          204,
          send("DELETE", `${s.v2}/Students(2)/$links/Courses(10)`),
        );
        await step(204, send("DELETE", `${s.v4}/Students(5)`));
        await restarted();
      } finally {
        await close();
      }
    });

    it("a contained entity, created under its parent", async () => {
      const { s, step, restarted, close } = await serve(
        backend,
        path.join(FIXTURES, "Containment"),
      );
      try {
        await step(
          201,
          send("POST", `${s.v4}/People('ben')/Trips`, {
            TripId: 2,
            Name: "Lisbon",
          }),
        );
        await step(
          204,
          send("PATCH", `${s.v4}/People('ben')/Trips(2)`, { Name: "Porto" }),
        );
        const again = await restarted();
        assert.equal(
          again.store
            .rows("People-Trips")
            .find((t) => t.Person_UserName === "ben" && t.TripId === 2)?.Name,
          "Porto",
        );
      } finally {
        await close();
      }
    });

    it("drafts: new, changed, activated; edited and discarded", async () => {
      const { s, step, restarted, close } = await serve(
        backend,
        path.join(FIXTURES, "DraftSrv"),
      );
      try {
        const ACTION = (name: string) => `CatalogService.${name}`;
        const created = await step(
          201,
          send("POST", `${s.v4}/Books`, { title: "Draft" }),
        );
        const id = (created.body as { ID: string }).ID;
        const draft = `${s.v4}/Books(ID=${id},IsActiveEntity=false)`;
        await step(201, send("POST", `${draft}/chapters`, { title: "One" }));
        await step(204, send("PATCH", draft, { title: "Changed" }));
        await step(
          200,
          send("POST", `${draft}/${ACTION("draftActivate")}`, {}),
        );

        const BOOK = "b0000000-0000-4000-8000-000000000001";
        const active = `${s.v4}/Books(ID=${BOOK},IsActiveEntity=true)`;
        await step(200, send("POST", `${active}/${ACTION("draftEdit")}`, {}));
        await step(
          204,
          send("DELETE", `${s.v4}/Books(ID=${BOOK},IsActiveEntity=false)`),
        );
        const again = await restarted();
        assert.equal(again.store.rows("$DraftAdministrativeData").length, 0);
      } finally {
        await close();
      }
    });

    it("an action's rule, and the new ETag it gives", async () => {
      const { s, step, restarted, close } = await serve(
        backend,
        path.join(FIXTURES, "ETagSrv"),
      );
      try {
        const r = await step(
          200,
          send("POST", `${s.v4}/Books(2)/ETagSrv.approve`, {}),
        );
        assert.equal((r.body as { status: string }).status, "approved");
        await restarted();
      } finally {
        await close();
      }
    });

    it("a GET function whose rule changes data: a read that writes is saved too", async () => {
      // OperationsV2 with ApprovePurchaseOrder called by GET, and a rule for it
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "get-rule-"));
      try {
        const from = path.join(FIXTURES, "OperationsV2");
        fs.cpSync(from, dir, { recursive: true });
        const xml = fs.readFileSync(path.join(dir, "metadata.xml"), "utf8");
        fs.writeFileSync(
          path.join(dir, "metadata.xml"),
          xml.replace(
            /(Name="ApprovePurchaseOrder"[^>]*)m:HttpMethod="POST"/,
            '$1m:HttpMethod="GET"',
          ),
        );
        fs.writeFileSync(
          path.join(dir, "config.json"),
          JSON.stringify({
            operations: {
              ApprovePurchaseOrder: { set: { Status: "Approved" } },
            },
          }),
        );
        const { s, db, step, restarted, close } = await serve(backend, dir);
        try {
          const commits = db.commits;
          await step(
            200,
            get(`${s.v2}/ApprovePurchaseOrder?PurchaseOrderId='4500000001'`),
          );
          assert.equal(db.commits, commits + 1);
          const again = await restarted();
          assert.equal(
            again.store
              .rows("PurchaseOrderSet")
              .find((o) => o.PurchaseOrderId === "4500000001")?.Status,
            "Approved",
          );
        } finally {
          await close();
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });
}
