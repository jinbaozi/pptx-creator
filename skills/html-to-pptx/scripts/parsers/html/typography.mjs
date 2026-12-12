import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const px = pt => pt * 4 / 3;
const familyList = stack => [...new Set(String(stack ?? "").split(",")
  .map(name => name.trim().replace(/^["']|["']$/g, "")).filter(Boolean))];

// The chosen face describes the Office target. Never infer a file from a
// browser's CSS family list or record the host's local paths in the IR.
export function typography(catalog, tokens, files) {
  const styles = {}, faces = {}, keys = new Map(), faceIds = new Map();
  const aliases = new Map((catalog?.faces ?? []).map(face => [face.postscriptName, face]));
  const body = tokens?.typography?.body ?? {};
  function identify(face) {
    if (!face?.postscriptName || !face.filePath || !face.familyName) return;
    if (!files.has(face.filePath)) {
      files.set(face.filePath, createHash("sha256").update(readFileSync(face.filePath)).digest("hex"));
    }
    const key = face.filePath + "#" + face.faceIndex;
    if (!faceIds.has(key)) {
      const id = "face-" + faceIds.size;
      faceIds.set(key, id);
      const mode = face.embedding?.mode;
      faces[id] = { family: face.familyName, postscriptName: face.postscriptName,
        fileSha256: files.get(face.filePath), faceIndex: face.faceIndex, weight: face.weight,
        italic: /italic|oblique/.test(face.style),
        embedding: ["installable", "editable", "preview", "restricted"].includes(mode) ? mode : "unknown" };
    }
    return faceIds.get(key);
  }

  function register(s, text) {
    const families = familyList(s.fontFamily ?? body.fontFamily);
    if (!families.length) families.push("sans-serif");
    const weight = Math.min(1000, Math.max(1, Math.round(Number(s.fontWeight) || (s.bold ? 700 : 400))));
    const italic = s.fontStyle ? /italic|oblique/i.test(s.fontStyle) : Boolean(s.italic);
    const request = { family: families.join(", "), weight, style: italic ? "italic" : "normal" };
    const face = s.resolvedPostscriptName ? aliases.get(s.resolvedPostscriptName)
      : catalog?.resolveFontFace?.(request, text, { allowFallback: false });
    const faceRef = identify(face);
    const style = {
      families, weight, italic, sizePx: px(Number(s.fontSize) || body.fontSize || 18),
      color: /^#[0-9a-f]{6}$/i.test(s.color) ? s.color : tokens?.colors?.text ?? "#111827",
      ...(faceRef && { faceRef }),
      ...(s.charSpacing != null && { letterSpacingPx: px(s.charSpacing) }),
      ...(s.decoration?.underline || s.underline ? { underline: true } : {}),
      ...(s.decoration?.strike || s.strike ? { strike: true } : {}),
      ...(s.smallCaps && { smallCaps: true })
    };
    const key = JSON.stringify(style);
    if (!keys.has(key)) {
      const id = "type-" + keys.size;
      keys.set(key, id);
      styles[id] = style;
    }
    return keys.get(key);
  }

  function paragraph(owner) {
    const s = owner.style ?? {};
    const spans = owner.runs?.length ? owner.runs : [{ text: owner.text }];
    const runs = spans.flatMap(raw => {
      const r = typeof raw === "string" ? { text: raw } : raw;
      if (!r.text) return [];
      const style = { ...s, ...r, ...r.style };
      const url = style.hyperlink?.url ?? owner.hyperlink?.url;
      return [{ text: r.text, styleRef: register(style, r.text),
        ...(/^(https:\/\/|mailto:)[^\s]+$/.test(url) && { link: { url } }) }];
    });
    const align = s.align ?? s.textAlign;
    const size = px(Number(s.fontSize) || body.fontSize || 18);
    return { runs, align: ["left", "right", "center", "justify", "start", "end"].includes(align) ? align : "left",
      lineHeightPx: s.lineHeightPt > 0 ? px(s.lineHeightPt)
        : owner.type !== "text" && s.lineHeight > 0 ? px(s.lineHeight) : size * (s.lineHeight > 0 ? s.lineHeight : 1.2),
      ...(s.rtl && { direction: "rtl" }),
      ...(Number.isFinite(s.firstLineIndent) && { indentPx: px(s.firstLineIndent) }) };
  }
  return { styles, faces, paragraph, defaultStyle: () => register(body, "") };
}
