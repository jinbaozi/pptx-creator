import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { anchoredBox, gridBox, pptxUnits } from "../../scripts/core/ir/geometry.mjs";
import { digest } from "../../scripts/core/ir/value.mjs";
import { snapshot, writingStyle } from "../../scripts/core/ir/snapshot.mjs";

const canvas = {
  width: 1280, height: 720, unit: "px",
  grid: { columns: 12, gap: 16, baseline: 8, margin: { left: 72, right: 72, top: 48, bottom: 48 } }
};
test("canonical JSON keeps string bytes and sorts numeric keys lexically", () => {
  const expected = createHash("sha256").update('{"10":true,"2":0,"a":"é"}').digest("hex");
  assert.equal(digest({ a: "é", 2: -0, 10: true }), expected);
  assert.notEqual(digest("e\u0301"), digest("é"));
  for (const invalid of [NaN, Infinity, undefined, "\ud800", new Date(), [,], { constructor: 0 }]) {
    assert.throws(() => digest(invalid));
  }
  const cycle = {};
  cycle.child = cycle;
  assert.throws(() => digest(cycle), /depth/);
  assert.throws(() => snapshot('{"id":1,"\\u0069d":2}'), /duplicate JSON key/);
  assert.throws(() => snapshot('{"__proto__":{}}'), /unsafe key/);
  assert.throws(() => snapshot('{"a":"test} \\"k\\":1","b":1}'), /schema/);
});
test("grid uses the safe area, and layout expansion respects three OCR anchors", () => {
  assert.deepEqual(gridBox(canvas, { column: 1, span: 12, row: 2, rows: 6 }), { x: 72, y: 56, w: 1136, h: 48 });
  const observed = { x: 104, y: 344, w: 394, h: 27 };
  for (const [anchor, x] of Object.entries({ left: 104, center: 23, right: -58 })) {
    assert.deepEqual(anchoredBox(observed, 556, anchor), { ...observed, w: 556, x });
  }
  assert.equal(observed.x, 104);
});
test("EMU conversion rounds shared boundaries once and refuses stretching", () => {
  const units = pptxUnits(canvas);
  const rect = (x, w) => units.box({ x, y: -0.5, w, h: 72 });
  assert.equal(rect(0, 96).w, 914400);
  assert.equal(rect(0, 1).y, -4763);
  assert.equal(units.font(22), 1650);
  const first = rect(0.5, 0.5);
  assert.equal(first.x + first.w, rect(1, 1).x);
  assert.equal(first.w, 4762);
  assert.throws(() => pptxUnits(canvas, { width: 9144000, height: 6858000 }), /aspect ratio/);
});
test("writing style precedence is explicit without mutating a plan", () => {
  const ir = { meta: {} };
  assert.equal(writingStyle(ir, {}), "executive-brief");
  ir.meta.writing_style = "engineering-spec";
  assert.equal(writingStyle(ir, {}), "engineering-spec");
  assert.equal(writingStyle(ir, { writing_style: "product-keynote" }), "product-keynote");
});
