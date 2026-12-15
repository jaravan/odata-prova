# Mock data

Each entity set without a data file gets 20 generated rows, the same ones on every start within a year. A set of items, whose key holds its parent's (an order's items), gets 1 to 5 rows under each parent instead, as no SAP document is without items ([lib/generate.ts](../lib/generate.ts)). It's decided per entity set: write files for some sets, and let the rest be generated. A key the type can't hold more of ends the rows: an `Edm.Byte` key gets 255 at most, a `MaxLength="1"` one 9.

The generated rows:

- **Fit the metadata:** MaxLength, Precision and Scale, enums and complex types.
- **Look plausible:** the property name picks the value: a `Currency` holds EUR or USD, an `Email` an address, a `City` a city. Where the metadata says more, that wins over the name.
  - A code's name or text isn't the code: `CompanyCodeName` is `Company Code 1010`, not `1010`.
  - A `…Criticality` is 0 to 3, and an `IsBlockedText` says Yes or No as `IsBlocked` is. A deletion or blocked flag (`IsDeleted`, `DeletionIndicator`, `Loekz`, `IsBlocked`, `Sperr`) is set on about 1 row in 10.
  - A percentage is 0 to 100, mostly 40 or more, now and then 0 or 100. It's known by its name (`DiscountPercent`, `Confidence`, `TaxRate`), its label (`Confidence Level [%]`, in `sap:label` or `Common.Label`) or its unit (`Measures.Unit` `%`), and its unit property holds `%`. A decimal `Ratio` or `Factor` is 0 to 1 the same way. An `ExchangeRate` or `HourlyRate` isn't a percentage.
  - A number keeps within its `Validation.Minimum` and `Maximum`. A `UI.DataPoint` shown as progress is 0 to its `TargetValue` (100 without one, or the row's own when it's a path), and one shown as a rating 0 to its target (5) in steps of 0.5.
  - An amount's currency and a quantity's unit are the properties the metadata names (`Measures.ISOCurrency`, `Measures.Unit`, `sap:unit`).
- **Number SAP's documents as SAP does:** a purchase order is `4500000001`, a supplier ID `17300001`, by SAP's field names (`PurchaseOrder`, `Ebeln`, `Lifnr`, ...), see [SAP's field names](#saps-field-names).
- **Agree within a row:**
  - A row's city, postal code, region, country, currency, language and company code belong together: Walldorf, 69190, Germany, EUR, 1010. Its plant, sales and purchasing organization are its company code, as SAP's Best Practices set them up, and their names say so: `Company Code 1010`, `Plant 1010`. Its storage location is one of the plant's: `101A` or `101B`.
  - Its first and last name, contact name and email addresses belong to one person: Hugo Silva, `hugo.silva@example.com`. A plain `Name` is what its type says: a `City`'s is the row's city, a `Product`'s its product.
  - A user is an ID as SAP has one, not a name: `CreatedByUser` `HSILVA`, with `Hugo Silva` in its `CreatedByUserDescription`. `CreatedBy`, `LastChangedBy` and `Ernam` too.
  - A status and its text agree: `O` and `Open`, `X` and `Cancelled`. A code's text, its `…Name` or `…Text`, is the same in every row with that code: `CompanyCode` 1010 has one `CompanyCodeName`.
  - An accounting document's type (`SA`, `KR`, `DR`, `RE`, `RV` or `WE`) sets its number range, transaction and reference: a `KR` Vendor Invoice is `1900000001`, posted with `FB60`, and an `SA` G/L posting is `0100000002`, with `FB50`. Its `DocumentReferenceID` is the supplier's invoice number: `INV-004711`.
  - A posting key fits its line's debit or credit and account type: `40` debits a G/L account, `31` credits a supplier.
  - A document with a transaction and a company code currency is posted in its company code's on most rows, at an `ExchangeRate` of 1 with equal amounts in both, and in another on about 1 in 5, with `AmountInCompanyCodeCurrency` the `AmountInTransactionCurrency` at its rate. An `ExchangeRate` outside such a document, a number or a text, is 0.5 to 2. The rate is the European Central Bank's between the two, of a fixed day, moving up to 2 % either way by the row's date, which its `ExchangeRateDate` holds, at the rate type `M`: never fetched, so the server starts offline and the rows stay the same.
  - Its material and unit come from one product, and a counted unit has a whole quantity: `5.000 PC`, but `41.650 L`. A price suits the product.
  - An amount has its currency's decimals, as SAP's table `TCURX` has them: `25487.00 JPY`, `25.487 KWD` (in a property whose `Scale` holds three), and two for the rest. Its currency is the property the metadata gives it, or the row's only currency when the amount is named like one (`NetPrice`, `TotalAmount`).
  - Its dates are in order: created or ordered first, then changed, shipped or due. An open validity ends on `9999-12-31`. Later rows have later dates, as document numbers do. Dates fall in last year, and a number named like a year (`ModelYear`) is last year or one of the three before. A fiscal year and period are the year and month of the row's date: `2025` and `003` for a posting in March.
- **Agree with their header:** an order's items have its currency, exchange rate and its date, company code and plant, and its total is the sum of theirs, when it's clear which properties those are. Every order has 1 to 5 items, numbered as SAP numbers them: `00010`, `00020`.
- **Link up:** foreign keys point at real rows, so navigation and `$expand` work.

`MOCK_ROWS=50` changes the row count. `MOCK_ROWS=0` turns generation off. A data file with only a header row keeps its entity set empty.

## Changing a column

When some generated values are only a stand-in, the startup says so in one line:

```
  2 properties use filler values: add --explain to see them, and what to put in config.json
```

`--explain` lists them, with the label your app shows and a sample, and a block to paste into the model's `config.json`:

```
$ npx odata-prova ./MySrv --explain
2 properties use filler values:

  PurchaseOrderSet.Incoterms   "Incoterms"   Incoterms 1
  PurchaseOrderSet.ZzProject   "Project"     38150427

To change them, add to config.json:

  "mock": {
    "PurchaseOrderSet.Incoterms": ["...", "..."],
    "PurchaseOrderSet.ZzProject": "ZZ######"
  }

Everything else looks fine. To see how every property is generated: --explain all
```

Paste it into `MySrv/config.json`, inside `{ }`, and edit the values:

```json
{
  "mock": {
    "PurchaseOrderSet.Incoterms": ["EXW", "FOB", "FOB", "CIF"],
    "PurchaseOrderSet.ZzProject": "PRJ-####"
  }
}
```

Save it, and refresh the app: every generated order has one of those Incoterms, FOB the most, and a project numbered `PRJ-0001`, `PRJ-0002`, and so on. Any property can have a rule, not only the ones `--explain` lists. `--explain all` shows how every property is generated, and what decides it.

## Editing the generated data

Rules describe columns. For particular rows ("order 4500000003 is cancelled"), write the data to files and edit them:

```sh
npx odata-prova ./MySrv --write-data    # writes MySrv/data/, 20 rows per set, items 1 to 5 per order (--mock-rows 50 for more)
# edit the files: realistic names, the statuses you need to test, edge cases
npx odata-prova ./MySrv                 # serves your edited files
```

It writes the rows the server would generate, rules included, as CSV files (JSON for complex values), and exits. It writes only for entity sets without a data file, and never overwrites one. Delete a file to have its entity set generated again.

With Docker:

```sh
docker run --rm --user "$(id -u):$(id -g)" -v "$PWD/MySrv:/models/MySrv" ghcr.io/jaravan/odata-prova node server.js --write-data
```

`odata-prova-mock-data ./MySrv`, and `node mock-data.js` in the image, do the same.

## Derived values

Derived values aren't recalculated. Deleting an item leaves its order's total as it was: the server stores what it's sent, and has no business logic. SAP's fe-mockserver behaves the same, unless you write hooks for it.

## More

### Rule values

A rule's value is one of these:

| You write                                              | Each generated row gets                                                                                                                   |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `"45########"`                                         | A running number in the `#`s, zero-padded to their count, the rest as written: `4500000001`, `4500000002`                                 |
| `"####0"`                                              | The same, so an item counts by 10: `00010`, `00020`. A key part under a parent starts over for each parent.                               |
| `"100..50000"`                                         | A number in that range, with the property's decimals (on a text property, the decimals written)                                           |
| `"2025-01-01..2025-06-30"`                             | A date in that range                                                                                                                      |
| `"EUR"`, `5`, `true`                                   | Always that value                                                                                                                         |
| `["Open", "Approved"]`                                 | One of those. Repeat a value to make it more likely: `["Open", "Open", "Approved"]`                                                       |
| `{ "KR": "Vendor Invoice", "DR": "Customer Invoice" }` | One of the codes. The property named as its text gets the code's: `…Name`, `…Text`, `…_Text`, `…Txt`, `…Desc`, `…Descr` or `…Description` |

A list is never read for `#` or `..`: to always write `A#1`, write `["A#1"]`.

A key needs a running number, so every row's key is different. In a key of several parts, one part counts up, the one a rule numbers, else the last that isn't a company code, year, language, currency or country, and the others take any rule: a journal entry keyed by `CompanyCode`, `FiscalYear` and `AccountingDocument` numbers the document, and its company code and year follow the row. A code list on a key of one property (a value help, such as `I_AccountingDocumentTypeVH`) gives its set a row per code, with its text, so the value help offers what the other sets hold. A foreign key always holds the key of the row it points at, so it takes no rule.

### Rule keys

- `"Set.Property"`: that entity set's property.
- `"Property"`: that property in every entity set that has it.
- `"Set.Address/City"` or `"Address/City"`: a member of a complex property.
- A collection of values (`"Tags"`) gets two values, each by the rule; a collection of complex values takes rules for its members.

Names match whatever their case. A rule sets its property only: with `"Currency": "EUR"`, the rows' cities and countries still vary, and an item still takes its order's company code.

### Sharing rules: extends

Several services can share rules, and operations, from other `config.json` files:

```json
{
  "extends": "../shared/sap-fields.json",
  "mock": { "PurchaseOrderSet.Status": ["Open", "Approved"] }
}
```

`extends` is a path, relative to the file that names it, or a list of them. Those files can extend others in turn. With Docker, mount the shared folder too: `-v "$PWD/shared:/models/shared:ro"`.

### Which rule wins

- A `"Set.Property"` rule over a `"Property"` rule.
- The model's own `config.json` over a file it extends, and a later file of an `extends` list over an earlier one.
- Any rule over [SAP's field names](#saps-field-names).

### SAP's field names

Properties named as SAP names them, in its APIs or by their DDIC names, get numbers in SAP's standard ranges, or its standard values, with no rule, from [lib/sap-fields.ts](../lib/sap-fields.ts):

| Field                     | Names                                                                                 | Value                                                   |
| ------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Purchase order            | `PurchaseOrder`, `PurchaseOrderId`, `Ebeln`                                           | `45########`                                            |
| Purchase order item       | `PurchaseOrderItem`, `Ebelp`                                                          | `####0`                                                 |
| Purchase requisition      | `PurchaseRequisition`, `Banfn`                                                        | `001#######`                                            |
| Sales order               | `SalesOrder`, `SalesOrderId`, `Vbeln`                                                 | `000#######`                                            |
| Sales order item          | `SalesOrderItem`, `Posnr`                                                             | `#####0`                                                |
| Outbound delivery         | `OutboundDelivery`, `DeliveryDocument`                                                | `008#######`                                            |
| Billing document          | `BillingDocument`                                                                     | `009#######`                                            |
| Material document         | `MaterialDocument`, `Mblnr`                                                           | `49########`                                            |
| Supplier                  | `Supplier`, `SupplierId`, `Lifnr`                                                     | `173#####`                                              |
| Customer                  | `Customer`, `CustomerId`, `Kunnr`                                                     | `171#####`                                              |
| Material                  | `Material`, `MaterialId`, `Matnr`                                                     | `TG##`                                                  |
| Purchase order type       | `PurchaseOrderType`, `Bsart`                                                          | `NB` Standard PO                                        |
| Sales order type          | `SalesOrderType`, `SalesDocumentType`, `Auart`                                        | `OR` Standard Order (`TA` in `Auart`)                   |
| Product type              | `ProductType`, `Mtart`                                                                | `FERT`, `HAWA`, `ROH`, with texts                       |
| Incoterms                 | `IncotermsClassification`, `Inco1`                                                    | `EXW`, `FCA`, `CIF`, `DAP`, `DDP`, with texts           |
| Payment terms             | `PaymentTerms`, `Zterm`                                                               | `0001` Pay immediately w/o deduction                    |
| Sales and delivery status | `OverallSDProcessStatus`, `OverallDeliveryStatus`, `DeliveryStatus`, `Gbstk`, `Lfstk` | `A`, `B`, `C`: not yet, partially, completely processed |
| Distribution channel      | `DistributionChannel`, `Vtweg`                                                        | `10` Direct Sales                                       |
| Division                  | `Division`, `Spart`                                                                   | `00` Cross-Division                                     |
| Purchasing group          | `PurchasingGroup`, `Ekgrp`                                                            | `001`, `002`                                            |
| Ledger                    | `Ledger`, `SourceLedger`, `Rldnr`                                                     | `0L`                                                    |
| Chart of accounts         | `ChartOfAccounts`, `Ktopl`                                                            | `YCOA`                                                  |
| Controlling area          | `ControllingArea`, `Kokrs`                                                            | `A000`                                                  |

A key named `ID`, `Id`, `Number` or `Key` goes by its entity type's name: `A_PurchaseRequisitionType.ID` is a purchase requisition's. A value applies only where it fits the property, and a running number only to a number or a text of at most 12 characters: a `Supplier` of 80 is a name, and gets one.

### Mistakes

A rule that doesn't fit the model stops the start, every mistake listed with how to fix it:

```
MySrv/config.json: 2 mock rules that don't fit the model:
  mock "PurchaseOrderSet.Staus": PurchaseOrderSet has no property Staus. Did you mean "Status"?
  mock "PurchaseOrderSet.Currency": "EURO" is 4 long, MaxLength is 3
```

A rule from a shared file that names a set or property this model doesn't have is skipped instead: `--explain all` lists it as unused.

While the server runs, a mistake doesn't stop it: the log shows the same message, and the rows stay as they were until the rules are fixed.

### Changing rules while the server runs

The server watches `config.json`, and the files it extends. When the mock rules change, the generated sets are generated again, and the log says which:

```
MySrv/config.json: mock rules changed
  PurchaseOrderSet: regenerated
  PurchaseOrderItemSet: has your changes, kept (restart to regenerate it)
```

- **Your writes are kept.** A set changed by a write since the start keeps its rows. So does a set whose rows other kept rows point at, when the new rules change its keys: `PurchaseOrderSet: kept, PurchaseOrderItemSet refers to it and has your changes`.
- **Only the sets that come out different** are replaced. Their delta links answer `410 Gone`, as after a restart.
- **Not with `--persist`:** there the rules apply at the next start, see below.
- **Only the mock rules.** A change to `operations`, `metadata.xml` or a data file needs a restart.

### With --persist

With `--persist`, the generated rows are saved at the first start, and loaded from then on. At each start after, the generated sets are generated again, by the rules as they are then, and the ones that come out different replace what was saved:

```
Saved state: loaded from MySrv.db (the rows above are not used)
The mock rules or the generator changed since the state was saved:
  PurchaseOrderSet: regenerated
  PurchaseOrderItemSet: has your changes, kept (--persist-reset to regenerate it)
```

That's a change to the mock rules, to `--mock-rows`, or a new version of odata-prova that generates rows differently. A set with your writes is kept, as is a set whose keys would change under rows with writes that point at them. `--persist-reset` starts over from the data files and generated rows, your writes dropped. With replicas on PostgreSQL, the first server that starts does it, and the others load what it saved.

A state saved by version 0.20.0 or before doesn't record which sets are as generated: its sets are all kept. Start once with `--persist-reset` for the rules to apply from then on.
