import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { auditGroups } from "./group-audit.mjs";
import { preflightLayout } from "./check-layout-safety.mjs";
import { openPptxAudit } from "./pptx-object-tree.mjs";
import { EMU_PER_INCH } from "./group-renderer.mjs";

export const PPTX_GEOMETRY_REPORT_VERSION = "0.4.0";

const LINEAGE_TYPES = new Set(["text", "shape", "image", "cropped-asset", "line", "group"]);
const POST_RENDER_SAFETY_KINDS = new Set([
  "content-occlusion",
  "decoration-occlusion",
  "semantic-container-escape",
  "semantic-safe-inset",
  "text-required-bounds",
  "title-line-limit",
  "title-content-gap",
  "excessive-whitespace",
  "connector-detached",
  "connector-direction",
  "connector-marker-missing",
  "connector-obstructed",
  "connector-route-invalid"
]);
const GENERIC_OBJECT_NAME = /^(?:Shape|Text|Picture|Image|Group|Table|Chart|Diagram)\s+\d+$/i;

function canonicalJson(value) {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().filter((key) => !["createdAt", "generatedAt"].includes(key)).map((key) => [key, canonicalJson(value[key])]));
  }
  return value;
}

function canonicalJsonHash(value) {
  return `sha256:${createHash("sha256").update(JSON.stringify(canonicalJson(value))).digest("hex")}`;
}

async function manifestBindingHash(manifest, manifestPath) {
  if (manifestPath) return `sha256:${createHash("sha256").update(await readFile(resolve(manifestPath))).digest("hex")}`;
  return canonicalJsonHash(manifest);
}

async function canonicalPptxHash(zip) {
  const digest = createHash("sha256");
  const names = Object.keys(zip.files).filter((name) => !zip.files[name].dir).sort();
  for (const name of names) {
    let bytes = await zip.file(name).async("nodebuffer");
    if (name === "docProps/core.xml") {
      bytes = Buffer.from(bytes.toString("utf8").replace(/(<dcterms:(?:created|modified)[^>]*>)[^<]*(<\/dcterms:(?:created|modified)>)/g, "$1TIMESTAMP-NORMALIZED$2"), "utf8");
    }
    digest.update(name);
    digest.update("\u0000");
    digest.update(bytes);
    digest.update("\u0000");
  }
  return `sha256:${digest.digest("hex")}`;
}

function expectedLineage(slide) {
  return (slide.elements ?? [])
    .filter((element) => LINEAGE_TYPES.has(element?.type) && typeof element.id === "string" && element.id.length > 0)
    .map((element) => element.id);
}

function isCriticalTitle(element) {
  const role = String(element?.role ?? "").toLowerCase();
  const id = String(element?.id ?? "").toLowerCase();
  return ["title", "headline", "slide-title"].includes(role)
    || /(^|[-_])(title|headline)([-_]|$)/.test(id);
}

function actualElementGeometry(element, object) {
  if (!object) return element;
  const x = object.x / EMU_PER_INCH;
  const y = object.y / EMU_PER_INCH;
  const w = object.cx / EMU_PER_INCH;
  const h = object.cy / EMU_PER_INCH;
  if (element.type !== "line") return { ...element, x, y, w, h };
  return {
    ...element,
    x: object.flipH ? x + w : x,
    y: object.flipV ? y + h : y,
    w: object.flipH ? -w : w,
    h: object.flipV ? -h : h
  };
}

function postRenderSafetyFindings(manifest, slide, objectsByName, options = {}) {
  const elements = (slide.elements ?? [])
    .filter((element) => LINEAGE_TYPES.has(element?.type) && objectsByName.has(element.id))
    .map((element) => actualElementGeometry(element, objectsByName.get(element.id)));
  if (elements.length === 0) return [];
  // Group wrappers are structural and their children are already represented
  // by the measured objects above. Omit the wrapper from the reconstructed
  // safety manifest so the preflight cannot treat chart/table descendants as
  // missing group members or double-count the wrapper.
  const safetyElements = elements.filter((element) => element?.type !== "group");
  const actualManifest = {
    ...manifest,
    slides: [{ ...slide, elements: safetyElements }]
  };
  const sourcePreservingReplica = ["image", "pdf"].includes(String(manifest?.metadata?.inputType ?? "").toLowerCase())
    || String(manifest?.metadata?.mode ?? "").toLowerCase() === "replica";
  return preflightLayout(actualManifest, {
    strict: true, mode: sourcePreservingReplica ? "replica" : "creative",
    fontCatalog: options.fontCatalog, designTokens: options.designTokens
  }).checks
    .filter((check) => check.severity === "critical"
      && POST_RENDER_SAFETY_KINDS.has(check.type)
      && !(options.allowCompositionViolation === true && check.type === "excessive-whitespace"))
    .map((check) => ({
      slideId: slide.id,
      elementId: check.target ?? "__slide__",
      kind: check.type,
      severity: "critical",
      message: `Final PPTX geometry: ${check.message}`
    }));
}

function dedupeFindings(findings) {
  const seen = new Set();
  return findings.filter((finding) => {
    const key = `${finding.slideId}\u0000${finding.elementId}\u0000${finding.kind}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function lineFindings(slide, objectsByName) {
  const findings = [];
  for (const line of (slide.elements ?? []).filter((element) => element?.type === "line")) {
    const object = objectsByName.get(line.id);
    if (!object) continue;
    const style = line.style ?? {};
    if (line.connector && !object.endArrow) {
      findings.push({
        slideId: slide.id,
        elementId: line.id,
        kind: "connector-marker-missing",
        severity: "critical",
        message: `Relationship connector ${line.id} has no target-facing end marker in PPTX XML.`
      });
    }
    if (line.connector && style.beginArrowType && !style.endArrowType) {
      findings.push({
        slideId: slide.id,
        elementId: line.id,
        kind: "connector-direction",
        severity: "critical",
        message: `Relationship connector ${line.id} declares only a source-side arrow marker.`
      });
    }
    const direction = String(line.axisDirection ?? "").toLowerCase();
    const w = Number(line.w);
    const h = Number(line.h);
    const directionOk = direction === "left" ? w < 0
      : direction === "right" ? w > 0
        : direction === "up" ? h < 0
          : direction === "down" ? h > 0
            : true;
    if (line.role === "axis" && direction && !directionOk) {
      findings.push({
        slideId: slide.id,
        elementId: line.id,
        kind: "connector-direction",
        severity: "critical",
        message: `Axis ${line.id} geometry does not match axisDirection=${direction}.`
      });
    }
  }
  return findings;
}

export async function auditPptxGeometry(pptxPath, manifest, options = {}, evidence) {
  const { zip, tree } = evidence ?? await openPptxAudit(pptxPath);
  const findings = [];
  const slides = [];
  const manifestSlides = manifest?.slides ?? [];
  const slidePaths = Object.keys(zip.files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    .sort((a, b) => Number(a.match(/slide(\d+)/)?.[1]) - Number(b.match(/slide(\d+)/)?.[1]));
  const auditSlides = manifestSlides.length > 0
    ? manifestSlides
    : slidePaths.map((_, index) => ({ id: `slide-${String(index + 1).padStart(3, "0")}`, elements: [] }));
  for (const [slideIndex, slide] of auditSlides.entries()) {
    const path = `ppt/slides/slide${slideIndex + 1}.xml`;
    const file = zip.file(path);
    if (!file) {
      findings.push({ slideId: slide.id, elementId: "__slide__", kind: "pptx-object-lineage", severity: "critical", message: `PPTX is missing ${path}.` });
      continue;
    }
    const parsed = await tree(path);
    const objects = parsed.flat.map((object) => ({
      ...object,
      x: Number(object.transform?.off?.x ?? 0),
      y: Number(object.transform?.off?.y ?? 0),
      cx: Number(object.transform?.ext?.cx ?? 0),
      cy: Number(object.transform?.ext?.cy ?? 0)
    }));
    const byName = new Map(objects.filter((object) => object.name).map((object) => [object.name, object]));
    const generic = objects.filter((object) => GENERIC_OBJECT_NAME.test(object.name));
    if (generic.length > 0) {
      findings.push({
        slideId: slide.id,
        elementId: generic[0].name,
        kind: "pptx-object-lineage",
        severity: "critical",
        message: `PPTX contains generic Office object names (${generic.map((object) => object.name).join(", ")}); every rendered object must retain manifest ID lineage.`
      });
    }
    const groups = auditGroups(slide, parsed);
    findings.push(...groups.findings);
    for (const object of objects.filter((item) => item.cx < 0 || item.cy < 0)) {
      findings.push({
        slideId: slide.id,
        elementId: object.name || `object-${object.order + 1}`,
        kind: "negative-line-extent",
        severity: "critical",
        message: `PPTX object ${object.name || object.order + 1} writes a negative extent (${object.cx}, ${object.cy}).`
      });
    }
    const expected = expectedLineage(slide);
    const missing = expected.filter((id) => !byName.has(id));
    const expectedIds = new Set(expected);
    const actualOrder = objects.filter((object) => expectedIds.has(object.name)).map((object) => object.name);
    const expectedOrder = expected.filter((id) => byName.has(id));
    if (manifestSlides.length > 0 && missing.length > 0) {
      findings.push({
        slideId: slide.id,
        elementId: missing[0],
        kind: "pptx-object-lineage",
        severity: "critical",
        message: `PPTX objects are missing manifest ids: ${missing.join(", ")}.`
      });
    }
    if (manifestSlides.length > 0 && options.requireOrder !== false && actualOrder.join("\u0000") !== expectedOrder.join("\u0000")) {
      findings.push({
        slideId: slide.id,
        elementId: expectedOrder[0] ?? "__slide__",
        kind: "pptx-object-lineage",
        severity: "critical",
        message: "PPTX object order does not match manifest order."
      });
    }
    if (manifestSlides.length > 0) {
      for (const element of (slide.elements ?? []).filter((item) => item?.type === "text" && isCriticalTitle(item) && byName.has(item.id))) {
        const object = byName.get(element.id);
        if (!object?.viewerAutofit) continue;
        findings.push({
          slideId: slide.id,
          elementId: element.id,
          kind: "viewer-dependent-autofit",
          severity: "critical",
          message: `Critical title ${element.id} relies on viewer-dependent autofit; author explicit font size and measured geometry instead.`
        });
      }
      findings.push(...lineFindings(slide, byName));
      findings.push(...postRenderSafetyFindings(manifest, slide, byName, options));
    }
    slides.push({
      slideId: slide.id,
      expectedObjectCount: expected.length,
      matchedObjectCount: expected.length - missing.length,
      objectCount: objects.length,
      expectedGroupCount: groups.expectedGroupCount,
      actualGroupCount: groups.actualGroupCount,
      backgroundGridTopLevelObjects: groups.actualGridCount,
      childTransformMismatches: groups.audits
        .filter(group => group.childTransformMismatches.length)
        .map(group => ({ groupId: group.elementId, mismatches: group.childTransformMismatches }))
    });
  }
  if (manifestSlides.length === 0) {
    const named = slides.reduce((sum, slide) => sum + slide.objectCount, 0);
    const customNames = [];
    for (const path of slidePaths) {
      const objects = (await tree(path)).flat;
      customNames.push(...objects.map((object) => object.name).filter((name) => name && !GENERIC_OBJECT_NAME.test(name)));
    }
    if (named > 0 && customNames.length === 0) {
      findings.push({
        slideId: auditSlides[0]?.id ?? "slide-001",
        elementId: "__deck__",
        kind: "pptx-object-lineage",
        severity: "critical",
        message: "PPTX contains only generic Office object names; manifest ID lineage cannot be proven and formal-pipeline provenance is missing."
      });
    }
  }
  const uniqueFindings = dedupeFindings(findings);
  const criticalCount = uniqueFindings.filter((finding) => finding.severity === "critical").length;
  return {
    version: PPTX_GEOMETRY_REPORT_VERSION,
    pptx: relative(options.baseDir ?? dirname(resolve(pptxPath)), resolve(pptxPath)).replaceAll("\\", "/") || "final.pptx",
    bindings: { manifestHash: await manifestBindingHash(manifest, options.manifestPath), pptxHash: await canonicalPptxHash(zip) },
    slides,
    findings: uniqueFindings,
    summary: {
      slideCount: auditSlides.length,
      criticalCount,
      warningCount: uniqueFindings.length - criticalCount,
      groupExpectedCount: slides.reduce((sum, slide) => sum + Number(slide.expectedGroupCount ?? 0), 0),
      groupActualCount: slides.reduce((sum, slide) => sum + Number(slide.actualGroupCount ?? 0), 0),
      backgroundGridTopLevelObjects: slides.reduce((sum, slide) => sum + Number(slide.backgroundGridTopLevelObjects ?? 0), 0),
      blocked: criticalCount > 0
    }
  };
}
