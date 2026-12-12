import { escapeHtml } from "./utils.mjs";

const NATIVE_KINDS = new Set(["horizontalBar", "groupedBar", "stackedBar", "line", "area"]);
const number = (value) => Number(value.toPrecision(12));
const coordinate = (value) => Number(value.toFixed(4));

/** One numeric domain, shared by the static preview and the native chart marker. */
export function chartModel(chart, tokens) {
  if (!Array.isArray(chart.data) || !chart.data.length) throw new Error("Chart data must not be empty");
  const names = chart.data[0].series ? Object.keys(chart.data[0].series) : ["Value"];
  const rows = chart.data.map((point) => ({ label: point.label, values: names.map((name) => point.series ? point.series[name] : point.value) }));
  if (rows.some((row) => row.values.some((value) => !Number.isFinite(value)))
    || chart.data.some((point) => point.series && (Object.keys(point.series).length !== names.length || names.some((name) => !Object.hasOwn(point.series, name))))) {
    throw new Error("Chart series must have identical keys and finite values");
  }
  const limits = chart.kind === "stackedBar"
    ? rows.flatMap((row) => [row.values.filter((v) => v < 0).reduce((a, b) => a + b, 0), row.values.filter((v) => v > 0).reduce((a, b) => a + b, 0)])
    : rows.flatMap((row) => row.values);
  let low = Math.min(0, ...limits);
  let high = Math.max(0, ...limits);
  if (low === high) high = 1;
  const rawStep = (high - low) / 5;
  const power = 10 ** Math.floor(Math.log10(rawStep));
  if (!Number.isFinite(rawStep) || rawStep <= 0 || !Number.isFinite(power) || power <= 0) throw new Error("Chart domain exceeds representable numeric precision");
  const step = [1, 2, 2.5, 5, 10].find((v) => v * power >= rawStep) * power;
  low = number(Math.floor(low / step) * step);
  high = number(Math.ceil(high / step) * step);
  if (!Number.isFinite(low) || !Number.isFinite(high) || high <= low) throw new Error("Chart domain exceeds representable numeric precision");
  const ticks = Array.from({ length: Math.round((high - low) / step) + 1 }, (_, index) => number(low + step * index));
  const basePalette = [tokens.colors.primary, tokens.colors.accent, tokens.colors.positive, tokens.colors.text, tokens.colors.muted, tokens.colors.border];
  const palette = Array.from({length: Math.max(6, names.length)}, (_, i) => basePalette[i % basePalette.length]);
  const spec = {
    kind: chart.kind,
    renderMode: NATIVE_KINDS.has(chart.kind) ? "native" : "fidelity-first",
    data: chart.data.map(({ label, value, series }) => ({ label, ...(series ? { series } : { value }) })),
    style: { palette, showLegend: names.length > 1, showValues: true, labelColor: tokens.colors.text,
      fontFamily: tokens.fonts.body.split(",")[0].replaceAll(/['"]/g, "").trim(),
      valAxisMinVal: low, valAxisMaxVal: high, valAxisMajorUnit: number(step),
      catAxisLabelFontSize: 12, valAxisLabelFontSize: 12 }
  };
  return { rows, names, low, high, ticks, palette, spec };
}

export function renderChartPreview(chart, tokens, id) {
  const model = chartModel(chart, tokens);
  const { rows, names, low, high, ticks, palette } = model;
  const width = 900, height = 480;
  const plot = { x: chart.kind === "horizontalBar" ? 210 : 82, y: 44, w: chart.kind === "horizontalBar" ? 600 : 750, h: 340 };
  const bandFill = 0.7;
  model.spec.style.previewPlot = { width, height, ...plot, bandFill };
  const sx = (v) => plot.x + ((v - low) / (high - low)) * plot.w;
  const sy = (v) => plot.y + plot.h - ((v - low) / (high - low)) * plot.h;
  let serial = 0;
  const text = (key, x, y, value, anchor = "middle", fill = tokens.colors.text) => `<text data-chart-key="${key}" x="${coordinate(x)}" y="${coordinate(y)}" text-anchor="${anchor}" fill="${escapeHtml(fill)}" font-size="18" data-pptx-id="${id}-label-${++serial}" data-pptx-kind="text" data-type-tier="label" data-qa-region="content">${escapeHtml(String(value))}</text>`;
  const line = (x1, y1, x2, y2, stroke = tokens.colors.border) => `<line x1="${coordinate(x1)}" y1="${coordinate(y1)}" x2="${coordinate(x2)}" y2="${coordinate(y2)}" stroke="${escapeHtml(stroke)}" stroke-width="1"/>`;
  const rect = (x, y, w, h, color, value) => `<rect x="${coordinate(x)}" y="${coordinate(y)}" width="${coordinate(Math.max(0, w))}" height="${coordinate(Math.max(0, h))}" fill="${escapeHtml(color)}" data-value="${value}"/>`;
  const parts = [];
  if (chart.kind === "kpiGroup") {
    let index = 0;
    rows.forEach((row, i) => row.values.forEach((value, seriesIndex) => {
      const x = 30 + (index % 3) * 290;
      const y = 60 + Math.floor(index / 3) * 100;
      const label = names.length > 1 ? `${row.label} / ${names[seriesIndex]}` : row.label;
      parts.push(text(`kpi-${i}-${seriesIndex}`, x, y, label, "start"), text(`value-${i}-${seriesIndex}`, x, y + 32, value, "start", palette[seriesIndex]));
      index++;
    }));
  } else {
    const horizontal = chart.kind === "horizontalBar";
    for (const [i, tick] of ticks.entries()) {
      parts.push(horizontal ? line(sx(tick), plot.y, sx(tick), plot.y + plot.h) : line(plot.x, sy(tick), plot.x + plot.w, sy(tick)));
      parts.push(horizontal ? text(`tick-${i}`, sx(tick), plot.y + plot.h + 28, tick) : text(`tick-${i}`, plot.x - 12, sy(tick) + 6, tick, "end"));
    }
    parts.push(horizontal ? line(sx(0), plot.y, sx(0), plot.y + plot.h, tokens.colors.text) : line(plot.x, sy(0), plot.x + plot.w, sy(0), tokens.colors.text));
    if (["line", "area", "sparkline"].includes(chart.kind)) {
      names.forEach((name, seriesIndex) => {
        const points = rows.map((row, i) => [plot.x + plot.w * (rows.length === 1 ? 0.5 : i / (rows.length - 1)), sy(row.values[seriesIndex])]);
        const path = points.map(([x, y], i) => `${i ? "L" : "M"}${coordinate(x)} ${coordinate(y)}`).join(" ");
        if (chart.kind === "area") parts.push(`<path d="M${points[0][0]} ${sy(0)} ${path.replace(/^M/, "L")} L${points.at(-1)[0]} ${sy(0)} Z" fill="${palette[seriesIndex]}" fill-opacity="0.22"/>`);
        parts.push(`<path d="${path}" fill="none" stroke="${palette[seriesIndex]}" stroke-width="3"/>`);
        points.forEach(([x, y], i) => {
          parts.push(`<circle cx="${coordinate(x)}" cy="${coordinate(y)}" r="4" fill="${palette[seriesIndex]}"/>`, text(`value-${i}-${seriesIndex}`, x, y - 10, rows[i].values[seriesIndex]));
        });
      });
      rows.forEach((row, i) => parts.push(text(`category-${i}`, plot.x + plot.w * (rows.length === 1 ? 0.5 : i / (rows.length - 1)), plot.y + plot.h + 30, row.label)));
    } else {
      const band = (horizontal ? plot.h : plot.w) / rows.length;
      rows.forEach((row, i) => {
        let positive = 0, negative = 0;
        row.values.forEach((value, j) => {
          const stacked = chart.kind === "stackedBar";
          const start = stacked ? (value < 0 ? negative : positive) : 0;
          const end = start + value;
          if (value < 0) negative = end; else positive = end;
          if (horizontal) {
            const barHeight = band * bandFill / names.length;
            const y = plot.y + i * band + band * (1 - bandFill) / 2 + j * barHeight;
            parts.push(rect(Math.min(sx(start), sx(end)), y, Math.abs(sx(end) - sx(start)), barHeight, palette[j], value));
            parts.push(text(`value-${i}-${j}`, sx(end) + (value < 0 ? -8 : 8), y + barHeight / 2 + 6, value, value < 0 ? "end" : "start"));
          } else {
            const w = band * bandFill / (stacked ? 1 : names.length);
            const x = plot.x + i * band + band * (1 - bandFill) / 2 + (stacked ? 0 : j * w);
            parts.push(rect(x, Math.min(sy(start), sy(end)), w, Math.abs(sy(end) - sy(start)), palette[j], value));
            parts.push(text(`value-${i}-${j}`, x + w / 2, stacked ? (sy(start) + sy(end)) / 2 + 6 : sy(end) + (value < 0 ? 20 : -8), value));
          }
        });
        parts.push(horizontal ? text(`category-${i}`, plot.x - 12, plot.y + (i + 0.5) * band + 6, row.label, "end") : text(`category-${i}`, plot.x + (i + 0.5) * band, plot.y + plot.h + 30, row.label));
      });
    }
    if (names.length > 1) names.forEach((name, i) => parts.push(text(`legend-${i}`, 30 + i * 145, height - 18, name, "start", palette[i])));
  }
  return { ...model, html: `<svg viewBox="0 0 ${width} ${height}" width="100%" height="100%" role="img" aria-label="${escapeHtml(rows.map((r) => `${r.label}: ${r.values.join(", ")}`).join("; "))}" style="font-family:${escapeHtml(tokens.fonts.body)}">${parts.join("")}</svg>` };
}
