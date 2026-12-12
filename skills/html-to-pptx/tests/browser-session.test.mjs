import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { inspectHtmlFile, measureHtmlFile } from "../scripts/measure-html.mjs";
import { launchHtmlBrowser, withSettledHtmlPage } from "../scripts/lib/html-layout-audit.mjs";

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
    <p data-pptx-id="detail" data-pptx-kind="text" style="width:100px;font:18px/1.4 Arial">Sales grew by 8 percent</p>
  </section>`, async input => {
    const result = await measureHtmlFile(input);
    const [title, multiline, unreliable, detail] = result.elements;
    expect(title.renderedLines).toEqual(["May sales grew", "8%"]);
    expect(title.semantics.firstBaselinePt).toBeGreaterThan(0);
    expect(multiline.renderedLineCount).toBeGreaterThan(1);
    expect(multiline.semantics.firstBaselinePt).toBeCloseTo(title.semantics.firstBaselinePt, 1);
    expect(unreliable.semantics.firstBaselinePt).toBeUndefined();
    expect(detail.renderedLineCount).toBeGreaterThan(1);
    expect(detail.semantics.firstBaselinePt).toBeGreaterThan(0);
  }));

async function sharedBrowser(run) {
  const browser = await launchHtmlBrowser();
  try {
    await run(browser);
    expect(browser.contexts()).toHaveLength(0);
    expect(browser.isConnected()).toBe(true);
  } finally {
    await browser.close();
  }
}

browserIt("isolates viewports, storage and timeouts while sharing only Chromium", () =>
  fixture(`<script>document.title = 'executed'</script><p>Test</p>`, input => sharedBrowser(async browser => {
    await withSettledHtmlPage(input, { browser, deviceScaleFactor: 3 }, async page => {
      expect(await page.title()).not.toBe("executed");
      expect(await page.evaluate(() => {
        localStorage.setItem("desktop", "1");
        return devicePixelRatio;
      })).toBe(3);
    });
    await expect(withSettledHtmlPage(input, { browser, totalTimeoutMs: 300 }, () =>
      new Promise(() => {}))).rejects.toThrow(/timeout/i);
    expect(browser.contexts()).toHaveLength(0);
    const mobile = await withSettledHtmlPage(input, { browser, viewportWidth: 390 }, page =>
      page.evaluate(() => [innerWidth, devicePixelRatio, localStorage.getItem("desktop")]));
    expect(mobile).toEqual([390, 1, null]);
  })));

const pages = ["First", "Second", "Third"].map((title, i) => `
  <section class="pptx-slide" data-notes="note-${i}">
    <h1 id="title-${i}" data-pptx-kind="text">${title}</h1>
    <div id="shape-${i}" data-pptx-kind="shape" style="position:absolute;top:170px;width:500px;height:100px;background:red;border-radius:14px"></div>
  </section>`).join("");

browserIt("batches a static stack and keeps activation-dependent pages and evidence isolated", () =>
  fixture(pages, (input, root) => sharedBrowser(async browser => {
    let sessions = 0;
    const tracked = {
      async newContext(options) {
        const context = await browser.newContext(options);
        const openSession = context.newCDPSession.bind(context);
        context.newCDPSession = page => { sessions++; return openSession(page); };
        return context;
      }
    };
    const inspect = async name => {
      const outputDir = join(root, name);
      const { htmlLayout, measurements } = await inspectHtmlFile(input, {
        browser: tracked, outputDir, replica: true, profile: "replica"
      });
      const images = await Promise.all(htmlLayout.slides.map(s => readFile(join(outputDir, s.screenshot))));
      expect(htmlLayout.summary).toMatchObject({ slideCount: 3, criticalCount: 0 });
      expect(measurements.sourceNotes.map(note => note.text)).toEqual(["note-0", "note-1", "note-2"]);
      for (const index of [0, 1, 2]) {
        const [title, shape] = measurements.elements.filter(e => e.slideIndex === index);
        expect(shape.paintOrder).toBeGreaterThan(title.paintOrder);
      }
      return { images, elements: measurements.elements.map(({ paintOrder, ...e }) => e),
        content: measurements.sourceContent, objects: measurements.sourceObjects };
    };
    const batch = await inspect("batch");
    expect(sessions).toBe(1);
    const source = await readFile(input, "utf8");
    await writeFile(input, source + `<style>
      .pptx-slide:not(:first-of-type) {display:none}
      .pptx-slide[data-pptx-audit-visible] {display:block}
    </style>`);
    const isolated = await inspect("isolated");
    expect(sessions).toBe(4);
    expect(isolated).toEqual(batch);
  })));

browserIt("preserves duplicate-ID checks and measurement fallback when CDP is unavailable", () =>
  fixture(pages.replace("title-2", "title-0"), input => sharedBrowser(async browser => {
    const unavailable = {
      async newContext(options) {
        const context = await browser.newContext(options);
        context.newCDPSession = () => { throw new Error("restricted"); };
        return context;
      }
    };
    const { htmlLayout, measurements } = await inspectHtmlFile(input, { browser: unavailable, screenshots: false });
    expect(htmlLayout.checks.filter(c => c.kind === "duplicate-id")).toHaveLength(2);
    expect(htmlLayout.summary.blocked).toBe(true);
    expect(measurements.sourceContent.map(c => c.text)).toEqual(["First", "Second", "Third"]);
    expect(measurements.elements.every(e => e.paintOrder === undefined)).toBe(true);
  })));
