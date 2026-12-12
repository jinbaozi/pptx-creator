import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "../scripts/image-to-pptx.mjs";
import { validateOutput } from "../scripts/validate_output.mjs";

const enabled = process.env.IMAGE_TO_PPTX_VISUAL === "1";
const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

test("replica-golden passes on the first render and confines every bitmap to the photo", { skip: !enabled, timeout: 180_000 }, async () => {
  const output = await mkdtemp(join(tmpdir(), "image-to-pptx-golden-test-"));
  const result = await build({
    output,
    title: "Replica golden calibration",
    langs: "eng",
    ocrThreshold: 0.70,
    maxRepairs: 3,
    htmlPackage: true,
    inputs: [join(root, "examples", "complex", "slide-01-replica-golden.png")]
  });
  const qa = JSON.parse(await readFile(result.qaReport, "utf8"));
  assert.equal(qa.status, "passed");
  assert.ok(qa.visual.aggregate.bboxIou >= 0.90);
  assert.ok(qa.visual.aggregate.ssim >= 0.94);
  assert.equal(qa.attemptsUsed, 0);
  assert.equal(qa.visual.aggregate.ocrCer, 0);
  assert.equal(qa.visual.aggregate.nativeHighConfidenceTextRecall, 1);
  assert.equal(qa.repairHistory.length, 1);
  assert.equal(qa.editability.level, 4);
  assert.equal(qa.editability.wholeSlideRasterCount, 0);
  // The editable ellipse separates two image masks. The uncertain OCR
  // fragment stays explicitly labelled inside the same photograph.
  const scene = JSON.parse(await readFile(join(output, "analysis.json"), "utf8")).slides[0];
  const fragments = scene.objects.filter(o => o.type === "image");
  assert.deepEqual(qa.degradations.map(d => d.componentId), fragments.map(o => o.id));
  assert.deepEqual(fragments.map(o => o.reason), [
    "claimed-pixel-residual", "claimed-pixel-residual", "low-confidence-ocr"
  ]);
  const photo = { x: 780, y: 200, w: 436, h: 230 };
  assert.deepEqual(fragments[0].pixelBox, photo);
  for (const { pixelBox: b } of fragments) {
    assert.ok(b.x >= photo.x && b.y >= photo.y && b.x + b.w <= photo.x + photo.w && b.y + b.h <= photo.y + photo.h);
  }
  assert.ok(scene.objects.some(o => o.type === "shape" && o.shape === "ellipse"));
  assert.ok(qa.editability.nativeObjectCount >= 17);
  assert.equal((await validateOutput(output)).deliveryStatus, "passed");
  const qaPath = result.qaReport;
  const originalQa = await readFile(qaPath, "utf8");
  const tamperedQa = JSON.parse(originalQa);
  tamperedQa.repairHistory.at(-1).candidateRef.sha256 = "f".repeat(64);
  await writeFile(qaPath, JSON.stringify(tamperedQa));
  await assert.rejects(validateOutput(output), (error) => error.code === "E_REPAIR_HISTORY");
  await writeFile(qaPath, originalQa);
  const analysisPath = join(output, "analysis.json");
  const originalAnalysis = await readFile(analysisPath, "utf8");
  const unknownAnalysis = JSON.parse(originalAnalysis);
  unknownAnalysis.slides[0].unexpectedSceneField = true;
  await writeFile(analysisPath, JSON.stringify(unknownAnalysis));
  await assert.rejects(validateOutput(output), (error) => error.code === "E_SCHEMA");
  await writeFile(analysisPath, originalAnalysis);
  await writeFile(join(output, "preview", "slide-1.png"), Buffer.from("tampered-preview"));
  await assert.rejects(validateOutput(output), (error) => error.code === "E_CONTRACT");
});

test("two ordered images become one two-slide native-first PPTX", { skip: !enabled, timeout: 180_000 }, async () => {
  const output = await mkdtemp(join(tmpdir(), "image-to-pptx-multi-test-"));
  const result = await build({
    output,
    title: "Two-page reconstruction",
    langs: "eng",
    ocrThreshold: 0.70,
    maxRepairs: 3,
    htmlPackage: true,
    inputs: [
      join(root, "examples", "complex", "slide-01-replica-golden.png"),
      join(root, "examples", "complex", "slide-02-chart.png")
    ]
  });
  const qa = JSON.parse(await readFile(result.qaReport, "utf8"));
  assert.equal(qa.slideCount, 2);
  assert.equal(qa.status, "passed");
  assert.ok(qa.visual.aggregate.bboxIou >= 0.90);
  assert.ok(qa.editability.nativeObjectCount > 20);
  const validated = await validateOutput(output);
  assert.equal(validated.slideCount, 2);
  assert.equal(validated.protocol.version, "1.0.0");
  const path = join(output, "slide-ir.json");
  const source = await readFile(path, "utf8");
  const snapshot = JSON.parse(source);
  assert.equal(snapshot.slides.length, 2);
  assert.equal(snapshot.meta.revision, qa.attemptsUsed);
  snapshot.meta.title += " (changed)";
  await writeFile(path, JSON.stringify(snapshot));
  try {
    await assert.rejects(validateOutput(output), error => error.code === "E_CONTRACT");
  } finally {
    await writeFile(path, source);
  }
});

test("a displaced title requires a real measured repair with a complete parent chain", { skip: !enabled, timeout: 240_000 }, async () => {
  const output = await mkdtemp(join(tmpdir(), "image-to-pptx-repair-test-"));
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  await promisify(execFile)(process.execPath, [
    "scripts/image-to-pptx.mjs", "build", "--output", output, "examples/minimal/input.png"
  ], {
    cwd: root,
    env: { ...process.env, IMAGE_TO_PPTX_PYTHON: join(root, "tests", "fixtures", "shift_first_title.py") }
  });
  const load = async name => JSON.parse(await readFile(join(output, name), "utf8"));
  const qa = await load("qa-report.json");
  const first = await load("reports/attempt-0/visual-report.json");
  assert.ok(first.aggregate.bboxIou < 0.90);
  assert.equal(qa.status, "passed");
  assert.ok(qa.attemptsUsed > 0 && qa.attemptsUsed <= 3);
  assert.ok(qa.visual.aggregate.bboxIou >= 0.90);
  assert.ok(qa.visual.aggregate.ssim >= 0.94);
  assert.equal(qa.repairHistory.length, qa.attemptsUsed + 1);
  const selected = await load("slide-ir.json");
  assert.match(selected.meta.parentSha256, /^[a-f0-9]{64}$/);
  assert.equal(selected.meta.revision, qa.attemptsUsed);
  assert.equal((await validateOutput(output)).deliveryStatus, "passed");
});
