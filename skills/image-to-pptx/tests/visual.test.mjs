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

test("replica-golden calibration clears the unchanged 0.90 bbox IoU gate", { skip: !enabled, timeout: 180_000 }, async () => {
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
  assert.ok(qa.attemptsUsed > 0 && qa.attemptsUsed <= 3);
  assert.equal(qa.editability.level, 4);
  assert.equal(qa.editability.wholeSlideRasterCount, 0);
  assert.equal(qa.degradations.length, 1);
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
});
