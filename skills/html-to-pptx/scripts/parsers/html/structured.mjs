import { digest, requireIR } from "../../core/ir/value.mjs";
import { validateNativeChartData } from "../../lib/chart-renderer.mjs";

const hex = color => /^#[\da-f]{6}$/i.test(color);
const sides = ["Top", "Right", "Bottom", "Left"];
const axes = { min: "valAxisMinVal", max: "valAxisMaxVal", majorStep: "valAxisMajorUnit" };

function chartContent(element, { sources, sourceRef, id }) {
  // Reuse the workbook validator. Series order comes from the first data row.
  const data = validateNativeChartData(element);
  const categories = data[0].labels;
  const series = data.map(({ name, values }) => ({ name, values }));
  const dataSha256 = digest({ categories, series });
  const source = sources[sourceRef], key = "data-" + id;
  sources[key] = {
    type: "data", sha256: dataSha256, rights: source.rights,
    locator: source.locator + "#" + encodeURIComponent(element.id)
  };
  const style = element.style ?? {};
  const yAxis = Object.fromEntries(Object.entries(axes)
    .filter(([, prop]) => style[prop] !== undefined).map(([key, prop]) => [key, style[prop]]));
  return {
    kind: "chart", chartType: element.kind, sourceRef: key, dataSha256, categories, series,
    showLegend: style.showLegend !== false, showValues: style.showValues !== false,
    ...(Array.isArray(style.palette) && style.palette.length && style.palette.every(hex) ? { palette: style.palette } : {}),
    ...(Object.keys(yAxis).length ? { yAxis } : {})
  };
}

function projectChart(content, element) {
  const { series, categories, chartType, palette, yAxis } = content;
  const scalar = series.length === 1 && element.data[0].series === undefined;
  const style = element.style ??= {};
  element.kind = chartType;
  if (scalar) style.seriesName = series[0].name;
  for (const prop of ["showLegend", "showValues"]) style[prop] = content[prop];
  if (palette) style.palette = [...palette];
  for (const [key, prop] of Object.entries(axes)) {
    if (yAxis?.[key] !== undefined) style[prop] = yAxis[key];
    else delete style[prop];
  }
  element.data = categories.map((label, i) => {
    const { value, series: previous, ...row } = element.data[i] ?? {};
    return scalar ? { ...row, label, value: series[0].values[i] }
      : { ...row, label, series: Object.fromEntries(series.map(s => [s.name, s.values[i]])) };
  });
  validateNativeChartData(element);
}

function tableRows(element) {
  if (element.sections?.length) return element.sections.flatMap(section =>
    section.rows.map(row => ({ section: section.type, cells: row.cells })));
  const wrap = cells => cells.map(c => typeof c === "object" && c ? c : { text: String(c ?? "") });
  const rows = element.rows.map(cells => ({ section: "tbody", cells: wrap(cells) }));
  if (element.headers?.length) rows.unshift({ section: "thead", cells: wrap(element.headers) });
  return rows;
}

function cellStyle(style = {}) {
  const borders = {}, padding = {}, result = {};
  for (const side of sides) {
    const key = side.toLowerCase(), prop = "border" + side;
    const widthPx = style[prop + "Width"] ?? style.borderWidth;
    const color = style[prop + "Color"] ?? style.borderColor;
    if (widthPx > 0 && hex(color)) borders[key] = { color, widthPx };
    if (Number.isFinite(style["padding" + side])) padding[key] = style["padding" + side] * 4 / 3;
  }
  if (Object.keys(borders).length) result.borders = borders;
  if (Object.keys(padding).length === 4) result.padding = padding;
  if (["top", "middle", "bottom"].includes(style.verticalAlign)) result.verticalAlign = style.verticalAlign;
  const color = style.backgroundColor, transparency = style.backgroundTransparency;
  if (transparency === 100) result.fill = { type: "none" };
  else if (hex(color)) {
    const alpha = transparency ? Math.round(255 * (1 - transparency / 100)).toString(16).padStart(2, "0") : "";
    result.fill = { type: "solid", color: color + alpha };
  }
  return result;
}

export function structuredContent(element, context) {
  if (element.type === "chart") return chartContent(element, context);
  const { paragraph, pxX, pxY, measurement } = context;
  const rows = tableRows(element), cells = [], occupiedUntil = [], tracks = [];
  const measured = measurement?.table;
  const observed = measured?.sections?.flatMap(section => section.rows);
  for (const [row, { section, cells: entries }] of rows.entries()) {
    let column = 0;
    for (const [index, cell] of entries.entries()) {
      // Previous row spans may occupy columns even when this row contains no cell there.
      while (occupiedUntil[column] > row) column++;
      const { colspan: colSpan = 1, rowspan: rowSpan = 1 } = cell;
      requireIR(Number.isSafeInteger(colSpan) && colSpan > 0 && rows.length * (column + colSpan) <= 1_000_000,
        "table size", element.id);
      for (let i = column; i < column + colSpan; i++) {
        requireIR(!(occupiedUntil[i] > row), "table overlap", element.id);
        occupiedUntil[i] = row + rowSpan;
      }
      const measuredCell = observed?.[row]?.cells[index];
      if (colSpan === 1 && measuredCell?.px?.w > 0) tracks[column] = measuredCell.px.w;
      cells.push({
        row, column, rowSpan, colSpan, header: section === "thead" || measuredCell?.tagName === "th",
        paragraphs: cell.text || cell.runs?.some(r => r.text) ? [paragraph(cell)] : [], ...cellStyle(cell.style)
      });
      column += colSpan;
    }
  }
  function sizes(values, inches, convert, count, total) {
    if (values?.length === count && values.every(v => v > 0)) return values;
    if (inches?.length === count && inches.every(v => v > 0)) return inches.map(convert);
    return Array(count).fill(convert(total) / count);
  }
  // A colspan split evenly during measurement can distort unequal columns.
  // Prefer single-column evidence when it covers the full measured table.
  const widths = sizes(measured?.columnsPx, element.colW, pxX, occupiedUntil.length, element.w);
  const complete = widths.every((_, i) => tracks[i] > 0);
  const error = complete ? widths.reduce((sum, w, i) => sum + w - tracks[i], 0) : Infinity;
  return {
    kind: "table", cells, repeatHeaders: rows.filter(r => r.section === "thead").length,
    widthsPx: Math.abs(error) <= 0.5 ? tracks : widths,
    heightsPx: sizes(measured?.rowHeightsPx, element.rowH, pxY, rows.length, element.h),
    ...(element.caption ? { caption: element.caption } : {})
  };
}

export function projectStructured(content, element, { projectParagraph, inchX, inchY }) {
  if (content.kind === "chart") return projectChart(content, element);
  const rows = tableRows(element);
  const entries = rows.flatMap(row => row.cells);
  requireIR(entries.length === content.cells.length, "table binding", element.id);
  for (const [i, cell] of content.cells.entries()) {
    const target = entries[i];
    requireIR(cell.paragraphs.length <= 1, "table paragraph binding", element.id);
    if (cell.paragraphs.length) projectParagraph(cell.paragraphs[0], target);
    else { target.text = ""; delete target.runs; }
    if (cell.colSpan > 1) target.colspan = cell.colSpan;
    else delete target.colspan;
    if (cell.rowSpan > 1) target.rowspan = cell.rowSpan;
    else delete target.rowspan;
    const style = target.style ??= {};
    if (cell.verticalAlign) style.verticalAlign = cell.verticalAlign;
    if (cell.fill?.type === "none") style.backgroundTransparency = 100;
    if (cell.fill?.type === "solid") {
      const color = cell.fill.color;
      style.backgroundColor = color.slice(0, 7);
      style.backgroundTransparency = color.length === 9 ? 100 - parseInt(color.slice(7), 16) * 100 / 255 : 0;
    }
    for (const side of sides) {
      const key = side.toLowerCase(), stroke = cell.borders?.[key];
      if (cell.padding) style["padding" + side] = cell.padding[key] * 3 / 4;
      if (stroke) {
        style["border" + side + "Color"] = stroke.color;
        style["border" + side + "Width"] = stroke.widthPx;
      }
    }
  }
  element.colW = content.widthsPx.map(inchX);
  element.rowH = content.heightsPx.map(inchY);
  element.richRows = rows;
  element.headers = rows.filter(r => r.section === "thead").flatMap(r => r.cells.map(c => c.text));
  element.rows = rows.filter(r => r.section !== "thead").map(r => r.cells.map(c => c.text));
  if (!element.headers.length && element.sections?.length) element.headers = element.rows.shift();
  if (content.caption !== element.caption) {
    delete element.captionRuns;
    if (content.caption) element.caption = content.caption;
    else delete element.caption;
  }
}
