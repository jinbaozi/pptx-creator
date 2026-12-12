import { snapshot, walk } from "../ir/snapshot.mjs";

function paragraphs(blocks, node, paragraphs, path, styles, refs = node.sourceRefs) {
  for (const [i, p] of paragraphs.entries()) {
    const key = path + "/paragraphs/" + i;
    const parts = p.runs.map((run, j) => ({
      text: run.text, bold: styles[run.styleRef].weight >= 600, path: key + "/runs/" + j + "/text"
    }));
    blocks.push({ id: node.id, role: node.role, focus: key, parts, sourceRefs: refs, lines: p.lines?.length,
      list: p.list && path + "/" + p.list.level });
  }
}

export function irPages(input) {
  const { ir } = snapshot(input);
  return ir.slides.map((slide, index) => {
    const blocks = [];
    for (const { node, path } of walk(slide.nodes, "/slides/" + index + "/nodes")) {
      const c = node.content, at = path + "/content", styles = ir.theme.styles;
      if (c.kind === "text") paragraphs(blocks, node, c.paragraphs, at, styles);
      for (const [i, cell] of (c.cells ?? []).entries()) {
        paragraphs(blocks, node, cell.paragraphs, at + "/cells/" + i, styles, cell.sourceRefs);
      }
      function label(text, field) {
        if (text) blocks.push({ id: node.id, role: "label", sourceRefs: node.sourceRefs, parts: [{ text, path: at + field }] });
      }
      if (c.kind === "table") label(c.caption, "/caption");
      if (c.kind === "chart") {
        for (const [i, text] of c.categories.entries()) label(text, "/categories/" + i);
        for (const [i, series] of c.series.entries()) {
          label(series.name, "/series/" + i + "/name");
          for (const [j, name] of (series.labels ?? []).entries()) label(name, "/series/" + i + "/labels/" + j);
        }
        for (const axis of ["xAxis", "yAxis"]) label(c[axis]?.title, "/" + axis + "/title");
        label(c.unit, "/unit");
      }
    }
    return { id: slide.id, writing_style: slide.writing_style ?? ir.meta.writing_style, blocks };
  });
}

// Diagnostic input only. Do not turn arbitrary JSON into a presentation plan.
export function textPages(data) {
  if (data?.phase || data?.version?.startsWith("1.0.0-draft")) return irPages(data);
  const slides = Array.isArray(data) ? data : data.slides ?? [data];
  return slides.map((slide, i) => {
    const blocks = [], root = "/slides/" + i;
    function collect(value, path, role, refs, list) {
      if (Array.isArray(value)) {
        value.forEach((v, j) => collect(v, path + "/" + j, role, refs, path));
      } else if (value && typeof value === "object") {
        for (const [name, v] of Object.entries(value)) {
          if (/^(id|style|styleRef|sourceRefs|assetId|factStatus|type|kind|writing_style|format|color|notes|speakerNotes|evidence|transitionPurpose)$/.test(name)) continue;
          const nextRole = /^(title|subtitle|caption|label|attribution)$/.test(name) ? name : role;
          collect(v, path + "/" + name, nextRole, value.sourceRefs ?? refs, list);
        }
      } else if (["string", "number"].includes(typeof value)) {
        blocks.push({ id: path, role, parts: [{ text: String(value), path }], sourceRefs: refs, list });
      }
    }
    if (slide.slots) {
      const refs = slide.evidence?.sourceRefs;
      collect(slide.title, root + "/title", "title", refs);
      if (slide.intent !== "cover") collect(slide.takeaway, root + "/takeaway", "subtitle", refs);
      collect(slide.slots, root + "/slots", "body", refs);
      if (slide.intent === "cover" && !slide.slots.subtitle) collect(data.narrative?.thesis, "/narrative/thesis", "subtitle", refs);
    } else {
      collect(slide, root, "body");
    }
    if (!blocks.length) throw Error("no text at " + root);
    return { id: slide.id ?? String(i + 1), writing_style: slide.writing_style ?? data.writing_style, blocks };
  });
}
