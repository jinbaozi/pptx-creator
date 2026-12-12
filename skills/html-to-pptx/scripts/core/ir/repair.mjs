import { anchoredBox } from "./geometry.mjs";
import { digest, freeze, jsonCopy, requireIR as check } from "./value.mjs";
import { snapshot, walk } from "./snapshot.mjs";

const operations = new Set(["width", "sizePx", "letterSpacingPx"]);

// Each request is a candidate against one immutable revision, never a QA approval.
// The adapter provides trusted limits, fresh font measurements and downstream QA.
export async function repairText(base, request, { limits, measure }) {
  const { baseHash, edits, evidenceRef } = jsonCopy(request);
  check(baseHash === base.sha256 && digest(base.ir) === baseHash && base.ir.phase === "resolved", "stale base", "/baseHash");
  const ir = jsonCopy(base.ir);
  check(Array.isArray(edits) && edits.length && typeof measure === "function", "repair request", "/edits");
  check(typeof evidenceRef === "string" && Object.hasOwn(ir.assets, evidenceRef), "measurement evidence", "/evidenceRef");
  const all = new Map();
  for (const [i, slide] of ir.slides.entries()) {
    for (const item of walk(slide.nodes, "/slides/" + i + "/nodes")) all.set(item.node.id, item);
  }
  const changed = new Map();
  for (const { id, field, expected, value } of edits) {
    const item = all.get(id);
    check(item?.node.content.kind === "text" && operations.has(field), "repair target", "/edits");
    const range = limits?.[field];
    check(Array.isArray(range) && range.length === 2 && range.every(Number.isFinite) &&
      Number.isFinite(value) && value >= range[0] && value <= range[1] && value !== expected, "repair limits", item.path);
    if (!changed.has(id)) changed.set(id, {});
    const patch = changed.get(id);
    check(!Object.hasOwn(patch, field), "conflicting edits", item.path);
    patch[field] = { expected, value };
  }

  const ids = [...changed.keys()].sort();
  for (const id of ids) {
    const { node, path } = all.get(id);
    const { width, ...styles } = changed.get(id);
    if (width) {
      const old = node.placement.box;
      check(old.w === width.expected, "stale width", path);
      const box = anchoredBox(old, width.value, node.anchor);
      check(box.x >= 0 && box.x + box.w <= ir.canvas.width, "width bounds", path);
      node.placement.box = box;
    }
    if (node.evidence) {
      delete node.evidence.fontEvidenceRef;
      delete node.evidence.ownershipMaskRef;
    }
    for (const p of node.content.paragraphs) {
      delete p.lines;
      if (!Object.keys(styles).length) continue;
      for (const run of p.runs) {
        const style = { ...ir.theme.styles[run.styleRef] };
        for (const [field, { expected, value }] of Object.entries(styles)) {
          check((style[field] ?? 0) === expected, "stale style", path);
          style[field] = value;
        }
        const key = "style-" + digest(style);
        check(!ir.theme.styles[key] || digest(ir.theme.styles[key]) === digest(style), "style collision", path);
        ir.theme.styles[key] = style;
        run.styleRef = key;
      }
    }
  }
  ir.meta.revision++;
  ir.meta.parentSha256 = baseHash;
  delete ir.meta.reviewRef;
  const invalidated = freeze(["lines", "fontMetrics", "connectors", "ownership", "coverage", "reconstruction", "qa"]);
  const layout = snapshot(ir, { resolved: true });
  const metrics = await measure(layout, freeze(ids), invalidated);
  for (const id of ids) {
    const { node, path } = all.get(id);
    const rows = metrics?.[id];
    const paragraphs = node.content.paragraphs;
    check(Array.isArray(rows) && rows.length === paragraphs.length, "missing measurements", path);
    for (const [i, p] of paragraphs.entries()) {
      check(Array.isArray(rows[i]) && rows[i].length, "missing lines", path);
      p.lines = jsonCopy(rows[i]);
    }
  }
  const candidate = snapshot(ir, { resolved: true });
  return freeze({ candidate, evidenceRef, changed: ids, invalidated });
}
