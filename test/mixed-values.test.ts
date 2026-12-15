// Enums by their values, defaults, collections, and values the server can't hold.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { parseMetadata } from "../lib/metadata.ts";
import {
  batchResponses,
  get,
  send,
  start,
  type TestServer,
} from "./helpers.ts";

const MODEL = path.join(import.meta.dirname, "fixtures", "Mixed");

describe("enums", () => {
  let s: TestServer;
  before(async () => {
    s = await start(MODEL);
    for (const row of [
      { ID: 1, Pm: "W,R", Col: "Red" },
      { ID: 2, Pm: "R,W", Col: "Blue" },
      { ID: 3, Pm: "R,R", Col: "Green" },
      { ID: 4, Pm: "3", Col: "4" },
    ])
      assert.equal(
        (await send("POST", `${s.v4}/Items`, { Name: "n", ...row })).status,
        201,
      );
  });
  after(() => s.close());

  const ids = async (filter: string) => {
    const { status, body } = await get(
      `${s.v4}/Items?$select=ID&$filter=${encodeURIComponent(filter)}`,
    );
    assert.equal(status, 200, filter);
    return body.value.map((r: { ID: number }) => r.ID);
  };

  it("a flags value is stored in one form, its members ordered by value", async () => {
    const { body } = await get(`${s.v4}/Items?$select=Pm`);
    assert.deepEqual(
      body.value.map((r: { Pm: string }) => r.Pm),
      ["R,W", "R,W", "R", "R,W"],
    );
  });

  for (const literal of ["R,W", "W,R", "3"])
    it(`Pm eq F.Perm'${literal}' finds every spelling`, async () => {
      assert.deepEqual(await ids(`Pm eq F.Perm'${literal}'`), [1, 2, 4]);
    });

  it("groups and counts them as one", async () => {
    const groups = await get(`${s.v4}/Items?$apply=groupby((Pm))`);
    assert.equal(groups.body.value.length, 2);
    const count = await get(
      `${s.v4}/Items?$apply=${encodeURIComponent("aggregate(Pm with countdistinct as N)")}`,
    );
    assert.equal(count.body.value[0].N, 2);
  });

  for (const [filter, expected] of [
    ["Col gt F.Color'Green'", [2, 4]],
    ["Col lt F.Color'Green'", [1]],
    ["Col ge F.Color'Green'", [2, 3, 4]],
    ["Col eq 2", [3]],
    ["Col gt 1", [2, 3, 4]],
    ["Col eq 8", []],
    ["Pm has 1", [1, 2, 3, 4]],
    ["Pm has 2", [1, 2, 4]],
    ["Pm has F.Perm'W'", [1, 2, 4]],
    ["Pm has F.Perm'X'", []],
    ["Col in (F.Color'Red',2)", [1, 3]],
  ] as const)
    it(`${filter}`, async () => {
      assert.deepEqual(await ids(filter), expected);
    });

  it("sort by value", async () => {
    const { body } = await get(`${s.v4}/Items?$orderby=Col,ID&$select=ID`);
    assert.deepEqual(
      body.value.map((r: { ID: number }) => r.ID),
      [1, 3, 2, 4],
    );
  });

  it("min and max by value", async () => {
    const { body } = await get(
      `${s.v4}/Items?$apply=${encodeURIComponent("aggregate(Col with max as A,Col with min as B)")}`,
    );
    assert.equal(body.value[0].A, "Blue");
    assert.equal(body.value[0].B, "Red");
  });

  it("a value no member makes up is refused", async () => {
    const res = await send("POST", `${s.v4}/Items`, {
      ID: 9,
      Name: "n",
      Pm: "8",
    });
    assert.equal(res.status, 400);
  });
});

describe("DefaultValue", () => {
  let s: TestServer;
  beforeEach(async () => {
    s = await start(MODEL);
  });
  afterEach(() => s.close());

  it("fills what a create leaves out", async () => {
    const { status, body } = await send("POST", `${s.v4}/Items`, { ID: 1 });
    assert.equal(status, 201, JSON.stringify(body));
    assert.equal(body.Name, "Open");
    assert.equal(body.Note, "hi");
  });

  it("leaves what a create sets, even when it sets null", async () => {
    const { body } = await send("POST", `${s.v4}/Items`, {
      ID: 1,
      Name: "mine",
      Note: null,
    });
    assert.equal(body.Name, "mine");
    assert.equal(body.Note, null);
    const required = await send("POST", `${s.v4}/Items`, { ID: 2, Name: null });
    assert.equal(required.status, 400);
  });

  it("a PUT resets to it", async () => {
    await send("POST", `${s.v4}/Items`, { ID: 1, Name: "mine", Note: "x" });
    const res = await send("PUT", `${s.v4}/Items(1)`, { Qty: 1 });
    assert.equal(res.status, 204);
    const { body } = await get(`${s.v4}/Items(1)`);
    assert.equal(body.Name, "Open");
    assert.equal(body.Note, "hi");
  });

  it("the generated V2 $metadata has it", async () => {
    const xml = await (await fetch(`${s.v2}/$metadata`)).text();
    assert.match(xml, /Name="Name"[^>]*DefaultValue="Open"/);
  });
});

describe("enums, further", () => {
  let s: TestServer;
  before(async () => {
    s = await start(MODEL);
    for (const row of [
      { ID: 1, Au: "One", Bg: "Top", Cm: "R,W", Cols: ["Blue", "Red"] },
      { ID: 2, Au: "Two", Bg: "Hi", Cm: "RW", Perms: ["R,W"] },
      { ID: 3, Au: "Six", Bg: "Lo,Hi", Cm: "3", Cols: ["Red"] },
      { ID: 4, Au: "Five", Bg: "4294967297", Cm: "RW,X", Perms: ["W"] },
    ])
      assert.equal((await send("POST", `${s.v4}/Items`, row)).status, 201);
  });
  after(() => s.close());

  const ids = async (filter: string) => {
    const { status, body } = await get(
      `${s.v4}/Items?$select=ID&$filter=${encodeURIComponent(filter)}`,
    );
    assert.equal(status, 200, filter);
    return body.value.map((r: { ID: number }) => r.ID);
  };

  for (const [filter, expected] of [
    ["Au eq F.Auto'Two'", [2]],
    ["Au eq 0", [1]],
    ["Au eq 1", [2]],
    ["Au eq 6", [3]],
    ["Au gt F.Auto'Two'", [3, 4]],
    ["Bg has F.Big'Hi'", [2, 3, 4]],
    ["Bg has F.Big'Top'", [1]],
    ["Bg eq F.Big'4294967297'", [3, 4]],
    ["Cols/any(c:c gt F.Color'Red')", [1]],
    ["Cols/any(c:c eq 4)", [1]],
    ["Perms/any(p:p has 1)", [2]],
    ["Cm eq F.Combo'RW'", [1, 2, 3]],
    ["Cm eq F.Combo'R,W'", [1, 2, 3]],
    ["Cm has F.Combo'R'", [1, 2, 3, 4]],
  ] as const)
    it(`${filter}`, async () => {
      assert.deepEqual(await ids(filter), expected);
    });

  it("a value with a combined member groups as one", async () => {
    const { body } = await get(
      `${s.v4}/Items?$filter=ID lt 4&$apply=${encodeURIComponent("groupby((Cm))")}`.replace(
        "$filter=ID lt 4&",
        "",
      ),
    );
    assert.equal(body.value.length, 2);
  });

  it("max by value on 64 bits", async () => {
    const { body } = await get(
      `${s.v4}/Items?$apply=${encodeURIComponent("aggregate(Bg with max as M,Au with max as A)")}`,
    );
    assert.equal(body.value[0].M, "Top");
    assert.equal(body.value[0].A, "Six");
  });

  it("sorted by 64 bits", async () => {
    const { body } = await get(
      `${s.v4}/Items?$orderby=${encodeURIComponent("Bg desc,ID")}&$select=ID&$top=1`,
    );
    assert.equal(body.value[0].ID, 1);
  });
});

describe("collection properties", () => {
  let s: TestServer;
  before(async () => {
    s = await start(MODEL);
    await send("POST", `${s.v4}/Items`, {
      ID: 1,
      Tags: ["a", "b", "c"],
      Addrs: [{ City: "A" }],
    });
  });
  after(() => s.close());

  it("/$count counts them all, whatever pages the list", async () => {
    for (const query of ["$top=1", "$skip=1"]) {
      const res = await fetch(`${s.v4}/Items(1)/Tags/$count?${query}`);
      assert.equal(await res.text(), "3", query);
    }
  });

  it("a path through one is a 400, not null", async () => {
    const { status, body } = await get(`${s.v4}/Items(1)/Addrs/City`);
    assert.equal(status, 400);
    assert.match(body.error.message, /Addrs/);
  });
});

describe("a DefaultValue that isn't a value", () => {
  const schema = (property: string) =>
    `<?xml version="1.0" encoding="utf-8"?><edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx"><edmx:DataServices><Schema Namespace="N" xmlns="http://docs.oasis-open.org/odata/ns/edm"><EntityType Name="A"><Key><PropertyRef Name="ID"/></Key><Property Name="ID" Type="Edm.Int32" Nullable="false"/>${property}</EntityType><EntityContainer Name="C"><EntitySet Name="As" EntityType="N.A"/></EntityContainer></Schema></edmx:DataServices></edmx:Edmx>`;

  for (const property of [
    `<Property Name="D" Type="Edm.Int32" DefaultValue="abc"/>`,
    `<Property Name="D" Type="Edm.Int32" DefaultValue="null"/>`,
    `<Property Name="D" Type="Edm.Decimal" DefaultValue="0M"/>`,
    `<Property Name="D" Type="Edm.Guid" DefaultValue="guid'00000000-0000-0000-0000-000000000000'"/>`,
    `<Property Name="D" Type="Edm.String" MaxLength="2" DefaultValue="long"/>`,
    `<Property Name="D" Type="Edm.Boolean" DefaultValue="maybe"/>`,
    `<Property Name="D" Type="Collection(Edm.String)" DefaultValue="x"/>`,
  ])
    it(`${property} -> a warning naming it, and it's left out`, async () => {
      const model = parseMetadata(schema(property));
      assert.ok(
        model.warnings.some((w) => /DefaultValue ignored: A\.D: /.test(w)),
        model.warnings.join("\n"),
      );
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "default-"));
      fs.writeFileSync(path.join(dir, "metadata.xml"), schema(property));
      const s = await start(dir);
      try {
        const r = await send("POST", `${s.v4}/As`, { ID: 1 });
        assert.equal(r.status, 201, JSON.stringify(r.body));
        assert.doesNotMatch(
          (await get(`${s.v2}/$metadata`)).body,
          /DefaultValue/,
        );
      } finally {
        await s.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

  it("one that fits -> no warning", () => {
    const model = parseMetadata(
      schema(`<Property Name="D" Type="Edm.Int32" DefaultValue="5"/>`),
    );
    assert.deepEqual(model.warnings, []);
    assert.equal(model.entityTypes["N.A"].properties.D.defaultValue, "5");
  });
});

describe("a value the server can't hold", () => {
  it("doesn't stop a row being PUT back as it was read", async () => {
    const s = await start(MODEL);
    try {
      await send("POST", `${s.v4}/Items`, { ID: 1 });
      const { body } = await get(`${s.v4}/Items(1)`);
      assert.equal(body.Spot, null);
      const { "@odata.context": _, ...row } = body;
      assert.equal((await send("PUT", `${s.v4}/Items(1)`, row)).status, 204);
    } finally {
      await s.close();
    }
  });
});

describe("a number too long for any enum", () => {
  let s: TestServer;
  before(async () => {
    s = await start(MODEL);
    s.store.audit = false;
    for (let ID = 1; ID <= 2000; ID++)
      s.store.insert("Items", { ID, Name: "n", Pm: "R", Col: "Red" });
  });
  after(() => s.close());

  const digits = "1".repeat(300_000);
  const inBatch = async (filter: string) => {
    const url = `Items?$top=1&$select=ID&$filter=${encodeURIComponent(filter)}`;
    const started = performance.now();
    const res = await fetch(`${s.v4}/$batch`, {
      method: "POST",
      headers: { "content-type": "multipart/mixed;boundary=b" },
      body: `--b\r\nContent-Type: application/http\r\nContent-Transfer-Encoding: binary\r\n\r\nGET ${url} HTTP/1.1\r\n\r\n\r\n--b--`,
    });
    const [part] = batchResponses(await res.text());
    return { status: part.status, ms: performance.now() - started };
  };

  for (const filter of [
    `Pm has ${digits}`,
    `Pm has '${digits}'`,
    `Pm eq ${digits}`,
    `Col eq '${digits}'`,
    `Pm has '${Array(100_000).fill("1").join(",")}'`,
  ])
    it(`${filter.slice(0, 12)}… is a quick 400`, async () => {
      const { status, ms } = await inBatch(filter);
      assert.equal(status, 400);
      assert.ok(ms < 2000, `took ${ms}ms`);
    });

  // The work limit counts its length for each row, but reading it costs far more: it was read
  // again for every row until the limit stopped it, which took 0.6s here and over 2s on CI
  for (const op of ["has", "eq"])
    it(`a long list of flags after ${op} is read once, not for each row`, async () => {
      const list = Array(100_000).fill("1").join(",");
      const { status, ms } = await inBatch(`Pm ${op} '${list}'`);
      assert.equal(status, 400);
      assert.ok(ms < 300, `took ${ms}ms`);
    });

  it("in a lambda, on rows that have items", async () => {
    for (const row of s.store.rows("Items")) row.Perms = ["R"];
    for (const filter of [
      `Perms/any(p:p has ${digits})`,
      `Perms/any(p:p has '${digits}')`,
    ]) {
      const { status, ms } = await inBatch(filter);
      assert.equal(status, 400, filter.slice(0, 20));
      assert.ok(ms < 2000, `took ${ms}ms`);
    }
  });

  it("the widest number there is still works", async () => {
    assert.equal((await inBatch("Pm has 18446744073709551615")).status, 200);
    assert.equal((await inBatch("Pm eq -9223372036854775808")).status, 200);
  });
});

describe("a member's Value", () => {
  const model = (value: string) =>
    `<?xml version="1.0" encoding="utf-8"?><edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx"><edmx:DataServices><Schema Namespace="F" xmlns="http://docs.oasis-open.org/odata/ns/edm"><EnumType Name="Color"><Member Name="Red" Value="${value}"/></EnumType><EntityContainer Name="C"/></Schema></edmx:DataServices></edmx:Edmx>`;

  for (const value of ["abc", "1.5", "", "1e3"])
    it(`"${value}" stops the start, and says where`, () => {
      assert.throws(
        () => parseMetadata(model(value)),
        /metadata\.xml: F\.Color\.Red: Value "[^"]*" is not a whole number/,
      );
    });

  for (const value of ["0", "-3", "4611686018427387904"])
    it(`${value} is a valid Value`, () => {
      assert.equal(
        parseMetadata(model(value)).enumTypes["F.Color"].members[0].value,
        value,
      );
    });
});

describe("enum members that share a value", () => {
  let s: TestServer;
  before(async () => {
    s = await start(MODEL);
    for (const [ID, Tw] of [
      [1, "A"],
      [2, "B"],
      [3, "C"],
    ])
      await send("POST", `${s.v4}/Items`, { ID, Tw });
  });
  after(() => s.close());

  it("form one group, as eq treats them as equal", async () => {
    const { status, body } = await get(
      `${s.v4}/Items?$apply=groupby((Tw),aggregate($count as C))&$orderby=C`,
    );
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(
      body.value.map((r: { C: number }) => r.C),
      [1, 2],
    );
  });
});
