import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { fromBase64, fromHex, toBase64, toHex } from "../lib/bytes.ts";

describe("bytes", () => {
  it("read and write base64 and hex as Buffer does", () => {
    for (let n = 0; n < 40; n++) {
      const bytes = crypto.getRandomValues(new Uint8Array(n));
      const buffer = Buffer.from(bytes);
      assert.equal(toBase64(bytes), buffer.toString("base64"));
      assert.equal(toHex(bytes), buffer.toString("hex"));
      assert.deepEqual(Buffer.from(fromHex(toHex(bytes))), buffer);
      for (const text of [
        buffer.toString("base64"),
        buffer.toString("base64url"),
      ])
        assert.deepEqual(Buffer.from(fromBase64(text)), buffer);
    }
    for (const text of [
      "",
      "A",
      "AB",
      "AB=",
      "AB==CD",
      "A B\nC D",
      "é!AQID",
      "AQID====",
      "_-_-",
    ])
      assert.deepEqual(
        Buffer.from(fromBase64(text)),
        Buffer.from(text, "base64"),
        text,
      );
  });
});
