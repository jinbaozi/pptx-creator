import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import JSZip from "jszip";
import { it, expect } from "vitest";
import { materializeTextFonts, measuredTextLines } from "../scripts/lib/text-fit.mjs";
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

it.runIf(process.env.PLAYWRIGHT_RUN === "1")("writes measured lines, run sizes and weight overrides as editable paragraphs", async () => {
  const root = await mkdtemp(join(tmpdir(), "pptx-text-"));
  try {
    const path = join(root, "input.html");
    await writeFile(path, `<!doctype html><html lang="zh-CN"><meta charset="UTF-8">
      <style>body{margin:0}.pptx-slide{width:1280px;height:720px;background:white;position:relative}
      p{position:absolute;top:64px;left:64px;margin:0;width:1000px;height:160px;font:bold 32px/1.5 Arial,sans-serif}</style>
      <section data-slide-id="one" class="pptx-slide">
      <p data-pptx-kind="text" id="sample"><span>Q3</span> <span style="font:normal 24px Arial">同比</span><br>增长 20%</p>
      </section></html>`);
    const output = join(root, "out");
    await runConversion(path, output, { maxRepairAttempts: 0 });
    const zip = await JSZip.loadAsync(await readFile(join(output, "final.pptx")));
    const xml = await zip.file("ppt/slides/slide1.xml").async("string");
    const paragraphs = xml.match(/<a:p>[\s\S]*?<\/a:p>/g);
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
