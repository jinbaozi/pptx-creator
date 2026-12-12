// RFC-only contract probes. No Skill imports this file.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import Ajv from "ajv/dist/2020.js";

const read = name => readFileSync(new URL(name, import.meta.url), "utf8");
const load = name => JSON.parse(read(name));
const schemaFile = "../../../skills/text-to-html/schemas/slide-ir.schema.json";
const schema = load(schemaFile);
const validate = new Ajv({ strict: true, validateSchema: true }).compile(schema);
const policy = load("writing-policy.json");
const budget = load("budget.json");
const hash = data => createHash("sha256").update(data).digest("hex");
assert.equal(hash(read(schemaFile)), "7781a78f95460179d3d7fe990d5e390f4fca822bb2c783f9c1c09f235411f9e5");
const sum = values => values.reduce((a, b) => a + b, 0);

const rows = read("inventory.csv").trim().split("\n").slice(1).map(row => row.split(","));
assert.equal(new Set(rows.map(r => r[1])).size, 103);
assert.equal(rows.length, 103);
assert.equal(sum(rows.map(r => +r[2])), 43098);
for (const [id, bucket] of Object.entries(budget.buckets)) {
  assert.equal(sum(rows.filter(r => r[0] === id).map(r => +r[2])), bucket.lines, id);
}
const cap = sum(Object.values(budget.buckets).map(b => b.cap));
assert(cap <= budget.limit && budget.limit === 43098 / 2);
assert.equal(read("baseline.csv").trim().split("\n").length, 10);
if (process.argv.includes("--check-source")) {
  for (const [, path, length, digest] of rows) {
    assert.match(path, /^skills\/[a-z-]+\/(scripts|assets)\/[\w./-]+$/);
    assert(!path.split("/").includes(".."));
    const body = read("../../../" + path);
    assert.equal(hash(body), digest, path);
    assert.equal(body.replace(/\n$/, "").split("\n").length, +length, path);
  }
}

assert.deepEqual(schema.$defs.writingStyle.enum, Object.keys(policy.styles));
assert.equal(schema.$defs.meta.properties.writing_style.default, policy.default);
assert.equal(policy.styles["executive-brief"].maxItem, 22);
assert.equal(policy.styles["product-keynote"].maxPage, 15);
for (const [key, expr] of Object.entries(policy.patterns)) {
  const rx = new RegExp(expr, "iu");
  assert(rx.test({parallel:"不仅快而且省", triple:"既快又省还稳", chain:"通过测试实现验收从而发布",
    rhetorical:"你是否曾遇到过", intro:"随着技术的发展", exclamation:"！", footer:"Page 1 of 3"}[key]), key);
}
function luminance(hex) {
  const rgb = hex.slice(1).match(/../g).map(s => parseInt(s, 16) / 255);
  return sum(rgb.map((c, i) => [0.2126, 0.7152, 0.0722][i] *
    (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)));
}
const { roles, themes } = load("themes.json");
const contrast = [];
for (const [key, theme] of Object.entries(themes)) {
  assert.equal(theme.palette.length, roles.length);
  assert([12, 24].includes(theme.columns));
  const L = theme.palette.map(luminance);
  for (const bg of L.slice(0, 2)) for (const fg of L.slice(2)) {
    const ratio = (Math.max(fg, bg) + .05) / (Math.min(fg, bg) + .05);
    assert(ratio >= 4.5, key);
    contrast.push(ratio);
  }
}

// Exercise selected cross-field rules separately from structural validation.
function check(ir) {
  if (!validate(ir)) throw Error("schema " + validate.errors[0].instancePath);
  const ids = new Set();
  function add(id) {
    assert(!ids.has(id), "duplicate");
    ids.add(id);
  }
  for (const asset of Object.values(ir.assets)) assert(Object.hasOwn(ir.sources, asset.sourceRef), "source");
  for (const style of Object.values(ir.theme.styles)) {
    if (ir.phase === "resolved") assert(Object.hasOwn(ir.faces, style.faceRef), "face");
    if (style.color.token) assert(Object.hasOwn(ir.theme.colors, style.color.token), "token");
  }
  const { width, height, grid } = ir.canvas;
  for (const slide of ir.slides) {
    add(slide.id);
    const pageIds = new Set();
    function visit(siblings) {
      const local = new Set(siblings.map(n => n.id));
      for (const node of siblings) {
        add(node.id);
        pageIds.add(node.id);
        for (const id of node.sourceRefs) assert(Object.hasOwn(ir.sources, id), "source");
        const g = node.placement.grid;
        if (g) assert(g.column + g.span - 1 <= grid.columns, "grid");
        const c = node.content;
        if (c.kind === "group") visit(c.children);
        if (c.kind === "connector") for (const p of [c.from, c.to]) {
          if (p.nodeRef) assert(local.has(p.nodeRef) && p.nodeRef !== node.id, "port");
        }
        if (c.kind === "table") {
          const cells = new Set();
          for (const cell of c.cells) {
            for (let r = cell.row; r < cell.row + (cell.rowSpan ?? 1); r++)
              for (let col = cell.column; col < cell.column + (cell.colSpan ?? 1); col++) {
                const key = [r, col].join(",");
                assert(r < c.heightsPx.length && col < c.widthsPx.length && !cells.has(key), "table");
                cells.add(key);
              }
          }
          assert.equal(cells.size, c.widthsPx.length * c.heightsPx.length, "table");
        }
        if (c.kind === "chart") {
          const source = ir.sources[c.sourceRef];
          assert(source?.type === "data" && source.sha256 === c.dataSha256 && node.sourceRefs.includes(c.sourceRef), "data");
          for (const series of c.series) assert.equal(series.values.length, c.categories.length, "series");
          // The fixture uses canonical sorted keys and integral JSON values.
          assert.equal(hash(JSON.stringify({categories:c.categories, series:c.series})), c.dataSha256, "digest");
        }
        for (const para of c.paragraphs ?? c.cells?.flatMap(cell => cell.paragraphs) ?? []) {
          for (const run of para.runs) assert(Object.hasOwn(ir.theme.styles, run.styleRef), "text style");
        }
        if (c.kind === "fragment") assert.equal(node.output?.mode, "local-raster", "fragment");
        if (node.output?.mode === "local-raster") {
          const f = node.output.fallback;
          assert(Object.hasOwn(ir.assets, f.assetRef), "asset");
          assert(f.region.w * f.region.h < width * height, "whole slide");
        }
        if (node.anchor === "left" && node.evidence?.ocr && node.placement.box) {
          assert(Math.abs(node.placement.box.x - node.evidence.observedBox.x) <= 0.5, "anchor");
        }
      }
    }
    visit(slide.nodes);
    if (slide.focusRef) assert(pageIds.has(slide.focusRef), "focus");
    for (const m of slide.motions ?? []) assert(pageIds.has(m.targetRef), "motion");
  }
}
const examples = ["text", "html", "image"].map(k => load("examples/" + k + ".json"));
for (const doc of examples) check(doc);
const negatives = [
  [0, "schema", d => d.meta.writing_style = "other"],
  [0, "schema", d => d.canvas.grid.columns = 16],
  [0, "grid", (_, n) => n[0].placement.grid.column = 10],
  [0, "duplicate", (_, n) => n[1].id = n[0].id],
  [0, "motion", d => d.slides[0].motions[0].targetRef = "missing"],
  [0, "schema", d => d.phase = "resolved"],
  [1, "schema", (_, n) => delete n[1].content.children[0].output],
  [1, "schema", (_, n) => n[0].style = {fontSizePt: 18}],
  [1, "schema", (_, n) => n[0].content.paragraphs[0].lineHeightPx = 0],
  [1, "schema", (_, n) => n[0].placement.box.w = -1],
  [1, "port", (_, n) => n[1].content.children[1].content.to.nodeRef = "absent"],
  [1, "table", (_, n) => n[2].content.cells[1].row = 0],
  [1, "data", (_, n) => n[3].content.sourceRef = "src"],
  [1, "series", (_, n) => n[3].content.series[0].values.pop()],
  [1, "digest", (_, n) => n[3].content.series[0].values[0]++],
  [1, "face", d => d.faces = {}],
  [1, "token", d => d.theme.colors = {paper:"#FFFFFF"}],
  [2, "anchor", (_, n) => n[0].placement.box.x = 23],
  [2, "schema", d => d.assets.crop.path = "assets/../escape.png"],
  [2, "schema", d => d.assets.crop.path = "/tmp/file.png"],
  [2, "schema", (_, n) => n[0].evidence.ocr.confidence = 1.1],
  [2, "asset", d => d.assets = {}],
  [2, "whole slide", (_, n) => Object.assign(n[1].output.fallback.region, {w:1280,h:720})]
];
for (const [i, reason, mutate] of negatives) {
  const doc = structuredClone(examples[i]);
  mutate(doc, doc.slides[0].nodes);
  assert.throws(() => check(doc), new RegExp(reason));
}
console.log({schema:schema.$id,positive:examples.length,negative:negatives.length,contrastPairs:contrast.length,
  minContrast:Math.min(...contrast),budget:cap,sourceChecked:process.argv.includes("--check-source")});
