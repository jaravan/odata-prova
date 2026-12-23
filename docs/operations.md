# Actions and functions

You can call V4 actions and functions, bound (`People('x')/NS.ShareTrip`) and imported (`GetNearestAirport(lat=1,lon=2)`), and V2 function imports (`ApprovePurchaseOrder?PurchaseOrderId='1'`), in `$batch` too.

A mock doesn't know what an operation does, unless you [write code for it](#code-for-an-operation). The server:

- checks the method: `POST` for actions, `GET` for functions, `m:HttpMethod` for V2 function imports (`405` otherwise)
- reads the parameters: from the JSON body (V4 actions), the path (V4 functions) or the query string (V2). It logs the call with them: `action ShareTrip on /odata/v4/TripPin/People('x') {"userName":"bob","tripId":1}`
- checks a V4 function's parameters in the path: one it doesn't have is a `400` (`InvalidParameter`), and so is one left out that can't be null (`Nullable="false"`, `RequiredProperty`)
- checks a V4 action's body as it checks an entity's: a parameter the action doesn't have, or a value of the wrong JSON type, is a `400`
- applies the model's rule for it, if it has one (see [What an operation changes](#what-an-operation-changes))
- runs its handler, if the model has code for it (see [Code for an operation](#code-for-an-operation))
- without a handler, answers with what the return type allows:

| Return type                                         | Response                                                                                                              |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| None                                                | `204`                                                                                                                 |
| The entity type it acts on                          | That entity: an Approve on an order returns the order                                                                 |
| An entity type whose key the parameters carry       | That entity (`404` if there is none)                                                                                  |
| Any other entity type, or a collection of one       | Rows of that type's entity set, with the query options applied                                                        |
| A primitive or complex type, or a collection of one | A neutral value: `""`, `0`, `false`, today's date, an all-zero GUID, an enum's first member, an object of those, `[]` |

Parameter aliases (`@p`) and path segments after an operation are rejected with `501`.

## On both protocols

Every operation is served on both protocols, whichever one the metadata was written for.

V2 has no bound operations. SAP Gateway writes an operation on an entity as a function import that takes the entity's key as parameters, and names the entity type in `sap:action-for`. The server maps one onto the other:

| V2                                                                       | V4                                                                                                                                      |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| Function import with `sap:action-for` and the entity's key as parameters | Action or function bound to that entity type (`EntitySetPath` set when it returns that entity, so UI5 updates the page with the result) |
| Any other function import                                                | Action or function import                                                                                                               |

Each V2 parameter says whether it's optional (`Nullable="true"`), as SAP Gateway writes it: Fiori Elements V2 takes a parameter without it as required, and won't call the function import without it.

An operation V2 can't express is left out of V2: one with complex or collection parameters, or bound to a type without an entity set. The startup log says so, in a `not in V2: ...` line.

To try it: [examples/PurchaseOrderSrv](../examples/PurchaseOrderSrv/) has a V2 function import, `ApprovePurchaseOrder`, served as a function import on V2 and as a bound action on V4. [examples/TripPin](../examples/TripPin/) has V4 operations of both kinds.

## What an operation changes

Without a rule, an operation changes no data. A model's optional `config.json` can make one set properties on the entity it acts on:

```json
{
  "operations": {
    "ApprovePurchaseOrder": { "set": { "Status": "Approved" } }
  }
}
```

The rule applies on both protocols. It can also answer with [messages](#messages). An operation or property the model doesn't have is an error at startup. Rules can also come from a shared file, see [extends](mock-data.md#sharing-rules-extends).

What a rule changes is a write like any other: rolled back when the request fails, and saved with [`--persist`](persistence.md), even when the operation is a function called with `GET`.

The server watches `config.json`: a changed rule applies from the next call, also with `--persist`, and the log says `MySrv/config.json: operation rules changed`. A mistake is logged, and the rules stay as they were.

## Slow and failing calls

To see how an app handles a slow or failing backend, a rule can delay an operation's answer, or make it fail:

```json
"ApprovePurchaseOrder": {
  "delay": 2000,
  "fail": { "status": 503, "message": "Backend down", "every": 3 }
}
```

- `delay` sends the answer that many milliseconds later, up to `60000`, an error answer too. The operation runs at once, and other requests are answered meanwhile. A `$batch` waits for its longest delay.
- `fail` answers with that status, `400` to `599`, and runs nothing: not the rule's `set`, not the handler. Without `message`, the text says the rule made the call fail.
- With `every: 3`, every third call fails; without it, every call. The calls are counted in memory, and the count starts again when the rules change.

## Code for an operation

For logic a rule can't express, put a `handlers.js` (or `handlers.mjs`) in the model folder, next to `metadata.xml`. It names the operations it runs:

```js
// MySrv/handlers.js
export default {
  operations: {
    ApprovePurchaseOrder({ entity, db, fail }) {
      if (entity.Status === "Approved") fail(409, "Already approved");
      db.PurchaseOrderSet.update(entity, { Status: "Approved" });
      // Nothing returned: the answer the operation has without a handler
    },
  },
};
```

The server loads the file at startup, and the log says so: `handlers.js: 1 operation (ApprovePurchaseOrder)`. A name that isn't an operation of the model stops the start, with the closest name. Draft actions (`draftEdit`, `draftActivate`, ...) can't have a handler: the server runs them itself. The server watches the file: a change applies from the next request, also with `--persist`, and the log says `handlers.js changed: 1 operation (ApprovePurchaseOrder)`. A mistake is logged, and the handlers stay as they were. A file that `handlers.js` imports isn't read again: restart after changing it.

To start one, `npx odata-prova ./MySrv --scaffold` writes a `handlers.js` with an empty handler for every operation, and `handlers.d.ts` with their types. An empty handler answers as the operation does without one: fill in those you need, and delete the others. A handlers file that's there is kept.

The types come from the metadata: each entity's properties, the entity sets of `db`, and each operation's parameters and result. With two lines at the top of `handlers.js`, an editor such as VS Code completes `entity.Status` and underlines a misspelt operation, entity set or property:

```js
// @ts-check
/** @type {import("./handlers.d.ts").Handlers} */
export default {
```

`--types` writes `handlers.d.ts` again when the metadata changes; don't edit it. The types are the values as the server holds them: `Int64` and `Decimal` as strings, dates and times as ISO 8601 text, an enum as its member's name.

The same handler runs on V2 and V4. A handler can be `async`. Its input:

| Name        | What it is                                                                                                         |
| ----------- | ------------------------------------------------------------------------------------------------------------------ |
| `entity`    | A copy of the entity a bound operation is called on. Changing it changes no data: write with `db`                  |
| `params`    | The parameters, the same on both protocols. A V2 function import's key parameters aren't in it: they name `entity` |
| `db`        | The entity sets, to read and change, see below                                                                     |
| `fail`      | `fail(409, "Already approved")` stops the handler, and the request answers with that status and message            |
| `msg`       | Adds a message for the user, see [Messages](#messages)                                                             |
| `operation` | The operation's name                                                                                               |

What it returns is the answer:

| Returns                     | Answer                                                                   |
| --------------------------- | ------------------------------------------------------------------------ |
| Nothing                     | The answer the operation has without a handler                           |
| An entity, by its key       | That entity, as the server holds it                                      |
| A list of entities          | A collection, with the request's query options                           |
| A value, or a complex value | That value, checked against the return type as a request body's value is |

A return value that doesn't fit the return type is a `500` that says what's wrong.

### Changing data

`db.<EntitySet>` reads and changes an entity set, `db.PurchaseOrderSet` for example:

| Call                      | Does                                                                                    |
| ------------------------- | --------------------------------------------------------------------------------------- |
| `find(key)`               | The entity with that key, or `undefined`. The key is a value, or an object: `{ ID: 1 }` |
| `all()`                   | Every entity of the set                                                                 |
| `where(test)`             | The entities for which `test(entity)` is true                                           |
| `insert(entity)`          | Creates it, as a `POST` does: a missing key is generated. Returns the new entity        |
| `update(entity, changes)` | Changes it, as a `PATCH` does. `entity` is the entity or its key                        |
| `remove(entity)`          | Deletes it, as a `DELETE` does, with what it cascades to                                |

- Each call is checked as the OData request it stands for, and a refused one answers with that request's status: `409` for a key that's taken, `400` for a value that doesn't fit, `404` for an entity that isn't there.
- Every entity `db` returns is a copy.
- Contained entity sets, which are reached through their parent, aren't in `db`.

### When something goes wrong

- `fail(status, message)` answers with that status, `400` to `599`.
- Any other error the handler throws answers `500`, with its message.
- A handler that runs longer than 10 seconds answers `504`, so it can't hold up the requests waiting behind it.

In each case, the request's changes are undone: the handler's and the rule's, and in a `$batch` changeset, the whole changeset's. When the handler succeeds, its changes are saved with [`--persist`](persistence.md), as any write is.

Two limits:

- Only changes made through `db` are undone. Anything else a handler does, such as writing a file or calling another service, stays done, also when its request fails or times out.
- The server answers one request at a time, so a slow handler delays every request behind it. With [replicas on PostgreSQL](persistence.md#in-postgresql-with-replicas), it also holds the database's lock until it finishes: another server's write waits for it, and answers `503` after 5 seconds.

A `config.json` rule for the same operation applies first, and the handler sees its values in `entity`.

> [!IMPORTANT]
> A handlers file is JavaScript that runs inside the server, with the server's rights. Only run a model folder whose code you trust.

## Messages

An operation can answer with SAP messages, which Fiori shows in its message popover, or on a field. A rule sends them with `message`, by severity (`success`, `info`, `warning` or `error`):

```json
"ApprovePurchaseOrder": {
  "set": { "Status": "Approved" },
  "message": { "success": "Order approved" }
}
```

A handler sends them with `msg`, and can give each a code and a target:

```js
ApprovePurchaseOrder({ msg }) {
  msg.success("Order approved");
  msg.warning("Delivery date is in the past", { target: "DeliveryDate", code: "ZPO/012" });
},
```

`msg.info` and `msg.error` work the same way. The messages are sent as SAP servers send them:

| Answer  | V2                                                               | V4                                                         |
| ------- | ---------------------------------------------------------------- | ---------------------------------------------------------- |
| Success | `sap-message` header: the first message, the others in `details` | `sap-messages` header: a list, each with `numericSeverity` |
| Error   | the error, the others in `error.innererror.errordetails`         | the error, the others in `error.details`                   |

- An error message makes the call fail with `400`, its changes undone. The first error message is the error's text, code and target, and the other messages are its details.
- After `fail`, or a timeout, the messages added so far are the error's details.
- A rule's messages come before the handler's.
- A target is sent as written: write it as the app expects it, relative to the requested resource (`DeliveryDate`).
