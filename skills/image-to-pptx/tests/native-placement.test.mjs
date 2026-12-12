import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import JSZip from "jszip";
import { renderPptx } from "../scripts/render_pptx.mjs";

async function renderSlide(t, objects, project) {
  const dir = await mkdtemp(join(tmpdir(), "image-ink-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = join(dir, "analysis.json"), out = join(dir, "deck.pptx");
  const analysis = {
    version: "1.0.0", kind: "image-reconstruction-analysis",
    deck: { size: { widthPx: 960, heightPx: 540, widthIn: 10, heightIn: 5.625 } },
    slides: [{ id: "page", objects, reconstructionPlan: { selectedObjectRefs: objects.map(o => o.id) } }]
  };
  await writeFile(input, JSON.stringify(analysis));
  await renderPptx(input, out, null, dir, project?.(analysis));
  const zip = await JSZip.loadAsync(await readFile(out));
  return zip.file("ppt/slides/slide1.xml").async("string");
}

test("native OCR placement accounts for ink bearings and preserves explicit lines", async (t) => {
  function line(id, x, align = "left", lines = ["Data"]) {
    const renderBox = { x, y: 40, w: 120, h: 60 };
    return { id, type: "text", text: lines.join(" "), pixelBox: renderBox, renderBox,
      metadata: { inkOriginOffsetPx: 2 },
      style: { fontSizePt: 18, lineSpacingPt: 22.5, wrap: true, valign: "top", align },
      fontSolver: { layout: { renderedLineCount: lines.length, lineBreaks: lines } } };
  }
  const objects = [line("body", 50), line("edge", 1), line("center", 100, "center"),
    line("multi", 40, "left", ["First", "Second"])];
  const pair = line("pair", 40, "left", ["AVENUE"]);
  pair.metadata.unKernedPairs = [0];
  const gaps = line("gaps", 40, "left", ["X Y Z"]);
  gaps.style.charSpacingPt = 0.5;
  gaps.metadata.wordSpacingPt = 4.25;
  objects.push(pair, gaps);
  const xml = await renderSlide(t, objects);
  const [body, edge, center, multi, pairXml, gapXml] = xml.match(/<p:sp>.*?<\/p:sp>/gs);
  assert.match(body, /<a:bodyPr[^>]*wrap="none"[^>]*anchor="t"/);
  assert.match(body, /<a:lnSpc><a:spcPts val="2250"/);
  const geometry = node => [Number(node.match(/<a:off x="(\d+)"/)[1]), Number(node.match(/<a:ext cx="(\d+)"/)[1])].map(emu => emu / 9525);
  assert.deepEqual(geometry(body), [48, 122]);
  assert.deepEqual(geometry(edge), [0, 121]);
  assert.deepEqual(geometry(center), [100, 120]);
  assert.deepEqual(geometry(multi), [40, 120]);
  const text = node => [...node.matchAll(/<a:t>(.*?)<\/a:t>/g)].map(m => m[1]).join("");
  assert.equal(text(pairXml), pair.text);
  assert.equal(text(gapXml), gaps.text);
  assert.deepEqual(pairXml.match(/spc="\d+"/g), ['spc="5"']);
  assert.deepEqual(gapXml.match(/spc="\d+"/g), ['spc="425"', 'spc="425"']);
  assert.doesNotMatch(multi, /wrap="none"/);
  assert.match(multi, /<a:t>First<\/a:t>.*<a:t>Second<\/a:t>/s);
});

test("measured outlines sit inside their bounds and separators use centered strokes", async (t) => {
  const pixelBox = { x: 24, y: 48, w: 120, h: 80 };
  const xml = await renderSlide(t, [
    { id: "bar", type: "shape", shape: "rect", pixelBox, fill: true, borderWidthPx: 0 },
    { id: "outline", type: "shape", shape: "rect", pixelBox, fill: false, borderWidthPx: 2 },
    { id: "rule", type: "connector", direction: "horizontal", widthPx: 4, pixelBox: { ...pixelBox, h: 4 } },
    { id: "tick", type: "connector", direction: "vertical", widthPx: 2, pixelBox: { ...pixelBox, w: 2 } },
    { id: "slope", type: "connector", pixelBox, widthPx: 1 }
  ]);
  const [bar, outline, rule, tick, slope] = xml.match(/<p:sp>.*?<\/p:sp>/gs);
  const geometry = node => [...node.matchAll(/(?:x|y|cx|cy)="(\d+)"/g)].map(m => Number(m[1]) / 9525);
  assert.doesNotMatch(bar, /<a:ln w=/);
  assert.deepEqual(geometry(outline), [25, 49, 118, 78]);
  assert.deepEqual(geometry(rule), [24, 50, 120, 0]);
  assert.match(rule, /<a:ln w="38100"/);
  assert.deepEqual(geometry(tick), [25, 48, 0, 80]);
  assert.match(tick, /<a:ln w="19050"/);
  assert.deepEqual(geometry(slope), [24, 48, 120, 80]);
});

test("native export reads corrected objects from the projected snapshot", async (t) => {
  const original = { id: "label", type: "text", pixelBox: { x: 24, y: 48, w: 120, h: 80 }, text: "Original" };
  const xml = await renderSlide(t, [original], analysis => {
    const candidate = structuredClone(analysis);
    candidate.slides[0].objects[0].text = "Corrected";
    return candidate;
  });
  assert.match(xml, /<a:t>Corrected<\/a:t>/);
  assert.doesNotMatch(xml, /Original/);
});
