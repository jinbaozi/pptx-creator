import { requireIR } from "../../core/ir/value.mjs";

// Keep candidate routes and OCR provenance in their validated analysis bindings.
// All object geometry, content and paint come from the frozen snapshot.
export function projectImage({ ir }, analysis) {
  const slides = ir.slides.map((page, index) => {
    const plan = analysis.slides[index];
    requireIR(plan?.id === page.id, "slide binding", page.id);
    const byId = new Map(plan.objects.map(item => [item.id, item]));
    const objects = page.nodes.flatMap(node => {
      const binding = byId.get(node.id);
      if (!binding && !byId.size && node.role === "background") return [];
      requireIR(binding, "object binding", node.id);
      const box = node.placement.box;
      const obj = { ...binding };
      const content = node.content;
      if (content.kind === "text") {
        const [paragraph] = content.paragraphs;
        const [run] = paragraph.runs;
        const style = ir.theme.styles[run.styleRef];
        const offset = node.transform?.matrix[4] ?? 0;
        obj.renderBox = { ...box, x: box.x + offset };
        obj.text = run.text;
        obj.style = { ...obj.style, align: paragraph.align, fontFamily: style.families[0],
          fontWeight: style.weight, fontSizePt: style.sizePx * 0.75, color: style.color,
          charSpacingPt: style.letterSpacingPx * 0.75, lineSpacingPt: paragraph.lineHeightPx * 0.75 };
      } else {
        obj.pixelBox = box;
        if (content.kind === "shape" || content.kind === "vector") {
          if (content.kind === "vector") {
            obj.polygon = content.geometry.commands.slice(0, -1).map(({ args: [x, y] }) => ({ x, y }));
          } else obj.shape = content.preset;
          const fill = node.fills?.[0];
          if (fill?.type === "linear") obj.gradient = {
            type: "linear", angle: fill.angleDeg, stops: fill.stops.map(({ offset, color }) => ({ position: offset, color }))
          };
          obj.fill = !!node.fills?.length;
          obj.borderWidthPx = node.stroke?.widthPx ?? 0;
          obj.color = fill?.color ?? fill?.stops?.[0].color ?? node.stroke?.color;
        } else if (content.kind === "connector") {
          obj.color = node.stroke.color;
          obj.widthPx = node.stroke.widthPx;
          obj.direction = content.from.at.x === content.to.at.x ? "vertical" : "horizontal";
        } else if (content.kind === "fragment") {
          obj.asset = ir.assets[node.output.fallback.assetRef].path;
        } else requireIR(false, "unsupported image layer", node.id);
      }
      return [obj];
    });
    return { ...plan, background: page.background[0].color, objects };
  });
  return { ...analysis, deck: { ...analysis.deck, title: ir.meta.title }, slides };
}
