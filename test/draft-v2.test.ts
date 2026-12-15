// Drafts in V2: RAP's metadata, a CAP service's, short string keys, and drafts of child
// entities.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, before, after } from "node:test";
import { start, get, send, type TestServer } from "./helpers.ts";
import { parseMetadata } from "../lib/metadata.ts";
import {
  DRAFT_MODEL,
  XML,
  BOOK,
  book,
  ACTION,
  DRAFT_V2_MODEL,
  TRAVEL,
  travel,
  JSON_ACCEPT,
} from "./draft-helpers.ts";

describe("draft: V2 metadata (RAP)", () => {
  let s: TestServer;
  before(async () => (s = await start(DRAFT_V2_MODEL)));
  after(() => s.close());

  it("reads the draft annotations and resolves the draft navigations", () => {
    assert.equal(s.model.entitySets.Travel.draft?.root, true);
    assert.equal(s.model.entitySets.Booking.draft?.root, false);
    assert.deepEqual(s.model.warnings, []);
  });

  it("serves seeded rows as active entities, with SiblingEntity and DraftAdministrativeData", async () => {
    const r = await get(
      `${
        s.v2
      }/${travel()}?$expand=to_Booking,SiblingEntity,DraftAdministrativeData`,
      JSON_ACCEPT,
    );
    assert.equal(r.status, 200);
    assert.equal(r.body.d.HasDraftEntity, false);
    assert.equal(r.body.d.to_Booking.results.length, 2);
    assert.equal(r.body.d.SiblingEntity, null);
    assert.equal(r.body.d.DraftAdministrativeData, null);
  });

  it("edits, changes and activates through the function imports", async () => {
    const edit = await send(
      "POST",
      `${s.v2}/TravelEdit?TravelUUID=guid'${TRAVEL}'&IsActiveEntity=true&PreserveChanges=true`,
      undefined,
      JSON_ACCEPT,
    );
    assert.equal(edit.status, 200);
    assert.equal(edit.body.d.IsActiveEntity, false);

    assert.equal(
      (
        await send("MERGE", `${s.v2}/${travel(false)}`, {
          Description: "Trip to Walldorf and Berlin",
        })
      ).status,
      204,
    );
    const booking = await send(
      "POST",
      `${s.v2}/${travel(false)}/to_Booking`,
      { BookingID: "0003", FlightPrice: "99.000" },
      JSON_ACCEPT,
    );
    assert.equal(booking.status, 201);
    assert.equal(booking.body.d.IsActiveEntity, false);
    const draftBooking = `Booking(BookingUUID=guid'${booking.body.d.BookingUUID}',IsActiveEntity=false)`;
    const back = await get(`${s.v2}/${draftBooking}/to_Travel`, JSON_ACCEPT);
    assert.equal(back.body.d.IsActiveEntity, false); // a draft booking's travel is the draft
    const prepare = await send(
      "POST",
      `${s.v2}/BookingPrepare?BookingUUID=guid'${booking.body.d.BookingUUID}'&IsActiveEntity=false`,
      undefined,
      JSON_ACCEPT,
    );
    assert.equal(prepare.status, 200);

    const activate = await send(
      "POST",
      `${s.v2}/TravelActivate?TravelUUID=guid'${TRAVEL}'&IsActiveEntity=false`,
      undefined,
      JSON_ACCEPT,
    );
    assert.equal(activate.status, 200);
    assert.equal(activate.body.d.IsActiveEntity, true);
    const active = await get(
      `${s.v2}/${travel()}?$expand=to_Booking`,
      JSON_ACCEPT,
    );
    assert.equal(active.body.d.Description, "Trip to Walldorf and Berlin");
    assert.equal(active.body.d.to_Booking.results.length, 3);
    assert.equal(
      (await get(`${s.v2}/${travel(false)}`, JSON_ACCEPT)).status,
      404,
    );
  });

  it("creates a new travel as a draft, and the V4 service of the model edits it", async () => {
    const r = await send(
      "POST",
      `${s.v2}/Travel`,
      { Description: "New trip" },
      JSON_ACCEPT,
    );
    assert.equal(r.status, 201);
    assert.equal(r.body.d.IsActiveEntity, false);
    const id = r.body.d.TravelUUID;
    const activated = await send(
      "POST",
      `${s.v4}/Travel(TravelUUID=${id},IsActiveEntity=false)/TravelService.TravelActivate`,
      {},
    );
    assert.equal(activated.status, 200);
    assert.equal(activated.body.IsActiveEntity, true);
  });

  it("declares SiblingEntity and DraftAdministrativeData in the generated V4 metadata", async () => {
    const xml = (await get(`${s.v4}/$metadata`)).body as string;
    assert.match(
      xml,
      /<NavigationProperty Name="SiblingEntity" Type="TravelService.TravelType"\/>/,
    );
    assert.match(
      xml,
      /<NavigationProperty Name="DraftAdministrativeData" Type="TravelService.I_DraftAdministrativeDataType"\/>/,
    );
    assert.match(
      xml,
      /<NavigationPropertyBinding Path="DraftAdministrativeData" Target="I_DraftAdministrativeData"\/>/,
    );
    // Read back, as a V4 app reads it, it's the same draft service
    const v4 = parseMetadata(xml);
    for (const type of ["TravelType", "BookingType"])
      assert.deepEqual(
        Object.keys(
          v4.entityTypes[`TravelService.${type}`].draftNavigations ?? {},
        ).sort(),
        ["DraftAdministrativeData", "SiblingEntity"],
      );
    assert.deepEqual(v4.warnings, []);
  });
});

// A draft root keyed by a short string, as an SAP document number is
describe("draft: a new entity with a short string key", () => {
  let s: TestServer, dir: string;
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "draft-number-"));
    fs.writeFileSync(
      path.join(dir, "metadata.xml"),
      XML.replace(
        '<Property Name="ID" Type="Edm.Guid" Nullable="false"/>',
        '<Property Name="ID" Type="Edm.String" MaxLength="10" Nullable="false"/>',
      ).replace(
        '<Property Name="book_ID" Type="Edm.Guid"/>',
        '<Property Name="book_ID" Type="Edm.String" MaxLength="10"/>',
      ),
    );
    fs.mkdirSync(path.join(dir, "data"));
    fs.writeFileSync(
      path.join(dir, "data", "Books.csv"),
      "ID;title\n4500000059;Shirley\n4500000060;Villette\n",
    );
    s = await start(dir);
  });
  after(async () => {
    await s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("counts up from the highest key, as an SAP number range does", async () => {
    const first = await send("POST", `${s.v4}/Books`, { title: "Agnes Grey" });
    assert.equal(first.status, 201);
    assert.equal(first.body.ID, "4500000061");
    const second = await send(
      "POST",
      `${s.v2}/Books`,
      { title: "Emma" },
      JSON_ACCEPT,
    );
    assert.equal(second.status, 201);
    assert.equal(second.body.d.ID, "4500000062");
  });
});

// CAP's V4 metadata served as V2, which has no containment: DraftAdministrativeData, which
// CAP contains in each draft, gets an entity set of its own there
describe("draft: V2 of a CAP service", () => {
  let s: TestServer;
  before(async () => (s = await start(DRAFT_MODEL)));
  after(() => s.close());

  it("declares SiblingEntity, DraftAdministrativeData and its entity set in the V2 metadata", async () => {
    const xml = (await get(`${s.v2}/$metadata`)).body as string;
    assert.match(
      xml,
      /<NavigationProperty Name="SiblingEntity" Relationship="CatalogService.Books_SiblingEntity"/,
    );
    assert.match(
      xml,
      /<NavigationProperty Name="DraftAdministrativeData" Relationship="CatalogService.Books_DraftAdministrativeData"/,
    );
    assert.match(
      xml,
      /<EntitySet Name="DraftAdministrativeData" EntityType="CatalogService.DraftAdministrativeData" sap:creatable="false"/,
    );
    // The draft actions by their function imports, which Fiori Elements V2 calls
    assert.match(
      xml,
      /<PropertyValue Property="ActivationAction" String="CatalogService.EntityContainer\/draftActivate"\/>/,
    );
    assert.match(
      xml,
      /<PropertyValue Property="PreparationAction" String="CatalogService.EntityContainer\/draftPrepare_Chapters"\/>/,
    );
    // An optional parameter says so: Fiori Elements V2 takes one that doesn't as required
    assert.match(
      xml,
      /<Parameter Name="SideEffectsQualifier" Type="Edm.String" Mode="In" Nullable="true"\/>/,
    );
    // Read back, as a V2 app reads it, it's the same draft service
    const v2 = parseMetadata(xml);
    assert.equal(v2.entitySets.Books.draft?.root, true);
    for (const type of ["Books", "Chapters"])
      assert.deepEqual(
        Object.keys(
          v2.entityTypes[`CatalogService.${type}`].draftNavigations ?? {},
        ).sort(),
        ["DraftAdministrativeData", "SiblingEntity"],
      );
    assert.deepEqual(v2.warnings, []);
    const doc = await get(`${s.v2}/`, JSON_ACCEPT);
    assert.ok(doc.body.d.EntitySets.includes("DraftAdministrativeData"));
  });

  it("links a draft to its record in that set, which reads it", async () => {
    const edit = await send(
      "POST",
      `${s.v4}/${book()}/${ACTION("draftEdit")}`,
      { PreserveChanges: true },
    );
    assert.equal(edit.status, 200);
    const draft = await get(
      `${s.v2}/Books(ID=guid'${BOOK}',IsActiveEntity=false)?$expand=DraftAdministrativeData`,
      JSON_ACCEPT,
    );
    const { uri } = draft.body.d.DraftAdministrativeData.__metadata;
    assert.match(
      uri,
      /\/odata\/v2\/T\/DraftAdministrativeData\(guid'[0-9a-f-]{36}'\)$/,
    );
    const record = await get(`${s.base}${uri}`, JSON_ACCEPT);
    assert.equal(record.status, 200);
    assert.equal(record.body.d.InProcessByUser, "anonymous");
    const all = await get(`${s.v2}/DraftAdministrativeData`, JSON_ACCEPT);
    assert.equal(all.body.d.results.length, 1);
    assert.equal(
      (await send("MERGE", `${s.base}${uri}`, { InProcessByUser: "someone" }))
        .status,
      405,
    );
    // V4 has it contained, as CAP does
    assert.equal((await get(`${s.v4}/DraftAdministrativeData`)).status, 404);
  });
});

describe("a draft child, in V2", () => {
  let s: TestServer;
  before(async () => (s = await start(DRAFT_V2_MODEL)));
  after(() => s.close());

  it("stays in its draft through a PUT, and activating keeps the active one", async () => {
    await send(
      "POST",
      `${s.v2}/TravelEdit?TravelUUID=guid'${TRAVEL}'&IsActiveEntity=true&PreserveChanges=true`,
      undefined,
    );
    const list = await get(`${s.v2}/${travel(false)}/to_Booking`, JSON_ACCEPT);
    const { BookingUUID, BookingID } = list.body.d.results[0];
    const url = (active: boolean) =>
      `Booking(BookingUUID=guid'${BookingUUID}',IsActiveEntity=${active})`;
    const put = await send("PUT", `${s.v2}/${url(false)}`, { BookingID: "9" });
    assert.equal(put.status, 204);
    assert.notEqual(BookingID, "9");
    assert.equal(
      (await get(`${s.v2}/${url(false)}`, JSON_ACCEPT)).body.d.TravelUUID,
      TRAVEL,
    );
    const done = await send(
      "POST",
      `${s.v2}/TravelActivate?TravelUUID=guid'${TRAVEL}'&IsActiveEntity=false`,
      undefined,
    );
    assert.equal(done.status, 200);
    assert.equal(
      (await get(`${s.v2}/${url(true)}`, JSON_ACCEPT)).body.d.BookingID,
      "9",
    );
  });

  it("deleted while the draft is open, its active one has no draft", async () => {
    await send(
      "POST",
      `${s.v2}/TravelEdit?TravelUUID=guid'${TRAVEL}'&IsActiveEntity=true&PreserveChanges=true`,
      undefined,
    );
    const list = await get(`${s.v2}/${travel(false)}/to_Booking`, JSON_ACCEPT);
    const { BookingUUID } = list.body.d.results[0];
    const url = (active: boolean) =>
      `Booking(BookingUUID=guid'${BookingUUID}',IsActiveEntity=${active})`;
    assert.equal((await send("DELETE", `${s.v2}/${url(false)}`)).status, 204);
    assert.equal(
      (await get(`${s.v2}/${url(true)}`, JSON_ACCEPT)).body.d.HasDraftEntity,
      false,
    );
  });
});
