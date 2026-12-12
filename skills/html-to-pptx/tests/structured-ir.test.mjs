import { expect, it } from "vitest";
import { snapshot } from "../scripts/core/ir/snapshot.mjs";
import { digest } from "../scripts/core/ir/value.mjs";
import { nativeChartSpec } from "../scripts/lib/chart-renderer.mjs";
import { projectStructured, structuredContent } from "../scripts/parsers/html/structured.mjs";

const px = inches => inches * 96;
const inch = pixels => pixels / 96;
const style = { families: ["Arial"], sizePx: 18, weight: 400, color: "#003355" };
const project = {
  inchX: inch, inchY: inch,
  projectParagraph(p, target) {
    target.text = p.runs.map(run => run.text).join("");
    target.runs = p.runs.map(({ text, styleRef }) => ({ text, fontWeight: styleRef === "bold" ? 700 : 400 }));
  }
};

function fixture(element, measurement) {
  const sources = { html: { type: "html", locator: "index.html", sha256: digest("fixture"), rights: "provided" } };
  const content = structuredContent(element, {
    sources, sourceRef: "html", id: "node1", pxX: px, pxY: px, measurement,
    paragraph(cell) {
      if (!cell.text) throw Error("empty cell must not generate a run");
      const runs = (cell.runs ?? [cell]).map(r => ({ text: r.text, styleRef: r.fontWeight === 700 ? "bold" : "regular" }));
      return { align: "left", lineHeightPx: 24, runs };
    }
  });
  const node = { id: "node1", role: element.type, sourceRefs: Object.keys(sources), content,
    placement: { box: { x: 0, y: 0, w: 240, h: 140 } } };
  return snapshot({
    version: "1.0.0-draft.1", phase: "draft", sources, assets: {}, faces: {},
    meta: { id: "deck", title: "test", language: "zh-CN", input: "html", revision: 0 },
    canvas: { width: 1280, height: 720, unit: "px",
      grid: { columns: 12, baseline: 8, gap: 0, margin: { top: 0, bottom: 0, left: 0, right: 0 } } },
    theme: { id: "html", colors: { ink: style.color }, spaces: {}, styles: { regular: style, bold: { ...style, weight: 700 } } },
    slides: [{ id: "page", nodes: [node] }]
  }).ir;
}

it("round-trips an editable table with merged rows, blank cells, rich text and precise track sizes", () => {
  const element = { type: "table", id: "progress", caption: "按项目", sections: [
    { type: "thead", rows: [
      { cells: [{ text: "项目", rowspan: 2 }, { text: "状态" }] },
      { cells: [{ text: "", style: { backgroundColor: "#F0F3F5", paddingLeft: 9, paddingRight: 9,
        paddingTop: 3, paddingBottom: 3, borderBottomColor: "#031F39", borderBottomWidth: 1.25 } }] }
    ] },
    { type: "tbody", rows: [{ cells: [{ text: "修复 2 个", colspan: 2, runs: [
      { text: "修复 " }, { text: "2 个", fontWeight: 700 }
    ] }] }] },
    { type: "tfoot", rows: [{ cells: [{ text: "完成", colspan: 2 }] }] }
  ], colW: [1, 1.5], rowH: [0.35, 0.4, 0.4, 0.4] };
  const measured = { table: { columnsPx: [120, 120], sections: [
    { rows: [{ cells: [{ px: { w: 96.125 } }, { px: { w: 143.875 } }] }] }
  ] } };
  const content = fixture(element, measured).slides[0].nodes[0].content;
  expect(content).toMatchObject({ repeatHeaders: 2, widthsPx: [96.125, 143.875], caption: "按项目" });
  expect(content.cells[2]).toMatchObject({ row: 1, column: 1, header: true, paragraphs: [],
    padding: { left: 12, right: 12, top: 4, bottom: 4 }, borders: { bottom: { widthPx: 1.25 } } });
  const target = structuredClone(element);
  target.sections[1].rows[0].cells[0] = { text: "stale" };
  projectStructured(content, target, project);
  expect(target.colW).toEqual(content.widthsPx.map(inch));
  expect(target.sections[1].rows[0].cells[0]).toMatchObject({ text: "修复 2 个", colspan: 2,
    runs: [{ text: "修复 " }, { text: "2 个", fontWeight: 700 }] });
  expect(target.rows).toEqual([["修复 2 个"], ["完成"]]);
  expect(target.headers).toEqual(["项目", "状态", ""]);
  expect(target.richRows[3].section).toBe("tfoot");
});

it("rejects an overlapping colspan and an unbounded grid before allocating its cells", () => {
  const el = { id: "t", type: "table", w: 3, h: 2, rows: [["A", { text: "B", rowspan: 2 }], [{ text: "C", colspan: 2 }]] };
  expect(() => fixture(el)).toThrow(/table overlap/);
  el.rows[1][0].colspan = 1e12;
  expect(() => fixture(el)).toThrow(/table size/);
});

it("projects native workbook rows from hashed source data without reordering series or losing signed values", () => {
  const el = { type: "chart", id: "Q3", renderMode: "native", kind: "groupedBar", style: {
    valAxisMinVal: -5, valAxisMaxVal: 10, valAxisMajorUnit: 5, showLegend: false, palette: ["#102030", "#405060"]
  }, data: [{ label: "周一", series: { 甲: 1, 乙: -2 } }, { label: "周二", series: { 乙: 7, 甲: 0 } }] };
  const ir = fixture(el);
  const content = ir.slides[0].nodes[0].content;
  expect(content.yAxis).toEqual({ min: -5, max: 10, majorStep: 5 });
  expect(ir.sources[content.sourceRef]).toMatchObject({ type: "data", locator: "index.html#Q3",
    sha256: digest({ categories: content.categories, series: content.series }) });
  const target = structuredClone(el);
  target.data[0].series.乙 = 0;
  target.style.valAxisMinVal = 1;
  projectStructured(content, target, project);
  expect(nativeChartSpec(target)).toEqual(nativeChartSpec(el));
  const tampered = structuredClone(ir);
  tampered.slides[0].nodes[0].content.series[0].values[0] = 8;
  expect(() => snapshot(tampered)).toThrow("chart digest");
});

it("keeps the original single-series representation and rejects missing data", () => {
  const el = { type: "chart", id: "Q", renderMode: "native", kind: "line", data: [{ label: "A", value: -1.5 }] };
  const content = fixture(el).slides[0].nodes[0].content;
  const target = structuredClone(el);
  target.data[0].value = 0;
  projectStructured(content, target, project);
  expect(target.data).toEqual(el.data);
  el.data[0].value = null;
  expect(() => fixture(el)).toThrow(/finite numeric/);
});
