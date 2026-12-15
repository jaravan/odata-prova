import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../lib/app.ts";
import { writeMockData } from "../lib/mock-data.ts";
import { start, get, PO_MODEL, type TestServer } from "./helpers.ts";
import type { Row } from "../lib/model.ts";
import { loadConfig } from "../lib/config.ts";
import { resolveMockRules } from "../lib/mock-rules.ts";
import { sourceOf } from "../lib/mock-sources.ts";
import { EUR_RATES, RATES_DATE } from "../lib/exchange-rates.ts";

const FIXTURES = path.join(import.meta.dirname, "fixtures");
const NORTHWIND_V4 = path.join(FIXTURES, "real", "NorthwindV4");

function load(modelDir: string, mockRows?: number) {
  return createApp({
    modelDir,
    v2Path: "/v2",
    v4Path: "/v4",
    log: () => {},
    mockRows,
  });
}

// A copy of a model in a temporary folder, with only the given seed files
function modelCopy(from: string, seedFiles: string[] = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mock-"));
  fs.copyFileSync(
    path.join(from, "metadata.xml"),
    path.join(dir, "metadata.xml"),
  );
  if (seedFiles.length) fs.mkdirSync(path.join(dir, "data"));
  for (const f of seedFiles)
    fs.copyFileSync(path.join(from, "data", f), path.join(dir, "data", f));
  return dir;
}

describe("mock data", () => {
  it("is off unless asked for", () => {
    const { store } = load(path.join(FIXTURES, "cap"));
    assert.deepEqual(store.rows("PurchaseOrderSet"), []);
    assert.deepEqual(store.generated, []);
  });

  it("fills every entity set without a seed file, and leaves seeded ones alone", () => {
    const { store } = load(path.join(FIXTURES, "real", "TripPin"), 5);
    assert.equal(store.rows("People").length, 1); // People.json
    for (const set of ["Photos", "Airlines", "Airports"])
      assert.equal(store.rows(set).length, 5, set);
    // The contained sets of Person.Trips and Trip.PlanItems too
    assert.deepEqual(store.generated, [
      "Photos",
      "Airlines",
      "Airports",
      "People-Trips",
      "People-Trips-PlanItems",
    ]);
  });

  it("is the same on every start", () => {
    assert.deepEqual(
      load(NORTHWIND_V4, 10).store.sets(),
      load(NORTHWIND_V4, 10).store.sets(),
    );
  });

  it("respects MaxLength, Scale and Precision, and gives every row a unique key", () => {
    for (const dir of [
      "real/NorthwindV2",
      "real/NorthwindV4",
      "real/TripPin",
      "cap",
    ]) {
      const { model, store } = load(path.join(FIXTURES, dir), 30);
      for (const set of store.generated) {
        const type = model.entityTypes[model.entitySets[set].entityType];
        const keys = store
          .rows(set)
          .map((row) => JSON.stringify(type.keys.map((k) => row[k])));
        assert.equal(
          new Set(keys).size,
          keys.length,
          `${dir} ${set}: duplicate keys`,
        );
        for (const row of store.rows(set)) {
          // The facets are strings, as in the XML (MaxLength can be "max")
          for (const p of Object.values(type.properties)) {
            const v = row[p.name];
            if (Number(p.maxLength) > 0 && typeof v === "string")
              assert.ok(
                v.length <= Number(p.maxLength),
                `${dir} ${set}.${p.name}: '${v}' over MaxLength ${p.maxLength}`,
              );
            // A decimal is a string in the store
            if (
              p.type === "Edm.Decimal" &&
              /^\d+$/.test(p.scale ?? "") &&
              v !== null
            )
              assert.match(
                v as string,
                new RegExp(
                  `^-?\\d+${Number(p.scale) > 0 ? `\\.\\d{${p.scale}}` : ""}$`,
                ),
                `${dir} ${set}.${p.name}`,
              );
            if (
              p.type === "Edm.Decimal" &&
              /^\d+$/.test(p.precision ?? "") &&
              v !== null
            )
              assert.ok(
                (v as string).replace(/\D/g, "").replace(/^0+(?=\d)/, "")
                  .length <= Number(p.precision),
                `${dir} ${set}.${p.name}: ${v}`,
              );
          }
        }
      }
    }
  });

  it("picks values that fit the property's name", () => {
    const { store } = load(path.join(FIXTURES, "cap"), 5);
    for (const row of store.rows("PurchaseOrderSet")) {
      assert.match(row.Currency as string, /^[A-Z]{3}$/);
      // In last year (see DATE_YEAR in generate.ts)
      assert.match(
        row.OrderDate as string,
        new RegExp(`^${new Date().getUTCFullYear() - 1}-\\d{2}-\\d{2}$`),
      );
    }
  });

  it("gives a row's place, currency and company code from one location", () => {
    const northwind = load(path.join(FIXTURES, "real", "NorthwindV2"), 40);
    const customers = northwind.store.rows("Customers");
    assert.ok(together(customers, "City", "Country") > 3);
    together(customers, "City", "Region");
    for (const row of customers)
      if (row.Country === "Germany")
        assert.match(row.PostalCode as string, /^\d{5}$/);
      else if (row.Country === "United Kingdom")
        assert.match(
          row.PostalCode as string,
          /^[A-Z]{1,2}\d[A-Z]? \d[A-Z]{2}$/,
        );
    together(northwind.store.rows("Orders"), "ShipCity", "ShipCountry");

    const orders = load(modelCopy(PO_MODEL), 40).store.rows("PurchaseOrderSet");
    assert.ok(together(orders, "CompanyCode", "Currency") > 3);

    // Inside a complex value too
    const partners = load(modelCopy(path.join(FIXTURES, "GatewaySrv")), 40)
      .store.rows("BusinessPartnerSet")
      .map((row) => row.Address as Row);
    together(partners, "City", "Country");
  });

  it("gives a row's names and email addresses from one person", () => {
    const people = load(
      modelCopy(path.join(FIXTURES, "real", "TripPin")),
      20,
    ).store.rows("People");
    for (const row of people) {
      const local = `${row.FirstName}.${row.LastName}`.toLowerCase();
      const emails = row.Emails as string[];
      assert.deepEqual(
        emails.map((e) => e.split("@")[0]),
        [local, local],
        String(row.UserName),
      );
      assert.equal(new Set(emails).size, 2, "two addresses, not one twice");
    }
  });

  it("names a plain Name after its type: a City's is the row's city", () => {
    const tripPin = load(modelCopy(path.join(FIXTURES, "real", "TripPin")), 20);
    const cities = tripPin.store
      .rows("Airports")
      .map((row) => (row.Location as Row).City as Row);
    for (const city of cities) assert.doesNotMatch(city.Name as string, /\d/);
    assert.ok(together(cities, "Name", "Region") > 3);
    together(cities, "Name", "CountryRegion");
    // An Airline's Name says nothing more than its type: still filler
    for (const airline of tripPin.store.rows("Airlines"))
      assert.match(airline.Name as string, /^Airline \d+$/);
  });

  it("gives a row's product and unit from one product", () => {
    const items = load(modelCopy(PO_MODEL), 40).store.rows(
      "PurchaseOrderItemSet",
    );
    assert.ok(together(items, "Material", "Unit") > 3);
  });

  it("makes items agree with their header: its currency, and its total the sum of theirs", () => {
    const { store } = load(modelCopy(PO_MODEL), 40);
    const items = store.rows("PurchaseOrderItemSet");
    for (const order of store.rows("PurchaseOrderSet")) {
      const its = items.filter(
        (i) => i.PurchaseOrderId === order.PurchaseOrderId,
      );
      // Every order has items: none shows a total with nothing behind it
      assert.ok(
        its.length > 0,
        `${String(order.PurchaseOrderId)} has no items`,
      );
      for (const i of its) assert.equal(i.Currency, order.Currency);
      const sum = its.reduce(
        (s, i) => s + Number(i.NetPrice) * Number(i.Quantity),
        0,
      );
      // A total in yen has no decimals (see the currency tests below)
      assert.equal(
        order.TotalAmount,
        order.Currency === "JPY" ? Math.round(sum).toFixed(2) : sum.toFixed(2),
        String(order.PurchaseOrderId),
      );
    }
  });

  it("gives an amount its currency's decimals: a price and a total in JPY are whole numbers", () => {
    const { store } = load(modelCopy(PO_MODEL), 40);
    const orders = store.rows("PurchaseOrderSet");
    const items = store.rows("PurchaseOrderItemSet");
    const yen = (rows: readonly Row[]) =>
      rows.filter((r) => r.Currency === "JPY");
    assert.ok(yen(orders).length > 0 && yen(items).length > 0);
    for (const o of yen(orders))
      assert.match(o.TotalAmount as string, /^[1-9]\d*\.00$/);
    // A hundred times the number, as 250 EUR is about 25,000 JPY: no price of 0 or 1 yen
    for (const i of yen(items))
      assert.match(i.NetPrice as string, /^[1-9]\d+\.00$/);
    // The other currencies keep their cents
    assert.ok(
      items.some(
        (i) => i.Currency !== "JPY" && !/\.00$/.test(i.NetPrice as string),
      ),
    );
  });

  it("an amount's decimals: three in KWD, two in EUR, whatever its Scale; a rule's value is kept", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mock-"));
    fs.writeFileSync(
      path.join(dir, "metadata.xml"),
      `<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">
  <edmx:DataServices>
    <Schema Namespace="Z" xmlns="http://docs.oasis-open.org/odata/ns/edm">
      <EntityType Name="Doc">
        <Key><PropertyRef Name="ID"/></Key>
        <Property Name="ID" Type="Edm.Int32" Nullable="false"/>
        <Property Name="Waers" Type="Edm.String" MaxLength="5"/>
        <Property Name="Amount" Type="Edm.Decimal" Precision="15" Scale="3"/>
        <Property Name="SmallAmount" Type="Edm.Decimal" Precision="5" Scale="2"/>
        <Property Name="Cost" Type="Edm.Double"/>
        <Property Name="FixedAmount" Type="Edm.Decimal" Precision="15" Scale="3"/>
        <Property Name="Weight" Type="Edm.Decimal" Precision="15" Scale="3"/>
      </EntityType>
      <EntityContainer Name="C">
        <EntitySet Name="Docs" EntityType="Z.Doc"/>
      </EntityContainer>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>`,
    );
    fs.writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({
        mock: {
          "Docs.Waers": ["KWD", "EUR", "JPY"],
          "Docs.FixedAmount": "1.001..1.999",
        },
      }),
    );
    try {
      const rows = load(dir, 60).store.rows("Docs");
      const of = (code: string, prop: string) =>
        rows.filter((r) => r.Waers === code).map((r) => String(r[prop]));
      for (const code of ["KWD", "EUR", "JPY"])
        assert.ok(of(code, "Amount").length > 5, code);
      // Scale 3 holds a dinar's fils, and only the cents of a euro
      assert.ok(of("KWD", "Amount").some((a) => /\.\d\d[1-9]$/.test(a)));
      for (const a of of("EUR", "Amount")) assert.match(a, /^\d+\.\d\d0$/);
      for (const a of of("JPY", "Amount")) assert.match(a, /^\d+\.000$/);
      // Scale 2 has no room for the third decimal
      for (const a of of("KWD", "SmallAmount")) assert.match(a, /^\d+\.\d\d$/);
      // A hundred times the number doesn't fit Precision 5: the number, without decimals
      for (const a of of("JPY", "SmallAmount"))
        assert.match(a, /^\d{1,3}\.00$/);
      // A double too
      for (const r of rows.filter((r) => r.Waers === "JPY"))
        assert.ok(Number.isInteger(r.Cost), String(r.Cost));
      // Not what a rule sets, nor what isn't an amount
      assert.ok(of("JPY", "FixedAmount").every((a) => /^1\.\d{3}$/.test(a)));
      assert.ok(of("JPY", "Weight").some((a) => !/\.000$/.test(a)));
    } finally {
      fs.rmSync(dir, { recursive: true });
    }
  });

  it("gives items their header's company code and plant too", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mock-"));
    // An SAP purchase order's header and items, by their DDIC names
    const props = `
        <Property Name="Bukrs" Type="Edm.String" MaxLength="4"/>
        <Property Name="Werks" Type="Edm.String" MaxLength="4"/>
        <Property Name="Waers" Type="Edm.String" MaxLength="5"/>
        <Property Name="Wwert" Type="Edm.Date"/>`;
    fs.writeFileSync(
      path.join(dir, "metadata.xml"),
      `<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">
  <edmx:DataServices>
    <Schema Namespace="Z" xmlns="http://docs.oasis-open.org/odata/ns/edm">
      <EntityType Name="Ekko">
        <Key><PropertyRef Name="Ebeln"/></Key>
        <Property Name="Ebeln" Type="Edm.String" MaxLength="10" Nullable="false"/>${props}
        <NavigationProperty Name="Items" Type="Collection(Z.Ekpo)" Partner="Header"/>
      </EntityType>
      <EntityType Name="Ekpo">
        <Key><PropertyRef Name="Ebeln"/><PropertyRef Name="Ebelp"/></Key>
        <Property Name="Ebeln" Type="Edm.String" MaxLength="10" Nullable="false"/>
        <Property Name="Ebelp" Type="Edm.String" MaxLength="5" Nullable="false"/>${props}
        <NavigationProperty Name="Header" Type="Z.Ekko" Partner="Items">
          <ReferentialConstraint Property="Ebeln" ReferencedProperty="Ebeln"/>
        </NavigationProperty>
      </EntityType>
      <EntityContainer Name="C">
        <EntitySet Name="EkkoSet" EntityType="Z.Ekko">
          <NavigationPropertyBinding Path="Items" Target="EkpoSet"/>
        </EntitySet>
        <EntitySet Name="EkpoSet" EntityType="Z.Ekpo">
          <NavigationPropertyBinding Path="Header" Target="EkkoSet"/>
        </EntitySet>
      </EntityContainer>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>`,
    );
    try {
      const { store } = load(dir, 30);
      const headers = new Map(store.rows("EkkoSet").map((h) => [h.Ebeln, h]));
      const items = store.rows("EkpoSet");
      assert.ok(items.length > 10);
      for (const i of items) {
        const h = headers.get(i.Ebeln)!;
        for (const p of ["Bukrs", "Werks", "Waers", "Wwert"])
          assert.equal(
            i[p],
            h[p],
            `${String(i.Ebeln)}/${String(i.Ebelp)} ${p}`,
          );
      }
    } finally {
      fs.rmSync(dir, { recursive: true });
    }
  });

  it("avoids placeholder-looking values: digits for a short Extension, a courtesy title, an image path, a ship's name", () => {
    const { store } = load(path.join(FIXTURES, "real", "NorthwindV2"), 20);
    for (const e of store.rows("Employees")) {
      // Extension has MaxLength 4: "Extension 1" doesn't fit, so digits, not "Exte"
      assert.match(e.Extension as string, /^\d{4}$/);
      assert.ok(["Mr.", "Ms.", "Dr."].includes(e.TitleOfCourtesy as string));
      assert.match(e.PhotoPath as string, /^\/images\/\d+\.jpg$/);
    }
    for (const o of store.rows("Orders"))
      assert.doesNotMatch(o.ShipName as string, /^Ship \d/);
  });

  it("puts a row's dates in order, and later rows later", () => {
    const orders = load(
      path.join(FIXTURES, "real", "NorthwindV2"),
      20,
    ).store.rows("Orders");
    let previous = "";
    for (const o of orders) {
      const ordered = o.OrderDate as string;
      assert.ok(ordered < (o.RequiredDate as string), `order ${o.OrderID}`);
      assert.ok(ordered < (o.ShippedDate as string), `order ${o.OrderID}`);
      assert.ok(
        ordered > previous,
        `order ${o.OrderID} before the one before it`,
      );
      previous = ordered;
    }
  });

  it("counts pieces and measures the rest: a quantity's decimals follow its unit", () => {
    const counted = (unit: unknown) => unit === "PC" || unit === "EA";
    const check = (rows: readonly Row[], quantity: string, unit: string) => {
      const units = new Set(rows.map((r) => r[unit]));
      assert.ok(
        [...units].some(counted) && [...units].some((u) => !counted(u)),
      );
      for (const row of rows)
        if (counted(row[unit]))
          assert.match(
            row[quantity] as string,
            /^\d+\.0+$/,
            `${row[quantity]} ${row[unit]}`,
          );
    };
    // By name: Quantity and Unit
    check(
      load(modelCopy(PO_MODEL), 40).store.rows("PurchaseOrderItemSet"),
      "Quantity",
      "Unit",
    );
    // By the metadata: sap:unit="WeightUnit" on Weight, though neither is named so
    const products = load(
      path.join(FIXTURES, "SapAnnotationsV2"),
      40,
    ).store.rows("Products");
    check(products, "Weight", "WeightUnit");
    for (const row of products)
      assert.match(row.Currency as string, /^[A-Z]{3}$/);
  });
});

// Asserts that each value of column a always comes with the same value of column b, and
// returns how many values of a there are
function together(rows: readonly Row[], a: string, b: string): number {
  const seen = new Map<unknown, unknown>();
  for (const row of rows) {
    if (seen.has(row[a]))
      assert.equal(row[b], seen.get(row[a]), `${a} ${String(row[a])}`);
    seen.set(row[a], row[b]);
  }
  return seen.size;
}

describe("mock data: foreign keys point at real rows", () => {
  let s: TestServer;
  before(async () => {
    s = await start(NORTHWIND_V4, { mockRows: 10 });
  });
  after(() => s.close());

  it("to a single parent ($expand in V4 and V2)", async () => {
    const v4 = (await get(`${s.v4}/Products?$expand=Category,Supplier`)).body
      .value;
    assert.equal(v4.length, 10);
    for (const p of v4) {
      assert.equal(p.Category?.CategoryID, p.CategoryID);
      assert.equal(p.Supplier?.SupplierID, p.SupplierID);
    }
    const v2 = (await get(`${s.v2}/Products?$expand=Category`)).body.d.results;
    for (const p of v2) assert.equal(p.Category?.CategoryID, p.CategoryID);
  });

  it("to children, which add up to all the rows of the child set", async () => {
    const orders = (await get(`${s.v4}/Orders?$expand=Order_Details`)).body
      .value;
    const items = orders.flatMap(
      (o: { Order_Details: unknown[] }) => o.Order_Details,
    );
    assert.equal(items.length, s.store.rows("Order_Details").length);
    for (const o of orders)
      for (const item of o.Order_Details) assert.equal(item.OrderID, o.OrderID);
  });
});

describe("mock data: a key that is its parent's whole (1:1)", () => {
  it("gives each parent at most one row, so both point at each other", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "one-"));
    fs.copyFileSync(
      path.join(FIXTURES, "OneToOne", "metadata.xml"),
      path.join(dir, "metadata.xml"),
    );
    const { store } = createApp({ modelDir: dir, mockRows: 5, log: () => {} });
    const ids = (set: string) =>
      store
        .rows(set)
        .map((r) => r.ProductID)
        .sort();
    assert.ok(ids("Products").length > 0);
    assert.deepEqual(ids("Products"), ids("ProductDetails"));
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("mock data: children of seeded parents", () => {
  let s: TestServer;
  const dir = modelCopy(PO_MODEL, ["PurchaseOrderSet.csv"]);
  before(async () => {
    s = await start(dir, { mockRows: 30 });
  });
  after(async () => {
    await s.close();
    fs.rmSync(dir, { recursive: true });
  });

  it("belong to the seeded rows, 1 to 5 under each, numbered per parent by 10, as SAP numbers items", () => {
    const orders = new Set(
      s.store.rows("PurchaseOrderSet").map((o) => o.PurchaseOrderId),
    );
    const items = s.store.rows("PurchaseOrderItemSet");
    // Every order has items, as no SAP document is without
    for (const order of orders) {
      const n = items.filter((i) => i.PurchaseOrderId === order).length;
      assert.ok(n >= 1 && n <= 5, `${String(order)}: ${n} items`);
    }
    // Each order's item positions
    const positions: Record<string, number[]> = {};
    for (const item of items) {
      const order = String(item.PurchaseOrderId);
      assert.ok(orders.has(item.PurchaseOrderId), order);
      assert.match(item.ItemPosition as string, /^\d{5}$/); // MaxLength 5
      (positions[order] ||= []).push(Number(item.ItemPosition));
    }
    for (const list of Object.values(positions))
      assert.deepEqual(
        list,
        list.map((_, i) => (i + 1) * 10),
      );
  });

  it("take a seeded order's currency, and leave its total as the file has it", () => {
    const seeded = new Map(
      fs
        .readFileSync(
          path.join(PO_MODEL, "data", "PurchaseOrderSet.csv"),
          "utf8",
        )
        .trim()
        .split("\n")
        .slice(1)
        .map((line) => line.split(";"))
        .map((f) => [f[0], f[6]]),
    );
    const orders = s.store.rows("PurchaseOrderSet");
    for (const o of orders)
      assert.equal(o.TotalAmount, seeded.get(o.PurchaseOrderId as string));
    for (const item of s.store.rows("PurchaseOrderItemSet"))
      assert.equal(
        item.Currency,
        orders.find((o) => o.PurchaseOrderId === item.PurchaseOrderId)!
          .Currency,
      );
  });
});

describe("mock-data.js", () => {
  // label, model folder, seed files to copy
  const cases: [string, string, string[]][] = [
    ["CSV", PO_MODEL, ["PurchaseOrderSet.csv"]],
    [
      "JSON, for complex values",
      path.join(FIXTURES, "real", "TripPin"),
      ["People.json"],
    ],
  ];
  for (const [label, from, seeds] of cases) {
    it(`writes files (${label}) that load back as the same data`, () => {
      const dir = modelCopy(from, seeds);
      try {
        const written = writeMockData(dir, 8);
        assert.ok(written.length > 0);
        const expected = load(dir, 8).store.sets();
        const reloaded = load(dir, 0).store;
        assert.deepEqual(reloaded.generated, []);
        assert.deepEqual(reloaded.sets(), expected);
      } finally {
        fs.rmSync(dir, { recursive: true });
      }
    });
  }

  it("never overwrites a data file, and writes nothing when every set has one", () => {
    const dir = modelCopy(PO_MODEL, [
      "PurchaseOrderSet.csv",
      "PurchaseOrderItemSet.csv",
    ]);
    try {
      const before = fs.readFileSync(
        path.join(dir, "data", "PurchaseOrderSet.csv"),
        "utf8",
      );
      assert.deepEqual(writeMockData(dir, 5), []);
      assert.equal(
        fs.readFileSync(path.join(dir, "data", "PurchaseOrderSet.csv"), "utf8"),
        before,
      );
    } finally {
      fs.rmSync(dir, { recursive: true });
    }
  });

  it("writes the rows config.json's mock rules make, and refuses a rule that doesn't fit", () => {
    const dir = modelCopy(PO_MODEL);
    const config = (mock: object) =>
      fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ mock }));
    try {
      config({ "PurchaseOrderSet.Staus": "Open" });
      assert.throws(() => writeMockData(dir, 3), /Did you mean "Status"\?/);
      assert.ok(!fs.existsSync(path.join(dir, "data")));

      config({ "PurchaseOrderSet.PurchaseOrderId": "45########" });
      writeMockData(dir, 3);
      const ids = fs
        .readFileSync(path.join(dir, "data", "PurchaseOrderSet.csv"), "utf8")
        .trim()
        .split("\n")
        .slice(1)
        .map((line) => line.split(";")[0]);
      assert.deepEqual(ids, ["4500000001", "4500000002", "4500000003"]);
    } finally {
      fs.rmSync(dir, { recursive: true });
    }
  });
});

describe("mock data: where a value comes from", () => {
  const explain = (dir: string, set: string, prop: string, mock = {}) => {
    const copy = modelCopy(dir);
    fs.writeFileSync(path.join(copy, "config.json"), JSON.stringify({ mock }));
    try {
      const { model } = load(copy);
      const rules = resolveMockRules(model, loadConfig(copy).mock);
      return sourceOf(model, rules, set, prop);
    } finally {
      fs.rmSync(copy, { recursive: true });
    }
  };

  it("names the rule, the row or the set that decides it", () => {
    const po = (set: string, p: string, mock = {}) => {
      const { how, from, filler } = explain(PO_MODEL, set, p, mock);
      return {
        how,
        from: from?.endsWith("config.json") ? "config.json" : from,
        filler,
      };
    };
    assert.deepEqual(
      po("PurchaseOrderSet", "Status", {
        "PurchaseOrderSet.Status": ["Open", "Approved"],
      }),
      {
        how: "one of 2 values",
        from: "config.json",
        filler: undefined,
      },
    );
    assert.deepEqual(po("PurchaseOrderSet", "PurchaseOrderId"), {
      how: '"45########"',
      from: "built-in",
      filler: undefined,
    });
    assert.deepEqual(po("PurchaseOrderItemSet", "PurchaseOrderId"), {
      how: "the row it points at",
      from: "PurchaseOrderSet",
      filler: undefined,
    });
    assert.equal(
      po("PurchaseOrderItemSet", "ItemPosition").how,
      "a running number per parent, by 10",
    );
    assert.equal(po("PurchaseOrderItemSet", "Currency").how, "its header's");
    assert.equal(
      po("PurchaseOrderSet", "TotalAmount").how,
      "the sum of its items",
    );
    assert.equal(po("PurchaseOrderSet", "Supplier").how, "a company's name");
    assert.equal(
      po("PurchaseOrderItemSet", "Unit").how,
      "follows the row's product",
    );
  });

  it("calls a value filler where the generator makes one", () => {
    for (const dir of [
      "real/NorthwindV2",
      "real/NorthwindV4",
      "real/TripPin",
      "cap",
    ]) {
      const { model, store } = load(path.join(FIXTURES, dir), 10);
      const rules = resolveMockRules(model, []);
      for (const set of store.generated) {
        const type = model.entityTypes[model.entitySets[set].entityType];
        for (const p of Object.keys(type.properties)) {
          const { how, filler } = sourceOf(model, rules, set, p);
          if (!filler) continue;
          // A collection's values each, as it says ("two values, each ...")
          for (const row of store.rows(set))
            for (const v of [row[p]].flat())
              assert.match(
                String(v),
                how.includes("random digits") ? /^\d+$/ : /^[A-Z][\w ]* \d+$/,
                `${dir} ${set}.${p}: ${how}`,
              );
        }
      }
    }
  });

  const how = (dir: string, set: string, p: string) => {
    const { how, filler } = explain(path.join(FIXTURES, dir), set, p);
    return { how, filler };
  };

  it("says a person's names and email addresses follow the row's person", () => {
    const person = { how: "follows the row's person", filler: undefined };
    assert.deepEqual(how("real/TripPin", "People", "FirstName"), person);
    assert.deepEqual(how("real/TripPin", "People", "LastName"), person);
    assert.deepEqual(how("real/TripPin", "People", "Emails"), {
      how: "two values, each follows the row's person",
      filler: undefined,
    });
  });

  it("says a plain Name its type names follows the row, and the rest are filler", () => {
    assert.deepEqual(how("SapAnnotationsV2", "Products", "Name"), {
      how: "follows the row's product",
      filler: undefined,
    });
    assert.deepEqual(how("real/TripPin", "Airlines", "Name"), {
      how: "its name and a number",
      filler: true,
    });
  });
});

describe("mock data: SAP's texts, flags and criticalities", () => {
  // The rows of a set Docs of the given properties, and where each one's value comes from
  const docs = (props: string, rows = 40) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mock-"));
    fs.writeFileSync(
      path.join(dir, "metadata.xml"),
      `<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">
  <edmx:DataServices>
    <Schema Namespace="Z" xmlns="http://docs.oasis-open.org/odata/ns/edm">
      <EntityType Name="Doc">
        <Key><PropertyRef Name="Id"/></Key>
        <Property Name="Id" Type="Edm.Int32" Nullable="false"/>${props}
      </EntityType>
      <EntityContainer Name="C">
        <EntitySet Name="Docs" EntityType="Z.Doc"/>
      </EntityContainer>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>`,
    );
    try {
      const { model, store } = load(dir, rows);
      const rules = resolveMockRules(model, []);
      return {
        rows: store.rows("Docs"),
        how: (p: string) => sourceOf(model, rules, "Docs", p).how,
      };
    } finally {
      fs.rmSync(dir, { recursive: true });
    }
  };

  it("doesn't give the name or text of a code the code", () => {
    const { rows, how } = docs(`
        <Property Name="CompanyCode" Type="Edm.String" MaxLength="4"/>
        <Property Name="CompanyCodeName" Type="Edm.String" MaxLength="25"/>
        <Property Name="Currency" Type="Edm.String" MaxLength="5"/>
        <Property Name="CurrencyName" Type="Edm.String" MaxLength="40"/>
        <Property Name="BaseUnit" Type="Edm.String" MaxLength="3"/>
        <Property Name="BaseUnitText" Type="Edm.String" MaxLength="40"/>`);
    for (const r of rows) {
      assert.equal(r.CompanyCodeName, `Company Code ${String(r.CompanyCode)}`);
      assert.match(r.CurrencyName as string, /^Currency \d+$/);
      assert.match(r.BaseUnitText as string, /^[A-Z][a-z]+( [a-z]+)+$/);
    }
    assert.equal(how("CompanyCode"), "follows the row's place");
    // The same code has the same name in every row
    const nameOf = new Map<unknown, unknown>();
    for (const r of rows) {
      if (!nameOf.has(r.CompanyCode))
        nameOf.set(r.CompanyCode, r.CompanyCodeName);
      assert.equal(r.CompanyCodeName, nameOf.get(r.CompanyCode));
    }
    assert.match(
      how("CompanyCodeName"),
      /^its unit and the row's company code, such as Plant 1010/,
    );
    assert.equal(
      how("CurrencyName"),
      "its name and a number, the same for the same Currency",
    );
    assert.equal(
      how("BaseUnitText"),
      "a few words, the same for the same BaseUnit",
    );
  });

  it("gives a plant and sales and purchasing organizations the company code, and names", () => {
    const { rows, how } = docs(`
        <Property Name="CompanyCode" Type="Edm.String" MaxLength="4"/>
        <Property Name="Plant" Type="Edm.String" MaxLength="4"/>
        <Property Name="SalesOrganization" Type="Edm.String" MaxLength="4"/>
        <Property Name="Ekorg" Type="Edm.String" MaxLength="4"/>
        <Property Name="PlantName" Type="Edm.String" MaxLength="30"/>
        <Property Name="SalesOrganizationText" Type="Edm.String" MaxLength="30"/>
        <Property Name="EkorgTxt" Type="Edm.String" MaxLength="30"/>`);
    for (const r of rows) {
      for (const p of ["Plant", "SalesOrganization", "Ekorg"])
        assert.equal(r[p], r.CompanyCode, p);
      const code = String(r.CompanyCode);
      assert.equal(r.PlantName, `Plant ${code}`);
      assert.equal(r.SalesOrganizationText, `Sales Organization ${code}`);
      assert.equal(r.EkorgTxt, `Purchasing Organization ${code}`);
    }
    assert.equal(how("Plant"), "the row's company code");
  });

  it("gives a status a code and its text, that agree", () => {
    const { rows } = docs(`
        <Property Name="Status" Type="Edm.String" MaxLength="1"/>
        <Property Name="StatusText" Type="Edm.String" MaxLength="40"/>
        <Property Name="OverallStatusCode" Type="Edm.String" MaxLength="2"/>
        <Property Name="OverallStatus_Text" Type="Edm.String" MaxLength="40"/>
        <Property Name="LifecycleStatus" Type="Edm.String" MaxLength="20"/>`);
    const TEXTS: Record<string, string> = {
      O: "Open",
      P: "In Process",
      A: "Approved",
      C: "Completed",
      X: "Cancelled",
    };
    for (const r of rows) {
      assert.equal(r.StatusText, TEXTS[r.Status as string]);
      assert.equal(r.OverallStatus_Text, TEXTS[r.OverallStatusCode as string]);
      // A long one is a text
      assert.ok(Object.values(TEXTS).includes(r.LifecycleStatus as string));
    }
    // Each status of its own
    assert.ok(rows.some((r) => r.Status !== r.OverallStatusCode));
  });

  it("gives a criticality 0 to 3, mostly 0 or 3", () => {
    const { rows, how } = docs(`
        <Property Name="StatusCriticality" Type="Edm.Byte"/>
        <Property Name="Criticality" Type="Edm.Int32"/>
        <Property Name="OverallCriticality" Type="Edm.String" MaxLength="1"/>`);
    for (const p of [
      "StatusCriticality",
      "Criticality",
      "OverallCriticality",
    ]) {
      const values = rows.map((r) => Number(r[p]));
      for (const v of values) assert.ok([0, 1, 2, 3].includes(v), `${p}: ${v}`);
      const ends = values.filter((v) => v === 0 || v === 3).length;
      assert.ok(ends > values.length / 2, p);
      assert.equal(how(p), "a criticality, 0 to 3");
    }
    assert.equal(typeof rows[0].Criticality, "number");
    assert.equal(typeof rows[0].OverallCriticality, "string");
  });

  it("gives a flag's text Yes or No as the flag", () => {
    const { rows, how } = docs(`
        <Property Name="IsBlocked" Type="Edm.Boolean"/>
        <Property Name="IsBlockedText" Type="Edm.String" MaxLength="10"/>
        <Property Name="IsActive" Type="Edm.Boolean"/>
        <Property Name="IsActive_Text" Type="Edm.String" MaxLength="10"/>
        <Property Name="DeletedTxt" Type="Edm.String" MaxLength="1"/>
        <Property Name="IsDeleted" Type="Edm.Boolean"/>
        <Property Name="HeaderText" Type="Edm.String" MaxLength="40"/>`);
    for (const r of rows) {
      assert.equal(r.IsBlockedText, r.IsBlocked ? "Yes" : "No");
      assert.equal(r.IsActive_Text, r.IsActive ? "Yes" : "No");
      // Cut to its MaxLength, and the flag after it counts too
      assert.equal(r.DeletedTxt, r.IsDeleted ? "Y" : "N");
      assert.doesNotMatch(r.HeaderText as string, /^(Yes|No)$/);
    }
    assert.equal(how("IsBlockedText"), "Yes or No, as IsBlocked");
    assert.equal(how("DeletedTxt"), "Yes or No, as IsDeleted");
    assert.equal(how("HeaderText"), "a few words");
  });

  it("sets deletion and blocked flags on about 1 row in 10", () => {
    const { rows, how } = docs(
      `
        <Property Name="IsDeleted" Type="Edm.Boolean"/>
        <Property Name="SupplierIsBlocked" Type="Edm.Boolean"/>
        <Property Name="IsApproved" Type="Edm.Boolean"/>
        <Property Name="DeletionIndicator" Type="Edm.String" MaxLength="1"/>
        <Property Name="Loekz" Type="Edm.String" MaxLength="1"/>`,
      200,
    );
    const set = (p: string) =>
      rows.filter((r) => r[p] === true || r[p] === "X").length;
    for (const p of ["IsDeleted", "SupplierIsBlocked", "DeletionIndicator"]) {
      assert.ok(set(p) > 5 && set(p) < 40, `${p}: ${set(p)} of 200`);
    }
    // Any other flag is still half and half
    assert.ok(set("IsApproved") > 60 && set("IsApproved") < 140);
    for (const r of rows) assert.ok(["X", ""].includes(r.Loekz as string));
    assert.equal(how("IsDeleted"), "true on about 1 row in 10");
    assert.equal(how("IsApproved"), "true or false");
    assert.equal(how("Loekz"), "X on about 1 row in 10, else empty");
  });

  it("gives an exchange rate 0.5 to 2, not a percentage", () => {
    const { rows, how } = docs(`
        <Property Name="ExchangeRate" Type="Edm.Decimal" Precision="9" Scale="5"/>
        <Property Name="Ukurs" Type="Edm.Double"/>
        <Property Name="DiscountRate" Type="Edm.Decimal" Precision="5" Scale="2"/>`);
    for (const r of rows) {
      for (const p of ["ExchangeRate", "Ukurs"]) {
        const v = Number(r[p]);
        assert.ok(v >= 0.5 && v <= 2, `${p}: ${v}`);
      }
      assert.match(r.ExchangeRate as string, /^\d\.\d{5}$/);
    }
    // A rate that is a percentage still is
    assert.ok(rows.some((r) => Number(r.DiscountRate) > 2));
    assert.equal(how("ExchangeRate"), "an exchange rate, 0.5 to 2");
  });

  // The rows of Docs in a document, and where each one's value comes from
  const from = (xml: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mock-"));
    fs.writeFileSync(path.join(dir, "metadata.xml"), xml);
    try {
      const { model, store } = load(dir, 200);
      const rules = resolveMockRules(model, []);
      return {
        rows: store.rows("Docs"),
        how: (p: string) => sourceOf(model, rules, "Docs", p).how,
      };
    } finally {
      fs.rmSync(dir, { recursive: true });
    }
  };

  it("gives a data point drawn as progress or rating 0 to its target", () => {
    const dataPoint = (
      qualifier: string,
      value: string,
      visualization: string,
      target = "",
    ) => `
        <Annotation Term="UI.DataPoint" Qualifier="${qualifier}">
          <Record Type="UI.DataPointType">
            <PropertyValue Property="Value" Path="${value}"/>
            <PropertyValue Property="Visualization" EnumMember="UI.VisualizationType/${visualization}"/>
            ${target && `<PropertyValue Property="TargetValue" ${target}/>`}
          </Record>
        </Annotation>`;
    const { rows, how } = from(`<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">
  <edmx:Reference Uri="https://sap.github.io/odata-vocabularies/vocabularies/UI.xml">
    <edmx:Include Namespace="com.sap.vocabularies.UI.v1" Alias="UI"/>
  </edmx:Reference>
  <edmx:DataServices>
    <Schema Namespace="Z" xmlns="http://docs.oasis-open.org/odata/ns/edm">
      <EntityType Name="Doc">
        <Key><PropertyRef Name="Id"/></Key>
        <Property Name="Id" Type="Edm.Int32" Nullable="false"/>
        <Property Name="Done" Type="Edm.Decimal" Precision="5" Scale="1"/>
        <Property Name="Stars" Type="Edm.Decimal" Precision="3" Scale="1"/>
        <Property Name="Score" Type="Edm.Int32"/>
        <Property Name="Delivered" Type="Edm.Decimal" Precision="9" Scale="2"/>
        <Property Name="Ordered" Type="Edm.Decimal" Precision="9" Scale="2"/>
        ${dataPoint("Done", "Done", "Progress")}
      </EntityType>
      <EntityContainer Name="C"><EntitySet Name="Docs" EntityType="Z.Doc"/></EntityContainer>
      <Annotations Target="Z.Doc">
        ${dataPoint("Stars", "Stars", "Rating")}
        ${dataPoint("Score", "Score", "Rating", 'Int="10"')}
        ${dataPoint("Delivery", "Delivered", "Progress", 'Path="Ordered"')}
      </Annotations>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>`);
    const of = (p: string) => rows.map((r) => Number(r[p]));
    const within = (p: string, max: number) =>
      assert.ok(
        of(p).every((v) => v >= 0 && v <= max),
        `${p}: ${of(p).join()}`,
      );
    within("Done", 100);
    within("Stars", 5);
    within("Score", 10);
    // Ratings in steps of 0.5, or whole in a whole number, and mostly high
    assert.ok(of("Stars").every((v) => Number.isInteger(v * 2)));
    assert.ok(of("Stars").some((v) => !Number.isInteger(v)));
    assert.ok(of("Score").every(Number.isInteger));
    assert.ok(of("Done").filter((v) => v >= 40).length > 140);
    // Out of the row's own target
    for (const r of rows)
      assert.ok(
        Number(r.Delivered) <= Number(r.Ordered),
        `${String(r.Delivered)} of ${String(r.Ordered)}`,
      );
    assert.ok(rows.some((r) => Number(r.Delivered) > 100));
    assert.equal(how("Done"), "a progress, mostly 40 to 100 % of 100");
    assert.equal(how("Stars"), "a rating, 0 to 5 in steps of 0.5");
    assert.equal(how("Score"), "a rating, 0 to 10");
    assert.equal(how("Delivered"), "a progress, mostly 40 to 100 % of Ordered");
  });

  it("keeps a number within its Validation bounds", () => {
    const bounds = (min: string, max: string) =>
      [
        min && `<Annotation Term="Validation.Minimum" ${min}/>`,
        max && `<Annotation Term="Validation.Maximum" ${max}/>`,
      ].join("");
    const { rows, how } = from(`<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">
  <edmx:Reference Uri="https://oasis-tcs.github.io/odata-vocabularies/vocabularies/Org.OData.Validation.V1.xml">
    <edmx:Include Namespace="Org.OData.Validation.V1" Alias="Validation"/>
  </edmx:Reference>
  <edmx:DataServices>
    <Schema Namespace="Z" xmlns="http://docs.oasis-open.org/odata/ns/edm">
      <EntityType Name="Doc">
        <Key><PropertyRef Name="Id"/></Key>
        <Property Name="Id" Type="Edm.Int32" Nullable="false"/>
        <Property Name="Rating" Type="Edm.Decimal" Precision="3" Scale="1">
          ${bounds('Decimal="0"', 'Decimal="5"')}
        </Property>
        <Property Name="Level" Type="Edm.Int32">
          <Annotation Term="Validation.Minimum" Int="1">
            <Annotation Term="Validation.Exclusive" Bool="true"/>
          </Annotation>
          ${bounds("", 'Int="10"')}
        </Property>
        <Property Name="NetAmount" Type="Edm.Decimal" Precision="15" Scale="2"/>
        <Property Name="Weight" Type="Edm.Double"/>
      </EntityType>
      <EntityContainer Name="C"><EntitySet Name="Docs" EntityType="Z.Doc"/></EntityContainer>
      <Annotations Target="Z.Doc/NetAmount">${bounds("", 'Decimal="100"')}</Annotations>
      <Annotations Target="Z.Doc/Weight">${bounds('Decimal="10000"', "")}</Annotations>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>`);
    const of = (p: string) => rows.map((r) => Number(r[p]));
    const within = (p: string, min: number, max: number) => {
      assert.ok(
        of(p).every((v) => v >= min && v <= max),
        `${p}: ${of(p).join()}`,
      );
      // The whole range, not one end of it
      assert.ok(new Set(of(p)).size > 5, p);
    };
    within("Rating", 0, 5);
    within("Level", 2, 10);
    // One bound cuts the range its name gives, or moves it past the bound
    within("NetAmount", 10, 100);
    within("Weight", 10000, 20000);
    assert.equal(how("Rating"), "a number, at least 0 and at most 5");
    assert.equal(how("Level"), "a number, more than 1 and at most 10");
  });

  it("knows a percentage by its unit, and gives a percentage's unit %", () => {
    const { rows, how } = from(`<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">
  <edmx:Reference Uri="https://oasis-tcs.github.io/odata-vocabularies/vocabularies/Org.OData.Measures.V1.xml">
    <edmx:Include Namespace="Org.OData.Measures.V1" Alias="Measures"/>
  </edmx:Reference>
  <edmx:DataServices>
    <Schema Namespace="Z" xmlns="http://docs.oasis-open.org/odata/ns/edm">
      <EntityType Name="Doc">
        <Key><PropertyRef Name="Id"/></Key>
        <Property Name="Id" Type="Edm.Int32" Nullable="false"/>
        <Property Name="Level" Type="Edm.Decimal" Precision="5" Scale="2">
          <Annotation Term="Measures.Unit" String="%"/>
        </Property>
        <Property Name="Utilization" Type="Edm.Decimal" Precision="5" Scale="1">
          <Annotation Term="Measures.Unit" Path="UtilizationUnit"/>
        </Property>
        <Property Name="UtilizationUnit" Type="Edm.String" MaxLength="3"/>
        <Property Name="Weight" Type="Edm.Decimal" Precision="13" Scale="3">
          <Annotation Term="Measures.Unit" Path="WeightUnit"/>
        </Property>
        <Property Name="WeightUnit" Type="Edm.String" MaxLength="3"/>
      </EntityType>
      <EntityContainer Name="C"><EntitySet Name="Docs" EntityType="Z.Doc"/></EntityContainer>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>`);
    for (const p of ["Level", "Utilization"]) {
      const values = rows.map((r) => Number(r[p]));
      assert.ok(
        values.every((v) => v >= 0 && v <= 100),
        p,
      );
      // Not counted in whole pieces, as a quantity of PC would be
      assert.ok(
        values.some((v) => !Number.isInteger(v)),
        p,
      );
      assert.equal(how(p), "a percentage, mostly 40 to 100", p);
    }
    for (const r of rows) {
      assert.equal(r.UtilizationUnit, "%");
      assert.notEqual(r.WeightUnit, "%");
    }
    assert.equal(how("UtilizationUnit"), "%, a percentage's unit");
    assert.equal(how("WeightUnit"), "follows the row's product");
  });

  it("knows a percentage by its label, V2's or V4's, whatever its name", () => {
    const v4 = from(`<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">
  <edmx:Reference Uri="https://sap.github.io/odata-vocabularies/vocabularies/Common.xml">
    <edmx:Include Namespace="com.sap.vocabularies.Common.v1" Alias="Common"/>
  </edmx:Reference>
  <edmx:DataServices>
    <Schema Namespace="Z" xmlns="http://docs.oasis-open.org/odata/ns/edm">
      <EntityType Name="Doc">
        <Key><PropertyRef Name="Id"/></Key>
        <Property Name="Id" Type="Edm.Int32" Nullable="false"/>
        <Property Name="Score" Type="Edm.Decimal" Precision="5" Scale="2">
          <Annotation Term="Common.Label" String="Match [%]"/>
        </Property>
        <Property Name="PriceDeviation" Type="Edm.Int16"/>
        <Property Name="Points" Type="Edm.Int32">
          <Annotation Term="Common.Label" String="Points"/>
        </Property>
      </EntityType>
      <EntityContainer Name="C"><EntitySet Name="Docs" EntityType="Z.Doc"/></EntityContainer>
      <Annotations Target="Z.Doc/PriceDeviation">
        <Annotation Term="Common.Label" String="Price Deviation in Percent"/>
      </Annotations>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>`);
    const v2 = from(`<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx Version="1.0" xmlns:edmx="http://schemas.microsoft.com/ado/2007/06/edmx" xmlns:m="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata" xmlns:sap="http://www.sap.com/Protocols/SAPData">
  <edmx:DataServices m:DataServiceVersion="2.0">
    <Schema Namespace="Z" xmlns="http://schemas.microsoft.com/ado/2008/09/edm">
      <EntityType Name="Doc">
        <Key><PropertyRef Name="Id"/></Key>
        <Property Name="Id" Type="Edm.Int32" Nullable="false"/>
        <Property Name="Level" Type="Edm.Double" sap:label="Confidence Level [%]"/>
      </EntityType>
      <EntityContainer Name="C" m:IsDefaultEntityContainer="true">
        <EntitySet Name="Docs" EntityType="Z.Doc"/>
      </EntityContainer>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>`);
    for (const [{ rows, how }, p] of [
      [v4, "Score"],
      [v4, "PriceDeviation"],
      [v2, "Level"],
    ] as const) {
      const values = rows.map((r) => Number(r[p]));
      assert.ok(
        values.every((v) => v >= 0 && v <= 100),
        p,
      );
      assert.ok(values.filter((v) => v >= 40).length > 140, p);
      assert.equal(how(p), "a percentage, mostly 40 to 100", p);
    }
    assert.ok(v4.rows.some((r) => Number(r.Points) > 100));
    assert.equal(v4.how("Points"), "a number");
  });

  it("gives a percentage 0 to 100, mostly high, and a fraction 0 to 1", () => {
    const { rows, how } = docs(
      `
        <Property Name="Confidence" Type="Edm.Double"/>
        <Property Name="CompletionPct" Type="Edm.Byte"/>
        <Property Name="TaxRate" Type="Edm.Decimal" Precision="5" Scale="2"/>
        <Property Name="HourlyRate" Type="Edm.Decimal" Precision="9" Scale="2"/>
        <Property Name="Ratio" Type="Edm.Decimal" Precision="5" Scale="4"/>
        <Property Name="PackFactor" Type="Edm.Int32"/>`,
      200,
    );
    const of = (p: string) => rows.map((r) => Number(r[p]));
    for (const p of ["Confidence", "CompletionPct", "TaxRate"]) {
      const values = of(p);
      assert.ok(
        values.every((v) => v >= 0 && v <= 100),
        p,
      );
      // Most at 40 or more, some lower, and both ends now and then
      assert.ok(values.filter((v) => v >= 40).length > 140, p);
      assert.ok(
        values.some((v) => v > 0 && v < 40),
        p,
      );
      assert.ok(values.includes(0) && values.includes(100), p);
    }
    assert.ok(of("CompletionPct").every(Number.isInteger));
    assert.ok(of("Ratio").every((v) => v >= 0 && v <= 1));
    // A rate without a word for a share isn't one, nor is a whole factor a fraction
    assert.ok(of("HourlyRate").some((v) => v > 100));
    assert.ok(of("PackFactor").some((v) => v > 1));
    assert.equal(how("Confidence"), "a percentage, mostly 40 to 100");
    assert.equal(how("CompletionPct"), "a percentage, mostly 40 to 100");
    assert.equal(how("Ratio"), "a fraction of 1, mostly 0.4 to 1");
    assert.equal(how("HourlyRate"), "a number");
    assert.equal(how("PackFactor"), "a number");
  });

  it("gives a year the dates' year or one of the three before", () => {
    const { rows } = docs(`
        <Property Name="ModelYear" Type="Edm.Int32"/>`);
    const last = new Date().getUTCFullYear() - 1;
    for (const r of rows)
      assert.ok(
        (r.ModelYear as number) >= last - 3 && (r.ModelYear as number) <= last,
        `ModelYear: ${r.ModelYear}`,
      );
  });

  it("gives a fiscal year and period the year and month of the row's date", () => {
    const { rows, how } = docs(`
        <Property Name="PostingDate" Type="Edm.Date"/>
        <Property Name="FiscalYear" Type="Edm.Int16"/>
        <Property Name="FiscalPeriod" Type="Edm.String" MaxLength="3"/>
        <Property Name="Monat" Type="Edm.String" MaxLength="2"/>
        <Property Name="Poper" Type="Edm.Byte"/>
        <Property Name="FiscalYearPeriod" Type="Edm.String" MaxLength="7"/>`);
    for (const r of rows) {
      const [year, month] = (r.PostingDate as string).split("-");
      assert.equal(r.FiscalYear, Number(year));
      assert.equal(r.FiscalPeriod, `0${month}`);
      assert.equal(r.Monat, month);
      assert.equal(r.Poper, Number(month));
      assert.equal(r.FiscalYearPeriod, `${year}0${month}`);
    }
    assert.ok(new Set(rows.map((r) => r.FiscalPeriod)).size > 1);
    assert.equal(how("FiscalYear"), "the year of the row's date");
    assert.equal(how("FiscalPeriod"), "the month of the row's date");
    assert.equal(how("Poper"), "the month of the row's date");
    assert.equal(
      how("FiscalYearPeriod"),
      "the year and month of the row's date",
    );
  });
});

// The rows of a set Docs keyed by keys, of the given properties (the keys' among them), with
// config.json's mock rules, and where each one's value comes from
const keyed = (keys: string[], props: string, mock?: object) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mock-"));
  fs.writeFileSync(
    path.join(dir, "metadata.xml"),
    `<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">
<edmx:DataServices>
  <Schema Namespace="Z" xmlns="http://docs.oasis-open.org/odata/ns/edm">
    <EntityType Name="Doc">
      <Key>${keys.map((k) => `<PropertyRef Name="${k}"/>`).join("")}</Key>${props}
    </EntityType>
    <EntityContainer Name="C">
      <EntitySet Name="Docs" EntityType="Z.Doc"/>
    </EntityContainer>
  </Schema>
</edmx:DataServices>
</edmx:Edmx>`,
  );
  if (mock)
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ mock }));
  try {
    const { model, store } = load(dir, 30);
    const rules = resolveMockRules(model, loadConfig(dir).mock);
    return {
      rows: store.rows("Docs"),
      how: (p: string) => sourceOf(model, rules, "Docs", p).how,
    };
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
};

describe("mock data: document types", () => {
  it("numbers a document, and picks its transaction, by its type", () => {
    const { rows, how } = keyed(
      ["AccountingDocument"],
      `
        <Property Name="AccountingDocument" Type="Edm.String" MaxLength="10" Nullable="false"/>
        <Property Name="AccountingDocumentType" Type="Edm.String" MaxLength="2"/>
        <Property Name="AccountingDocumentTypeName" Type="Edm.String" MaxLength="40"/>
        <Property Name="TransactionCode" Type="Edm.String" MaxLength="20"/>
        <Property Name="ReferenceDocumentType" Type="Edm.String" MaxLength="5"/>
        <Property Name="BusinessTransactionType" Type="Edm.String" MaxLength="4"/>`,
    );
    const TYPES: Record<string, string[]> = {
      SA: ["01", "G/L Account Document", "FB50", "BKPF", "RFBU"],
      KR: ["19", "Vendor Invoice", "FB60", "BKPF", "RFBU"],
      DR: ["18", "Customer Invoice", "FB70", "BKPF", "RFBU"],
      RE: ["51", "Invoice - Gross", "MIRO", "RMRP", "RMRP"],
      RV: ["90", "Billing Doc. Transfer", "VF01", "VBRK", "SD00"],
      WE: ["50", "Goods Receipt", "MIGO", "MKPF", "RMWE"],
    };
    rows.forEach((r, i) => {
      const [range, text, transaction, reference, business] =
        TYPES[r.AccountingDocumentType as string];
      assert.equal(
        r.AccountingDocument,
        range + String(i + 1).padStart(8, "0"),
      );
      assert.equal(r.AccountingDocumentTypeName, text);
      assert.equal(r.TransactionCode, transaction);
      assert.equal(r.ReferenceDocumentType, reference);
      assert.equal(r.BusinessTransactionType, business);
    });
    assert.ok(new Set(rows.map((r) => r.AccountingDocumentType)).size > 2);
    assert.equal(how("AccountingDocumentType"), "the row's document type");
    assert.equal(how("TransactionCode"), "follows the row's document type");
  });

  it("gives a document number that isn't a key its type's range", () => {
    const { rows, how } = keyed(
      ["Id"],
      `
        <Property Name="Id" Type="Edm.Int32" Nullable="false"/>
        <Property Name="Belnr" Type="Edm.String" MaxLength="10"/>
        <Property Name="Blart" Type="Edm.String" MaxLength="2"/>`,
    );
    const ranges: Record<string, string> = { SA: "01", KR: "19", DR: "18" };
    for (const r of rows)
      if (ranges[r.Blart as string])
        assert.ok((r.Belnr as string).startsWith(ranges[r.Blart as string]));
    assert.equal(how("Belnr"), "a number in its document type's range");
  });
});

describe("mock data: SAP's finance fields", () => {
  it("gives the ledger, chart of accounts and controlling area Best Practices'", () => {
    const { rows, how } = keyed(
      ["Id"],
      `
        <Property Name="Id" Type="Edm.Int32" Nullable="false"/>
        <Property Name="Ledger" Type="Edm.String" MaxLength="2"/>
        <Property Name="ChartOfAccounts" Type="Edm.String" MaxLength="4"/>
        <Property Name="Kokrs" Type="Edm.String" MaxLength="4"/>
        <Property Name="DocumentReferenceID" Type="Edm.String" MaxLength="16"/>`,
    );
    for (const r of rows) {
      assert.equal(r.Ledger, "0L");
      assert.equal(r.ChartOfAccounts, "YCOA");
      assert.equal(r.Kokrs, "A000");
      assert.match(r.DocumentReferenceID as string, /^INV-\d{6}$/);
    }
    assert.equal(how("Ledger"), '"0L"');
    assert.equal(
      how("DocumentReferenceID"),
      "a supplier's invoice number, INV-######",
    );
  });

  it("leaves a key named so its running number", () => {
    const { rows } = keyed(
      ["ChartOfAccounts"],
      `
        <Property Name="ChartOfAccounts" Type="Edm.String" MaxLength="4" Nullable="false"/>`,
    );
    assert.equal(rows.length, 30);
    assert.equal(rows[0].ChartOfAccounts, "0001");
  });
});

describe("mock data: SAP's organisation fields", () => {
  it("gives sales and purchasing Best Practices' values, and a plant its storage locations", () => {
    const { rows, how } = keyed(
      ["Id"],
      `
        <Property Name="Id" Type="Edm.Int32" Nullable="false"/>
        <Property Name="Plant" Type="Edm.String" MaxLength="4"/>
        <Property Name="StorageLocation" Type="Edm.String" MaxLength="4"/>
        <Property Name="StorageLocationName" Type="Edm.String" MaxLength="16"/>
        <Property Name="DistributionChannel" Type="Edm.String" MaxLength="2"/>
        <Property Name="DistributionChannelName" Type="Edm.String" MaxLength="20"/>
        <Property Name="Spart" Type="Edm.String" MaxLength="2"/>
        <Property Name="PurchasingGroup" Type="Edm.String" MaxLength="3"/>`,
    );
    for (const r of rows) {
      assert.match(
        r.StorageLocation as string,
        new RegExp(`^${(r.Plant as string).slice(0, 3)}[AB]$`),
      );
      assert.notEqual(r.StorageLocationName, r.StorageLocation);
      assert.equal(r.DistributionChannel, "10");
      assert.equal(r.DistributionChannelName, "Direct Sales");
      assert.equal(r.Spart, "00");
      assert.ok(["001", "002"].includes(r.PurchasingGroup as string));
    }
    assert.equal(
      how("StorageLocation"),
      "a storage location of the row's plant",
    );
    assert.equal(how("DistributionChannel"), '"10", Direct Sales');
  });

  it("gives a value help of one code one row", () => {
    const { rows, how } = keyed(
      ["DistributionChannel"],
      `
        <Property Name="DistributionChannel" Type="Edm.String" MaxLength="2" Nullable="false"/>
        <Property Name="DistributionChannelName" Type="Edm.String" MaxLength="20"/>`,
    );
    assert.deepEqual(rows, [
      { DistributionChannel: "10", DistributionChannelName: "Direct Sales" },
    ]);
    assert.equal(how("DistributionChannel"), "a row for its one code");
  });
});

describe("mock data: SAP's logistics fields", () => {
  it("gives types, Incoterms, payment terms and SD statuses SAP's codes and texts", () => {
    const { rows, how } = keyed(
      ["Id"],
      `
        <Property Name="Id" Type="Edm.Int32" Nullable="false"/>
        <Property Name="PurchaseOrderType" Type="Edm.String" MaxLength="4"/>
        <Property Name="SalesOrderType" Type="Edm.String" MaxLength="4"/>
        <Property Name="Auart" Type="Edm.String" MaxLength="4"/>
        <Property Name="ProductType" Type="Edm.String" MaxLength="4"/>
        <Property Name="ProductTypeName" Type="Edm.String" MaxLength="25"/>
        <Property Name="IncotermsClassification" Type="Edm.String" MaxLength="3"/>
        <Property Name="PaymentTerms" Type="Edm.String" MaxLength="4"/>
        <Property Name="OverallSDProcessStatus" Type="Edm.String" MaxLength="1"/>
        <Property Name="OverallSDProcessStatusDesc" Type="Edm.String" MaxLength="40"/>`,
    );
    const TYPES: Record<string, string> = {
      FERT: "Finished Product",
      HAWA: "Trading Goods",
      ROH: "Raw Material",
    };
    const STATUSES: Record<string, string> = {
      A: "Not yet processed",
      B: "Partially processed",
      C: "Completely processed",
    };
    for (const r of rows) {
      assert.equal(r.PurchaseOrderType, "NB");
      assert.equal(r.SalesOrderType, "OR");
      assert.equal(r.Auart, "TA");
      assert.equal(r.ProductTypeName, TYPES[r.ProductType as string]);
      assert.ok(
        ["EXW", "FCA", "CIF", "DAP", "DDP"].includes(
          r.IncotermsClassification as string,
        ),
      );
      assert.equal(r.PaymentTerms, "0001");
      // SAP's own status codes, not the generic ones, with their text
      assert.equal(
        r.OverallSDProcessStatusDesc,
        STATUSES[r.OverallSDProcessStatus as string],
      );
    }
    assert.equal(how("ProductType"), "one of 3 codes");
    assert.equal(
      how("OverallSDProcessStatusDesc"),
      "the text of its OverallSDProcessStatus",
    );
  });
});

describe("mock data: debit and credit", () => {
  it("gives a posting key that fits the side and the account type", () => {
    const { rows, how } = keyed(
      ["Id"],
      `
        <Property Name="Id" Type="Edm.Int32" Nullable="false"/>
        <Property Name="DebitCreditCode" Type="Edm.String" MaxLength="1"/>
        <Property Name="DebitCreditCodeName" Type="Edm.String" MaxLength="20"/>
        <Property Name="FinancialAccountType" Type="Edm.String" MaxLength="1"/>
        <Property Name="PostingKey" Type="Edm.String" MaxLength="2"/>
        <Property Name="Bschl" Type="Edm.String" MaxLength="2"/>`,
    );
    const KEYS: Record<string, string> = {
      SS: "40",
      HS: "50",
      SD: "01",
      HD: "11",
      SK: "21",
      HK: "31",
    };
    for (const r of rows) {
      const side = r.DebitCreditCode as string;
      assert.equal(r.DebitCreditCodeName, side === "S" ? "Debit" : "Credit");
      assert.equal(
        r.PostingKey,
        KEYS[side + (r.FinancialAccountType as string)],
      );
      assert.equal(r.Bschl, r.PostingKey);
    }
    assert.deepEqual([...new Set(rows.map((r) => r.DebitCreditCode))].sort(), [
      "H",
      "S",
    ]);
    assert.equal(how("DebitCreditCode"), "the row's debit or credit");
    assert.equal(
      how("PostingKey"),
      "follows the row's debit or credit and account type",
    );
  });
});

describe("mock data: users", () => {
  it("gives a user an ID such as HSILVA, and its name the same person's", () => {
    const { rows, how } = keyed(
      ["Id"],
      `
        <Property Name="Id" Type="Edm.Int32" Nullable="false"/>
        <Property Name="CreatedByUser" Type="Edm.String" MaxLength="12"/>
        <Property Name="CreatedByUserDescription" Type="Edm.String" MaxLength="80"/>
        <Property Name="LastChangedBy" Type="Edm.String" MaxLength="12"/>
        <Property Name="LastChangedByName" Type="Edm.String" MaxLength="80"/>
        <Property Name="Ernam" Type="Edm.String" MaxLength="12"/>
        <Property Name="ContactName" Type="Edm.String" MaxLength="40"/>`,
    );
    const id = (name: string) => {
      const [first, last] = name.split(" ");
      return `${first[0]}${last}`.toUpperCase().slice(0, 12);
    };
    for (const r of rows) {
      assert.match(r.CreatedByUser as string, /^[A-Z]{2,12}$/);
      assert.match(r.Ernam as string, /^[A-Z]{2,12}$/);
      assert.equal(r.CreatedByUser, id(r.CreatedByUserDescription as string));
      assert.equal(r.LastChangedBy, id(r.LastChangedByName as string));
    }
    // A user isn't the row's contact, and its creator not always its last changer
    assert.ok(
      rows.some((r) => id(r.ContactName as string) !== r.CreatedByUser),
    );
    assert.ok(rows.some((r) => r.LastChangedBy !== r.CreatedByUser));
    assert.equal(how("CreatedByUser"), "a user ID, such as HSILVA");
    assert.match(how("LastChangedByName"), /^the name of the row's user/);
  });
});

describe("mock data: a document's two currencies", () => {
  const amount = (name: string, currency: string) => `
        <Property Name="${name}" Type="Edm.Decimal" Precision="23" Scale="3">
          <Annotation Term="Org.OData.Measures.V1.ISOCurrency" Path="${currency}"/>
        </Property>`;

  it("posts most in the company code's currency, at the rate 1, and converts the rest", () => {
    const { rows, how } = keyed(
      ["AccountingDocument"],
      `
        <Property Name="AccountingDocument" Type="Edm.String" MaxLength="10" Nullable="false"/>
        <Property Name="TransactionCurrency" Type="Edm.String" MaxLength="5"/>
        <Property Name="CompanyCodeCurrency" Type="Edm.String" MaxLength="5"/>
        <Property Name="ExchangeRate" Type="Edm.Decimal" Precision="9" Scale="5"/>
        ${amount("AmountInTransactionCurrency", "TransactionCurrency")}
        ${amount("AmountInCompanyCodeCurrency", "CompanyCodeCurrency")}`,
    );
    const same = rows.filter(
      (r) => r.TransactionCurrency === r.CompanyCodeCurrency,
    );
    assert.ok(same.length > 15 && same.length < 30, `${same.length}`);
    for (const r of rows) {
      const t = Number(r.AmountInTransactionCurrency);
      const c = Number(r.AmountInCompanyCodeCurrency);
      if (r.TransactionCurrency === r.CompanyCodeCurrency) {
        assert.equal(r.ExchangeRate, "1.00000");
        assert.equal(c, t);
      } else {
        // The ECB's cross rate through the euro, within 2 % by the row's date
        const cross =
          EUR_RATES[r.CompanyCodeCurrency as string] /
          EUR_RATES[r.TransactionCurrency as string];
        const rate = Number(r.ExchangeRate);
        assert.ok(
          Math.abs(rate / cross - 1) <= 0.021,
          `${String(r.TransactionCurrency)}->${String(r.CompanyCodeCurrency)} ${rate}, not ${cross}`,
        );
        // At the rate, to the company code currency's decimals (none in yen)
        assert.ok(Math.abs(c - t * rate) <= 0.5, `${t} ${c}`);
      }
    }
    // Documents on different days, at different rates
    const foreign = rows.filter(
      (r) => r.TransactionCurrency !== r.CompanyCodeCurrency,
    );
    assert.ok(new Set(foreign.map((r) => r.ExchangeRate)).size > 1);
    assert.equal(
      how("TransactionCurrency"),
      "CompanyCodeCurrency, or another on about 1 row in 5",
    );
    assert.equal(
      how("ExchangeRate"),
      `1 in CompanyCodeCurrency, else the ECB's rate of ${RATES_DATE}, within 2 % by date`,
    );
    assert.equal(
      how("AmountInCompanyCodeCurrency"),
      "AmountInTransactionCurrency at the row's exchange rate",
    );
  });

  it("dates a rate as its row, and gives a day one rate", () => {
    const { rows, how } = keyed(
      ["Id"],
      `
        <Property Name="Id" Type="Edm.Int32" Nullable="false"/>
        <Property Name="PostingDate" Type="Edm.Date"/>
        <Property Name="ExchangeRateDate" Type="Edm.Date"/>
        <Property Name="TransactionCurrency" Type="Edm.String" MaxLength="5"/>
        <Property Name="CompanyCodeCurrency" Type="Edm.String" MaxLength="5"/>
        <Property Name="ExchangeRate" Type="Edm.Decimal" Precision="9" Scale="5"/>`,
    );
    const rateOf = new Map<string, unknown>();
    for (const r of rows) {
      assert.equal(r.ExchangeRateDate, r.PostingDate);
      const day = [
        r.ExchangeRateDate,
        r.TransactionCurrency,
        r.CompanyCodeCurrency,
      ].join();
      if (!rateOf.has(day)) rateOf.set(day, r.ExchangeRate);
      assert.equal(r.ExchangeRate, rateOf.get(day), day);
    }
    assert.equal(how("ExchangeRateDate"), "the row's date");
  });

  it("gives a rate SAP's standard rate type, M", () => {
    const { rows, how } = keyed(
      ["Id"],
      `
        <Property Name="Id" Type="Edm.Int32" Nullable="false"/>
        <Property Name="ExchangeRateType" Type="Edm.String" MaxLength="4"/>
        <Property Name="ExchangeRateTypeName" Type="Edm.String" MaxLength="40"/>
        <Property Name="Kurst" Type="Edm.String" MaxLength="4"/>`,
    );
    for (const r of rows) {
      assert.equal(r.ExchangeRateType, "M");
      assert.equal(r.Kurst, "M");
      assert.equal(
        r.ExchangeRateTypeName,
        "Standard translation at average rate",
      );
    }
    assert.equal(how("ExchangeRateType"), "M, the standard rate type");
  });

  it("gives a rate typed as text a rate, the real one in a document", () => {
    const alone = keyed(
      ["Id"],
      `
        <Property Name="Id" Type="Edm.Int32" Nullable="false"/>
        <Property Name="Kursf" Type="Edm.String" MaxLength="12"/>`,
    );
    for (const r of alone.rows) {
      assert.match(r.Kursf as string, /^\d\.\d{5}$/);
      assert.ok(Number(r.Kursf) >= 0.5 && Number(r.Kursf) <= 2);
    }
    assert.equal(alone.how("Kursf"), "an exchange rate, 0.5 to 2");
    const { rows, how } = keyed(
      ["Id"],
      `
        <Property Name="Id" Type="Edm.Int32" Nullable="false"/>
        <Property Name="TransactionCurrency" Type="Edm.String" MaxLength="5"/>
        <Property Name="CompanyCodeCurrency" Type="Edm.String" MaxLength="5"/>
        <Property Name="ExchangeRate" Type="Edm.String" MaxLength="12"/>
        ${amount("AmountInTransactionCurrency", "TransactionCurrency")}
        ${amount("AmountInCompanyCodeCurrency", "CompanyCodeCurrency")}`,
    );
    for (const r of rows) {
      const rate = Number(r.ExchangeRate);
      assert.match(r.ExchangeRate as string, /^\d+\.\d{5}$/);
      if (r.TransactionCurrency === r.CompanyCodeCurrency)
        assert.equal(r.ExchangeRate, "1.00000");
      else {
        const cross =
          EUR_RATES[r.CompanyCodeCurrency as string] /
          EUR_RATES[r.TransactionCurrency as string];
        assert.ok(Math.abs(rate / cross - 1) <= 0.021, `${rate}, not ${cross}`);
      }
      assert.ok(
        Math.abs(
          Number(r.AmountInCompanyCodeCurrency) -
            Number(r.AmountInTransactionCurrency) * rate,
        ) <= 0.5,
      );
    }
    assert.match(
      how("ExchangeRate"),
      /^1 in CompanyCodeCurrency, else the ECB's rate/,
    );
  });

  it("takes its rates from a fixed list, not the network", (t) => {
    t.mock.method(globalThis, "fetch", () => {
      throw new Error("fetch called");
    });
    const { rows } = keyed(
      ["Id"],
      `
        <Property Name="Id" Type="Edm.Int32" Nullable="false"/>
        <Property Name="TransactionCurrency" Type="Edm.String" MaxLength="5"/>
        <Property Name="CompanyCodeCurrency" Type="Edm.String" MaxLength="5"/>
        <Property Name="ExchangeRate" Type="Edm.Decimal" Precision="9" Scale="5"/>`,
    );
    assert.equal(rows.length, 30);
  });

  it("leaves a single currency alone", () => {
    const { rows } = keyed(
      ["Id"],
      `
        <Property Name="Id" Type="Edm.Int32" Nullable="false"/>
        <Property Name="TransactionCurrency" Type="Edm.String" MaxLength="5"/>
        <Property Name="Country" Type="Edm.String" MaxLength="3"/>`,
    );
    assert.ok(together(rows, "Country", "TransactionCurrency") > 0.99);
  });
});

describe("mock data: a key of several parts", () => {
  const last = String(new Date().getUTCFullYear() - 1);
  const JOURNAL_ENTRY = `
        <Property Name="CompanyCode" Type="Edm.String" MaxLength="4" Nullable="false"/>
        <Property Name="FiscalYear" Type="Edm.String" MaxLength="4" Nullable="false"/>
        <Property Name="AccountingDocument" Type="Edm.String" MaxLength="10" Nullable="false"/>
        <Property Name="Currency" Type="Edm.String" MaxLength="5"/>`;

  it("counts up one part, and gives the others values of the row", () => {
    const { rows, how } = keyed(
      ["CompanyCode", "FiscalYear", "AccountingDocument"],
      JOURNAL_ENTRY,
    );
    assert.equal(rows.length, 30);
    // Counts up in its document type's range: 1900000001, 0100000002
    assert.deepEqual(
      rows.map((r) => (r.AccountingDocument as string).slice(2)),
      rows.map((_, i) => String(i + 1).padStart(8, "0")),
    );
    for (const r of rows) {
      assert.match(r.AccountingDocument as string, /^(01|18|19|50|51|90)/);
      assert.match(r.CompanyCode as string, /^\d{4}$/);
      assert.equal(r.FiscalYear, last);
    }
    // Several company codes, each with its currency, as a row's place has them
    assert.ok(new Set(rows.map((r) => r.CompanyCode)).size > 1);
    assert.ok(together(rows, "CompanyCode", "Currency") > 0.99);
    assert.equal(
      how("AccountingDocument"),
      "a running number in its document type's range",
    );
    assert.equal(how("CompanyCode"), "follows the row's place");
    assert.equal(how("FiscalYear"), "the year of the row's date");
  });

  it("doesn't count up a company code or year, wherever it is", () => {
    // BKPF's order: the document number in the middle
    const { rows, how } = keyed(
      ["Bukrs", "Belnr", "Gjahr"],
      `
        <Property Name="Bukrs" Type="Edm.String" MaxLength="4" Nullable="false"/>
        <Property Name="Belnr" Type="Edm.String" MaxLength="10" Nullable="false"/>
        <Property Name="Gjahr" Type="Edm.String" MaxLength="4" Nullable="false"/>`,
    );
    assert.match(rows[2].Belnr as string, /^\d\d00000003$/);
    assert.equal(rows[2].Gjahr, last);
    assert.equal(how("Belnr"), "a running number in its document type's range");
  });

  it("counts up the last part when it knows none of them", () => {
    const { rows, how } = keyed(
      ["Warehouse", "StorageBin"],
      `
        <Property Name="Warehouse" Type="Edm.String" MaxLength="20" Nullable="false"/>
        <Property Name="StorageBin" Type="Edm.String" MaxLength="10" Nullable="false"/>`,
    );
    assert.equal(rows[0].StorageBin, "0000000001");
    assert.equal(how("StorageBin"), "a running number");
    assert.equal(how("Warehouse"), "its name and a number");
  });

  it("takes a rule's values for a part that doesn't count up", () => {
    const { rows, how } = keyed(
      ["CompanyCode", "FiscalYear", "AccountingDocument"],
      JOURNAL_ENTRY,
      { CompanyCode: ["1010", "1710"], AccountingDocument: "01########" },
    );
    assert.equal(rows[0].AccountingDocument, "0100000001");
    assert.ok(
      rows.every((r) => ["1010", "1710"].includes(String(r.CompanyCode))),
    );
    assert.equal(how("CompanyCode"), "one of 2 values");
  });

  it("needs a running number in one part", () => {
    assert.throws(
      () =>
        keyed(["CompanyCode", "FiscalYear"], JOURNAL_ENTRY, {
          CompanyCode: "1010",
          FiscalYear: "2025",
        }),
      /mock "FiscalYear": Docs's key \(CompanyCode, FiscalYear\) needs a running number in one of its parts/,
    );
  });
});

describe("mock data: code lists", () => {
  const DOC = `
        <Property Name="Id" Type="Edm.Int32" Nullable="false"/>
        <Property Name="AccountingDocumentType" Type="Edm.String" MaxLength="2"/>
        <Property Name="AccountingDocumentTypeName" Type="Edm.String" MaxLength="40"/>
        <Property Name="AccountingDocumentType_Text" Type="Edm.String" MaxLength="40"/>
        <Property Name="Priority" Type="Edm.Byte"/>
        <Property Name="PriorityDescription" Type="Edm.String" MaxLength="40"/>
        <Property Name="Status" Type="Edm.String" MaxLength="1"/>
        <Property Name="StatusText" Type="Edm.String" MaxLength="40"/>`;
  const TYPES = {
    SA: "G/L Account Document",
    KR: "Vendor Invoice",
    DR: "Customer Invoice",
  };

  it("gives a code one of its codes, and the code's text to its texts", () => {
    const { rows, how } = keyed(["Id"], DOC, {
      AccountingDocumentType: TYPES,
      Priority: { "1": "High", "2": "Medium", "3": "Low" },
      StatusText: "Open",
    });
    for (const r of rows) {
      const type = r.AccountingDocumentType as keyof typeof TYPES;
      assert.ok(type in TYPES, type);
      // Cut to its MaxLength
      assert.equal(r.AccountingDocumentTypeName, TYPES[type].slice(0, 20));
      assert.equal(r.AccountingDocumentType_Text, TYPES[type]);
      assert.equal(
        r.PriorityDescription,
        { 1: "High", 2: "Medium", 3: "Low" }[r.Priority as 1 | 2 | 3],
      );
      // A text with a rule of its own keeps it
      assert.equal(r.StatusText, "Open");
    }
    assert.equal(new Set(rows.map((r) => r.AccountingDocumentType)).size, 3);
    assert.equal(how("AccountingDocumentType"), "one of 3 codes");
    assert.equal(
      how("AccountingDocumentTypeName"),
      "the text of its AccountingDocumentType",
    );
    assert.equal(how("StatusText"), '"Open"');
  });

  it("gives a set keyed by a code a row per code, with its text", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mock-"));
    fs.writeFileSync(
      path.join(dir, "metadata.xml"),
      `<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">
  <edmx:DataServices>
    <Schema Namespace="Z" xmlns="http://docs.oasis-open.org/odata/ns/edm">
      <EntityType Name="Doc">
        <Key><PropertyRef Name="Id"/></Key>${DOC}
      </EntityType>
      <EntityType Name="DocTypeVH">
        <Key><PropertyRef Name="AccountingDocumentType"/></Key>
        <Property Name="AccountingDocumentType" Type="Edm.String" MaxLength="2" Nullable="false"/>
        <Property Name="AccountingDocumentType_Text" Type="Edm.String" MaxLength="40"/>
      </EntityType>
      <EntityContainer Name="C">
        <EntitySet Name="Docs" EntityType="Z.Doc"/>
        <EntitySet Name="DocTypeVH" EntityType="Z.DocTypeVH"/>
      </EntityContainer>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>`,
    );
    fs.writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({ mock: { AccountingDocumentType: TYPES } }),
    );
    try {
      const { model, store } = load(dir, 30);
      assert.deepEqual(
        store.rows("DocTypeVH"),
        Object.entries(TYPES).map(([code, text]) => ({
          AccountingDocumentType: code,
          AccountingDocumentType_Text: text,
        })),
      );
      // What the value help offers is what the documents hold
      for (const r of store.rows("Docs"))
        assert.ok(String(r.AccountingDocumentType) in TYPES);
      const rules = resolveMockRules(model, loadConfig(dir).mock);
      assert.equal(
        sourceOf(model, rules, "DocTypeVH", "AccountingDocumentType").how,
        "a row for each of its 3 codes",
      );
    } finally {
      fs.rmSync(dir, { recursive: true });
    }
  });

  it("says when a code doesn't fit its property", () => {
    assert.throws(
      () =>
        keyed(["Id"], DOC, {
          "Docs.AccountingDocumentType": { ABC: "Too long" },
        }),
      /"ABC" is 3 long, MaxLength is 2/,
    );
  });
});
