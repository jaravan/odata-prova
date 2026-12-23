// SAP messages from operation handlers: msg.success and the others, sent in V2's sap-message
// header and V4's sap-messages (see messages.ts)

import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  start,
  get,
  send,
  batch,
  batchResponses,
  type TestServer,
} from "./helpers.ts";

const OPS = path.join(import.meta.dirname, "fixtures", "OperationsV2");

// A copy of the fixture's model in a temporary folder, with files written into it
function modelWith(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "messages-"));
  fs.cpSync(OPS, dir, { recursive: true });
  for (const [name, text] of Object.entries(files))
    fs.writeFileSync(path.join(dir, name), text);
  return dir;
}

const APPROVE_V2 = "ApprovePurchaseOrder?PurchaseOrderId='4500000001'";
const APPROVE_V4 =
  "PurchaseOrderSet('4500000001')/ZPO_SRV.ApprovePurchaseOrder";

describe("messages: from a handler", () => {
  let s: TestServer | undefined;
  afterEach(async () => {
    await s?.close();
    s = undefined;
  });
  const serve = async (handlers: string) =>
    (s = await start(modelWith({ "handlers.js": handlers })));

  it("sends them in each protocol's header, in the order added", async () => {
    const t = await serve(`export default { operations: {
      ApprovePurchaseOrder({ msg }) {
        msg.success("Bestellung freigegeben");
        msg.warning("Delivery date is in the past", { target: "DeliveryDate", code: "ZPO/012" });
      },
      GetStatusText: () => "Open",
    } };`);

    const v2 = await send("POST", `${t.v2}/${APPROVE_V2}`);
    assert.equal(v2.status, 200);
    assert.deepEqual(JSON.parse(v2.headers.get("sap-message")!), {
      code: "",
      message: "Bestellung freigegeben",
      severity: "success",
      target: "",
      transition: true,
      details: [
        {
          code: "ZPO/012",
          message: "Delivery date is in the past",
          severity: "warning",
          target: "DeliveryDate",
          transition: true,
        },
      ],
    });

    const v4 = await send("POST", `${t.v4}/${APPROVE_V4}`, {});
    assert.equal(v4.status, 200);
    assert.deepEqual(JSON.parse(v4.headers.get("sap-messages")!), [
      { code: "", message: "Bestellung freigegeben", numericSeverity: 1 },
      {
        code: "ZPO/012",
        message: "Delivery date is in the past",
        numericSeverity: 3,
        target: "DeliveryDate",
      },
    ]);

    // None added: no header
    const plain = await get(`${t.v4}/GetStatusText(Status='Open')`);
    assert.equal(plain.headers.get("sap-messages"), null);
  });

  it("writes characters a header can't hold as \\u escapes", async () => {
    const t = await serve(`export default { operations: {
      ApprovePurchaseOrder: ({ msg }) => msg.info("Prüfung läuft – 5 €"),
    } };`);
    const v4 = await send("POST", `${t.v4}/${APPROVE_V4}`, {});
    const header = v4.headers.get("sap-messages")!;
    assert.match(header, /^[\x20-\x7e]+$/);
    assert.equal(JSON.parse(header)[0].message, "Prüfung läuft – 5 €");
    assert.equal(JSON.parse(header)[0].numericSeverity, 2);
  });

  it("answers 500, saying what's wrong, for a message it can't send", async () => {
    const t = await serve(`export default { operations: {
      ApprovePurchaseOrder: ({ msg }) => msg.success("Approved", { target: 5 }),
      GetStatusText: ({ msg }) => { msg.warning(""); return "Open"; },
    } };`);
    const target = await send("POST", `${t.v4}/${APPROVE_V4}`, {});
    assert.equal(target.status, 500);
    assert.match(
      target.body.error.message,
      /msg\.success\(\.\.\.\): target is a string/,
    );
    const empty = await get(`${t.v2}/GetStatusText?Status='Open'`);
    assert.equal(empty.status, 500);
    assert.match(
      empty.body.error.message.value,
      /msg\.warning\(\.\.\.\): the text/,
    );
  });

  it("sends them in a $batch part's headers", async () => {
    const t = await serve(`export default { operations: {
      ApprovePurchaseOrder: ({ msg }) => msg.success("Approved"),
    } };`);
    const { text } = await batch(t.v4, [
      [{ method: "POST", url: APPROVE_V4, body: {} }],
    ]);
    const header = /^sap-messages: (.*)$/im.exec(text);
    assert.ok(header, text);
    assert.deepEqual(JSON.parse(header[1]), [
      { code: "", message: "Approved", numericSeverity: 1 },
    ]);
  });
});

describe("messages: in an error answer", () => {
  let s: TestServer | undefined;
  afterEach(async () => {
    await s?.close();
    s = undefined;
  });
  const serve = async (handlers: string) =>
    (s = await start(modelWith({ "handlers.js": handlers })));
  const status = async (t: TestServer) =>
    (await get(`${t.v4}/PurchaseOrderSet('4500000001')`)).body.Status;

  it("answers 400 for an error message, with the others as details, and undoes the changes", async () => {
    const t = await serve(`export default { operations: {
      ApprovePurchaseOrder({ entity, db, msg }) {
        db.PurchaseOrderSet.update(entity, { Status: "Approved" });
        msg.warning("Check the price");
        msg.error("Supplier is blocked", { target: "Supplier", code: "ZPO/020" });
        msg.error("Delivery date is in the past", { target: "DeliveryDate" });
      },
    } };`);

    const v2 = await send("POST", `${t.v2}/${APPROVE_V2}`);
    assert.equal(v2.status, 400);
    assert.equal(v2.headers.get("sap-message"), null);
    assert.deepEqual(v2.body, {
      error: {
        code: "ZPO/020",
        message: { lang: "en", value: "Supplier is blocked" },
        target: "Supplier",
        innererror: {
          errordetails: [
            {
              code: "",
              message: "Check the price",
              severity: "warning",
              target: "",
              transition: true,
            },
            {
              code: "",
              message: "Delivery date is in the past",
              severity: "error",
              target: "DeliveryDate",
              transition: true,
            },
          ],
        },
      },
    });

    const v4 = await send("POST", `${t.v4}/${APPROVE_V4}`, {});
    assert.equal(v4.status, 400);
    assert.deepEqual(v4.body, {
      error: {
        code: "ZPO/020",
        message: "Supplier is blocked",
        target: "Supplier",
        details: [
          {
            code: "",
            message: "Check the price",
            "@Common.numericSeverity": 3,
          },
          {
            code: "",
            message: "Delivery date is in the past",
            target: "DeliveryDate",
            "@Common.numericSeverity": 4,
          },
        ],
      },
    });
    assert.equal(await status(t), "Open");
  });

  it("gives an error message without a code the status's code", async () => {
    const t = await serve(`export default { operations: {
      ApprovePurchaseOrder: ({ msg }) => msg.error("Not now"),
    } };`);
    const v4 = await send("POST", `${t.v4}/${APPROVE_V4}`, {});
    assert.deepEqual(v4.body, {
      error: { code: "BadRequest", message: "Not now" },
    });
  });

  it("puts the messages added before fail in its error's details", async () => {
    const t = await serve(`export default { operations: {
      ApprovePurchaseOrder({ msg, fail }) {
        msg.info("Checked the budget");
        fail(409, "Already approved");
      },
    } };`);
    const v4 = await send("POST", `${t.v4}/${APPROVE_V4}`, {});
    assert.equal(v4.status, 409);
    assert.deepEqual(v4.body.error, {
      code: "Conflict",
      message: "Already approved",
      details: [
        {
          code: "",
          message: "Checked the budget",
          "@Common.numericSeverity": 2,
        },
      ],
    });
    const v2 = await send("POST", `${t.v2}/${APPROVE_V2}`);
    assert.equal(v2.status, 409);
    assert.equal(
      v2.body.error.innererror.errordetails[0].message,
      "Checked the budget",
    );
  });

  it("puts them in a failed changeset's answer", async () => {
    const t = await serve(`export default { operations: {
      ApprovePurchaseOrder({ msg }) {
        msg.error("Supplier is blocked", { target: "Supplier" });
      },
    } };`);
    const [answer] = batchResponses(
      (
        await batch(t.v4, [
          [
            {
              method: "PATCH",
              url: "PurchaseOrderSet('4500000002')",
              body: { Status: "Changed" },
            },
            { method: "POST", url: APPROVE_V4, body: {} },
          ],
        ])
      ).text,
    );
    assert.equal(answer.status, 400);
    assert.deepEqual(answer.body.error, {
      code: "BadRequest",
      message: "Supplier is blocked",
      target: "Supplier",
    });
  });
});

describe("messages: from a config.json rule", () => {
  let s: TestServer | undefined;
  afterEach(async () => {
    await s?.close();
    s = undefined;
  });
  const config = (operations: object) =>
    JSON.stringify({ operations }, null, 2);

  it("answers with the rule's messages, on both protocols, with no code", async () => {
    const t = (s = await start(
      modelWith({
        "config.json": config({
          ApprovePurchaseOrder: {
            set: { Status: "Approved" },
            message: { success: "Order approved", info: "Mail sent" },
          },
          GetStatusText: { message: { warning: "Texts are in English" } },
        }),
      }),
    ));
    const v2 = await send("POST", `${t.v2}/${APPROVE_V2}`);
    assert.equal(v2.status, 200);
    const header = JSON.parse(v2.headers.get("sap-message")!);
    assert.equal(header.message, "Order approved");
    assert.equal(header.details[0].message, "Mail sent");
    assert.equal(v2.body.d.Status, "Approved");

    const v4 = await get(`${t.v4}/GetStatusText(Status='Open')`);
    assert.deepEqual(JSON.parse(v4.headers.get("sap-messages")!), [
      { code: "", message: "Texts are in English", numericSeverity: 3 },
    ]);
  });

  it("sends the rule's messages before the handler's", async () => {
    const t = (s = await start(
      modelWith({
        "config.json": config({
          ApprovePurchaseOrder: { message: { success: "Order approved" } },
        }),
        "handlers.js": `export default { operations: {
          ApprovePurchaseOrder: ({ msg }) => msg.info("Mail sent"),
        } };`,
      }),
    ));
    const v4 = await send("POST", `${t.v4}/${APPROVE_V4}`, {});
    assert.deepEqual(
      JSON.parse(v4.headers.get("sap-messages")!).map(
        (m: { message: string }) => m.message,
      ),
      ["Order approved", "Mail sent"],
    );
  });

  it("fails with 400 for an error message, undoing the rule's change", async () => {
    const t = (s = await start(
      modelWith({
        "config.json": config({
          ApprovePurchaseOrder: {
            set: { Status: "Approved" },
            message: { error: "Supplier is blocked", info: "Try again later" },
          },
        }),
      }),
    ));
    const v4 = await send("POST", `${t.v4}/${APPROVE_V4}`, {});
    assert.equal(v4.status, 400);
    assert.deepEqual(v4.body.error, {
      code: "BadRequest",
      message: "Supplier is blocked",
      details: [
        { code: "", message: "Try again later", "@Common.numericSeverity": 2 },
      ],
    });
    const order = await get(`${t.v4}/PurchaseOrderSet('4500000001')`);
    assert.equal(order.body.Status, "Open");
  });

  it("stops the start for a rule it can't use, saying what's wrong", async () => {
    const fails = (operations: object, expected: RegExp) =>
      assert.rejects(
        start(modelWith({ "config.json": config(operations) })),
        expected,
      );
    await fails(
      { ApprovePurchaseOrder: { message: { succes: "Approved" } } },
      /operations\.ApprovePurchaseOrder\.message\.succes: a severity is success, info, warning, error/,
    );
    await fails(
      { ApprovePurchaseOrder: { message: { success: "" } } },
      /operations\.ApprovePurchaseOrder\.message\.success: the text is a string, not empty/,
    );
    await fails(
      { ApprovePurchaseOrder: { message: "Approved" } },
      /operations\.ApprovePurchaseOrder\.message: an object of texts by severity/,
    );
    await fails(
      { ApprovePurchaseOrder: { mesage: { success: "Approved" } } },
      /operations\.ApprovePurchaseOrder\.mesage: a rule has set, message, delay and fail/,
    );
    await fails(
      { ApprovePurchaseOrders: { message: { success: "Approved" } } },
      /operations\.ApprovePurchaseOrders: the model has no operation of that name\. Did you mean "ApprovePurchaseOrder"\?/,
    );
    await fails(
      { GetStatusText: { set: { Status: "x" } } },
      /operations\.GetStatusText: no operation of that name acts on an entity, which set changes/,
    );
    await fails(
      { ApprovePurchaseOrder: true },
      /operations\.ApprovePurchaseOrder: a rule is an object/,
    );
  });
});
