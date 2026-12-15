// Drafts: discarding and deleting, $batch, creating a new entity, NewAction, and drafts of
// child entities.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import {
  start,
  get,
  send,
  batch,
  batchResponses,
  type TestServer,
} from "./helpers.ts";
import {
  DRAFT_MODEL,
  XML,
  type DraftRow,
  BOOK,
  book,
  ACTION,
  LIST_FILTER,
} from "./draft-helpers.ts";

describe("draft: discard and delete (V4)", () => {
  let s: TestServer;
  before(async () => (s = await start(DRAFT_MODEL)));
  after(() => s.close());

  const edit = (preserve = true) =>
    send("POST", `${s.v4}/${book()}/${ACTION("draftEdit")}`, {
      PreserveChanges: preserve,
    });

  it("DELETE on the draft discards it, children included; the active entity is as it was", async () => {
    await edit();
    await send("PATCH", `${s.v4}/${book(false)}`, { title: "changed" });
    await send("POST", `${s.v4}/${book(false)}/chapters`, {
      title: "Draft only",
    });
    assert.equal((await send("DELETE", `${s.v4}/${book(false)}`)).status, 204);

    assert.equal((await get(`${s.v4}/${book(false)}`)).status, 404);
    assert.equal(
      (await get(`${s.v4}/Chapters?$filter=IsActiveEntity eq false`)).body.value
        .length,
      0,
    );
    const active = (await get(`${s.v4}/${book()}?$expand=chapters`)).body;
    assert.equal(active.title, "Wuthering Heights");
    assert.equal(active.HasDraftEntity, false);
    assert.equal(active.chapters.length, 2);
  });

  it("draftEdit without PreserveChanges replaces an existing draft", async () => {
    await edit();
    await send("PATCH", `${s.v4}/${book(false)}`, { title: "lost" });
    const r = await edit(false);
    assert.equal(r.status, 200);
    assert.equal(r.body.title, "Wuthering Heights");
    assert.equal(
      (await get(`${s.v4}/Books?$filter=IsActiveEntity eq false`)).body.value
        .length,
      1,
    );
  });

  it("DELETE on an active root deletes it with its draft and compositions", async () => {
    assert.equal((await send("DELETE", `${s.v4}/${book()}`)).status, 204);
    assert.equal((await get(`${s.v4}/Books`)).body.value.length, 1);
    assert.equal(
      (await get(`${s.v4}/Chapters?$filter=book_ID eq ${BOOK}`)).body.value
        .length,
      0,
    );
  });

  it("an active child can't be deleted on its own", async () => {
    const r = await send(
      "DELETE",
      `${s.v4}/Chapters(ID=c0000000-0000-4000-8000-000000000003,IsActiveEntity=true)`,
    );
    assert.equal(r.status, 400);
  });
});

describe("draft: through $batch and V2", () => {
  let s: TestServer;
  before(async () => (s = await start(DRAFT_MODEL)));
  after(() => s.close());

  it("a failed changeset rolls back the draft it created", async () => {
    const r = await batch(s.v4, [
      [
        {
          method: "POST",
          url: `${book()}/${ACTION("draftEdit")}`,
          body: { PreserveChanges: true },
        },
        {
          method: "PATCH",
          url: `${book(false)}`,
          body: { stock: "not a number" },
        },
      ],
    ]);
    assert.ok(batchResponses(r.text).some((p) => p.status >= 400));
    assert.equal(
      (await get(`${s.v4}/Books?$filter=IsActiveEntity eq false`)).body.value
        .length,
      0,
    );
    assert.equal((await get(`${s.v4}/${book()}`)).body.HasDraftEntity, false);
  });

  it("V2 calls the same actions as function imports", async () => {
    const r = await send(
      "POST",
      `${s.v2}/draftEdit?ID=guid'${BOOK}'&IsActiveEntity=true&PreserveChanges=true`,
      undefined,
      { accept: "application/json" },
    );
    assert.equal(r.status, 200);
    assert.equal(r.body.d.IsActiveEntity, false);
    const activated = await send(
      "POST",
      `${s.v2}/draftActivate?ID=guid'${BOOK}'&IsActiveEntity=false`,
      undefined,
      { accept: "application/json" },
    );
    assert.equal(activated.status, 200);
    assert.equal(activated.body.d.IsActiveEntity, true);
  });
});

describe("draft: creating a new entity (V4)", () => {
  let s: TestServer, id: string;
  before(async () => (s = await start(DRAFT_MODEL)));
  after(() => s.close());

  it("POST on the root collection creates a draft with a generated key", async () => {
    const r = await send("POST", `${s.v4}/Books`, { title: "Villette" });
    assert.equal(r.status, 201);
    assert.match(r.body.ID, /^[0-9a-f-]{36}$/);
    assert.equal(r.body.IsActiveEntity, false);
    assert.equal(r.body.HasActiveEntity, false);
    id = r.body.ID;
    assert.ok(
      r.headers
        .get("location")
        ?.endsWith(`Books(ID=${id},IsActiveEntity=false)`),
    );
    const admin = await get(
      `${s.v4}/Books(ID=${id},IsActiveEntity=false)/DraftAdministrativeData`,
    );
    assert.equal(admin.body.InProcessByUser, "anonymous");
    assert.match(
      admin.body["@odata.context"],
      /#Books\/DraftAdministrativeData\/\$entity$/,
    );
    const write = await send(
      "PATCH",
      `${s.v4}/Books(ID=${id},IsActiveEntity=false)/DraftAdministrativeData`,
      {},
    );
    assert.equal(write.status, 405);
  });

  it("the new draft gets children, is in the list, and has no sibling", async () => {
    const draft = `Books(ID=${id},IsActiveEntity=false)`;
    assert.equal(
      (await send("POST", `${s.v4}/${draft}/chapters`, { title: "Chapter I" }))
        .status,
      201,
    );
    const r = await get(
      `${s.v4}/${draft}?$expand=SiblingEntity,chapters($select=IsActiveEntity)`,
    );
    assert.equal(r.body.SiblingEntity, null);
    assert.equal(r.body.chapters.length, 1);
    const [chapter] = r.body.chapters;
    assert.deepEqual(Object.keys(chapter), ["ID", "IsActiveEntity"]);
    assert.equal(chapter.IsActiveEntity, false);
    const list = await get(`${s.v4}/Books?${LIST_FILTER}&$select=title`);
    assert.equal(list.body.value.length, 3);
  });

  it("draftActivate creates the active entity and its children", async () => {
    const r = await send(
      "POST",
      `${s.v4}/Books(ID=${id},IsActiveEntity=false)/${ACTION(
        "draftActivate",
      )}?$expand=chapters`,
      {},
    );
    assert.equal(r.status, 200);
    assert.equal(r.body.IsActiveEntity, true);
    assert.equal(r.body.title, "Villette");
    assert.equal(r.body.chapters.length, 1);
    assert.equal(
      (await get(`${s.v4}/Books?$filter=IsActiveEntity eq false`)).body.value
        .length,
      0,
    );
  });

  it("a new draft discarded leaves nothing behind", async () => {
    const r = await send("POST", `${s.v4}/Books`, { title: "Shirley" });
    await send(
      "POST",
      `${s.v4}/Books(ID=${r.body.ID},IsActiveEntity=false)/chapters`,
      {},
    );
    assert.equal(
      (
        await send(
          "DELETE",
          `${s.v4}/Books(ID=${r.body.ID},IsActiveEntity=false)`,
        )
      ).status,
      204,
    );
    assert.equal(
      (await get(`${s.v4}/Books?$filter=title eq 'Shirley'`)).body.value.length,
      0,
    );
    assert.equal(
      (await get(`${s.v4}/Chapters?$filter=IsActiveEntity eq false`)).body.value
        .length,
      0,
    );
  });

  it("a node is created under its parent's draft only", async () => {
    const r = await send("POST", `${s.v4}/Chapters`, { title: "orphan" });
    assert.equal(r.status, 400);
    assert.match(r.body.error.message, /under its parent's draft/);
  });
});

describe("draft: NewAction (V4)", () => {
  let s: TestServer, dir: string;
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "draft-new-"));
    fs.writeFileSync(
      path.join(dir, "metadata.xml"),
      XML.replace(
        '<PropertyValue Property="EditAction" String="CatalogService.draftEdit"/>',
        '<PropertyValue Property="EditAction" String="CatalogService.draftEdit"/>\n            <PropertyValue Property="NewAction" String="CatalogService.draftNew"/>',
      ).replace(
        '<Action Name="draftEdit"',
        `<Action Name="draftNew" IsBound="true" EntitySetPath="in">
        <Parameter Name="in" Type="Collection(CatalogService.Books)"/>
        <Parameter Name="title" Type="Edm.String"/>
        <ReturnType Type="CatalogService.Books"/>
      </Action>
      <Action Name="draftEdit"`,
      ),
    );
    s = await start(dir);
  });
  after(async () => {
    await s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("creates a draft from the action's parameters", async () => {
    const r = await send("POST", `${s.v4}/Books/${ACTION("draftNew")}`, {
      title: "Agnes Grey",
    });
    assert.equal(r.status, 201);
    assert.equal(r.body.title, "Agnes Grey");
    assert.equal(r.body.IsActiveEntity, false);
    assert.equal(r.body.HasActiveEntity, false);
  });
});

describe("a draft POST with the key of an active entity", () => {
  let s: TestServer;
  before(async () => (s = await start(DRAFT_MODEL)));
  after(() => s.close());

  it("is a 409, and leaves no draft behind", async () => {
    const res = await send("POST", `${s.v4}/Books`, { ID: BOOK, title: "dup" });
    assert.equal(res.status, 409);
    const rows = await get(`${s.v4}/Books?$filter=ID eq ${BOOK}`);
    assert.deepEqual(
      rows.body.value.map((r: DraftRow) => r.IsActiveEntity),
      [true],
    );
    const edit = await send(
      "POST",
      `${s.v4}/${book()}/CatalogService.draftEdit`,
      { PreserveChanges: true },
    );
    assert.equal(edit.status, 200);
  });

  it("with a new key it's a new draft", async () => {
    const res = await send("POST", `${s.v4}/Books`, { title: "new" });
    assert.equal(res.status, 201);
  });
});

describe("a draft child", () => {
  const CHAPTER = "c0000000-0000-4000-8000-000000000001";
  const OTHER = "c0000000-0000-4000-8000-000000000002";
  const chapter = (id: string, active: boolean) =>
    `Chapters(ID=${id},IsActiveEntity=${active})`;
  const edit = () =>
    send("POST", `${s.v4}/${book()}/${ACTION("draftEdit")}`, {
      PreserveChanges: true,
    });
  let s: TestServer;
  beforeEach(async () => (s = await start(DRAFT_MODEL)));
  afterEach(() => s.close());

  it("stays in its draft through a PUT, and activating keeps the active one", async () => {
    await edit();
    const put = await send("PUT", `${s.v4}/${chapter(CHAPTER, false)}`, {
      title: "Renamed",
    });
    assert.equal(put.status, 204);
    const draft = (await get(`${s.v4}/${chapter(CHAPTER, false)}`)).body;
    assert.equal(draft.book_ID, BOOK);
    assert.equal(draft.title, "Renamed");
    assert.equal(draft.pages, null);
    const r = await send(
      "POST",
      `${s.v4}/${book(false)}/${ACTION("draftActivate")}`,
      {},
    );
    assert.equal(r.status, 200);
    assert.equal(
      (await get(`${s.v4}/${chapter(CHAPTER, true)}`)).body.title,
      "Renamed",
    );
    assert.equal(
      (await get(`${s.v4}/Chapters?$filter=IsActiveEntity eq false`)).body.value
        .length,
      0,
    );
  });

  for (const body of [{ book_ID: null }, { book_ID: CHAPTER }])
    it(`stays in its draft through a PATCH of ${JSON.stringify(body)}`, async () => {
      await edit();
      await send("PATCH", `${s.v4}/${chapter(CHAPTER, false)}`, body);
      assert.equal(
        (await get(`${s.v4}/${chapter(CHAPTER, false)}`)).body.book_ID,
        BOOK,
      );
    });

  it("deleted, then discarded, leaves no active chapter saying it has a draft", async () => {
    await edit();
    await send("DELETE", `${s.v4}/${chapter(CHAPTER, false)}`);
    assert.equal((await send("DELETE", `${s.v4}/${book(false)}`)).status, 204);
    for (const id of [CHAPTER, OTHER])
      assert.equal(
        (await get(`${s.v4}/${chapter(id, true)}`)).body.HasDraftEntity,
        false,
      );
    const list = await get(
      `${s.v4}/Chapters?$filter=book_ID eq ${BOOK} and HasDraftEntity eq false`,
    );
    assert.equal(list.body.value.length, 2);
  });

  it("deleted while the draft is open, its active chapter has no draft, the others still do", async () => {
    await edit();
    await send("DELETE", `${s.v4}/${chapter(CHAPTER, false)}`);
    const flag = async (id: string) =>
      (await get(`${s.v4}/${chapter(id, true)}`)).body.HasDraftEntity;
    assert.equal(await flag(CHAPTER), false);
    assert.equal(await flag(OTHER), true);
    assert.equal(
      (await get(`${s.v4}/${chapter(CHAPTER, true)}?$expand=SiblingEntity`))
        .body.SiblingEntity,
      null,
    );
  });

  it("deleted, its ID can't come back as a new draft: the active one still has it", async () => {
    await edit();
    await send("DELETE", `${s.v4}/${chapter(CHAPTER, false)}`);
    const again = await send("POST", `${s.v4}/${book(false)}/chapters`, {
      ID: CHAPTER,
      title: "Back",
    });
    assert.equal(again.status, 409);
    assert.equal(
      (await get(`${s.v4}/${chapter(CHAPTER, true)}`)).body.HasDraftEntity,
      false,
    );
    assert.equal((await get(`${s.v4}/${chapter(CHAPTER, false)}`)).status, 404);
  });

  it("deleted, then activated, the active chapter goes too", async () => {
    await edit();
    await send("DELETE", `${s.v4}/${chapter(CHAPTER, false)}`);
    const done = await send(
      "POST",
      `${s.v4}/${book(false)}/${ACTION("draftActivate")}`,
      {},
    );
    assert.equal(done.status, 200);
    assert.equal((await get(`${s.v4}/${chapter(CHAPTER, true)}`)).status, 404);
    assert.equal(
      (await get(`${s.v4}/${chapter(OTHER, true)}`)).body.HasDraftEntity,
      false,
    );
  });

  for (const [method, url] of [
    ["PUT", () => chapter(CHAPTER, false)],
    ["PATCH", () => chapter(CHAPTER, false)],
    ["PUT", () => book(false)],
    ["POST", () => "Books"],
    ["POST", () => `${book(false)}/chapters`],
  ] as const)
    for (const json of ["[]", "12345678901234567890123"])
      it(`${method} ${json} on ${url().slice(0, 8)} is a 400, and changes nothing`, async () => {
        await edit();
        const count = async () =>
          (await get(`${s.v4}/Chapters?$filter=IsActiveEntity eq false`)).body
            .value.length;
        const before = await count();
        const res = await fetch(`${s.v4}/${url()}`, {
          method,
          headers: { "content-type": "application/json" },
          body: json,
        });
        assert.equal(res.status, 400);
        assert.equal(await count(), before);
        const after = (await get(`${s.v4}/${chapter(CHAPTER, false)}`)).body;
        assert.equal(after.title, "Chapter I");
        assert.equal(
          (await get(`${s.v4}/${book(false)}`)).body.title,
          "Wuthering Heights",
        );
      });
});
