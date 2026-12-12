import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { examplePlan } from "../helpers.mjs";
import { buildDesignLock, buildReviewArtifactHashes } from "../../scripts/lib/plan.mjs";
import { runPipeline } from "../../scripts/run-pipeline.mjs";
import { runBrowserQa } from "../../scripts/lib/qa.mjs";

test("authored plans preserve evidence off canvas and reject new chrome or unsafe margins", async t => {
  const { plan } = await examplePlan();
  const temp = await mkdtemp(join(tmpdir(), "authored-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const path = join(temp, "fixture.json"), out = join(temp, "deck");
  plan.slides[1].takeaway = "试点只覆盖一个项目组。";
  Object.assign(plan.designIntent, { themeId: "editorial-magazine", writing_style: "engineering-spec", tokenOverrides: {} });
  plan.designIntent.lock = buildDesignLock(plan);
  for (const a of Object.values(plan.review)) a.artifactHashes = buildReviewArtifactHashes(plan);
  await writeFile(path, JSON.stringify(plan));
  const result = await runPipeline(path, out, { maxAttempts: 1 });
  assert.equal(result.status, "passed");
  const { snapshot } = await import("../../scripts/core/ir/snapshot.mjs");
  const { ir, sha256 } = snapshot(await readFile(join(out, "slide-ir.json"), "utf8"));
  const report = JSON.parse(await readFile(join(out, "composition-report.json"), "utf8")).ir;
  assert.equal(report.sha256, sha256);
  assert.equal(ir.meta.parentSha256, report.parentSha256);
  assert.equal(ir.meta.revision, 1);
  assert.equal(ir.phase, report.missing.length ? "draft" : "resolved");
  const title = ir.slides[0].nodes[0];
  assert.ok(title.placement.box.w > 0);
  const paragraph = title.content.paragraphs[0];
  assert.equal(paragraph.lines.at(-1).end, [...plan.slides[0].title].length);
  if (ir.phase === "resolved") {
    assert.ok(Object.keys(ir.faces).length > 0);
    for (const style of Object.values(ir.theme.styles)) assert.ok(ir.faces[style.faceRef]?.fileSha256);
  }
  const html = await readFile(join(out, "index.html"), "utf8");
  assert.match(html, /data-design="editorial-magazine" data-writing-style="engineering-spec" data-grid-columns="12"/);
  assert.doesNotMatch(html, /slide-footer|eyebrow|cover-meta|folio|slide-decoration/);
  assert.match(html, /data-source-ids="source-brief"/);
  assert.ok((await readFile(join(out, "speaker-notes.md"), "utf8")).includes(plan.sources[0].label));
  await writeFile(join(out, "index.html"), html.replace("<h1 ", '<span class="eyebrow">Label</span><h1 style="transform:translateX(-18px)" '));
  const qa = await runBrowserQa(out, { viewports: [{ name: "standard", width: 1280, height: 720 }] });
  for (const code of ["E_GENERATED_CHROME", "E_SAFE_AREA"]) assert.ok(qa.findings.some(f => f.code === code), code);
});

test("measured group offsets and zero-height connectors are compared in page coordinates", async () => {
  const { layoutDrift } = await import("../../scripts/verify/geometry.mjs");
  const node = (id, x, y, w, h, content) => ({ id, placement: { box: { x, y, w, h } }, content });
  const child = node("line", 12, 9, 24, 4, { kind: "connector" });
  const group = node("group", 8, 16, 60, 48, { kind: "group", children: [child] });
  const ir = { slides: [{ id: "s", nodes: [group] }] };
  const components = [{ id: "group", box: group.placement.box }, { id: "line", box: { x: 20, y: 27, w: 24, h: 0 } }];
  const check = () => layoutDrift(ir, [{ slideId: "s", components }]);
  assert.deepEqual(check(), []);
  components[1].box.y += 1;
  assert.equal(check()[0].code, "E_IR_LAYOUT_DRIFT");
  components.pop();
  assert.equal(check()[0].componentId, "line");
});

test("mobile tables and chart series preserve visible values without duplicating PPTX ids", async t => {
  const { chromium } = await import("playwright");
  const { pathToFileURL } = await import("node:url");
  const { buildDeck } = await import("../../scripts/lib/render.mjs");
  const { plan, path } = await examplePlan();
  const dir = await mkdtemp(join(tmpdir(), "structured-"));
  const browser = await chromium.launch();
  t.after(async () => { await browser.close(); await rm(dir, { recursive: true, force: true }); });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  Object.assign(plan.designIntent, { themeId: "swiss-data", writing_style: "engineering-spec", tokenOverrides: {} });
  const slide = plan.slides[1], refs = ["source-brief"];
  const claim = text => ({ text, factStatus: "provided", sourceRefs: refs });
  slide.intent = slide.layoutArchetype = "table-chart-diagram";
  slide.takeaway = "周一和周三各测一次";
  const data = [{ label: "周一", series: { A: 90, B: 80 } }, { label: "周三", series: { A: 95, B: 76 } }];
  for (const kind of ["table", "chart"]) {
    const content = kind === "table"
      ? { columns: ["A", "B"], rows: data.map(({ label, series }) => ({ label, values: Object.values(series).map(n => claim(String(n))) })) }
      : { kind: "groupedBar", data: data.map(item => ({ ...item, claim: claim(item.label) })) };
    slide.slots = { [kind]: content, caption: claim("用时按秒计") };
    plan.designIntent.lock = buildDesignLock(plan);
    for (const approval of Object.values(plan.review)) approval.artifactHashes = buildReviewArtifactHashes(plan);
    const built = await buildDeck(plan, path, join(dir, kind), { browser, measureComposition: true });
    const node = built.ir.slides[1].nodes.find(n => n.role === kind);
    assert.ok(node.placement.box.w > 0);
    await page.goto(pathToFileURL(built.indexPath).href + "#slide-2");
    const reader = page.locator(".mobile-reader");
    assert.equal(await reader.locator("[data-pptx-id]").count(), 0);
    if (kind === "table") {
      assert.equal(await reader.locator("th[scope=row]").count(), 2);
      assert.deepEqual(await reader.locator("td").allTextContents(), ["90", "80", "95", "76"]);
      assert.equal(node.content.cells.length, 9);
    } else {
      assert.match(await reader.innerText(), /周三\s+A 95，B 76/);
      assert.equal(await page.locator(".native-chart svg").evaluate(svg => svg.namespaceURI), "http://www.w3.org/2000/svg");
      assert.doesNotMatch(await readFile(built.indexPath, "utf8"), /<svg[^>]+xmlns=/);
      assert.deepEqual(node.content.series[1].values, [80, 76]);
    }
  }
});
