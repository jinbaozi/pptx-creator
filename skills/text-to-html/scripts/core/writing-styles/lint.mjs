import { readFileSync } from "node:fs";
import { freeze } from "../ir/value.mjs";

export const policy = freeze(JSON.parse(readFileSync(new URL("./writing-policy.json", import.meta.url), "utf8")));
const graphemes = new Intl.Segmenter("und", { granularity: "grapheme" });
const longest = list => [...list].sort((a, b) => b.length - a.length).join("|");
const patterns = {
  "banned-word": new RegExp(longest(policy.banned), "giu"),
  ...Object.fromEntries(Object.entries(policy.patterns).map(([key, rx]) => [key, new RegExp(rx, "giu")])),
  "decorative-emoji": /(?:\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F)+/gu,
  "em-dash": /——?/gu
};
const units = new RegExp("(?<=\\d)\\u202f?(?:" + longest(policy.unitSuffixes) + ")(?![A-Za-z])", "gu");
const abstract = /^\s*(?:[-*]\s*)?\*\*[\p{Script=Han}]{2,6}[：:]\*\*/u;

// Preserve the original UTF-16 offsets when scanning normalized text spanning multiple runs.
function scan(parts) {
  const raw = parts.map(p => p.text).join("");
  const map = [];
  let text = "";
  for (const { segment, index } of graphemes.segment(raw)) {
    const value = segment.normalize("NFC").replace(/[\u200B-\u200D\u2060\uFEFF]/gu, "");
    text += value;
    for (let i = 0; i < value.length; i++) map.push([index, index + segment.length]);
  }
  function ranges(match) {
    const start = match ? map[match.index][0] : 0;
    const end = match ? map[match.index + match[0].length - 1][1] : raw.length;
    let pos = 0;
    const spans = [];
    for (const part of parts) {
      const left = Math.max(0, start - pos), right = Math.min(part.text.length, end - pos);
      if (left < right) spans.push({ path: part.path, start: left, end: right });
      pos += part.text.length;
    }
    return spans;
  }
  return { raw, text, ranges };
}

function lengthOf(raw, exemptUnits) {
  const input = exemptUnits ? raw.replace(units, "") : raw;
  let length = 0;
  for (const { segment } of graphemes.segment(input)) if (/[^\s\u200B-\u200D\u2060\uFEFF]/u.test(segment)) length++;
  return length;
}

// Evidence comes only from the host's verified source lookup, never a content flag.
export function lintPages(pages, { style = policy.default, strict = false, lookup } = {}) {
  const issues = [], slides = [];
  if (!pages.length || !Object.hasOwn(policy.styles, style)) throw Error("invalid slides or writing style");
  for (const page of pages) {
    const name = page.writing_style ?? style;
    if (!Object.hasOwn(policy.styles, name)) throw Error("unknown writing style " + name);
    const rule = policy.styles[name], keynote = name === "product-keynote";
    const focus = new Set();
    let total = 0, dashes = 0, exclamations = 0, sequence = 0, previous;
    let lastAuthored, lastFocus;
    for (const block of page.blocks) {
      const { raw, text, ranges } = scan(block.parts);
      if (!text.trim()) continue;
      const evidence = lookup?.(page.id, block);
      const proven = evidence && evidence.text === raw && block.sourceRefs?.includes(evidence.sourceRef);
      const reportOnly = proven && policy.reportOnlyOn.includes(evidence.scope);
      const scope = reportOnly || (proven && policy.enforceOn.includes(evidence.scope)) ? evidence.scope : "authored";
      const count = lengthOf(raw, keynote && proven);
      function add(rule, severity = "ERROR", match, actual, limit) {
        issues.push({ slide: page.id, object: block.id, rule, severity: reportOnly ? "INFO" : severity, scope,
          sourceRefs: block.sourceRefs ?? [], ranges: ranges(match), snippet: (match?.[0] ?? raw).slice(0, 60), actual, limit });
      }
      for (const [key, regex] of Object.entries(patterns)) {
        for (const match of text.matchAll(regex)) {
          if (key === "em-dash" && (reportOnly || ++dashes <= policy.limits.maxEmDashesPerPage)) continue;
          if (key === "exclamation" && keynote && proven && evidence.allowExclamation &&
              ++exclamations <= policy.limits.maxApprovedKeynoteExclamations) continue;
          if (key === "decorative-emoji" && proven && evidence.semanticSymbol) continue;
          add(key, "ERROR", match);
        }
      }
      if (block.chrome) add("generated-chrome");
      const prefix = abstract.test(text) || (block.parts[0].bold && /^\s*[\p{Script=Han}]{2,6}[：:]/u.test(block.parts[0].text));
      sequence = block.list && prefix && !reportOnly ? (previous === block.list ? sequence + 1 : 1) : 0;
      previous = block.list;
      if (sequence === policy.limits.consecutiveAbstractPrefixes) add("template-bold-prefix");
      if (reportOnly) continue;
      lastAuthored = add;
      total += count;
      const body = !["title", "label", "attribution", "footnote"].includes(block.role);
      if (keynote || body) {
        focus.add(block.focus ?? block.id);
        lastFocus = add;
      }
      if (keynote && ["caption", "footnote"].includes(block.role)) add("keynote-caption");
      if (body && count > rule.maxItem) add("item-density", "ERROR", null, count, rule.maxItem);
      if (count > rule.warnItem) add("item-density", "WARN", null, count, rule.warnItem);
      if (block.lines > rule.maxParagraphLines) add("paragraph-lines", "ERROR", null, block.lines, rule.maxParagraphLines);
      if (rule.trendRequiresData && /增长|下降|上涨|下滑|提升|降低|翻倍|攀升/.test(text) &&
          !(proven && evidence.dataBound)) add("trend-evidence", "REVIEW");
    }
    if (focus.size > rule.maxBlocks) lastFocus("blocks", "ERROR", null, focus.size, rule.maxBlocks);
    if (total > rule.maxPage) lastAuthored("slide-density", "ERROR", null, total, rule.maxPage);
    if (total > rule.warnPage) lastAuthored("slide-density", "WARN", null, total, rule.warnPage);
    slides.push({ id: page.id, writing_style: name, characters: total, blocks: focus.size,
      review: rule.review ?? [rule.titleReview] });
  }
  const blocked = issues.some(i => i.severity === "ERROR" || i.severity === "REVIEW" || (strict && i.severity === "WARN"));
  return { version: policy.version, unicode: process.versions.unicode, slides, issues, blocked };
}
