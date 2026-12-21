// SAP messages from operation handlers: msg.success and the others, sent in V2's sap-message
// header and V4's sap-messages (see messages.ts)

import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { start, get, send, batch, type TestServer } from "./helpers.ts";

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
