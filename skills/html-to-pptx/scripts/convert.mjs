#!/usr/bin/env node
import { htmlSnapshot } from "./parsers/html/slide-ir.mjs";
import { projectPptx } from "./renderers/pptx/project.mjs";
import { auditSourceContent } from "./lib/source-content-audit.mjs";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  access,
  copyFile,
  cp,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile
} from "node:fs/promises";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep
} from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { parse } from "node-html-parser";
import { writeManifestFromHtml, fetchRemoteAssetSecure } from "./html-to-manifest.mjs";
import { inspectHtmlFile } from "./measure-html.mjs";
import { editableLevel } from "./render-pptx.mjs";
import { parseDesignFile } from "./parse-design-md.mjs";
import { validatePresentationPackage } from "./validate-presentation-package.mjs";
import {
  auditHtmlFile,
  launchHtmlBrowser,
  withSettledHtmlPage,
  withTemporarilyVisibleSlide
} from "./lib/html-layout-audit.mjs";
import {
  formatReport,
  preflightLayout
} from "./lib/check-layout-safety.mjs";
import {
  createFontMetricsCatalog,
  preflightFonts
} from "./lib/font-preflight.mjs";
import { materializeTextFonts } from "./lib/text-fit.mjs";
import { openPptxAudit } from "./lib/pptx-object-tree.mjs";
import { auditPptxGeometry } from "./lib/pptx-geometry-audit.mjs";
import { auditStructureFidelity } from "./lib/structure-fidelity.mjs";
import { reconcileExplicitGroups } from "./lib/html-to-manifest-core.mjs";
import { calculateEditabilityCoverage, EDITABILITY_COVERAGE_VERSION } from "./lib/editability-coverage.mjs";
import { buildComponentRegions } from "./lib/component-regions.mjs";
import {
  CHART_KINDS,
  FIDELITY_CHART_KINDS,
  isNativeChartElement,
  validateNativeChartData
} from "./lib/chart-renderer.mjs";

const execFileAsync = promisify(execFile);
const SKILL_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SKILL_VERSION = "2.0.0";
const PROTOCOL_VERSION = "1.0.0";
const MIN_BROWSER_TIMEOUT_MS = 90_000;
const MAX_REPAIR_ATTEMPTS = 3;
const DEFAULT_VISUAL_THRESHOLD = 48;
const DEFAULT_SSIM_THRESHOLD = 0.85;
const DEFAULT_NORMALIZED_MAE_THRESHOLD = 12 / 255;
const MIN_EDITABILITY_LEVEL = 3;
const MIN_NATIVE_COVERAGE = 0.90;
const QUALITY_PROFILES = Object.freeze({
  default: Object.freeze({
    name: "default",
    minimumLevel: MIN_EDITABILITY_LEVEL,
    minimumNativeObjectCoverage: MIN_NATIVE_COVERAGE,
    minimumSemanticEditabilityCoverage: null,
    minimumSsim: DEFAULT_SSIM_THRESHOLD,
    maximumNormalizedMae: DEFAULT_NORMALIZED_MAE_THRESHOLD,
    minimumComponentSsim: DEFAULT_SSIM_THRESHOLD,
    maximumComponentNormalizedMae: DEFAULT_NORMALIZED_MAE_THRESHOLD,
    componentSelection: "risk",
    requireComponents: false
  }),
  "replica-strict": Object.freeze({
    name: "replica-strict",
    minimumLevel: 4,
    minimumNativeObjectCoverage: MIN_NATIVE_COVERAGE,
    minimumSemanticEditabilityCoverage: 0.90,
    minimumSsim: 0.90,
    maximumNormalizedMae: DEFAULT_NORMALIZED_MAE_THRESHOLD,
    minimumComponentSsim: 0.94,
    maximumComponentNormalizedMae: DEFAULT_NORMALIZED_MAE_THRESHOLD,
    componentSelection: "all",
    requireComponents: true
  })
});
const PROTOCOL_FILENAMES = [
  "presentation-package.json",
  "deck-manifest.json"
];
const GENERATED_TOP_LEVEL = [
  "final.pptx",
  "final.pptx.pending",
  "presentation-package.json",
  "output-manifest.json",
  "qa-report.json",
  "qa-report.md",
  "editable-report.json",
  "editable-report.md",
  "compatibility-report.json",
  "fallback-ledger.json",
  "font-report.json",
  "contract-report.json",
  "layout-safety-report.json",
  "pptx-geometry-report.json",
  "structure-fidelity-report.json",
  "source-content-audit.json",
  "visual-comparison.json",
  "component-comparison.json",
  "component-regions.json",
  "html-layout-report.json",
  "html-mobile-report.json",
  "failure-report.json",
  "deck.manifest.json",
  "layout-measurements.json",
  "inputHints.json",
  "deck.prepared.html",
  "design-tokens.json",
  "preview",
  "visual-diff",
  "component-diff",
  "components",
  "evidence",
  "assets",
  "design-system"
];
export class HtmlToPptxError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = "HtmlToPptxError";
    this.code = code;
    this.details = details;
  }
}

function fail(code, message, details) {
  throw new HtmlToPptxError(code, message, details);
}

function numberOption(value, label) {
  const number = Number(value);
  if (!Number.isFinite(number)) fail("E_ARGUMENT", `${label} must be a finite number`);
  return number;
}

export function resolveQualityProfile(name = "default") {
  if (!Object.prototype.hasOwnProperty.call(QUALITY_PROFILES, name)) {
    fail("E_ARGUMENT", `quality profile must be one of: ${Object.keys(QUALITY_PROFILES).join("|")}`);
  }
  return QUALITY_PROFILES[name];
}

export function parseArgs(argv) {
  const options = {
    maxRepairAttempts: MAX_REPAIR_ATTEMPTS,
    browserTimeoutMs: MIN_BROWSER_TIMEOUT_MS,
    visualThreshold: DEFAULT_VISUAL_THRESHOLD,
    qualityProfile: "default",
    allowRemoteAssets: false,
    overwrite: false
  };
  const positional = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--max-repair-attempts") {
      options.maxRepairAttempts = numberOption(argv[++index], arg);
    } else if (arg === "--browser-timeout-ms") {
      options.browserTimeoutMs = numberOption(argv[++index], arg);
    } else if (arg === "--visual-threshold") {
      options.visualThreshold = numberOption(argv[++index], arg);
    } else if (arg === "--quality-profile") {
      const value = argv[++index];
      if (!value || value.startsWith("--")) fail("E_ARGUMENT", "--quality-profile requires default|replica-strict");
      options.qualityProfile = value;
      resolveQualityProfile(options.qualityProfile);
    } else if (arg === "--allow-remote-assets") {
      options.allowRemoteAssets = true;
    } else if (arg === "--overwrite") {
      options.overwrite = true;
    } else if (arg === "--design-system") {
      options.designSystem = argv[++index];
    } else if (arg.startsWith("--")) {
      fail("E_ARGUMENT", `unknown option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  if (!Number.isInteger(options.maxRepairAttempts)
    || options.maxRepairAttempts < 0
    || options.maxRepairAttempts > MAX_REPAIR_ATTEMPTS) {
    fail("E_ARGUMENT", `--max-repair-attempts must be an integer from 0 to ${MAX_REPAIR_ATTEMPTS}`);
  }
  if (options.browserTimeoutMs < MIN_BROWSER_TIMEOUT_MS) {
    fail("E_ARGUMENT", `--browser-timeout-ms must be at least ${MIN_BROWSER_TIMEOUT_MS}`);
  }
  if (options.visualThreshold < 0 || options.visualThreshold > 255) {
    fail("E_ARGUMENT", "--visual-threshold must be between 0 and 255");
  }
  return { input: positional[0], output: positional[1], options };
}

function pathWithin(root, candidate) {
  const rel = relative(resolve(root), resolve(candidate));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

async function readJson(path, code = "E_JSON") {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    fail(code, `cannot read JSON ${path}: ${error.message}`);
  }
}

async function packageInput(packagePath) {
  const resolvedPackagePath = resolve(packagePath);
  const value = await readJson(resolvedPackagePath, "E_PROTOCOL_JSON");
  let summary;
  try {
    summary = validatePresentationPackage(value);
  } catch (error) {
    throw new HtmlToPptxError(error.code ?? "E_PROTOCOL", error.message, {
      path: error.path ?? "$"
    });
  }
  if (!["html-presentation", "image-reconstruction"].includes(value.kind)) {
    fail("E_PROTOCOL_KIND", `package kind ${value.kind} cannot be converted from HTML`);
  }
  if (!value.entrypoint) {
    fail("E_PROTOCOL_ENTRYPOINT", "presentation-package 1.0.0 requires an HTML entrypoint for this Skill");
  }
  const root = dirname(resolvedPackagePath);
  const entrypoint = resolve(root, value.entrypoint);
  if (!pathWithin(root, entrypoint)) {
    fail("E_PROTOCOL_PATH", `entrypoint escapes the package root: ${value.entrypoint}`);
  }
  let realRoot;
  let realEntrypoint;
  try {
    [realRoot, realEntrypoint] = await Promise.all([realpath(root), realpath(entrypoint)]);
  } catch (error) {
    fail("E_INPUT_NOT_FOUND", `package entrypoint is not readable: ${entrypoint}`, {
      cause: error.code
    });
  }
  if (!pathWithin(realRoot, realEntrypoint)) {
    fail("E_PROTOCOL_PATH", `entrypoint resolves outside the package root: ${value.entrypoint}`);
  }
  if (![".html", ".htm"].includes(extname(realEntrypoint).toLowerCase())) {
    fail("E_INPUT_TYPE", `package entrypoint must be HTML: ${value.entrypoint}`);
  }
  return {
    inputKind: "presentation-package",
    htmlPath: realEntrypoint,
    packagePath: resolvedPackagePath,
    packageRoot: realRoot,
    packageManifest: value,
    protocolSummary: summary
  };
}

export async function resolveHtmlInput(inputPath) {
  if (!inputPath) fail("E_ARGUMENT", "input path is required");
  const resolvedInput = resolve(inputPath);
  let inputStat;
  try {
    inputStat = await stat(resolvedInput);
  } catch (error) {
    fail("E_INPUT_NOT_FOUND", `input does not exist: ${resolvedInput}`, {
      cause: error.code
    });
  }
  if (inputStat.isFile()) {
    const extension = extname(resolvedInput).toLowerCase();
    if ([".html", ".htm"].includes(extension)) {
      return {
        inputKind: "plain-html",
        htmlPath: await realpath(resolvedInput),
        packagePath: null,
        packageRoot: dirname(await realpath(resolvedInput)),
        packageManifest: null,
        protocolSummary: null
      };
    }
    if (extension === ".json") return packageInput(resolvedInput);
    fail("E_INPUT_TYPE", `input must be an HTML file, directory, or presentation-package JSON: ${resolvedInput}`);
  }
  if (!inputStat.isDirectory()) {
    fail("E_INPUT_TYPE", `input is not a regular file or directory: ${resolvedInput}`);
  }
  for (const filename of PROTOCOL_FILENAMES) {
    const candidate = join(resolvedInput, filename);
    try {
      if ((await stat(candidate)).isFile()) return packageInput(candidate);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  const indexPath = join(resolvedInput, "index.html");
  try {
    if ((await stat(indexPath)).isFile()) {
      return {
        inputKind: "html-directory",
        htmlPath: await realpath(indexPath),
        packagePath: null,
        packageRoot: await realpath(resolvedInput),
        packageManifest: null,
        protocolSummary: null
      };
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const htmlFiles = (await readdir(resolvedInput))
    .filter((name) => [".html", ".htm"].includes(extname(name).toLowerCase()));
  if (htmlFiles.length === 1) {
    return {
      inputKind: "html-directory",
      htmlPath: await realpath(join(resolvedInput, htmlFiles[0])),
      packagePath: null,
      packageRoot: await realpath(resolvedInput),
      packageManifest: null,
      protocolSummary: null
    };
  }
  fail(
    "E_INPUT_AMBIGUOUS",
    `directory must contain index.html, one HTML file, or a supported protocol file; found ${htmlFiles.length} HTML files`
  );
}

async function prepareOutput(outputDir, overwrite) {
  if (!outputDir) fail("E_ARGUMENT", "output directory is required");
  const output = resolve(outputDir);
  let entries = [];
  try {
    const info = await lstat(output);
    if (info.isSymbolicLink()) {
      fail("E_OUTPUT_SYMLINK", `output directory cannot be a symbolic link: ${output}`);
    }
    if (!info.isDirectory()) {
      fail("E_OUTPUT_TYPE", `output must be a real directory: ${output}`);
    }
    entries = await readdir(output);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    await mkdir(output, { recursive: true });
  }
  await assertNoOutputSymlinks(output);
  if (entries.length > 0 && !overwrite) {
    fail("E_OUTPUT_EXISTS", `output directory is not empty; pass --overwrite to replace generated artifacts: ${output}`);
  }
  if (overwrite) {
    for (const name of GENERATED_TOP_LEVEL) {
      await rm(join(output, name), { recursive: true, force: true });
    }
    const residual = await readdir(output);
    if (residual.length > 0) {
      fail("E_OUTPUT_STALE", `output contains unrecognized residual entries after overwrite cleanup: ${residual.join(", ")}`);
    }
  }
  await mkdir(output, { recursive: true });
  return output;
}

async function assertNoOutputSymlinks(outputDir, currentDir = outputDir) {
  for (const entry of await readdir(currentDir, { withFileTypes: true })) {
    const path = join(currentDir, entry.name);
    const relativePath = relative(outputDir, path).replaceAll("\\", "/");
    if (entry.isSymbolicLink()) {
      fail("E_OUTPUT_SYMLINK", `output contains an unsupported symbolic link: ${relativePath}`);
    }
    if (entry.isDirectory()) await assertNoOutputSymlinks(outputDir, path);
  }
}

function remoteAssetUrls(html) {
  const urls = new Set();
  for (const match of html.matchAll(/https?:\/\/[^\s"'(),<>]+/gi)) {
    urls.add(match[0]);
  }
  return [...urls];
}

function imageExtension(bytes, sourceUrl = "") {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return ".png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return ".jpg";
  if (bytes.subarray(0, 6).toString("ascii").startsWith("GIF8")) return ".gif";
  if (bytes.subarray(0, 4).toString("ascii") === "RIFF"
    && bytes.subarray(8, 12).toString("ascii") === "WEBP") return ".webp";
  if (/^\s*<svg[\s>]/i.test(bytes.toString("utf8", 0, Math.min(bytes.length, 512)))) return ".svg";
  const extension = extname(new URL(sourceUrl).pathname).toLowerCase();
  return [".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"].includes(extension)
    ? extension
    : ".bin";
}

async function prepareBrowserHtml(input, outputDir, options) {
  const source = await readFile(input.htmlPath, "utf8");
  const urls = remoteAssetUrls(source);
  if (urls.length === 0) return { browserHtmlPath: input.htmlPath, remoteAssets: [] };
  if (!options.allowRemoteAssets) {
    fail("E_REMOTE_ASSET", `remote assets are disabled; pass --allow-remote-assets (${urls[0]})`);
  }
  const assetsDir = join(outputDir, "assets");
  await mkdir(assetsDir, { recursive: true });
  let localized = source;
  const remoteAssets = [];
  for (const [index, url] of urls.entries()) {
    let bytes;
    try {
      bytes = await fetchRemoteAssetSecure(url, {
        timeoutMs: options.browserTimeoutMs,
        maxBytes: 10 * 1024 * 1024,
        maxRedirects: 3
      });
    } catch (error) {
      fail("E_REMOTE_ASSET", `cannot localize remote asset ${url}: ${error.message}`);
    }
    const extension = imageExtension(bytes, url);
    if (extension === ".bin") {
      fail("E_REMOTE_ASSET", `remote asset has an unsupported image format: ${url}`);
    }
    const path = join(assetsDir, `remote-${String(index + 1).padStart(3, "0")}${extension}`);
    await writeFile(path, bytes);
    localized = localized.split(url).join(pathToFileURL(path).href);
    remoteAssets.push({ url, path });
  }
  const baseTag = `<base href="${pathToFileURL(dirname(input.htmlPath) + sep).href}">`;
  localized = /<head\b[^>]*>/i.test(localized)
    ? localized.replace(/<head\b[^>]*>/i, (match) => `${match}${baseTag}`)
    : `${baseTag}${localized}`;
  const browserHtmlPath = join(outputDir, "deck.prepared.html");
  await writeFile(browserHtmlPath, localized, "utf8");
  return { browserHtmlPath, remoteAssets };
}

function sha256Bytes(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function sha256File(path) {
  return sha256Bytes(await readFile(path));
}

function dataImage(value) {
  const match = String(value).match(/^data:(image\/(?:png|jpeg|gif|webp|svg\+xml));base64,([\s\S]+)$/i);
  if (!match) return null;
  const extensions = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/gif": ".gif",
    "image/webp": ".webp",
    "image/svg+xml": ".svg"
  };
  return {
    bytes: Buffer.from(match[2], "base64"),
    extension: extensions[match[1].toLowerCase()]
  };
}

function pathWithoutQuery(value) {
  return String(value).split(/[?#]/, 1)[0];
}

async function localizeManifestAssets(manifest, input, outputDir) {
  const assetsDir = join(outputDir, "assets");
  await mkdir(assetsDir, { recursive: true });
  const copies = new Map();
  const ledger = [];

  async function localize(src, hint) {
    if (!src) return src;
    if (/^https?:\/\//i.test(src)) {
      fail("E_REMOTE_ASSET", `unlocalized remote asset remained in the manifest: ${src}`);
    }
    let bytes;
    let extension;
    let sourcePath = null;
    const embedded = dataImage(src);
    if (embedded) {
      bytes = embedded.bytes;
      extension = embedded.extension;
    } else {
      try {
        sourcePath = String(src).startsWith("file:")
          ? fileURLToPath(src)
          : isAbsolute(src)
            ? pathWithoutQuery(src)
            : resolve(dirname(input.htmlPath), pathWithoutQuery(src));
      } catch (error) {
        fail("E_ASSET_PATH", `invalid asset path ${src}: ${error.message}`);
      }
      try {
        const info = await stat(sourcePath);
        if (!info.isFile()) fail("E_ASSET_PATH", `asset is not a regular file: ${sourcePath}`);
        bytes = await readFile(sourcePath);
      } catch (error) {
        if (error instanceof HtmlToPptxError) throw error;
        fail("E_ASSET_PATH", `asset cannot be read: ${sourcePath}`, { cause: error.code });
      }
      extension = extname(sourcePath).toLowerCase() || imageExtension(bytes);
    }
    const digest = sha256Bytes(bytes);
    if (copies.has(digest)) return copies.get(digest);
    const safeHint = String(hint).replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 32) || "asset";
    const filename = `${digest.slice(0, 12)}-${safeHint}${extension}`;
    const targetPath = join(assetsDir, filename);
    await writeFile(targetPath, bytes);
    const relativePath = relative(outputDir, targetPath).replaceAll("\\", "/");
    copies.set(digest, relativePath);
    ledger.push({
      id: `asset-${digest.slice(0, 12)}`,
      source: sourcePath ?? "embedded-data-uri",
      path: relativePath,
      sha256: digest
    });
    return relativePath;
  }

  for (const asset of manifest.assets ?? []) {
    if (asset?.src) asset.src = await localize(asset.src, asset.id ?? "asset");
  }
  for (const slide of manifest.slides ?? []) {
    if (slide.background?.type === "image" && slide.background.src) {
      slide.background.src = await localize(slide.background.src, `${slide.id}-background`);
    }
    for (const element of slide.elements ?? []) {
      if (["image", "cropped-asset"].includes(element?.type) && element.src) {
        element.src = await localize(element.src, element.id ?? "image");
      }
    }
  }
  return ledger;
}

function updateReplicaCoverage(manifest, slideIndex, elementId) {
  const coverage = manifest.metadata?.replicaSource?.coverage;
  const slide = coverage?.slides?.[slideIndex];
  if (!slide) return;
  slide.droppedElements = (slide.droppedElements ?? [])
    .filter((entry) => entry.elementId !== elementId);
  slide.unsupportedEffects = (slide.unsupportedEffects ?? [])
    .filter((entry) => entry.elementId !== elementId);
  slide.coveredElements = Math.min(
    Number(slide.measuredElements ?? 0),
    Number(slide.coveredElements ?? 0) + 1
  );
  slide.coverage = slide.measuredElements
    ? Number((slide.coveredElements / slide.measuredElements).toFixed(4))
    : 1;
  coverage.droppedElements = (coverage.droppedElements ?? [])
    .filter((entry) => !(entry.slideId === slide.slideId && entry.elementId === elementId));
  coverage.unsupportedEffects = (coverage.unsupportedEffects ?? [])
    .filter((entry) => !(entry.slideId === slide.slideId && entry.elementId === elementId));
  coverage.coverage = coverage.slides?.length
    ? Math.min(...coverage.slides.map((item) => Number(item.coverage ?? 0)))
    : 1;
}

export function injectNativeCharts(html, manifest, measurements) {
  const root = typeof html === "string" ? parse(html) : html;
  const conversions = [];
  for (const node of root.querySelectorAll("[data-pptx-chart]")) {
    const id = node.getAttribute("data-pptx-id")
      ?? node.getAttribute("data-id")
      ?? node.id;
    if (!id) fail("E_CHART_MARKER", "data-pptx-chart requires data-pptx-id or id");
    let spec;
    try {
      spec = JSON.parse(node.getAttribute("data-pptx-chart"));
    } catch (error) {
      fail("E_CHART_MARKER", `chart ${id} contains invalid JSON: ${error.message}`);
    }
    if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
      fail("E_CHART_MARKER", `chart ${id} marker must contain a JSON object`);
    }
    if (!CHART_KINDS.has(spec.kind)) {
      fail("E_CHART_MARKER", `chart ${id} kind ${spec.kind ?? "missing"} is unsupported; supported=${[...CHART_KINDS].join(",")}`);
    }
    const markerRenderMode = spec.renderMode ?? spec.mode ?? spec.style?.renderMode;
    const chartElement = {
      type: "chart",
      id,
      kind: spec.kind,
      ...(markerRenderMode !== undefined ? { renderMode: markerRenderMode } : {}),
      data: spec.data,
      style: spec.style ?? {}
    };
    if (isNativeChartElement(chartElement)) {
      try {
        validateNativeChartData(chartElement);
      } catch (error) {
        fail("E_CHART_MARKER", error.message);
      }
    } else {
      if (!FIDELITY_CHART_KINDS.has(spec.kind)) {
        fail("E_CHART_MARKER", `chart ${id} kind ${spec.kind} requires renderMode native or semantic`);
      }
      if (!Array.isArray(spec.data) || spec.data.length === 0) {
        fail("E_CHART_MARKER", `chart ${id} requires a non-empty data array`);
      }
    }
    const measurement = measurements.elements.find((entry) => entry.id === id);
    if (!measurement
      || !["x", "y", "w", "h"].every((key) => Number.isFinite(Number(measurement[key])))) {
      fail("E_CHART_MARKER", `chart ${id} has no stable browser measurement`);
    }
    const slide = manifest.slides?.[measurement.slideIndex];
    if (!slide) fail("E_CHART_MARKER", `chart ${id} references a missing slide`);
    slide.elements = (slide.elements ?? [])
      .filter((element) => ![id, `${id}-box`].includes(element.id));
    slide.elements.push({
      ...chartElement,
      x: Number(measurement.x),
      y: Number(measurement.y),
      w: Number(measurement.w),
      h: Number(measurement.h)
    });
    slide.replicaUnsupportedEffects = (slide.replicaUnsupportedEffects ?? [])
      .filter((effect) => effect.elementId !== id);
    updateReplicaCoverage(manifest, measurement.slideIndex, id);
    conversions.push({ slideId: slide.id, elementId: id, kind: spec.kind });
  }
  return conversions;
}

export function suppressNativeChartDescendants(html, manifest, measurements) {
  const root = typeof html === "string" ? parse(html) : html;
  const suppressions = [];
  for (const node of root.querySelectorAll("[data-pptx-chart]")) {
    const chartId = node.getAttribute("data-pptx-id") ?? node.getAttribute("data-id") ?? node.id;
    if (!chartId) continue;
    let marker;
    try {
      marker = JSON.parse(node.getAttribute("data-pptx-chart"));
    } catch {
      continue;
    }
    const markerElement = {
      type: "chart",
      kind: marker?.kind,
      renderMode: marker?.renderMode ?? marker?.mode ?? marker?.style?.renderMode
    };
    if (!isNativeChartElement(markerElement) && !FIDELITY_CHART_KINDS.has(marker?.kind)) continue;
    const chartElement = manifest.slides
      ?.flatMap((slide) => (slide.elements ?? []).map((element) => ({ slide, element })))
      .find(({ element }) => element.type === "chart" && element.id === chartId);
    if (!chartElement) continue;
    const slideIndex = manifest.slides.indexOf(chartElement.slide);
    const descendantIds = new Set(
      node.querySelectorAll("[data-pptx-id], [data-id], [id]")
        .map((child) => child.getAttribute("data-pptx-id") ?? child.getAttribute("data-id") ?? child.id)
        .filter(Boolean)
    );
    for (const measurement of measurements.elements ?? []) {
      if (measurement.slideIndex !== slideIndex || measurement.id === chartId) continue;
      if (measurement.semantics?.semanticParentId === chartId
        || String(measurement.id).startsWith(`${chartId}__chart__`)) {
        descendantIds.add(measurement.id);
      }
    }
    const existingIds = new Set((chartElement.slide.elements ?? []).map((element) => element.id));
    const suppressedIds = [...descendantIds]
      .flatMap((id) => [id, `${id}-box`])
      .filter((id) => existingIds.has(id));
    if (suppressedIds.length === 0) continue;
    chartElement.slide.elements = (chartElement.slide.elements ?? [])
      .filter((element) => !suppressedIds.includes(element.id));
    suppressions.push({
      slideId: chartElement.slide.id,
      chartId,
      elementIds: [...new Set(suppressedIds)].sort()
    });
  }
  return suppressions;
}

export function suppressNativeTableDescendants(manifest, measurements) {
  const descendantTags = new Set(["thead", "tbody", "tfoot", "tr", "th", "td"]);
  const suppressions = [];
  for (const [slideIndex, slide] of (manifest.slides ?? []).entries()) {
    const slideMeasurements = (measurements.elements ?? [])
      .filter((measurement) => measurement.slideIndex === slideIndex);
    const nativeTableIds = new Set(
      (slide.elements ?? [])
        .filter((element) => element.type === "table")
        .map((element) => element.id)
    );
    const nativeTables = slideMeasurements.filter(
      (measurement) => measurement.kind === "table"
        && nativeTableIds.has(measurement.id)
    );
    if (nativeTables.length === 0) continue;
    const existingIds = new Set((slide.elements ?? []).map((element) => element.id));
    const suppressedIds = new Set();
    const byTable = new Map();
    for (const measurement of slideMeasurements) {
      if (!descendantTags.has(String(measurement.tagName ?? "").toLowerCase())) continue;
      const table = nativeTables.find((candidate) => {
        const tolerance = 0.02;
        return Number(measurement.x) >= Number(candidate.x) - tolerance
          && Number(measurement.y) >= Number(candidate.y) - tolerance
          && Number(measurement.x) + Number(measurement.w)
            <= Number(candidate.x) + Number(candidate.w) + tolerance
          && Number(measurement.y) + Number(measurement.h)
            <= Number(candidate.y) + Number(candidate.h) + tolerance;
      });
      if (!table) continue;
      const ids = [measurement.id, `${measurement.id}-box`]
        .filter((id) => existingIds.has(id));
      if (ids.length === 0) continue;
      for (const id of ids) suppressedIds.add(id);
      const tableIds = byTable.get(table.id) ?? [];
      tableIds.push(...ids);
      byTable.set(table.id, tableIds);
    }
    if (suppressedIds.size === 0) continue;
    slide.elements = (slide.elements ?? [])
      .filter((element) => !suppressedIds.has(element.id));
    for (const [tableId, elementIds] of byTable) {
      suppressions.push({
        slideId: slide.id,
        tableId,
        elementIds: [...new Set(elementIds)].sort()
      });
    }
  }
  return suppressions;
}

export function suppressDuplicateNestedTextElements(manifest, measurements) {
  const suppressions = [];
  const normalizedText = (measurement) =>
    String(measurement.visibleText ?? measurement.text ?? "").replace(/\s+/g, " ").trim();
  const isGeneratedId = (id) => /^html-\d{3}-\d{3}(?:-|$)/.test(String(id));
  const contains = (outer, inner) => {
    const tolerance = 0.02;
    return Number(inner.x) >= Number(outer.x) - tolerance
      && Number(inner.y) >= Number(outer.y) - tolerance
      && Number(inner.x) + Number(inner.w) <= Number(outer.x) + Number(outer.w) + tolerance
      && Number(inner.y) + Number(inner.h) <= Number(outer.y) + Number(outer.h) + tolerance;
  };
  for (const [slideIndex, slide] of (manifest.slides ?? []).entries()) {
    const textMeasurements = (measurements.elements ?? []).filter(
      (measurement) => measurement.slideIndex === slideIndex
        && measurement.kind === "text"
        && normalizedText(measurement)
    );
    const stableParents = textMeasurements.filter(
      (measurement) => !isGeneratedId(measurement.id)
    );
    // A CSS gap has no textual equivalent. Retain disjoint measured runs
    // as native siblings in a group when they cover the whole stable label.
    const grouped = new Set();
    if (!slide.elements?.some(e => e.type === "group")) {
      const byId = new Map((slide.elements ?? []).map(e => [e.id, e]));
      for (const parent of stableParents) {
        if (!["flex", "inline-flex", "grid"].includes(parent.style?.display)) continue;
        const owner = byId.get(parent.id);
        if (owner?.type !== "text" || owner.hyperlink || parent.replica?.hasUnsupportedEffects) continue;
        const parts = textMeasurements.filter(m => m.semantics?.semanticParentId === owner.id && isGeneratedId(m.id));
        if (parts.length < 2 || parts.some((m, i) => byId.get(m.id)?.type !== "text" ||
          m.replica?.hasUnsupportedEffects || !m.px || (i && m.px.x <= parts[i-1].px.x + parts[i-1].px.w))) continue;
        if (parts.map(normalizedText).join("").replace(/\s/g, "") !== normalizedText(parent).replace(/\s/g, "")) continue;
        const children = parts.map(m => m.id);
        const first = slide.elements.indexOf(owner);
        if (!children.every((id, i) => slide.elements[first + i + 1]?.id === id)) continue;
        const { id, x, y, w, h, sourceRefs } = owner;
        slide.elements[first] = { type: "group", id, x, y, w, h, sourceRefs, children };
        for (const child of children) {
          grouped.add(child);
          if (sourceRefs) byId.get(child).sourceRefs ??= sourceRefs;
        }
      }
    }
    const duplicateIds = new Set();
    for (const candidate of textMeasurements.filter((measurement) => isGeneratedId(measurement.id))) {
      if (grouped.has(candidate.id)) continue;
      const duplicateOf = stableParents.find((parent) =>
        parent.id !== candidate.id
        && (candidate.semantics?.semanticParentId === parent.id
          || (normalizedText(parent) === normalizedText(candidate)
            && contains(parent, candidate))));
      if (!duplicateOf) continue;
      duplicateIds.add(candidate.id);
      duplicateIds.add(`${candidate.id}-box`);
      suppressions.push({
        slideId: slide.id,
        elementId: candidate.id,
        coveredBy: duplicateOf.id,
        reason: "generated nested text duplicates a stable semantic text object"
      });
    }
    if (duplicateIds.size > 0) {
      slide.elements = (slide.elements ?? [])
        .filter((element) => !duplicateIds.has(element.id));
    }
  }
  return suppressions;
}

function fallbackReason(effect) {
  return [
    effect.reason,
    effect.filter && `filter:${effect.filter}`,
    effect.backdropFilter && `backdrop-filter:${effect.backdropFilter}`,
    effect.clipPath && `clip-path:${effect.clipPath}`,
    effect.backgroundImage && `background:${effect.backgroundImage}`,
    effect.unsupportedVisual
  ].filter(Boolean).join("; ") || "unsupported-css-effect";
}

export async function applyLocalizedFallbacks(
  htmlPath,
  manifest,
  measurements,
  outputDir,
  browserTimeoutMs,
  browser
) {
  const plans = [];
  const seen = new Set();
  for (const [slideIndex, slide] of (manifest.slides ?? []).entries()) {
    for (const effect of slide.replicaUnsupportedEffects ?? []) {
      const key = `${slideIndex}\0${effect.elementId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (effect.elementId === "__slide-background") {
        fail("E_FULL_SLIDE_RASTER_FORBIDDEN", "unsupported full-slide CSS background cannot be rasterized");
      }
      const measurement = measurements.elements.find(
        (entry) => entry.slideIndex === slideIndex && entry.id === effect.elementId
      );
      if (!measurement?.px || measurement.px.w <= 0 || measurement.px.h <= 0) {
        fail("E_LOCAL_FALLBACK", `unsupported effect ${effect.elementId} has no safe browser crop`);
      }
      if (measurement.px.w >= measurements.viewport.width * 0.98
        && measurement.px.h >= measurements.viewport.height * 0.98) {
        fail("E_FULL_SLIDE_RASTER_FORBIDDEN", `unsupported effect ${effect.elementId} covers the full slide`);
      }
      plans.push({
        slideIndex,
        slideId: slide.id,
        elementId: effect.elementId,
        ownerElementId: measurement.pseudoOwnerId ?? effect.elementId,
        px: measurement.px,
        inches: {
          x: Number(measurement.x),
          y: Number(measurement.y),
          w: Number(measurement.w),
          h: Number(measurement.h)
        },
        splitText: measurement.kind === "text" && !measurement.pseudo && !measurement.style?.transform
          && !measurement.replica?.backdropFilter && !measurement.replica?.unsupportedVisual
          && (!measurement.replica?.filter || measurement.replica.filter.startsWith("drop-shadow("))
          && Boolean(slide.elements.find(e => e.id === effect.elementId && e.type === "text" && e.text?.trim())),
        reason: fallbackReason(effect)
      });
    }
  }
  if (plans.length === 0) return [];
  const assetsDir = join(outputDir, "assets");
  await mkdir(assetsDir, { recursive: true });
  const deviceScaleFactor = 3;
  await withSettledHtmlPage(htmlPath, {
    browser, deviceScaleFactor,
    viewportWidth: measurements.viewport.width,
    viewportHeight: measurements.viewport.height,
    totalTimeoutMs: browserTimeoutMs,
    networkEnabled: false
  }, async (page) => {
    const slides = page.locator(".pptx-slide, [data-slide]");
    const count = await slides.count();
    for (const [index, plan] of plans.entries()) {
      await withTemporarilyVisibleSlide(page, plan.slideIndex, async () => {
        const slideBox = count > 0
          ? await slides.nth(plan.slideIndex).boundingBox()
          : { x: 0, y: 0 };
        if (!slideBox) fail("E_LOCAL_FALLBACK", `slide ${plan.slideId} has no screenshot geometry`);
        const path = join(assetsDir, `fallback-${String(index + 1).padStart(3, "0")}.png`);
        // Keep a simple, fully visible label editable. Hit-test its actual
        // glyph ranges against the clip before hiding only its ink for capture.
        const hideInk = plan.splitText && await page.evaluate(id => {
          const selector = '[data-pptx-id="' + CSS.escape(id) + '"]';
          const matches = document.querySelectorAll(selector);
          const node = matches[0];
          if (matches.length !== 1 || node.childElementCount || !node.textContent.trim()) return;
          const css = getComputedStyle(node);
          if (css.textShadow !== "none" || css.textDecorationLine !== "none"
            || parseFloat(css.webkitTextStrokeWidth) || css.maskImage !== "none"
            || ["::before", "::after"].some(p => !["none", "normal"].includes(getComputedStyle(node, p).content))) return;
          const range = document.createRange();
          range.selectNodeContents(node);
          const rects = [...range.getClientRects()].filter(r => r.height && r.width);
          if (rects.length !== 1) return;
          const { left, top, right, bottom } = rects[0];
          for (const x of [left + 0.5, (left + right) / 2, right - 0.5]) {
            for (const y of [top + 0.5, (top + bottom) / 2, bottom - 0.5]) {
              if (document.elementFromPoint(x, y) !== node) return;
            }
          }
          return selector + " { -webkit-text-fill-color: transparent !important }";
        }, plan.elementId);
        plan.splitText = Boolean(hideInk);
        await page.screenshot({
          ...(hideInk && { style: hideInk }),
          path,
          omitBackground: true,
          animations: "disabled",
          timeout: browserTimeoutMs,
          clip: {
            x: Math.max(0, slideBox.x + plan.px.x),
            y: Math.max(0, slideBox.y + plan.px.y),
            width: Math.max(1, plan.px.w),
            height: Math.max(1, plan.px.h)
          }
        });
        plan.path = relative(outputDir, path).replaceAll("\\", "/");
        plan.sha256 = await sha256File(path);
      });
    }
  });

  for (const plan of plans) {
    const slide = manifest.slides[plan.slideIndex];
    const index = Math.max(
      0,
      (slide.elements ?? []).findIndex((element) => element.id === plan.elementId)
    );
    const text = plan.splitText && slide.elements[index];
    const ownedIds = new Set([plan.elementId, `${plan.elementId}-box`]);
    const byId = new Map((slide.elements ?? []).map((element) => [element.id, element]));
    for (const element of slide.elements ?? []) {
      let parentId = element.semanticParentId;
      const seenParents = new Set();
      while (parentId && !seenParents.has(parentId)) {
        if (parentId === plan.elementId) {
          ownedIds.add(element.id);
          break;
        }
        seenParents.add(parentId);
        parentId = byId.get(parentId)?.semanticParentId ?? null;
      }
    }
    slide.elements = (slide.elements ?? [])
      .filter((element) => !ownedIds.has(element.id));
    const position = Math.min(index, slide.elements.length);
    slide.elements.splice(position, 0, {
      type: "cropped-asset",
      id: `${plan.elementId}-localized-fallback`,
      src: plan.path,
      ...plan.inches,
      replicaFallback: {
        kind: "raster",
        fullSlide: false,
        reason: plan.reason,
        nativeAlternativesAttempted: [
          "native-shape",
          "native-text",
          "native-svg"
        ]
      },
      semanticParentId: plan.ownerElementId
    });
    if (text) {
      delete text.style.shadow;
      text.allowOverlapWith = [...(text.allowOverlapWith ?? []), slide.elements[position].id];
      slide.elements.splice(position + 1, 0, text);
    }
    slide.replicaUnsupportedEffects = (slide.replicaUnsupportedEffects ?? [])
      .filter((effect) => effect.elementId !== plan.elementId);
  }
  return plans.map((plan, index) => ({
    id: `degradation-${String(index + 1).padStart(3, "0")}`,
    slideId: plan.slideId,
    componentId: `${plan.elementId}-localized-fallback`,
    sourceElementId: plan.elementId,
    path: plan.path,
    dpi: 96 * deviceScaleFactor,
    textSeparated: plan.splitText,
    sha256: plan.sha256,
    reason: plan.reason,
    fullSlide: false,
    editabilityImpact: "non-editable-region",
    box: plan.inches
  }));
}

export function assertNoFullSlideRaster(manifest, fallbacks = []) {
  const violations = [];
  const size = manifest.deck?.size ?? {};
  for (const fallback of fallbacks) {
    const box = fallback.box ?? {};
    if (fallback.fullSlide === true
      || (box.w >= Number(size.width) * 0.98 && box.h >= Number(size.height) * 0.98)) {
      violations.push(fallback.componentId ?? fallback.id);
    }
  }
  for (const slide of manifest.slides ?? []) {
    const nativeElements = (slide.elements ?? [])
      .filter((element) => !["image", "cropped-asset"].includes(element.type));
    for (const element of slide.elements ?? []) {
      if (!["image", "cropped-asset"].includes(element.type)) continue;
      const coversSlide = Number(element.x) <= 0.01
        && Number(element.y) <= 0.01
        && Number(element.w) >= Number(size.width) * 0.98
        && Number(element.h) >= Number(size.height) * 0.98;
      if (coversSlide && nativeElements.length === 0) violations.push(element.id);
      if (coversSlide && element.replicaFallback) violations.push(element.id);
    }
  }
  if (violations.length > 0) {
    fail(
      "E_FULL_SLIDE_RASTER_FORBIDDEN",
      `full-slide raster fallback is forbidden: ${[...new Set(violations)].join(", ")}`
    );
  }
  return true;
}

export function validateManifestContract(manifest, outputDir) {
  const errors = [];
  if (manifest?.version !== "0.2.0") errors.push("manifest.version must be 0.2.0");
  if (!(Number(manifest?.deck?.size?.width) > 0)
    || !(Number(manifest?.deck?.size?.height) > 0)) {
    errors.push("deck.size must be positive");
  }
  if (!Array.isArray(manifest?.slides) || manifest.slides.length === 0) {
    errors.push("slides must be a non-empty array");
  }
  const ids = new Set();
  for (const [slideIndex, slide] of (manifest?.slides ?? []).entries()) {
    if (!slide.id) errors.push(`slides[${slideIndex}] has no id`);
    for (const [elementIndex, element] of (slide.elements ?? []).entries()) {
      if (!element.id) errors.push(`slides[${slideIndex}].elements[${elementIndex}] has no id`);
      else if (ids.has(element.id)) errors.push(`duplicate element id ${element.id}`);
      else ids.add(element.id);
      for (const key of ["x", "y", "w", "h"]) {
        if (!Number.isFinite(Number(element[key]))) {
          errors.push(`${element.id ?? elementIndex}.${key} must be finite`);
        }
      }
      if (["image", "cropped-asset"].includes(element.type)) {
        if (!element.src || /^https?:\/\//i.test(element.src)) {
          errors.push(`${element.id} has a missing or remote image source`);
        }
      }
    }
  }
  const report = {
    version: "1.0.0",
    status: errors.length === 0 ? "passed" : "failed",
    errors,
    slideCount: manifest?.slides?.length ?? 0,
    elementCount: (manifest?.slides ?? [])
      .reduce((sum, slide) => sum + (slide.elements?.length ?? 0), 0),
    outputRoot: outputDir
  };
  if (errors.length > 0) fail("E_MANIFEST_CONTRACT", errors.join("; "), report);
  return report;
}

function elementLookup(manifest, slideId, elementId) {
  const slide = manifest.slides?.find((entry) => entry.id === slideId);
  const element = slide?.elements?.find((entry) => entry.id === elementId);
  return { slide, element };
}

function clampGeometry(element, size) {
  const before = JSON.stringify([element.x, element.y, element.w, element.h]);
  if (element.type === "line") {
    const endX = Math.max(0, Math.min(size.width, Number(element.x) + Number(element.w)));
    const endY = Math.max(0, Math.min(size.height, Number(element.y) + Number(element.h)));
    element.x = Math.max(0, Math.min(size.width, Number(element.x)));
    element.y = Math.max(0, Math.min(size.height, Number(element.y)));
    element.w = endX - element.x;
    element.h = endY - element.y;
  } else {
    element.x = Math.max(0, Math.min(size.width, Number(element.x)));
    element.y = Math.max(0, Math.min(size.height, Number(element.y)));
    element.w = Math.max(0.01, Math.min(Number(element.w), size.width - element.x));
    element.h = Math.max(0.01, Math.min(Number(element.h), size.height - element.y));
  }
  return before !== JSON.stringify([element.x, element.y, element.w, element.h]);
}

export function applyAutomaticRepairs(manifest, checks, components = []) {
  const next = structuredClone(manifest);
  const repairs = [];
  const size = next.deck.size;
  for (const check of checks.filter((entry) => entry.severity === "critical")) {
    const { slide, element } = elementLookup(next, check.slideId, check.target);
    if (!slide || !element) continue;
    if (check.type === "bounds" && clampGeometry(element, size)) {
      repairs.push({
        slideId: slide.id,
        elementId: element.id,
        kind: "clamp-to-slide-bounds"
      });
    } else if (check.type === "text-required-bounds"
      && Number.isFinite(Number(check.suggestion?.h))) {
      const safeHeight = Math.min(
        Number(check.suggestion.h),
        Number(size.height) - Number(element.y)
      );
      if (safeHeight > Number(element.h) + 0.001) {
        element.h = Number(safeHeight.toFixed(4));
        repairs.push({
          slideId: slide.id,
          elementId: element.id,
          kind: "expand-text-bounds",
          value: element.h
        });
      }
    } else if (check.type === "list-item-collision") {
      const nextElement = slide.elements.find((entry) => entry.id === check.relatedTarget);
      if (Number.isFinite(Number(check.suggestion?.h))) {
        element.h = Math.min(
          Number(check.suggestion.h),
          Number(size.height) - Number(element.y)
        );
      }
      if (nextElement && Number.isFinite(Number(check.suggestion?.nextY))) {
        nextElement.y = Math.min(
          Number(check.suggestion.nextY),
          Number(size.height) - Number(nextElement.h)
        );
      }
      repairs.push({
        slideId: slide.id,
        elementId: element.id,
        kind: "separate-list-items"
      });
    } else if (check.type === "connector-detached"
      && ["x", "y", "w", "h"].every((key) => Number.isFinite(Number(check.suggestion?.[key])))) {
      for (const key of ["x", "y", "w", "h"]) {
        element[key] = Number(Number(check.suggestion[key]).toFixed(4));
      }
      repairs.push({
        slideId: slide.id,
        elementId: element.id,
        kind: "reanchor-connector"
      });
    } else if (check.type === "line-height-too-loose"
      && check.suggestion?.style?.lineHeight) {
      element.style = {
        ...(element.style ?? {}),
        ...check.suggestion.style
      };
      repairs.push({
        slideId: slide.id,
        elementId: element.id,
        kind: "normalize-line-height"
      });
    }
  }
  // Only move a complete text layer. The next attempt re-renders the
  // actual PPTX and scores the original regions, without registration.
  for (const component of components) {
    if (component.passed || !component.registration) continue;
    const slide = next.slides[component.slideIndex];
    const owner = slide.elements.find(e => e.id === component.id);
    if (!owner || owner.type !== "group") continue;
    const children = owner.children.map(id => slide.elements.find(e => e.id === id));
    if (!children.length || children.some(e => e?.type !== "text" || e.rotate || e.transform)) continue;
    const { dx, dy, residualRatio } = component.registration;
    if (!(residualRatio < 0.5) || ![dx, dy].every(v => Number.isInteger(v) && Math.abs(v) <= 2)) continue;
    const targets = [owner, ...children];
    if (targets.some(e => e.x + dx / 96 < 0 || e.y + dy / 96 < 0 ||
      e.x + e.w + dx / 96 > size.width || e.y + e.h + dy / 96 > size.height)) continue;
    for (const e of targets) {
      e.x += dx / 96;
      e.y += dy / 96;
    }
    repairs.push({ slideId: slide.id, elementId: owner.id, kind: "align-measured-text-group", dx, dy });
  }
  return { manifest: next, repairs };
}

async function runNode(script, args, options = {}) {
  try {
    return await execFileAsync(process.execPath, [join(SKILL_ROOT, "scripts", script), ...args], {
      cwd: SKILL_ROOT,
      timeout: options.timeout ?? 180_000,
      maxBuffer: 10 * 1024 * 1024
    });
  } catch (error) {
    fail(options.code ?? "E_SUBPROCESS", `${script} failed: ${error.stderr || error.message}`);
  }
}

function pythonExecutable() {
  return process.env.HTML_TO_PPTX_PYTHON
    || process.env.PPTX_CREATOR_PYTHON
    || "python3";
}

async function renderPreview(pptxPath, outputDir) {
  const reportPath = join(outputDir, "preview-report.json");
  await mkdir(outputDir, { recursive: true });
  let processError = null;
  try {
    await execFileAsync(pythonExecutable(), [
      join(SKILL_ROOT, "scripts", "render-preview.py"),
      pptxPath,
      outputDir,
      "--report",
      reportPath
    ], {
      cwd: SKILL_ROOT,
      timeout: 240_000,
      maxBuffer: 10 * 1024 * 1024
    });
  } catch (error) {
    processError = error;
  }
  let report;
  try {
    report = await readJson(reportPath, "E_PREVIEW");
  } catch (error) {
    if (processError) {
      fail("E_PREVIEW", `PPTX preview rendering failed: ${processError.stderr || processError.message}`);
    }
    throw error;
  }
  if (report.status !== "ok") {
    fail("E_PREVIEW", `PPTX preview rendering did not complete: ${report.note ?? report.status}`, report);
  }
  return report;
}

async function compareDeck(sourceDir, renderDir, outputPath, options = {}) {
  const threshold = Number(options.threshold ?? DEFAULT_VISUAL_THRESHOLD);
  let processError = null;
  const args = [
    join(SKILL_ROOT, "scripts", "compare-deck.py"),
    sourceDir,
    renderDir,
    outputPath,
    "--threshold",
    String(threshold)
  ];
  if (options.ssimThreshold !== undefined && options.ssimThreshold !== null) {
    args.push("--ssim-threshold", String(options.ssimThreshold));
  }
  if (options.normalizedMaeThreshold !== undefined && options.normalizedMaeThreshold !== null) {
    args.push("--normalized-mae-threshold", String(options.normalizedMaeThreshold));
  }
  if (options.componentsPath) {
    args.push(
      "--components",
      options.componentsPath,
      "--component-ssim-threshold",
      String(options.componentSsimThreshold ?? options.ssimThreshold ?? 0.85),
      "--component-normalized-mae-threshold",
      String(options.componentNormalizedMaeThreshold ?? options.normalizedMaeThreshold ?? DEFAULT_NORMALIZED_MAE_THRESHOLD)
    );
  }
  try {
    await execFileAsync(pythonExecutable(), [
      ...args
    ], {
      cwd: SKILL_ROOT,
      timeout: 180_000,
      maxBuffer: 10 * 1024 * 1024
    });
  } catch (error) {
    processError = error;
  }
  const report = await readJson(outputPath, "E_VISUAL_COMPARE");
  if (processError && !report?.summary) {
    fail("E_VISUAL_COMPARE", `visual comparison failed: ${processError.stderr || processError.message}`);
  }
  if (report?.summary?.sizeMatch === false) {
    fail(
      "E_VISUAL_SIZE_MISMATCH",
      "source and rendered slide image dimensions must match exactly",
      report.summary
    );
  }
  return report;
}

function editabilityReport(intermediate, manifest, fallbacks, qualityProfile = QUALITY_PROFILES.default) {
  const counters = intermediate?.editabilityCounter ?? {
    text: 0,
    shape: 0,
    image: 0,
    table: 0,
    croppedAsset: 0
  };
  const zeroCounters = () => ({ text: 0, shape: 0, image: 0, table: 0, croppedAsset: 0 });
  const fallbackForSlide = (slide, slideIndex) => fallbacks.filter((fallback) =>
    fallback.slideId === slide.id || Number(fallback.slideIndex) === slideIndex
  );
  const countersForSlide = (slide, slideIndex) => {
    if (Array.isArray(intermediate?.countersBySlide) && intermediate.countersBySlide[slideIndex]) {
      return { ...zeroCounters(), ...intermediate.countersBySlide[slideIndex] };
    }
    return (slide.elements ?? []).reduce((result, element) => {
      const key = element.type === "cropped-asset" ? "croppedAsset" : element.type;
      if (Object.prototype.hasOwnProperty.call(result, key)) result[key] += 1;
      return result;
    }, zeroCounters());
  };
  const coverage = calculateEditabilityCoverage({
    manifest,
    fallbacks,
    countersBySlide: intermediate?.countersBySlide ?? []
  });
  const perSlide = manifest.slides.map((slide, slideIndex) => {
    const slideFallbacks = fallbackForSlide(slide, slideIndex);
    const coverageSlide = coverage.perSlide[slideIndex] ?? {
      nativeObjectCoverage: 1,
      semanticEditabilityCoverage: 1,
      nativeCoverage: 1,
      semanticEvidence: []
    };
    const slideCounters = countersForSlide(slide, slideIndex);
    const level = editableLevel(slideCounters);
    const semanticPassed = qualityProfile.minimumSemanticEditabilityCoverage === null
      || (coverageSlide.semanticEditabilityCoverage >= qualityProfile.minimumSemanticEditabilityCoverage
        && (coverageSlide.contentSemanticEditabilityCoverage ?? 1) >= qualityProfile.minimumSemanticEditabilityCoverage);
    return {
      slideIndex,
      slideId: slide.id,
      level,
      targetLevel: qualityProfile.minimumLevel,
      nativeObjectCoverage: coverageSlide.nativeObjectCoverage,
      nativeCoverage: coverageSlide.nativeObjectCoverage,
      semanticEditabilityCoverage: coverageSlide.semanticEditabilityCoverage,
      contentSemanticEditabilityCoverage: coverageSlide.contentSemanticEditabilityCoverage,
      content: coverageSlide.content,
      semanticEvidence: coverageSlide.semanticEvidence,
      passed: level >= qualityProfile.minimumLevel
        && coverageSlide.nativeObjectCoverage >= qualityProfile.minimumNativeObjectCoverage
        && semanticPassed,
      counters: slideCounters,
      rasterizedRegions: slideFallbacks
    };
  });
  const level = perSlide.length ? Math.min(...perSlide.map((slide) => slide.level)) : editableLevel(counters);
  const nativeObjectCoverage = coverage.nativeObjectCoverage;
  const semanticEditabilityCoverage = coverage.semanticEditabilityCoverage;
  return {
    version: EDITABILITY_COVERAGE_VERSION,
    qualityProfile: qualityProfile.name,
    contentSemanticEditabilityCoverage: coverage.contentSemanticEditabilityCoverage,
    level,
    targetLevel: qualityProfile.minimumLevel,
    passed: perSlide.length
      ? perSlide.every((slide) => slide.passed)
      : level >= qualityProfile.minimumLevel
        && nativeObjectCoverage >= qualityProfile.minimumNativeObjectCoverage
        && (qualityProfile.minimumSemanticEditabilityCoverage === null
          || semanticEditabilityCoverage >= qualityProfile.minimumSemanticEditabilityCoverage),
    nativeObjectCoverage,
    /** @deprecated Use nativeObjectCoverage. Kept byte-for-byte equivalent for V1 consumers. */
    nativeCoverage: nativeObjectCoverage,
    semanticEditabilityCoverage,
    counters,
    thresholds: {
      minimumLevel: qualityProfile.minimumLevel,
      minimumNativeObjectCoverage: qualityProfile.minimumNativeObjectCoverage,
      minimumNativeCoverage: qualityProfile.minimumNativeObjectCoverage,
      minimumSemanticEditabilityCoverage: qualityProfile.minimumSemanticEditabilityCoverage,
      minimumSsim: qualityProfile.minimumSsim,
      maximumNormalizedMae: qualityProfile.maximumNormalizedMae,
      minimumComponentSsim: qualityProfile.minimumComponentSsim,
      maximumComponentNormalizedMae: qualityProfile.maximumComponentNormalizedMae
    },
    perSlide,
    coverageEvidence: coverage.perSlide.map((slide) => ({
      slideIndex: slide.slideIndex,
      slideId: slide.slideId,
      nativeObjectCoverage: slide.nativeObjectCoverage,
      semanticEditabilityCoverage: slide.semanticEditabilityCoverage,
      fallbackArea: slide.fallbackArea,
      fallbackRectangles: slide.fallbackRectangles,
      semanticEvidence: slide.semanticEvidence
    })),
    editable: [
      "text",
      "shapes",
      "tables",
      "supported chart primitives",
      "supported SVG primitives",
      "connectors"
    ],
    rasterizedRegions: fallbacks
  };
}

function compatibilityReport(
  manifest,
  charts,
  fallbacks,
  fontReport,
  tableDescendantSuppressions,
  nestedTextSuppressions,
  runtimeEvidence
) {
  return {
    version: "1.0.0",
    status: "completed",
    nativeMappings: {
      text: true,
      shapes: true,
      images: true,
      svgPrimitives: true,
      tables: true,
      chartPrimitives: charts.length,
      connectors: true,
      speakerNotes: true
    },
    tableDescendantSuppressions,
    nestedTextSuppressions,
    localRasterFallbacks: fallbacks,
    unsupportedEffectsRemaining: (manifest.slides ?? [])
      .flatMap((slide) => (slide.replicaUnsupportedEffects ?? [])
        .map((effect) => ({ slideId: slide.id, ...effect }))),
    fontSubstitutions: fontReport.substitutions ?? [],
    officeRendering: {
      browser: "Chromium",
      comparisonRenderer: "LibreOffice headless",
      runtimeEvidence,
      note: "PowerPoint and WPS may use different font metrics; inspect the reports before release."
    }
  };
}

function protocolComponentType(element) {
  if (element.type === "line") return "connector";
  if (element.type === "cropped-asset") return "image";
  if (["text", "shape", "image", "table", "chart"].includes(element.type)) return element.type;
  if (element.type === "diagram" || element.type === "group") return "group";
  if (element.type === "icon") return "shape";
  return "unknown";
}

function outputProtocolSources(input, sourceHash) {
  const sources = (input.packageManifest?.sources ?? []).map((source) => ({ ...source }));
  const sourceIds = new Set(sources.map((source) => source.id));
  let htmlSourceId = "source-html";
  let collision = 0;
  while (sourceIds.has(htmlSourceId)) {
    collision += 1;
    htmlSourceId = `source-html-input-${collision}`;
  }
  sources.push({
    id: htmlSourceId,
    kind: "file",
    label: basename(input.htmlPath),
    locator: basename(input.htmlPath),
    sha256: sourceHash,
    factStatus: "provided"
  });
  sourceIds.add(htmlSourceId);
  return { sources, sourceIds, htmlSourceId };
}

function protocolSourceRefs(values, sourceIds, fallback, path) {
  const refs = [...new Set((Array.isArray(values) ? values : [])
    .map((value) => String(value).trim())
    .filter(Boolean))];
  for (const ref of refs) {
    if (!sourceIds.has(ref)) {
      fail("E_PROTOCOL_SOURCE_REF", `output ${path} references an unknown source: ${ref}`);
    }
  }
  return refs.length > 0 ? refs : fallback;
}

function manifestSourceRefs(element) {
  if (Array.isArray(element?.sourceRefs)) return element.sourceRefs;
  if (Array.isArray(element?.evidence?.sourceIds)) return element.evidence.sourceIds;
  return [];
}

async function protocolAssets(manifest, outputDir, sourceRef) {
  const byPath = new Map();
  for (const slide of manifest.slides ?? []) {
    if (slide.background?.type === "image" && slide.background.src) {
      byPath.set(slide.background.src, `${slide.id}-background`);
    }
    for (const element of slide.elements ?? []) {
      if (["image", "cropped-asset"].includes(element.type) && element.src) {
        byPath.set(element.src, element.id);
      }
    }
  }
  const assets = [];
  for (const [path, id] of byPath) {
    const absolute = resolve(outputDir, path);
    const extension = extname(path).toLowerCase();
    const mime = extension === ".png" ? "image/png"
      : [".jpg", ".jpeg"].includes(extension) ? "image/jpeg"
        : extension === ".svg" ? "image/svg+xml"
          : extension === ".gif" ? "image/gif"
            : extension === ".webp" ? "image/webp"
              : "application/octet-stream";
    assets.push({
      id: `asset-${createHash("sha256").update(path).digest("hex").slice(0, 12)}`,
      path,
      mime,
      sha256: await sha256File(absolute),
      rights: "user-provided",
      sourceRef
    });
  }
  return assets;
}

async function materializeProtocolDesignTokens(input, outputDir) {
  const tokens = input.packageManifest?.designTokens;
  if (!tokens) return undefined;
  const target = join(outputDir, "design-tokens.json");
  if (typeof tokens === "string") {
    const source = resolve(input.packageRoot, tokens);
    if (!pathWithin(input.packageRoot, source)) {
      fail("E_PROTOCOL_PATH", `designTokens escapes the package root: ${tokens}`);
    }
    await copyFile(source, target);
  } else {
    await writeFile(target, `${JSON.stringify(tokens, null, 2)}\n`, "utf8");
  }
  return "design-tokens.json";
}

export async function readProtocolDesignTokens(input) {
  const declared = input.packageManifest?.designTokens;
  if (declared === undefined) return undefined;
  if (typeof declared === "string") {
    if (!declared.trim() || isAbsolute(declared) || declared.split("/").includes("..")) {
      fail("E_PROTOCOL_PATH", `designTokens must be a package-local relative path: ${declared}`);
    }
    const source = resolve(input.packageRoot, declared);
    if (!pathWithin(input.packageRoot, source)) {
      fail("E_PROTOCOL_PATH", `designTokens escapes the package root: ${declared}`);
    }
    let canonical;
    try {
      const info = await lstat(source);
      if (info.isSymbolicLink() || !info.isFile()) {
        fail("E_PROTOCOL_PATH", `designTokens must resolve to a regular file: ${declared}`);
      }
      canonical = await realpath(source);
    } catch (error) {
      if (error instanceof HtmlToPptxError) throw error;
      fail("E_PROTOCOL_DESIGN_TOKENS", `cannot read designTokens ${declared}: ${error.message}`);
    }
    if (!pathWithin(input.packageRoot, canonical)) {
      fail("E_PROTOCOL_PATH", `designTokens resolves outside the package root: ${declared}`);
    }
    return readJson(canonical, "E_PROTOCOL_DESIGN_TOKENS");
  }
  if (!declared || typeof declared !== "object" || Array.isArray(declared)) {
    fail("E_PROTOCOL_DESIGN_TOKENS", "designTokens must be a package-local path or object");
  }
  return structuredClone(declared);
}

function tokenValue(value, fallback) {
  return value === undefined ? fallback : value;
}

export function normalizePresentationTokens(tokens) {
  if (!tokens || typeof tokens !== "object" || Array.isArray(tokens)) {
    fail("E_PROTOCOL_DESIGN_TOKENS", "designTokens must contain an object");
  }
  const source = structuredClone(tokens);
  const colors = {
    ...(source.colors ?? {}),
    primary: tokenValue(source.colors?.primary, "#2457E6"),
    secondary: tokenValue(source.colors?.secondary, source.colors?.muted ?? "#5B6475"),
    accent: tokenValue(source.colors?.accent, "#E97831"),
    background: tokenValue(source.colors?.background, "#F6F7FB"),
    surface: tokenValue(source.colors?.surface, "#FFFFFF"),
    surfaceAlt: tokenValue(source.colors?.surfaceAlt, source.colors?.primarySoft ?? "#E8EEFF"),
    text: tokenValue(source.colors?.text, "#172033"),
    textMuted: tokenValue(source.colors?.textMuted, source.colors?.muted ?? "#5B6475"),
    border: tokenValue(source.colors?.border, "#D9DEEA"),
    success: tokenValue(source.colors?.success, source.colors?.positive ?? "#147D64")
  };
  const fonts = source.fonts ?? {};
  const type = source.type ?? {};
  const typography = {
    ...(source.typography ?? {}),
    title: { ...(source.typography?.title ?? {}), fontFamily: tokenValue(source.typography?.title?.fontFamily, fonts.display ?? "Arial"), fontSize: tokenValue(source.typography?.title?.fontSize, type.title ?? 32) },
    subtitle: { ...(source.typography?.subtitle ?? {}), fontFamily: tokenValue(source.typography?.subtitle?.fontFamily, fonts.body ?? "Arial"), fontSize: tokenValue(source.typography?.subtitle?.fontSize, type.body ?? 20) },
    heading: { ...(source.typography?.heading ?? {}), fontFamily: tokenValue(source.typography?.heading?.fontFamily, fonts.display ?? "Arial"), fontSize: tokenValue(source.typography?.heading?.fontSize, type.section ?? 24) },
    body: { ...(source.typography?.body ?? {}), fontFamily: tokenValue(source.typography?.body?.fontFamily, fonts.body ?? "Arial"), fontSize: tokenValue(source.typography?.body?.fontSize, type.body ?? 16) },
    caption: { ...(source.typography?.caption ?? {}), fontFamily: tokenValue(source.typography?.caption?.fontFamily, fonts.body ?? "Arial"), fontSize: tokenValue(source.typography?.caption?.fontSize, type.source ?? 11) },
    metric: { ...(source.typography?.metric ?? {}), fontFamily: tokenValue(source.typography?.metric?.fontFamily, fonts.display ?? "Arial"), fontSize: tokenValue(source.typography?.metric?.fontSize, type.display ?? 42) }
  };
  const space = source.space ?? {};
  const spacing = {
    ...(source.spacing ?? {}),
    xs: tokenValue(source.spacing?.xs, Math.max(2, Number(space.small ?? 12) / 2)),
    sm: tokenValue(source.spacing?.sm, space.small ?? 8),
    md: tokenValue(source.spacing?.md, space.gap ?? 16),
    lg: tokenValue(source.spacing?.lg, Number(space.gap ?? 16) * 1.5),
    xl: tokenValue(source.spacing?.xl, space.canvasY ?? 32)
  };
  const radius = source.radius ?? {};
  const rounded = {
    ...(source.rounded ?? {}),
    sm: tokenValue(source.rounded?.sm, Math.max(2, Number(radius.card ?? 12) / 4)),
    md: tokenValue(source.rounded?.md, Number(radius.card ?? 12) / 2),
    lg: tokenValue(source.rounded?.lg, radius.card ?? 12),
    xl: tokenValue(source.rounded?.xl, radius.pill ?? 999)
  };
  const components = {
    ...(source.components ?? {}),
    "slide-background": { backgroundColor: "{colors.background}", ...(source.components?.["slide-background"] ?? {}) },
    "content-card": { backgroundColor: "{colors.surface}", textColor: "{colors.text}", borderColor: "{colors.border}", ...(source.components?.["content-card"] ?? {}) },
    "table-header": { backgroundColor: "{colors.surfaceAlt}", textColor: "{colors.primary}", typography: "{typography.body}", ...(source.components?.["table-header"] ?? {}) }
  };
  return { ...source, colors, typography, spacing, rounded, components };
}

export async function buildOutputProtocol({
  input,
  manifest,
  outputDir,
  fallbacks,
  reportPaths,
  designTokens
}) {
  const sourceHash = await sha256File(input.htmlPath);
  const { sources, sourceIds, htmlSourceId } = outputProtocolSources(input, sourceHash);
  const inputSlides = new Map((input.packageManifest?.deck?.slides ?? [])
    .map((slide) => [slide.id, slide]));
  const protocol = {
    protocol: "pptx-creator.presentation-package",
    version: PROTOCOL_VERSION,
    kind: "pptx-delivery",
    producer: { skill: "html-to-pptx", version: SKILL_VERSION },
    entrypoint: "final.pptx",
    deck: {
      id: String(input.packageManifest?.deck?.id ?? "html-to-pptx-deck"),
      title: String(manifest.deck?.title || "HTML presentation"),
      language: String(manifest.deck?.language || "zh-CN"),
      size: {
        width: Number(manifest.deck.size.width),
        height: Number(manifest.deck.size.height),
        unit: "in"
      },
      slides: (manifest.slides ?? []).map((slide, slideIndex) => {
        const inputSlide = inputSlides.get(slide.id);
        const inheritedRefs = protocolSourceRefs(
          inputSlide?.sourceRefs,
          sourceIds,
          [htmlSourceId],
          `slide ${slide.id}`
        );
        const components = (slide.elements ?? []).map((element, elementIndex) => ({
          id: element.id || `${slide.id}-component-${elementIndex + 1}`,
          type: protocolComponentType(element),
          box: {
            x: Number(element.x),
            y: Number(element.y),
            w: Number(element.w),
            h: Number(element.h),
            unit: "in"
          },
          z: elementIndex,
          editableIntent: element.type !== "cropped-asset",
          sourceRefs: protocolSourceRefs(
            manifestSourceRefs(element),
            sourceIds,
            inheritedRefs,
            `component ${element.id || elementIndex + 1}`
          )
        }));
        const componentRefs = [...new Set(components.flatMap((component) => component.sourceRefs))];
        return {
          id: slide.id,
          order: slideIndex + 1,
          title: String(slide.title || `Slide ${slideIndex + 1}`),
          ...(slide.notes ? { notes: slide.notes } : {}),
          sourceRefs: inputSlide?.sourceRefs?.length
            ? inheritedRefs
            : componentRefs.length > 0 ? componentRefs : [htmlSourceId],
          components
        };
      })
    },
    ...(designTokens ? { designTokens } : {}),
    assets: await protocolAssets(manifest, outputDir, htmlSourceId),
    sources,
    validation: {
      status: "passed",
      reports: reportPaths
    },
    degradations: fallbacks.map((fallback) => ({
      id: fallback.id,
      slideId: fallback.slideId,
      componentId: fallback.componentId,
      reason: fallback.reason,
      editabilityImpact: fallback.editabilityImpact
    })),
    compatibility: {
      minReaderVersion: PROTOCOL_VERSION,
      features: [
        "editable-text",
        "editable-shapes",
        "editable-tables",
        "editable-connectors",
        "local-raster-ledger",
        "speaker-notes",
        "visual-proof"
      ]
    }
  };
  validatePresentationPackage(protocol);
  return protocol;
}

async function collectOutputFiles(outputDir, currentDir = outputDir) {
  const files = [];
  for (const entry of await readdir(currentDir, { withFileTypes: true })) {
    const absolute = join(currentDir, entry.name);
    const relativePath = relative(outputDir, absolute).replaceAll("\\", "/");
    if (entry.isSymbolicLink()) {
      fail("E_OUTPUT_SYMLINK", `output contains an unsupported symbolic link: ${relativePath}`);
    }
    if (entry.isDirectory()) {
      files.push(...await collectOutputFiles(outputDir, absolute));
      continue;
    }
    if (!entry.isFile()) {
      fail("E_OUTPUT_TYPE", `output contains an unsupported filesystem entry: ${relativePath}`);
    }
    files.push(relativePath);
  }
  return files;
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) =>
      `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export async function buildOutputManifest(outputDir, paths = []) {
  const discovered = await collectOutputFiles(outputDir);
  const requiredPaths = [...new Set(paths)]
    .map((path) => String(path).replaceAll("\\", "/"))
    .filter((path) => path !== "output-manifest.json")
    .sort();
  for (const path of requiredPaths) {
    const absolute = resolve(outputDir, path);
    if (!pathWithin(outputDir, absolute)) {
      fail("E_OUTPUT_PATH", `output artifact escapes the output directory: ${path}`);
    }
    try {
      const info = await lstat(absolute);
      if (info.isSymbolicLink()) {
        fail("E_OUTPUT_SYMLINK", `output artifact is a symbolic link: ${path}`);
      }
      if (!info.isFile()) {
        fail("E_OUTPUT_MANIFEST", `required output artifact is not a regular file: ${path}`);
      }
    } catch (error) {
      if (error instanceof HtmlToPptxError) throw error;
      if (error.code === "ENOENT") {
        fail("E_OUTPUT_MANIFEST", `required output artifact is missing: ${path}`);
      }
      throw error;
    }
  }
  const artifactPaths = [...new Set(discovered)]
    .filter((path) => path !== "output-manifest.json")
    .sort();
  const artifacts = [];
  for (const path of artifactPaths) {
    const absolute = resolve(outputDir, path);
    if (!pathWithin(outputDir, absolute)) {
      fail("E_OUTPUT_PATH", `output artifact escapes the output directory: ${path}`);
    }
    const info = await lstat(absolute);
    if (info.isSymbolicLink()) {
      fail("E_OUTPUT_SYMLINK", `output artifact is a symbolic link: ${path}`);
    }
    if (!info.isFile()) continue;
    artifacts.push({
      path,
      bytes: info.size,
      sha256: await sha256File(absolute)
    });
  }
  const manifest = {
    version: "1.0.0",
    producer: { skill: "html-to-pptx", version: SKILL_VERSION },
    status: "passed",
    artifacts
  };
  return {
    ...manifest,
    rootSha256: sha256Bytes(Buffer.from(canonicalJson(manifest)))
  };
}

function qaMarkdown(qa) {
  return [
    "# HTML to PPTX QA",
    "",
    `- Status: ${qa.status}`,
    `- Slides: ${qa.slideCount}`,
    `- Repair attempts: ${qa.repairAttempts}`,
    `- HTML critical findings: ${qa.gates.htmlLayout.criticalCount}`,
    `- PPTX geometry critical findings: ${qa.gates.pptxGeometry.criticalCount}`,
    `- Structure fidelity critical findings: ${qa.gates.structureFidelity.criticalCount}`,
    `- Visual max mean channel difference: ${qa.gates.visual.maxMeanAbsChannelDiff}`,
    `- Visual minimum SSIM: ${qa.gates.visual.minimumSsim}`,
    `- Visual maximum normalized MAE: ${qa.gates.visual.maximumNormalizedMae}`,
    `- Visual worst tile: ${qa.gates.visual.worstTile ? JSON.stringify(qa.gates.visual.worstTile) : "none"}`,
    `- Visual component status: ${qa.gates.visual.components?.status ?? "disabled"}`,
    `- Editability level: ${qa.gates.editability.level}`,
    `- Native object coverage: ${qa.gates.editability.nativeObjectCoverage}`,
    `- Native coverage: ${qa.gates.editability.nativeCoverage}`,
    `- Semantic editability coverage: ${qa.gates.editability.semanticEditabilityCoverage}`,
    "",
    qa.remainingIssues.length
      ? `Remaining issues:\n${qa.remainingIssues.map((issue) => `- ${issue}`).join("\n")}`
      : "Remaining issues: none.",
    ""
  ].join("\n");
}

function editableMarkdown(report) {
  return [
    "# Editability",
    "",
    `- Level: ${report.level}`,
    `- Quality profile: ${report.qualityProfile ?? "default"}`,
    `- Native object coverage: ${report.nativeObjectCoverage}`,
    `- Native coverage: ${report.nativeCoverage}`,
    `- Semantic editability coverage: ${report.semanticEditabilityCoverage}`,
    `- Local raster regions: ${report.rasterizedRegions.length}`,
    `- Minimum level gate: ${report.thresholds?.minimumLevel ?? 3}`,
    `- Minimum native object coverage gate: ${report.thresholds?.minimumNativeObjectCoverage ?? report.thresholds?.minimumNativeCoverage ?? 0.9}`,
    `- Minimum semantic coverage gate: ${report.thresholds?.minimumSemanticEditabilityCoverage ?? "disabled"}`,
    "",
    "Per-slide evidence:",
    ...(report.perSlide ?? []).map((slide) =>
      `- ${slide.slideId}: level ${slide.level}, native object coverage ${slide.nativeObjectCoverage}, semantic coverage ${slide.semanticEditabilityCoverage}, passed ${slide.passed}`
    ),
    "",
    "Editable object families:",
    ...report.editable.map((item) => `- ${item}`),
    ""
  ].join("\n");
}

function failureQaMarkdown(report) {
  return [
    "# HTML to PPTX QA",
    "",
    "- Status: failed",
    `- Code: ${report.code}`,
    `- Final published: ${report.finalPublished}`,
    "",
    `Failure: ${report.message}`,
    ""
  ].join("\n");
}

async function writeFailure(outputDir, error, context = {}) {
  const report = {
    version: SKILL_VERSION,
    status: "failed",
    code: error.code ?? "E_UNKNOWN",
    message: error.message,
    details: error.details ?? null,
    ...context,
    finalPublished: false
  };
  await mkdir(outputDir, { recursive: true }).catch(() => {});
  const failedQa = {
    version: SKILL_VERSION,
    status: "failed",
    code: report.code,
    message: report.message,
    details: report.details,
    qualityProfile: context.qualityProfile ?? "default",
    gates: {
      visual: { components: { status: "unavailable", passed: false } },
      editability: {
        nativeObjectCoverage: null,
        nativeCoverage: null,
        semanticEditabilityCoverage: null,
        passed: false
      }
    },
    finalPublished: false,
    ...(report.runId ? { runId: report.runId } : {}),
    ...(report.input ? { input: report.input } : {}),
    ...(report.inputKind ? { inputKind: report.inputKind } : {})
  };
  await Promise.all([
    "failure-report.json",
    "qa-report.json",
    "qa-report.md"
  ].map((name) => rm(join(outputDir, name), { recursive: true, force: true }).catch(() => {})));
  await Promise.all([
    writeFile(join(outputDir, "failure-report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8"),
    writeFile(join(outputDir, "qa-report.json"), `${JSON.stringify(failedQa, null, 2)}\n`, "utf8"),
    writeFile(join(outputDir, "qa-report.md"), failureQaMarkdown(report), "utf8")
  ].map((operation) => operation.catch(() => {})));
  return report;
}

export async function discardPublishedArtifacts(outputDir) {
  const removed = [];
  for (const name of ["final.pptx", "final.pptx.pending", "presentation-package.json", "output-manifest.json", "structure-fidelity-report.json"]) {
    const path = join(outputDir, name);
    try {
      await lstat(path);
      await rm(path, { recursive: true, force: true });
      removed.push(name);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      // Failure reporting must not mask the original conversion error.
    }
  }
  return removed;
}

export async function finalizeFailedOutput(outputDir, error, context = {}) {
  const removedPublishedArtifacts = await discardPublishedArtifacts(outputDir);
  return writeFailure(outputDir, error, {
    ...context,
    removedPublishedArtifacts,
    finalPublished: false
  });
}

export async function runConversion(inputPath, outputPath, options = {}) {
  const effectiveOptions = {
    maxRepairAttempts: MAX_REPAIR_ATTEMPTS,
    browserTimeoutMs: MIN_BROWSER_TIMEOUT_MS,
    visualThreshold: DEFAULT_VISUAL_THRESHOLD,
    qualityProfile: "default",
    allowRemoteAssets: false,
    overwrite: false,
    ...options
  };
  const qualityProfile = resolveQualityProfile(effectiveOptions.qualityProfile);
  effectiveOptions.qualityProfile = qualityProfile.name;
  if (effectiveOptions.browserTimeoutMs < MIN_BROWSER_TIMEOUT_MS) {
    fail("E_ARGUMENT", `browser timeout must be at least ${MIN_BROWSER_TIMEOUT_MS}ms`);
  }
  if (effectiveOptions.maxRepairAttempts > MAX_REPAIR_ATTEMPTS) {
    fail("E_ARGUMENT", `repair attempts cannot exceed ${MAX_REPAIR_ATTEMPTS}`);
  }
  const input = await resolveHtmlInput(inputPath);
  const declaredProtocolTokens = await readProtocolDesignTokens(input);
  const protocolDesignTokens = declaredProtocolTokens
    ? normalizePresentationTokens(declaredProtocolTokens)
    : undefined;
  const outputDir = await prepareOutput(outputPath, effectiveOptions.overwrite);
  const runId = randomUUID();
  let browser;
  try {
    const prepared = await prepareBrowserHtml(input, outputDir, effectiveOptions);
    const sourceEvidenceDir = join(outputDir, "evidence", "source-html");
    browser = await launchHtmlBrowser(effectiveOptions.browserTimeoutMs);
    const { htmlLayout, measurements } = await inspectHtmlFile(prepared.browserHtmlPath, {
      browser, replica: true,
      viewportWidth: 1280,
      viewportHeight: 720,
      totalTimeoutMs: effectiveOptions.browserTimeoutMs,
      networkEnabled: false,
      profile: "replica",
      screenshots: true,
      outputDir: sourceEvidenceDir
    });
    await writeFile(
      join(outputDir, "html-layout-report.json"),
      `${JSON.stringify(htmlLayout, null, 2)}\n`,
      "utf8"
    );
    if (htmlLayout.summary.criticalCount > 0) {
      fail(
        "E_HTML_LAYOUT",
        `source HTML has ${htmlLayout.summary.criticalCount} critical layout issue(s)`,
        htmlLayout.summary
      );
    }
    const mobileLayout = await auditHtmlFile(prepared.browserHtmlPath, {
      browser,
      viewportWidth: 390,
      viewportHeight: 844,
      totalTimeoutMs: effectiveOptions.browserTimeoutMs,
      networkEnabled: false,
      profile: "replica",
      screenshots: false
    });
    await writeFile(
      join(outputDir, "html-mobile-report.json"),
      `${JSON.stringify(mobileLayout, null, 2)}\n`,
      "utf8"
    );

    const measurementsPath = join(outputDir, "layout-measurements.json");
    await writeFile(measurementsPath, JSON.stringify(measurements, null, 2) + "\n");
    if (measurements.elements.length === 0) {
      fail("E_HTML_EMPTY", "browser measurement found no visible convertible elements");
    }

    const designDir = join(outputDir, "design-system");
    await mkdir(designDir, { recursive: true });
    const designSource = effectiveOptions.designSystem
      ? resolve(effectiveOptions.designSystem)
      : join(SKILL_ROOT, "design-systems", "business-neutral", "DESIGN.md");
    await access(designSource);
    const outputDesignPath = join(designDir, "DESIGN.md");
    await copyFile(designSource, outputDesignPath);
    const design = await parseDesignFile(outputDesignPath);
    const effectiveDesign = protocolDesignTokens
      ? { ...design, name: "Presentation Package", tokens: protocolDesignTokens }
      : design;
    const manifestPath = join(outputDir, "deck.manifest.json");
    let chartConversions, chartDescendantSuppressions, sourceRoot;
    const converted = await writeManifestFromHtml(
      prepared.browserHtmlPath,
      manifestPath,
      {
        measurements, deferWrite: true,
        materializeCharts(root, manifest) {
          sourceRoot = root;
          chartConversions = injectNativeCharts(root, manifest, measurements);
          chartDescendantSuppressions = suppressNativeChartDescendants(root, manifest, measurements);
        },
        designSystem: "business-neutral",
        designMode: "replica",
        replicaSourcePath: input.htmlPath,
        designSystemSource: protocolDesignTokens ? "design-tokens.json" : "design-system/DESIGN.md",
        designSystemName: effectiveDesign.name,
        ...(protocolDesignTokens ? { designTokens: protocolDesignTokens } : {}),
        packageRoot: SKILL_ROOT,
        allowRemoteAssets: false
      }
    );
    let manifest = converted.manifest;
    if (protocolDesignTokens) {
      manifest.designSystem = {
        ...(manifest.designSystem ?? {}),
        source: "design-tokens.json",
        name: effectiveDesign.name,
        tokens: protocolDesignTokens
      };
    }
    const tableDescendantSuppressions = suppressNativeTableDescendants(
      manifest,
      measurements
    );
    const nestedTextSuppressions = suppressDuplicateNestedTextElements(
      manifest,
      measurements
    );
    const localizedAssets = await localizeManifestAssets(manifest, input, outputDir);
    const fallbacks = await applyLocalizedFallbacks(
      prepared.browserHtmlPath,
      manifest,
      measurements,
      outputDir,
      effectiveOptions.browserTimeoutMs,
      browser
    );
    await browser.close();
    browser = null;
    // Native chart injection, descendant suppression, and localized fallbacks
    // mutate the final paint list. Reconcile explicit groups from the source
    // DOM now so generated layers and the injected native chart are grouped
    // in their final contiguous order before rendering/auditing.
    reconcileExplicitGroups(sourceRoot, manifest, measurements);
    assertNoFullSlideRaster(manifest, fallbacks);

    const fontCatalog = await createFontMetricsCatalog();
    const fontPreflight = await preflightFonts(manifest, effectiveDesign);
    const materializedFonts = materializeTextFonts(manifest, effectiveDesign.tokens, fontCatalog);
    manifest = materializedFonts.manifest;
    const fontReport = {
      ...fontPreflight,
      substitutions: materializedFonts.substitutions,
      metricsSource: fontCatalog.source
    };
    await writeFile(
      join(outputDir, "font-report.json"),
      `${JSON.stringify(fontReport, null, 2)}\n`,
      "utf8"
    );

    const irContext = { measurements, localizedAssets, fallbacks, fontCatalog, tokens: effectiveDesign.tokens, files: new Map() };
    validateManifestContract(manifest, outputDir);
    let candidate = htmlSnapshot(manifest, irContext);
    manifest = projectPptx(candidate, manifest);
    const contract = validateManifestContract(manifest, outputDir);
    await writeFile(
      join(outputDir, "contract-report.json"),
      `${JSON.stringify(contract, null, 2)}\n`,
      "utf8"
    );
    const fallbackCoverage = calculateEditabilityCoverage({ manifest, fallbacks });
    const componentRegions = buildComponentRegions({
      html: sourceRoot,
      measurements,
      manifest,
      riskOnly: qualityProfile.componentSelection === "risk"
    });
    const componentRegionsPath = join(outputDir, "component-regions.json");
    await writeFile(componentRegionsPath, `${JSON.stringify(componentRegions, null, 2)}\n`, "utf8");
    await writeFile(
      join(outputDir, "fallback-ledger.json"),
      `${JSON.stringify({
        version: EDITABILITY_COVERAGE_VERSION,
        fullSlideRasterForbidden: true,
        nativeObjectCoverage: fallbackCoverage.nativeObjectCoverage,
        /** @deprecated Use nativeObjectCoverage. */
        nativeCoverage: fallbackCoverage.nativeObjectCoverage,
        semanticEditabilityCoverage: fallbackCoverage.semanticEditabilityCoverage,
        entries: fallbacks
      }, null, 2)}\n`,
      "utf8"
    );

    const attempts = [];
    let success = null;
    for (let attempt = 0; attempt <= effectiveOptions.maxRepairAttempts; attempt += 1) {
      const attemptDir = join(outputDir, "evidence", `attempt-${attempt}`);
      await mkdir(attemptDir, { recursive: true });
      await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
      const irReport = {
        phase: candidate.ir.phase, sha256: candidate.sha256, revision: candidate.ir.meta.revision,
        missingFaces: candidate.missing, objects: candidate.bindings.size
      };
      await writeFile(join(attemptDir, "slide-ir.json"), JSON.stringify(candidate.ir) + "\n");
      const layout = preflightLayout(manifest, {
        strict: true,
        mode: "replica",
        inputType: "html",
        designTokens: effectiveDesign.tokens,
        fontCatalog
      });
      const layoutWire = formatReport(layout, { deckSize: manifest.deck.size });
      await writeFile(
        join(attemptDir, "layout-safety-report.json"),
        `${JSON.stringify(layoutWire, null, 2)}\n`,
        "utf8"
      );
      const candidatePath = join(attemptDir, "candidate.pptx");
      const rendered = await runNode(
        "render-pptx.mjs",
        [manifestPath, candidatePath],
        { code: "E_PPTX_RENDER", timeout: 240_000 }
      );
      const renderSummary = JSON.parse(rendered.stdout);
      const pptxEvidence = await openPptxAudit(candidatePath);
      const geometry = await auditPptxGeometry(candidatePath, manifest, {
        manifestPath, fontCatalog, designTokens: effectiveDesign.tokens,
        requireOrder: true,
        baseDir: outputDir
      }, pptxEvidence);
      await writeFile(
        join(attemptDir, "pptx-geometry-report.json"),
        `${JSON.stringify(geometry, null, 2)}\n`,
        "utf8"
      );
      const structureFidelity = await auditStructureFidelity({
        manifest,
        manifestPath,
        pptxPath: candidatePath
      }, pptxEvidence);
      await writeFile(
        join(attemptDir, "structure-fidelity-report.json"),
        `${JSON.stringify(structureFidelity, null, 2)}\n`,
        "utf8"
      );
      const sourceContent = await auditSourceContent({ measurements, manifest, pptxPath: candidatePath, sourceRoot }, pptxEvidence);
      await writeFile(join(attemptDir, "source-content-audit.json"), JSON.stringify(sourceContent,null,2)+"\n");
      const renderDir = join(attemptDir, "render");
      const preview = await renderPreview(candidatePath, renderDir);
      const sourceScreenshots = join(sourceEvidenceDir, "html-preview");
      const visual = await compareDeck(
        sourceScreenshots,
        renderDir,
        join(attemptDir, "visual-comparison.json"),
        {
          threshold: effectiveOptions.visualThreshold,
          ...(qualityProfile.requireComponents || componentRegions.components.length > 0
            ? {
              ssimThreshold: qualityProfile.minimumSsim,
              normalizedMaeThreshold: qualityProfile.maximumNormalizedMae,
              componentSsimThreshold: qualityProfile.minimumComponentSsim,
              componentNormalizedMaeThreshold: qualityProfile.maximumComponentNormalizedMae,
              componentsPath: componentRegionsPath
            }
            : {})
        }
      );
      const editability = editabilityReport(
        renderSummary.intermediate,
        manifest,
        fallbacks,
        qualityProfile
      );
      const componentVisual = visual.components ?? null;
      const componentsPassed = !qualityProfile.requireComponents
        || Boolean(componentVisual?.summary?.passed === true);
      const fullSlideRasterPassed = fallbacks.every((fallback) => fallback.fullSlide !== true);
      const passed = layout.summary.criticalCount === 0
        && geometry.summary.criticalCount === 0
        && structureFidelity.summary.criticalCount === 0
        && (qualityProfile.name !== "replica-strict" || sourceContent.passed)
        && visual.summary.passed
        && componentsPassed
        && fullSlideRasterPassed
        && editability.passed
        && preview.previewCount === manifest.slides.length;
      const attemptRecord = {
        slideIR: irReport,
        attempt,
        passed,
        layout: layout.summary,
        geometry: geometry.summary,
        structureFidelity: structureFidelity.summary,
        sourceContent: {passed:sourceContent.passed,status:sourceContent.status},
        visual: visual.summary,
        components: componentVisual?.summary ?? { status: "disabled", passed: true },
        qualityProfile: qualityProfile.name,
        editability: {
          level: editability.level,
          nativeObjectCoverage: editability.nativeObjectCoverage,
          nativeCoverage: editability.nativeCoverage,
          semanticEditabilityCoverage: editability.semanticEditabilityCoverage,
          passed: editability.passed,
          thresholds: editability.thresholds,
          perSlide: editability.perSlide
        },
        repairs: []
      };
      attempts.push(attemptRecord);
      if (passed) {
        success = {
          attempt,
          candidatePath,
          renderDir,
          layout,
          layoutWire,
          geometry,
          structureFidelity,
          sourceContent,
          visual,
          editability,
          preview,
          renderSummary
        };
        break;
      }
      if (attempt >= effectiveOptions.maxRepairAttempts) break;
      const repaired = applyAutomaticRepairs(manifest, layout.checks, componentVisual?.components);
      attemptRecord.repairs = repaired.repairs;
      if (repaired.repairs.length === 0) break;
      candidate = htmlSnapshot(repaired.manifest, { ...irContext, parent: candidate });
      manifest = projectPptx(candidate, repaired.manifest);
      validateManifestContract(manifest, outputDir);
      assertNoFullSlideRaster(manifest, fallbacks);
    }

    if (!success) {
      const last = attempts.at(-1);
      fail(
        "E_QUALITY_GATE",
        "conversion did not pass visual, geometry, and editability gates within the repair limit",
        { attempts, last }
      );
    }

    await copyFile(join(outputDir, "evidence", "attempt-" + success.attempt, "slide-ir.json"), join(outputDir, "slide-ir.json"));
    await writeFile(
      join(outputDir, "layout-safety-report.json"),
      `${JSON.stringify(success.layoutWire, null, 2)}\n`,
      "utf8"
    );
    await writeFile(
      join(outputDir, "pptx-geometry-report.json"),
      `${JSON.stringify(success.geometry, null, 2)}\n`,
      "utf8"
    );
    await writeFile(
      join(outputDir, "structure-fidelity-report.json"),
      `${JSON.stringify(success.structureFidelity, null, 2)}\n`,
      "utf8"
    );
    await writeFile(join(outputDir,"source-content-audit.json"),JSON.stringify(success.sourceContent,null,2)+"\n");
    await writeFile(
      join(outputDir, "visual-comparison.json"),
      `${JSON.stringify(success.visual, null, 2)}\n`,
      "utf8"
    );
    if (success.visual.components) {
      await writeFile(
        join(outputDir, "component-comparison.json"),
        `${JSON.stringify(success.visual.components, null, 2)}\n`,
        "utf8"
      );
      const componentDiffSource = join(success.renderDir, "../component-diff");
      const componentSummarySource = join(success.renderDir, "../components", "summary.json");
      await access(componentDiffSource);
      await access(componentSummarySource);
      await cp(componentDiffSource, join(outputDir, "component-diff"), { recursive: true, force: true });
      await cp(join(success.renderDir, "../components"), join(outputDir, "components"), { recursive: true, force: true });
      await access(join(outputDir, "component-diff"));
      await access(join(outputDir, "components", "summary.json"));
    }
    const finalPath = join(outputDir, "final.pptx");
    const pendingFinalPath = join(outputDir, "final.pptx.pending");
    await copyFile(success.candidatePath, pendingFinalPath);
    await cp(success.renderDir, join(outputDir, "preview"), {
      recursive: true,
      force: true
    });
    const runtimeEvidence = {
      browser: measurements.runtime ?? { browser: "chromium", chromiumVersion: "unknown" },
      preview: success.preview.environment ?? null
    };
    const compatibility = compatibilityReport(
      manifest,
      chartConversions,
      fallbacks,
      fontReport,
      tableDescendantSuppressions,
      nestedTextSuppressions,
      runtimeEvidence
    );
    await writeFile(
      join(outputDir, "compatibility-report.json"),
      `${JSON.stringify(compatibility, null, 2)}\n`,
      "utf8"
    );
    await writeFile(
      join(outputDir, "editable-report.json"),
      `${JSON.stringify(success.editability, null, 2)}\n`,
      "utf8"
    );
    await writeFile(
      join(outputDir, "editable-report.md"),
      editableMarkdown(success.editability),
      "utf8"
    );
    const remainingIssues = [
      ...success.layout.checks
        .filter((check) => check.severity !== "critical")
        .map((check) => check.message),
      ...success.geometry.findings
        .filter((finding) => finding.severity !== "critical")
        .map((finding) => finding.message),
      ...(mobileLayout.summary.criticalCount > 0
        ? [`mobile source diagnostic contains ${mobileLayout.summary.criticalCount} critical finding(s)`]
        : [])
    ];
    const qa = {
      version: "2.0.0",
      runId,
      status: "passed",
      qualityProfile: qualityProfile.name,
      inputKind: input.inputKind,
      slideCount: manifest.slides.length,
      repairAttempts: success.attempt,
      maxRepairAttempts: effectiveOptions.maxRepairAttempts,
      browserTimeoutMs: effectiveOptions.browserTimeoutMs,
      runtimeEvidence,
      slideIR: { ...attempts.at(-1).slideIR, path: "slide-ir.json",
        bindings: Object.fromEntries([...candidate.bindings].map(([key, element]) => [key, element.id])) },
      gates: {
        htmlLayout: htmlLayout.summary,
        mobileHtmlDiagnostic: mobileLayout.summary,
        manifestContract: contract,
        layoutSafety: success.layout.summary,
        pptxGeometry: success.geometry.summary,
        structureFidelity: success.structureFidelity.summary,
        contentCorrectness: {passed:success.sourceContent.passed,status:success.sourceContent.status},
        targetSoftware: {powerpoint:"not-verified"},
        visual: {
          ...success.visual.summary,
          components: success.visual.components?.summary ?? { status: "disabled", passed: true }
        },
        editability: {
          level: success.editability.level,
          nativeObjectCoverage: success.editability.nativeObjectCoverage,
          nativeCoverage: success.editability.nativeCoverage,
          semanticEditabilityCoverage: success.editability.semanticEditabilityCoverage,
          passed: success.editability.passed,
          thresholds: success.editability.thresholds,
          perSlide: success.editability.perSlide
        },
        fullSlideRaster: { forbidden: true, violations: 0 }
      },
      attempts,
      localizedAssets,
      chartConversions,
      chartDescendantSuppressions,
      tableDescendantSuppressions,
      nestedTextSuppressions,
      remainingIssues
    };
    const designTokens = await materializeProtocolDesignTokens(input, outputDir);
    const reportPaths = [
      "qa-report.json",
      "editable-report.json",
      "compatibility-report.json",
      "html-layout-report.json",
      "pptx-geometry-report.json",
      "structure-fidelity-report.json",
  "source-content-audit.json",
      "visual-comparison.json",
      ...(success.visual.components ? ["component-comparison.json"] : []),
      "component-regions.json",
      "fallback-ledger.json",
      "output-manifest.json"
    ];
    const outputProtocol = await buildOutputProtocol({
      input,
      manifest,
      outputDir,
      fallbacks,
      reportPaths,
      designTokens
    });
    await writeFile(
      join(outputDir, "qa-report.json"),
      `${JSON.stringify(qa, null, 2)}\n`,
      "utf8"
    );
    await writeFile(join(outputDir, "qa-report.md"), qaMarkdown(qa), "utf8");
    await writeFile(
      join(outputDir, "presentation-package.json"),
      `${JSON.stringify(outputProtocol, null, 2)}\n`,
      "utf8"
    );
    const artifactPaths = [
      "final.pptx",
      "slide-ir.json",
      "deck.manifest.json",
      "presentation-package.json",
      "qa-report.json",
      "qa-report.md",
      "editable-report.json",
      "editable-report.md",
      "compatibility-report.json",
      "fallback-ledger.json",
      "font-report.json",
      "contract-report.json",
      "layout-safety-report.json",
      "pptx-geometry-report.json",
      "structure-fidelity-report.json",
  "source-content-audit.json",
      "visual-comparison.json",
      ...(success.visual.components ? ["component-comparison.json", "component-regions.json"] : ["component-regions.json"]),
      "html-layout-report.json",
      "html-mobile-report.json",
      ...(designTokens ? [designTokens] : [])
    ];
    await rename(pendingFinalPath, finalPath);
    const index = await buildOutputManifest(outputDir, artifactPaths);
    await writeFile(
      join(outputDir, "output-manifest.json"),
      `${JSON.stringify(index, null, 2)}\n`,
      "utf8"
    );
    return {
      status: "passed",
      input: input.htmlPath,
      outputDir,
      pptx: finalPath,
      slides: manifest.slides.length,
      editabilityLevel: success.editability.level,
      nativeObjectCoverage: success.editability.nativeObjectCoverage,
      nativeCoverage: success.editability.nativeCoverage,
      semanticEditabilityCoverage: success.editability.semanticEditabilityCoverage,
      visual: success.visual.summary,
      repairs: success.attempt,
      protocolVersion: PROTOCOL_VERSION
    };
  } catch (error) {
    await finalizeFailedOutput(outputDir, error, {
      input: input.htmlPath,
      inputKind: input.inputKind,
      runId,
      qualityProfile: qualityProfile.name
    });
    throw error;
  } finally {
    await browser?.close().catch(() => {});
  }
}

async function main() {
  const { input, output, options } = parseArgs(process.argv.slice(2));
  if (!input || !output) {
    fail(
      "E_ARGUMENT",
      "usage: convert.mjs <input.html|directory|presentation-package.json> <output-dir> [--quality-profile default|replica-strict] [--max-repair-attempts 0..3] [--browser-timeout-ms >=90000] [--visual-threshold 48] [--allow-remote-assets] [--overwrite]"
    );
  }
  const result = await runConversion(input, output, options);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

let invokedDirectly = false;
if (process.argv[1]) {
  try {
    invokedDirectly = await realpath(fileURLToPath(import.meta.url))
      === await realpath(resolve(process.argv[1]));
  } catch {
    invokedDirectly = import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
  }
}
if (invokedDirectly) {
  main().catch((error) => {
    process.stderr.write(`${JSON.stringify({
      status: "failed",
      code: error.code ?? "E_UNKNOWN",
      message: error.message,
      details: error.details ?? null
    }, null, 2)}\n`);
    process.exitCode = 1;
  });
}
