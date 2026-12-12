import { requireIR } from "./value.mjs";

export function gridBox({ width, height, grid }, area, path = "/canvas/grid") {
  const { margin: m, columns, baseline, gap } = grid;
  const unit = (width - m.left - m.right - (columns - 1) * gap) / columns;
  requireIR(unit > 0 && height > m.top + m.bottom, "grid", path);
  if (!area) return;
  const { column, span, row, rows } = area;
  const y = m.top + (row - 1) * baseline;
  requireIR(column + span - 1 <= columns && y + rows * baseline <= height - m.bottom, "grid", path);
  return { x: m.left + (column - 1) * (unit + gap), y, w: span * unit + (span - 1) * gap, h: rows * baseline };
}

export function anchoredBox(box, width, anchor) {
  const fraction = { left: 0, center: 0.5, right: 1 }[anchor];
  requireIR(Number.isFinite(fraction) && Number.isFinite(width) && width > 0, "anchor", "/placement/box");
  return { ...box, x: box.x + (box.w - width) * fraction, w: width };
}

export function pptxUnits({ width, height }, target = { width: width * 9525, height: height * 9525 }) {
  const sx = target.width / width, sy = target.height / height;
  requireIR(sx > 0 && sy > 0 && Number.isFinite(sx + sy) &&
    Math.abs(sx - sy) <= 0.5 / width + 0.5 / height, "aspect ratio", "/canvas");
  function round(v) {
    const i = Math.sign(v) * Math.round(Math.abs(v));
    requireIR(Number.isSafeInteger(i), "unit overflow", "/canvas");
    return i || 0;
  }
  return {
    box({ x, y, w, h }) {
      const left = round(x * sx), top = round(y * sy);
      return { x: left, y: top, w: round((x + w) * sx) - left, h: round((y + h) * sy) - top };
    },
    font: px => round(px * sy / 127)
  };
}
