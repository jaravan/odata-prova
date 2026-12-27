import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isEqual } from "../lib/equal.ts";

describe("isEqual", () => {
  it("compares objects and arrays by what they hold, NaN and undefined too", () => {
    assert.ok(isEqual({ a: [1, { b: NaN }] }, { a: [1, { b: NaN }] }));
    for (const [a, b] of [
      [{ a: undefined }, {}],
      [[], {}],
      [[1], [1, 2]],
      [null, {}],
      [0, -0],
    ])
      assert.ok(!isEqual(a, b));
  });
});
