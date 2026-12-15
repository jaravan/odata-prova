// Paths in expressions and into complex values, and $filter and $orderby that aren't valid.

import assert from "node:assert/strict";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { get, send, start, type TestServer } from "./helpers.ts";

const MODEL = path.join(import.meta.dirname, "fixtures", "Mixed");

describe("paths in an expression", () => {
  let s: TestServer;
  before(async () => {
    s = await start(MODEL);
    await send("POST", `${s.v4}/Grps`, { ID: 5 });
    await send("POST", `${s.v4}/Items`, {
      ID: 1,
      Tags: ["a", "b"],
      Kids: [{ ID: 7 }, { ID: 8 }],
    });
    await send("POST", `${s.v4}/Items`, { ID: 2 });
  });
  after(() => s.close());

  const ids = async (query: string) => {
    const { status, body } = await get(
      `${s.v4}/Items?$select=ID&${encodeURI(query)}`,
    );
    assert.equal(status, 200, JSON.stringify(body));
    return body.value.map((r: { ID: number }) => r.ID);
  };

  for (const [query, expected] of [
    ["$filter=Kids/$count gt 0", [1]],
    ["$filter=Kids/$count eq 0", [2]],
    ["$filter=Kids/$count gt 1 and Tags/$count eq 2", [1]],
    ["$filter=Tags/$count gt 1", [1]],
    ["$orderby=Kids/$count desc", [1, 2]],
    ["$orderby=Kids/$count", [2, 1]],
    ["$filter=Group eq null", [1, 2]],
    ["$filter=Group ne null", []],
  ] as const)
    it(`${query}`, async () => {
      assert.deepEqual(await ids(query), expected);
    });

  it("$count of what isn't a collection is a 400", async () => {
    const { status } = await get(
      `${s.v4}/Items?$filter=${encodeURIComponent("Qty/$count gt 0")}`,
    );
    assert.equal(status, 400);
  });
});

describe("a field of a complex value", () => {
  let s: TestServer;
  before(async () => {
    s = await start(MODEL);
    await send("POST", `${s.v4}/Items`, { ID: 1, Addr: { City: "A" } });
    await send("POST", `${s.v4}/Items`, { ID: 2 });
  });
  after(() => s.close());

  it("is served", async () => {
    const { status, body } = await get(`${s.v4}/Items(1)/Addr/City`);
    assert.equal(status, 200);
    assert.equal(body.value, "A");
    assert.match(body["@odata.context"], /Items\(1\)\/Addr\/City$/);
  });

  it("with its /$value", async () => {
    const res = await fetch(`${s.v4}/Items(1)/Addr/City/$value`);
    assert.equal(await res.text(), "A");
  });

  it("null, or in a complex value that's null, is a 204", async () => {
    assert.equal((await get(`${s.v4}/Items(1)/Addr/Zip`)).status, 204);
    assert.equal((await get(`${s.v4}/Items(2)/Addr/City`)).status, 204);
  });

  it("no such field is a 404 that says so", async () => {
    const { status, body } = await get(`${s.v4}/Items(1)/Addr/Nope`);
    assert.equal(status, 404);
    assert.match(body.error.message, /Nope/);
  });
});

describe("a $filter that isn't a valid condition", () => {
  let s: TestServer;
  before(async () => {
    s = await start(MODEL);
    await send("POST", `${s.v4}/Items`, { ID: 1, Qty: 1, Sh: "Red" });
  });
  after(() => s.close());

  const status = async (filter: string) =>
    (await get(`${s.v4}/Items?$filter=${encodeURIComponent(filter)}`)).status;

  for (const filter of [
    "Qty",
    "Name",
    "5",
    "'x'",
    "Group",
    "Group eq 5",
    "Group gt null",
    "Qty has 1",
    "Sh eq F.Color'Red'",
    "round(Addr) eq 1",
    "length(Addr) eq 1",
    "Addr eq 'x'",
    "Addr add 1 eq 1",
  ])
    it(`${filter} is a 400`, async () => {
      assert.equal(await status(filter), 400);
      const { body } = await get(
        `${s.v4}/Items?$filter=${encodeURIComponent(filter)}`,
      );
      assert.doesNotMatch(JSON.stringify(body), /object Object/);
    });

  for (const filter of [
    "Qty eq 1",
    "Sh eq F.Shade'Red'",
    "Group eq null",
    "contains(Name,'x')",
    "not contains(Name,'x')",
    "Addr eq null",
    "null",
    "true",
  ])
    it(`${filter} is fine`, async () => {
      assert.equal(await status(filter), 200);
    });
});

describe("an invalid $filter or $orderby, whatever rows there are", () => {
  let s: TestServer;
  before(async () => {
    s = await start(MODEL);
    await send("POST", `${s.v4}/Items`, {
      ID: 1,
      Name: "a",
      Qty: 1,
      Cm: "R,W",
      Col: "Red",
      Sh: "Red",
      Tags: ["secret"],
      Cols: ["Red"],
      Bools: [true],
      Addrs: [{ City: "x" }],
    });
    await send("POST", `${s.v4}/Kids`, { ID: 1, ItemID: 1 });
  });
  after(() => s.close());

  const filter = (text: string) =>
    get(`${s.v4}/Items?$select=ID&$filter=${encodeURIComponent(text)}`);

  for (const text of [
    "not Qty",
    "not Name",
    "Qty and true",
    "true and Qty",
    "true or Name",
    "not (true and Name)",
    "not Group",
    "Addr or true",
    "Kids/any(k:k/ID)",
    "Kids/all(k:k/ItemID)",
    "Addrs/any(a:a/City)",
    "Addrs/any(a:a)",
    "Tags/any(t:t)",
    "Cols/any(c:c)",
    "Kids/any(k:k)",
  ])
    it(`${text} -> 400: not a boolean condition`, async () => {
      const res = await filter(text);
      assert.equal(res.status, 400, JSON.stringify(res.body));
      assert.match(res.body.error.message, /condition/);
    });

  for (const text of [
    "not (Qty gt 0)",
    "true and not (Name eq 'z')",
    "null or Qty eq 1",
    "Bools/any(b:b)",
    "Bools/any(b:not b)",
    "Kids/any(k:k/ID gt 0)",
    "Kids/any()",
    "Addrs/any(a:a/City eq 'x')",
    "Addrs/any(a:a/City ne null and contains(a/City,'x'))",
    "Tags/any(t:t eq 'secret')",
    "Tags/any(t:contains(t,'e'))",
    "Kids/any(k:k/Item/Kids/any(j:j/ID eq k/ID))",
    "Addr eq null",
    "Group eq null",
    "Tags/$count gt 0",
  ])
    it(`${text} still is one`, async () => {
      const res = await filter(text);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.ok(res.body.value.length <= 1);
    });

  it("a field no complex item has is a 400", async () => {
    assert.equal((await filter("Addrs/any(a:a/Nope eq 'x')")).status, 400);
  });

  for (const text of [
    "Tags eq 'a'",
    "Tags ne 'a'",
    "Tags has 'a'",
    "Tags in (null)",
    "Tags in ('a')",
    "Qty in (Tags)",
    "Tags gt null",
    "Addrs eq 'a'",
    "Cols has F.Color'Red'",
    "Addrs/any(a:a eq 'x')",
  ])
    it(`${text} is a 400 that shows no row`, async () => {
      for (const res of [
        await filter(text),
        await get(
          `${s.v4}/Items?$filter=${encodeURIComponent(`${text} and ID eq 99`)}`,
        ),
      ]) {
        assert.equal(res.status, 400, JSON.stringify(res.body));
        assert.doesNotMatch(res.body.error.message, /secret/);
      }
    });

  it("on an empty set too", async () => {
    const empty = await start(MODEL);
    try {
      const res = await get(`${empty.v4}/Items?$filter=Tags eq 'a'`);
      assert.equal(res.status, 400);
    } finally {
      await empty.close();
    }
  });

  for (const text of [
    "Cols/any(c:c eq F.Shade'Red')",
    "Qty eq F.Color'Red'",
    "Name eq F.Color'Red'",
    "Tags/any(t:t eq F.Color'Red')",
    "Col eq Sh",
    "Sh ne Col",
    "Col in (Sh)",
    "Cols/any(c:c eq Sh)",
  ])
    it(`${text} -> 400: an enum literal against another type`, async () => {
      assert.equal((await filter(text)).status, 400);
    });

  for (const [text, found] of [
    ["Cols/any(c:c eq F.Color'Red')", 1],
    ["Col eq F.Color'Red'", 1],
    ["Col eq 1", 1],
    ["Cols/any(c:c eq Col)", 1],
    ["F.Color'Red' eq Col", 1],
    ["F.Color'Red' eq F.Color'Red'", 1],
    ["F.Color'Red' eq F.Color'Blue'", 0],
    ["F.Combo'R,W' has F.Combo'R'", 1],
    ["F.Combo'R,W' has F.Combo'X'", 0],
    ["F.Combo'RW' has F.Combo'W'", 1],
    ["F.Perm'R,W' has F.Perm'R'", 1],
    ["Cm has F.Combo'R'", 1],
    ["Cm has F.Combo'X'", 0],
  ] as const)
    it(`${text} finds ${found}`, async () => {
      const res = await filter(text);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.value.length, found);
    });

  for (const path of ["Tags", "Addrs", "Cols", "Perms", "Bools"])
    it(`$orderby=${path} is a 400`, async () => {
      const res = await get(`${s.v4}/Items?$orderby=${path}`);
      assert.equal(res.status, 400);
      assert.match(res.body.error.message, /has no value/);
    });
});

describe("a path into a complex value", () => {
  let s: TestServer;
  before(async () => {
    s = await start(MODEL);
    for (const row of [
      {
        ID: 1,
        Addr: { City: "Athens" },
        Place: {
          Addr: { City: "Zurich" },
          Col: "Red",
          Cols: ["Red", "Blue"],
          Stops: [{ Addr: { City: "Rome" } }],
        },
      },
      {
        ID: 2,
        Addr: { City: "Berlin" },
        Place: { Addr: { City: "Oslo" }, Col: "Blue", Cols: [], Stops: [] },
      },
      { ID: 3, Addr: { Zip: "1" } },
      { ID: 4 },
    ])
      assert.equal((await send("POST", `${s.v4}/Items`, row)).status, 201);
    await send("POST", `${s.v4}/Kids`, { ID: 1, ItemID: 1 });
  });
  after(() => s.close());

  const ids = async (query: string, root = s.v4) => {
    const { status, body } = await get(`${root}/Items?${query}`, {
      accept: "application/json",
    });
    assert.equal(status, 200, JSON.stringify(body));
    return (body.value ?? body.d.results ?? body.d).map(
      (r: { ID: number }) => r.ID,
    );
  };
  const filter = (text: string, root = s.v4) =>
    ids(`$select=ID&$filter=${encodeURIComponent(text)}`, root);

  for (const [text, found] of [
    ["Addr/City eq 'Athens'", [1]],
    ["$it/Addr/City eq 'Athens'", [1]],
    ["Addr/City ne 'Athens'", [2, 3, 4]],
    ["Addr/City eq null", [3, 4]],
    ["Addr/City ne null", [1, 2]],
    ["startswith(Addr/City,'Ber')", [2]],
    ["length(Addr/City) eq 6", [1, 2]],
    ["Addr/City in ('Athens','Berlin')", [1, 2]],
    ["Place/Addr/City eq 'Oslo'", [2]],
    ["Place/Addr/City eq null", [3, 4]],
    ["Place/Col eq F.Color'Blue'", [2]],
    ["Place/Col eq 1", [1]],
    ["Place/Cols/any(c:c eq F.Color'Blue')", [1]],
    ["Place/Cols/$count eq 2", [1]],
    ["Place/Addr ne null", [1, 2]],
    ["Addr eq null", [4]],
    ["Addrs/$count eq 0", [1, 2, 3, 4]],
    ["Place/Stops/any(p:p/Addr/City eq 'Rome')", [1]],
    ["Kids/any(k:k/Item/Addr/City eq 'Athens')", [1]],
  ] as const)
    it(`$filter=${text}`, async () => {
      assert.deepEqual(await filter(text), found);
    });

  for (const text of [
    "Addr/Nope eq 'x'",
    "Addr/City/Nope eq 'x'",
    "Place/Addr/Nope eq 'x'",
    "Addrs/City eq 'x'",
    "Addr/City",
    "Place/Addr eq 'x'",
    "Place/Cols eq 'x'",
    "Place/Col eq F.Shade'Red'",
    "Addr/City has 'x'",
    "Name/City eq 'x'",
    "Place/Stops/any(p:p/Addr/Nope eq 'x')",
    "Place/Stops/any(p:p/Addr/City)",
  ])
    it(`$filter=${text} is a 400 with no row to read`, async () => {
      const res = await get(
        `${s.v4}/Items?$filter=${encodeURIComponent(text)}`,
      );
      assert.equal(res.status, 400, JSON.stringify(res.body));
      assert.doesNotMatch(res.body.error.message, /Athens|Zurich/);
    });

  it("$orderby sorts by it, nulls first, and either way", async () => {
    assert.deepEqual(
      await ids("$select=ID&$orderby=Addr/City,ID"),
      [3, 4, 1, 2],
    );
    assert.deepEqual(
      await ids("$select=ID&$orderby=Addr/City desc,ID"),
      [2, 1, 3, 4],
    );
    assert.deepEqual(
      await ids("$select=ID&$orderby=Place/Addr/City,ID"),
      [3, 4, 2, 1],
    );
  });

  it("$orderby sorts an enum in one by its number", async () => {
    assert.deepEqual(
      await ids("$select=ID&$orderby=Place/Col desc,ID"),
      [2, 1, 3, 4],
    );
  });

  for (const path of ["Place/Addr", "Place/Cols", "Addr/Nope", "Addrs/City"])
    it(`$orderby=${path} is a 400`, async () => {
      assert.equal((await get(`${s.v4}/Items?$orderby=${path}`)).status, 400);
    });

  it("through a navigation, and in an $expand", async () => {
    const kids = await get(
      `${s.v4}/Kids?$filter=${encodeURIComponent("Item/Addr/City eq 'Athens'")}&$orderby=Item/Addr/City`,
    );
    assert.deepEqual(
      kids.body.value.map((k: { ID: number }) => k.ID),
      [1],
    );
    const items = await get(
      `${s.v4}/Items(1)/Kids?$filter=${encodeURIComponent("Item/Place/Addr/City eq 'Zurich'")}`,
    );
    assert.equal(items.body.value.length, 1);
  });

  it("in V2", async () => {
    assert.deepEqual(await filter("Addr/City eq 'Athens'", s.v2), [1]);
    assert.deepEqual(
      await ids("$orderby=Addr/City,ID&$select=ID", s.v2),
      [3, 4, 1, 2],
    );
  });

  it("in $apply's filter", async () => {
    const { status, body } = await get(
      `${s.v4}/Items?$apply=filter(Addr/City eq 'Athens')/aggregate($count as C)`,
    );
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(Number(body.value[0].C), 1);
  });

  // The rows, as $select writes them, without their ETags
  const selected = async (query: string) => {
    const { status, body } = await get(`${s.v4}/Items?$orderby=ID&${query}`);
    assert.equal(status, 200, JSON.stringify(body));
    return body;
  };

  it("$select picks its fields, and the context lists the path", async () => {
    const body = await selected("$select=ID,Addr/City");
    assert.match(body["@odata.context"], /#Items\(ID,Addr\/City\)$/);
    assert.deepEqual(body.value, [
      { ID: 1, Addr: { City: "Athens" } },
      { ID: 2, Addr: { City: "Berlin" } },
      { ID: 3, Addr: { City: null } },
      { ID: 4, Addr: null },
    ]);
  });

  it("$select goes into a nested complex value, and each item of a collection", async () => {
    const { value } = await selected(
      "$select=Place/Addr/City,Place/Col,Place/Stops/Addr/City",
    );
    assert.deepEqual(value[0], {
      ID: 1,
      Place: {
        Addr: { City: "Zurich" },
        Col: "Red",
        Stops: [{ Addr: { City: "Rome" } }],
      },
    });
    assert.deepEqual(value[3], { ID: 4, Place: null });
  });

  it("$select of a complex value whole, and a path into it, gives it whole", async () => {
    const { value } = await selected("$select=Addr/City,Addr");
    assert.deepEqual(value[2], { ID: 3, Addr: { City: null, Zip: "1" } });
  });

  it("$select of a path, on an entity and in an $expand", async () => {
    const one = await get(`${s.v4}/Items(1)?$select=Addr/City`);
    assert.match(one.body["@odata.context"], /#Items\(Addr\/City\)\/\$entity$/);
    assert.deepEqual(one.body.Addr, { City: "Athens" });
    const kids = await get(`${s.v4}/Kids?$expand=Item($select=Place/Addr)`);
    assert.equal(kids.status, 200, JSON.stringify(kids.body));
    const { "@odata.etag": _, ...item } = kids.body.value[0].Item;
    assert.deepEqual(item, {
      ID: 1,
      Place: { Addr: { City: "Zurich", Zip: null } },
    });
  });

  for (const [path, message] of [
    ["Addr/Nope", /Nope is not a property of Addr/],
    ["Addr/City/Nope", /City isn't a complex property/],
    ["Place/Cols/Red", /Cols isn't a complex property/],
    ["Name/City", /Name isn't a complex property/],
    ["Nope/City", /Nope is not a property or navigation of Item/],
    ["Addr/", /is not a property of Addr/],
    ["Kids/ID", /write \$expand=Kids\(\$select=ID\)/],
  ] as const)
    it(`$select=${path} is a 400 that says why`, async () => {
      const { status, body } = await get(`${s.v4}/Items?$select=${path}`);
      assert.equal(status, 400, JSON.stringify(body));
      assert.match(body.error.message, message);
    });

  it("$select of a path with an $apply that keeps the entities", async () => {
    const all = await selected("$apply=identity&$select=ID,Addr/City");
    assert.match(all["@odata.context"], /#Items\(ID,Addr\/City\)$/);
    assert.deepEqual(
      all.value.map(({ "@odata.etag": _, ...r }: Record<string, unknown>) => r),
      [
        { ID: 1, Addr: { City: "Athens" } },
        { ID: 2, Addr: { City: "Berlin" } },
        { ID: 3, Addr: { City: null } },
        { ID: 4, Addr: null },
      ],
    );
    const some = await selected(
      "$apply=filter(ID le 2)&$select=Place/Addr/City",
    );
    assert.deepEqual(
      some.value.map((r: { Place: unknown }) => r.Place),
      [{ Addr: { City: "Zurich" } }, { Addr: { City: "Oslo" } }],
    );
  });

  it("$select of a path beside aggregated rows, which don't have it", async () => {
    const { value } = await selected(
      "$apply=concat(aggregate($count as C),filter(ID eq 1))&$select=C,Addr/City",
    );
    assert.equal(Number(value[0].C), 4);
    assert.equal(value[0].Addr, undefined);
    assert.deepEqual(value[1].Addr, { City: "Athens" });
  });

  it("$select of a path that isn't one, with an $apply, is a 400 that says why", async () => {
    const { status, body } = await get(
      `${s.v4}/Items?$apply=identity&$select=Addr/Nope`,
    );
    assert.equal(status, 400);
    assert.match(body.error.message, /Nope is not a property of Addr/);
  });

  for (const apply of [
    "groupby((Addr/City))",
    "groupby((Place/Addr/City),aggregate($count as C))",
    "aggregate(Place/Addr/City with countdistinct as N)",
  ])
    it(`$apply=${apply} is a 501 that says a complex value is in the way`, async () => {
      const { status, body } = await get(`${s.v4}/Items?$apply=${apply}`);
      assert.equal(status, 501, JSON.stringify(body));
      assert.match(body.error.message, /complex property (Addr|Place)/);
    });

  it("$apply=groupby((Nope/City)) is still a 400", async () => {
    const { status } = await get(`${s.v4}/Items?$apply=groupby((Nope/City))`);
    assert.equal(status, 400);
  });

  it("$select with a type cast in its path is a 501", async () => {
    const { status } = await get(`${s.v4}/Items?$select=Place/F.Place/Col`);
    assert.equal(status, 501);
  });

  it("$select of a path is a 400 in V2, which selects a complex value whole", async () => {
    const { status } = await get(`${s.v2}/Items?$select=Addr/City`);
    assert.equal(status, 400);
    const whole = await get(`${s.v2}/Items(1)?$select=Addr`, {
      accept: "application/json",
    });
    assert.equal(whole.body.d.Addr.City, "Athens");
  });
});
