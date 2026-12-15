// $apply: its transformations (groupby, aggregate, compute, top and bottom, paths through
// navigations), and the values they meet (INF and NaN in a group, a percentage out of range).

import assert from "node:assert/strict";
import path from "node:path";
import { describe, it, before, after } from "node:test";
import { start, get, type TestServer } from "./helpers.ts";

// Decimals as strings, as UI5's V4 model asks for them
const IEEE754 = { Accept: "application/json;IEEE754Compatible=true" };

describe("$apply", () => {
  let s: TestServer;
  before(async () => {
    s = await start();
  });
  after(() => s.close());

  const apply = (query: string, path = "PurchaseOrderSet") =>
    get(`${s.v4}/${path}?${query}`, IEEE754);

  it("groupby with aggregate -> a row per group, with a context listing its properties", async () => {
    const r = await apply(
      "$apply=groupby((Currency),aggregate(TotalAmount with sum as Total,$count as Count))",
    );
    assert.equal(r.status, 200);
    assert.equal(
      r.body["@odata.context"],
      "/odata/v4/T/$metadata#PurchaseOrderSet(Currency,Total,Count)",
    );
    assert.deepEqual(r.body.value, [
      { Currency: "EUR", Total: "59800.50", Count: "3" },
      { Currency: "USD", Total: "9460.74", Count: "2" },
    ]);
  });

  it("aggregate -> one row, with sum, average, min, max and countdistinct", async () => {
    const r = await apply(
      "$apply=filter(Status ne 'Cancelled')/aggregate(TotalAmount with sum as Total," +
        "TotalAmount with average as Average,TotalAmount with min as Min," +
        "TotalAmount with max as Max,Supplier with countdistinct as Suppliers)",
    );
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.value, [
      {
        Total: "68700.49",
        Average: "17175.1225",
        Min: "2100.00",
        Max: "45200.50",
        Suppliers: "4",
      },
    ]);
  });

  it("sums decimals exactly, and as numbers without IEEE754Compatible", async () => {
    const r = await get(
      `${s.v4}/PurchaseOrderSet('4500000001')/Items?$apply=aggregate(NetPrice with sum as Total)`,
    );
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.value, [{ Total: 37.5 }]);
  });

  it("over no rows: aggregate gives a row of nulls and a zero count, groupby no rows", async () => {
    const none = "filter(Status eq 'none')";
    const r = await apply(
      `$apply=${none}/aggregate(TotalAmount with sum as Total,$count as Count)`,
    );
    assert.deepEqual(r.body.value, [{ Total: null, Count: "0" }]);
    const g = await apply(`$apply=${none}/groupby((Currency))`);
    assert.deepEqual(g.body.value, []);
  });

  it("the other query options work on the result, aliases included", async () => {
    const r = await apply(
      "$apply=groupby((CompanyCode,Currency))&$orderby=CompanyCode desc&$count=true&$top=2",
    );
    assert.equal(r.body["@odata.count"], 3);
    assert.deepEqual(r.body.value, [
      { CompanyCode: "3000", Currency: "USD" },
      { CompanyCode: "2000", Currency: "USD" },
    ]);
    for (const query of [
      "$apply=groupby((Currency),aggregate(TotalAmount with sum as Total))&$filter=Total gt 10000",
      "$apply=groupby((Currency),aggregate(TotalAmount with sum as Total))/filter(Total gt 10000)",
    ]) {
      const f = await apply(query);
      assert.deepEqual(f.body.value, [{ Currency: "EUR", Total: "59800.50" }]);
    }
    const c = await get(
      `${s.v4}/PurchaseOrderSet/$count?$apply=groupby((Currency))`,
    );
    assert.equal(c.body, "2");
  });

  // UI5's leaf rows: the entities themselves (identity), with a count in a row of its own
  it("expands the entities in the result, with their own options", async () => {
    const r = await apply(
      "$apply=filter(Status eq 'Open')/concat(aggregate($count as UI5__count),identity)" +
        "&$expand=Items($select=Material)&$select=PurchaseOrderId,TotalAmount,UI5__count",
    );
    assert.equal(r.status, 200);
    // Each entity has its key, its expanded items too; the aggregated row has none
    const item = (order: string, position: string, material: string) => ({
      PurchaseOrderId: order,
      ItemPosition: position,
      Material: material,
    });
    assert.deepEqual(r.body.value, [
      { UI5__count: "2" },
      {
        PurchaseOrderId: "4500000001",
        TotalAmount: "12500.00",
        Items: [
          item("4500000001", "0001", "MAT-1001"),
          item("4500000001", "0002", "MAT-1002"),
        ],
      },
      {
        PurchaseOrderId: "4500000004",
        TotalAmount: "2100.00",
        Items: [item("4500000004", "0001", "MAT-4001")],
      },
    ]);

    // A groupby's filter passes the entities on too
    const filtered = await apply(
      "$apply=groupby((Currency),filter($these/aggregate(TotalAmount with sum) gt 50000))" +
        "&$expand=Items($top=1;$select=ItemPosition)&$select=PurchaseOrderId&$top=1",
    );
    assert.deepEqual(filtered.body.value, [
      {
        PurchaseOrderId: "4500000001",
        Items: [{ PurchaseOrderId: "4500000001", ItemPosition: "0001" }],
      },
    ]);

    for (const [query, message] of [
      [
        "$apply=groupby((Currency))&$expand=Items",
        /\$expand needs entities in the \$apply result/,
      ],
      [
        "$apply=concat(aggregate($count as C),groupby((Currency)))&$expand=Items",
        /\$expand needs entities/,
      ],
      ["$apply=identity&$expand=Nope", /Nope is not a navigation property/],
    ] as const) {
      const bad = await apply(query);
      assert.equal(bad.status, 400, query);
      assert.match(bad.body.error.message, message, query);
    }
  });

  // Order amounts: 12500.00, 45200.50, 8899.99, 2100.00 and 560.75, 69261.24 in all
  it("topcount, bottomcount, topsum, bottomsum, toppercent and bottompercent", async () => {
    const ids = async (transformation: string) => {
      const r = await apply(`$apply=${transformation}&$select=PurchaseOrderId`);
      assert.equal(r.status, 200, transformation);
      return r.body.value.map((o: { PurchaseOrderId: string }) =>
        o.PurchaseOrderId.slice(-1),
      );
    };
    assert.deepEqual(await ids("topcount(2,TotalAmount)"), ["2", "1"]);
    assert.deepEqual(await ids("bottomcount(1,TotalAmount)"), ["5"]);
    // 45200.50 is less than 50000, and 45200.50 + 12500.00 isn't
    assert.deepEqual(await ids("topsum(50000,TotalAmount)"), ["2", "1"]);
    assert.deepEqual(await ids("bottomsum(3000,TotalAmount)"), ["5", "4", "3"]);
    assert.deepEqual(await ids("topsum(0,TotalAmount)"), []);
    // 60% of the total is 41556.74; 10% is 6926.12
    assert.deepEqual(await ids("toppercent(60,TotalAmount)"), ["2"]);
    assert.deepEqual(await ids("bottompercent(10,TotalAmount)"), [
      "5",
      "4",
      "3",
    ]);
    assert.deepEqual(
      await ids("filter(Currency eq 'USD')/topcount(5,TotalAmount)"),
      ["3", "5"],
    );

    // By an alias, after a groupby, and by a path
    const byAlias = await apply(
      "$apply=groupby((Currency),aggregate(TotalAmount with sum as Total))/topcount(1,Total)",
    );
    assert.deepEqual(byAlias.body.value, [
      { Currency: "EUR", Total: "59800.50" },
    ]);
    const byPath = await apply(
      "$apply=bottomcount(1,PurchaseOrder/TotalAmount)&$select=PurchaseOrderId,ItemPosition",
      "PurchaseOrderItemSet",
    );
    assert.deepEqual(byPath.body.value, [
      { PurchaseOrderId: "4500000005", ItemPosition: "0001" },
    ]);

    for (const [query, message] of [
      [
        "$apply=topsum(1,Supplier)",
        /topsum needs a number, and Supplier is Edm.String/,
      ],
      ["$apply=topcount(1,Nope)", /Unknown property Nope/],
      ["$apply=topcount(-1,TotalAmount)", /Invalid \$apply/],
      ["$apply=topcount(1.5,TotalAmount)", /Invalid \$apply/],
      ["$apply=toppercent(101,TotalAmount)", /a percentage is 0 to 100/],
      ["$apply=topsum(10)", /Invalid \$apply/],
    ] as const) {
      const r = await apply(query);
      assert.equal(r.status, 400, query);
      assert.match(r.body.error.message, message, query);
    }
  });

  // A path through single-valued navigations: the order of each item. The response nests it
  it("groups and aggregates by a path, nested in the response", async () => {
    const r = await apply(
      "$apply=groupby((PurchaseOrder/Status),aggregate(NetPrice with sum as Total,$count as Count))" +
        "&$orderby=PurchaseOrder/Status desc&$top=2",
      "PurchaseOrderItemSet",
    );
    assert.equal(r.status, 200);
    assert.equal(
      r.body["@odata.context"],
      "/odata/v4/T/$metadata#PurchaseOrderItemSet(PurchaseOrder(Status),Total,Count)",
    );
    assert.deepEqual(r.body.value, [
      { PurchaseOrder: { Status: "Open" }, Total: "38.20", Count: "3" },
      { PurchaseOrder: { Status: "Completed" }, Total: "408.49", Count: "2" },
    ]);

    const filtered = await apply(
      "$apply=groupby((PurchaseOrder/Currency,Unit))" +
        "&$filter=PurchaseOrder/Currency eq 'EUR'&$select=PurchaseOrder,Unit",
      "PurchaseOrderItemSet",
    );
    assert.deepEqual(filtered.body.value, [
      { PurchaseOrder: { Currency: "EUR" }, Unit: "EA" },
      { PurchaseOrder: { Currency: "EUR" }, Unit: "TO" },
    ]);

    const max = await apply(
      "$apply=aggregate(PurchaseOrder/TotalAmount with max as Max)",
      "PurchaseOrderItemSet",
    );
    assert.deepEqual(max.body.value, [{ Max: "45200.50" }]);

    for (const [query, message] of [
      [
        "$apply=groupby((PurchaseOrder/Nope))",
        /Unknown property PurchaseOrder\/Nope/,
      ],
      [
        "$apply=groupby((Nope/Status))",
        /Nope in Nope\/Status is not a navigation/,
      ],
    ] as const) {
      const bad = await apply(query, "PurchaseOrderItemSet");
      assert.equal(bad.status, 400, query);
      assert.match(bad.body.error.message, message, query);
    }
  });

  it("a mistake -> 400", async () => {
    for (const [query, message] of [
      ["$apply=groupby((Nope))", /^Unknown property Nope on PurchaseOrder$/],
      [
        "$apply=aggregate(Supplier with sum as S)",
        /sum needs a number, and Supplier is Edm.String/,
      ],
      [
        "$apply=aggregate(TotalAmount with sum as Currency)",
        /alias Currency is already in use/,
      ],
      [
        "$apply=aggregate(TotalAmount with median as M)",
        /unknown aggregation method median/,
      ],
      ["$apply=groupby(Currency)", /^Invalid \$apply/],
      [
        "$apply=aggregate(TotalAmount)",
        /TotalAmount is not a custom aggregate of PurchaseOrder/,
      ],
      [
        "$apply=groupby((Currency))/filter(Status eq 'Open')",
        /^Unknown property Status/,
      ],
    ] as const) {
      const r = await apply(query);
      assert.equal(r.status, 400, query);
      assert.match(r.body.error.message, message, query);
    }
    const one = await apply(
      "$apply=groupby((Currency))",
      "PurchaseOrderSet('4500000001')",
    );
    assert.equal(one.status, 400);
  });

  it("compute adds a property the transformations after it use", async () => {
    const r = await apply(
      "$apply=compute(TotalAmount mul 2 as Doubled)/filter(Doubled gt 20000)/orderby(Doubled desc)&$select=PurchaseOrderId,Doubled",
    );
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.value, [
      { PurchaseOrderId: "4500000002", Doubled: "90401" },
      { PurchaseOrderId: "4500000001", Doubled: "25000" },
    ]);

    const byMonth = await apply(
      "$apply=compute(month(OrderDate) as Month)/groupby((Month),aggregate($count as Count))",
    );
    assert.deepEqual(byMonth.body.value, [
      { Month: 1, Count: "1" },
      { Month: 2, Count: "2" },
      { Month: 3, Count: "2" },
    ]);

    // Its rows are copies with a property more, not entities to expand
    const expanded = await apply(
      "$apply=compute(TotalAmount mul 2 as Doubled)&$expand=Items",
    );
    assert.equal(expanded.status, 400);
    for (const query of [
      "$apply=compute(TotalAmount mul 2)",
      "$apply=compute(Nope mul 2 as X)",
      "$apply=compute(Status add 1 as X)",
    ]) {
      const bad = await apply(query);
      assert.equal(bad.status, 400, query);
      assert.match(bad.body.error.message, /\$apply/, query);
    }
  });

  it("topcount and the others by an expression; a count by any value", async () => {
    const ids = async (transformation: string) => {
      const r = await apply(`$apply=${transformation}&$select=PurchaseOrderId`);
      assert.equal(r.status, 200, transformation);
      return r.body.value.map((o: { PurchaseOrderId: string }) =>
        o.PurchaseOrderId.slice(-1),
      );
    };
    assert.deepEqual(await ids("topcount(1,TotalAmount mul -1)"), ["5"]);
    assert.deepEqual(await ids("topcount(1,-TotalAmount)"), ["5"]);
    // Nordic Steel AB has 15 characters, Acme Components Ltd 19
    assert.deepEqual(await ids("bottomcount(2,length(Supplier))"), ["2", "1"]);
    assert.deepEqual(await ids("topsum(15000,TotalAmount div 2)"), ["2"]);
    // Text alphabetically, dates by time
    assert.deepEqual(await ids("topcount(1,Supplier)"), ["5"]);
    assert.deepEqual(await ids("bottomcount(1,OrderDate)"), ["1"]);

    for (const [query, message] of [
      ["$apply=topsum(1,concat(Supplier,'x'))", /topsum needs a number/],
      ["$apply=topcount(1,Nope mul 2)", /Unknown property Nope/],
    ] as const) {
      const r = await apply(query);
      assert.equal(r.status, 400, query);
      assert.match(r.body.error.message, message, query);
    }
  });

  it("groupby runs any sequence on each group", async () => {
    // The highest order of each currency: still entities, which $expand expands
    const top = await apply(
      "$apply=groupby((Currency),topcount(1,TotalAmount))&$select=PurchaseOrderId&$expand=Items($select=Material)",
    );
    assert.equal(top.status, 200);
    assert.deepEqual(
      top.body.value.map((o: { PurchaseOrderId: string; Items: unknown[] }) => [
        o.PurchaseOrderId,
        o.Items.length,
      ]),
      [
        ["4500000002", 2],
        ["4500000003", 2],
      ],
    );

    // Rows a sequence makes get the group's values
    const totals = await apply(
      "$apply=groupby((Currency),aggregate(TotalAmount with sum as Total)/filter(Total gt 10000))",
    );
    assert.deepEqual(totals.body.value, [
      { Currency: "EUR", Total: "59800.50" },
    ]);

    // $these is the group in each filter of the sequence
    const big = await apply(
      "$apply=groupby((Currency),filter($these/aggregate($count) gt 2)/top(1))&$select=PurchaseOrderId",
    );
    assert.deepEqual(big.body.value, [{ PurchaseOrderId: "4500000001" }]);
  });

  it("a path through a collection navigation: a row for each related entity", async () => {
    const r = await apply(
      "$apply=groupby((Items/Currency),aggregate(Items/NetPrice with sum as Total,$count as Count))",
    );
    assert.equal(r.status, 200);
    assert.equal(
      r.body["@odata.context"],
      "/odata/v4/T/$metadata#PurchaseOrderSet(Items(Currency),Total,Count)",
    );
    assert.deepEqual(r.body.value, [
      { Items: [{ Currency: "EUR" }], Total: "7438.70", Count: "5" },
      { Items: [{ Currency: "USD" }], Total: "969.24", Count: "3" },
    ]);

    // Aggregated without grouping by it: the values of all the related entities
    const all = await apply(
      "$apply=filter(Status eq 'Open')/aggregate(Items/NetPrice with max as Max,Items/NetPrice with sum as Total,$count as Orders)",
    );
    assert.deepEqual(all.body.value, [
      { Max: "22.50", Total: "38.20", Orders: "2" },
    ]);

    const ranked = await apply("$apply=topcount(1,Items/NetPrice)");
    assert.equal(ranked.status, 400);
  });

  it("what isn't supported -> 501, never ignored", async () => {
    for (const query of [
      "$apply=aggregate(TotalAmount with Custom.median as M)",
      "$apply=groupby((Items/PurchaseOrder/Items/Material))",
    ]) {
      const r = await apply(query);
      assert.equal(r.status, 501, query);
    }
  });
});

describe("$apply groupby over INF, -INF and NaN", () => {
  let s: TestServer;
  before(async () => {
    s = await start(
      path.join(import.meta.dirname, "fixtures", "SpecialFloats"),
    );
  });
  after(() => s.close());

  it("each is a group of its own, like any other value", async () => {
    const r = await get(
      `${s.v4}/Ms?$apply=groupby((V),aggregate($count as C))&$orderby=V`,
    );
    assert.equal(r.status, 200);
    assert.deepEqual(
      r.body.value.map((g: { V: unknown; C: unknown }) => [g.V, Number(g.C)]),
      [
        ["-INF", 1],
        [1.5, 1],
        ["INF", 1],
        ["NaN", 1],
      ],
    );
  });

  it("countdistinct counts them as three values", async () => {
    const r = await get(
      `${s.v4}/Ms?$apply=aggregate(V with countdistinct as N)`,
    );
    assert.equal(Number(r.body.value[0].N), 4);
  });
});

describe("toppercent and bottompercent take 0 to 100", () => {
  let s: TestServer;
  before(async () => (s = await start()));
  after(() => s.close());

  it("a negative one is a 400", async () => {
    for (const method of ["toppercent", "bottompercent"]) {
      const res = await get(
        `${s.v4}/PurchaseOrderSet?$apply=${method}(-5,TotalAmount)`,
      );
      assert.equal(res.status, 400, method);
    }
  });
});
