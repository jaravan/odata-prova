// What a request asks that used to pass unnoticed: writes without a body or with one that
// isn't an object, options a request can't take, $batch, conditional requests.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { createApp } from "../lib/app.ts";
import { parseMetadata } from "../lib/metadata.ts";
import {
  batchResponses,
  get,
  send,
  start,
  type TestServer,
} from "./helpers.ts";

const MODEL = path.join(import.meta.dirname, "fixtures", "Mixed");

const JSON_TYPE = { "content-type": "application/json" };

describe("a write with no body", () => {
  let s: TestServer;
  before(async () => {
    s = await start(MODEL);
    await send("POST", `${s.v4}/Items`, { ID: 1, Name: "kept", Note: "kept" });
  });
  after(() => s.close());

  for (const method of ["PUT", "PATCH"])
    it(`${method} is a 400, and wipes nothing`, async () => {
      const res = await fetch(`${s.v4}/Items(1)`, {
        method,
        headers: JSON_TYPE,
      });
      assert.equal(res.status, 400);
      assert.equal((await get(`${s.v4}/Items(1)`)).body.Note, "kept");
    });

  it("{} is a body: it changes nothing", async () => {
    assert.equal((await send("PATCH", `${s.v4}/Items(1)`, {})).status, 204);
  });
});

describe("options that can't apply", () => {
  let s: TestServer;
  before(async () => {
    s = await start(MODEL);
    await send("POST", `${s.v4}/Items`, {
      ID: 1,
      Tags: ["a", "b", "c"],
      At: "2025-01-01T00:00:00Z",
    });
  });
  after(() => s.close());

  for (const url of [
    "Items(1)?$filter=bad((",
    "Items(1)?$filter=ID eq 1",
    "Items(1)?$top=1",
    "Items(1)?$skip=1",
    "Items(1)?$orderby=ID",
    "Items(1)?$search=x",
    "Items(1)/Group?$filter=bad((",
    "Items(1)/Name?$top=1",
    "Items(1)/Tags?$filter=x",
    "Items(1)/Tags?$orderby=x",
    "Items/$count?$select=Nope",
  ])
    it(`${url} is a 400`, async () => {
      assert.equal((await get(`${s.v4}/${encodeURI(url)}`)).status, 400);
    });

  it("a collection property pages", async () => {
    const value = async (query: string) =>
      (await get(`${s.v4}/Items(1)/Tags?${query}`)).body.value;
    assert.deepEqual(await value("$top=1"), ["a"]);
    assert.deepEqual(await value("$skip=1"), ["b", "c"]);
    assert.deepEqual(await value("$skip=1&$top=1"), ["b"]);
  });

  it("what applies still does", async () => {
    assert.equal(
      (await get(`${s.v4}/Items(1)?$select=ID&$expand=Kids`)).status,
      200,
    );
    assert.equal((await get(`${s.v4}/Items/$count?$top=1`)).status, 200);
  });

  it("/$value writes a time as /Prop does", async () => {
    const value = await (await fetch(`${s.v4}/Items(1)/At/$value`)).text();
    assert.equal(value, (await get(`${s.v4}/Items(1)/At`)).body.value);
    assert.match(value, /\.0000000Z$/);
  });
});

describe("a navigation left empty in an update", () => {
  let s: TestServer;
  const status = async (method: string, id: number, body: unknown) =>
    (await send(method, `${s.v4}/Items(${id})`, body)).status;
  before(async () => {
    s = await start(MODEL);
    await send("POST", `${s.v4}/Grps`, { ID: 1 });
    await send("POST", `${s.v4}/Items`, { ID: 1 });
    await send("POST", `${s.v4}/Items`, { ID: 2 });
    await send("POST", `${s.v4}/Kids`, { ID: 1, ItemID: 1 });
    await send("PUT", `${s.v4}/Items(1)/Group/$ref`, {
      "@odata.id": "Grps(1)",
    });
  });
  after(() => s.close());

  it("null or [] on a row that has them -> a 400, and nothing is written", async () => {
    for (const [method, body] of [
      ["PATCH", { Name: "x", Group: null }],
      ["PATCH", { Name: "x", Kids: [] }],
      ["PATCH", { Name: "x", Kids: null }],
      ["PUT", { Name: "x", Group: null }],
      ["PUT", { Name: "x", Kids: [] }],
    ] as const)
      assert.equal(await status(method, 1, body), 400, JSON.stringify(body));
    assert.equal((await get(`${s.v4}/Items(1)`)).body.Name, "Open");
    assert.equal((await get(`${s.v4}/Items(1)/Group`)).status, 200);
    assert.equal((await get(`${s.v4}/Items(1)/Kids/$count`)).body, "1");
  });

  it("says how to remove the link", async () => {
    const r = await send("PATCH", `${s.v4}/Items(1)`, { Group: null });
    assert.match(r.body.error.message, /Group: .*\$ref/);
    assert.equal(r.body.error.code, "InvalidValue");
  });

  it("null or [] on a row without related entities -> 204, nothing to change", async () => {
    for (const body of [{ Group: null }, { Kids: [] }, { Kids: null }])
      assert.equal(await status("PATCH", 2, body), 204, JSON.stringify(body));
  });

  it("a list for a single-valued navigation -> a 400, on any row", async () => {
    assert.equal(await status("PATCH", 1, { Group: [] }), 400);
    assert.equal(await status("PATCH", 2, { Group: [] }), 400);
    assert.equal(await status("PUT", 2, { Group: [] }), 400);
    const created = await send("POST", `${s.v4}/Items`, { ID: 3, Group: [] });
    assert.equal(created.status, 400);
    assert.match(created.body.error.message, /Group: expected an object/);
  });

  it("V2's forms behave as V4's, and a __deferred link is ignored", async () => {
    const v2 = (id: number, body: unknown) =>
      send("PUT", `${s.v2}/Items(${id})`, body);
    assert.equal((await v2(1, { Kids: { results: [] } })).status, 400);
    assert.equal((await v2(2, { Kids: { results: [] } })).status, 204);
    assert.equal((await v2(2, { Group: { results: [] } })).status, 400);
    const deferred = { __deferred: { uri: "x" } };
    assert.equal(
      (await v2(1, { Group: deferred, Kids: deferred })).status,
      204,
    );
  });
});

describe("If-None-Match", () => {
  let s: TestServer;
  before(async () => {
    s = await start(path.join(import.meta.dirname, "fixtures", "ETagSrv"));
  });
  after(() => s.close());

  const first = async () => (await get(`${s.v4}/Books`)).body.value[0];

  it("a read of what the client has is a 304", async () => {
    const book = await first();
    const url = `${s.v4}/Books(${book.ID})`;
    const tag = book["@odata.etag"];
    assert.equal((await get(url, { "if-none-match": tag })).status, 304);
    assert.equal((await get(url, { "if-none-match": "*" })).status, 304);
    assert.equal((await get(url, { "if-none-match": '"other"' })).status, 200);
  });

  it("a write is a 412, and changes nothing", async () => {
    const url = `${s.v4}/Books(${(await first()).ID})`;
    const none = { "if-none-match": "*" };
    assert.equal((await send("PATCH", url, {}, none)).status, 412);
    assert.equal((await send("DELETE", url, undefined, none)).status, 412);
  });
});

describe("$batch", () => {
  let s: TestServer;
  beforeEach(async () => {
    s = await start(MODEL);
    await send("POST", `${s.v4}/Items`, { ID: 1 });
  });
  afterEach(() => s.close());

  const http = (lines: string, head = "") =>
    `Content-Type: application/http\r\nContent-Transfer-Encoding: binary\r\n${head}\r\n${lines}\r\n`;
  const send1 = async (body: string) => {
    const res = await fetch(`${s.v4}/$batch`, {
      method: "POST",
      headers: { "content-type": "multipart/mixed;boundary=b" },
      body,
    });
    assert.equal(res.status, 200);
    return batchResponses(await res.text());
  };
  const changeset = (...members: string[]) =>
    `--b\r\nContent-Type: multipart/mixed;boundary=c\r\n\r\n${members.map((m) => `--c\r\n${m}`).join("")}--c--\r\n--b--`;
  const post = (id: string, json: string) =>
    http(
      `POST Items HTTP/1.1\r\nContent-Type: application/json\r\n\r\n${json}`,
      `Content-ID: ${id}\r\n`,
    );

  it("broken JSON in a part is a 400, and runs nothing", async () => {
    const [part] = await send1(
      `--b\r\n${http('POST Items HTTP/1.1\r\nContent-Type: application/json\r\n\r\n{"ID":')}--b--`,
    );
    assert.equal(part.status, 400);
    assert.equal((await get(`${s.v4}/Items/$count`)).body, "1");
  });

  it("an empty part is a 400, not the service document", async () => {
    const [part] = await send1(`--b\r\n${http("")}--b--`);
    assert.equal(part.status, 400);
  });

  it("a GET in a changeset fails it", async () => {
    const [part] = await send1(
      changeset(http("GET Items(1) HTTP/1.1\r\n\r\n", "Content-ID: 1\r\n")),
    );
    assert.equal(part.status, 400);
  });

  it("a repeated Content-ID fails the changeset, and undoes it", async () => {
    const [part] = await send1(
      changeset(post("1", '{"ID":2}'), post("1", '{"ID":3}')),
    );
    assert.equal(part.status, 400);
    assert.equal((await get(`${s.v4}/Items/$count`)).body, "1");
  });

  it("$1 can name a PATCH's entity", async () => {
    const patch = http(
      `PATCH Items(1) HTTP/1.1\r\nContent-Type: application/json\r\n\r\n{"Qty":1}`,
      "Content-ID: 1\r\n",
    );
    const again = http(
      `PATCH $1 HTTP/1.1\r\nContent-Type: application/json\r\n\r\n{"Note":"x"}`,
      "Content-ID: 2\r\n",
    );
    const parts = await send1(changeset(patch, again));
    assert.deepEqual(
      parts.map((p) => p.status),
      [204, 204],
    );
    assert.equal((await get(`${s.v4}/Items(1)`)).body.Note, "x");
  });

  it("a changeset with no boundary says so", async () => {
    const [part] = await send1(
      "--b\r\nContent-Type: multipart/mixed\r\n\r\nx\r\n--b--",
    );
    assert.equal(part.status, 400);
    assert.doesNotMatch(JSON.stringify(part.body), /undefined/);
  });
});

describe("assorted invalid input", () => {
  it("substring with a negative length is empty, as OData's has no swap", async () => {
    const s = await start(MODEL);
    try {
      await send("POST", `${s.v4}/Items`, { ID: 1 });
      const count = async (filter: string) =>
        (await get(`${s.v4}/Items?$filter=${encodeURIComponent(filter)}`)).body
          .value.length;
      assert.equal(await count("substring('abc',1,-1) eq ''"), 1);
      assert.equal(await count("substring('abc',1,1) eq 'b'"), 1);
    } finally {
      await s.close();
    }
  });

  it("an object where a value belongs is quoted, not [object Object]", async () => {
    const s = await start(MODEL);
    try {
      const res = await send("POST", `${s.v4}/Items`, {
        ID: 1,
        Pm: { a: 1 },
      });
      assert.equal(res.status, 400);
      assert.doesNotMatch(JSON.stringify(res.body), /object Object/);
    } finally {
      await s.close();
    }
  });

  it("a body nested past the stack is a 400 that says so", async () => {
    const s = await start(MODEL);
    try {
      const res = await fetch(`${s.v4}/Items`, {
        method: "POST",
        headers: JSON_TYPE,
        body: `${'{"a":'.repeat(200000)}1${"}".repeat(200000)}`,
      });
      assert.equal(res.status, 400);
      assert.doesNotMatch(await res.text(), /call stack/);
    } finally {
      await s.close();
    }
  });

  it("a TypeDefinition with no UnderlyingType is named", () => {
    const xml = `<?xml version="1.0" encoding="utf-8"?><edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx"><edmx:DataServices><Schema Namespace="N" xmlns="http://docs.oasis-open.org/odata/ns/edm"><TypeDefinition Name="T"/><EntityType Name="A"><Key><PropertyRef Name="ID"/></Key><Property Name="ID" Type="Edm.Int32" Nullable="false"/></EntityType><EntityContainer Name="C"><EntitySet Name="As" EntityType="N.A"/></EntityContainer></Schema></edmx:DataServices></edmx:Edmx>`;
    assert.throws(
      () => parseMetadata(xml),
      /metadata\.xml: TypeDefinition T has no UnderlyingType/,
    );
  });

  it("a CSV row with more cells than the header stops the start", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cells-"));
    fs.mkdirSync(path.join(dir, "data"));
    fs.copyFileSync(
      path.join(MODEL, "metadata.xml"),
      path.join(dir, "metadata.xml"),
    );
    fs.writeFileSync(
      path.join(dir, "data", "Items.csv"),
      "ID,Name\n1,a,extra\n",
    );
    assert.throws(
      () => createApp({ modelDir: dir, log: () => {} }),
      (e: Error & { code?: string }) =>
        e.code === "ESEED" && /more cells than its header/.test(e.message),
    );
    fs.writeFileSync(path.join(dir, "data", "Items.csv"), "ID,Name\n1,a,\n");
    assert.doesNotThrow(() => createApp({ modelDir: dir, log: () => {} }));
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("a body that isn't an object", () => {
  let s: TestServer;
  beforeEach(async () => {
    s = await start(MODEL);
    await send("POST", `${s.v4}/Items`, { ID: 1, Name: "kept" });
  });
  afterEach(() => s.close());

  for (const method of ["PUT", "PATCH"])
    for (const root of ["v4", "v2"] as const)
      it(`${method} [] is a 400 in ${root}, and wipes nothing`, async () => {
        assert.equal(
          (await send(method, `${s[root]}/Items(1)`, [])).status,
          400,
        );
        assert.equal((await get(`${s.v4}/Items(1)`)).body.Name, "kept");
      });

  it("POST [] too", async () => {
    assert.equal((await send("POST", `${s.v4}/Items`, [])).status, 400);
  });
});

describe("a V2 PUT", () => {
  it("keeps the collection properties V2 doesn't serve", async () => {
    const s = await start(MODEL);
    try {
      await send("POST", `${s.v4}/Items`, {
        ID: 1,
        Tags: ["a"],
        Addrs: [{ City: "A" }],
      });
      assert.equal(
        (await send("PUT", `${s.v2}/Items(1)`, { Qty: 2 })).status,
        204,
      );
      const { body } = await get(`${s.v4}/Items(1)`);
      assert.equal(body.Qty, 2);
      assert.deepEqual(body.Tags, ["a"]);
      assert.equal(body.Addrs.length, 1);
    } finally {
      await s.close();
    }
  });
});

describe("query options on a request that can't take them", () => {
  let s: TestServer;
  beforeEach(async () => {
    s = await start(MODEL);
    await send("POST", `${s.v4}/Items`, { ID: 1, Tags: ["a"] });
  });
  afterEach(() => s.close());

  for (const url of [
    "Items(1)/Tags?$count=true",
    "Items(1)/Tags?$select=Nope",
    "Items(1)?$count=true",
    "Items(1)/Name?$expand=Nope",
    "Items(1)/Name?$select=Nope",
  ])
    it(`GET ${url} is a 400`, async () => {
      assert.equal((await get(`${s.v4}/${url}`)).status, 400);
    });

  it("POST with a read's options is a 400, and creates nothing", async () => {
    const res = await send(
      "POST",
      `${s.v4}/Items?$filter=${encodeURIComponent("bad((")}`,
      { ID: 2 },
    );
    assert.equal(res.status, 400);
    assert.equal((await get(`${s.v4}/Items(2)`)).status, 404);
  });

  it("POST with $select still works", async () => {
    const res = await send("POST", `${s.v4}/Items?$select=ID`, { ID: 3 });
    assert.equal(res.status, 201);
  });

  it("DELETE with $select is a 400, and deletes nothing", async () => {
    const res = await send("DELETE", `${s.v4}/Items(1)?$select=Nope`);
    assert.equal(res.status, 400);
    assert.equal((await get(`${s.v4}/Items(1)`)).status, 200);
  });
});

describe("a 304", () => {
  it("has the ETag, and a reason in a $batch", async () => {
    const s = await start(
      path.join(import.meta.dirname, "fixtures", "ETagSrv"),
    );
    try {
      const book = (await get(`${s.v4}/Books`)).body.value[0];
      const url = `${s.v4}/Books(${book.ID})`;
      const res = await get(url, { "if-none-match": "*" });
      assert.equal(res.status, 304);
      assert.equal(res.headers.get("etag"), book["@odata.etag"]);
      const text = await (
        await fetch(`${s.v4}/$batch`, {
          method: "POST",
          headers: { "content-type": "multipart/mixed;boundary=b" },
          body: `--b\r\nContent-Type: application/http\r\n\r\nGET Books(${book.ID}) HTTP/1.1\r\nIf-None-Match: *\r\n\r\n\r\n--b--`,
        })
      ).text();
      assert.match(text, /HTTP\/1\.1 304 Not Modified/);
    } finally {
      await s.close();
    }
  });
});

describe("a body that isn't an object, in a $batch", () => {
  let s: TestServer;
  beforeEach(async () => {
    s = await start(MODEL);
    await send("POST", `${s.v4}/Items`, { ID: 1, Name: "mine", Qty: 5 });
  });
  afterEach(() => s.close());

  const part = async (
    root: string,
    method: string,
    url: string,
    json: string,
  ) => {
    const res = await fetch(`${root}/$batch`, {
      method: "POST",
      headers: { "content-type": "multipart/mixed;boundary=b" },
      body: `--b\r\nContent-Type: multipart/mixed;boundary=c\r\n\r\n--c\r\nContent-Type: application/http\r\nContent-Transfer-Encoding: binary\r\nContent-ID: 1\r\n\r\n${method} ${url} HTTP/1.1\r\nContent-Type: application/json\r\n\r\n${json}\r\n--c--\r\n--b--`,
    });
    return batchResponses(await res.text())[0];
  };

  for (const [version, method] of [
    ["v4", "PUT"],
    ["v4", "PATCH"],
    ["v2", "PUT"],
    ["v2", "MERGE"],
  ] as const)
    for (const json of ["[]", "12345678901234567890123"])
      it(`${version} ${method} ${json} is a 400, and the row stays`, async () => {
        const res = await part(s[version], method, "Items(1)", json);
        assert.equal(res.status, 400);
        assert.match(JSON.stringify(res.body), /JSON object/);
        const { body } = await get(`${s.v4}/Items(1)`);
        assert.equal(body.Name, "mine");
        assert.equal(body.Qty, 5);
      });

  it("POST [] says the body is wrong, not that a key is missing", async () => {
    const res = await part(s.v4, "POST", "Items", "[]");
    assert.equal(res.status, 400);
    assert.match(JSON.stringify(res.body), /JSON object/);
  });

  it("an object still resolves its references", async () => {
    await send("POST", `${s.v4}/Kids`, { ID: 7 });
    const res = await part(
      s.v4,
      "PATCH",
      "Kids(7)",
      '{"Item@odata.bind":"Items(1)"}',
    );
    assert.equal(res.status, 204);
    assert.equal((await get(`${s.v4}/Kids(7)`)).body.ItemID, 1);
  });
});

describe("read options on a write", () => {
  let s: TestServer;
  beforeEach(async () => {
    s = await start(MODEL);
    await send("POST", `${s.v4}/Items`, { ID: 1, Name: "mine", Qty: 5 });
  });
  afterEach(() => s.close());

  for (const method of ["PUT", "PATCH"])
    for (const option of [
      "$select=Nope",
      "$expand=Nope",
      "$expand=Kids($select=Nope)",
    ])
      it(`${method} ?${option} is a 400, and writes nothing`, async () => {
        const res = await send(method, `${s.v4}/Items(1)?${option}`, {
          Qty: 9,
        });
        assert.equal(res.status, 400);
        assert.equal((await get(`${s.v4}/Items(1)`)).body.Qty, 5);
      });

  it("POST ?$select=Nope too, when it wants no body back", async () => {
    const res = await fetch(`${s.v4}/Items?$select=Nope`, {
      method: "POST",
      headers: { ...JSON_TYPE, prefer: "return=minimal" },
      body: JSON.stringify({ ID: 2 }),
    });
    assert.equal(res.status, 400);
    assert.equal((await get(`${s.v4}/Items(2)`)).status, 404);
  });

  it("one that names what's there still works", async () => {
    const res = await fetch(`${s.v4}/Items(1)?$select=Qty`, {
      method: "PATCH",
      headers: { ...JSON_TYPE, prefer: "return=representation" },
      body: JSON.stringify({ Qty: 9 }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.Qty, 9);
    assert.equal(body.Name, undefined);
  });
});
