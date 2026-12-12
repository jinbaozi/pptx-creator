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

test("new plans use versioned designs, prior approvals stay bound to the same registry assets", async () => {
  const { examplePlan } = await import("../helpers.mjs");
  const { buildDesignLock, planTheme, validatePlan, scaffoldPlanFromSource } = await import("../../scripts/lib/plan.mjs");
  const { irRenderer, registryRenderer } = await import("../../scripts/core/design-system/plan-theme.mjs");
  const { plan } = await examplePlan();
  assert.equal(buildDesignLock(plan).rendererVersion, registryRenderer);
  assert.deepEqual(buildDesignLock(plan), plan.designIntent.lock);
  plan.designIntent.writing_style = "engineering-spec";
  await assert.rejects(() => validatePlan(plan), { code: "E_REVIEW_INVALIDATED" });
  const draft = await scaffoldPlanFromSource("examples/minimal/input.md");
  assert.equal(draft.designIntent.writing_style, "executive-brief");
  assert.equal(draft.designIntent.themeId, "swiss-data");
  for (const id of designIds) {
    draft.designIntent.themeId = id;
    draft.designIntent.lock = buildDesignLock(draft);
    assert.equal(draft.designIntent.lock.rendererVersion, irRenderer);
    assert.equal(planTheme(draft).design.theme.id, id);
    await validatePlan(draft, { allowUnreviewed: true });
  }
  draft.slides[0].writing_style = "product-keynote";
  await assert.rejects(() => validatePlan(draft, { allowUnreviewed: true }), { code: "E_REVIEW_INVALIDATED" });
  draft.slides[0].writing_style = "unknown";
  await assert.rejects(() => validatePlan(draft, { allowUnreviewed: true }), { code: "E_PLAN_SCHEMA" });
});
