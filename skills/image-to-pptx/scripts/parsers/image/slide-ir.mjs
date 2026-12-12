import { anchoredBox } from "../../core/ir/geometry.mjs";
import { snapshot } from "../../core/ir/snapshot.mjs";
import { requireIR } from "../../core/ir/value.mjs";

const solid = color => ({ type: "solid", color });
const px = pt => pt * 96 / 72;

function textLayer(node, item, ctx) {
  const { style, renderBox, pixelBox, fontSolver: { selected } } = item;
  const face = ctx.inventory.get(selected.faceId);
  requireIR(face && face.pathDigest === selected.faceDigest, "font digest", item.id);
  const faceRef = face.faceId;
  if (face.postscriptName) {
    ctx.faces[faceRef] ??= {
      family: face.actualFamily, postscriptName: face.postscriptName, fileSha256: face.pathDigest,
      weight: face.os2WeightClass, faceIndex: face.faceIndex, italic: /italic|oblique/i.test(face.subfamily),
      embedding: "unknown"
    };
  }
  const styleRef = item.id;
  ctx.styles[styleRef] = {
    families: [style.fontFamily], sizePx: px(style.fontSizePt), weight: style.fontWeight,
    letterSpacingPx: px(style.charSpacingPt ?? 0), color: style.color,
    ...(ctx.faces[faceRef] && { faceRef })
  };
  node.role = ({ "Display Title": "title", "Card Title": "subtitle", Caption: "caption", Metric: "metric", Badge: "label" })[item.typographyTierHint] ?? "body";
  node.readingOrder = item.readingOrder;
  node.anchor = style.align;
  // Keep ink and alignment independent from the Office text bearing.
  const aligned = anchoredBox(pixelBox, renderBox.w, node.anchor);
  node.placement.box = { ...renderBox, x: aligned.x };
  if (renderBox.x !== aligned.x) node.transform = { matrix: [1, 0, 0, 1, renderBox.x - aligned.x, 0] };
  node.evidence.ocr = {
    provider: ctx.provider, confidence: item.confidence, languages: item.languages,
    pass: item.recognitionPass, polygon: item.polygon
  };
  node.content = { kind: "text", paragraphs: [{
    align: style.align, lineHeightPx: px(style.lineSpacingPt ?? style.lineHeightPt),
    runs: [{ text: item.text, styleRef }]
  }] };
}

function localLayer(node, item, owner, ctx) {
  const { sourceRef, id, reason, pixelBox } = item;
  requireIR(owner?.asset === item.asset && owner.sourceRef === sourceRef, "asset ownership", id);
  for (const key of ["asset", "mask"]) {
    ctx.assets[id + "-" + key] = { path: owner[key], sha256: owner[key + "Digest"], mime: "image/png", sourceRef };
  }
  const uncertain = reason === "low-confidence-ocr";
  node.output = { mode: "local-raster", fallback: {
    reason: uncertain ? "uncertain-ocr" : "residual", detail: reason, assetRef: id + "-asset",
    maskRef: id + "-mask", region: pixelBox, sourceRef, dpi: 96,
    impact: uncertain ? "unverified-text" : "noneditable-region", attempted: ["native", "vector"]
  } };
  node.content = { kind: "fragment", region: pixelBox, sourceRef };
}

function page(slide, ctx) {
  const { sourceRef } = slide;
  const owners = new Map(slide.ownershipReport.assets.map(a => [a.objectId, a]));
  const nodes = slide.objects.map(item => {
    const { id, pixelBox: b, color } = item;
    const node = { id, role: "artwork", sourceRefs: [sourceRef],
      placement: { box: b }, output: { mode: "native" },
      evidence: { sourceRef, observedBox: b, zIndex: item.z, recoverability: "estimated" } };
    switch (item.type) {
      case "text": textLayer(node, item, ctx); break;
      case "image": localLayer(node, item, owners.get(id), ctx); break;
      case "shape":
        node.content = item.metadata?.traceContour ? {
          kind: "vector", geometry: { viewBox: b, commands: [
            ...item.polygon.map(({ x, y }, i) => ({ op: i ? "L" : "M", args: [x, y] })),
            { op: "Z", args: [] }
          ] }
        } : { kind: "shape", preset: item.shape };
        if (item.fill) node.fills = [item.gradient?.type === "linear" ? {
          type: "linear", angleDeg: item.gradient.angle,
          stops: item.gradient.stops.map(({ position, color }) => ({ offset: position, color }))
        } : solid(color)];
        if (item.borderWidthPx) node.stroke = { color, widthPx: item.borderWidthPx };
        break;
      case "connector": {
        const vertical = item.direction === "vertical";
        const x = b.x + (vertical ? b.w / 2 : 0), y = b.y + (vertical ? 0 : b.h / 2);
        node.role = "connector";
        node.stroke = { color, widthPx: item.widthPx };
        node.content = { kind: "connector", route: "straight", from: { at: { x, y } },
          to: { at: { x: vertical ? x : x + b.w, y: vertical ? y + b.h : y } } };
        break;
      }
      default: throw new Error("Unknown image layer " + item.type);
    }
    return node;
  });
  // An empty source has only its measured background.
  if (!nodes.length) nodes.push({ id: slide.id + "-paper", role: "background", sourceRefs: [sourceRef],
    placement: { box: { x: 0, y: 0, w: ctx.width, h: ctx.height } }, output: { mode: "native" },
    fills: [solid(slide.background)], content: { kind: "shape", preset: "rect" } });
  return { id: slide.id, sourceRefs: [sourceRef], background: [solid(slide.background)], nodes };
}

export function imageSnapshot(analysis, inventory, lineage = { revision: 0 }) {
  const { widthPx: width, heightPx: height } = analysis.deck.size;
  const styles = {}, assets = {}, faces = {};
  const ctx = { styles, assets, faces, width, height, provider: analysis.ocr.engine,
    inventory: new Map(inventory.faces.map(f => [f.faceId, f])) };
  const slides = analysis.slides.map(s => page(s, ctx));
  const sources = Object.fromEntries(analysis.sources.map(s => [s.id,
    { type: "image", locator: s.path, sha256: s.sha256, rights: "provided" }]));
  const colors = { paper: analysis.slides[0].background };
  if (!Object.keys(styles).length) styles.default = { families: ["sans-serif"], sizePx: 16, weight: 400, color: "#000000" };
  const phase = Object.values(styles).every(s => s.faceRef) ? "resolved" : "draft";
  const grid = { columns: 12, gap: 0, baseline: 1, margin: { left: 0, right: 0, top: 0, bottom: 0 } };
  return snapshot({ version: "1.0.0-draft.1", phase, sources, assets, faces, slides,
    meta: { id: analysis.deck.id, title: analysis.deck.title, language: "und", input: "image", ...lineage },
    canvas: { unit: "px", width, height, grid }, theme: { id: "image", colors, styles, spaces: {} } });
}
