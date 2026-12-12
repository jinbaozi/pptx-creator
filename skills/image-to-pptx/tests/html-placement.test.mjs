import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildHtmlPackage } from "../scripts/build_html_package.mjs";

test("HTML handoff preserves measured baselines, wide gaps, and trusted OCR breaks", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "image-html-placement-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  function line(z, text, metadata, lineBreaks = [text]) {
    const box = { x: 40, y: 80 * z, w: 320, h: 64 };
    return {
      id: "line-" + z, type: "text", text, confidence: 1, z, pixelBox: box, renderBox: box,
      style: { align: "left", valign: "top", fontSizePt: 20, lineSpacingPt: 25, lineHeightPt: 22 },
      metadata, fontSolver: { layout: { lineBreaks } }
    };
  }
  const objects = [
    line(1, "A & B", { inkOriginOffsetPx: 2 }),
    line(2, "W X Y", { wordSpacingPt: 5 }),
    line(3, "One two", {}, ["One", "two"]),
    line(4, "Corrected", {}, ["Replaced", "line"])
  ];
  const input = join(dir, "analysis.json"), qa = join(dir, "qa.json"), out = join(dir, "html");
  await writeFile(join(dir, "input.png"), "local evidence");
  await writeFile(input, JSON.stringify({
    version: "1.0.0", kind: "image-reconstruction-analysis",
    deck: { id: "deck", title: "Native export", size: { widthPx: 960, heightPx: 540 } },
    sources: [{ id: "src", label: "Source", normalizedPath: "input.png", sha256: "0".repeat(64) }],
    slides: [{ id: "slide", title: "Title", order: 1, sourceRef: "src", background: "#FFFFFF", objects }],
    designTokens: {}, degradations: []
  }));
  await writeFile(qa, JSON.stringify({ status: "passed" }));
  const { protocol } = await buildHtmlPackage(input, qa, out);
  const html = await readFile(join(out, "index.html"), "utf8");
  assert.match(html, /translate\(-2px,4px\)/);
  assert.match(html, /white-space:pre;/);
  assert.match(html, /A &amp; B<\/span>/);
  assert.match(html, /W  X  Y<\/span>/);
  assert.match(html, /One\ntwo<\/span>/);
  assert.match(html, /Corrected<\/span>/);
  assert.doesNotMatch(html, /Replaced/);
  const [first] = JSON.parse(await readFile(protocol, "utf8")).deck.slides[0].components;
  assert.deepEqual(first.box, { x: 38, y: 84, w: 320, h: 64, unit: "px" });
});
