import { applyGroupsToSlideXml } from "./group-renderer.mjs";

function pathCoordinate(value) {
  // Normalized paths use a million-unit viewBox and round ties to even.
  const x = value * 1e6, base = Math.floor(x);
  if (!Number.isFinite(value) || !Number.isSafeInteger(base)) throw new Error("invalid custom path coordinate");
  return x - base === 0.5 && base % 2 === 0 ? base : Math.round(x);
}

const commands = new Map([
  ["move", ["moveTo", 1]], ["line", ["lnTo", 1]], ["cubic", ["cubicBezTo", 3]],
  ["quadratic", ["quadBezTo", 2]], ["close", ["close", 0]]
]);

function customPathXml(path) {
  const segments = path.map(({ kind, points }) => {
    const [tag, count] = commands.get(kind) ?? [];
    if (!tag || !Array.isArray(points) || points.length !== count) throw new Error("invalid custom path command");
    if (!count) return "<a:close/>";
    const pts = points.map(p => `<a:pt x="${pathCoordinate(p.x)}" y="${pathCoordinate(p.y)}"/>`).join("");
    return `<a:${tag}>${pts}</a:${tag}>`;
  });
  return '<a:custGeom><a:avLst/><a:gdLst/><a:ahLst/><a:cxnLst/><a:rect l="0" t="0" r="r" b="b"/>' +
    `<a:pathLst><a:path w="1000000" h="1000000">${segments.join("")}</a:path></a:pathLst></a:custGeom>`;
}

function patchTextBody(body, patch) {
  if (patch.smallCaps) body = body.replace(/<(a:(?:rPr|endParaRPr))\b(?![^>]*\bcap=)([^>]*)>/g, '<$1 cap="small"$2>');
  if (patch.vertical) body = body.replace(/<a:bodyPr\b([^>]*?)(\/?)>/, (_, attrs, slash) =>
    `<a:bodyPr${attrs.replace(/\svert="[^"]*"/g, "")} vert="vert"${slash}>`);
  if (patch.indent !== null || patch.rtl) {
    body = body.replace(/<a:pPr\b([^>]*?)(\/?)>/g, (_, attrs, slash) => {
      if (patch.indent !== null) attrs = attrs.replace(/\sindent="[^"]*"/g, "") + ` indent="${patch.indent}"`;
      if (patch.rtl) attrs = attrs.replace(/\srtl="[^"]*"/g, "") + ' rtl="1"';
      return `<a:pPr${attrs}${slash}>`;
    });
  }
  if (patch.stroke) body = body.replace(/<a:rPr\b([^>]*?)(?:\/>|>([\s\S]*?)<\/a:rPr>)/g, (_, attrs, inner = "") =>
    `<a:rPr${attrs}>${patch.stroke}${inner.replace(/<a:ln\b[\s\S]*?<\/a:ln>/g, "")}</a:rPr>`);
  if (!patch.rich) return body;
  // PptxGenJS 3.12 may repeat identical paragraph properties before each run.
  return body.replace(/<a:p\b[^>]*>[\s\S]*?<\/a:p>/g, paragraph => {
    const seen = new Set();
    return paragraph.replace(/<a:pPr\b[^>]*?(?:\/>|>[\s\S]*?<\/a:pPr>)/g, properties => {
      if (seen.has(properties)) return "";
      seen.add(properties);
      return properties;
    });
  });
}

function patchObject(block, patch) {
  if (patch.image) return block.replace(/<a:prstGeom prst="(?:rect|roundRect|ellipse)"/, `<a:prstGeom prst="${patch.image}"`);
  if (patch.connector) return block
    .replace(/^<p:sp>/, "<p:cxnSp>")
    .replace(/<p:nvSpPr>/, "<p:nvCxnSpPr>")
    .replace(/<p:cNvSpPr\s*\/?\s*>/, "<p:cNvCxnSpPr/>")
    .replace(/<\/p:nvSpPr>/, "</p:nvCxnSpPr>")
    .replace(/<\/p:sp>$/, "</p:cxnSp>");
  if (patch.text) return block.replace(/<p:txBody>[\s\S]*?<\/p:txBody>/, body => patchTextBody(body, patch));
  if (patch.gradient) block = block.replace(/<a:solidFill>[\s\S]*?<\/a:solidFill>|<a:noFill\/>/, () => patch.gradient);
  if (patch.customGeometry) {
    const geometry = /<a:prstGeom\b[\s\S]*?<\/a:prstGeom>/;
    if (!geometry.test(block)) throw new Error("custom geometry requires a shape preset");
    return block.replace(geometry, () => customPathXml(patch.customGeometry));
  }
  if (patch.radius !== null) block = block.replace(/<a:prstGeom prst="roundRect">[\s\S]*?<\/a:prstGeom>/,
    geometry => geometry.replace(/<a:avLst>[\s\S]*?<\/a:avLst>/, `<a:avLst><a:gd name="adj" fmla="val ${patch.radius}"/></a:avLst>`));
  return block;
}

export function patchSlide(xml, slide, patches, gradient) {
  if (gradient) {
    const bg = `<p:bg><p:bgPr>${gradient}</p:bgPr></p:bg>`;
    xml = xml.includes("<p:bg>") ? xml.replace(/<p:bg>[\s\S]*?<\/p:bg>/, () => bg)
      : xml.replace(/<p:cSld[^>]*>/, tag => tag + bg);
  }
  // Match the generated object once. Names are literal map keys, never regexes.
  if (patches.size) {
    const seen = new Set();
    xml = xml.replace(/<p:(sp|pic)\b[\s\S]*?<\/p:\1>/g, (block, kind) => {
      const name = block.match(/<p:cNvPr\b[^>]*\bname="([^"]+)"/)?.[1];
      const patch = patches.get(name);
      if (!patch || (kind === "pic") !== Boolean(patch.image)) return block;
      if (seen.has(name)) throw new Error(`ambiguous rendered object ${name}`);
      seen.add(name);
      return patchObject(block, patch);
    });
    for (const [name, patch] of patches) {
      if (patch.customGeometry && !seen.has(name)) throw new Error(`missing custom geometry shape ${name}`);
    }
  }
  return applyGroupsToSlideXml(xml, slide);
}
