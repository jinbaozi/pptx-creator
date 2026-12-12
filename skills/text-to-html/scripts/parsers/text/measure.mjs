import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { snapshot } from "../../core/ir/snapshot.mjs";
import { digest, freeze } from "../../core/ir/value.mjs";
import { sha256File } from "../../lib/utils.mjs";

// Run once on the selected layout at 1:1 scale. Do all reads before inserting
// font probes. Range gives the wrap points, canvas gives ink and baseline.
function inspect() {
  const canvas = document.createElement("canvas").getContext("2d");
  const graphemes = new Intl.Segmenter("und", { granularity: "grapheme" });
  const range = document.createRange(), samples = new Map(), results = [];
  function paragraph(element) {
    const value = element.querySelector(":scope > span:last-child:not(.status-label)") ?? element;
    const node = value.firstChild;
    if (node?.nodeType !== Node.TEXT_NODE || node.nextSibling) return null;
    const text = node.data, css = getComputedStyle(value);
    const font = `${css.fontStyle} ${css.fontWeight} ${css.fontSize} ${css.fontFamily}`;
    const sample = samples.get(font) ?? new Set();
    samples.set(font, sample);
    for (const { segment } of graphemes.segment(text)) sample.add(segment);
    canvas.font = font;
    canvas.letterSpacing = css.letterSpacing === "normal" ? "0px" : css.letterSpacing;
    const color = css.color.match(/\d+/g).slice(0, 3).map(n => Number(n).toString(16).padStart(2, "0")).join("");
    const style = { families: [...new Set(css.fontFamily.split(",").map(f => f.trim().replaceAll('"', "")))],
      weight: Number(css.fontWeight), italic: css.fontStyle === "italic", sizePx: parseFloat(css.fontSize),
      letterSpacingPx: parseFloat(css.letterSpacing) || 0, color: "#" + color,
      features: css.fontVariantNumeric.includes("tabular-nums") ? ["tnum"] : [] };
    const root = element.getBoundingClientRect();
    const lines = [];
    function append(start, end) {
      range.setStart(node, start);
      range.setEnd(node, end);
      const rect = range.getBoundingClientRect();
      const ink = canvas.measureText(text.slice(start, end));
      const baselinePx = rect.top - root.top + ink.fontBoundingBoxAscent;
      const offset = lines.at(-1)?.end ?? 0;
      lines.push({ start: offset, end: offset + [...text.slice(start, end)].length, baselinePx,
        ink: { x: rect.left - root.left - ink.actualBoundingBoxLeft, y: baselinePx - ink.actualBoundingBoxAscent,
          w: ink.actualBoundingBoxLeft + ink.actualBoundingBoxRight, h: ink.actualBoundingBoxAscent + ink.actualBoundingBoxDescent } });
    }
    range.selectNodeContents(node);
    let from = 0;
    if (range.getClientRects().length > 1) {
      let y;
      for (const { index, segment } of graphemes.segment(text)) {
        range.setStart(node, index);
        range.setEnd(node, index + segment.length);
        const rect = range.getBoundingClientRect();
        if (!rect.height) continue;
        if (y !== undefined && Math.abs(rect.top - y) > style.sizePx / 2) {
          append(from, index);
          from = index;
        }
        y = rect.top;
      }
    }
    append(from, text.length);
    return { font, text, style, lines, align: css.textAlign, lineHeightPx: parseFloat(css.lineHeight) };
  }
  for (const slide of document.querySelectorAll(".pptx-slide")) {
    const origin = slide.getBoundingClientRect();
    for (const element of slide.querySelectorAll("[data-pptx-id]")) {
      if (element.closest(".native-chart svg, td, th")) continue;
      const { pptxKind: kind, pptxId: id } = element.dataset;
      const { x, y, width, height } = element.getBoundingClientRect();
      const stroke = kind === "line" ? parseFloat(getComputedStyle(element).strokeWidth) : 0;
      const box = { x: x - origin.x - (width ? 0 : stroke / 2), y: y - origin.y - (height ? 0 : stroke / 2),
        w: width || stroke, h: height || stroke };
      const item = { box };
      if (kind === "text") item.paragraph = paragraph(element);
      if (kind === "chart") item.native = JSON.parse(element.dataset.pptxChart).renderMode === "native";
      if (kind === "table") {
        item.widthsPx = [...element.rows[0].cells].map(cell => cell.getBoundingClientRect().width);
        item.heightsPx = [...element.rows].map(row => row.getBoundingClientRect().height);
        item.cells = [...element.rows].flatMap(row => [...row.cells].map(paragraph));
      }
      results.push([id, item]);
    }
  }
  for (const [font, glyphs] of samples) {
    const probe = document.createElement("span");
    probe.dataset.sample = "";
    Object.assign(probe.style, { position: "absolute", left: "0", top: "0", opacity: "0", font, overflowWrap: "anywhere" });
    probe.textContent = [...glyphs].join("");
    document.body.append(probe);
  }
  return { results, fonts: [...samples.keys()] };
}

async function identifyFonts(page, fonts) {
  const client = await page.context().newCDPSession(page);
  try {
    await client.send("DOM.enable");
    await client.send("CSS.enable");
    const { root } = await client.send("DOM.getDocument");
    const { nodeIds } = await client.send("DOM.querySelectorAll", { nodeId: root.nodeId, selector: "[data-sample]" });
    const platform = await Promise.all(nodeIds.map(nodeId => client.send("CSS.getPlatformFontsForNode", { nodeId })));
    const format = "%{postscriptname}\\t%{index}\\t%{weight}\\t%{slant}\\t%{file}\\n";
    const { stdout } = await promisify(execFile)("fc-list", ["--format", format], { timeout: 5000, maxBuffer: 8 << 20 });
    const files = stdout.trim().split("\n").map(row => row.split("\t"));
    const hashes = new Map(), faces = new Map();
    // Fontconfig weight constants are not CSS weights. Do not infer a face
    // from a requested CSS family or silently choose a duplicate file.
    const weights = { 0: 100, 40: 200, 50: 300, 80: 400, 100: 500, 180: 600, 200: 700, 205: 800, 210: 900 };
    for (const [i, result] of platform.entries()) {
      if (result.fonts.length !== 1) continue;
      const [{ familyName, postScriptName, isCustomFont }] = result.fonts;
      const found = files.filter(row => row[0] === postScriptName);
      if (isCustomFont || found.length !== 1 || !familyName || !postScriptName) continue;
      const [, index, weight, slant, path] = found[0];
      if (!weights[weight] || !/^\d+$/.test(index) || Number(index) >= 65536) continue;
      if (!hashes.has(path)) hashes.set(path, await sha256File(path));
      faces.set(fonts[i], { family: familyName, postscriptName: postScriptName, faceIndex: Number(index),
        weight: weights[weight], italic: Number(slant) !== 0, fileSha256: hashes.get(path), embedding: "unknown" });
    }
    return faces;
  } finally { await client.detach(); }
}

export async function measureDocument(page, draft) {
  const { results, fonts } = await page.evaluate(inspect);
  const missing = new Set(), boxes = new Map(results);
  const faces = await identifyFonts(page, fonts).catch(error => {
    if (page.isClosed()) throw error;
    missing.add("font-inventory-unavailable");
    return new Map();
  });
  const ir = structuredClone(draft.ir);
  const styles = {};
  function bind(p, observed) {
    const run = p.runs[0], tier = run.styleRef;
    if (!observed || observed.text !== run.text || !(observed.lineHeightPx > 0)) {
      missing.add("text-measurement");
      return;
    }
    const { font, lines, style, align, lineHeightPx } = observed;
    const face = faces.get(font);
    if (face) {
      style.faceRef = "face-" + digest(face).slice(0, 16);
      ir.faces[style.faceRef] = face;
    } else missing.add("unverified-or-mixed-face");
    if (lines.every(l => l.ink.w > 0 && l.ink.h > 0)) p.lines = lines;
    else missing.add("line-ink");
    if (["left", "right", "center", "justify", "start", "end"].includes(align)) p.align = align;
    p.lineHeightPx = lineHeightPx;
    const key = tier + "-" + digest(style).slice(0, 16);
    styles[key] = style;
    run.styleRef = key;
  }
  function visit(node, parent = { x: 0, y: 0 }) {
    const entry = boxes.get(node.id), c = node.content, box = entry?.box;
    if (!(box?.w > 0 && box.h > 0)) { missing.add("geometry"); return; }
    node.placement = { box: { ...box, x: box.x - parent.x, y: box.y - parent.y } };
    if (entry.native === false) missing.add("chart-output");
    else node.output = { mode: c.kind === "image" ? "replaceable-image" : "native" };
    if (c.kind === "text") bind(c.paragraphs[0], entry.paragraph);
    if (c.kind === "table") {
      c.widthsPx = entry.widthsPx;
      c.heightsPx = entry.heightsPx;
      c.cells.forEach((cell, i) => bind(cell.paragraphs[0], entry.cells[i]));
    }
    for (const child of c.children ?? []) visit(child, box);
  }
  for (const slide of ir.slides) for (const node of slide.nodes) visit(node);
  ir.meta.revision++;
  ir.meta.parentSha256 = draft.sha256;
  if (!missing.size) {
    ir.phase = "resolved";
    ir.theme.styles = styles;
  } else Object.assign(ir.theme.styles, styles);
  const doc = freeze({ ...draft, ...snapshot(ir) });
  return { doc, measurement: { phase: ir.phase, sha256: doc.sha256, parentSha256: draft.sha256,
    faceCount: Object.keys(ir.faces).length, missing: [...missing] } };
}
