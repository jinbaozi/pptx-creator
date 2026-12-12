// Compare the chosen 1:1 layout with independently paged, active slides.
// DOM line bounds exclude strokes. Compare the centre on a zero-length axis.
export function layoutDrift(ir, slides) {
  const failures = [];
  const measured = new Map(slides.map(s => [s.slideId, new Map(s.components.map(c => [c.id, c.box]))]));
  for (const slide of ir.slides) {
    function visit(node, x, y) {
      const b = node.placement.box;
      if (!b) return;
      const actual = measured.get(slide.id)?.get(node.id);
      const line = node.content.kind === "connector";
      const offsets = actual && [x + b.x + b.w / 2 - actual.x - actual.w / 2, y + b.y + b.h / 2 - actual.y - actual.h / 2,
        line && !actual.w ? 0 : b.w - actual.w, line && !actual.h ? 0 : b.h - actual.h];
      if (!actual || offsets.some(delta => Math.abs(delta) > 0.01)) {
        failures.push({ severity: "error", code: "E_IR_LAYOUT_DRIFT", slideId: slide.id, componentId: node.id,
          message: `${node.id} differs from its measured layout`, offsets });
      }
      for (const child of node.content.children ?? []) visit(child, x + b.x, y + b.y);
    }
    for (const node of slide.nodes) visit(node, 0, 0);
  }
  return failures;
}
