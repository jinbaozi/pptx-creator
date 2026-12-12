import { basename, extname } from "node:path";
import { snapshot } from "../../core/ir/snapshot.mjs";
import { expandChartElement, isNativeChartElement } from "../../lib/chart-renderer.mjs";
import { expandDiagramElement } from "../../lib/diagram-compiler.mjs";
import { structuredContent } from "./structured.mjs";
import { typography } from "./typography.mjs";

const ops = { move: "M", line: "L", quadratic: "Q", cubic: "C", close: "Z" };
const ports = { left: "west", right: "east", top: "north", bottom: "south" };
const textRoles = new Set(["title", "subtitle", "metric", "label", "caption", "quote", "attribution", "footnote", "code"]);
const hex = value => /^#[\da-f]{6}$/i.test(value);
const validBox = b => b && b.w > 0 && b.h > 0;
const alpha = (color, transparency) => transparency > 0
  ? color + Math.round(255 * (1 - Math.min(100, transparency) / 100)).toString(16).padStart(2, "0")
  : color;

function paints(style) {
  const g = style.gradient;
  if (g?.stops?.length >= 2) {
    const stops = g.stops.map(s => ({ offset: s.position / 100, color: alpha(s.color, s.transparency) }));
    return [g.type === "radial" ? { type: "radial", center: { x: 0.5, y: 0.5 }, radius: 0.5, stops }
      : { type: "linear", angleDeg: ((g.angle ?? 0) + 90) % 360, stops }];
  }
  const color = style.backgroundColor ?? style.fill ?? style.color;
  return hex(color) ? [{ type: "solid", color: alpha(color, style.transparency) }] : [];
}

function appearance(node, element, measurement) {
  const { style: s = {}, transform, rotate = 0 } = element;
  const css = measurement?.style ?? {};
  if (element.type === "shape") node.fills = paints(s);
  const line = element.type === "line";
  const color = line ? s.color : s.borderColor;
  const width = line ? s.width : s.borderWidth;
  if (width > 0 && hex(color)) node.stroke = { color, widthPx: width / 0.75 };
  if (s.shadow && /^#?[a-f0-9]{6}$/i.test(s.shadow.color)) {
    const { offset, angle, blur, color, opacity = 1 } = s.shadow;
    const a = angle * Math.PI / 180;
    node.shadows = [{ dx: offset * Math.cos(a) / 0.75, dy: offset * Math.sin(a) / 0.75,
      blur: blur / 0.75, color: alpha(color.replace(/^#?/, "#"), 100 - opacity * 100) }];
  }
  if (rotate || transform?.flipH || transform?.flipV) {
    // CSS scaling and translation have already been folded into transformBoxPx.
    const a = rotate * Math.PI / 180, x = transform?.flipH ? -1 : 1, y = transform?.flipV ? -1 : 1;
    node.transform = { matrix: [Math.cos(a) * x, Math.sin(a) * x, -Math.sin(a) * y, Math.cos(a) * y, 0, 0] };
  }
  if (css.effectiveOpacity != null) node.opacity = css.effectiveOpacity;
  if (["hidden", "clip"].includes(css.overflowX) && css.overflowX === css.overflowY) {
    node.overflow = css.overflowX;
    const { w, h } = node.placement.box;
    node.clip = { type: "rect", box: { x: 0, y: 0, w, h } };
  }
}

function shape(e) {
  if (e.customGeometry) {
    const commands = e.customGeometry.map(c => ({ op: ops[c.kind], args: c.points.flatMap(p => [p.x, p.y]) }));
    return { kind: "vector", geometry: { viewBox: { x: 0, y: 0, w: 1, h: 1 }, commands } };
  }
  const preset = e.shape === "circle" ? "ellipse" : e.shape ?? "rect";
  const radii = e.style?.cornerRadii?.map(r => r.rx);
  return { kind: "shape", preset, ...(radii?.length === 4 && { cornerRadii: radii }) };
}

// Office uses scaled source inches. CSS offsets outside the image require
// padding, so keep those in the Office binding instead of clamping away pixels.
function imageCrop(s) {
  if (s?.type !== "crop" || !(s.sourceW > 0 && s.sourceH > 0 && s.w > 0 && s.h > 0)) return;
  const x = (s.x ?? 0) / s.sourceW, y = (s.y ?? 0) / s.sourceH;
  const w = s.w / s.sourceW, h = s.h / s.sourceH;
  if (x >= 0 && y >= 0 && x + w <= 1 + 1e-12 && y + h <= 1 + 1e-12) {
    return { x, y, w: Math.min(w, 1 - x), h: Math.min(h, 1 - y) };
  }
}

function contentFor(e, box, ctx) {
  const s = e.style ?? {};
  switch (e.type) {
    case "text": {
      const paragraph = ctx.paragraph(e);
      return { kind: "text", paragraphs: [paragraph], fit: "none",
        verticalAlign: ["middle", "mid", "center"].includes(s.valign) ? "middle" : s.valign === "bottom" ? "bottom" : "top",
        ...(s.wrap === false && { wrap: "nowrap" }),
        ...(s.whiteSpace && ["normal", "nowrap", "pre", "pre-wrap", "pre-line", "break-spaces"].includes(s.whiteSpace)
          && { whiteSpace: s.whiteSpace }) };
    }
    case "shape": return shape(e);
    case "line": {
      const c = e.connector ?? {};
      const endpoint = (key, x, y) => ctx.siblings.has(c[key + "Id"]) && c[key + "Id"] !== e.id
        ? { nodeRef: ctx.siblings.get(c[key + "Id"]), port: ports[c[key + "Anchor"]] ?? "auto" }
        : { at: { x, y } };
      return { kind: "connector", route: c.route === "orthogonal" ? "elbow" : "straight",
        from: endpoint("source", box.x, box.y), to: endpoint("target", box.x + box.w, box.y + box.h),
        ...(s.beginArrowType && { startTip: s.beginArrowType }), ...(s.endArrowType && { endTip: s.endArrowType }) };
    }
    case "table":
    case "chart": return structuredContent(e, ctx);
    case "image":
    case "cropped-asset": {
      const fit = ctx.measurement?.style?.objectFit ?? e.sizing?.type;
      const crop = e.type === "image" && imageCrop(e.sizing);
      return { kind: "image", ...(crop && { crop }), assetRef: ctx.asset(e.src), alt: e.alt ?? e.altText ?? "",
        fit: ["cover", "contain", "none", "scale-down"].includes(fit) ? fit : "fill",
        ...(["roundRect", "ellipse"].includes(e.imageShape) && { imageShape: e.imageShape }) };
    }
    default: throw new Error("Unknown HTML paint object " + e.type);
  }
}

function bounds(b, thickness) {
  const { x, y, w, h } = b;
  return { x: w ? Math.min(x, x + w) : x - thickness / 2, y: h ? Math.min(y, y + h) : y - thickness / 2,
    w: Math.abs(w) || thickness, h: Math.abs(h) || thickness };
}

// Measurements keep CSS pixels. Only restore an axis when the normalized
// value still matches it; a layout repair or inset is a deliberate change.
function pixels(e, m, ctx, parent) {
  const raw = m?.transformBoxPx ?? m?.px, rounded = m?.transformBox ?? m;
  const axis = (key, convert) => raw && e[key] === rounded[key] ? raw[key] : convert(e[key]);
  return { x: axis("x", ctx.pxX) - parent.x, y: axis("y", ctx.pxY) - parent.y,
    w: axis("w", ctx.pxX), h: axis("h", ctx.pxY) };
}

export function htmlSnapshot(manifest, { measurements, localizedAssets = [], fallbacks = [],
  fontCatalog, tokens, files = new Map(), parent }) {
  const { width, height } = measurements.viewport;
  const canvas = { width, height, unit: "px",
    grid: { columns: 12, baseline: 1, gap: 0, margin: { left: 0, right: 0, top: 0, bottom: 0 } } };
  const { styles, faces, paragraph, defaultStyle } = typography(fontCatalog, tokens, files);
  const sources = { html: { type: "html", sha256: measurements.sourceSha256, locator: basename(measurements.source || "input.html"), rights: "provided" } };
  const paths = new Map([...localizedAssets, ...fallbacks].map(a => [a.path, a]));
  const degraded = new Map(fallbacks.map(f => [f.componentId, f]));
  const assets = {}, bindings = new Map(), media = new Map();
  function asset(path) {
    if (media.has(path)) return media.get(path);
    const file = paths.get(path);
    if (!file) throw new Error("Missing localized HTML media " + path);
    const id = "media-" + media.size, ext = extname(path).toLowerCase().slice(1);
    const mime = "image/" + ({ svg: "svg+xml", jpg: "jpeg" }[ext] ?? ext);
    assets[id] = { path, mime, sha256: file.sha256, sourceRef: "html" };
    media.set(path, id);
    return id;
  }
  const ctx = { sources, sourceRef: "html", paragraph, asset,
    pxX: x => x * width / manifest.deck.size.width, pxY: y => y * height / manifest.deck.size.height };
  const lookup = new Map(measurements.elements.map(m => [m.slideIndex + "/" + m.id, m]));
  let next = 0;
  const slides = manifest.slides.map((slide, index) => {
    const byId = new Map(slide.elements.map(e => [e.id, e]));
    const nested = new Set(slide.elements.flatMap(e => e.type === "group" ? e.children : []));
    function layer(elements, origin) {
      const siblings = new Map(elements.map(e => [e.id, "n" + (++next)]));
      return elements.map(e => {
        const id = siblings.get(e.id), fallback = degraded.get(e.id);
        const measurement = lookup.get(index + "/" + (fallback?.sourceElementId ?? e.id));
        const b = pixels(e, measurement, ctx, origin);
        const box = bounds(b, (e.style?.width || 1) / 0.75);
        const node = { id, role: "artwork", sourceRefs: ["html"], placement: { box }, output: { mode: "native" } };
        bindings.set(id, e);
        if (validBox(measurement?.px) || (measurement?.px && e.type === "line")) {
          const { px, selector, paintOrder, style } = measurement;
          node.evidence = { sourceRef: "html", observedBox: validBox(px) ? px : bounds(px, (e.style?.width || 1) / 0.75),
            ...(selector && { selector }), ...(Number.isInteger(paintOrder) && paintOrder >= 0 && { paintOrder }),
            ...(Number.isInteger(style?.zIndex) && { zIndex: style.zIndex }),
            ...(style?.transform && { sourceTransform: style.transform }) };
        }
        const chart = e.type === "chart" && !isNativeChartElement(e);
        if (chart || e.type === "diagram" || e.type === "group") {
          const members = chart ? expandChartElement(e) : e.type === "diagram" ? expandDiagramElement(e)
            : e.children.map(child => byId.get(child));
          node.role = "group";
          node.content = { kind: "group", semanticRole: chart ? "chart-geometry" : e.type === "diagram" ? "diagram" : "layout",
            children: layer(members, { x: b.x + origin.x, y: b.y + origin.y }) };
        } else if (fallback) {
          const reason = fallback.reason.includes("clip-path") ? "complex-clip" : "unsupported-filter";
          node.output = { mode: "local-raster", fallback: { sourceRef: "html", region: box, reason,
            assetRef: asset(e.src), dpi: fallback.dpi, impact: "noneditable-region",
            attempted: ["native", "vector"], detail: fallback.reason } };
          node.content = { kind: "fragment", sourceRef: "html", region: box };
        } else {
          node.content = contentFor(e, b, { ...ctx, id, measurement, siblings });
          const c = node.content;
          if (c.kind === "chart") node.sourceRefs.push(c.sourceRef);
          if (c.kind === "image") node.output = assets[c.assetRef].mime === "image/svg+xml"
            ? { mode: "vector-media", assetRef: c.assetRef } : { mode: "replaceable-image" };
          if (["chart", "table", "connector"].includes(c.kind)) node.role = c.kind;
          if (c.kind === "text") node.role = textRoles.has(e.role) ? e.role : "body";
          if (e.role === "background") node.role = "background";
        }
        appearance(node, e, measurement);
        return node;
      });
    }
    const bg = slide.background;
    return { id: "s" + (index + 1), sourceRefs: ["html"], notes: slide.notes ?? "",
      background: bg?.type === "image" ? [{ type: "image", assetRef: asset(bg.src), fit: "fill" }] : paints(bg ?? {}),
      nodes: layer(slide.elements.filter(e => !nested.has(e.id)), { x: 0, y: 0 }) };
  });
  if (!Object.keys(styles).length) defaultStyle();
  const missing = Object.keys(styles).filter(k => !styles[k].faceRef);
  const colors = Object.fromEntries(Object.entries(tokens?.colors ?? {}).filter(([key, v]) =>
    /^[a-z0-9][a-z0-9_.-]{0,127}$/i.test(key) && hex(v)));
  const meta = { id: "html-deck", input: "html", title: manifest.deck.title || "HTML presentation",
    language: manifest.deck.language || "und", revision: parent ? parent.ir.meta.revision + 1 : 0,
    ...(parent && { parentSha256: parent.sha256 }) };
  const candidate = snapshot({ version: "1.0.0-draft.1", phase: missing.length ? "draft" : "resolved", meta, canvas,
    theme: { id: "html", colors: { text: "#111827", ...colors }, styles, spaces: {} }, sources, assets, faces, slides });
  return { ...candidate, bindings, missing };
}
