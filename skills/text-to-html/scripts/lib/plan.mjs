import { compiledTheme, irRenderer, rendererFor } from "../core/design-system/plan-theme.mjs";
import { policy } from "../core/writing-styles/lint.mjs";
import { layoutVariantCatalog } from "./layout-variants.mjs";
import { schemaCheck } from "./report-validation.mjs";
import { primarySupportCount } from "./pagination.mjs";
import { readFile } from "node:fs/promises";
import { basename, dirname, extname, resolve } from "node:path";
import {
  LAYOUT_ARCHETYPE_IDS,
  LAYOUT_ARCHETYPE_REGISTRY_SHA256,
  LEGACY_LAYOUT_ADAPTERS,
  resolveLayoutArchetype,
  validateLayoutArchetypeSlots
} from "./archetypes.mjs";
import { fail } from "./errors.mjs";
import { compileDesignPolicy } from "./design-policy.mjs";
import { APPROVAL_KINDS as REVIEW_STAGES, buildReviewArtifactHashes as buildApprovalArtifactHashes } from "./review.mjs";
import {
  DEFAULT_THEME_ID,
  loadTheme,
  materializeThemeTokens,
  themeFingerprints
} from "./themes.mjs";
import {
  assertRegularFileInside,
  normalizeRelativePath,
  readJson,
  sha256File,
  stableHash,
  slugify
} from "./utils.mjs";

export const PLAN_VERSION = "2.0.0";
export const SLIDE_INTENTS = new Set([...LAYOUT_ARCHETYPE_IDS, ...Object.keys(LEGACY_LAYOUT_ADAPTERS)]);
// Kept as an internal name for renderers that still speak in layout types.
export const SLIDE_TYPES = SLIDE_INTENTS;
export const FACT_STATUSES = new Set(["provided", "verified", "inferred", "unverified", "placeholder"]);

const validatePlanShape = schemaCheck("presentation-plan", schemaErrorCode);

function schemaErrorCode(issue) {
  const instancePath = issue?.instancePath ?? "";
  if (/^\/assets\/\d+\/(?:selectedLocator|fallback\/selectedLocator)$/.test(instancePath)) return "E_ASSET_PATH";
  if (/^\/slides\/\d+\/(?:intent|layoutArchetype|slots)/.test(instancePath)) return "E_LAYOUT_CONTENT";
  return "E_PLAN_SCHEMA";
}

export function canonicalPlanInput(plan) {
  const input = structuredClone(plan);
  if (input.designIntent?.lock) delete input.designIntent.lock.canonicalPlanSha256;
  delete input.review;
  return input;
}

export function canonicalPlanInputSha256(plan) {
  return stableHash(canonicalPlanInput(plan));
}

export function materializeDesignTokens(overrides = {}) {
  return materializeThemeTokens(loadTheme(DEFAULT_THEME_ID), overrides);
}

export function planTheme(plan) {
  const id = plan.designIntent.themeId ?? DEFAULT_THEME_ID;
  return (rendererFor(plan) === irRenderer && compiledTheme(id)) || loadTheme(id);
}

function materializePlanTokens(plan, overrides, path) {
  try {
    return materializeThemeTokens(planTheme(plan), overrides);
  } catch (error) {
    if (["E_THEME_CONTRAST", "E_THEME_OVERRIDE", "E_THEME_TOKEN"].includes(error?.code)) {
      fail("E_PLAN_SCHEMA", error.message, {
        path: error.path?.startsWith("$.overrides") ? `${path}${error.path.slice("$.overrides".length)}` : path,
        ...(error?.details === undefined ? {} : { details: error.details })
      });
    }
    throw error;
  }
}

function requireObject(value, path) {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("E_PLAN_SCHEMA", `${path} must be an object`, { path });
  return value;
}

function requireArray(value, path, options = {}) {
  if (!Array.isArray(value)) fail("E_PLAN_SCHEMA", `${path} must be an array`, { path });
  if (options.min !== undefined && value.length < options.min) fail("E_PLAN_SCHEMA", `${path} must contain at least ${options.min} item(s)`, { path });
  if (options.max !== undefined && value.length > options.max) fail("E_PLAN_SCHEMA", `${path} must contain at most ${options.max} item(s)`, { path });
  return value;
}

function requireString(value, path, options = {}) {
  if (typeof value !== "string" || value.trim().length < (options.min ?? 1)) fail("E_PLAN_SCHEMA", `${path} must be a non-empty string`, { path });
  if (options.max && value.length > options.max) fail("E_PLAN_SCHEMA", `${path} exceeds ${options.max} characters`, { path });
  return value;
}

function requireUnique(items, select, path) {
  const seen = new Set();
  for (const [index, item] of items.entries()) {
    const value = select(item);
    if (seen.has(value)) fail("E_DUPLICATE_ID", `${path} contains duplicate value ${value}`, { path: `${path}[${index}]` });
    seen.add(value);
  }
}

function validateReferences(refs, knownIds, path, code = "E_SOURCE_REF") {
  for (const [index, ref] of refs.entries()) {
    if (!knownIds.has(ref)) fail(code, `Unknown reference ${ref}`, { path: `${path}[${index}]` });
  }
}

// The plan schema guarantees claim structure. Walk slots once to bind every
// claim (including table cells and chart points) to both the deck and slide.
function validateClaimSources(value, path, sourceIds, evidence) {
  if (!value || typeof value !== "object") return;
  if (Object.hasOwn(value, "factStatus") && Array.isArray(value.sourceRefs)) {
    const refs = value.sourceRefs;
    if (!value.text.trim()) fail("E_PLAN_SCHEMA", path + ".text must be a non-empty string", { path: path + ".text" });
    if (["provided", "verified"].includes(value.factStatus) && !refs.length) {
      fail("E_SOURCE_REF", `${path} requires a source reference for ${value.factStatus} content`, { path: path + ".sourceRefs" });
    }
    validateReferences(refs, sourceIds, path + ".sourceRefs");
    for (const ref of refs) {
      if (!evidence.ids.has(ref)) {
        fail("E_SOURCE_REF", evidence.path + " must include every claim-level source", { path: evidence.path, details: { sourceRef: ref } });
      }
    }
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    validateClaimSources(child, path + (Array.isArray(value) ? `[${key}]` : "." + key), sourceIds, evidence);
  }
}

function validateSlideSlots(slide, path, sourceIds, assetIds) {
  const { slots, layoutArchetype } = slide;
  const alias = Object.hasOwn(LEGACY_LAYOUT_ADAPTERS, layoutArchetype);
  // The short metrics name allows 1–3 values. The catalog separates one
  // headline metric from a dashboard of two or three.
  const layout = layoutArchetype === "metrics" && slots.metrics?.length > 1 ? "dashboard" : layoutArchetype;
  try {
    validateLayoutArchetypeSlots(layout, slots, { path, allowExtraSlots: alias });
  } catch (error) {
    if (alias && error.code === "E_LAYOUT_CONTENT") error.code = "E_PLAN_SCHEMA";
    throw error;
  }
  if (layout === "table-chart-diagram" &&
      ["assetId", "table", "chart"].filter(key => Object.hasOwn(slots, key)).length !== 1) {
    fail("E_LAYOUT_CONTENT", path + " must declare exactly one of assetId, table, or chart", { path });
  }
  if (slots.assetId && !assetIds.has(slots.assetId)) {
    fail("E_LAYOUT_CONTENT", `Unknown image asset ${slots.assetId}`, { path: path + ".assetId" });
  }
  validateClaimSources(slots, path, sourceIds, {
    ids: new Set(slide.evidence.sourceRefs),
    path: path.replace(/\.slots$/, ".evidence.sourceRefs")
  });
}

function localLocator(value) {
  return !/^https?:\/\//i.test(value);
}

function validateAssetLocator(locator, path, networkPolicy) {
  if (typeof locator !== "string" || !locator || locator.includes("\0")) fail("E_ASSET_PATH", `${path} must be a non-empty locator`, { path });
  if (localLocator(locator)) return normalizeRelativePath(locator, path);
  if (!locator.startsWith("https://")) fail("E_ASSET_PATH", `${path} must use HTTPS when remote`, { path });
  if (networkPolicy === "offline") fail("E_ASSET_NETWORK", `${path} cannot be remote when $.brief.networkPolicy is offline`, { path });
  return locator;
}

function assetLockPayload(assets) {
  return assets.map((asset) => ({
    id: asset.id,
    selectedLocator: asset.selectedLocator,
    expectedSha256: asset.expectedSha256 ?? null,
    mime: asset.mime,
    rights: asset.rights,
    focalPoint: asset.focalPoint ?? null,
    fallback: asset.fallback ?? null
  }));
}

export function buildDesignLock(plan) {
  const themeId = plan.designIntent?.themeId ?? DEFAULT_THEME_ID;
  const theme = planTheme(plan);
  const tokens = materializeThemeTokens(theme, plan.designIntent?.tokenOverrides ?? {});
  const fingerprints = theme.fingerprints ?? themeFingerprints(theme);
  const base = {
    themeManifestSha256: theme.design ? stableHash({ themeId, ...fingerprints }) : stableHash({
      themeId,
      registrySha256: fingerprints.registrySha256,
      manifestSha256: fingerprints.manifestSha256,
      previewSha256: fingerprints.previewSha256,
      noticeSha256: fingerprints.noticeSha256
    }),
    tokenSha256: stableHash({ tokenSha256: fingerprints.tokenSha256 ?? fingerprints.designSha256, tokens, ...(rendererFor(plan) === irRenderer ? { writingPolicy: policy } : {}) }),
    archetypeRegistrySha256: LAYOUT_ARCHETYPE_REGISTRY_SHA256,
    assetLockSha256: stableHash(assetLockPayload(plan.assets ?? [])),
    rendererVersion: rendererFor(plan)
  };
  return { ...base, canonicalPlanSha256: canonicalPlanInputSha256({ ...plan, designIntent: { ...plan.designIntent, lock: base } }) };
}

export function buildReviewArtifactHashes(plan) {
  return buildApprovalArtifactHashes({
    designIntent: plan.designIntent,
    assetLedger: plan.assets ?? [],
    renderer: plan.designIntent.lock.rendererVersion
  });
}

function validateDesignLock(plan) {
  const path = "$.designIntent.lock";
  const lock = requireObject(plan.designIntent.lock, path);
  const expected = buildDesignLock(plan);
  for (const [key, expectedValue] of Object.entries(expected)) {
    if (lock[key] !== expectedValue) {
      fail("E_REVIEW_INVALIDATED", `${path}.${key} does not match the current locked input`, {
        path: `${path}.${key}`,
        details: { expected: expectedValue, actual: lock[key] }
      });
    }
  }
}

function validateReview(plan, options) {
  const review = requireObject(plan.review, "$.review");
  const expected = buildReviewArtifactHashes(plan);
  let approved = true;
  for (const stage of REVIEW_STAGES) {
    const path = `$.review.${stage}`;
    const approval = requireObject(review[stage], path);
    if (approval.status === "rejected") fail("E_REVIEW_REJECTED", `${path}.status is rejected`, { path: `${path}.status` });
    if (approval.status !== "approved") approved = false;
    if (approval.status === "approved") {
      requireString(approval.reviewedAt, `${path}.reviewedAt`);
      if (!Number.isFinite(Date.parse(approval.reviewedAt))) fail("E_PLAN_SCHEMA", `${path}.reviewedAt must be an ISO date-time`, { path: `${path}.reviewedAt` });
      for (const [key, expectedValue] of Object.entries(expected)) {
        if (approval.artifactHashes?.[key] !== expectedValue) {
          fail("E_REVIEW_INVALIDATED", `${path}.artifactHashes.${key} does not bind the current artifact`, {
            path: `${path}.artifactHashes.${key}`,
            details: { expected: expectedValue, actual: approval.artifactHashes?.[key] }
          });
        }
      }
      if ((approval.invalidatedBy ?? []).length > 0) {
        fail("E_REVIEW_INVALIDATED", `${path} cannot be approved while invalidatedBy is non-empty`, { path: `${path}.invalidatedBy` });
      }
    }
  }
  if (!options.allowUnreviewed && !approved) {
    fail("E_HOST_REVIEW_REQUIRED", "$.review.content, $.review.design, and $.review.rights must all be approved", { path: "$.review" });
  }
  return approved;
}

function validateNarrative(plan, slideIds) {
  const narrative = requireObject(plan.narrative, "$.narrative");
  requireString(narrative.framework, "$.narrative.framework", { max: 100 });
  requireString(narrative.thesis, "$.narrative.thesis", { max: 360 });
  const chapters = requireArray(narrative.chapters, "$.narrative.chapters", { min: 1 });
  const beats = requireArray(narrative.beats, "$.narrative.beats", { min: 1 });
  requireUnique(chapters, (chapter) => chapter.id, "$.narrative.chapters");
  requireUnique(beats, (beat) => beat.id, "$.narrative.beats");
  const beatIds = new Set(beats.map((beat) => beat.id));
  for (const [index, beat] of beats.entries()) {
    const path = `$.narrative.beats[${index}]`;
    requireString(beat.id, `${path}.id`);
    requireString(beat.text, `${path}.text`, { max: 240 });
    const refs = requireArray(beat.slideIds, `${path}.slideIds`, { min: 1 });
    validateReferences(refs, slideIds, `${path}.slideIds`, "E_NARRATIVE_REF");
  }
  for (const [index, chapter] of chapters.entries()) {
    const path = `$.narrative.chapters[${index}]`;
    requireString(chapter.id, `${path}.id`);
    requireString(chapter.title, `${path}.title`, { max: 100 });
    validateReferences(requireArray(chapter.beatIds, `${path}.beatIds`, { min: 1 }), beatIds, `${path}.beatIds`, "E_NARRATIVE_REF");
    validateReferences(requireArray(chapter.slideIds, `${path}.slideIds`, { min: 1 }), slideIds, `${path}.slideIds`, "E_NARRATIVE_REF");
  }
  const orderedSlideIds = [...slideIds];
  for (const [kind, groups] of [["chapters", chapters], ["beats", beats]]) {
    const covered = groups.flatMap((group) => group.slideIds);
    if (covered.length !== orderedSlideIds.length || new Set(covered).size !== orderedSlideIds.length || covered.some((id, index) => id !== orderedSlideIds[index])) {
      fail("E_NARRATIVE_COVERAGE", `$.narrative.${kind} must cover every slide exactly once and preserve slide order`, { path: `$.narrative.${kind}` });
    }
  }
  const titles = plan.slides.map((slide) => slide.title.trim());
  if (narrative.titleChain.length !== titles.length || narrative.titleChain.some((title, index) => title.trim() !== titles[index])) {
    fail("E_NARRATIVE_TITLE_CHAIN", "$.narrative.titleChain must reproduce slide titles in order", { path: "$.narrative.titleChain" });
  }
  const curve = requireArray(narrative.attentionCurve, "$.narrative.attentionCurve", { min: 1 });
  if (curve.length !== orderedSlideIds.length || curve.some((point, index) => point.slideId !== orderedSlideIds[index])) {
    fail("E_NARRATIVE_ATTENTION", "$.narrative.attentionCurve must cover slides in order", { path: "$.narrative.attentionCurve" });
  }
}

function validatePagination(plan, slideIds) {
  const budgets = requireArray(plan.pagination.pageBudgets, "$.pagination.pageBudgets", { min: 1 });
  requireUnique(budgets, (budget) => budget.slideId, "$.pagination.pageBudgets");
  if (budgets.length !== slideIds.size || budgets.some((budget, index) => budget.slideId !== plan.slides[index].id)) {
    fail("E_PAGINATION_COVERAGE", "$.pagination.pageBudgets must cover slides in order", { path: "$.pagination.pageBudgets" });
  }
  const previousBudgets = new Map();
  for (const [index, budget] of budgets.entries()) {
    const path = `$.pagination.pageBudgets[${index}]`;
    requireUnique(budget.mustKeepTogether, id => id, `${path}.mustKeepTogether`);
    if (budget.continuationOf !== undefined) {
      const previous = previousBudgets.get(budget.continuationOf);
      if (!previous) fail("E_PAGINATION_CONTINUATION", `${path}.continuationOf must reference an earlier slide`, { path: `${path}.continuationOf` });
      if (!budget.canSplit || !previous?.canSplit || !budget.semanticBreak) {
        fail("E_PAGINATION_CONTINUATION", `${path} requires canSplit and semanticBreak on both continuation pages`, { path });
      }
    }
    if (budget.canSplit && !budget.semanticBreak) fail("E_PAGINATION_CONTINUATION", `${path}.semanticBreak is required when canSplit is true`, { path: `${path}.semanticBreak` });
    previousBudgets.set(budget.slideId, budget);
    const supportCount = primarySupportCount(plan.slides[index]);
    if (supportCount > budget.maxPrimarySupports) {
      fail("E_PAGINATION_BUDGET", `${path}.maxPrimarySupports is below the declared primary support count`, {
        path: `${path}.maxPrimarySupports`,
        details: { supportCount }
      });
    }
  }
  return budgets.reduce((total, budget) => total + budget.timeSeconds, 0);
}

export async function validatePlan(value, options = {}) {
  const plan = requireObject(value, "$");
  if (plan.version !== PLAN_VERSION) {
    fail("E_PLAN_VERSION", `Unsupported plan version ${plan.version ?? "missing"}; supported=${PLAN_VERSION}`, { path: "$.version" });
  }
  validatePlanShape(plan);
  const variants = layoutVariantCatalog();
  for (const slide of plan.slides) {
    const allowed = slide.composition?.allowedVariants;
    const layout = resolveLayoutArchetype(slide.layoutArchetype);
    if (!layout) fail("E_LAYOUT_CONTENT", `Unsupported layout archetype ${slide.layoutArchetype}`);
    if (allowed?.some(id => !variants[layout.id]?.includes(id))) {
      fail("E_COMPOSITION_VARIANT", `Invalid composition variant for ${slide.id}`);
    }
  }
  materializePlanTokens(plan, plan.designIntent.tokenOverrides, "$.designIntent.tokenOverrides");

  const { deck, brief, assumptions, sources, assets, slides } = plan;
  requireString(deck.title, "$.deck.title", { max: 180 });
  requireString(deck.language, "$.deck.language", { max: 20 });
  requireUnique(assumptions, (item) => item.id, "$.assumptions");
  for (const [index, assumption] of assumptions.entries()) {
    const path = `$.assumptions[${index}]`;
    if (assumption.status === "rejected" || (assumption.status === "inferred" && assumption.impact === "high")) {
      fail("E_HOST_REVIEW_REQUIRED", `${path} must be resolved before approval`, { path });
    }
  }

  requireUnique(sources, source => source.id, "$.sources");
  const sourceIds = new Set(sources.map(source => source.id));
  requireUnique(assets, (item) => item.id, "$.assets");
  const assetIds = new Set();
  for (const [index, asset] of assets.entries()) {
    const path = `$.assets[${index}]`;
    const locator = validateAssetLocator(asset.selectedLocator, `${path}.selectedLocator`, brief.networkPolicy);
    if (asset.rights.status === "unknown") fail("E_RIGHTS_UNKNOWN", `${path}.rights.status must be resolved before delivery`, { path: `${path}.rights.status` });
    if (asset.sourceRef !== undefined) validateReferences([asset.sourceRef], sourceIds, `${path}.sourceRef`);
    if (asset.fallback) validateAssetLocator(asset.fallback.selectedLocator, `${path}.fallback.selectedLocator`, brief.networkPolicy);
    if (localLocator(locator) && options.planDirectory) {
      const checked = await assertRegularFileInside(options.planDirectory, locator, `${path}.selectedLocator`);
      if (asset.expectedSha256 && await sha256File(checked.path) !== asset.expectedSha256) {
        fail("E_ASSET_HASH", `${path}.expectedSha256 does not match ${locator}`, { path: `${path}.expectedSha256` });
      }
    }
    assetIds.add(asset.id);
  }
  validateDesignLock(plan);

  requireUnique(slides, (slide) => slide.id, "$.slides");
  requireUnique(slides, (slide) => slide.order, "$.slides");
  const slideIds = new Set(slides.map((slide) => slide.id));
  for (const [index, slide] of slides.entries()) {
    const path = `$.slides[${index}]`;
    if (slide.order !== index + 1) fail("E_SLIDE_ORDER", `${path}.order must be ${index + 1}`, { path: `${path}.order` });
    if (!resolveLayoutArchetype(slide.intent)) fail("E_LAYOUT_CONTENT", `Unsupported slide intent ${slide.intent}`, { path: `${path}.intent` });
    validateReferences(slide.evidence.sourceRefs, sourceIds, `${path}.evidence.sourceRefs`);
    validateReferences(slide.evidence.assetRefs, assetIds, `${path}.evidence.assetRefs`, "E_ASSET_REF");
    validateSlideSlots(slide, `${path}.slots`, sourceIds, assetIds);
    if (slide.slots.assetId && !slide.evidence.assetRefs.includes(slide.slots.assetId)) {
      fail("E_ASSET_REF", `${path}.evidence.assetRefs must include its selected asset`, { path: `${path}.evidence.assetRefs` });
    }
  }
  const titleSet = new Set(slides.map((slide) => slide.title.trim()));
  const takeawaySet = new Set(slides.map((slide) => slide.takeaway.trim()));
  if (titleSet.size !== slides.length) fail("E_PLAN_SCHEMA", "Slide titles must be unique", { path: "$.slides" });
  if (takeawaySet.size !== slides.length) fail("E_PLAN_SCHEMA", "Each slide must have a unique takeaway", { path: "$.slides" });
  if (!slides.some((slide) => resolveLayoutArchetype(slide.layoutArchetype)?.legacyType === "closing")) {
    fail("E_NARRATIVE_ACTION", "A reviewed plan must include a closing/action archetype", { path: "$.slides" });
  }

  validateNarrative(plan, slideIds);
  const plannedSeconds = validatePagination(plan, slideIds);
  const approved = validateReview(plan, options);
  return {
    version: plan.version,
    deckId: deck.id,
    slideCount: slides.length,
    sourceCount: sources.length,
    assetCount: assets.length,
    plannedSeconds,
    briefSeconds: Math.round(brief.durationMinutes * 60),
    approved
  };
}

export function compilePlanForRender(plan) {
  const allApproved = REVIEW_STAGES.every((stage) => plan.review?.[stage]?.status === "approved");
  return {
    version: "1.0.0-internal",
    deck: structuredClone(plan.deck),
    positioning: {
      statement: plan.narrative.thesis,
      goal: plan.brief.scenario,
      audience: plan.brief.audience.description,
      scenario: plan.brief.scenario,
      coreConclusion: plan.narrative.thesis,
      desiredAction: plan.brief.desiredAction,
      deliveryMode: plan.brief.deliveryMode,
      durationMinutes: plan.brief.durationMinutes,
      targetSlideCount: plan.slides.length
    },
    assumptions: structuredClone(plan.assumptions),
    narrative: {
      framework: plan.narrative.framework,
      chapters: plan.narrative.chapters.map((chapter) => ({ id: chapter.id, title: chapter.title, slideIds: [...chapter.slideIds] }))
    },
    design: {
      themeId: plan.designIntent.themeId,
      tokenOverrides: structuredClone(plan.designIntent.tokenOverrides),
      policy: compileDesignPolicy(plan.designIntent)
    },
    sources: structuredClone(plan.sources),
    assets: plan.assets.map((asset) => ({
      id: asset.id,
      path: asset.selectedLocator,
      mime: asset.mime,
      rights: asset.rights.status,
      alt: asset.alt,
      objectFit: asset.objectFit ?? "contain",
      ...(asset.focalPoint ? { focalPoint: structuredClone(asset.focalPoint) } : {}),
      ...(asset.sourceRef ? { sourceRef: asset.sourceRef } : {})
    })),
    slides: plan.slides.map((slide) => {
      const archetype = resolveLayoutArchetype(slide.layoutArchetype);
      return {
        id: slide.id,
        order: slide.order,
        type: archetype.legacyType,
        layoutArchetype: archetype.id,
        title: slide.title,
        coreMessage: slide.takeaway,
        visual: slide.visualRole,
        transition: slide.transitionPurpose,
        notes: slide.speakerNotes,
        sourceRefs: [...slide.evidence.sourceRefs],
        composition: structuredClone(slide.composition ?? {}),
        content: structuredClone(slide.slots)
      };
    }),
    hostReview: {
      status: allApproved ? "approved" : "required",
      ...(allApproved ? { reviewedAt: REVIEW_STAGES.map((stage) => plan.review[stage].reviewedAt).sort().at(-1) } : {}),
      checks: {
        positioning: allApproved,
        sourceIntegrity: allApproved,
        narrative: allApproved,
        oneMessagePerSlide: allApproved,
        visualIntent: allApproved
      }
    }
  };
}

export async function validatePlanFile(planPath, options = {}) {
  const resolved = resolve(planPath);
  const plan = await readJson(resolved);
  const summary = await validatePlan(plan, { ...options, planDirectory: dirname(resolved) });
  return { plan, summary, planPath: resolved, planDirectory: dirname(resolved) };
}

function parseMarkdown(source) {
  const lines = source.replaceAll("\r\n", "\n").split("\n");
  let title = "";
  const sections = [];
  let current = { title: "内容", items: [] };
  const flush = () => {
    if (current.items.length > 0) sections.push(current);
  };
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (!title && /^#\s+/.test(line)) {
      title = line.replace(/^#\s+/, "").trim();
      continue;
    }
    if (/^#{2,3}\s+/.test(line)) {
      flush();
      current = { title: line.replace(/^#{2,3}\s+/, "").trim(), items: [] };
      continue;
    }
    const item = line.replace(/^[-*+]\s+/, "").replace(/^\d+[.)]\s+/, "").trim();
    if (item) current.items.push(item);
  }
  flush();
  if (!title) title = "待命名演示";
  if (sections.length === 0) sections.push({ title: "核心内容", items: ["[待确认] 请补充核心内容"] });
  return { title, sections };
}

function planId(value, fallback = "deck") {
  const candidate = slugify(value, fallback)
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return candidate || fallback;
}

function draftReview(plan) {
  const artifactHashes = buildReviewArtifactHashes(plan);
  return Object.fromEntries(REVIEW_STAGES.map((stage) => [stage, { status: "required", artifactHashes }]));
}

export async function scaffoldPlanFromSource(inputPath) {
  const resolved = resolve(inputPath);
  const source = await readFile(resolved, "utf8");
  const { title, sections } = parseMarkdown(source);
  const deckId = planId(title);
  const sourceId = "source-input";
  const claim = text => ({ text, factStatus: "provided", sourceRefs: [sourceId] });
  const last = sections.at(-1);
  // A source-authored action is already the closing. Never repeat it as
  // a separate summary and never infer an action from an unrelated fact.
  const closing = last.items.length <= 3 && /^(?:下一步|后续行动|行动项|next steps?|action items?)$/i.test(last.title)
    ? sections.pop() : null;
  const slides = [{
    id: "slide-cover",
    order: 1,
    intent: "cover",
    layoutArchetype: "cover",
    title,
    takeaway: title,
    focalPoint: "演示主题与受众范围",
    hierarchy: "title-first",
    visualRole: "克制的标题页",
    transitionPurpose: "建立主题",
    speakerNotes: "由 Host 补充开场。",
    evidence: { sourceRefs: [sourceId], assetRefs: [] },
    slots: {}
  }];
  for (const section of sections) {
    for (let start = 0; start < section.items.length; start += 3) {
      const heading = start ? `${section.title}（续 ${start / 3}）` : section.title;
      slides.push({
        id: `slide-${slides.length + 1}`,
        order: slides.length + 1,
        intent: "bullets",
        layoutArchetype: "bullets",
        title: heading,
        takeaway: heading,
        focalPoint: "原文的三项以内支撑点",
        hierarchy: "evidence-first",
        visualRole: "编号支撑点",
        transitionPurpose: "承接原文顺序",
        speakerNotes: "脚手架仅保留原文结构；Host 必须重写为结论标题并核对一页一观点。",
        evidence: { sourceRefs: [sourceId], assetRefs: [] },
        slots: { points: section.items.slice(start, start + 3).map(claim) }
      });
    }
  }
  slides.push({
    id: "slide-closing",
    order: slides.length + 1,
    intent: "closing",
    layoutArchetype: "closing",
    title: closing?.title ?? "下一步",
    takeaway: closing?.title ?? "下一步",
    focalPoint: "行动",
    hierarchy: "action-first",
    visualRole: "行动号召",
    transitionPurpose: "收束并行动",
    speakerNotes: closing ? "核对行动、负责人和期限。" : "请补充原文未说明的行动。",
    evidence: { sourceRefs: [sourceId], assetRefs: [] },
    slots: closing
      ? { action: claim(closing.items[0]), summary: closing.items.slice(1).map(claim) }
      : { action: { text: "[待确认] 明确希望受众采取的行动", factStatus: "placeholder", sourceRefs: [] } }
  });
  for (const key of ["title", "takeaway"]) {
    const counts = new Map();
    for (const slide of slides) {
      const count = (counts.get(slide[key]) ?? 0) + 1;
      counts.set(slide[key], count);
      if (count > 1) slide[key] = `${slide[key]}（${count}）`;
    }
  }
  const plan = {
    version: PLAN_VERSION,
    deck: { id: deckId, title, language: "zh-CN", size: { width: 1280, height: 720, unit: "px" } },
    brief: {
      audience: { description: "待确认受众", familiarity: "mixed", decisionAuthority: "informed" },
      scenario: "待确认场景",
      device: "投影或桌面浏览器",
      deliveryMode: "现场演讲",
      durationMinutes: Math.max(5, slides.length * 2),
      desiredAction: closing?.items[0] ?? "待确认行动",
      networkPolicy: "prefer",
      quietConstraints: ["待确认"],
      brandConstraints: ["待确认"],
      confidentiality: "internal",
      languageRegion: "zh-CN",
      accessibility: ["待确认无障碍要求"]
    },
    assumptions: [
      { id: "assumption-audience", text: "受众与使用场景尚未明确。", impact: "medium", status: "inferred" },
      { id: "assumption-delivery", text: "暂按现场演讲处理。", impact: "low", status: "inferred" }
    ],
    narrative: {
      framework: "保留原文顺序的待审脚手架",
      thesis: title,
      chapters: [{ id: "chapter-main", title: "原文结构", beatIds: ["beat-main"], slideIds: slides.map((slide) => slide.id) }],
      beats: [{ id: "beat-main", role: "context", text: "待确认原文叙事结构。", slideIds: slides.map((slide) => slide.id) }],
      titleChain: slides.map((slide) => slide.title),
      attentionCurve: slides.map((slide, index) => ({ slideId: slide.id, level: index === slides.length - 1 ? 5 : 3 }))
    },
    designIntent: {
      proposition: "清晰、有边界、可执行",
      counterProposition: "不以装饰掩盖未确认事实",
      mood: ["克制", "清晰"],
      referenceSignals: [],
      themeId: "swiss-data",
      writing_style: policy.default,
      compositionDiversity: "medium",
      motionIntensity: "subtle",
      informationDensity: "balanced",
      imageryStrategy: "仅使用已批准且本地化的素材",
      allowedTechniques: ["结构化排版", "保留来源记录"],
      forbiddenTechniques: ["未署名的素材", "整页栅格替代"],
      tokenOverrides: {},
      lock: {}
    },
    pagination: {
      pageBudgets: slides.map((slide) => ({
        slideId: slide.id,
        maxWords: 180,
        maxPrimarySupports: Math.max(3, primarySupportCount(slide)),
        timeSeconds: Math.max(30, Math.round((Math.max(5, slides.length * 2) * 60) / slides.length)),
        mustKeepTogether: [],
        canSplit: false,
        notesOnly: []
      }))
    },
    sources: [{
      id: sourceId,
      kind: extname(resolved).toLowerCase() === ".md" ? "file" : "user-input",
      label: basename(resolved),
      locator: basename(resolved),
      sha256: await sha256File(resolved),
      factStatus: "provided"
    }],
    assets: [],
    slides,
    review: {}
  };
  plan.designIntent.lock = buildDesignLock(plan);
  plan.review = draftReview(plan);
  return plan;
}
