import { claimAttrs, claimText, componentAttrs as attrs } from "../../lib/component-metadata.mjs";
import { renderChartPreview } from "../../lib/chart-preview.mjs";
import { renderDeckShell } from "../../lib/deck-shell.mjs";
import { escapeHtml as esc } from "../../lib/utils.mjs";

const children = node => node.content.children;
const join = items => items.join("");
const value = content => content.paragraphs.map(p => join(p.runs.map(run => run.text))).join("\n");
const box = (node, css, body, tag = "article") =>
  `<${tag} class="${css}" data-qa-box ${attrs(node.id, "shape")}>${body}</${tag}>`;

function connectors(slide, lines, canvas, authored) {
  const marker = authored ? 4 : 10;
  // Static geometry for script-free consumers. The player refreshes anchors after layout.
  const width = canvas.width - canvas.grid.margin.left - canvas.grid.margin.right;
  const y = canvas.height / 2, gap = 42;
  const paths = lines.map(({ id, content: { from, to } }, i) => {
    const start = (i + 1) * (width + gap) / (lines.length + 1) - gap;
    const d = [0, gap / 2, gap / 2, gap].map((offset, j) =>
      `${j ? "L" : "M"} ${Number((start + offset).toFixed(3))} ${y}`).join(" ");
    return `<path data-connector data-source-id="${esc(from.nodeRef)}" data-target-id="${esc(to.nodeRef)}"
      data-source-anchor="right" data-target-anchor="left" data-connector-route="orthogonal"
      ${attrs(id, "line")} d="${d}" fill="none" stroke="var(--color-primary)" stroke-width="4" vector-effect="non-scaling-stroke" marker-end="url(#arrow-${esc(slide.id)})"></path>`;
  });
  return `<svg class="connector-layer" viewBox="0 0 ${width} ${canvas.height}" preserveAspectRatio="none" aria-hidden="true">
    <defs><marker id="arrow-${esc(slide.id)}" viewBox="0 0 10 10" markerWidth="${marker}" markerHeight="${marker}" refX="8" refY="5" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="var(--color-primary)"></path></marker></defs>
    ${join(paths)}</svg>`;
}

function renderSlide(doc, slide, layout, variant, order, density) {
  const { ir, authored, bindings, sourceIds } = doc;
  const { type, composition, goal } = layout;
  const refs = node => node.sourceRefs.map(key => sourceIds[key]).filter(Boolean);
  const ids = items => esc([...new Set(items.flatMap(refs))].join(" "));
  const [title, ...rest] = slide.nodes;
  const subtitle = rest[0]?.role === "subtitle" ? rest.shift() : null;
  const groups = rest.filter(n => n.role === "group");
  const cover = type === "cover";
  const id = slide.id;
  function text(node, tag = "p", css = "", qaRegion = "content", prefix = "") {
    if (!node) return "";
    const { factStatus } = bindings[node.id];
    const claim = { factStatus, sourceRefs: refs(node), text: value(node.content) };
    const extra = node === title ? 'data-max-lines="2"' : factStatus ? claimAttrs(claim) : "";
    const meta = { typeTier: node.content.paragraphs[0].runs[0].styleRef.split("-")[0], qaRegion };
    const motion = slide.motions.find(m => m.targetRef === node.id);
    const role = (node.role === "metric" ? ' data-layout-role="metric"' : "") +
      (motion ? ` data-fade="${motion.durationMs}" data-easing="${motion.easing.bezier.join(",")}"` : "");
    return `<${tag}${css ? ` class="${css}"` : ""}${role} ${attrs(node.id, "text", extra, meta)}>${prefix}${factStatus ? claimText(claim) : esc(claim.text)}</${tag}>`;
  }
  const fact = n => text(n, "p", "fact-line");
  const items = list => join(list.map(n => text(n, "li", "fact-line")));
  const region = cover ? "content" : "header";
  const lead = (!authored && (cover || variant.showEyebrow !== false) ? `<div class="eyebrow">${esc(cover ? goal : type)}</div>` : "") +
    text(title, "h1", "slide-title", region) + text(subtitle, "p", "slide-kicker", region);

  function visual([node, caption]) {
    const c = node.content;
    const summary = box(caption, "card caption-card" + (c.kind === "group" ? "" : " structured-caption"),
      join(children(caption).map(n => n.role === "label" ? text(n, "h2") : fact(n))));
    if (c.kind === "group") {
      const [image] = children(node);
      const { assetRef, alt, fit } = image.content;
      const { point } = bindings[image.id];
      const position = [point.x, point.y].map(v => Math.round(v * 100) + "%").join(" ");
      const img = `<img src="${esc(ir.assets[assetRef].path)}" alt="${esc(alt)}" data-object-fit="${fit}" data-object-position="${position}" style="object-fit:${fit};object-position:${position}" ${attrs(image.id, "image")}>`;
      return `<div class="image-layout">${box(node, "card image-frame", img, "figure")}${summary}</div>`;
    }
    let html;
    if (c.kind === "table") {
      const rows = c.heightsPx.map(() => []);
      for (const cell of c.cells) {
        const key = cell.row + "-" + cell.column;
        const claim = { text: value(cell), factStatus: bindings[node.id].statuses[key], sourceRefs: refs(cell) };
        rows[cell.row].push(cell.header ? `<th scope="${cell.row ? "row" : "col"}">${esc(claim.text)}</th>` :
          `<td class="fact-line" ${attrs(node.id + "-" + key, "text", claimAttrs(claim))}>${claimText(claim)}</td>`);
      }
      const tr = row => `<tr>${join(row)}</tr>`;
      html = `<table class="card data-table" data-qa-box ${attrs(node.id, "table", `data-source-ids="${ids(c.cells.filter(cell => !cell.header))}"`)}>
        <thead>${tr(rows.shift())}</thead><tbody>${join(rows.map(tr))}</tbody></table>`;
    } else {
      const kind = c.chartType === "kpi" ? "kpiGroup" : c.chartType;
      const data = c.categories.map((label, i) => bindings[node.id].seriesMode
        ? { label, series: Object.fromEntries(c.series.map(s => [s.name, s.values[i]])) } : { label, value: c.series[0].values[i] });
      const fonts = { body: Object.entries(ir.theme.styles).find(([key]) => key.split("-")[0] === "body")[1].families.map(f => f.includes(" ") ? '"' + f + '"' : f).join(", ") };
      const preview = renderChartPreview({ kind, data }, { colors: ir.theme.colors, fonts }, node.id);
      const label = esc(kind + "：" + c.categories.join("，"));
      const metadata = `data-pptx-chart="${esc(JSON.stringify(preview.spec))}" data-chart-label="${label}" data-source-ids="${ids([node])}" aria-label="${label}"`;
      html = `<div class="native-chart has-chart-preview" data-qa-box ${attrs(node.id, "chart", metadata)}>${preview.html}</div>`;
    }
    return `<div class="structured-visual-layout ${c.kind}-visual-layout">${html}${summary}</div>`;
  }

  function body() {
    const [first, ...others] = rest;
    const each = fn => join(groups.map((g, i) => fn(g, children(g), i)));
    switch (type) {
      case "cover": return lead + each((g, parts) => box(g, "cover-meta", join(parts.map(n => text(n, "span", "meta-pill"))), "div"));
      case "statement": return box(first, "card statement-panel", text(children(first)[0], "p", "statement-text fact-line"));
      case "bullets": return `<ol class="bullet-list">${each((g, [number, point]) =>
        box(g, "bullet-item", text(number, "span", "bullet-number") + fact(point), "li"))}</ol>`;
      case "comparison": return `<div class="cards-grid cols-2">${each((g, [label, ...points], i) =>
        box(g, "card comparison-card" + (i ? " is-highlight" : ""), text(label, "h2") + `<ul class="compact-list">${items(points)}</ul>`))}</div>`;
      case "metrics": return `<div class="cards-grid cols-${groups.length === 2 ? 2 : 3} metrics-grid">${each((g, [metric, label, detail]) =>
        box(g, "card metric-card", `<div>${text(metric, "div", "metric-value")}${text(label, "div", "metric-label")}</div>` + text(detail, "p", "metric-detail")))}</div>`;
      case "process": return `<div class="process-wrap"><div class="process-grid" style="--step-count:${groups.length}">${each((g, [index, label, copy]) =>
        box(g, "card process-card", text(index, "span", "process-index") + text(label, "h2") + fact(copy)))}</div>
        ${connectors(slide, rest.filter(n => n.role === "connector"), ir.canvas, authored)}</div>`;
      case "timeline": return `<div class="timeline" style="--milestone-count:${groups.length}">${each((g, [when, label, copy], i) =>
        box(g, "milestone", (authored ? "" : `<span class="milestone-dot" ${attrs(id + "-milestone-dot-" + (i + 1), "shape")}></span>`) +
          text(when, "div", "milestone-label") + text(label, "h3") + fact(copy)))}</div>`;
      case "quote": {
        const [quote, by] = children(first);
        return box(first, "card quote-card", (authored ? "" : '<span class="quote-mark" aria-hidden="true">“</span>') +
          text(quote, "p", "quote-text fact-line") + text(by, "footer", "quote-attribution", "content", authored ? "" : "— "), "blockquote");
      }
      case "image": return visual(rest);
      case "closing": return text(first, "div", "closing-action fact-line") +
        (others.length ? `<ul class="compact-list" style="margin-top:30px">${items(others)}</ul>` : "");
      default: throw Error("Unknown slide type " + type);
    }
  }

  const labels = slide.sourceRefs.filter(k => sourceIds[k]).map(k => esc(ir.sources[k].label)).join(" · ");
  const sources = labels ? "来源：" + labels : "";
  const decor = name => `<div class="slide-decoration slide-decor-${name}" ${attrs(id + "-decor-" + name, "shape", 'data-layout-role="decoration" aria-hidden="true"', { qaRegion: "decoration" })}></div>`;
  const classic = authored ? "" : (cover || type === "closing" || variant.ambientDecoration ? decor("orb") : "") +
    (cover ? decor("rule") : type === "closing" ? decor("band") : "");
  const footer = authored ? "" : `<footer class="slide-footer" data-qa-footer>
    <span class="source-list" ${attrs(id + "-sources", "text", 'data-layout-role="source"', { typeTier: "source", qaRegion: "footer" })}>${sources}</span>
    <span class="folio" ${attrs(id + "-folio", "text", 'data-layout-role="slide-number"', { typeTier: "source", qaRegion: "footer" })}>${order} / ${ir.slides.length}</span></footer>`;
  const design = authored ? ` data-design="${esc(ir.theme.id)}" data-writing-style="${slide.writing_style}" data-grid-columns="${ir.canvas.grid.columns}"` : "";
  return `
  <section class="pptx-slide ${type}-slide variant-${variant.id ?? type} density-${density}" id="${esc(id)}" data-slide-id="${esc(id)}" data-composition-alignment="${composition.alignment ?? "start"}" data-main-region="${composition.mainRegion ?? "balanced"}" data-composition-spacing="${variant.spacing ?? "normal"}" data-slide-order="${order}" data-slide-type="${type}" data-layout-archetype="${esc(slide.layout)}" data-layout-variant="${esc(variant.id ?? type)}" data-layout-family="${esc(variant.family ?? type)}" data-layout-silhouette="${esc(variant.silhouette ?? variant.id ?? type)}"${design} aria-hidden="${order === 1 ? "false" : "true"}">
    ${classic}
    <div class="slide-shell">
      ${cover ? "" : `<header>${lead}</header>`}
      <main class="${cover ? "" : "slide-body"}" data-qa-content-root>${body()}</main>
      ${footer}
      <aside class="speaker-notes" aria-hidden="true">${esc(slide.notes)}${authored && sources ? "\n" + sources : ""}</aside>
    </div>
  </section>`;
}

export function htmlDocument(doc, layouts, variants, policy, repairLevel) {
  const { meta, slides } = doc.ir;
  const density = policy.renderControls?.informationDensity ?? "balanced";
  const html = slides.map((s, i) => renderSlide(doc, s, layouts[i], variants.get(s.id) ?? {}, i + 1, density)).join("\n");
  return renderDeckShell({ deck: meta, slides }, repairLevel, html, policy);
}
