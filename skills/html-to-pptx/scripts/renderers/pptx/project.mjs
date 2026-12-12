import { pptxUnits } from "../../core/ir/geometry.mjs";
import { requireIR } from "../../core/ir/value.mjs";
import { projectStructured } from "../../parsers/html/structured.mjs";

const inch = emu => emu / 914400;
const axes = ["x", "y", "w", "h"];
const rgb = color => color.slice(0, 7);
const transparency = color => color.length === 9 ? (255 - parseInt(color.slice(7), 16)) * 100 / 255 : 0;
const commandKinds = { M: "move", L: "line", C: "cubic", Q: "quadratic", Z: "close" };

function projectFill(paint, style, background = false) {
  if (paint?.type === "solid") {
    if (background) style.color = rgb(paint.color);
    else {
      style.backgroundColor = style.fill = rgb(paint.color);
      style.transparency = transparency(paint.color);
    }
  } else if (["linear", "radial"].includes(paint?.type)) {
    style.gradient = { ...style.gradient, type: paint.type,
      ...(paint.type === "linear" && { angle: (paint.angleDeg + 270) % 360 }),
      stops: paint.stops.map(({ color, offset }) =>
        ({ color: rgb(color), position: offset * 100, transparency: transparency(color) })) };
  }
}

function projectTransform(node, e) {
  if (!node.transform) return;
  const [a, b, c, d] = node.transform.matrix;
  const flipH = Boolean(e.transform?.flipH), sign = flipH ? -1 : 1;
  const flipV = (a * d - b * c < 0) !== flipH;
  const rotate = Math.atan2(b * sign, a * sign) * 180 / Math.PI;
  e.rotate = rotate;
  if (e.transform) Object.assign(e.transform, { rotate, flipH, flipV });
}

function projectText(ir, paragraph, e) {
  const original = e.runs?.filter(r => typeof r === "string" ? r : r.text);
  const s = e.style ??= {};
  const text = paragraph.runs.map(run => run.text).join("");
  e.text = text;
  function assign(target, run) {
    const t = ir.theme.styles[run.styleRef];
    Object.assign(target, { fontSize: t.sizePx * 0.75, fontFamily: t.families.join(", "),
      fontWeight: t.weight, color: t.color, italic: t.italic, fontStyle: t.italic ? "italic" : "normal" });
    if (t.letterSpacingPx != null) target.charSpacing = t.letterSpacingPx * 0.75;
    if (run.link?.url) target.hyperlink = { ...target.hyperlink, url: run.link.url };
  }
  if (paragraph.runs.length === 1) assign(s, paragraph.runs[0]);
  if (e.type === "text") {
    s.align = paragraph.align;
    if (s.lineHeightPt > 0) s.lineHeightPt = paragraph.lineHeightPx * 0.75;
  }
  if (original?.length || paragraph.runs.length > 1) {
    e.runs = paragraph.runs.map((r, i) => {
      const target = typeof original?.[i] === "object" ? original[i] : {};
      target.text = r.text;
      assign(target.style ?? target, r);
      return target;
    });
  }
}

// The V2 renderer and its independent audits consume the same projection.
// Bindings retain source IDs, Office-specific options and audit provenance.
// All drawing objects are enumerated in IR paint order, including nested groups.
export function projectPptx({ ir, bindings }, source) {
  const units = pptxUnits(ir.canvas);
  const projectParagraph = (p, cell) => projectText(ir, p, cell);
  const inchX = px => px / 96, inchY = inchX;
  function elements(nodes, origin = { x: 0, y: 0 }) {
    return nodes.flatMap(node => {
      const e = structuredClone(bindings.get(node.id));
      requireIR(e, "missing Office binding", node.id);
      const c = node.content;
      const b = { ...node.placement.box };
      b.x += origin.x;
      b.y += origin.y;
      if (c.kind === "connector") {
        const start = (p, length, direction) => p + (direction < 0 ? length : direction === 0 ? length / 2 : 0);
        const a = c.from.at ?? { x: start(b.x - origin.x, b.w, e.w), y: start(b.y - origin.y, b.h, e.h) };
        const z = c.to.at ?? { x: a.x + Math.sign(e.w) * b.w, y: a.y + Math.sign(e.h) * b.h };
        Object.assign(b, { x: a.x + origin.x, y: a.y + origin.y, w: z.x - a.x, h: z.y - a.y });
      }
      const emu = units.box(b);
      for (const key of axes) e[key] = inch(emu[key]);
      projectTransform(node, e);
      if (node.stroke) {
        const s = e.style ??= {};
        if (c.kind === "connector") Object.assign(s, { color: node.stroke.color, width: node.stroke.widthPx * 0.75 });
        else Object.assign(s, { borderColor: node.stroke.color, borderWidth: node.stroke.widthPx * 0.75 });
      }
      switch (c.kind) {
        case "group": {
          const children = elements(c.children, b);
          if (e.type === "group") {
            e.children = children.map(child => child.id);
            return [e, ...children];
          }
          e.projectedChildren = children;
          break;
        }
        case "text":
          requireIR(c.paragraphs.length === 1, "HTML paragraph binding", node.id);
          projectParagraph(c.paragraphs[0], e);
          e.style.valign = c.verticalAlign;
          break;
        case "chart":
        case "table":
          projectStructured(c, e, { projectParagraph, inchX, inchY });
          break;
        case "image":
          e.src = ir.assets[c.assetRef].path;
          if (c.alt) e.alt = c.alt;
          if (c.crop) {
            const sourceW = e.w / c.crop.w, sourceH = e.h / c.crop.h;
            e.sizing = { type: "crop", sourceW, sourceH, w: e.w, h: e.h,
              x: c.crop.x * sourceW, y: c.crop.y * sourceH };
          }
          break;
        case "fragment":
          e.src = ir.assets[node.output.fallback.assetRef].path;
          break;
        case "shape":
          e.shape = c.preset;
          projectFill(node.fills?.[0], e.style ??= {});
          break;
        case "vector":
          e.customGeometry = c.geometry.commands.map(({ op, args }) => ({
            kind: commandKinds[op], points: Array.from({ length: args.length / 2 }, (_, i) => ({ x: args[i*2], y: args[i*2+1] }))
          }));
          projectFill(node.fills?.[0], e.style ??= {});
          break;
      }
      return [e];
    });
  }

  // V2 declares the wide slide at 13.333 in. Office rounds 40/3 in to a
  // 1281 px PDF raster at 96 dpi. Keep its physical page preset unchanged.
  return { ...source,
    deck: { ...source.deck, title: ir.meta.title, language: ir.meta.language,
      size: { ...source.deck.size } },
    slides: ir.slides.map((s, i) => {
      const template = source.slides[i];
      const background = structuredClone(template.background ?? {});
      const paint = s.background?.[0];
      if (paint?.type === "image") background.src = ir.assets[paint.assetRef].path;
      else projectFill(paint, background, true);
      return { ...template, background, notes: s.notes, elements: elements(s.nodes) };
    })
  };
}
