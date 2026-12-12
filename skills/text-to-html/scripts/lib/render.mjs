import { writingReport } from "../parsers/text/plan.mjs";
import { fail } from "./errors.mjs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { localizeAssets } from "./assets.mjs";
import { STATUS_LABELS } from "./component-metadata.mjs";
import { renderSpeakerNotes } from "./deck-shell.mjs";
import { analyzeNarrative } from "./narrative.mjs";
import { analyzePagination } from "./pagination.mjs";
import { canonicalPlanInputSha256, compilePlanForRender, planTheme, validatePlan } from "./plan.mjs";
import {
  validateDesignIntent,
  validateProvenanceRecord,
  validateReviewReport,
  validateVisualScorecard
} from "./report-validation.mjs";
import { buildProvenanceRecord } from "./review.mjs";
import { buildRuntimeProvenance } from "./runtime-provenance.mjs";
import { buildVisualScorecard } from "./scorecard.mjs";
import { selectMeasuredComposition } from "./composition.mjs";
import { buildLayoutVariantPlan } from "./layout-variants.mjs";
import { measureDocument } from "../parsers/text/measure.mjs";
import { planToIR } from "../parsers/text/slide-ir.mjs";
import { htmlDocument } from "../renderers/html/document.mjs";
import { compileTokenCss } from "./token-compiler.mjs";
import {
  assertSafeOutputDir,
  sha256File,
  skillRoot,
  writeJson
} from "./utils.mjs";
import { materializeThemeTokens, themeFingerprints } from "./themes.mjs";

const TEXT_TO_HTML_EXTENSION = "pptx-creator.text-to-html/v2";

function contentBudgetReport(pagination) {
  const entries = pagination.pages.map((page) => ({
    slideId: page.slideId,
    maxWords: page.maxWords,
    estimatedUnits: page.contentUnits,
    maxPrimarySupports: page.maxPrimarySupports,
    primarySupports: page.primarySupports,
    timeSeconds: page.timeSeconds,
    ...(page.continuationOf ? { continuationOf: page.continuationOf } : {}),
    ...(page.semanticBreak ? { semanticBreak: page.semanticBreak } : {}),
    withinBudget: page.withinBudget
  }));
  return {
    version: "2.0.0",
    kind: "text-to-html.content-budget-report",
    status: pagination.status,
    briefSeconds: pagination.duration.briefSeconds,
    plannedSeconds: pagination.duration.plannedSeconds,
    deltaSeconds: pagination.duration.deltaSeconds,
    continuations: pagination.continuations,
    pages: entries,
    errors: pagination.errors,
    warnings: pagination.warnings
  };
}

function licenseReport(assetRecords, theme) {
  return {
    version: "2.0.0",
    status: "reported",
    notice: "NOTICE",
    theme: {
      id: theme.id,
      manifest: theme.paths.manifest,
      notice: theme.paths.notice,
      fingerprints: theme.fingerprints ?? themeFingerprints(theme)
    },
    assets: assetRecords.map((asset) => ({
      id: asset.id,
      path: asset.outputPath,
      sha256: asset.sha256,
      rights: structuredClone(asset.rights),
      ...(asset.sourceRef ? { sourceRef: asset.sourceRef } : {})
    }))
  };
}

async function combinedNotice(assetNotice, theme) {
  const themeNotice = await readFile(join(skillRoot, theme.paths.notice), "utf8");
  return `${assetNotice.trimEnd()}\n\nTheme: ${theme.id}\nTheme manifest: ${theme.paths.manifest}\nTheme notice: ${theme.paths.notice}\n${themeNotice.trimEnd()}\n`;
}

function reviewAndProvenance(plan) {
  const provenance = buildProvenanceRecord({
    inputPlan: plan,
    designIntent: plan.designIntent,
    review: plan.review,
    assetLedger: plan.assets,
    renderer: plan.designIntent.lock.rendererVersion
  });
  return {
    provenance,
    review: {
      version: "2.0.0",
      status: provenance.review.status,
      hashes: provenance.hashes,
      approvals: provenance.review.approvals,
      blockers: provenance.review.blockers,
      invalidations: provenance.review.invalidations
    }
  };
}

async function extensionRecord(outputDir, plan, review) {
  const paths = {
    sourcePlan: "presentation-plan.source.json",
    canonicalPlan: "presentation-plan.json",
    designIntent: "design-intent.json",
    contentBudget: "content-budget-report.json",
    narrative: "narrative-report.json",
    review: "review-report.json",
    assetLedger: "asset-ledger.json",
    license: "license-report.json",
    provenance: "provenance.json",
    designProfile: "design-profile.json",
    visualScorecard: "visual-scorecard.json",
    composition: "composition-report.json",
    slideIR: "slide-ir.json",
    writing: "writing-report.json",
    notice: "NOTICE"
  };
  const reports = {};
  for (const [name, path] of Object.entries(paths)) {
    reports[name] = { path, sha256: await sha256File(join(outputDir, path)) };
  }
  return {
    version: "2.0.0",
    runtime: await buildRuntimeProvenance(),
    plan: {
      version: plan.version,
      canonicalInputSha256: canonicalPlanInputSha256(plan),
      reviewStatus: review.status
    },
    reports
  };
}

function sourceIndex(plan) {
  return {
    version: "1.0.0",
    policy: {
      providedIsNotVerified: true,
      uncertaintyLabels: STATUS_LABELS,
      fabricatedFactsAllowed: false
    },
    assumptions: plan.assumptions,
    sources: plan.sources,
    mappings: plan.slides.map((slide) => ({
      slideId: slide.id,
      sourceRefs: slide.sourceRefs
    }))
  };
}

function deckManifest(plan, assetRecords, repairLevel) {
  return {
    version: "1.0.0",
    generator: { skill: "text-to-html", version: "1.0.0", deterministic: true },
    deck: plan.deck,
    positioning: plan.positioning,
    narrative: plan.narrative,
    repairLevel,
    slides: plan.slides.map((slide) => ({
      id: slide.id,
      order: slide.order,
      type: slide.type,
      title: slide.title,
      coreMessage: slide.coreMessage,
      sourceRefs: slide.sourceRefs,
      notes: slide.notes
    })),
    assets: assetRecords,
    files: {
      entrypoint: "index.html",
      designTokens: "design-tokens.json",
      notes: "speaker-notes.md",
      sources: "sources.json",
      qa: "qa-report.json",
      presentationPackage: "presentation-package.json"
    }
  };
}

function pendingPackage(plan, assetRecords, extension) {
  return {
    protocol: "pptx-creator.presentation-package",
    version: "1.0.0",
    kind: "html-presentation",
    producer: { skill: "text-to-html", version: "1.0.0" },
    entrypoint: "index.html",
    deck: {
      id: plan.deck.id,
      title: plan.deck.title,
      language: plan.deck.language,
      size: plan.deck.size,
      slides: plan.slides.map((slide) => ({
        id: slide.id,
        order: slide.order,
        title: slide.title,
        coreMessage: slide.coreMessage,
        notes: slide.notes,
        sourceRefs: slide.sourceRefs,
        components: []
      }))
    },
    designTokens: "design-tokens.json",
    assets: assetRecords.map((asset) => ({
      id: asset.id,
      path: asset.outputPath,
      mime: asset.mime,
      sha256: asset.sha256,
      rights: asset.rights.status,
      ...(asset.sourceRef ? { sourceRef: asset.sourceRef } : {})
    })),
    sources: plan.sources.map((source) => ({
      id: source.id,
      kind: source.kind,
      label: source.label,
      ...(source.locator ? { locator: source.locator } : {}),
      ...(source.sha256 ? { sha256: source.sha256 } : {}),
      factStatus: source.factStatus
    })),
    validation: { status: "pending", reports: ["qa-report.json"] },
    degradations: [],
    compatibility: {
      minReaderVersion: "1.0.0",
      features: [
        "html-offline",
        "keyboard-navigation",
        "print-css",
        "speaker-notes",
        "source-traceability",
        "browser-geometry",
        "text-to-html-plan-v2",
        "asset-provenance",
        "review-hash-binding",
        "visual-scorecard"
      ]
    },
    extensions: {
      [TEXT_TO_HTML_EXTENSION]: extension
    }
  };
}

export async function buildDeck(plan, planPath, outputDir, options = {}) {
  const resolvedOutput = assertSafeOutputDir(outputDir);
  const planDirectory = dirname(resolve(planPath));
  await validatePlan(plan, { planDirectory, allowUnreviewed: options.allowUnreviewed === true });
  const renderPlan = compilePlanForRender(plan);
  await mkdir(join(resolvedOutput, "assets"), { recursive: true });
  await mkdir(join(resolvedOutput, "qa"), { recursive: true });

  const theme = planTheme(plan);
  const tokens = materializeThemeTokens(theme, plan.designIntent.tokenOverrides);
  const localized = await localizeAssets({
    assets: plan.assets,
    sourceRoot: planDirectory,
    outputDir: resolvedOutput,
    networkPolicy: plan.brief.networkPolicy,
    fetchAsset: options.fetchAsset
  });
  const assetRecords = localized.assetRecords;
  const doc = planToIR(plan, renderPlan, theme, tokens, assetRecords);
  const policy = renderPlan.design.policy;
  const layouts = renderPlan.slides.map(({ type, composition }) => ({ type, composition, goal: renderPlan.positioning.goal }));
  const documentFor = (choices, selected = doc) => htmlDocument(selected, layouts, buildLayoutVariantPlan(renderPlan.slides, policy, choices), policy, options.repairLevel ?? 0);
  const narrativeDiagnostics = analyzeNarrative(plan);
  const paginationDiagnostics = analyzePagination(plan);
  const contentBudget = contentBudgetReport(paginationDiagnostics);
  const reviewArtifacts = reviewAndProvenance(plan);
  validateDesignIntent(plan.designIntent);
  validateReviewReport(reviewArtifacts.review);
  validateProvenanceRecord(reviewArtifacts.provenance);
  const pendingScorecard = buildVisualScorecard({
    qa: { status: "pending", findings: [], viewports: [] },
    narrative: narrativeDiagnostics,
    pagination: contentBudget,
    provenance: reviewArtifacts.provenance
  });
  validateVisualScorecard(pendingScorecard);
  await copyFile(join(skillRoot, "assets", "deck.css"), join(resolvedOutput, "assets", "deck.css"));
  await copyFile(join(skillRoot, "assets", "deck.js"), join(resolvedOutput, "assets", "deck.js"));
  await writeFile(join(resolvedOutput, "assets", "design-tokens.css"), compileTokenCss(tokens, doc), "utf8");
  const composition = options.measureComposition
    ? await selectMeasuredComposition({browser:options.browser, timeoutMs:options.timeoutMs, plan:renderPlan, outputDir:resolvedOutput, documentFor,
      measure: page => measureDocument(page, doc) })
    : {choices: {}, report:{version:"1.0.0",kind:"measured-composition",status:"not-run",aestheticAssessment:"not-performed",slides:[]}};
  const finalDoc = composition.doc ?? doc;
  const writing = writingReport(finalDoc);
  await writeJson(join(resolvedOutput, "writing-report.json"), writing);
  if (doc.authored && writing.blocked && !options.allowUnreviewed) {
    const issues = writing.issues.filter(i => i.severity === "ERROR" || i.severity === "REVIEW");
    fail("E_WRITING_STYLE", `${issues.length} writing issue(s) need revision or evidence before delivery`, {
      path: "writing-report.json", details: { issues }
    });
  }
  await writeJson(join(resolvedOutput, "slide-ir.json"), finalDoc.ir);
  await writeJson(join(resolvedOutput, "composition-report.json"), composition.report);
  await writeFile(join(resolvedOutput, "index.html"), documentFor(composition.choices, finalDoc), "utf8");
  await writeFile(join(resolvedOutput, "speaker-notes.md"), renderSpeakerNotes(renderPlan, doc.authored), "utf8");
  await copyFile(resolve(planPath), join(resolvedOutput, "presentation-plan.source.json"));
  await writeJson(join(resolvedOutput, "presentation-plan.json"), plan);
  await writeJson(join(resolvedOutput, "design-tokens.json"), tokens);
  await writeJson(join(resolvedOutput, "sources.json"), sourceIndex(renderPlan));
  await writeJson(join(resolvedOutput, "deck-manifest.json"), deckManifest(renderPlan, assetRecords, options.repairLevel ?? 0));
  await writeJson(join(resolvedOutput, "design-intent.json"), plan.designIntent);
  await writeJson(join(resolvedOutput, "design-profile.json"), renderPlan.design.policy);
  await writeJson(join(resolvedOutput, "content-budget-report.json"), contentBudget);
  await writeJson(join(resolvedOutput, "narrative-report.json"), narrativeDiagnostics);
  await writeJson(join(resolvedOutput, "review-report.json"), reviewArtifacts.review);
  await writeJson(join(resolvedOutput, "asset-ledger.json"), { version: "2.0.0", assets: localized.provenanceLedger });
  await writeJson(join(resolvedOutput, "license-report.json"), licenseReport(assetRecords, theme));
  await writeJson(join(resolvedOutput, "provenance.json"), reviewArtifacts.provenance);
  await writeJson(join(resolvedOutput, "visual-scorecard.json"), pendingScorecard);
  await writeFile(join(resolvedOutput, "NOTICE"), await combinedNotice(localized.notice, theme), "utf8");
  const extension = await extensionRecord(resolvedOutput, plan, reviewArtifacts.review);
  await writeJson(join(resolvedOutput, "presentation-package.json"), pendingPackage(renderPlan, assetRecords, extension));
  await writeJson(join(resolvedOutput, "qa-report.json"), {
    version: "1.0.0",
    status: "pending",
    attempts: [],
    findings: [],
    message: "Browser quality gate has not run."
  });
  return {
    outputDir: resolvedOutput,
    indexPath: join(resolvedOutput, "index.html"),
    assetRecords,
    tokens,
    ir: finalDoc.ir,
    planVersion: plan.version
  };
}
