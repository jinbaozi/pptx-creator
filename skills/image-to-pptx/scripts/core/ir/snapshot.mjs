import { readFileSync } from "node:fs";
import Ajv from "ajv/dist/2020.js";
import { anchoredBox, gridBox } from "./geometry.mjs";
import { copyAndHash, digest, freeze, requireIR as check } from "./value.mjs";

const schema = JSON.parse(readFileSync(new URL("../../../schemas/slide-ir.schema.json", import.meta.url), "utf8"));
const validate = new Ajv({ strict: true, ownProperties: true }).compile(schema);
const segmenter = new Intl.Segmenter("und", { granularity: "grapheme" });
const assetRefs = new Set(["assetRef", "derivedFrom", "planRef", "reviewRef", "evidenceRef", "regionRef", "maskRef",
  "fontEvidenceRef", "profileRef", "layerRef", "ownershipMaskRef", "optionsRef"]);

export function writingStyle(ir, slide) {
  return slide.writing_style ?? ir.meta.writing_style ?? schema.$defs.meta.properties.writing_style.default;
}

export function* walk(nodes, path) {
  for (const [i, node] of nodes.entries()) {
    const at = path + "/" + i;
    yield { node, siblings: nodes, path: at };
    if (node.content.children) yield* walk(node.content.children, at + "/content/children");
  }
}

function checkLines({ runs, lines }, path) {
  if (!lines) return;
  const text = runs.map(r => r.text).join("");
  const boundaries = new Set();
  let length = 0, end = 0;
  for (const { segment } of segmenter.segment(text)) {
    length += [...segment].length;
    boundaries.add(length);
  }
  for (const line of lines) {
    check(line.start === end && line.end > end && boundaries.has(line.end), "line coverage", path);
    end = line.end;
  }
  check(end === length, "line coverage", path);
}

function checkTable({ widthsPx, heightsPx, cells }, path) {
  const w = widthsPx.length, h = heightsPx.length;
  check(w * h <= 1_000_000, "table size", path);
  const covered = new Uint8Array(w * h);
  let count = 0;
  for (const { row, column, rowSpan = 1, colSpan = 1 } of cells) {
    check(row + rowSpan <= h && column + colSpan <= w, "table bounds", path);
    for (let r = row; r < row + rowSpan; r++) {
      for (let c = column; c < column + colSpan; c++) {
        check(!covered[r * w + c]++, "table overlap", path);
        count++;
      }
    }
  }
  check(count === w * h, "table gap", path);
}

function checkChart(ir, node, path) {
  const { sourceRef, dataSha256, categories, series, chartType, xValues } = node.content;
  const source = ir.sources[sourceRef];
  check(node.sourceRefs.includes(sourceRef) && source?.type === "data" && source.sha256 === dataSha256, "data source", path);
  check(series.every(s => s.values.length === categories.length), "series length", path);
  const data = { categories, series };
  if (chartType === "scatter" || xValues) {
    check(xValues?.length === categories.length, "series xValues", path);
    data.xValues = xValues;
  }
  check(digest(data) === dataSha256, "chart digest", path);
}

function checkResources(ir) {
  const { assets, sources, theme, faces } = ir;
  const paths = new Set(), finished = new Set();
  for (const [id, asset] of Object.entries(assets)) {
    const name = asset.path.normalize("NFC").toLowerCase();
    check(!paths.has(name), "asset path collision", "/assets/" + id);
    paths.add(name);
    const chain = new Set();
    let ref = id;
    while (ref && !finished.has(ref)) {
      check(!chain.has(ref) && Object.hasOwn(assets, ref), "asset lineage", "/assets/" + id);
      chain.add(ref);
      ref = assets[ref].derivedFrom;
    }
    for (const key of chain) finished.add(key);
  }
  for (const [id, face] of Object.entries(faces)) {
    if (face.assetRef) check(assets[face.assetRef]?.sha256 === face.fileSha256, "face digest", "/faces/" + id);
  }
  for (const [id, style] of Object.entries(theme.styles)) {
    if (style.faceRef || ir.phase === "resolved") {
      check(!!style.faceRef && Object.hasOwn(faces, style.faceRef), "face", "/theme/styles/" + id);
    }
  }

  function inspect(value, path) {
    if (!value || typeof value !== "object") return;
    if (value.stops) check(value.stops.every((s, i, all) => !i || s.offset >= all[i - 1].offset), "gradient", path);
    if (value.commands) check(value.commands[0]?.op === "M", "vector start", path);
    if (value.op === "A") {
      const [rx, ry, , large, sweep] = value.args;
      check(rx >= 0 && ry >= 0 && [large, sweep].every(v => v === 0 || v === 1), "arc", path);
    }
    if (value.runs) checkLines(value, path);
    for (const [key, child] of Object.entries(value)) {
      const at = path + "/" + key;
      if (assetRefs.has(key)) check(Object.hasOwn(assets, child), "asset", at, child);
      if (key === "evidenceRefs") for (const id of child) check(Object.hasOwn(assets, id), "asset", at, id);
      if (key === "sourceRef") check(Object.hasOwn(sources, child), "source", at, child);
      if (key === "sourceRefs") for (const id of child) check(Object.hasOwn(sources, id), "source", at, id);
      if (key === "correctionRef") check(sources[child]?.type === "correction", "correction", at);
      if (key === "styleRef") check(Object.hasOwn(theme.styles, child), "text style", at, child);
      if (key === "token") check(Object.hasOwn(theme.colors, child), "token", at, child);
      if (key !== "axes") inspect(child, at);
    }
  }
  for (const [key, registry] of Object.entries({ assets, sources, faces, "theme/styles": theme.styles })) {
    for (const [id, value] of Object.entries(registry)) inspect(value, "/" + key + "/" + id);
  }
  inspect(ir.meta, "/meta");
  inspect(ir.slides, "/slides");
}

function checkSlide(ir, slide, path, ids) {
  const { width, height } = ir.canvas;
  const page = new Set(), occlusion = [];
  const local = new WeakMap();
  for (const { node, siblings, path: at } of walk(slide.nodes, path + "/nodes")) {
    const { id, content: c, evidence, anchor, placement, output } = node;
    check(!ids.has(id), "duplicate ID", at, id);
    ids.add(id);
    page.add(id);
    if (placement.grid) gridBox(ir.canvas, placement.grid, at);
    const box = placement.box;
    if (evidence) {
      check(node.sourceRefs.includes(evidence.sourceRef), "source evidence", at);
      for (const ref of evidence.occludedBy ?? []) occlusion.push([id, ref, at]);
      if (evidence.ocr && c.kind === "text" && box) {
        const expected = anchoredBox(evidence.observedBox, box.w, anchor);
        check(Math.abs(box.x - expected.x) <= 0.5, "anchor", at);
      }
    }
    if (node.transform && output?.mode === "native") {
      const [a, b, c, d] = node.transform.matrix;
      check(Math.abs(a * d - b * c) > 1e-12 && Math.abs(a * c + b * d) < 1e-8, "transform", at);
    }
    if (c.kind === "connector") {
      if (!local.has(siblings)) local.set(siblings, new Set(siblings.map(n => n.id)));
      for (const p of [c.from, c.to]) {
        if (p.nodeRef) check(p.nodeRef !== id && local.get(siblings).has(p.nodeRef), "port", at);
      }
    }
    if (c.kind === "table") checkTable(c, at);
    if (c.kind === "chart") checkChart(ir, node, at);
    if (c.kind === "image") {
      check(ir.assets[c.assetRef].mime.startsWith("image/"), "image asset", at);
      const r = c.crop;
      if (r) check(r.x + r.w <= 1 && r.y + r.h <= 1, "crop", at);
    }
    if (output?.mode === "replaceable-image") check(c.kind === "image", "image mode", at);
    if (output?.mode === "vector-media") check(ir.assets[output.assetRef].mime === "image/svg+xml", "vector asset", at);
    const f = output?.fallback;
    if (f) {
      const { x, y, w, h } = f.region;
      check(w * h < width * height && (!box || box.w * box.h < width * height), "whole slide", at);
      check(x >= 0 && y >= 0 && x + w <= width && y + h <= height, "fallback bounds", at);
      check(node.sourceRefs.includes(f.sourceRef) && ir.assets[f.assetRef].mime.startsWith("image/"), "fallback source", at);
    }
    if (c.kind === "fragment") check(f && c.sourceRef === f.sourceRef && digest(c.region) === digest(f.region), "fragment", at);
  }
  for (const [id, ref, at] of occlusion) check(ref !== id && page.has(ref), "occlusion", at);
  if (slide.focusRef) check(page.has(slide.focusRef), "focus", path);
  for (const m of slide.motions ?? []) check(page.has(m.targetRef), "motion", path);
}

// A validated snapshot is a candidate. It cannot certify files, rights, fonts or visual QA.
export function snapshot(input, { resolved = false } = {}) {
  const { ir, sha256 } = copyAndHash(input);
  if (!validate(ir)) {
    const { instancePath, message } = validate.errors[0];
    check(false, "schema", instancePath, message);
  }
  check(!resolved || ir.phase === "resolved", "draft", "/phase");
  check(Number.isSafeInteger(ir.meta.revision) && (ir.meta.revision > 0) === !!ir.meta.parentSha256, "lineage", "/meta");
  gridBox(ir.canvas);
  checkResources(ir);
  const ids = new Set();
  for (const [i, slide] of ir.slides.entries()) {
    check(!ids.has(slide.id), "duplicate ID", "/slides/" + i, slide.id);
    ids.add(slide.id);
    checkSlide(ir, slide, "/slides/" + i, ids);
  }
  return freeze({ ir, sha256 });
}
