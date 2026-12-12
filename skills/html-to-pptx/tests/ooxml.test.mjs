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
