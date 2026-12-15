// $apply as apps use it: custom aggregates, the requests UI5's V4 model sends, and $apply on
// an operation's result.

import assert from "node:assert/strict";
import path from "node:path";
import { describe, it, before, after } from "node:test";
import { start, get, send, type TestServer } from "./helpers.ts";

// Decimals as strings, as UI5's V4 model asks for them
const IEEE754 = { Accept: "application/json;IEEE754Compatible=true" };

// Aggregation.CustomAggregate inline on the type (Amount, Currency), and on the set in an
// <Annotations> block (Quantity); UI5 asks for these with no "with"
describe("$apply with custom aggregates", () => {
  let s: TestServer;
  before(async () => {
    s = await start(
      path.join(import.meta.dirname, "fixtures", "AggregationSrv"),
    );
  });
  after(() => s.close());

  const apply = (query: string) => get(`${s.v4}/Sales?${query}`, IEEE754);

  it("sums a number, and gives the unit the rows share, or null when they differ", async () => {
    const r = await apply(
      "$apply=groupby((Country),aggregate(Amount,Currency,Quantity))",
    );
    assert.equal(r.status, 200);
    assert.equal(
      r.body["@odata.context"],
      "/odata/v4/T/$metadata#Sales(Country,Amount,Currency,Quantity)",
    );
    assert.deepEqual(r.body.value, [
      { Country: "Germany", Amount: "300.30", Currency: "EUR", Quantity: 7 },
      { Country: "France", Amount: "50.00", Currency: "EUR", Quantity: 1 },
      { Country: "USA", Amount: "80.00", Currency: "USD", Quantity: 2 },
    ]);
    const total = await apply("$apply=aggregate(Amount,Currency)");
    assert.deepEqual(total.body.value, [{ Amount: "430.30", Currency: null }]);
  });

  it("averages decimals exactly, rounding one that doesn't end", async () => {
    const r = await apply(
      "$apply=groupby((Country),aggregate(Amount with average as Avg,Quantity with average as Qty))",
    );
    assert.deepEqual(r.body.value, [
      { Country: "Germany", Avg: "150.15", Qty: "3.5" },
      { Country: "France", Avg: "50", Qty: "1" },
      { Country: "USA", Avg: "80", Qty: "2" },
    ]);
    const thirds = await apply(
      "$apply=filter(Country ne 'USA')/aggregate(Amount with average as Avg)",
    );
    assert.deepEqual(thirds.body.value, [{ Avg: "116.766666666666666667" }]);
  });

  it("takes an alias, and mixes with the standard methods", async () => {
    const r = await apply(
      "$apply=filter(Currency eq 'EUR')/aggregate(Amount as Total,Amount with max as Max)&$filter=Total gt 0",
    );
    assert.deepEqual(r.body.value, [{ Total: "350.30", Max: "200.20" }]);
  });

  it("a property that isn't one -> 400", async () => {
    const r = await apply("$apply=aggregate(Country)");
    assert.equal(r.status, 400);
    assert.match(
      r.body.error.message,
      /Country is not a custom aggregate of Sales/,
    );
  });
});

// What UI5's V4 model sends for an aggregated table (see sap/ui/model/odata/v4/lib/
// _AggregationHelper.js): the rows it shows, and a concat with rows of their own for the
// count, min and max, the grand total and the leaves
describe("$apply as UI5 sends it", () => {
  let s: TestServer;
  before(async () => {
    s = await start(
      path.join(import.meta.dirname, "fixtures", "AggregationSrv"),
    );
  });
  after(() => s.close());

  const apply = (query: string) => get(`${s.v4}/Sales?${query}`, IEEE754);

  it("count, min and max in a row of their own, then a page of groups", async () => {
    const r = await apply(
      "$apply=groupby((Country),aggregate(Amount,Currency))/orderby(Country)" +
        "/concat(aggregate(Amount with min as UI5min__Amount,Amount with max as UI5max__Amount," +
        "$count as UI5__count),skip(1)/top(1))",
    );
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.value, [
      { UI5min__Amount: "50.00", UI5max__Amount: "300.30", UI5__count: "3" },
      { Country: "Germany", Amount: "300.30", Currency: "EUR" },
    ]);
  });

  it("leaves and the grand total before the groups", async () => {
    const r = await apply(
      "$apply=concat(groupby((Country))/aggregate($count as UI5__leaves)," +
        "aggregate(Amount as UI5grand__Amount,Currency)," +
        "groupby((Country),aggregate(Amount,Currency))/orderby(Amount desc)/top(2))",
    );
    assert.deepEqual(r.body.value, [
      { UI5__leaves: "3" },
      { UI5grand__Amount: "430.30", Currency: null },
      { Country: "Germany", Amount: "300.30", Currency: "EUR" },
      { Country: "USA", Amount: "80.00", Currency: "USD" },
    ]);
  });

  it("search and identity: the entities themselves, with $select", async () => {
    const r = await apply(
      "$apply=search(Germany)/concat(aggregate($count as UI5__count),identity)" +
        "&$select=ID,Amount,UI5__count",
    );
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.value, [
      { UI5__count: "2" },
      { ID: 1, Amount: "100.10" },
      { ID: 2, Amount: "200.20" },
    ]);
    const unknown = await apply("$apply=identity&$select=Nope");
    assert.equal(unknown.status, 400);
    assert.match(
      unknown.body.error.message,
      /Nope is not a property of the \$apply result/,
    );
  });

  // As a Fiori Elements V4 analytical table sent them: with no grouping, grouped (with the
  // leaves, the grand total and subtotals), and one group expanded
  it("a Fiori Elements analytical table's requests", async () => {
    const flat = await apply(
      "$apply=concat(aggregate(Amount,Currency)," +
        "groupby((Country,Currency,ID),aggregate(Amount))" +
        "/concat(aggregate($count as UI5__count),top(139)))",
    );
    assert.equal(flat.status, 200);
    assert.deepEqual(flat.body.value.slice(0, 3), [
      { Amount: "430.30", Currency: null },
      { UI5__count: "5" },
      { Country: "Germany", Currency: "EUR", ID: 1, Amount: "100.10" },
    ]);
    assert.equal(flat.body.value.length, 7);

    const grouped = await apply(
      "$apply=concat(groupby((Country,Currency,ID))/aggregate($count as UI5__leaves)," +
        "aggregate(Amount,Currency)," +
        "groupby((Country),aggregate(Amount,Currency))" +
        "/concat(aggregate($count as UI5__count),top(139)))",
    );
    assert.deepEqual(grouped.body.value, [
      { UI5__leaves: "5" },
      { Amount: "430.30", Currency: null },
      { UI5__count: "3" },
      { Country: "Germany", Amount: "300.30", Currency: "EUR" },
      { Country: "France", Amount: "50.00", Currency: "EUR" },
      { Country: "USA", Amount: "80.00", Currency: "USD" },
    ]);

    const group = await apply(
      "$apply=filter(Country eq 'USA')/groupby((Currency,ID),aggregate(Amount))" +
        "&$count=true&$skip=0&$top=139",
    );
    assert.equal(group.body["@odata.count"], 2);
    assert.deepEqual(group.body.value, [
      { Currency: "USD", ID: 4, Amount: "80.00" },
      { Currency: "USD", ID: 5, Amount: null },
    ]);
  });

  // $$filterOnAggregate: the countries whose Amount adds up to more than 100, then grouped
  it("filtering groups on their aggregated values, with $these/aggregate", async () => {
    const r = await apply(
      "$apply=groupby((Country),filter($these/aggregate(Amount) gt 100))" +
        "/groupby((Country),aggregate(Amount,Currency))",
    );
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.value, [
      { Country: "Germany", Amount: "300.30", Currency: "EUR" },
    ]);

    // With a unit's filter on the rows, as UI5 adds one, and a standard method and $count.
    // USA has two rows, one with no Amount.
    const mixed = await apply(
      "$apply=groupby((Country,Currency),filter(Currency eq 'USD' or " +
        "$these/aggregate(Amount with sum) ge 300 and $these/aggregate($count) eq 2))" +
        "/groupby((Country),aggregate(Amount))",
    );
    assert.deepEqual(mixed.body.value, [
      { Country: "Germany", Amount: "300.30" },
      { Country: "USA", Amount: "80.00" },
    ]);

    // With no $these, the filter is on each group's rows
    const rows = await apply(
      "$apply=groupby((Country),filter(Amount gt 100))&$select=ID",
    );
    assert.deepEqual(rows.body.value, [{ ID: 1 }, { ID: 2 }]);
  });

  it("$these/aggregate outside a groupby's filter, or a wrong one -> 400", async () => {
    for (const [query, message] of [
      [
        "$filter=$these/aggregate(Amount) gt 1",
        /only allowed in a groupby's filter/,
      ],
      [
        "$apply=groupby((Country),filter($these/aggregate(Nope) gt 1))",
        /Nope is not a custom aggregate/,
      ],
      [
        "$apply=groupby((Country),filter($these/aggregate(Country with sum) gt 1))",
        /sum needs a number/,
      ],
      [
        "$apply=groupby((Country),filter($these/aggregate(Amount,Quantity) gt 1))",
        /takes one aggregate/,
      ],
      [
        "$apply=groupby((Country),filter($these/aggregate(Amount gt 1))",
        /Unterminated \$these\/aggregate/,
      ],
    ] as const) {
      const r = await apply(query);
      assert.equal(r.status, 400, query);
      assert.match(r.body.error.message, message, query);
    }
  });

  it("a mistake -> 400", async () => {
    for (const query of [
      "$apply=top(-1)",
      "$apply=skip(x)",
      "$apply=concat(identity)",
      "$apply=identity()",
    ]) {
      const r = await apply(query);
      assert.equal(r.status, 400, query);
    }
  });
});

// An operation's result, when it's a collection of entities
describe("$apply on an operation", () => {
  let s: TestServer;
  const logs: string[] = [];
  before(async () => {
    s = await start(
      path.join(import.meta.dirname, "fixtures", "OperationsV2"),
      {
        log: (line) => logs.push(line),
      },
    );
  });
  after(() => s.close());

  it("transforms a function's collection of entities", async () => {
    const r = await get(
      `${s.v4}/GetOpenOrders()?$apply=groupby((Status),aggregate(Amount with sum as Total))`,
      IEEE754,
    );
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.value, [
      { Status: "Open", Total: "1200.00" },
      { Status: "Approved", Total: "450.50" },
    ]);
    const filtered = await get(
      `${s.v4}/GetOpenOrders()?$apply=filter(Amount gt 1000)&$count=true&$select=PurchaseOrderId`,
    );
    assert.equal(filtered.body["@odata.count"], 1);
    assert.deepEqual(filtered.body.value, [{ PurchaseOrderId: "4500000001" }]);
  });

  it("on any other result -> 400, before an action runs", async () => {
    for (const u of [
      "GetOrderDates()?$apply=identity",
      "GetStatusText()?$apply=identity",
    ]) {
      const r = await get(`${s.v4}/${u}`);
      assert.equal(r.status, 400, u);
      assert.match(r.body.error.message, /applies to a collection of entities/);
    }
    logs.length = 0;
    const action = await send(
      "POST",
      `${s.v4}/PurchaseOrderSet('4500000001')/ZPO_SRV.ApprovePurchaseOrder?$apply=identity`,
      {},
    );
    assert.equal(action.status, 400);
    assert.deepEqual(
      logs.filter((l) => l.includes("ApprovePurchaseOrder")),
      [],
    );
  });
});
