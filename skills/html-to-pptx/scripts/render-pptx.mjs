import { mkdir, readFile, writeFile } from "node:fs/promises";
import { runOoxmlTool } from "./lib/ooxml-tools.mjs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import JSZip from "jszip";
import pptxgen from "pptxgenjs";
import { parseDesignFile } from "./parse-design-md.mjs";
import { expandChartElement, nativeChartSpec } from "./lib/chart-renderer.mjs";
import { expandDiagramElement } from "./lib/diagram-compiler.mjs";
import { applyPptxGroups } from "./lib/group-renderer.mjs";

const SHAPES = { rect: "rect", roundRect: "roundRect", pill: "roundRect", circle: "ellipse", ellipse: "ellipse" };
const IMAGE_SHAPES = new Set(["rect", "roundRect", "ellipse"]);

function fail(message) {
  console.error(message);
  process.exit(1);
}

function getToken(tokens, ref) {
  if (typeof ref !== "string") return ref;
  const match = ref.match(/^\{([^}]+)\}$/);
  if (!match) return ref;
  let cursor = tokens;
  for (const part of match[1].split(".")) cursor = cursor?.[part];
  if (cursor === undefined) throw new Error(`unresolved token reference ${ref}`);
  return cursor;
}

function resolveValue(value, tokens) {
  if (typeof value === "string") return getToken(tokens, value);
  if (Array.isArray(value)) return value.map((item) => resolveValue(item, tokens));
  if (typeof value === "object" && value) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolveValue(item, tokens)]));
  }
  return value;
}

function hex(value, fallback = "#111827") {
  const resolved = value ?? fallback;
  return String(resolved).startsWith("#") ? String(resolved).slice(1) : String(resolved);
}

function localImagePath(baseDir, src) {
  if (typeof src === "string" && /^https?:\/\//i.test(src)) {
    throw new Error(`remote image URL must be downloaded before rendering: ${src}`);
  }
  return resolve(baseDir, src);
}

export function primaryFontFamily(value, fallback = "Arial", text = "") {
  const candidates = String(value ?? "")
    .match(/(?:"[^"]+"|'[^']+'|[^,])+/g)
    ?.map((entry) => entry.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean) ?? [];
  const concrete = candidates.filter((entry) => !/^(?:serif|sans-serif|monospace|system-ui|cursive|fantasy)$/i.test(entry));
  if (/\p{Script=Han}/u.test(String(text))) {
    const cjk = concrete.find((entry) => /PingFang|Microsoft YaHei|Noto (?:Sans|Serif) (?:CJK|SC|TC|HK|JP|KR)|思源|微软雅黑|微軟正黑|苹方|蘋方|宋体|黑体|Source Han|Hiragino|Heiti|Songti|SimHei|SimSun|WenQuanYi/i.test(entry));
    if (cjk) return cjk;
  }
  return concrete[0] ?? fallback;
}

function textOptions(element, design, language) {
  const style = resolveValue(element.style ?? {}, design.tokens);
  const typography = style.typography ?? {};
  const fontWeight = style.fontWeight ?? typography.fontWeight ?? 400;
  const options = {
    fontFace: primaryFontFamily(style.fontFamily ?? typography.fontFamily ?? design.tokens.typography.body.fontFamily, "Arial", element.text),
    fontSize: style.fontSize ?? typography.fontSize ?? design.tokens.typography.body.fontSize,
    lang: language,
    bold: Boolean(fontWeight >= 700 || style.bold),
    italic: Boolean(style.italic),
    underline: style.underline,
    strike: style.strike,
    color: hex(style.color, design.tokens.colors.text),
    align: style.align ?? "left",
    valign: style.valign ?? "top",
    charSpacing: style.charSpacing,
    lineSpacingMultiple: style.pptxLineHeight ?? style.lineHeight ?? typography.lineHeight,
    // Every text box is authored with an explicit geometry/line policy.  Do
    // not let PowerPoint or another viewer shrink or resize it implicitly.
    fit: "none",
    transparency: style.transparency,
    shadow: shadowOptions(style.shadow),
    margin: style.margin ?? 0.05
  };
  const bullet = bulletOptions(style.bullet);
  if (bullet) options.bullet = bullet;
  return options;
}

export function forcedLineBreakOffsets(element) {
  const explicit = Array.isArray(element?.lineBreakOffsets)
    ? element.lineBreakOffsets.map(Number).filter((value) => Number.isInteger(value) && value > 0)
    : [];
  if (explicit.length > 0) return [...new Set(explicit)].sort((a, b) => a - b);
  const lines = Array.isArray(element?.renderedLines) ? element.renderedLines : [];
  if (lines.length < 2) return [];
  const offsets = [];
  let offset = 0;
  for (let index = 0; index < lines.length - 1; index += 1) {
    offset += String(lines[index] ?? "").length;
    offsets.push(offset);
  }
  return offsets;
}

export function materializeLineBreaks(text, element) {
  const source = String(text ?? "");
  const offsets = forcedLineBreakOffsets(element).filter((offset) => offset < source.length);
  const preserveWhitespace = Boolean(element?.style?.preserveWhitespace)
    || ["pre", "pre-wrap", "break-spaces"].includes(String(element?.style?.whiteSpace ?? "").toLowerCase());
  if (offsets.length === 0) return source;
  let cursor = 0;
  let output = "";
  for (const offset of offsets) {
    if (offset <= cursor) continue;
    output += source.slice(cursor, offset);
    if (source[offset] === "\n") cursor = offset;
    else {
      output += "\n";
      cursor = offset;
      if (!preserveWhitespace && source[cursor] === " ") cursor += 1;
    }
  }
  return output + source.slice(cursor);
}

function bulletOptions(bullet) {
  if (!bullet) return null;
  if (bullet === true) return true;
  if (typeof bullet !== "object") return null;
  if (String(bullet.type ?? "").toLowerCase() === "number") {
    return {
      type: "number",
      style: bullet.style,
      startAt: bullet.startAt,
      numberStartAt: bullet.numberStartAt,
      indent: bullet.indent
    };
  }
  const options = {};
  if (bullet.characterCode) options.characterCode = bullet.characterCode;
  if (bullet.code) options.code = bullet.code;
  if (bullet.indent) options.indent = bullet.indent;
  return Object.keys(options).length > 0 ? options : true;
}

function componentStyle(element, design) {
  const style = resolveValue(element.style ?? {}, design.tokens);
  if (!style || typeof style !== "object" || Array.isArray(style)) return {};
  const component = style.component && typeof style.component === "object" && !Array.isArray(style.component)
    ? resolveValue(style.component, design.tokens)
    : {};
  const { component: _component, ...overrides } = style;
  const merged = { ...component, ...overrides };
  const explicitBackgroundColor = overrides.backgroundColor ?? overrides.fill;
  const explicitBorderColor = overrides.borderColor ?? overrides.line;
  if (explicitBackgroundColor !== undefined) merged.backgroundColor = explicitBackgroundColor;
  if (explicitBorderColor !== undefined) merged.borderColor = explicitBorderColor;
  return merged;
}

function roundRectAdjustment(element, style) {
  const radiusPx = Number(style.borderRadius ?? style.borderRadiusY ?? style.radius ?? style.rounded);
  const shortSidePx = Math.min(Number(element.w), Number(element.h)) * 96;
  if (!(radiusPx >= 0 && shortSidePx > 0)) return null;
  return Math.round(Math.max(0, Math.min(50000, radiusPx / shortSidePx * 100000)));
}

function shadowOptions(shadow) {
  if (!shadow || typeof shadow !== "object") return null;
  if (!["outer", "inner", "none"].includes(shadow.type)) return null;
  const options = {
    type: shadow.type,
    color: hex(shadow.color, "000000"),
    opacity: Number(shadow.opacity ?? 0.35),
    blur: Number(shadow.blur ?? 0),
    offset: Number(shadow.offset ?? 0),
    angle: Number(shadow.angle ?? 0)
  };
  if (shadow.rotateWithShape !== undefined) options.rotateWithShape = Boolean(shadow.rotateWithShape);
  return options;
}

function applyElementRotation(options, element) {
  const transform = element?.transform
    ?? element?.style?.transformData
    ?? element?.style?.transform;
  if (transform && typeof transform === "object" && transform.supported !== false) {
    const transformRotate = Number(transform.rotate);
    if (!Number.isFinite(Number(options.rotate)) && Number.isFinite(transformRotate) && Math.abs(transformRotate) > 0.01) {
      options.rotate = transformRotate;
    }
    if (transform.flipH) options.flipH = true;
    if (transform.flipV) options.flipV = true;
  }
  const rotate = Number(element.rotate);
  if (Number.isFinite(rotate) && Math.abs(rotate) > 0.01) options.rotate = rotate;
  return options;
}

function xmlEscape(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function inchesToEmu(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.round(number * 914400) : null;
}

function pointsToEmu(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.round(number * 12700) : null;
}

function imageSizingOptions(element) {
  const sizing = element.sizing;
  if (!sizing || typeof sizing !== "object" || !["cover", "contain", "crop"].includes(sizing.type)) return null;
  const options = { type: sizing.type };
  for (const key of ["x", "y", "w", "h"]) {
    if (sizing[key] !== undefined) options[key] = sizing[key];
  }
  return options;
}

function imageSourceSizing(element) {
  const sizing = element.sizing;
  if (!sizing || typeof sizing !== "object") return null;
  const sourceW = Number(sizing.sourceW);
  const sourceH = Number(sizing.sourceH);
  if (!(sourceW > 0 && sourceH > 0)) return null;
  return { w: sourceW, h: sourceH };
}

function hyperlinkOptions(element) {
  const url = String(element?.hyperlink?.url ?? "").trim();
  if (!/^https?:\/\//i.test(url)) return null;
  return {
    url,
    ...(element.hyperlink.tooltip ? { tooltip: String(element.hyperlink.tooltip) } : {})
  };
}

function richRunOptions(run, design, language, fallbackText = "") {
  const source = run && typeof run === "object" ? run : {};
  const style = resolveValue(source.style ?? source, design.tokens);
  const decoration = style.decoration && typeof style.decoration === "object" ? style.decoration : {};
  const fontWeight = Number(style.fontWeight ?? style.weight);
  const options = {
    fontFace: primaryFontFamily(style.fontFamily ?? design.tokens.typography.body.fontFamily, "Arial", fallbackText),
    ...(Number.isFinite(Number(style.fontSize)) ? { fontSize: Number(style.fontSize) } : {}),
    ...(Number.isFinite(fontWeight) ? { bold: fontWeight >= 700 } : {}),
    ...(style.fontStyle ? { italic: ["italic", "oblique"].includes(String(style.fontStyle).toLowerCase()) } : {}),
    ...(style.color ? { color: hex(style.color, design.tokens.colors.text) } : {}),
    ...(style.transparency !== undefined ? { transparency: Number(style.transparency) } : {}),
    ...(decoration.underline ? { underline: decoration.underline } : style.underline ? { underline: style.underline } : {}),
    ...(decoration.strike ? { strike: decoration.strike } : style.strike ? { strike: style.strike } : {}),
    ...(style.hyperlink ? { hyperlink: hyperlinkOptions(style) } : source.hyperlink ? { hyperlink: hyperlinkOptions(source) } : {}),
    ...(style.breakLine ? { breakLine: true } : {})
  };
  return options;
}

function richTextRuns(element, design, language) {
  if (!Array.isArray(element?.runs) || element.runs.length === 0) return null;
  const offsets = new Set(forcedLineBreakOffsets(element));
  const preserveWhitespace = Boolean(element?.style?.preserveWhitespace)
    || ["pre", "pre-wrap", "break-spaces"].includes(String(element?.style?.whiteSpace ?? "").toLowerCase());
  let sourceOffset = 0;
  const result = [];
  for (const run of element.runs) {
      const text = typeof run === "string" ? run : String(run?.text ?? "");
      if (!text) continue;
      const options = richRunOptions(run, design, language, text);
      let cursor = offsets.has(sourceOffset) && !preserveWhitespace && text[0] === " " ? 1 : 0;
      for (let index = 1; index <= text.length; index += 1) {
        if (!offsets.has(sourceOffset + index)) continue;
        if (index > cursor) result.push({
          text: text.slice(cursor, index),
          options: { ...options, ...(text[index] === "\n" ? {} : { breakLine: true }) }
        });
        cursor = index;
        if (!preserveWhitespace && text[cursor] === " ") cursor += 1;
      }
      if (cursor < text.length) result.push({ text: text.slice(cursor), options });
      sourceOffset += text.length;
  }
  return result.length > 0 ? result : null;
}

function addText(slide, element, design, language) {
  const opts = applyElementRotation({
    x: element.x,
    y: element.y,
    w: element.w,
    h: element.h,
    ...textOptions(element, design, language)
  }, element);
  if (element.id) opts.objectName = element.id;
  const hyperlink = hyperlinkOptions(element);
  if (hyperlink) opts.hyperlink = hyperlink;
  slide.addText(richTextRuns(element, design, language) ?? materializeLineBreaks(element.text ?? "", element), opts);
}

function addShape(slide, element, design) {
  const style = componentStyle(element, design);
  const borderWidth = Number(style.borderWidth ?? 1);
  const opts = applyElementRotation({
    x: element.x,
    y: element.y,
    w: element.w,
    h: element.h,
    objectName: element.id,
    fill: {
      color: hex(style.backgroundColor ?? style.fill, design.tokens.colors.surface),
      transparency: Number(style.transparency ?? 0)
    },
    line: {
      color: hex(style.borderColor ?? style.line, style.backgroundColor ?? design.tokens.colors.border),
      transparency: borderWidth <= 0 ? 100 : Number(style.borderTransparency ?? 0),
      width: borderWidth <= 0 ? 0 : borderWidth,
      dashType: style.dashType
    }
  }, element);
  const shadow = shadowOptions(style.shadow);
  if (shadow) opts.shadow = shadow;
  const hyperlink = hyperlinkOptions(element);
  if (hyperlink) opts.hyperlink = hyperlink;
  slide.addShape(SHAPES[element.shape] ?? "rect", opts);
}

function gradientFillXml(gradient) {
  if (!gradient || !Array.isArray(gradient.stops) || gradient.stops.length < 2) return null;
  const stops = gradient.stops
    .map((stop) => {
      const color = hex(stop.color, "FFFFFF").toUpperCase();
      const position = Math.round(Math.max(0, Math.min(100, Number(stop.position ?? 0))) * 1000);
      const transparency = Math.max(0, Math.min(100, Number(stop.transparency ?? 0)));
      const alpha = Math.round((100 - transparency) * 1000);
      const alphaXml = transparency > 0 ? `<a:alpha val="${alpha}"/>` : "";
      return `<a:gs pos="${position}"><a:srgbClr val="${color}">${alphaXml}</a:srgbClr></a:gs>`;
    })
    .join("");
  if (gradient.type === "radial") {
    const path = gradient.shape === "circle" ? "circle" : "rect";
    return `<a:gradFill rotWithShape="1"><a:gsLst>${stops}</a:gsLst><a:path path="${path}"><a:fillToRect l="50000" t="50000" r="50000" b="50000"/></a:path></a:gradFill>`;
  }
  if (gradient.type !== "linear") return null;
  const angle = Math.round((Number(gradient.angle ?? 0) || 0) * 60000);
  return `<a:gradFill rotWithShape="1"><a:gsLst>${stops}</a:gsLst><a:lin ang="${angle}" scaled="0"/></a:gradFill>`;
}

function textStrokeXml(stroke) {
  if (!stroke || typeof stroke !== "object") return null;
  const width = pointsToEmu(stroke.width);
  if (!(width > 0)) return null;
  const color = hex(stroke.color, "000000").toUpperCase();
  const transparency = Number(stroke.transparency);
  const alpha =
    Number.isFinite(transparency) && transparency > 0
      ? `<a:alpha val="${Math.round(Math.max(0, Math.min(100, 100 - transparency)) * 1000)}"/>`
      : "";
  const colorXml = alpha ? `<a:srgbClr val="${color}">${alpha}</a:srgbClr>` : `<a:srgbClr val="${color}"/>`;
  return `<a:ln w="${width}"><a:solidFill>${colorXml}</a:solidFill></a:ln>`;
}

// The input XML is produced by the pinned PptxGenJS writer. Match within one
// object at a time so punctuation in an HTML id never becomes a regexp.
function patchObject(block, element, design) {
  const style = element.style ?? {};
  if (element.type === "line" && element.connector) {
    return block.replace("<p:sp>", "<p:cxnSp>").replace("</p:sp>", "</p:cxnSp>")
      .replaceAll("p:nvSpPr", "p:nvCxnSpPr").replace(/<p:cNvSpPr\s*\/>/, "<p:cNvCxnSpPr/>");
  }
  if (element.type === "image" && IMAGE_SHAPES.has(element.imageShape)) {
    return block.replace(/<a:prstGeom prst="(?:rect|ellipse|roundRect)"/, `<a:prstGeom prst="${element.imageShape}"`);
  }
  if (element.type === "shape") {
    const gradient = gradientFillXml(style.gradient);
    if (gradient) block = block.replace(/<a:solidFill>[\s\S]*?<\/a:solidFill>|<a:noFill\/>/, () => gradient);
    if (["roundRect", "pill"].includes(element.shape)) {
      const adjustment = roundRectAdjustment(element, componentStyle(element, design));
      if (adjustment !== null) block = block.replace(/(<a:prstGeom prst="roundRect">)<a:avLst(?:\s*\/>|>[\s\S]*?<\/a:avLst>)/,
        `$1<a:avLst><a:gd name="adj" fmla="val ${adjustment}"/></a:avLst>`);
    }
    return block;
  }
  if (element.type !== "text") return block;
  if (style.smallCaps) block = block.replace(/<(a:(?:rPr|endParaRPr))\b(?![^>]*\bcap=)/g, '<$1 cap="small"');
  if (style.textDirection === "vertical") block = setTagAttribute(block, "bodyPr", "vert", "vert");
  if (style.rtl) block = setTagAttribute(block, "pPr", "rtl", "1");
  const indent = inchesToEmu(style.firstLineIndent);
  if (indent !== null) block = setTagAttribute(block, "pPr", "indent", indent);
  const stroke = textStrokeXml(style.textStroke);
  if (stroke) block = block.replace(/(<a:rPr\b[^>]*>)([\s\S]*?)<\/a:rPr>/g, (_, tag, inner) =>
    tag + stroke + inner.replace(/<a:ln\b[\s\S]*?<\/a:ln>/g, "") + "</a:rPr>");
  return block;
}

function setTagAttribute(block, tag, attribute, value) {
  const old = new RegExp(`\\s${attribute}="[^"]*"`, "g");
  return block.replace(new RegExp(`<a:${tag}\\b([^>]*)>`, "g"), (_, attrs) =>
    `<a:${tag} ${attribute}="${value}"${attrs.replace(old, "")}>`);
}

function timingXml(effects) {
  if (!effects.length) return "";
  let id = 2;
  const nodes = effects.map(({ shapeId, motion }) => {
    const entering = motion.effect === "fade-in";
    const target = `<p:tgtEl><p:spTgt spid="${shapeId}"/></p:tgtEl>`;
    const start = (delay) => `<p:stCondLst><p:cond delay="${delay}"/></p:stCondLst>`;
    const parent = ++id;
    const visibility = !motion.effect ? "" : `<p:set><p:cBhvr><p:cTn id="${++id}" dur="1" fill="hold">${start(entering ? 0 : motion.duration)}</p:cTn>${target}<p:attrNameLst><p:attrName>style.visibility</p:attrName></p:attrNameLst></p:cBhvr><p:to><p:strVal val="${entering ? "visible" : "hidden"}"/></p:to></p:set>`;
    const fade = !motion.effect ? "" : `<p:animEffect transition="${entering ? "in" : "out"}" filter="fade"><p:cBhvr><p:cTn id="${++id}" dur="${motion.duration}"/>${target}</p:cBhvr></p:animEffect>`;
    let move = "";
    if (motion.path) {
      const [x1, y1, x2, y2] = motion.path;
      move = `<p:animMotion origin="layout" path="M ${x1} ${y1} L ${x2} ${y2} E" pathEditMode="relative"><p:cBhvr><p:cTn id="${++id}" dur="${motion.duration}" fill="hold"/>${target}<p:attrNameLst><p:attrName>ppt_x</p:attrName><p:attrName>ppt_y</p:attrName></p:attrNameLst></p:cBhvr></p:animMotion>`;
    }
    return `<p:par><p:cTn id="${parent}" presetID="${motion.effect ? 10 : 0}" presetClass="${motion.effect ? (entering ? "entr" : "exit") : "path"}" presetSubtype="0" fill="hold" nodeType="withEffect">${start(motion.delay)}<p:childTnLst>${visibility}${fade}${move}</p:childTnLst></p:cTn></p:par>`;
  }).join("");
  // A main-sequence step contains a parallel group of effects. Keep both
  // scheduling levels explicit so Impress and PowerPoint start on slide entry.
  function parallelGroup(child, groupId) {
    return `<p:par><p:cTn id="${groupId}" fill="hold"><p:stCondLst><p:cond delay="0"/></p:stCondLst><p:childTnLst>${child}</p:childTnLst></p:cTn></p:par>`;
  }
  const step = parallelGroup(parallelGroup(nodes, ++id), ++id);
  const sequence = `<p:seq concurrent="1" nextAc="seek"><p:cTn id="2" dur="indefinite" nodeType="mainSeq"><p:childTnLst>${step}</p:childTnLst></p:cTn></p:seq>`;
  return `<p:timing><p:tnLst><p:par><p:cTn id="1" dur="indefinite" restart="never" nodeType="tmRoot"><p:childTnLst>${sequence}</p:childTnLst></p:cTn></p:par></p:tnLst></p:timing>`;
}

function validMotion(motion) {
  const path = motion?.path;
  if (path !== undefined && !(Array.isArray(path) && path.length === 4 && path.every(Number.isFinite))) return false;
  return motion && (motion.effect ? ["fade-in", "fade-out"].includes(motion.effect) : Boolean(path))
    && Number.isSafeInteger(motion.duration) && motion.duration > 0 && motion.duration <= 2147483647
    && Number.isSafeInteger(motion.delay) && motion.delay >= 0 && motion.delay <= 2147483647;
}

async function patchSlides(path, patches, design) {
  if (!patches.some(({ objects, gradient, transition }) => objects.size || gradient || transition)) return;
  const zip = await JSZip.loadAsync(await readFile(path));
  for (const [index, { objects, gradient, transition }] of patches.entries()) {
    if (!objects.size && !gradient && !transition) continue;
    const file = zip.file(`ppt/slides/slide${index + 1}.xml`);
    let xml = await file.async("string");
    const effects = [];
    xml = xml.replace(/<p:(sp|pic|cxnSp|graphicFrame)>[\s\S]*?<\/p:\1>/g, (block) => {
      const tag = block.match(/<p:cNvPr\b[^>]*>/)?.[0] ?? "";
      const element = objects.get(tag.match(/\bname="([^"]*)"/)?.[1]);
      if (!element) return block;
      const shapeId = tag.match(/\bid="(\d+)"/)?.[1];
      if (shapeId && validMotion(element.motion)) effects.push({ shapeId, motion: element.motion });
      return patchObject(block, element, design);
    });
    if (gradient) {
      const background = `<p:bg><p:bgPr>${gradient}</p:bgPr></p:bg>`;
      xml = xml.includes("<p:bg>") ? xml.replace(/<p:bg>[\s\S]*?<\/p:bg>/, background)
        : xml.replace(/(<p:cSld[^>]*>)/, `$1${background}`);
    }
    const slideEffect = ["fade", "wipe", "push"].includes(transition) ? `<p:transition><p:${transition}/></p:transition>` : "";
    zip.file(file.name, xml.replace("</p:sld>", () => slideEffect + timingXml(effects) + "</p:sld>"));
  }
  await writeFile(path, await zip.generateAsync({ type: "nodebuffer" }));
}

export function normalizeLineGeometry(element) {
  const logicalX = Number(element.x);
  const logicalY = Number(element.y);
  const logicalW = Number(element.w);
  const logicalH = Number(element.h);
  if (![logicalX, logicalY, logicalW, logicalH].every(Number.isFinite)) {
    throw new Error(`line ${element.id ?? "unknown"} requires finite x/y/w/h geometry`);
  }
  return {
    x: logicalW < 0 ? logicalX + logicalW : logicalX,
    y: logicalH < 0 ? logicalY + logicalH : logicalY,
    w: Math.abs(logicalW),
    h: Math.abs(logicalH),
    flipH: logicalW < 0,
    flipV: logicalH < 0
  };
}

function addNormalizedLineShape(slide, options, shapeType = "line") {
  const { x, y, w, h, ...rest } = options;
  slide.addShape(shapeType, { ...rest, ...normalizeLineGeometry({ id: options.objectName, x, y, w, h }) });
}

function addLine(slide, element, design) {
  const style = resolveValue(element.style ?? {}, design.tokens);
  const shapeType = element.connector?.route === "orthogonal" ? "bentConnector3" : "line";
  addNormalizedLineShape(slide, applyElementRotation({
    ...(element.id ? { objectName: element.id } : {}),
    x: element.x,
    y: element.y,
    w: element.w,
    h: element.h,
    line: {
      color: hex(style.color, design.tokens.colors.primary),
      width: style.width ?? 1.5,
      ...(style.beginArrowType ? { beginArrowType: style.beginArrowType } : {}),
      ...(style.endArrowType ? { endArrowType: style.endArrowType } : {}),
      ...(style.dash ? { dash: style.dash } : {}),
      dashType: style.dashType,
      transparency: style.transparency
    }
  }, element), shapeType);
}

function addTable(slide, element, design) {
  const style = resolveValue(element.style ?? {}, design.tokens);
  const headerStyle = resolveValue(design.tokens.components?.["table-header"] ?? {}, design.tokens);
  const headerTypography = resolveValue(headerStyle.typography ?? {}, design.tokens);
  const cellBorder = (cellStyle, side) => {
    const color = cellStyle?.[`${side}Color`] ?? cellStyle?.borderColor ?? style.borderColor ?? design.tokens.colors.border;
    const width = Number(cellStyle?.[`${side}Width`] ?? cellStyle?.borderWidth ?? style.borderWidth ?? 1);
    const borderStyle = String(cellStyle?.[`${side}Style`] ?? cellStyle?.borderStyle ?? "solid").toLowerCase();
    return {
      color: hex(color, design.tokens.colors.border),
      pt: Number.isFinite(width) ? width * 0.75 : 1,
      type: borderStyle === "none" || borderStyle === "hidden" ? "none" : borderStyle === "dashed" ? "dash" : "solid"
    };
  };
  const cellOptions = (cell, sectionType) => {
    const source = cell && typeof cell === "object" ? cell : { text: String(cell ?? "") };
    const cellStyle = resolveValue(source.style ?? {}, design.tokens);
    const explicit = resolveValue(source.options ?? {}, design.tokens);
    const padding = cellStyle.padding ?? cellStyle.margin;
    const paddingValues = Array.isArray(padding)
      ? padding.map((value) => Number(value) / 72)
      : [cellStyle.paddingTop, cellStyle.paddingRight, cellStyle.paddingBottom, cellStyle.paddingLeft]
        .map((value) => Number(value) / 72)
        .map((value) => Number.isFinite(value) ? value : null);
    const options = {
      ...explicit,
      ...(source.colspan > 1 ? { colspan: Number(source.colspan) } : {}),
      ...(source.rowspan > 1 ? { rowspan: Number(source.rowspan) } : {}),
      fill: explicit.fill ?? (cellStyle.backgroundColor || cellStyle.fill
        ? {
          color: hex(cellStyle.backgroundColor ?? cellStyle.fill, design.tokens.colors.surface),
          ...(Number.isFinite(Number(cellStyle.backgroundTransparency)) ? { transparency: Number(cellStyle.backgroundTransparency) } : {})
        }
        : sectionType === "thead"
          ? { color: hex(headerStyle.backgroundColor, design.tokens.colors.surfaceAlt) }
          : undefined),
      color: explicit.color ?? (cellStyle.color ? hex(cellStyle.color, design.tokens.colors.text) : sectionType === "thead"
        ? hex(headerStyle.textColor ?? headerStyle.color, design.tokens.colors.primary)
        : undefined),
      fontFace: explicit.fontFace ?? (cellStyle.fontFamily ? primaryFontFamily(cellStyle.fontFamily) : sectionType === "thead"
        ? headerTypography.fontFamily ?? design.tokens.typography.body.fontFamily
        : design.tokens.typography.body.fontFamily),
      fontSize: explicit.fontSize ?? (Number(cellStyle.fontSize) || (sectionType === "thead"
        ? headerTypography.fontSize ?? style.fontSize ?? design.tokens.typography.body.fontSize
        : style.fontSize ?? design.tokens.typography.body.fontSize)),
      ...(cellStyle.fontWeight !== undefined ? { bold: Number(cellStyle.fontWeight) >= 700 } : sectionType === "thead" ? { bold: Boolean((headerTypography.fontWeight ?? 400) >= 700) } : {}),
      ...(cellStyle.fontStyle ? { italic: ["italic", "oblique"].includes(String(cellStyle.fontStyle).toLowerCase()) } : {}),
      ...(cellStyle.textAlign ? { align: String(cellStyle.textAlign).toLowerCase() === "start" ? "left" : String(cellStyle.textAlign).toLowerCase() === "end" ? "right" : cellStyle.textAlign } : sectionType === "thead" ? { align: "center" } : {}),
      ...(cellStyle.verticalAlign ? { valign: ["middle", "center"].includes(String(cellStyle.verticalAlign).toLowerCase()) ? "middle" : ["bottom", "text-bottom"].includes(String(cellStyle.verticalAlign).toLowerCase()) ? "bottom" : "top" } : sectionType === "thead" ? { valign: "middle" } : {}),
      ...(paddingValues.every((value) => value !== null) && paddingValues.some((value) => value > 0) ? { margin: paddingValues } : {}),
      ...(cellStyle.borderColor || cellStyle.borderWidth || cellStyle.borderTopColor || cellStyle.borderRightColor || cellStyle.borderBottomColor || cellStyle.borderLeftColor
        ? { border: ["Top", "Right", "Bottom", "Left"].map((side) => cellBorder(cellStyle, `border${side}`)) }
        : {})
    };
    const hyperlink = source.hyperlink ?? (source.href ? { url: source.href } : null);
    if (hyperlink?.url) options.hyperlink = hyperlink;
    return options;
  };
  const toPptxCell = (cell, sectionType) => {
    const source = cell && typeof cell === "object" ? cell : { text: String(cell ?? "") };
    const runs = Array.isArray(source.runs) && source.runs.length > 0
      ? source.runs.map((run) => ({
        text: String(run?.text ?? ""),
        options: richRunOptions(run, design, design.language ?? "en-US", String(run?.text ?? ""))
      }))
      : null;
    return {
      text: runs ?? String(source.text ?? ""),
      options: cellOptions(source, sectionType)
    };
  };
  const tableRows = [];
  if (Array.isArray(element.sections) && element.sections.length > 0) {
    for (const section of element.sections) {
      for (const row of section.rows ?? []) tableRows.push((row.cells ?? []).map((cell) => toPptxCell(cell, section.type)));
    }
  } else {
    if (Array.isArray(element.headers) && element.headers.length > 0) {
      tableRows.push(element.headers.map((cell) => toPptxCell({ text: String(cell) }, "thead")));
    }
    tableRows.push(...(element.rows ?? []).map((row) => (row ?? []).map((cell) => toPptxCell(cell, "tbody"))));
  }
  if (tableRows.length === 0) tableRows.push([{ text: "", options: {} }]);
  slide.addTable(tableRows, {
    ...(element.id ? { objectName: element.id } : {}),
    x: element.x,
    y: element.y,
    w: element.w,
    h: element.h,
    ...(Array.isArray(element.colW) && element.colW.length > 0 ? { colW: element.colW } : {}),
    ...(Array.isArray(element.rowH) && element.rowH.length > 0 ? { rowH: element.rowH } : {}),
    border: { color: hex(style.borderColor, design.tokens.colors.border), pt: Number(style.borderWidth ?? 1) },
    color: hex(style.color, design.tokens.colors.text),
    fontFace: design.tokens.typography.body.fontFamily,
    fontSize: style.fontSize ?? design.tokens.typography.body.fontSize,
    fill: { color: hex(style.fill, design.tokens.colors.background) }
  });
  if (element.caption) {
    const captionRuns = Array.isArray(element.captionRuns) && element.captionRuns.length > 0
      ? element.captionRuns.map((run) => ({ text: String(run?.text ?? ""), options: richRunOptions(run, design, design.language ?? "en-US", String(run?.text ?? "")) }))
      : null;
    const captionBox = element.captionBox ?? {
      x: element.x,
      y: Math.max(0, Number(element.y) - 0.28),
      w: element.w,
      h: 0.22
    };
    slide.addText(captionRuns ?? String(element.caption), {
      x: captionBox.x,
      y: captionBox.y,
      w: captionBox.w,
      h: captionBox.h,
      ...(element.id ? { objectName: `${element.id}__caption` } : {}),
      fontFace: design.tokens.typography.caption.fontFamily,
      fontSize: design.tokens.typography.caption.fontSize,
      color: hex(design.tokens.colors.textMuted, design.tokens.colors.text),
      margin: 0,
      valign: "middle"
    });
  }
}

function addNativeChart(slide, element, design) {
  const spec = nativeChartSpec(element, design.chartTokens ?? design.tokens);
  if (!spec) throw new Error(`chart ${element?.id ?? "unknown"} is not a native chart`);
  slide.addChart(spec.type, spec.data, spec.options);
}

function addIcon(slide, element, design) {
  const style = resolveValue(element.style ?? {}, design.tokens);
  const color = hex(style.color, design.tokens.colors.primary);
  const line = { color, width: style.width ?? 2 };
  const x = element.x;
  const y = element.y;
  const w = element.w;
  const h = element.h;

  if (element.name === "check") {
    addNormalizedLineShape(slide, { x: x + w * 0.15, y: y + h * 0.55, w: w * 0.25, h: h * 0.25, line });
    addNormalizedLineShape(slide, { x: x + w * 0.38, y: y + h * 0.78, w: w * 0.48, h: -h * 0.58, line });
    return { shape: 2, text: 0 };
  }
  if (element.name === "x") {
    addNormalizedLineShape(slide, { x: x + w * 0.15, y: y + h * 0.15, w: w * 0.7, h: h * 0.7, line });
    addNormalizedLineShape(slide, { x: x + w * 0.85, y: y + h * 0.15, w: -w * 0.7, h: h * 0.7, line });
    return { shape: 2, text: 0 };
  }
  if (element.name === "arrow-right") {
    addNormalizedLineShape(slide, {
      x: x + w * 0.1,
      y: y + h * 0.5,
      w: w * 0.8,
      h: 0,
      line: { ...line, endArrowType: "triangle" }
    });
    return { shape: 1, text: 0 };
  }

  slide.addShape("ellipse", {
    x,
    y,
    w,
    h,
    fill: { color: hex(style.backgroundColor, design.tokens.colors.background), transparency: 100 },
    line
  });
  slide.addText("i", {
    x,
    y: y + h * 0.05,
    w,
    h: h * 0.9,
    fontFace: design.tokens.typography.body.fontFamily,
    fontSize: Math.max(8, h * 30),
    bold: true,
    color,
    align: "center",
    valign: "mid",
    margin: 0
  });
  return { shape: 1, text: 1 };
}

function addImage(slide, element, baseDir) {
  const style = element.style ?? {};
  const sourceSizing = imageSourceSizing(element);
  const imageOpts = applyElementRotation({
    path: localImagePath(baseDir, element.src),
    x: element.x,
    y: element.y,
    w: sourceSizing?.w ?? element.w,
    h: sourceSizing?.h ?? element.h
  }, element);
  if (element.id) {
    imageOpts.objectName = element.id;
    imageOpts.altText = element.alt ?? element.altText ?? element.id;
  }
  if (element.rounding !== undefined) imageOpts.rounding = Boolean(element.rounding);
  else if (element.imageShape === "ellipse") imageOpts.rounding = true;
  if (element.transparency !== undefined) imageOpts.transparency = Number(element.transparency);
  const sizing = imageSizingOptions(element);
  if (sizing) imageOpts.sizing = sizing;
  const shadow = shadowOptions(style.shadow);
  if (shadow) imageOpts.shadow = shadow;
  const hyperlink = hyperlinkOptions(element);
  if (hyperlink) imageOpts.hyperlink = hyperlink;
  slide.addImage(imageOpts);
}

function addCroppedAsset(slide, element, baseDir, manifestAssets) {
  // Resolve src: direct src wins, otherwise look up via manifest.assets[].id.
  let src = element.src;
  if (!src && element.assets && typeof element.assets === "object" && element.assets.id) {
    const resolved = resolveAssetSrc(element.assets.id, manifestAssets);
    if (resolved) src = resolved;
    else throw new Error(`cropped-asset references unknown manifest.assets id: ${element.assets.id}`);
  }
  if (!src) throw new Error("cropped-asset requires src or assets.id");
  const crop = element.crop;
  const imageOpts = applyElementRotation({
    path: localImagePath(baseDir, src),
    x: element.x,
    y: element.y,
    w: element.w,
    h: element.h
  }, element);
  if (element.id) {
    // Surface the manifest id in the slide XML so downstream tooling can correlate
    // generated objects back to their source blocks (cropped-asset provenance).
    imageOpts.objectName = element.id;
    imageOpts.altText = element.alt ?? element.altText ?? element.id;
  }
  if (crop && typeof crop === "object") {
    // pptxgenjs uses sizing with `type: "crop"` and a `w`/`h` describing the source crop box.
    imageOpts.sizing = {
      type: "crop",
      x: Number(crop.x) || 0,
      y: Number(crop.y) || 0,
      w: Number(crop.w) || 0,
      h: Number(crop.h) || 0
    };
  }
  const hyperlink = hyperlinkOptions(element);
  if (hyperlink) imageOpts.hyperlink = hyperlink;
  slide.addImage(imageOpts);
}

function resolveAssetSrc(assetId, manifestAssets) {
  if (!Array.isArray(manifestAssets)) return null;
  const hit = manifestAssets.find((a) => a && a.id === assetId);
  return hit && typeof hit.src === "string" ? hit.src : null;
}

function addBackground(slide, background, manifest, design, baseDir) {
  if (background.type === "solid") {
    slide.background = { color: hex(resolveValue(background.color, design.tokens), design.tokens.colors.background) };
  } else if (background.type === "image") {
    slide.addImage({
      path: localImagePath(baseDir, background.src),
      x: 0,
      y: 0,
      w: manifest.deck.size.width,
      h: manifest.deck.size.height
    });
  } else if (background.type === "gradient") {
    const firstStop = background.gradient?.stops?.[0]?.color;
    slide.background = { color: hex(resolveValue(firstStop, design.tokens), design.tokens.colors.background) };
  }
}

function expandRenderableElements(elements) {
  return elements.flatMap((element) => {
    if (element.type === "chart") return expandChartElement(element);
    if (element.type === "diagram") return expandDiagramElement(element);
    return [element];
  });
}

function renderElement(slide, element, design, baseDir, counters, manifestAssets, language) {
  if (element.type === "text") {
    counters.text += 1;
    addText(slide, element, design, language);
  } else if (element.type === "shape") {
    counters.shape += 1;
    addShape(slide, element, design);
  } else if (element.type === "line") {
    counters.shape += 1;
    addLine(slide, element, design);
  } else if (element.type === "image") {
    counters.image += 1;
    if (element.vectorPreserved === true || element.mediaKind === "svg") counters.vectorPreserved = (counters.vectorPreserved ?? 0) + 1;
    addImage(slide, element, baseDir);
  } else if (element.type === "cropped-asset") {
    counters.croppedAsset = (counters.croppedAsset ?? 0) + 1;
    if (element.replicaFallback?.kind === "raster" || element.replicaFallback?.kind === "raster-fallback") {
      counters.rasterFallback = (counters.rasterFallback ?? 0) + 1;
    }
    counters.image += 1;
    addCroppedAsset(slide, element, baseDir, manifestAssets);
  } else if (element.type === "table") {
    counters.table += 1;
    addTable(slide, element, design);
  } else if (element.type === "chart") {
    counters.chart = (counters.chart ?? 0) + 1;
    addNativeChart(slide, element, design);
  } else if (element.type === "icon") {
    const added = addIcon(slide, element, design);
    counters.text += added.text;
    counters.shape += added.shape;
  }
}

export function editableLevel(counters) {
  const { text, shape, image, table } = counters;
  const chart = counters.chart ?? 0;
  const vectorPreserved = counters.vectorPreserved ?? 0;
  const croppedAsset = counters.croppedAsset ?? 0;
  // `image` includes vector media in the renderer, while callers may provide
  // only the explicit vector counter. Count the asset once, but never call a
  // vector-preserved SVG fully native/editable.
  const effectiveImage = Math.max(image ?? 0, vectorPreserved) + croppedAsset;
  const nativeShapes = shape + table + chart;

  // Level 1: raster fallback — images present but no editable text
  if (effectiveImage > 0 && text === 0) return 1;

  // Level 5: fully native — no raster images, with editable text
  if (effectiveImage === 0 && text > 0) return 5;

  // Level 4: native text + shapes/tables, plus some raster assets
  if (text > 0 && effectiveImage > 0 && nativeShapes > 0) return 4;

  // Level 3: text editable, but visuals are mostly rasterized
  if (text > 0 && effectiveImage > 0) return 3;

  // Level 2: shape/table-only slides or other sparse native content without text
  return 2;
}

function aggregateCounters(countersBySlide) {
  return countersBySlide.reduce(
    (acc, item) => {
      acc.text += item.text ?? 0;
      acc.shape += item.shape ?? 0;
      acc.image += item.image ?? 0;
      acc.table += item.table ?? 0;
      acc.croppedAsset += item.croppedAsset ?? 0;
      acc.vectorPreserved += item.vectorPreserved ?? 0;
      acc.rasterFallback += item.rasterFallback ?? 0;
      return acc;
    },
    { text: 0, shape: 0, image: 0, table: 0, croppedAsset: 0, vectorPreserved: 0, rasterFallback: 0 }
  );
}

function collectFontNames(manifest, design) {
  const fonts = new Set();
  const typography = design.tokens?.typography ?? {};
  for (const value of Object.values(typography)) {
    if (value && typeof value === "object" && value.fontFamily) {
      fonts.add(value.fontFamily);
    }
  }
  for (const slide of manifest.slides ?? []) {
    const style = slide.style ?? {};
    if (typeof style.fontFamily === "string") fonts.add(style.fontFamily);
    for (const element of slide.elements ?? []) {
      const elementStyle = element.style ?? {};
      if (typeof elementStyle.fontFamily === "string") fonts.add(elementStyle.fontFamily);
    }
  }
  return [...fonts];
}

async function main() {
  const [, , manifestArg, outputArg] = process.argv;
  if (!manifestArg || !outputArg) fail("usage: render-pptx.mjs <deck.manifest.json> <output.pptx>");
  const backendIndex = process.argv.indexOf("--backend");
  const backend = backendIndex >= 0 ? process.argv[backendIndex + 1] : "pptxgen";
  if (!["pptxgen"].includes(backend)) fail(`unsupported renderer backend: ${backend}`);
  const manifestPath = resolve(manifestArg);
  const outputPath = resolve(outputArg);
  const outputDir = dirname(outputPath);
  const baseDir = dirname(manifestPath);
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const baseSource = /\.json$/i.test(String(manifest.designSystem?.source ?? ""))
    ? "design-system/DESIGN.md"
    : manifest.designSystem.source;
  const baseDesign = await parseDesignFile(resolve(baseDir, baseSource));
  const design = manifest.designSystem?.tokens
    ? {
      ...baseDesign,
      tokens: {
        ...baseDesign.tokens,
        colors: { ...baseDesign.tokens.colors, ...(manifest.designSystem.tokens.colors ?? {}) }
      },
      chartTokens: manifest.designSystem.tokens,
      name: manifest.designSystem.name ?? baseDesign.name
    }
    : baseDesign;
  await mkdir(outputDir, { recursive: true });

  const pptx = new pptxgen();
  pptx.author = "pptx-creator";
  pptx.subject = manifest.deck.title;
  pptx.title = manifest.deck.title;
  pptx.defineLayout({ name: "CUSTOM_WIDE", width: manifest.deck.size.width, height: manifest.deck.size.height });
  pptx.layout = "CUSTOM_WIDE";

  const countersBySlide = [];
  const patches = [];
  for (const sourceSlide of manifest.slides) {
    const slide = pptx.addSlide();
    if (typeof sourceSlide.notes === "string" && sourceSlide.notes.trim()) {
      slide.addNotes(sourceSlide.notes);
    }
    const counters = { text: 0, shape: 0, image: 0, table: 0, vectorPreserved: 0, rasterFallback: 0 };
    addBackground(slide, sourceSlide.background, manifest, design, baseDir);
    const renderableElements = expandRenderableElements(sourceSlide.elements ?? []);
    const objects = new Map();
    for (const element of renderableElements) {
      const style = element.style ?? {};
      if (element.id && (element.connector || element.imageShape || style.gradient || ["roundRect", "pill"].includes(element.shape)
        || style.smallCaps || style.firstLineIndent != null || style.textDirection === "vertical" || style.rtl || style.textStroke || element.motion)) {
        objects.set(xmlEscape(element.id), element);
      }
    }
    patches.push({ objects, gradient: gradientFillXml(sourceSlide.background?.gradient), transition: sourceSlide.transition });
    for (const element of renderableElements) renderElement(slide, element, design, baseDir, counters, manifest.assets, manifest.deck.language);
    countersBySlide.push(counters);
  }

  await pptx.writeFile({ fileName: outputPath });
  await patchSlides(outputPath, patches, design);
  const customPaths = manifest.slides.map(slide => expandRenderableElements(slide.elements ?? []).filter(e=>e.customGeometry).map(e=>({id:e.id,customGeometry:e.customGeometry})));
  if (customPaths.some(entries=>entries.length)) await runOoxmlTool("patch-paths",outputPath,customPaths);
  await applyPptxGroups(outputPath, manifest);
  const editabilityCounter = aggregateCounters(countersBySlide);
  const fontNames = collectFontNames(manifest, design).map((requested) => ({
    element: "design-tokens",
    requested,
    fallback: requested
  }));
  const intermediate = {
    sourceCoordinates: [],
    fontNames,
    paletteMatches: [],
    paletteUnmapped: [],
    inlineColors: [],
    editabilityCounter,
    countersBySlide,
    preview: { status: "unavailable", reason: "renderer-does-not-own-route-proof" },
    layoutPaths: {},
    inputHints: {}
  };
  console.log(
    JSON.stringify(
      { pptxPath: outputPath, slides: manifest.slides.length, design: design.name, backend, intermediate },
      null,
      2
    )
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => fail(error instanceof Error ? error.message : String(error)));
}
