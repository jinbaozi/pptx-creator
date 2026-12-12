import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { snapshot } from "../../skills/text-to-html/scripts/core/ir/snapshot.mjs";
import { repairText } from "../../skills/text-to-html/scripts/core/ir/repair.mjs";
import { digest } from "../../skills/text-to-html/scripts/core/ir/value.mjs";

const root = new URL("../rfc/0001-slide-ir/", import.meta.url);
const load = name => JSON.parse(readFileSync(new URL("examples/" + name + ".json", root)));
const line = end => ({ start: 0, end, baselinePx: 23, ink: { x: 0, y: 0, w: 394, h: 27 } });

it("runs the RFC positive, adversarial and budget checks against the shipped core", () => {
  execFileSync(process.execPath, [fileURLToPath(new URL("verify.mjs", root))]);
});

it("binds a detached frozen document to a deterministic hash and guards export", () => {
  const ir = load("text");
  const base = snapshot(ir);
  ir.slides[0].nodes.pop();
  expect(base.ir.slides[0].nodes).toHaveLength(2);
  expect(() => base.ir.slides[0].nodes.pop()).toThrow();
  expect(snapshot(JSON.stringify(base.ir)).sha256).toBe(base.sha256);
  expect(() => snapshot(base.ir, { resolved: true })).toThrow(/draft/);
});

it.each([
  ["text", "lineage", d => d.meta.revision++],
  ["text", "grid", d => d.canvas.grid.margin.top = 800],
  ["text", "grid", (_, n) => n[0].placement.grid.rows = 100],
  ["html", "duplicate ID", (_, n) => n[1].content.children[0].id = "s1"],
  ["html", "gradient", (_, n) => n[1].content.children[0].fills[0].stops.reverse()],
  ["html", "transform", (_, n) => n[1].transform = { matrix: [1, 2, 2, 4, 0, 0] }],
  ["html", "arc", (_, n) => n[1].content.children[2].content.geometry.commands.push({ op: "A", args: [1, 1, 0, 2, 0, 1, 1] })],
  ["html", "table gap", (_, n) => n[2].content.cells.pop()],
  ["html", "series xValues", (_, n) => n[3].content.chartType = "scatter"],
  ["html", "style", (_, n) => n[2].content.cells[0].paragraphs[0].runs[0].styleRef = "absent"],
  ["image", "asset lineage", d => d.assets.crop.derivedFrom = "crop"],
  ["image", "asset path collision", d => d.assets.alias = { ...d.assets.crop, path: "Assets/Fragment.PNG" }],
  ["image", "source", (_, n) => n[0].content.paragraphs[0].runs[0].sourceRef = "absent"],
  ["image", "fragment", (_, n) => n[1].output = { mode: "native" }],
  ["image", "whole slide", (_, n) => Object.assign(n[1].placement.box, { w: 1280, h: 720 })],
  ["image", "anchor", (_, n) => delete n[0].anchor]
])("rejects %s invalid %s", (name, reason, mutate) => {
  const ir = load(name);
  mutate(ir, ir.slides[0].nodes);
  expect(() => snapshot(ir)).toThrow(new RegExp(reason));
});

it("line ranges must cover code points without splitting grapheme clusters", () => {
  const ir = load("html");
  const p = ir.slides[0].nodes[0].content.paragraphs[0];
  p.runs[0].text = "e\u0301𠮷";
  p.lines = [line(1), { ...line(3), start: 1 }];
  expect(() => snapshot(ir)).toThrow(/line coverage/);
  p.lines = [line(2), { ...line(3), start: 2 }];
  expect(snapshot(ir).sha256).toBe(digest(ir));
});

function transaction() {
  const ir = load("image");
  const nodes = ir.slides[0].nodes;
  nodes[0].placement.box.w = 394;
  nodes.push({ ...structuredClone(nodes[0]), id: "other" });
  ir.assets.report = { ...ir.assets.crop, path: "assets/qa.json", mime: "application/json" };
  ir.meta.reviewRef = "report";
  const base = snapshot(ir);
  const edits = [
    { id: "caption", field: "width", expected: 394, value: 556 },
    { id: "caption", field: "sizePx", expected: 22, value: 25.08 }
  ];
  const request = { baseHash: base.sha256, evidenceRef: "report", edits };
  const limits = { width: [394, 600], sizePx: [20, 26] };
  const measure = (layout, ids, invalidated) => {
    expect(ids).toEqual(["caption"]);
    expect(invalidated).toContain("ownership");
    const p = layout.ir.slides[0].nodes[0].content.paragraphs[0];
    expect(p.lines).toBeUndefined();
    expect(layout.ir.theme.styles[p.runs[0].styleRef].sizePx).toBe(25.08);
    return { caption: [[line([...p.runs[0].text].length)]] };
  };
  return { base, request, options: { limits, measure } };
}

it("revises layout and font together, keeping source evidence and other users of the style", async () => {
  const { base, request, options } = transaction();
  const { candidate } = await repairText(base, request, options);
  const { ir } = candidate;
  expect(ir.meta).toMatchObject({ revision: 1, parentSha256: base.sha256 });
  expect(ir.meta.reviewRef).toBeUndefined();
  const [caption, , other] = ir.slides[0].nodes;
  expect(caption.placement.box).toMatchObject({ x: 104, w: 556 });
  expect(caption.evidence.observedBox).toMatchObject({ x: 104, w: 394 });
  const paragraph = caption.content.paragraphs[0];
  expect(paragraph.lines).toHaveLength(1);
  expect(ir.theme.styles[paragraph.runs[0].styleRef].sizePx * 0.75).toBeCloseTo(18.81);
  expect(other.content.paragraphs[0].runs[0].styleRef).toBe("body");
  expect(ir.theme.styles.body.sizePx).toBe(22);
  expect(base.ir.slides[0].nodes[0].placement.box.w).toBe(394);
  request.edits.reverse();
  expect((await repairText(base, request, options)).candidate.sha256).toBe(candidate.sha256);
  await expect(repairText(candidate, request, options)).rejects.toThrow(/stale base/);
});

it.each([
  ["stale width", r => r.edits[0].expected++],
  ["stale style", r => r.edits[1].expected++],
  ["repair limits", r => r.edits[1].value = 99],
  ["conflicting edits", r => r.edits.push(r.edits[0])],
  ["repair target", r => r.edits[0].field = "text"],
  ["measurement evidence", r => r.evidenceRef = "missing"],
  ["missing measurements", (_, o) => o.measure = () => ({})],
  ["line coverage", (_, o) => o.measure = () => ({ caption: [[line(1)]] })],
  ["font lookup", (_, o) => o.measure = async () => { throw Error("font lookup"); }]
])("leaves the previous revision intact on %s", async (reason, mutate) => {
  const { base, request, options } = transaction();
  mutate(request, options);
  await expect(repairText(base, request, options)).rejects.toThrow(new RegExp(reason));
  expect(digest(base.ir)).toBe(base.sha256);
  expect(base.ir.meta.revision).toBe(0);
});

it("scans rich text, nested groups, separate table cells and chart labels in the shipped IR", async () => {
  const { textPages } = await import("../../skills/text-to-html/scripts/core/writing-styles/blocks.mjs");
  const { lintPages } = await import("../../skills/text-to-html/scripts/core/writing-styles/lint.mjs");
  const ir = load("html");
  const [heading, group, table, chart] = ir.slides[0].nodes;
  group.content.children.push({ ...structuredClone(heading), id: "nested" });
  group.content.children.at(-1).content.paragraphs[0].runs = [
    { text: "赋", styleRef: "title" }, { text: "能", styleRef: "body" }
  ];
  table.content.cells[1].paragraphs[0].runs[0].text = "全";
  table.content.cells[2].paragraphs[0].runs[0].text = "景";
  chart.content.yAxis = { title: "闭环" };
  ir.slides[0].notes = "抓手";
  const result = lintPages(textPages(ir), { style: "engineering-spec" });
  expect(result.issues.map(i => i.object)).toEqual(["nested", "bar"]);
  expect(result.issues[0].ranges.map(r => r.path)).toEqual([
    "/slides/0/nodes/1/content/children/3/content/paragraphs/0/runs/0/text",
    "/slides/0/nodes/1/content/children/3/content/paragraphs/0/runs/1/text"
  ]);
});
