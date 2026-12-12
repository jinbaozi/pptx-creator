import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import JSZip from "jszip";
import { parse } from "node-html-parser";
import { expect, it } from "vitest";
import { auditSourceContent } from "../scripts/lib/source-content-audit.mjs";

const marker = { kind: "horizontalBar", data: [{ label: "文字", value: -7 }] };
const sourceRoot = parse(`<div data-pptx-id="c" data-pptx-chart='${JSON.stringify(marker)}'></div>`);
const measurements = {
  elements: [{ slideIndex: 0, id: "c", x: 0, y: 0, w: 4, h: 1 }],
  sourceContent: [{ slideIndex: 0, ownerId: "cell", structuredOwnerId: "table", text: "文字" }]
};
const label = ["c__chart__point-文字__label", "文字"];
const value = ["c__chart__point-文字__value", "-7"];
const segment = ["c__chart__point-文字__segment", ""];
const table = ["table", "文字"];

async function audit(rows, source = measurements) {
  const dir = await mkdtemp(join(tmpdir(), "pptx-chart-ownership-"));
  try {
    const pptxPath = join(dir, "candidate.pptx");
    const zip = new JSZip();
    const shapes = rows.map(([id, text]) => `<p:sp><p:nvSpPr><p:cNvPr name="${id}"/></p:nvSpPr>
      <p:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp>`);
    zip.file("ppt/slides/slide1.xml", "<p:spTree>" + shapes.join("") + "</p:spTree>");
    await writeFile(pptxPath, await zip.generateAsync({ type: "nodebuffer" }));
    // Deliberately allow the projection and emitted PPTX to agree on a wrong value.
    const chart = { type: "chart", id: "c", ...marker,
      projectedChildren: rows.map(([id, text]) => ({ type: "text", id, text })) };
    const manifest = { slides: [{ id: "slide", elements: [chart] }] };
    const report = await auditSourceContent({ measurements: source, sourceRoot, manifest, pptxPath });
    return report.slides[0];
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

it("attributes identical chart and table labels to their own OOXML objects", async () => {
  const ok = await audit([label, segment, value, table]);
  expect(ok.passed).toBe(true);
  expect(ok.unmatchedOutput).toEqual([]);
  expect(ok.trace[0].targetIds).toEqual(["table"]);
  expect(ok.chartAudit[0]).toMatchObject({ id: "c", count: 3, passed: true });
  const missing = await audit([label, segment, value]);
  expect(missing.passed).toBe(false);
  expect(missing.trace[0].status).toBe("unrestored");
  const doubled = await audit([label, segment, value, table, ["other", "文字"]]);
  expect(doubled.passed).toBe(false);
  expect(doubled.duplicateOutput).toEqual([{ id: "other", text: "文字" }]);
});

it("blocks a dropped sign, renamed label, absent segment and duplicate child despite matching projections", async () => {
  for (const rows of [
    [label, segment, [value[0], "7"]],
    [[label[0], "表格"], segment, value],
    [label, value],
    [label, segment, value, value]
  ]) {
    const result = await audit([table, ...rows]);
    expect(result.passed).toBe(false);
    expect(result.chartAudit[0].passed).toBe(false);
  }
});

it("matches visible chart text once without borrowing from another source", async () => {
  const descendant = { slideIndex: 0, ownerId: "inline-label", structuredOwnerId: "c", text: "文字" };
  const source = { ...measurements, sourceContent: [descendant, ...measurements.sourceContent] };
  const ok = await audit([table, label, segment, value], source);
  expect(ok.passed).toBe(true);
  expect(ok.trace[0].targetIds).toEqual([label[0]]);
  source.sourceContent.push(descendant);
  expect((await audit([table, label, segment, value], source)).passed).toBe(false);
});
