import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { measureHtmlFile } from "../scripts/measure-html.mjs";

const browserIt = process.env.PLAYWRIGHT_RUN === "1" ? it : it.skip;

async function fixture(body, callback) {
  const root = await mkdtemp(join(tmpdir(), "pptx-browser-"));
  try {
    const input = join(root, "index.html");
    await writeFile(input, `<!doctype html><style>
      body { margin: 0 }
      .pptx-slide { width: 1280px; height: 720px; overflow: hidden; position: relative; }
      h1 { margin: 0; font: 32px/1.4 Arial }
    </style>${body}`);
    return await callback(input, root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

browserIt("retains the first baseline and logical order across mixed line heights", () =>
  fixture(`<section class="pptx-slide">
    <h1 data-pptx-id="title" data-pptx-kind="text"><span>May</span> <span style="font-size:18px">sales</span> grew<br>8%</h1>
    <h1 data-pptx-id="multiline" data-pptx-kind="text" style="width:95px">July sales fell</h1>
    <h1 data-pptx-id="unreliable" data-pptx-kind="text"><sup>1</sup>Note</h1>
  </section>`, async input => {
    const result = await measureHtmlFile(input);
    const [title, multiline, unreliable] = result.elements;
    expect(title.renderedLines).toEqual(["May sales grew", "8%"]);
    expect(title.semantics.firstBaselinePt).toBeGreaterThan(0);
    expect(multiline.renderedLineCount).toBeGreaterThan(1);
    expect(multiline.semantics.firstBaselinePt).toBeCloseTo(title.semantics.firstBaselinePt, 1);
    expect(unreliable.semantics.firstBaselinePt).toBeUndefined();
  }));
