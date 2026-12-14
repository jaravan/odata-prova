import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { start, send, ORDER, ITEM, type TestServer } from "./helpers.ts";

// A create without the key, as Fiori Elements sends one when the create form doesn't show it:
// the key is generated, as the SAP service would number the entity
describe("a create without its key", () => {
  describe("on an SAP-style service (no drafts)", () => {
    let s: TestServer;
    before(async () => {
      s = await start();
    });
    after(() => s.close());

    it("counts up from the highest key, on V2 and V4", async () => {
      const v2 = await send("POST", `${s.v2}/PurchaseOrderSet`, ORDER);
      assert.equal(v2.status, 201);
      assert.equal(v2.body.d.PurchaseOrderId, "4500000006");
      const v4 = await send("POST", `${s.v4}/PurchaseOrderSet`, ORDER);
      assert.equal(v4.status, 201);
      assert.equal(v4.body.PurchaseOrderId, "4500000007");
    });

    it("and so does a null key", async () => {
      const res = await send("POST", `${s.v4}/PurchaseOrderSet`, {
        ...ORDER,
        PurchaseOrderId: null,
      });
      assert.equal(res.status, 201);
      assert.match(res.body.PurchaseOrderId, /^45000000\d\d$/);
    });

    it("gives a deep insert's items their order's key, and positions of their own", async () => {
      const res = await send("POST", `${s.v4}/PurchaseOrderSet`, {
        ...ORDER,
        Items: [ITEM, ITEM],
      });
      assert.equal(res.status, 201);
      const id = res.body.PurchaseOrderId;
      const items = await send(
        "GET",
        `${s.v4}/PurchaseOrderSet('${id}')/Items`,
      );
      const positions = items.body.value.map(
        (i: { PurchaseOrderId: string; ItemPosition: string }) => {
          assert.equal(i.PurchaseOrderId, id);
          return i.ItemPosition;
        },
      );
      assert.equal(positions.length, 2);
      assert.notEqual(positions[0], positions[1]);
      for (const p of positions) assert.match(p, /^\d{4}$/);
    });

    it("keeps a key that's given, and refuses one that's taken", async () => {
      const res = await send("POST", `${s.v4}/PurchaseOrderSet`, {
        ...ORDER,
        PurchaseOrderId: "4600000000",
      });
      assert.equal(res.body.PurchaseOrderId, "4600000000");
      const again = await send("POST", `${s.v4}/PurchaseOrderSet`, {
        ...ORDER,
        PurchaseOrderId: "4600000000",
      });
      assert.equal(again.status, 409);
    });
  });

  describe("by the key's type", () => {
    let dir: string;
    let s: TestServer;
    before(async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "keys-"));
      const type = (name: string, key: string) =>
        `<EntityType Name="${name}"><Key><PropertyRef Name="ID"/></Key><Property Name="ID" ${key} Nullable="false"/></EntityType>`;
      const types = {
        Guids: type("G", 'Type="Edm.Guid"'),
        Ints: type("I", 'Type="Edm.Int64"'),
        Longs: type("L", 'Type="Edm.String" MaxLength="40"'),
        Shorts: type("S", 'Type="Edm.String" MaxLength="1"'),
        Dates: type("D", 'Type="Edm.Date"'),
      };
      fs.writeFileSync(
        path.join(dir, "metadata.xml"),
        `<?xml version="1.0" encoding="utf-8"?><edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx"><edmx:DataServices><Schema Namespace="N" xmlns="http://docs.oasis-open.org/odata/ns/edm">${Object.values(
          types,
        ).join("")}<EntityContainer Name="C">${Object.keys(types)
          .map((set) => `<EntitySet Name="${set}" EntityType="N.${set[0]}"/>`)
          .join(
            "",
          )}</EntityContainer></Schema></edmx:DataServices></edmx:Edmx>`,
      );
      s = await start(dir);
    });
    after(async () => {
      await s.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const create = async (set: string) =>
      (await send("POST", `${s.v4}/${set}`, {})).body.ID;

    it("a GUID, for a Guid and a string long enough for one", async () => {
      const guid =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
      assert.match(await create("Guids"), guid);
      assert.match(await create("Longs"), guid);
    });

    it("the next number, for an integer", async () => {
      assert.equal(await create("Ints"), 1);
      assert.equal(await create("Ints"), 2);
    });

    it("the next number, for a shorter string, while it fits; then a 400", async () => {
      for (let n = 1; n <= 9; n++) assert.equal(await create("Shorts"), `${n}`);
      const res = await send("POST", `${s.v4}/Shorts`, {});
      assert.equal(res.status, 400);
      assert.match(res.body.error.message, /^Key property ID is required/);
    });

    it("none for another type -> 400", async () => {
      const res = await send("POST", `${s.v4}/Dates`, {});
      assert.equal(res.status, 400);
      assert.match(res.body.error.message, /^Key property ID is required/);
    });
  });
});
