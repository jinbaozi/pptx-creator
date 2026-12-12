import { writingPages } from "../../core/writing-styles/blocks.mjs";
import { lintPages } from "../../core/writing-styles/lint.mjs";

// Diagnostic input only. Do not turn arbitrary JSON into a presentation plan.
export function textPages(data) {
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
      if (slide.intent !== "cover" && slide.takeaway !== slide.title) collect(slide.takeaway, root + "/takeaway", "subtitle", refs);
      collect(slide.slots, root + "/slots", "body", refs);
      if (slide.intent === "cover" && !slide.slots.subtitle && data.narrative?.thesis !== slide.title) collect(data.narrative?.thesis, "/narrative/thesis", "subtitle", refs);
    } else {
      collect(slide, root, "body");
    }
    if (!blocks.length) throw Error("no text at " + root);
    return { id: slide.id ?? String(i + 1), writing_style: slide.writing_style ?? data.designIntent?.writing_style ?? data.writing_style, blocks };
  });
}

// Do not echo private source excerpts into the pipeline's JSON logs.
export function draftWritingReport(plan) {
  return diagnostics(textPages(plan));
}

export function writingReport(doc) {
  return { ...diagnostics(writingPages(doc.ir)), irSha256: doc.sha256, policySha256: doc.ir.meta.policySha256,
    enforcement: doc.authored ? "authored" : "locked-replay" };
}

function diagnostics(pages) {
  const report = lintPages(pages);
  return { ...report, issues: report.issues.map(({ snippet, ...location }) => location) };
}
