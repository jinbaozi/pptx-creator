import { expect, it } from "vitest";
import { suppressDuplicateNestedTextElements, applyAutomaticRepairs } from "../scripts/convert.mjs";
import { htmlSnapshot } from "../scripts/parsers/html/slide-ir.mjs";
import { projectPptx } from "../scripts/renderers/pptx/project.mjs";
import { snapshot } from "../scripts/core/ir/snapshot.mjs";

const size = { width: 13.333, height: 7.5 };
const sha256 = "b".repeat(64);
const input = elements => ({ deck: { size, title: "Data" }, slides: [{ id: "s1", elements, notes: "Original notes" }] });
const options = (elements = []) => ({ measurements: { viewport: { width: 1280, height: 720 }, sourceSha256: sha256, elements } });
const box = { x: 1, y: 1, w: 2, h: 0.75 };
const text = { ...box, id: "收入", type: "text", text: "Revenue 42", style: { fontFamily: "Unavailable", fontSize: 15 } };
const shape = { ...box, id: "panel", type: "shape", shape: "roundRect" };

it("uses the snapshot for new text, subpixel edges, notes and repair lineage", () => {
  const px = { x: 96.03125, y: 96, w: 192.015625, h: 72 };
  const opts = options([{ ...box, slideIndex: 0, id: text.id, px, paintOrder: 8, style: { zIndex: -1 } }]);
  const source = input([text]);
  const doc = htmlSnapshot(source, opts);
  expect(doc.ir.phase).toBe("draft");
  expect(doc.missing).toHaveLength(1);
  expect(doc.ir.slides[0].nodes[0].evidence).toMatchObject({ observedBox: px, zIndex: -1, paintOrder: 8 });
  const ir = structuredClone(doc.ir);
  const node = ir.slides[0].nodes[0];
  node.content.paragraphs[0].runs[0].text = "Revenue 45";
  ir.slides[0].notes = "Revised";
  const projected = projectPptx({ ...doc, ...snapshot(ir) }, source);
  expect(projected.slides[0].notes).toBe("Revised");
  const e = projected.slides[0].elements[0];
  expect(e.text).toBe("Revenue 45");
  expect(Math.round(e.x * 914400)).toBe(Math.round(px.x * 9525));
  expect(Math.round((e.x + e.w) * 914400)).toBe(Math.round((px.x + px.w) * 9525));
  e.h = 0.9;
  const repaired = htmlSnapshot(projected, { ...opts, parent: doc });
  expect(repaired.ir.meta).toMatchObject({ parentSha256: doc.sha256, revision: 1 });
  expect(repaired.ir.slides[0].nodes[0].placement.box.h).toBeCloseTo(86.4);
  expect(doc.ir.slides[0].nodes[0].placement.box.h).toBe(72);
});

it("keeps the group origin local and restores reverse and horizontal line endpoints", () => {
  const line = { ...box, type: "line", x: 2, y: 1.25, w: -1, h: 0, id: "rule", style: { width: 2 } };
  const source = input([{ ...box, id: "g", type: "group", children: ["panel", "rule"] }, shape, line]);
  const doc = htmlSnapshot(source, options());
  const [group] = doc.ir.slides[0].nodes;
  expect(group.content.children[0].placement.box).toMatchObject({ x: 0, y: 0 });
  const elements = projectPptx(doc, source).slides[0].elements;
  expect(elements.map(e => e.id)).toEqual(["g", "panel", "rule"]);
  expect(elements[2].w).toBeLessThan(0);
  expect(elements[2].h).toBe(0);
  expect(elements[2].y).toBeCloseTo(1.25, 6);
});

it("maps rotation, clip, native gradient and custom path without a bitmap", () => {
  const customGeometry = [{ kind: "move", points: [{ x: 0, y: 0 }] },
    { kind: "quadratic", points: [{ x: 1, y: 0 }, { x: 1, y: 1 }] }, { kind: "close", points: [] }];
  const gradient = { type: "linear", angle: 315, stops: [{ position: 0, color: "#445566" }, { position: 100, color: "#123456" }] };
  const source = input([{ ...shape, customGeometry, style: { gradient }, rotate: 20 }]);
  const doc = htmlSnapshot(source, options([{ id: shape.id, slideIndex: 0, style: { overflowX: "hidden", overflowY: "hidden" } }]));
  expect(doc.ir.slides[0].nodes[0]).toMatchObject({ clip: { type: "rect" }, fills: [{ angleDeg: 45 }],
    content: { kind: "vector" }, output: { mode: "native" } });
  const [v] = projectPptx(doc, source).slides[0].elements;
  expect(v.rotate).toBeCloseTo(20);
  expect(v.style.gradient.angle).toBe(315);
  expect(v.customGeometry).toEqual(customGeometry);
});

it("binds localized media to the ledger and rejects missing or whole-page fallback evidence", () => {
  const src = "assets/local.png";
  const source = input([{ ...box, id: "patch", src, type: "cropped-asset" }]);
  const opts = { ...options(), fallbacks: [{ componentId: "patch", path: src, sha256, reason: "filter: blur", dpi: 288 }] };
  expect(() => htmlSnapshot(source, options())).toThrow("Missing localized HTML media");
  const candidate = htmlSnapshot(source, opts);
  expect(candidate.ir.slides[0].nodes[0].output).toMatchObject({ mode: "local-raster", fallback: { dpi: 288 } });
  source.slides[0].elements[0] = { ...source.slides[0].elements[0], x: 0, y: 0, w: size.width, h: size.height };
  expect(() => htmlSnapshot(source, opts)).toThrow("whole slide");
});

it("keeps a CSS gap, applies bounded repairs to all text siblings and refuses mixed or ambiguous groups", () => {
  const parent = { ...text, id: "p", text: "Q3 营收" };
  const entries = ["Q3", "营收"].map((value, i) => ({
    ...text, id: "html-001-00" + i, x: 1 + i, w: 0.5, text: value
  }));
  const source = input([parent, ...entries]);
  const measured = [{ ...parent, style: { display: "flex" } },
    ...entries.map(e => ({ ...e, semantics: { semanticParentId: "p" }, px: { x: e.x * 96, w: 48 } }))];
  const m = { elements: measured.map(e => ({ ...e, kind: "text", slideIndex: 0 })) };
  expect(suppressDuplicateNestedTextElements(source, m)).toEqual([]);
  expect(source.slides[0].elements[0].type).toBe("group");
  const registration = { dx: 1, dy: -1, residualRatio: 0.2 };
  const repair = () => applyAutomaticRepairs(source, [], [{ id: "p", slideIndex: 0, passed: false, registration }]);
  const fixed = repair();
  expect(fixed.repairs).toHaveLength(1);
  for (const [i, e] of fixed.manifest.slides[0].elements.entries()) {
    expect(e.x - source.slides[0].elements[i].x).toBeCloseTo(1 / 96);
    expect(e.y - source.slides[0].elements[i].y).toBeCloseTo(-1 / 96);
  }
  registration.dx = 3;
  expect(repair().repairs).toEqual([]);
  registration.dx = 1;
  registration.residualRatio = 0.8;
  expect(repair().repairs).toEqual([]);
  registration.residualRatio = 0.2;
  entries[0].type = "shape";
  expect(repair().repairs).toEqual([]);
});

it("projects normalized image crops, retaining offsets outside the image in the Office binding", () => {
  const src = "assets/plot.png";
  const opts = { ...options(), localizedAssets: [{ path: src, sha256 }] };
  opts.measurements.source = "/tmp/fixture/deck.html";
  const sizing = { type: "crop", sourceW: 4, sourceH: 0.75, x: 1, y: 0, w: 2, h: 0.75 };
  const source = input([{ ...box, id: "plot", type: "image", src, sizing }]);
  const doc = htmlSnapshot(source, opts);
  expect(doc.ir.sources.html.locator).toBe("deck.html");
  const ir = structuredClone(doc.ir);
  const image = ir.slides[0].nodes[0].content;
  expect(image.crop).toEqual({ x: 0.25, y: 0, w: 0.5, h: 1 });
  image.crop.x = 0.5;
  const projected = projectPptx({ ...doc, ...snapshot(ir) }, source);
  const [item] = projected.slides[0].elements;
  expect(item.sizing.x / item.sizing.sourceW).toBeCloseTo(0.5);
  expect(item.sizing.w).toBe(item.w);
  sizing.x = -0.125;
  const padded = htmlSnapshot(source, opts);
  expect(padded.ir.slides[0].nodes[0].content.crop).toBeUndefined();
  expect(projectPptx(padded, source).slides[0].elements[0].sizing.x).toBe(-0.125);
});
