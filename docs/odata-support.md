# Supported OData features

## Types

All primitive Edm types, plus the ones below. Geography and geometry values aren't generated (they are `null`) and can't be filtered on, and `Edm.Stream` properties hold no content.

- **Complex types**, nested and in collections. In V2 a complex value carries its type in `__metadata`, as SAP Gateway sends it.
- **Enum types** (V4). V2 has no enums, so there they are `Edm.String` holding the member name. A member's `Value` has to be a whole number: anything else stops the server at startup, as a member can't be left out the way a `DefaultValue` can.
- **Collection-valued properties** (V4). V2 has none, so they are left out of the V2 service, with a `not in V2: ...` line in the startup log.
- **Inheritance** (`BaseType`). Each derived type gets its base's key, properties and navigations, so the generated `$metadata` needs no `BaseType`.
- **Type definitions** (V4 `TypeDefinition`). A property of one has its underlying type, with the definition's facets (`MaxLength`, `Precision`, `Scale`) where it sets none, which is also how the V2 `$metadata` writes it.
- **Schema aliases** in type references (`T.Order` for `a.types.Order`, CAP's `SAP__self.`), and binding targets qualified with their container (`a.svc.C/Lines`).

Singletons aren't served: the startup log lists each one (`not served: Singleton Me`), and a navigation bound to one is disabled, a `501` saying why. A name can be any identifier but `__proto__`, which stops the service from starting, saying so.

In a CSV data file, a complex or collection value goes in its cell as JSON.

Writes and data files are checked against the metadata. Each of these is a `400` (`InvalidValue`). In a data file, the server doesn't start, and the log names the file:

- a value that doesn't fit its type:
  - a number written other than in decimal (`0x10`), or an enum value that isn't a member, by name or by value (several, for an `IsFlags` type: `Read,Write`)
  - a string with half a surrogate pair, which has no form in a URL or a header
  - an integer outside its type's range: `Edm.Byte` 0 to 255, `Edm.SByte`, `Edm.Int16`, `Edm.Int32` and `Edm.Int64` theirs
  - a number past the range of an `Edm.Double` or `Edm.Single`: `1e400` isn't `INF`, which is written `"INF"`. One too small for a double is the nearest it holds, `0`
  - a decimal with more digits than its `Precision`, or more after the point than its `Scale` (`Scale="variable"`, or none: any, up to the `Precision`). One with an exponent is kept as the digits it stands for: `1.5e2` is `150`
  - a date or time that isn't ISO 8601 (`2025-03-07`, `2025-03-07T10:00:00Z`, with an offset or without, which is UTC), or that isn't in the calendar (`2025-02-30`), or that its time zone moves past a year of four digits in UTC (`9999-12-31T23:59:59-14:00`). A space for the `T`, and slashes in the date (`2025/03/07`), as spreadsheets write them, are read too, as are V2's `/Date(ms)/`. Nothing else is guessed at: `07.03.2025` and `03/07/2025` are refused rather than read in the server's timezone
  - a time of day past `23:59:59`, a GUID that isn't `8-4-4-4-12` hex digits, a duration that isn't a day-time duration (`P1DT2H`, `PT0.5S`), or binary that isn't base64 or base64url
- a `Nullable="false"` property that a create, `PUT` or `PATCH` leaves null, a field of a complex value included, at any depth and in a collection
- a value of the wrong JSON type: `123` for a string, `"true"` for a boolean (numbers may come as strings)
- a string longer than its `MaxLength`
- in a write, a field the type doesn't have, unless the type is `OpenType="true"` (its undeclared properties aren't stored). `metadata.xml` says what an entity has, so a data file's other columns are ignored rather than refused, and the startup log names them, in case one is a typo
- a foreign key that doesn't match what else the request says: a bind, an inline parent, or the parent in the URL. A single-valued navigation both bound and given inline is the same mistake
- related entities where they can't be created: inline in a `PATCH` or `PUT`, which link with `@odata.bind` instead, or a navigation's value that isn't an entity, or a list of them for a collection. A list for a single-valued navigation is one of these. In an update, `null` or an empty list is fine on a row with nothing there, as is V2's `__deferred`, but on a row that has some it would read as removing them, which is what `$ref` is for

A property's `DefaultValue` is what a create or a `PUT` that leaves it out gets. One that isn't a value of the property (`abc` for an `Edm.Int32`, or V2's `0M`) is ignored, and left out of the generated `$metadata`, with a line in the startup log.

Annotations (`@odata.etag`, `Nav@odata.bind`) and V2's `__metadata` are accepted. Properties the client may not set (`Core.Computed`, or `sap:creatable` or `sap:updatable` `"false"`) aren't required. Neither is anything in a draft, which may be incomplete until it is activated.

A create that leaves out a key, or sets it to null, gets one generated, as the SAP service would number the entity: Fiori Elements sends none when the create form doesn't show it. A `Guid` key, or a string key long enough for one, gets a GUID; an integer key or a shorter string key gets the number after the highest, as an SAP number range does (`4500000061` after `4500000060`). A key of another type, or a string too short for the next number, is still required, and an empty string isn't a key.

The tests load Northwind (V2 and V4) and TripPin unmodified, with every navigation working, see [test/fixtures/real](../test/fixtures/real/).

An empty string is a value of a string, as ABAP's blank is, and not null: it passes `Nullable="false"`, and `Text eq ''` doesn't match null. It isn't a key. A JSON data file keeps it too, but a CSV cell left empty is null, since a CSV can't tell them apart. An empty binary is a value too. For any other type `""` is null.

## SAP annotations in the generated V4 metadata

For a V2 `metadata.xml`, the V4 service's `$metadata` carries its `sap:` attributes as V4 annotations: the ones SAP names for them in [SAP Annotations for OData Version 2.0](https://sap.github.io/odata-vocabularies/docs/v2-annotations.html). So a Fiori Elements V4 app gets the same texts, units and restrictions as a V2 app:

| V2                                                                                                                | V4                                                                                                    |
| ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `sap:label`, `sap:heading`, `sap:quickinfo`                                                                       | `Common.Label`, `Common.Heading`, `Common.QuickInfo` (`sap:label` on an entity type too)              |
| `sap:text`                                                                                                        | `Common.Text`                                                                                         |
| `sap:unit`                                                                                                        | `Measures.ISOCurrency` when it names a `sap:semantics="currency-code"` property, else `Measures.Unit` |
| `sap:semantics` `currency-code`, `unit-of-measure`                                                                | `Common.IsCurrency`, `Common.IsUnit`                                                                  |
| `sap:display-format="UpperCase"`                                                                                  | `Common.IsUpperCase`                                                                                  |
| `sap:field-control`                                                                                               | `Common.FieldControl`                                                                                 |
| `sap:value-list="fixed-values"`                                                                                   | `Common.ValueListWithFixedValues`                                                                     |
| `sap:visible="false"`                                                                                             | `UI.Hidden`                                                                                           |
| `sap:creatable` and `sap:updatable` `"false"` on a property                                                       | `Core.Computed` (both) or `Core.Immutable` (`sap:updatable` only)                                     |
| `sap:creatable`, `sap:updatable`, `sap:deletable` (or `-path`) on an entity set                                   | `Capabilities.InsertRestrictions`, `UpdateRestrictions`, `DeleteRestrictions`                         |
| `sap:searchable`                                                                                                  | `Capabilities.SearchRestrictions`                                                                     |
| `sap:pageable`, `sap:countable`, `sap:addressable` `"false"`                                                      | `Capabilities.TopSupported` and `SkipSupported`, `CountRestrictions`, `IndexableByKey`                |
| `sap:requires-filter`, and `sap:filterable`, `sap:required-in-filter`, `sap:filter-restriction` on its properties | `Capabilities.FilterRestrictions`                                                                     |
| `sap:sortable` on its properties                                                                                  | `Capabilities.SortRestrictions`                                                                       |

As in SAP Gateway, an entity set with `sap:` attributes but no `sap:searchable="true"` is not searchable, so a Fiori Elements V4 app shows no search field for it.

A term the document's own `<Annotations>` blocks already set on the same target is left out. The terms use the document's alias for a vocabulary it references.

These annotations only describe the service: the server itself still accepts a `$search`, a filter on a non-filterable property or a create in a non-creatable entity set.

## V4 annotations in the generated V2 metadata

For a V4 `metadata.xml`, the V2 service's `$metadata` carries all of its annotations. UI5's V2 model reads them, and puts them before anything it derives from `sap:` attributes. They are written the way UI5 reads them:

- Every `<Annotations>` block is in the V4 namespace (`xmlns="http://docs.oasis-open.org/odata/ns/edm"`): UI5 skips blocks in any other.
- Every `<edmx:Reference>` declares V4's edmx namespace, as SAP Gateway writes them: UI5 resolves a term's alias (`UI.Hidden` to `com.sap.vocabularies.UI.v1.Hidden`) only from references in it.
- An annotation written inline on an element, such as a property, an entity set or an action, moves into a block targeting that element, since V2 elements can't carry one.
- Targets use namespaces, not the schema's alias (`SAP__self.Orders` is written `com.example.Orders`): UI5 resolves only the aliases of `<edmx:Reference>`.
- An action or function is targeted as the function import V2 serves it as (see [Actions and functions](operations.md)): `Ns.Approve(Ns.Order)` becomes `Ns.Container/Approve`, and `Ns.Approve` without a binding becomes every function import of `Approve`. An action import's target becomes its function import's too.
- The actions a draft annotation names (`EditAction="Ns.draftEdit"`) are named as their function imports (`Ns.Container/draftEdit`), as SAP Gateway writes them: Fiori Elements V2 calls them by that name.

Two `sap:` attributes are written as well, where UI5 reads an attribute and not an annotation:

- `sap:searchable="true"` on every entity set, unless its annotations say `Capabilities.SearchRestrictions/Searchable` false. Without it, UI5 takes an entity set as not searchable, while V4 takes it as searchable.
- `sap:applicable-path` on a function import whose action has `Core.OperationAvailable` with a path (`_it/CanApprove` becomes `CanApprove`), which enables the action's button in Fiori Elements V2.

## Annotation files

Every `*.xml` file in the model folder's `annotations/` folder is merged into the `$metadata` of both protocols, whether `metadata.xml` is V2 or V4. Any file name will do: the files are merged in name order, which matters only when two set the same annotation. A file is an edmx document of version 4.0 with `<Annotations>` blocks, as SAP Gateway serves a VAN annotation file (`/sap/opu/odata/IWFND/CATALOGSERVICE;v=2/Annotations(TechnicalName='<SRV>_VAN',Version='0001')/$value`). A Fiori Elements V2 app loads most of its UI annotations from that file (`UI.LineItem`, `UI.SelectionFields`, value helps): without it, its tables have no columns. A V4 service (RAP, CAP) has its annotations in `$metadata` already, so it rarely needs a file.

The server also answers the catalog service's URL for the file, which the app requests: `annotations/<TechnicalName>.xml` as written (the name's case aside), or without one, the annotations of the V2 `$metadata`. The startup log says which, once per file. The app reaches it through a second backend in `ui5.yaml`, for `/sap/opu/odata/IWFND/CATALOGSERVICE` (see [Your app](../README.md#your-app)). Without that, UI5 logs the request's failure, and the app still works on the annotations in `$metadata`.

- Its blocks go at the end of the `<Schema>` with the `<EntityContainer>`, where Gateway puts its own, in V4's namespace.
- Its `<edmx:Reference>` elements go with `metadata.xml`'s, except those `metadata.xml` (or an earlier file) already has, and the one naming the service itself (`<edmx:Include Namespace="<SRV>" Alias="SAP"/>`). A target written with that alias, or with a `<Schema Alias>` of `metadata.xml`, is written with the schema's namespace: `SAP.Flight/Carrier` becomes `ZFLIGHT_SRV.Flight/Carrier`. A second alias for a namespace `metadata.xml` has is fine, as Gateway writes them; an alias `metadata.xml` has for another namespace stops the server from starting.
- An annotation the file sets (the same target, term and qualifier) replaces `metadata.xml`'s, and a later file's an earlier one's: as on SAP, where the VAN takes precedence over `$metadata`. That holds for one in a block and for one written inline on the element. In the generated V4 metadata, a `sap:` attribute isn't turned into a term the file sets either (see above).
- A target `metadata.xml` doesn't have, from a VAN of another version of the service, is kept and named in a warning at startup.

The startup log names each file:

```
Model ./ZFLIGHT_SRV (OData V2 document): 1 entity sets
  annotations: ZFLIGHT_SRV_VAN.xml (92 targets, 3 overriding metadata.xml)
```

The server reads the merged document too: a `Core.Computed` in a file makes the property computed, as one in `metadata.xml` does. On SAP the VAN only describes the UI. Without an `annotations/` folder, `$metadata` is `metadata.xml` byte for byte.

## Query options

Reads and writes, `$filter`, `$orderby`, `$top`, `$skip`, `$select`, `$expand`, `$count`/`$inlinecount`, `$search` (V2: `search=`, see below), and `$batch` with atomic changesets all work, on both protocols. `$expand` takes nested V4 options too: `$expand=Items($select=Material;$top=2)`. In V4, `$expand=*` expands every navigation of the type, at any level (`Items($expand=*)`). A navigation also named on its own keeps its options (`*,Items($top=2)`), and one the server can't serve is left out.

A system query option the protocol doesn't have is a `400`: a misspelt `$fliter`, `$TOP` (they are case-sensitive in OData 4.0), or the other protocol's (`$count=true` in V2, `$inlinecount` in V4). Answering as if it weren't there would hide the mistake. Custom options, without a `$`, are left alone: `sap-client`, `sap-language`. `$top`, `$skip` and `$skiptoken` take a whole number, nothing else.

`$format` says what a resource is answered in, and one the server doesn't have is a `501`: the service document and the data are JSON, and `$metadata` is XML. A `$` may be written `%24`, as in `%24metadata`. Any method but `POST` on `$batch` is a `405`.

A `$select` of something that is neither a property nor a navigation of the type is a `400`, like an unknown `$expand`. So is an unknown name in `$filter` or `$orderby`, checked from the request alone, whatever the rows hold. V4 has no `$select` through a navigation, so `$select=Nav/Prop` is a `400` too: write `$expand=Nav($select=Prop)`. V2 does: `$expand=Nav&$select=Nav/Prop` gives only that, at each level. In V4, `$select` also goes into a complex value: `$select=Addr/City` gives `"Addr": {"City": "Athens"}`, at any depth (`Place/Addr/City`), in each item of a collection, and with an `$apply` whose rows are still entities. A complex value selected whole as well is whole. V2 has no such path, so there `$select=Addr/City` is a `400`: select `Addr`. An entity always has its key properties, whatever `$select` says, in an `$expand`, a delta and an `$apply` result that is still entities too: UI5's V4 model reads which entity it is from them, and CAP sends them the same way. Rows that are aggregates have no key, and get none. The context URL still lists only what was selected. With a `$select` or an `$expand`, the V4 context URL lists what it selected, computed properties, paths into complex values and expanded navigations included, each navigation with what it selects or expands: `$metadata#Products(Name,Total,Category(Name))`, `$metadata#Items(ID,Addr/City)`, `$metadata#Orders(Items(Product()))` for `$expand=Items($expand=Product)`.

`$filter` includes the V4 lambda operators, which Fiori Elements V4 sends for filter fields on a to-many navigation: `Items/any(i:i/Material eq 'MAT-1001')`, `Items/all(i:i/Unit eq 'TO')` and `Items/any()`. They work over navigations and collection-valued properties (`Emails/any(e:endswith(e,'contoso.com'))`), nest, and take `$it` for the entity outside the lambda.

`INF`, `-INF` and `NaN` are literals, as in the spec. The spec gives `NaN` no place in an order, so here it comes after every number, as in PostgreSQL: last in `$orderby`, first with `desc`, and what `max` gives. `round`, `floor` and `ceiling` give the type they're given, every digit of a decimal kept, and `round` takes a midpoint away from zero (`round(-2.5)` is `-3`), and durations compare by their length (`duration'P1D' gt duration'PT1H'`). The spec's functions `cast`, `isof`, `fractionalseconds`, `totaloffsetminutes`, `totalseconds`, `mindatetime`, `maxdatetime` and `matchesPattern` are a `501`, and any other unknown function a `400`.

Integers and decimals in `$filter` and `$compute` keep every digit: comparisons, and `add`, `sub`, `mul` and `mod`. A quotient of decimals has no end, so `div` and `divby` give 15 significant digits. A `Double` on either side compares as a double. Sums and averages in `$apply` are exact. The spec doesn't say what happens to an integer result outside its type, so it's a `400`, as a database would refuse it: `Edm.Int32` unless an operand is an `Edm.Int64`, and a number too large for an `Edm.Int32` is one.

`length`, `indexof` and `substring` count characters, as `MaxLength` does: an emoji, which is a pair of surrogates, is one, and `substring` doesn't cut it in half.

A time property compares as a response shows it: on V4, to its `Precision`, none if it has none. A GUID foreign key finds its parent in either case.

Arithmetic in `$filter` follows the spec's numeric promotion:

- `div` of two integers rounds towards zero (`Quantity div 2`); `divby` doesn't.
- An operation with a null is null, which no comparison matches.
- A minus negates: `-Price lt -100`, `-(Price sub Discount)`.

Null follows the spec, and a filter leaves out a row it can't say is true:

- A function of a null is null: `year(Day) eq 1970` and `length(Name) eq 0` don't match a null. Nor does `not contains(Name,'a')`, as `not` of a null is null.
- `gt`, `ge`, `lt` and `le` with a null are false, not null, so `not (Quantity gt 5)` matches a null `Quantity`. `ge` and `le` are `gt` or `eq`, so two nulls are `true` for them, as null equals null.
- `and` is false if either side is, and `or` true if either side is, whatever the other side. Otherwise a null on either side makes it null. `has` with a null is null.

`has` compares an enum with its members: `Perms has NS.Perm'Read,Write'`. An enum's literal is its type and member, by name or value, `Color eq NS.Color'Red'`, by namespace or alias, in a key too. A type or member that doesn't exist is a `400`, not an empty answer. `hour`, `minute` and `second` read an `Edm.TimeOfDay` as well as a date and time.

`$filter` and `$orderby` follow paths through single-valued navigations and complex values, `Addr/City eq 'Athens'` or `Customer/Addr/City`, and a lambda's variable through a complex item's fields. A path through a null value, such as a null `Addr`, gives `null`.

A property may be named like an operator or a literal (`Div`, `Or`, `True`, `Null`): `Div eq 5` reads the property, and `Add add 1` reads the property `Add` and the operator `add`. Lower-case `true`, `false`, `null` and `not` are always the keyword.

### Search (`$search`)

`$search` takes the spec's search expression: words and `"phrases"`, joined by `AND` (or just a space), `OR` and `NOT`, with parentheses. `NOT` binds tightest, then `AND`, then `OR`:

```
$search=open gmbh                    both words
$search="steel ab"                   the phrase, as written
$search=(acme OR nordic) NOT open
```

A word or phrase matches an entity when one of its string properties holds it, in any case. Fiori Elements sends a search field's words quoted, `"open" "gmbh"`, which is both. One the server can't read (an unclosed quote or parenthesis, an `AND` with nothing after it) is a `400`. An empty `$search` finds everything.

V2 has no `$search`. SAP Gateway reads a basic search from the custom option `search=`, which UI5's V2 model sends for a list report's search field, and so does the V2 service here, the same way.

### Computed properties (`$compute`)

V4's `$compute` adds properties to each entity, from an expression written as in `$filter`, under an alias:

```
GET /odata/v4/MySrv/PurchaseOrderItemSet?$compute=Quantity mul NetPrice as LineTotal&$filter=LineTotal gt 5000&$orderby=LineTotal desc
```

A computed property is in the response, and `$filter`, `$orderby` and `$select` use it like one of the entity's own. A copy of a property is written as finely as the property, by its `Precision`.

The expression can use the entity's properties, paths through single-valued navigations (`PurchaseOrder/Status`), arithmetic and the `$filter` functions. Its type follows from them: `Quantity mul NetPrice` of two decimals is an `Edm.Decimal`, `year(OrderDate)` an `Edm.Int32`.

It works on a collection, a single entity, `/$count`, and in an `$expand` (`Items($compute=...;$select=LineTotal)`).

A mistake in it (an unknown property, an alias that is already a property, arithmetic on text) is a `400`. It isn't supported together with `$apply`, nor in V2, which has no `$compute`: both are a `501`.

### Server-driven paging

With `PAGE_SIZE` set (`createApp`'s `pageSize` option), a collection's response holds at most that many rows, and a link to the next page: `@odata.nextLink` in V4, `d.__next` in V2.

- Following the links gives every row the query asks for, `$skip` and `$top` included.
- The count from `$count=true` or `$inlinecount=allpages` stays the total on every page.

That's how SAP Gateway and CAP answer a large collection, so an app can be tried against a backend that pages. It's off by default, as a client that ignores the links would see only the first page.

```
GET /odata/v4/MySrv/PurchaseOrderSet?$orderby=OrderDate      (PAGE_SIZE=2)

{ "value": [ ...2 orders... ],
  "@odata.nextLink": "/odata/v4/MySrv/PurchaseOrderSet?$orderby=OrderDate&$skiptoken=2" }
```

The link is the request with a `$skiptoken`: where the next page starts among the rows the query options leave. A client sends it back as it is. A `$skiptoken` also works without paging.

UI5's V2 and V4 models don't follow the link. They take it as a sign that there are more rows, and read the next ones with `$skip` and `$top`, which works as before.

- **Smaller pages:** a V4 client can ask for them with `Prefer: odata.maxpagesize=N`. It works without `PAGE_SIZE` too, and `Preference-Applied` confirms it, unless it's larger than `PAGE_SIZE`.
- **What's paged:** an entity set, a navigation's collection, a function's result, an `$apply` result, and each collection in an `$expand`.
- **An expanded collection's link** (`Items@odata.nextLink` in V4, `"Items": {"results": [...], "__next": ...}` in V2) is the navigation under its entity, with the expand's own options: `.../Orders(1)/Items?$select=Material&$skiptoken=2`.

### Delta links

A V4 client can track the changes to an entity set: it reads the set with `Prefer: odata.track-changes`, and gets an `@odata.deltaLink` with the last page. Reading that link later answers what has changed since, with the next delta link:

```
GET /odata/v4/MySrv/PurchaseOrderSet?$filter=Status eq 'Open'&$deltatoken=m1x2k3-1

{ "@odata.context": "/odata/v4/MySrv/$metadata#PurchaseOrderSet/$delta",
  "value": [
    { "PurchaseOrderId": "4500000003", "Status": "Open", ... },
    { "@odata.context": "/odata/v4/MySrv/$metadata#PurchaseOrderSet/$deletedEntity",
      "id": "/odata/v4/MySrv/PurchaseOrderSet('4500000001')", "reason": "changed" } ],
  "@odata.deltaLink": "/odata/v4/MySrv/PurchaseOrderSet?$filter=Status eq 'Open'&$deltatoken=m1x2k3-2" }
```

The delta has the entities added or changed that match the link's `$filter` and `$search`, with its `$select` and `$expand`. Each entity that matched before and is deleted, or no longer matches, gets a `$deletedEntity` entry, with `"reason": "deleted"` or `"changed"`. This includes a `$filter` on other rows: `Kids/any()` stops matching when the last kid is deleted, and an entity that starts matching that way is in the delta. A change to a row that only appears in an `$expand` isn't a change of the entity. The link is for the `$filter` and `$search` it was given with: with others it's a 410 Gone.

Changes come from any write: a create, update or delete, a draft activated, or an operation's `config.json` rule.

- **What gets one:** an entity set, read without `$apply`, `$compute`, `$skip` or `$top`. For other reads the preference isn't applied, and `Preference-Applied` says so.
- **How long it lasts:** the server keeps the latest 100 delta links, and none across a restart, even with `--persist`. Replicas each keep their own. An older one is a `410 Gone`, and the client reads the set again.
- A change inside an expanded navigation isn't a change of the entity.

V2 has delta links as SAP Gateway writes them. A V2 read of an entity set gets one with `Prefer: odata.track-changes`, or without asking when the V2 metadata marks the set `sap:change-tracking="true"`. It comes as `d.__delta`, the request with a `!deltatoken`:

```
GET /odata/v2/MySrv/PurchaseOrderSet?$select=Status&!deltatoken='m1x2k3-1'

{ "d": {
    "results": [ { "__metadata": { ... }, "Status": "Completed" } ],
    "__deleted": [ { "__metadata": { "uri": "/odata/v2/MySrv/PurchaseOrderSet('4500000005')", ... },
                     "PurchaseOrderId": "4500000005" } ],
    "__delta": "/odata/v2/MySrv/PurchaseOrderSet?$select=Status&!deltatoken='m1x2k3-2'" } }
```

The entities added or changed are in `results`. The ones deleted, or that no longer match the link's `$filter`, are in `__deleted`, each with its URI, type and keys. SAP doesn't publish its JSON for those, so that list is this server's own.

V4's `$deltatoken` is a `501` in V2.

### Aggregation (`$apply`)

V4's `$apply` groups and aggregates, as UI5's V4 model asks for grouped tables and totals:

```
$apply=filter(Status ne 'Cancelled')/groupby((Currency),aggregate(TotalAmount with sum as Total,$count as Count))
```

Transformations are separated by `/` and run in order, before the other query options. Those then work on the result, its aliases included (`&$filter=Total gt 10000&$orderby=Total desc`).

- `filter(...)`, `search(...)`, `orderby(...)`, `skip(n)` and `top(n)`: as the query options of the same names. `identity` leaves the rows as they are.
- `compute(Amount mul 2 as Double,...)`: a property for each row, as [`$compute`](#computed-properties-compute) adds it, which the transformations after it use: `compute(month(OrderDate) as Month)/groupby((Month),aggregate($count as Count))`. Its rows are copies, written as the result's rows, not entities to expand.
- Ranks, where `P` is a property, an alias, a path or an expression (`TotalAmount mul Quantity`, `length(Name)`). Rows whose value is null or `NaN` are left out.
  - `topcount(n,P)` and `bottomcount(n,P)`: the `n` rows with the highest or lowest values of `P`, in that order. `P` can be any value with an order: text goes alphabetically, dates by time.
  - `topsum(s,P)` and `bottomsum(s,P)`: the fewest of them, from the highest or the lowest, whose values add up to at least `s`.
  - `toppercent(p,P)` and `bottompercent(p,P)`: the same, up to `p` percent of the total, where `P` is a number. Decimals and integers are added up exactly, here and in `topsum` and `bottomsum`.
- `groupby((A,B))`: one row per distinct combination of `A` and `B`, with an `aggregate(...)` after the properties to aggregate each group. Values are distinct as `eq` has them, here and in `countdistinct`: `0.3` and `0.30`, a Guid in either case, or `PT1H` and `PT60M` are one value, and a group shows the first spelling it met. Any other sequence after them runs on each group's rows, one group after the other: `groupby((Currency),topcount(1,TotalAmount))` gives the highest order of each currency, still entities. Rows the sequence makes, such as an aggregate's, get the group's values: `groupby((Currency),aggregate(TotalAmount with sum as Total)/filter(Total gt 10000))`.
- Paths through single-valued navigations, to group or aggregate by a related entity's property, as UI5 groups by a text it reaches through a navigation: on order items, `groupby((PurchaseOrder/Status),aggregate(NetPrice with sum as Total))`. The response nests the path, `{"PurchaseOrder":{"Status":"Open"},"Total":"38.20"}`, and the other query options use it as it is: `$orderby=PurchaseOrder/Status`. A navigation to no entity gives `null`.
- Paths through a collection navigation. Grouping by one copies each row for each entity the navigation leads to, and the other paths through it read that entity: on orders, `groupby((Items/Currency),aggregate(Items/NetPrice with sum as Total,$count as Count))` sums and counts the items of each currency. The response nests the path as a list, `{"Items":[{"Currency":"EUR"}],"Total":"7438.70","Count":"5"}`. Aggregating one without grouping by it takes the values of all the related entities: `aggregate(Items/NetPrice with sum as Total)` sums the items of all the orders.
- `groupby((A,B),filter(...))`: the rows of each group that pass the filter, in which `$these/aggregate(...)` is an aggregate over the group's rows (in any filter of a groupby's sequence). That's how UI5 filters groups on their totals (`$$filterOnAggregate`): `groupby((Country),filter($these/aggregate(Amount) gt 1000))/groupby((Country),aggregate(Amount))` gives the countries whose amounts add up to more than 1000. `$these/aggregate` takes a custom aggregate (`Amount`), `Amount with sum` (or any other method), or `$count`.
- `aggregate(...)`: one row for all of them, with `P with sum as Alias`, `min`, `max`, `average` and `countdistinct`, and `$count as Alias`. Nulls are left out.
  - Counts, and the sum or average of anything but a `Double` or `Single`, are `Edm.Decimal` (a string with `IEEE754Compatible=true`).
  - Decimals add up exactly. So does their average, rounded when it doesn't end: 16 digits more than the values have.
- Custom aggregates, which UI5 asks for with no `with` when the metadata declares them (`Aggregation.CustomAggregate`, on the entity type or set): `aggregate(Amount,Currency)`, or `aggregate(Amount as Total)`. The metadata says what type the result is but not how it is computed, so the server aggregates the property of the same name. A number is summed. Anything else, such as a currency or a unit, is the value all the rows share, or `null` when they differ, which is how UI5 shows amounts in mixed currencies.
- `concat(A,B,...)`: runs each sequence on the same rows and puts their results one after the other. UI5 uses it for the rows it needs besides the ones it shows: `concat(aggregate(Amount with min as UI5min__Amount,$count as UI5__count),skip(0)/top(20))` answers with the minimum and the count in a first row, then a page of rows. Each row has only the properties of its own sequence.

The result:

- **Rows that aren't entities** have no key, so no ETag, and the context lists their properties: `$metadata#PurchaseOrderSet(Currency,Total,Count)`. `$select` picks among them, as UI5 sends it with `identity`.
- **Rows that are still entities** are written as entities, with their ETag, and `$expand` expands them: `$apply=concat(aggregate($count as UI5__count),identity)&$expand=Items($select=Material)`. `identity`, `filter`, `search`, `orderby`, `skip`, `top`, the ranks, `traverse` and a groupby's sequence of those keep rows entities.
- `$expand` on a result with no entities left, after an `aggregate`, `groupby` or `compute`, is a `400`.
- **On an operation's result:** `$apply` works when it's a collection of entities: `GetOpenOrders()?$apply=groupby((Status),aggregate(Amount with sum as Total))`. On any other result it's a `400`, checked before an action runs.

A mistake in `$apply` is a `400`: an unknown property, a sum of a string, an alias that is already a property, a custom aggregate the metadata doesn't declare, or ranking by a path through a collection navigation (which has no single value for a row).

These are a `501`, never ignored:

- a custom aggregation method (`Amount with Custom.median`)
- a custom aggregate with no property of its name, which the metadata doesn't say how to compute
- a path through more than one collection navigation
- a path into a complex value (`groupby((Address/City))`), which `$filter` and `$orderby` follow
- `$apply` in V2, which has none

### Hierarchies

A recursive hierarchy, as UI5's tree tables show one, is declared on an entity type by two annotations with the same qualifier. CAP writes them for `@hierarchy`:

- `Aggregation.RecursiveHierarchy`, with the node property and the navigation to a node's parent
- `Hierarchy.RecursiveHierarchy`, with the properties the server fills in for each node it answers with: `DrillState`, `DistanceFromRoot`, `LimitedDescendantCount` and `LimitedRank`

UI5 asks for the first levels with `TopLevels`:

```
$apply=com.sap.vocabularies.Hierarchy.v1.TopLevels(HierarchyNodes=$root/Genres,HierarchyQualifier='GenresHierarchy',NodeProperty='ID',Levels=2)
```

The answer is the nodes with fewer ancestors than `Levels` (all of them without it), in preorder. Siblings come in the order of the rows before it (`orderby(name)/TopLevels(...)`).

- `ExpandLevels=[{"NodeID":"4","Levels":1}]` shows more levels below a node, all of them with `"Levels":null`, or collapses it with `0`.
- Each node's `DrillState` is `expanded` when its children are in the answer, `collapsed` when it has some that aren't, and `leaf` when it has none.
- The nodes are still entities, with their key, ETag and `$expand`.

To expand a node, UI5 asks for its children with `descendants`, and to search or filter, for the matching nodes and their ancestors with `ancestors`, followed by `TopLevels`:

- `descendants($root/Genres,GenresHierarchy,ID,filter(ID eq 4),1)`: the rows below the nodes the transformations (here `filter(ID eq 4)`) give, down to the distance (`1`: the children), or all of them without one.
- `ancestors($root/Genres,GenresHierarchy,ID,search(Epic),keep start)`: the rows above them, up to the distance or the roots. Then `TopLevels` shows the matches expanded down to them.

`keep start` keeps the nodes the transformations give, and the rows keep their order.

`Show=["5","8"]` in `TopLevels` shows those nodes: every ancestor of each is expanded, even one `ExpandLevels` collapses. A node ID that isn't among the rows is left alone.

`traverse($root/Genres,GenresHierarchy,ID,preorder)` puts the rows in the hierarchy's order, each parent before its children, or after them with `postorder`. Expressions after the order sort the roots and siblings: `traverse(...,preorder,name desc)`.

The order is the whole hierarchy's, so a row keeps its place when its parent isn't among the rows (`filter(ID ne 4)/traverse(...)`). Unlike `TopLevels`, nothing is filled in, and the rows stay entities.

Parents come from the whole hierarchy (`$root/Genres`), and the properties are filled in relative to the answer: `DistanceFromRoot` is the depth from the real root.

- A node whose parent isn't among the rows is a root.
- A cycle of parents, which generated rows can have, is cut at the first node in the rows' order, so every node shows once.
- Hierarchy nodes other than an entity set (`$root/Genres`) are a `501`.

## Drafts

An entity set annotated with `Common.DraftRoot` or `Common.DraftNode`, as CAP and RAP generate them, is served as draft-enabled (the startup log lists them as `draft-enabled: ...`):

- Seeded and generated rows are active entities: `IsActiveEntity` true, `HasActiveEntity` and `HasDraftEntity` false. Seed files don't need those columns, so CAP's work as they are.
- A composition (`Books` to `chapters` and back) also joins on `IsActiveEntity`, so an active entity reaches active children and a draft its drafts. Any other navigation into a draft-enabled set reaches its active entities.
- `SiblingEntity` and `DraftAdministrativeData` resolve, so the list report's `SiblingEntity/IsActiveEntity eq null` filter and the object page's `$expand=DraftAdministrativeData` work.

Creating and editing work the way Fiori Elements drives them, with the actions the `DraftRoot` annotation names:

| Request                                            | Effect                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST Books`                                       | A new entity, as a draft with no active entity yet. A missing `Edm.Guid`, integer or string key is generated, since Fiori Elements sends none. A string too short for a GUID gets the number after the highest, as an SAP number range does: `4500000061` after `4500000060`. The annotation's `NewAction`, if any, does the same from its parameters. |
| `POST Books(ID=...,IsActiveEntity=true)/draftEdit` | Copies the entity and its compositions into a draft. With `PreserveChanges: true` and a draft already there: `409`; without, the old draft is replaced.                                                                                                                                                                                                |
| `PATCH` / `PUT` on a draft                         | Changes the draft. `HasActiveEntity` and `HasDraftEntity` are left to the server.                                                                                                                                                                                                                                                                      |
| `POST Books(...,IsActiveEntity=false)/chapters`    | A new draft child, its key generated the same way. A node can't be created on its own (`POST Chapters`).                                                                                                                                                                                                                                               |
| `DELETE` on a draft child                          | Removes it from the draft (and from the active entity on activation).                                                                                                                                                                                                                                                                                  |
| `draftPrepare`                                     | Returns the draft: required values are checked on activation.                                                                                                                                                                                                                                                                                          |
| `draftActivate`                                    | Checks the draft tree's required values (`400` if one is missing, and the draft stays), then writes it over the active one (creating it, for a new entity), deletes the children removed in the draft, and drops the draft.                                                                                                                            |
| `DELETE` on a draft root                           | Discards the draft.                                                                                                                                                                                                                                                                                                                                    |
| `DELETE` on an active root                         | Deletes it, with its draft and compositions.                                                                                                                                                                                                                                                                                                           |

A link changes what a `PATCH` does, so it follows the same rules: `$ref`, `$links` or a bind that changes an active entity is a `400`, and a draft child stays in the draft it was created in. A link held elsewhere leaves the entity as it is: a row outside the draft, or a draft, can point at an active entity, by a foreign key of its own or through a many-to-many link.

Active entities change only through a draft: a `PATCH` on one, a `POST` under one, or a `DELETE` of an active child is a `400`.

Each of these requests is atomic, and inside a `$batch` changeset it rolls back with the rest. There is one user, `anonymous`, who owns every draft. `DraftAdministrativeData` says so, and is read-only.

**V2.** SAP Gateway and RAP put the same annotations in V2 metadata, with the actions as function import paths (`Srv.Srv_Entities/TravelEdit`). Those are read too. Whichever version the metadata is:

- the V2 service calls the actions as function imports: `POST TravelEdit?TravelUUID=guid'...'&IsActiveEntity=true`
- the V4 service calls them as bound actions, and its `$metadata` names them so (`EditAction="Srv.TravelEdit"`), since Fiori Elements V4 calls them by that name
- both services' `$metadata` declare `SiblingEntity` and `DraftAdministrativeData`, which Fiori Elements reads
- an annotation on a function import targets its bound action (`Srv.TravelEdit(Srv.TravelType)`)

V2 has no containment, so where CAP contains `DraftAdministrativeData` in each draft, the V2 service has a read-only `DraftAdministrativeData` entity set with the records, which the navigation links to.

Limits:

- A draft and its active entity share the key except `IsActiveEntity`, as in CAP and RAP. Older BOPF-based services that key drafts by a `DraftUUID` aren't supported.
- A `DraftAdministrativeData` entity set in the metadata (RAP's `I_DraftAdministrativeData`) keeps its own rows: the records are reachable through the navigation only.
- No validation besides required values on activation, no side effects, and no locks between users.

## Paths and options

`/$count` is a collection's, a collection property's included (`Items(1)/Tags/$count`), and `/$value` a primitive property's: on anything else each is a `400`. A system query option given twice is a `400`, in a `$batch` too. So is one that can't be read, rather than read as another: a `$count` other than `true` or `false` in any case, an `$inlinecount` other than `allpages` or `none`, and an `$orderby` term other than a property followed by `asc` or `desc`. Expressions in an `$orderby` aren't supported. Neither is arithmetic on dates, and `add`, `sub`, `round` and the like are a `400` on anything that isn't a number, or a string holding one.

`$format` takes `json` or `application/json`, with any parameters (`application/json;odata.metadata=minimal`, `;IEEE754Compatible=true`).

A `$search`, `$apply` or `$expand` nested thousands of levels deep, which only a `$batch` can hold, is a `400`.

## Keys in URLs

A string key may hold any character, a URL's own included, percent-encoded as any value in a URL is: `Docs('SO%2F2025%2F1')` is the document `SO/2025/1`. The URIs the server writes, `Location`, V2's `__metadata.uri` and V4's `@odata.id`, encode them the same way, so they address the same entity.

A key compares by value. `Decs(1.5)` finds `1.50`, either case of a GUID finds the entity, and neither is a new key. A time is as exact as its `Precision`: without one, `2025-01-01T10:00:00.123Z` reads back as `2025-01-01T10:00:00Z` and that finds it, so two keys in the same second are the same key. A time key of a V2 document without a `Precision` counts to the millisecond, as V2 writes it, and has `Precision="3"` in the generated V4 metadata, so a key reads the same on both.

## Methods

A `POST` with `X-HTTP-Method: PUT`, `PATCH`, `MERGE` or `DELETE` is that method, as UI5's V2 model sends a `MERGE` outside a `$batch`. Any other value is ignored.

## `$batch`

A body with no closing delimiter is a `400`, since what's after the last delimiter may be half a request: none of it runs. A changeset without one fails, and only that changeset. A space in a request's URL is a `400` for that request, as it is outside a `$batch`: write it as `%20`. An `@odata.bind` may name an earlier request of the changeset by its Content-ID, `"Parent@odata.bind": "$1"`, as a URL can. A request can read `$metadata` from inside a `$batch`, unless an earlier request of its changeset has `metadata` as its Content-ID.

## Deep insert

A create can hold related entities, nested under their navigation: an array for a collection (V2: `{"results": [...]}`), an object for a single-valued one. They are created with it, in one transaction: if one fails, nothing is kept. A single-valued one whose foreign key is on the entity is created first, and gives the key: a foreign key sent as well that names another entity is a `400`. The response has them, as the server created them, expanded as deep as the request was.

## Links between entities

`"Parent@odata.bind": null` removes a single-valued navigation's link; on a create, there's none to begin with.

A write can link an entity to existing ones, whatever the navigation joins on: a foreign key on either side, a key of its own or a link set (see [Navigations without a ReferentialConstraint](#navigations-without-a-referentialconstraint)).

- **In a body**, V4's `Nav@odata.bind`: a URL for a single-valued navigation, a list of them for a collection, on a create or an update. An update replaces a single-valued navigation's link and adds to a collection's. V2 links on a create with a navigation that holds only references, `"Courses": [{"__metadata": {"uri": "Courses(10)"}}]`.

  ```json
  POST /odata/v4/MySrv/People
  { "UserName": "cy", "Photo@odata.bind": "Photos(1)", "Friends@odata.bind": ["People('ann')"] }
  ```

- **One link at a time**, V4's `$ref` and V2's `$links`:

  | Request                                                            | What it does                                          |
  | ------------------------------------------------------------------ | ----------------------------------------------------- |
  | `GET People('ann')/Photo/$ref`, `GET People('ann')/$links/Photo`   | the URL of the entity it links to, or a list of them  |
  | `PUT People('ann')/Photo/$ref` with `{"@odata.id": "Photos(1)"}`   | links a single-valued navigation (V2: `{"uri": ...}`) |
  | `POST Orders(1)/Lines/$ref` with `{"@odata.id": "Lines('C')"}`     | adds a link to a collection                           |
  | `DELETE People('ann')/Photo/$ref`                                  | removes a single-valued navigation's link             |
  | `DELETE Orders(1)/Lines('C')/$ref`, or `Lines/$ref?$id=Lines('C')` | removes one of a collection's links                   |

A URL can be relative to the service (`Photos(1)`), from the server's root (`/odata/v4/MySrv/Photos(1)`) or whole. It names an entity of the navigation's target set by its key.

- **A foreign key on the entity's side** is set from it. So `"PurchaseOrder@odata.bind"` creates an item under its order, even when the order's key is part of the item's.
- **A foreign key on the target's side** is set on the target, which leaves the entity it linked to before.

These are a `400` with the code `InvalidReference`, and nothing changes:

- an unknown entity, another entity set, or a list for a single-valued navigation
- a link that can't change: one through a key (an existing item's order), removing one through a required property, and a containment or draft navigation, whose targets are created through it

## ETags

An entity set has ETags when the metadata names the properties they're made of: `Core.OptimisticConcurrency` on the set (V4, as CAP writes it for `@odata.etag`), or `ConcurrencyMode="Fixed"` on properties of its type (V2, as SAP Gateway writes it). The other protocol's `$metadata` says the same in its own terms.

- **Reading.** An entity's ETag is in the `ETag` header of a single-entity response, and in the payload as `@odata.etag` (V4) or `__metadata.etag` (V2), expanded entities included. It is those properties' values, e.g. `W/"2026-01-01T10:00:00.000Z"`. All but printable ASCII in a value is percent-encoded, as are `"` and `%`, since a header can't hold a newline or `€`: send the tag back as it came.
- **Writing.** A `PUT`, `PATCH`, `MERGE` or `DELETE`, or an action on the entity, sent with an `If-Match` that holds neither the entity's current ETag nor `*` is a `412`: the entity has changed since it was read, and nothing changes. A successful update answers with the new ETag.
- **New values.** The server sets the ETag's properties on every create and change, as CAP does for a managed `modifiedAt` and RAP for its last-changed timestamp. So another client's ETag goes stale:
  - a timestamp moves to now
  - a number counts up (an integer at the top of its type's range starts again at the bottom)
  - a GUID or string is new
  - a boolean or a time of day has no next value, and keeps its own

  A value the client sends for one is replaced.

`ETAGS` sets how strict the checks are:

| `ETAGS`             | Without `If-Match`              | With a stale one |
| ------------------- | ------------------------------- | ---------------- |
| `lenient` (default) | the change goes through         | `412`            |
| `strict`            | `428` for an update or a delete | `412`            |
| `off`               | the change goes through         | ignored          |

`strict` is what the OData spec asks of a service with ETags. An action still runs without `If-Match`, which the spec leaves to the service, and so does a change to a draft.

`off` still sends the ETags, so a client that reads them works as before. In code, it's `createApp`'s `etags` option.

UI5 sends the ETag it read on its own, so a Fiori app needs nothing more. To try a `412` manually, read an entity, change it from another client (`If-Match: *`), and then change it with the first ETag.

## Errors

An error answers in the protocol's shape: `{"error":{"code":...,"message":...}}` in V4, and the same with `"message":{"lang":"en","value":...}` in V2. Its `code` is one a client can branch on. Where it can act on the error, the code says how:

| `code`             | Status | When                                                                  |
| ------------------ | ------ | --------------------------------------------------------------------- |
| `RequiredProperty` | `400`  | a create or update leaves a `Nullable="false"` property or a key null |
| `InvalidValue`     | `400`  | a value doesn't fit its property's type                               |
| `InvalidProperty`  | `400`  | a body has a field its type doesn't have                              |
| `InvalidParameter` | `400`  | an action's body has a parameter the action doesn't have              |
| `DuplicateKey`     | `409`  | a create's key is already taken                                       |
| `DraftExists`      | `409`  | an edit draft of the entity already exists                            |
| `ETagMismatch`     | `412`  | the `If-Match` ETag has gone stale: read the entity again             |
| `ETagRequired`     | `428`  | `ETAGS=strict`, and an update or delete sends no `If-Match`           |
| `DeltaLinkExpired` | `410`  | a delta link no longer kept: read the entity set again                |
| `InvalidReference` | `400`  | a link names no entity of its navigation's target, or can't change    |
| `TooMuchWork`      | `400`  | the request would take too much work: ask for less at a time          |

Any other error's code is its status's: `BadRequest` (`400`), `NotFound` (`404`), `MethodNotAllowed` (`405`), `Conflict` (`409`), `PayloadTooLarge` (`413`), `NotImplemented` (`501`) or `InternalError` (`500`).

## Not supported

Rejected with `501 Not Implemented`:

- `$apply` and `$compute` in V2
- `$compute` with `$apply`
- V4's `$deltatoken` in V2, which has `!deltatoken`
- the parts of `$apply` listed under [Aggregation](#aggregation-apply)
- any `$format` other than JSON
- `$ref` in `$expand`: `*/$ref`, `Items/$ref`, at any depth and with options (`Items/$ref($top=1)`). V2 has no `$ref` there, so it's a `400`
- `$count` in `$expand` (OData 4.01): `Items/$count`, with options and at any depth. V2 has none there, so it's a `400`
- `$levels` in `$expand`: `*($levels=n)`, `Items($levels=2)`, `Items($levels=max)`. A `$levels` that is neither a positive integer nor `max` is a `400`
- a `$batch` in OData 4.01's JSON format: send it as `multipart/mixed`, as UI5 does
- the `/$value` of an entity (a media resource's content): only a property's `/$value` is served
- the `$filter` functions listed under [Query options](#query-options)
- a type cast in a `$select` path (`$select=Place/NS.Place2/Addr`)
- a delta in a body (`Kids@delta`, `Kids@odata.delta`)

Rejected with `400 Bad Request`, though OData has them:

- an expression in `$orderby` (`length(Name)`): a property or a path only, or a `$compute` alias
- parameter aliases (`@p1`) in `$filter`
- spatial values (`Edm.Geography...`, `Edm.Geometry...`) in a body. A required one isn't required: the server holds none, and answers null

`odata.metadata` in `Accept` is ignored: the answer is always `minimal`. `If-None-Match` is served: a read of what it names is a `304`, and a write a `412`.

## Navigations without a ReferentialConstraint

A navigation without a `ReferentialConstraint` (on either side) is joined by naming:

- on the source's key names, when the target has them: an item keyed by `SalesOrder` + `ItemNo` under a sales order keyed by `SalesOrder`
- or on a foreign key named after the other side: `Item.OrderID`, `Item.Order_ID`, CAP's `author_ID`

Each such join is logged as `navigation joined by naming: ...`, since it's a guess. A match that would join two types' whole keys to each other (an order's `ID` to its items' `ID`) is only taken for a one-to-one link. It's never taken for one with a "many" side, or from a type to itself.

A navigation with nothing to join on, such as TripPin's `Person.Photo`, gets a key of its own. That's a hidden column for each of the target's keys, named `<Navigation>_<Key>` (`Photo_Id`), the name a guess would have looked for. A data file fills it like any other column, and generated rows point it at real ones:

```
data/People.csv
UserName;FirstName;Photo_Id
russellwhyte;Russell;1
```

Its partner, a collection (an order's `Lines`, for a line's `Order`), joins back on the same column.

The column is the server's, not the service's: no response or `$metadata` shows it, and the generated `$metadata` has no constraint for the navigation. Each one is logged as `navigation with a key of its own: ...`. A write sets it as any link, see [Links between entities](#links-between-entities).

A collection with nothing to join on, a many-to-many link such as TripPin's `Person.Friends` or Northwind's `Customer.CustomerDemographics`, gets links of its own. That's a link set of key pairs, named after the source's entity set and the navigation, which a navigation and its partner share. A data file fills it, and generated data links each row to up to three others:

```
data/People-Friends.csv
UserName;Friends_UserName
russellwhyte;scottketchum
russellwhyte;ronaldmundy
```

Each one is logged as `navigation with links of its own: Person.Friends in People-Friends`, which names its file.

- Creating an entity through the navigation (`POST People('russellwhyte')/Friends`, or a deep insert) links it.
- Deleting an entity removes its links.
- A failed `$batch` changeset takes them back.

A containment navigation (`ContainsTarget`) whose target no entity set holds, such as TripPin's `Person.Trips`, gets an entity set of its own. It's named after the parent's set and the navigation (`People-Trips`, and `People-Trips-PlanItems` below it). It's in no service document or `$metadata`, and is reached only through its parent: `People('russellwhyte')/Trips(1001)/PlanItems`. Responses name it that way too: their context URL is the path through the parent, `$metadata#People('russellwhyte')/Trips`, as the spec writes it for contained entities.

A contained entity's key is unique only under its parent. So its rows keep their parent's keys in hidden columns, named after the parent's type (`Person_UserName`, then `Trip_TripId`), which a data file fills:

```
data/People-Trips.csv
Person_UserName;TripId;Name
russellwhyte;1001;Trip in US
scottketchum;1001;Trip in Beijing
```

Creating one through the navigation puts it under that parent, at the parent's URL (`Location: .../People('russellwhyte')/Trips(1002)`). Deleting the parent deletes everything it contains. V2 has no containment, so these navigations aren't in the V2 service. Each one is logged as `navigation with an entity set of its own: ...`.

A guess can be wrong, and then the navigation shows other entities' rows, and nothing shows they're wrong. `JOINS=strict` (`createApp`'s `joins` option) guesses none. Such a navigation gets a key of its own instead, which links nothing until a data file fills it, or is disabled as below when it can't have one.

A constraint on one side only, as CAP writes them, is not a guess: the other side takes it from its partner, in either mode.

A navigation the server can't join (one to an entity type no entity set holds, outside containment) doesn't stop the service from starting. It is disabled with a `navigation disabled: ...` line in the startup log, and requests that use it get a `501` saying why.
