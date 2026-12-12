import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { parseIR } from "../core/ir/value.mjs";
import { lintPages } from "../core/writing-styles/lint.mjs";
import { textPages } from "../parsers/text/plan.mjs";
import { irPages } from "../core/writing-styles/blocks.mjs";

// Evaluate only our extractor. No page scripts, network requests or local file loads.
export async function htmlPages(html) {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ javaScriptEnabled: false, offline: true, serviceWorkers: "block" });
    await page.route("**/*", route => route.abort());
    await page.setContent(html, { waitUntil: "domcontentloaded" });
    const pages = await page.evaluate(() => {
      const known = ".pptx-slide,.slide,[data-slide-id]";
      const selector = document.querySelector(known) ? known : "section";
      const roots = [...document.querySelectorAll(selector)].filter(el => !el.parentElement?.closest(selector));
      return (roots.length ? roots : [document.body]).map((slide, i) => {
        const id = slide.dataset.slideId || slide.id || String(i + 1);
        const blocks = [], lists = new Map();
        let parts = [], current;
        const flush = () => {
          if (parts.some(p => p.text.trim())) {
            const list = current.closest("ol,ul");
            if (list && !lists.has(list)) lists.set(list, String(lists.size));
            const chrome = current.matches(".eyebrow,.folio,[data-layout-role=slide-number]");
            let role = "body";
            if (current.matches("h1,h2")) role = "title";
            else if (current.matches(".slide-kicker")) role = "subtitle";
            else if (current.matches(".source-list,.quote-attribution,[data-layout-role=source]")) role = "attribution";
            else if (chrome || current.matches(".bullet-number,.process-index,.meta-pill,.metric-label")) role = "label";
            blocks.push({ id: current.dataset.pptxId || current.id || id + "." + blocks.length,
              role, chrome, parts, list: lists.get(list) });
          }
          parts = [];
        };
        function visit(el, path) {
          if (el.nodeType === Node.TEXT_NODE || el.nodeName === "BR") {
            const parent = el.parentElement;
            const group = parent.closest("p,h1,h2,h3,h4,td,th,li,div,footer,header,blockquote,figcaption,button,text,[data-pptx-id]") ?? slide;
            if (current !== group) flush();
            current = group;
            parts.push({ text: el.nodeName === "BR" ? "\n" : el.data, path, bold: Number(getComputedStyle(parent).fontWeight) >= 600 });
            return;
          }
          if (el.nodeType !== Node.ELEMENT_NODE || el.matches("script,style,noscript,template,.speaker-notes,.mobile-reader,.deck-controls,[hidden]")) return;
          const css = getComputedStyle(el);
          if (css.display === "none" || css.visibility === "hidden" || css.opacity === "0") return;
          el.childNodes.forEach((child, j) => visit(child, path + "/" + j));
        }
        visit(slide, "/slides/" + i);
        flush();
        return { id, blocks, writing_style: slide.dataset.writingStyle };
      });
    });
    if (!pages.some(page => page.blocks.length)) throw Error("no visible text in HTML");
    return pages;
  } finally {
    await browser.close();
  }
}

export async function main(args) {
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: {
    style: { type: "string" }, strict: { type: "boolean" }, format: { type: "string", default: "text" }
  } });
  const [file] = positionals;
  if (positionals.length !== 1 || !["text", "json"].includes(values.format) || !/^\.(json|html?)$/i.test(extname(file))) {
    throw Error("lint_text.mjs <file.json|file.html> [--style name] [--format text|json] [--strict]");
  }
  const raw = await readFile(file, "utf8");
  let pages;
  if (extname(file).toLowerCase() === ".json") {
    const data = parseIR(raw);
    pages = data?.phase || data?.version?.startsWith("1.0.0-draft") ? irPages(data) : textPages(data);
  } else {
    pages = await htmlPages(raw);
  }
  const result = lintPages(pages, values);
  if (values.format === "json") console.log(JSON.stringify(result, null, 2));
  else {
    for (const i of result.issues) console.log(i.severity, i.slide, i.object, i.rule, JSON.stringify(i.snippet));
    console.log(result.slides.length + " 页，" + result.issues.length + " 条检查结果");
  }
  return result.blocked ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = await main(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 2; }
}
