import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import JSZip from "jszip";
import { it, expect } from "vitest";
import { createFontMetricsCatalog } from "../scripts/lib/font-preflight.mjs";
import { materializeTextFonts, measuredTextLines, measureTextElement } from "../scripts/lib/text-fit.mjs";
import { runConversion } from "../scripts/convert.mjs";

it("aligns missing inline spaces while keeping a measured hard break exactly once", () => {
  const element = {
    type: "text", text: "Q3 同比 20%", runs: [{ text: "Q3" }, { text: "同比" }, { text: "\n" }, { text: "20%" }],
    lineBreakOffsets: [5], style: { fontFamily: "Arial" }
  };
  const { manifest } = materializeTextFonts({ slides: [{ elements: [element] }] });
  const aligned = manifest.slides[0].elements[0];
  expect(aligned.text).toBe("Q3 同比\n20%");
  expect(measuredTextLines(aligned).map(line => line.map(r => r.text).join(""))).toEqual(["Q3 同比", "20%"]);
  expect(element.text).toBe("Q3 同比 20%");
});

it("measures each face and size, keeping measured wraps and reusing advances per collection face", async () => {
  const calls = [];
  const fonts = ["Latin", "Han"].map((familyName, index) => ({
    familyName, unitsPerEm: 1000,
    layout(text) {
      calls.push([familyName, text]);
      return { positions: [{ xAdvance: index ? 1000 : 500 }] };
    }
  }));
  const catalog = await createFontMetricsCatalog({
    files: ["test.ttc"], loadFontkit: async () => ({ openSync: () => ({ fonts }) })
  });
  const element = { type: "text", x: 0, y: 0, w: 26 / 72, h: 1, maxLines: 1,
    text: "3天", style: { fontFamily: "Han", fontSize: 20, margin: 0 },
    runs: [{ text: "3", fontFamily: "Latin", fontSize: 12 }, { text: "天", fontFamily: "Han" }] };
  const fit = input => measureTextElement(input, { measureText: catalog.measureText });
  expect(fit(element).lineCount).toBe(1);
  expect(fit({ ...element, lineBreakOffsets: [1] })).toMatchObject({ lineCount: 2, status: "content-reflow-required" });
  expect(catalog.measureText("3", 20, { fontFamily: "Latin" })).toBe(10);
  expect(catalog.measureText("3", 20, { fontFamily: "Han" })).toBe(20);
  expect(calls).toEqual([["Latin", "3"], ["Han", "天"], ["Han", "3"]]);
  expect(fit({ ...element, w: 25 / 72 }).lineCount).toBeGreaterThan(1);
});

it("includes final CSS letter spacing for a measured timeline label without stretching its box", () => {
  const text = "冻结范围", style = { fontSize: 22.5, charSpacing: -0.45, margin: 0 };
  const options = { measureText: (value, size) => [...value].length * size };
  const label = { text, style, renderedLines: [text], runs: [{ text }], w: 117.609375 / 96, h: 44 / 96, maxLines: 1 };
  expect(measureTextElement(label, options).lineCount).toBe(1);
  expect(measureTextElement({ ...label, w: 117 / 96 }, options).lineCount).toBe(2);
});

it.runIf(process.env.PLAYWRIGHT_RUN === "1")("writes measured lines, run sizes and weight overrides as editable paragraphs", async () => {
  const root = await mkdtemp(join(tmpdir(), "pptx-text-"));
  try {
    const path = join(root, "input.html");
    await writeFile(path, `<!doctype html><html lang="zh-CN"><meta charset="UTF-8">
      <style>body{margin:0}.pptx-slide{width:1280px;height:720px;background:white;position:relative}
      p{position:absolute;top:64px;left:64px;margin:0;width:1000px;height:160px;font:bold 32px/1.5 Arial,sans-serif}</style>
      <section data-slide-id="one" class="pptx-slide">
      <p data-pptx-kind="text" id="sample"><span>Q3</span> <span style="font:normal 24px Arial">同比</span><br>增长 20%</p>
      <p data-pptx-kind="text" id="label" style="top:260px;width:max-content;letter-spacing:-0.6px">冻结范围</p>
      <p data-pptx-kind="text" id="visible" style="top:440px">完成验收</p>
      </section></html>`);
    const output = join(root, "out");
    await runConversion(path, output, { maxRepairAttempts: 0 });
    const zip = await JSZip.loadAsync(await readFile(join(output, "final.pptx")));
    const xml = await zip.file("ppt/slides/slide1.xml").async("string");
    const shapes = xml.match(/<p:sp>[\s\S]*?<\/p:sp>/g);
    const shape = name => shapes.find(s => s.includes('name="' + name + '"'));
    expect(shape("label")).toContain('wrap="none"');
    expect(shape("visible")).toContain('wrap="none"');
    expect(shape("sample")).toContain('wrap="square"');
    const paragraphs = shape("sample").match(/<a:p>[\s\S]*?<\/a:p>/g);
    expect(paragraphs).toHaveLength(2);
    expect(paragraphs.map(p => [...p.matchAll(/<a:t>(.*?)<\/a:t>/g)].map(m => m[1]).join(""))).toEqual(["Q3 同比", "增长 20%"]);
    expect(paragraphs[0]).toMatch(/<a:rPr [^>]*sz="2400"[^>]*b="1"/);
    const ordinary = paragraphs[0].match(/<a:r>[\s\S]*?<\/a:r>/g).find(run => run.includes("同比"));
    expect(ordinary).toContain('sz="1800"');
    expect(ordinary).not.toContain('b="1"');
    expect(paragraphs[0]).not.toContain('<a:spcPts val="3600"');
    expect(paragraphs[1]).toContain('<a:spcPts val="3600"');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 90000);
