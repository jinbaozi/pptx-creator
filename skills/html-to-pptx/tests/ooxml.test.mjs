import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import JSZip from "jszip";
import { afterEach, expect, it } from "vitest";
import { auditStructureFidelity } from "../scripts/lib/structure-fidelity.mjs";

const exec = promisify(execFile);
const dirs = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function render(slides) {
  const root = await mkdtemp(join(tmpdir(), "native-ooxml-"));
  dirs.push(root);
  const manifest = {
    version: "0.2.0",
    designSystem: { source: resolve("design-systems/business-neutral/DESIGN.md") },
    deck: { title: "Native objects", language: "en-US", size: { width: 13.333, height: 7.5 } },
    slides: slides.map(s => ({ background: { type: "solid", color: "#FFFFFF" }, ...s }))
  };
  const manifestPath = join(root, "manifest.json"), pptxPath = join(root, "out.pptx");
  await writeFile(manifestPath, JSON.stringify(manifest));
  await exec(process.execPath, ["scripts/render-pptx.mjs", manifestPath, pptxPath]);
  const zip = await JSZip.loadAsync(await readFile(pptxPath), { checkCRC32: true });
  return { zip, manifest, pptxPath };
}

it("verifies multiple tables, chart caches and their workbook together without reusing stale cells", async () => {
  const fixture = await render([{ id: "s1", elements: [
    { type: "table", id: "first", x: 0.2, y: 1, w: 3, h: 1, rows: [["North", "15"]] },
    { type: "table", id: "second", x: 0.2, y: 3, w: 3, h: 1, rows: [["South", "20"]] },
    { type: "chart", kind: "groupedBar", renderMode: "native", id: "sales", x: 4, y: 1, w: 5, h: 4,
      data: [{ label: "A", series: { east: 12, west: -487 } }, { label: "B", series: { east: 8, west: 9 } }] }
  ] }]);
  const report = await auditStructureFidelity(fixture);
  expect(report.tables.map(t => t.passed)).toEqual([true, true]);
  expect(report.chartData[0].passed).toBe(true);

  const { workbookPath } = report.chartData[0];
  const { zip, pptxPath } = fixture;
  const book = await JSZip.loadAsync(await zip.file(workbookPath).async("nodebuffer"));
  const sheet = "xl/worksheets/sheet1.xml", slide = "ppt/slides/slide1.xml";
  book.file(sheet, (await book.file(sheet).async("string")).replace(">-487<", ">487<"));
  zip.file(workbookPath, await book.generateAsync({ type: "nodebuffer" }));
  zip.file(slide, (await zip.file(slide).async("string")).replace(">South<", ">North<"));
  await writeFile(pptxPath, await zip.generateAsync({ type: "nodebuffer" }));
  const bad = await auditStructureFidelity(fixture);
  expect(bad.tables.map(t => t.errors)).toEqual([[], ["cell-text"]]);
  expect(bad.chartData[0].errors).toEqual(["workbook-values"]);
  expect(bad.summary.blocked).toBe(true);
});

it("combines object patches before grouping and keeps similar names and other slides independent", async () => {
  const gradient = { type: "linear", angle: 45, stops: [
    { position: 0, color: "#112233" }, { position: 100, color: "#334455" }
  ] };
  const box = { x: 0.2, y: 0.2, w: 4, h: 1 };
  const elements = [
    { ...box, type: "shape", shape: "roundRect", id: "cardX1" },
    { ...box, type: "shape", shape: "roundRect", id: "card.1", style: { gradient, borderRadius: 16 } },
    { ...box, type: "text", id: "title", text: "ALPHA", runs: [{ text: "AL" }, { text: "PHA" }],
      style: { fontSize: 14, smallCaps: true, textDirection: "vertical", rtl: true,
        firstLineIndent: 0.15, textStroke: { width: 1.5, color: "#CC2244" } } },
    { ...box, type: "line", id: "edge", connector: { route: "orthogonal" } },
    { ...box, type: "shape", shape: "rect", id: "curve", customGeometry: [
      { kind: "move", points: [{ x: 0.0000025, y: 0.0000035 }] },
      { kind: "line", points: [{ x: -0.0000025, y: -0.0000035 }] },
      { kind: "close", points: [] }
    ] },
    { ...box, type: "group", id: "group", children: ["card.1", "title", "edge", "curve"] }
  ];
  const { zip } = await render([
    { id: "one", elements, background: { type: "gradient", gradient } },
    { id: "two", elements: [{ ...box, id: "card.1", type: "shape", shape: "rect" }] }
  ]);
  const xml = await zip.file("ppt/slides/slide1.xml").async("string");
  const [before, group] = xml.split("<p:grpSp>");
  expect(before).toContain("<p:bg><p:bgPr><a:gradFill");
  expect(before).toContain('name="cardX1"');
  expect(before.slice(before.indexOf("<p:spTree>"))).not.toMatch(/<a:gradFill|name="adj"/);
  expect(group).toContain('name="adj" fmla="val 16667"');
  expect(group).toContain("<a:gradFill");
  expect(group).toContain("<p:cxnSp>");
  expect(group).toContain('<a:moveTo><a:pt x="2" y="4"/></a:moveTo>');
  expect(group).toContain('<a:lnTo><a:pt x="-2" y="-4"/></a:lnTo>');
  expect(group).toContain('vert="vert"');
  expect(group).toContain('indent="137160" rtl="1"');
  expect(group.match(/<a:pPr\b/g)).toHaveLength(1);
  expect(group.match(/<a:rPr cap="small"/g)).toHaveLength(2);
  expect(group.slice(0, group.indexOf("</p:txBody>")).match(/<a:ln w="19050"/g)).toHaveLength(2);
  expect(await zip.file("ppt/slides/slide2.xml").async("string")).not.toMatch(/<a:gradFill|<p:grpSp>/);
});

it("rejects invalid custom paths without injecting untrusted markup", async () => {
  const shape = { type: "shape", id: "curve", x: 1, y: 1, w: 1, h: 1, shape: "rect" };
  for (const command of [{ kind: "__proto__", points: [] }, { kind: "move", points: [{ x: '"', y: 0 }] }]) {
    await expect(render([{ id: "s", elements: [{ ...shape, customGeometry: [command] }] }]))
      .rejects.toThrow("invalid custom path");
  }
});
