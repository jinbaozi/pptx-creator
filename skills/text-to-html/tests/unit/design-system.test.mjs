import assert from "node:assert/strict";
import test from "node:test";
import { compileDesign, designIds } from "../../scripts/core/design-system/compile.mjs";
import { gridBox } from "../../scripts/core/ir/geometry.mjs";
import { listThemes } from "../../scripts/lib/themes.mjs";

test("five draft designs compile alongside eight locked Plan themes", () => {
  assert.deepEqual(designIds, ["swiss-data", "keynote-black", "restrained-business", "editorial-magazine", "hardware-bento"]);
  const before = listThemes().map(t => t.tokenSha256);
  assert.equal(before.length, 8);
  const ratios = [];
  for (const id of designIds) {
    const result = compileDesign(id);
    const { canvas, lineHeights, theme, contrast } = result;
    assert.strictEqual(compileDesign(id), result);
    const { columns, margin } = canvas.grid;
    assert.ok([12, 24].includes(columns));
    const row = gridBox(canvas, { column: 1, span: columns, row: 1, rows: 1 });
    assert.ok(Math.abs(row.x + row.w + margin.right - canvas.width) < 1e-9);
    assert.ok(theme.styles.label.sizePx >= 16);
    for (const [role, style] of Object.entries(theme.styles)) {
      assert.ok(lineHeights[role] >= style.sizePx);
      assert.ok(Number.isInteger(style.sizePx * 2));
      assert.ok(style.features.includes("tnum"));
    }
    assert.throws(() => theme.styles.title.sizePx++);
    ratios.push(...contrast);
  }
  assert.equal(ratios.length, 70);
  assert.ok(Math.min(...ratios) > 6.39);
  assert.deepEqual(listThemes().map(t => t.tokenSha256), before);
  assert.throws(() => compileDesign("not-a-theme"), /unknown design/);
});
