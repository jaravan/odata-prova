// Mock data: SAP documents whose values agree (types, numbers, postings, users, org units,
// currencies, keys of several parts) and code lists.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { loadConfig } from "../lib/config.ts";
import { resolveMockRules } from "../lib/mock-rules.ts";
import { sourceOf } from "../lib/mock-sources.ts";
import { EUR_RATES, RATES_DATE } from "../lib/exchange-rates.ts";
import { load, together, keyed } from "./mock-helpers.ts";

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
