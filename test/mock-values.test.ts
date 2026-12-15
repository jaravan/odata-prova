// Mock data: values by name and by what the metadata says (labels, units, bounds, data
// points), and where each comes from (--explain).

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { PO_MODEL } from "./helpers.ts";
import { loadConfig } from "../lib/config.ts";
import { resolveMockRules } from "../lib/mock-rules.ts";
import { sourceOf } from "../lib/mock-sources.ts";
import { FIXTURES, load, modelCopy, docs, from } from "./mock-helpers.ts";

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
