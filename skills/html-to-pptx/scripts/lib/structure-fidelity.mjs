import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { auditGroups, finding } from "./group-audit.mjs";
import { materializeLineBreaks } from "../render-pptx.mjs";
import { runOoxmlTool } from "./ooxml-tools.mjs";
import { isNativeChartElement, validateNativeChartData } from "./chart-renderer.mjs";
import { openPptxAudit } from "./pptx-object-tree.mjs";

export const STRUCTURE_FIDELITY_REPORT_VERSION = "1.0.0";
const SIDES = ["top", "right", "bottom", "left"];

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function prefixedSha256(value) {
  return `sha256:${sha256(value)}`;
}

export function canonicalText(value) {
  return String(value ?? "").replace(/\r\n?/g, "\n");
}

function canonicalManifest(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalManifest).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalManifest(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

async function digestManifest(manifest, manifestPath) {
  if (manifestPath) return prefixedSha256(await readFile(resolve(manifestPath)));
  return prefixedSha256(Buffer.from(canonicalManifest(manifest)));
}

function xmlAttribute(block, name) {
  return block.match(new RegExp(`\\b${name}="([^"]*)"`, "i"))?.[1] ?? null;
}

function slideRelationships(xml) {
  const relationships = new Map();
  for (const match of String(xml ?? "").matchAll(/<Relationship\b[^>]*\/?>/gi)) {
    const block = match[0];
    const id = xmlAttribute(block, "Id");
    const target = xmlAttribute(block, "Target");
    if (!id || !target) continue;
    relationships.set(id, { id, target, type: xmlAttribute(block, "Type") });
  }
  return relationships;
}

function chartZipPath(target) {
  const value = String(target ?? "").replaceAll("\\", "/");
  if (value.startsWith("/")) return value.slice(1);
  if (value.startsWith("../")) return `ppt/${value.replace(/^(\.\.\/)+/, "")}`;
  if (value.startsWith("ppt/")) return value;
  return `ppt/slides/${value}`;
}

function chartXmlKind(xml) {
  const value = String(xml ?? "");
  const hasArea = /<c:areaChart\b/i.test(value);
  const hasLine = /<c:lineChart\b/i.test(value);
  const hasBar = /<c:barChart\b/i.test(value);
  if (hasArea && hasLine) return "lineArea";
  if (hasLine) return "line";
  if (hasArea) return "area";
  if (hasBar) {
    const direction = value.match(/<c:barDir\b[^>]*\bval="([^"]+)"/i)?.[1] ?? "col";
    const grouping = value.match(/<c:grouping\b[^>]*\bval="([^"]+)"/i)?.[1] ?? "clustered";
    if (direction === "bar") return "horizontalBar";
    if (grouping === "stacked") return "stackedBar";
    return "groupedBar";
  }
  return null;
}

function chartXmlType(xml) {
  const value = String(xml ?? "");
  const hasArea = /<c:areaChart\b/i.test(value);
  const hasLine = /<c:lineChart\b/i.test(value);
  if (hasArea && hasLine) return "lineArea";
  if (hasLine) return "line";
  if (hasArea) return "area";
  if (/<c:barChart\b/i.test(value)) return "bar";
  return null;
}

function expectedChartXmlType(kind) {
  return ["groupedBar", "stackedBar", "horizontalBar"].includes(kind) ? "bar" : kind;
}

function chartElements(manifest) {
  return (manifest?.slides ?? []).flatMap((slide) => (slide.elements ?? [])
    .filter((element) => element?.type === "chart" && typeof element.id === "string" && isNativeChartElement(element))
    .map((element) => ({ slideId: slide.id, element })));
}

function textElements(manifest) {
  return (manifest?.slides ?? []).flatMap((slide) => (slide.elements ?? [])
    .filter((element) => element?.type === "text" && typeof element.id === "string")
    .map((element) => ({ slideId: slide.id, element })));
}

function shapeElements(manifest) {
  return (manifest?.slides ?? []).flatMap((slide) => (slide.elements ?? [])
    .filter((element) => element?.type === "shape" && typeof element.id === "string")
    .map((element) => ({ slideId: slide.id, element })));
}

function keyHeading(element) {
  const role = String(element?.role ?? "").toLowerCase();
  const tag = String(element?.tagName ?? "").toLowerCase();
  const size = Number(element?.style?.fontSize ?? 0);
  return ["h1", "h2"].includes(tag)
    || role === "title"
    || Number.isInteger(element?.maxLines)
    || size >= 28
    || Array.isArray(element?.renderedLines);
}

function expectedText(element) {
  return canonicalText(materializeLineBreaks(element?.text ?? "", element));
}

function lineLeadingSpaces(lines) {
  return lines.map((line) => (String(line).match(/^[ \t]*/) ?? [""])[0].length);
}

function sourceCoordinateLineBreakOffsets(lines, sourceText) {
  const source = canonicalText(sourceText);
  const offsets = [];
  let sourceCursor = 0;
  for (let index = 0; index < Math.max(0, lines.length - 1); index += 1) {
    const line = String(lines[index] ?? "");
    const directStart = source.indexOf(line, sourceCursor);
    let sourceEnd = directStart >= 0 ? directStart + line.length : sourceCursor;
    if (directStart < 0) {
      let cursor = sourceCursor;
      for (const character of line) {
        if (/\s/.test(character)) {
          while (cursor < source.length && /\s/.test(source[cursor])) cursor += 1;
          continue;
        }
        const match = source.indexOf(character, cursor);
        if (match < 0) break;
        cursor = match + 1;
      }
      sourceEnd = cursor;
    }
    offsets.push(sourceEnd);
    sourceCursor = sourceEnd;
    while (sourceCursor < source.length && /\s/.test(source[sourceCursor])) sourceCursor += 1;
  }
  return offsets;
}

function expectedBorderSides(element) {
  if (Array.isArray(element?.borderSides)) {
    return [...new Set(element.borderSides.map((side) => String(side?.side ?? side).toLowerCase()))]
      .filter((side) => SIDES.includes(side));
  }
  const style = element?.style ?? {};
  const hasExplicitSideProperties = SIDES.some((side) => {
    const cap = `${side[0].toUpperCase()}${side.slice(1)}`;
    return ["Width", "Style", "Color", "Transparency"].some((suffix) => Object.prototype.hasOwnProperty.call(style, `border${cap}${suffix}`));
  });
  const sides = [];
  for (const side of SIDES) {
    const cap = `${side[0].toUpperCase()}${side.slice(1)}`;
    const width = Number(style[`border${cap}Width`] ?? (hasExplicitSideProperties ? 0 : style.borderWidth));
    const borderStyle = String(style[`border${cap}Style`] ?? (hasExplicitSideProperties ? "solid" : (style.borderStyle ?? "solid"))).toLowerCase();
    if (width > 0 && !["none", "hidden"].includes(borderStyle)) sides.push(side);
  }
  return sides;
}

function actualBorderSides(element, byName, object) {
  const independent = SIDES.filter((side) => byName.has(`${element.id}-${side}-border`));
  if (object?.lineVisible) return [...SIDES];
  return independent;
}

function expectedShapeName(shape) {
  const value = String(shape ?? "rect");
  return value === "roundRect" || value === "pill" ? "roundRect" : value === "circle" ? "ellipse" : value;
}

function expectedAdjustment(element) {
  if (!["roundRect", "pill"].includes(element?.shape)) return null;
  const style = element?.style ?? {};
  const radiusPx = Number(style.borderRadius ?? style.borderRadiusY ?? style.radius ?? style.rounded);
  const shortSidePx = Math.min(Number(element.w), Number(element.h)) * 96;
  if (!(radiusPx >= 0 && shortSidePx > 0)) return null;
  return Math.round(Math.max(0, Math.min(50000, radiusPx / shortSidePx * 100000)));
}

export async function auditStructureFidelity({ manifest, manifestPath, pptxPath }, evidence) {
  const { zip, tree: readTree, sha256 } = evidence ?? await openPptxAudit(pptxPath);
  const manifestHash = await digestManifest(manifest, manifestPath);
  const pptxHash = `sha256:${sha256}`;
  const textAudits = [];
  const headingAudits = [];
  const codeAudits = [];
  const shapeAudits = [];
  const borderAudits = [];
  const chartAudits = [];
  const chartSlideAudits = [];
  const groupAudits = [];
  const groupSlideAudits = [];
  const findings = [];
  const objectsBySlide = new Map();
  const relationshipsBySlide = new Map();
  for (const [slideIndex, slide] of (manifest?.slides ?? []).entries()) {
    const tree = await readTree(`ppt/slides/slide${slideIndex + 1}.xml`);
    const relsXml = await zip.file(`ppt/slides/_rels/slide${slideIndex + 1}.xml.rels`)?.async("string") ?? "";
    objectsBySlide.set(slide.id, new Map(tree.flat.filter((object) => object.name).map((object) => [object.name, object])));
    relationshipsBySlide.set(slide.id, slideRelationships(relsXml));
    const groupReport = auditGroups(slide, tree);
    groupAudits.push(...groupReport.audits);
    groupSlideAudits.push({ slideId: slide.id, ...groupReport, passed: groupReport.findings.length === 0 });
    findings.push(...groupReport.findings);
  }

  for (const { slideId, element } of textElements(manifest)) {
    const object = objectsBySlide.get(slideId)?.get(element.id);
    const expected = expectedText(element);
    const actual = canonicalText(object?.text ?? "");
    const expectedHash = prefixedSha256(Buffer.from(expected));
    const actualHash = prefixedSha256(Buffer.from(actual));
    const passed = Boolean(object) && expectedHash === actualHash;
    textAudits.push({ slideId, elementId: element.id, expectedSha256: expectedHash, actualSha256: actualHash, passed });
    if (!passed) findings.push(finding(slideId, element.id, "text-canonical-sha256", `Text canonical SHA-256 mismatch for ${element.id}.`, { expectedSha256: expectedHash, actualSha256: actualHash }));

    const expectedLines = Array.isArray(element.renderedLines) ? element.renderedLines.map(canonicalText) : expected.split("\n");
    const actualLines = actual.split("\n");
    if (element?.style?.preserveWhitespace || ["pre", "pre-wrap", "break-spaces"].includes(String(element?.style?.whiteSpace ?? "").toLowerCase())) {
      const expectedLeading = lineLeadingSpaces(expectedLines);
      const actualLeading = lineLeadingSpaces(actualLines);
      const codePassed = expectedLines.length === actualLines.length && expectedLeading.join(",") === actualLeading.join(",");
      const audit = { slideId, elementId: element.id, expectedLineCount: expectedLines.length, actualLineCount: actualLines.length, expectedLeadingSpaces: expectedLeading, actualLeadingSpaces: actualLeading, passed: codePassed };
      codeAudits.push(audit);
      if (!codePassed) findings.push(finding(slideId, element.id, "code-whitespace", `Code line count or leading spaces changed for ${element.id}.`, audit));
    }
    if (keyHeading(element)) {
      const expectedBreaks = Array.isArray(element.lineBreakOffsets) ? element.lineBreakOffsets : [];
      const actualBreaks = sourceCoordinateLineBreakOffsets(actualLines, element.text ?? "");
      const headingPassed = expectedLines.length === actualLines.length
        && (expectedBreaks.length === 0 || expectedBreaks.join(",") === actualBreaks.join(","));
      const audit = { slideId, elementId: element.id, expectedLines, actualLines, expectedLineBreakOffsets: expectedBreaks, actualLineBreakOffsets: actualBreaks, passed: headingPassed };
      headingAudits.push(audit);
      if (!headingPassed) findings.push(finding(slideId, element.id, "heading-lines", `Key heading line structure changed for ${element.id}.`, audit));
    }
  }

  for (const { slideId, element } of shapeElements(manifest)) {
    const objects = objectsBySlide.get(slideId) ?? new Map();
    const object = objects.get(element.id);
    const expected = element.customGeometry ? "customGeometry" : expectedShapeName(element.shape);
    const actual = object?.customGeometry ? "customGeometry" : object?.shape ?? null;
    const expectedAdj = expectedAdjustment(element);
    const actualAdj = object?.adjustment ?? null;
    const pathPassed = !element.customGeometry || JSON.stringify(element.customGeometry.map(c=>({...c,points:c.points.map(p=>({x:Math.round(p.x*1000000),y:Math.round(p.y*1000000)}))}))) === JSON.stringify(object?.customGeometry);
    const shapePassed = pathPassed && Boolean(object) && expected === actual && (expectedAdj === null || expectedAdj === actualAdj);
    const shapeAudit = { slideId, elementId: element.id, expectedShape: expected, actualShape: actual, expectedRoundRectAdjustment: expectedAdj, actualRoundRectAdjustment: actualAdj, passed: shapePassed, shapeFidelity: element.shapeFidelity ?? null };
    shapeAudits.push(shapeAudit);
    if (!shapePassed) findings.push(finding(slideId, element.id, "shape-geometry", `Shape geometry mismatch for ${element.id}.`, shapeAudit));
    if (element.shapeFidelity?.status === "unsupported") {
      findings.push(finding(slideId, element.id, "shape-fidelity-unsupported", `Unsupported corner geometry for ${element.id}: ${element.shapeFidelity.reason}.`, { shapeFidelity: element.shapeFidelity }));
    }

    const expectedSides = expectedBorderSides(element);
    const independentSides = SIDES.filter((side) => objects.has(`${element.id}-${side}-border`));
    const baseShapeHasFullOutline = Boolean(object?.lineVisible);
    const actualSides = actualBorderSides(element, objects, object);
    const unexpectedFullOutline = expectedSides.length < SIDES.length && baseShapeHasFullOutline;
    const borderPassed = !unexpectedFullOutline
      && expectedSides.length === actualSides.length
      && expectedSides.every((side) => actualSides.includes(side));
    const borderAudit = {
      slideId,
      elementId: element.id,
      expectedBorderSides: expectedSides,
      actualBorderSides: actualSides,
      independentBorderSides: independentSides,
      baseShapeHasFullOutline,
      unexpectedFullOutline,
      passed: borderPassed
    };
    borderAudits.push(borderAudit);
    if (!borderPassed) findings.push(finding(slideId, element.id, "border-sides", `Border side structure mismatch for ${element.id}.`, borderAudit));
  }

  for (const [slideIndex, slide] of (manifest?.slides ?? []).entries()) {
    const expectedCharts = chartElements({ slides: [slide] });
    const objects = [...(objectsBySlide.get(slide.id)?.values() ?? [])];
    const actualChartObjects = objects.filter((object) => object.chartRelId);
    const expectedObjectNames = expectedCharts.map(({ element }) => element.id).sort();
    const actualObjectNames = actualChartObjects.map((object) => object.name).sort();
    const countPassed = expectedCharts.length === actualChartObjects.length;
    const slideAudit = {
      slideId: slide.id,
      slideIndex,
      expectedNativeCount: expectedCharts.length,
      actualChartCount: actualChartObjects.length,
      expectedObjectNames,
      actualObjectNames,
      passed: countPassed
    };
    chartSlideAudits.push(slideAudit);
    if (!countPassed) findings.push(finding(slide.id, null, "chart-count", `Native chart count mismatch on ${slide.id}.`, slideAudit));
  }

  const charts = [];
  for (const { slideId, element } of chartElements(manifest)) {
    const objects = objectsBySlide.get(slideId) ?? new Map();
    const object = objects.get(element.id);
    const objectList = [...objects.values()];
    const relationships = relationshipsBySlide.get(slideId) ?? new Map();
    const chartRelId = object?.chartRelId ?? null;
    const relationship = chartRelId ? relationships.get(chartRelId) : null;
    const chartTarget = relationship?.target ?? null;
    const chartPath = chartTarget ? chartZipPath(chartTarget) : null;
    const chartXml = chartPath ? await zip.file(chartPath)?.async("string") ?? null : null;
    const actualKind = chartXmlKind(chartXml);
    const actualType = chartXmlType(chartXml);
    const expectedType = expectedChartXmlType(element.kind);
    const primitiveDescendantIds = objectList
      .filter((candidate) => candidate.name?.startsWith(`${element.id}__chart__`))
      .map((candidate) => candidate.name)
      .sort();
    const relationshipTypePassed = Boolean(relationship?.type && /\/chart$/i.test(relationship.type));
    const relationshipPassed = Boolean(object?.kind === "graphicFrame" && chartRelId && relationship && relationshipTypePassed && chartXml);
    const semanticTypePassed = actualKind === element.kind;
    const typePassed = actualType === expectedType && semanticTypePassed;
    const noPrimitiveExpansion = primitiveDescendantIds.length === 0;
    const passed = relationshipPassed && typePassed && noPrimitiveExpansion;
    const chartAudit = {
      slideId,
      elementId: element.id,
      expectedNative: true,
      expectedKind: element.kind,
      expectedType,
      actualKind,
      actualType,
      objectName: object?.name ?? null,
      objectKind: object?.kind ?? null,
      chartRelId,
      chartTarget,
      chartXmlPath: chartPath,
      relationshipType: relationship?.type ?? null,
      relationshipTypePassed,
      relationshipPassed,
      semanticTypePassed,
      typePassed,
      primitiveDescendantIds,
      noPrimitiveExpansion,
      passed
    };
    chartAudits.push(chartAudit);
    charts.push({ id: element.id, kind: element.kind, chartPath, series: validateNativeChartData(element) });
    if (!relationshipPassed) findings.push(finding(slideId, element.id, "chart-relationship", `Native chart relationship is missing or not a graphicFrame for ${element.id}.`, chartAudit));
    if (!typePassed) findings.push(finding(slideId, element.id, "chart-type", `Native chart semantic type mismatch for ${element.id}.`, chartAudit));
    if (!noPrimitiveExpansion) findings.push(finding(slideId, element.id, "chart-expansion", `Native chart expanded into primitive descendants for ${element.id}.`, chartAudit));
  }

  const tableSources = (manifest.slides ?? []).flatMap((slide, slideIndex) =>
    (slide.elements ?? []).filter(e => e.type === "table").map(element => ({
      id: element.id, slideIndex,
      rows: element.sections?.length
        ? element.sections.flatMap(section => section.rows.map(row => row.cells))
        : [...(element.headers?.length ? [element.headers] : []), ...(element.rows ?? [])]
    })));
  const { chartData, tables } = charts.length || tableSources.length
    ? await runOoxmlTool("audit-native", pptxPath, { charts, tables: tableSources })
    : { chartData: [], tables: [] };
  for (const item of chartData) if (!item.passed) findings.push(finding(null, item.id, "chart-data", "Chart cache/workbook does not match source data.", item));
  for (const item of tables) if (!item.passed) findings.push(finding(manifest.slides[item.slideIndex]?.id, item.id, "table-content", "Native table text or merge topology differs from source.", item));
  const criticalCount = findings.filter((item) => item.severity === "critical").length;
  return {
    version: STRUCTURE_FIDELITY_REPORT_VERSION,
    status: criticalCount === 0 ? "passed" : "failed",
    bindings: { manifestHash, pptxHash },
    text: textAudits,
    code: codeAudits,
    headings: headingAudits,
    shapes: shapeAudits,
    borders: borderAudits,
    charts: chartAudits,
    chartData,
    tables,
    chartSlides: chartSlideAudits,
    groups: groupAudits,
    groupSlides: groupSlideAudits,
    findings,
    summary: {
      textCount: textAudits.length,
      codeCount: codeAudits.length,
      headingCount: headingAudits.length,
      shapeCount: shapeAudits.length,
      borderCount: borderAudits.length,
      chartCount: chartAudits.length,
      chartExpectedCount: chartSlideAudits.reduce((sum, item) => sum + item.expectedNativeCount, 0),
      chartActualCount: chartSlideAudits.reduce((sum, item) => sum + item.actualChartCount, 0),
      groupCount: groupAudits.length,
      groupExpectedCount: groupSlideAudits.reduce((sum, item) => sum + item.expectedGroupCount, 0),
      groupActualCount: groupSlideAudits.reduce((sum, item) => sum + item.actualGroupCount, 0),
      backgroundGridTopLevelObjects: groupSlideAudits.reduce((sum, item) => sum + item.actualGridCount, 0),
      criticalCount,
      warningCount: 0,
      blocked: criticalCount > 0
    }
  };
}
