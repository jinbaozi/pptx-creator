import { digest, freeze } from "../../core/ir/value.mjs";
import { snapshot } from "../../core/ir/snapshot.mjs";
import { policy } from "../../core/writing-styles/lint.mjs";
import { irRenderer } from "../../core/design-system/plan-theme.mjs";
import { sha256Text } from "../../lib/utils.mjs";

const families = stack => [...new Set(stack.split(",").map(f => f.trim().replace(/^["']|["']$/g, "")).filter(Boolean))];
const planRef = "input-plan";

function typography(tokens, design, language) {
  const styles = {}, leading = {};
  // Noto CJK ascenders and descenders exceed the Latin display line box.
  const minimum = /^(zh|ja|ko)/i.test(language) ? 1.45 : 0;
  for (const [tier, sizePx] of Object.entries(tokens.type)) {
    const heading = ["display", "title", "section"].includes(tier);
    const base = design?.theme.styles[tier];
    styles[tier] = {
      families: families(heading ? tokens.fonts.display : tokens.fonts.body), sizePx,
      weight: base?.weight ?? (heading ? 700 : 400), color: { token: tier === "label" ? "muted" : "text" },
      letterSpacingPx: base ? base.letterSpacingPx / base.sizePx * sizePx : 0, features: ["tnum"]
    };
    const ratio = base ? design.lineHeights[tier] / base.sizePx : (heading ? 1.1 : 1.35);
    leading[tier] = Math.ceil(Math.max(minimum, ratio) * sizePx);
  }
  return { styles, leading };
}

// Keep Plan IDs outside the registry key namespace. Even reserved JS property names
// are valid external identifiers. A pointer into the locked plan is evidence of
// the supplied record only, never a claim that an external source was verified.
export function planToIR(plan, model, theme, tokens, localized) {
  const authored = plan.designIntent.lock.rendererVersion === irRenderer;
  const { design } = theme;
  const { styles, leading } = typography(tokens, design, plan.deck.language);
  const { canvasX: x, canvasY: y, gap } = tokens.space;
  const columns = design?.canvas.grid.columns ?? 12;
  const grid = { columns, gap, baseline: design?.canvas.grid.baseline ?? 8, margin: { left: x, right: x, top: y, bottom: y } };
  const canvas = { ...plan.deck.size, grid };
  const sourceIds = Object.fromEntries(plan.sources.map((s, i) => ["src-" + i, s.id]));
  const sourceKeys = new Map(Object.entries(sourceIds).map(([key, id]) => [id, key]));
  const refs = list => [...new Set((list ?? []).map(id => sourceKeys.get(id)))];
  const planHash = sha256Text(JSON.stringify(plan, null, 2) + "\n");
  const sources = { [planRef]: { type: "plan", locator: "presentation-plan.json", sha256: planHash, rights: "provided" } };
  plan.sources.forEach((s, i) => {
    sources["src-" + i] = {
      type: s.sha256 ? "text" : "plan", rights: "provided", label: s.label,
      locator: s.sha256 && s.locator ? s.locator : "presentation-plan.json#/sources/" + i,
      sha256: s.sha256 ?? digest(s),
      factStatus: ({ inferred: "hypothesis", unverified: "uncertain", placeholder: "uncertain" })[s.factStatus] ?? s.factStatus
    };
  });
  const assets = { plan: { path: "presentation-plan.json", mime: "application/json", sourceRef: planRef, sha256: planHash } };
  const media = new Map(localized.map((asset, i) => {
    const key = "media-" + i;
    assets[key] = { path: asset.outputPath, mime: asset.mime, sha256: asset.sha256, sourceRef: sourceKeys.get(asset.sourceRef) ?? planRef };
    return [asset.id, { key, asset }];
  }));

  const ids = new Set(plan.slides.map(s => s.id));
  const bindings = {};
  const slides = model.slides.map((slide, index) => {
    const { content: c, type, id } = slide;
    const sourceRefs = refs(slide.sourceRefs);
    if (!sourceRefs.length) sourceRefs.push(planRef);
    const writing_style = plan.slides[index].writing_style ?? plan.designIntent.writing_style ?? policy.default;
    const align = slide.composition.alignment === "center" || (authored && theme.id === "keynote-black") ? "center" : "left";
    const gridArea = (column = 1, span = columns, row = 1, rows = 1) => ({ grid: { column, span, row, rows } });
    function node(slot, role, content, binding = {}, references = sourceRefs) {
      const key = id + "-" + slot;
      let name = key;
      for (let n = 0; name.length > 128 || ids.has(name); n++) name = "node-" + digest([key, n]);
      ids.add(name);
      bindings[name] = binding;
      return { id: name, role, sourceRefs: references.length ? references : [planRef], placement: gridArea(), content };
    }
    function paragraph(text, tier) {
      return { runs: [{ text, styleRef: tier }], align, lineHeightPx: leading[tier] };
    }
    function text(slot, role, value, tier = "body", claim) {
      return node(slot, role, { kind: "text", paragraphs: [paragraph(value, tier)], wrap: role === "title" ? "balance" : "normal" },
        claim ? { factStatus: claim.factStatus } : {}, claim ? refs(claim.sourceRefs) : sourceRefs);
    }
    const fact = (slot, value, role = "body", tier = "body") => text(slot, role, value.text, tier, value);
    const group = (slot, children) => node(slot, "group", { kind: "group", semanticRole: "layout", children });
    const title = text("title", "title", slide.title, type === "cover" ? "display" : "title");
    const nodes = [title];
    const subtitle = type === "cover" ? c.subtitle ?? model.positioning.statement : slide.coreMessage;
    if (!authored || subtitle !== slide.title) nodes.push(text(type === "cover" ? "subtitle" : "message", "subtitle", subtitle));
    const body = [];
    switch (type) {
      case "cover":
        if (!authored) {
          const info = model.positioning;
          body.push(group("meta", [text("audience", "label", info.audience, "label"),
            text("duration", "label", info.durationMinutes + " 分钟", "label"), text("mode", "label", info.deliveryMode, "label")]));
        }
        break;
      case "statement":
        body.push(group("statement-card", [fact("statement", c.statement, "body", "title")]));
        break;
      case "bullets":
        c.points.forEach((p, i) => body.push(group("point-card-" + (i + 1), [
          text("point-number-" + (i + 1), "label", String(i + 1), "label"), fact("point-" + (i + 1), p)
        ])));
        break;
      case "comparison":
        for (const side of ["left", "right"]) body.push(group(side + "-card", [
          text(side + "-label", "label", c[side].label, "section"),
          ...c[side].points.map((p, i) => fact(side + "-point-" + (i + 1), p))
        ]));
        break;
      case "metrics":
        c.metrics.forEach((m, i) => body.push(group("metric-card-" + (i + 1), [
          text("metric-value-" + (i + 1), "metric", m.value, "display", m.claim),
          text("metric-label-" + (i + 1), "label", m.label, "section"),
          ...(m.detail ? [text("metric-detail-" + (i + 1), "body", m.detail)] : [])
        ])));
        break;
      case "process": {
        const steps = c.steps.map((step, i) => group("step-" + (i + 1), [
          text("step-index-" + (i + 1), "label", String(i + 1), "label"),
          text("step-label-" + (i + 1), "label", step.label, "section"), fact("step-copy-" + (i + 1), step.claim)
        ]));
        body.push(...steps, ...steps.slice(1).map((to, i) => node("connector-" + (i + 1), "connector", {
          kind: "connector", route: "elbow", endTip: "triangle",
          from: { nodeRef: steps[i].id, port: "east" }, to: { nodeRef: to.id, port: "west" }
        })));
        break;
      }
      case "timeline":
        c.milestones.forEach((m, i) => body.push(group("milestone-" + (i + 1), [
          text("milestone-when-" + (i + 1), "label", m.when, "label"),
          text("milestone-label-" + (i + 1), "label", m.label, "section"), fact("milestone-copy-" + (i + 1), m.claim)
        ])));
        break;
      case "quote":
        body.push(group("quote-card", [fact("quote", c.quote, "quote", "title"), text("attribution", "attribution", c.attribution, "label")]));
        break;
      case "image": {
        if (c.table) {
          const { columns: headers, rows } = c.table;
          const cells = [], statuses = {};
          const add = (row, column, value, claim) => {
            const header = row === 0 || column === 0;
            const list = refs(claim?.sourceRefs);
            cells.push({ row, column, header, paragraphs: [paragraph(value, header ? "label" : "body")],
              sourceRefs: list.length ? list : sourceRefs });
            if (claim) statuses[row + "-" + column] = claim.factStatus;
          };
          ["指标", ...headers].forEach((v, j) => add(0, j, v));
          rows.forEach((r, i) => {
            add(i + 1, 0, r.label);
            r.values.forEach((claim, j) => add(i + 1, j + 1, claim.text, claim));
          });
          const width = (canvas.width - 2 * x - gap) * 0.75;
          body.push(node("table", "table", { kind: "table", cells, widthsPx: Array(headers.length + 1).fill(width / (headers.length + 1)),
            heightsPx: Array(rows.length + 1).fill(leading.body + 2 * gap) }, { statuses }));
        } else if (c.chart) {
          const { kind, data } = c.chart;
          const seriesMode = !!data[0].series;
          const names = seriesMode ? Object.keys(data[0].series) : ["Value"];
          const table = { categories: data.map(p => p.label), series: names.map(name => ({
            name, values: data.map(p => seriesMode ? p.series[name] : p.value)
          })) };
          const sourceRef = "chart-" + index, dataSha256 = digest(table);
          sources[sourceRef] = { type: "data", rights: "provided", sha256: dataSha256,
            locator: "presentation-plan.json#/slides/" + index + "/slots/chart" };
          body.push(node("chart", "chart", { kind: "chart", chartType: kind === "kpiGroup" ? "kpi" : kind,
            sourceRef, dataSha256, ...table }, { seriesMode }, [...refs(data.flatMap(p => p.claim.sourceRefs)), sourceRef]));
        } else {
          const { key, asset } = media.get(c.assetId);
          const point = asset.focalPoint ?? { x: 0.5, y: 0.5 };
          body.push(group("image-frame", [node("image", "artwork", {
            kind: "image", assetRef: key, alt: asset.alt, fit: asset.objectFit ?? "contain"
          }, { point })]));
        }
        body.push(group("caption-card", [...(authored ? [] : [text("caption-title", "label", "观察要点", "section")]),
          fact("caption", c.caption, "caption")]));
        break;
      }
      case "closing":
        body.push(fact("action", c.action, "body", "display"), ...(c.summary ?? []).map((p, i) => fact("summary-" + (i + 1), p)));
        break;
      default: throw Error("Unsupported reviewed layout " + type);
    }
    const rows = Math.floor((canvas.height - 2 * y) / grid.baseline);
    const top = Math.floor(rows / 3);
    const parts = body.filter(n => n.role !== "connector");
    const band = ["bullets", "closing"].includes(type);
    title.placement = gridArea(1, columns, 1, Math.floor(top / 2));
    if (nodes[1]) nodes[1].placement = gridArea(1, columns, 1 + Math.floor(top / 2), Math.ceil(top / 2));
    parts.forEach((n, i) => {
      const start = Math.floor(i * columns / parts.length);
      const step = Math.floor((rows - top) / parts.length);
      n.placement = band ? gridArea(1, columns, 1 + top + i * step, step)
        : gridArea(1 + start, Math.floor((i + 1) * columns / parts.length) - start, top + 1, rows - top);
    });
    nodes.push(...body);
    const focusRef = body[0]?.content.children?.find(n => n.role === "metric")?.id ?? title.id;
    const motions = authored && plan.designIntent.motionIntensity !== "none"
      ? [{ targetRef: focusRef, trigger: "enter", effect: "fade", durationMs: 180, easing: { bezier: [0.2, 0, 0.2, 1] } }] : [];
    return { id, layout: slide.layoutArchetype, sourceRefs, writing_style, focusRef, nodes, notes: slide.notes, motions,
      background: [{ type: "solid", color: { token: "background" } }] };
  });
  const candidate = snapshot({
    version: "1.0.0-draft.1", phase: "draft", canvas, slides, sources, assets, faces: {},
    meta: { id: plan.deck.id, title: plan.deck.title, language: plan.deck.language, input: "text", revision: 0,
      writing_style: plan.designIntent.writing_style ?? policy.default, policySha256: digest(policy), planRef: "plan" },
    theme: { id: theme.id, colors: tokens.colors, styles, spaces: tokens.space, radii: tokens.radius, lockSha256: plan.designIntent.lock.tokenSha256 }
  });
  return freeze({ ...candidate, bindings, sourceIds, authored, leading });
}
