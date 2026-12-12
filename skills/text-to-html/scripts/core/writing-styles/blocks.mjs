import { snapshot, walk } from "../ir/snapshot.mjs";

function paragraphs(blocks, node, paragraphs, path, styles, refs = node.sourceRefs) {
  for (const [i, p] of paragraphs.entries()) {
    const key = path + "/paragraphs/" + i;
    const parts = p.runs.map((run, j) => ({
      text: run.text, bold: styles[run.styleRef].weight >= 600, path: key + "/runs/" + j + "/text"
    }));
    blocks.push({ id: node.id, role: node.role, focus: node.role === "table" ? node.id : key, parts, sourceRefs: refs, lines: p.lines?.length,
      list: p.list && path + "/" + p.list.level });
  }
}

export function irPages(input) {
  return writingPages(snapshot(input).ir);
}

export function writingPages(ir) {
  return ir.slides.map((slide, index) => {
    const blocks = [], groups = new Map();
    for (const { node, path } of walk(slide.nodes, "/slides/" + index + "/nodes")) {
      const c = node.content, at = path + "/content", styles = ir.theme.styles;
      if (c.kind === "group") for (const child of c.children) groups.set(child.id, node.id);
      if (c.kind === "text") {
        const first = blocks.length;
        paragraphs(blocks, node, c.paragraphs, at, styles);
        for (const block of blocks.slice(first)) {
          if (slide.layout === "metric-focus") block.focus = groups.get(node.id) ?? block.focus;
          if (node.role === "body" && groups.has(node.id) && slide.layout === "executive-summary") block.list = slide.id;
        }
      }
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
