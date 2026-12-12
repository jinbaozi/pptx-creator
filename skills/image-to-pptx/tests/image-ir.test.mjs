import { strict as assert } from "node:assert";
import test from "node:test";
import { snapshot } from "../scripts/core/ir/snapshot.mjs";
import { imageSnapshot } from "../scripts/parsers/image/slide-ir.mjs";
import { projectImage } from "../scripts/renderers/pptx/image.mjs";

const hash = "a".repeat(64);
const ink = { x: 40, y: 30, w: 60, h: 14 };
const source = {
  deck: { id: "image", title: "Result", size: { widthPx: 640, heightPx: 360 } },
  ocr: { engine: "tesseract" }, sources: [{ id: "src", path: "sources/1.png", sha256: hash }],
  slides: [{
    id: "s1", background: "#FFFFFF", sourceRef: "src",
    ownershipReport: { assets: [{
      objectId: "a", sourceRef: "src", asset: "assets/1.png", assetDigest: hash,
      mask: "reports/ownership/1.png", maskDigest: hash
    }] },
    objects: [
      { id: "t", type: "text", z: 0, text: "2026", pixelBox: ink, confidence: .98,
        polygon: [{ x: 40, y: 30 }, { x: 100, y: 30 }, { x: 100, y: 44 }, { x: 40, y: 44 }],
        recognitionPass: "region", languages: ["eng"], readingOrder: 1,
        style: { fontFamily: "Test", fontSizePt: 12, fontWeight: 400, color: "#202020",
          lineSpacingPt: 14.25, charSpacingPt: 0, align: "right", valign: "top" },
        fontSolver: { selected: { faceId: "f", faceDigest: hash } },
        renderBox: { x: 19.75, y: 27, w: 80, h: 20 } },
      { id: "a", type: "image", z: 1, reason: "low-confidence-ocr",
        sourceRef: "src", pixelBox: ink, asset: "assets/1.png" }
    ]
  }]
};
const fonts = { faces: [{ faceId: "f", pathDigest: hash, actualFamily: "Test", os2WeightClass: 400,
  postscriptName: "Test-Regular", faceIndex: 0 }] };

test("image IR preserves ink, anchor and Office bearing and projects new content from the snapshot", () => {
  const { ir, sha256 } = imageSnapshot(source, fonts);
  const [text, image] = ir.slides[0].nodes;
  assert.equal(ir.phase, "resolved");
  assert.ok(Object.isFrozen(text));
  assert.deepEqual(text.evidence.observedBox, ink);
  assert.equal(text.placement.box.x, 20);
  assert.equal(text.transform.matrix[4], -0.25);
  assert.equal(image.output.fallback.reason, "uncertain-ocr");
  assert.equal(ir.assets[image.output.fallback.maskRef].path, "reports/ownership/1.png");
  const changed = structuredClone(ir);
  changed.slides[0].nodes[0].content.paragraphs[0].runs[0].text = "42";
  const projected = projectImage(snapshot(changed), source).slides[0].objects[0];
  assert.equal(projected.text, "42");
  assert.deepEqual(projected.renderBox, source.slides[0].objects[0].renderBox);
  assert.deepEqual(projected.style, source.slides[0].objects[0].style);
  const next = imageSnapshot(source, fonts, { revision: 1, parentSha256: sha256 });
  assert.equal(next.ir.meta.parentSha256, sha256);
  assert.notEqual(next.sha256, sha256);
});

test("image IR rejects stale face and asset ownership, whole slide raster and stale anchors", () => {
  const fixture = structuredClone(source);
  const [text, image] = fixture.slides[0].objects;
  text.fontSolver.selected.faceDigest = "b".repeat(64);
  assert.throws(() => imageSnapshot(fixture, fonts), /font digest/);
  text.fontSolver.selected.faceDigest = hash;
  image.pixelBox = { x: 0, y: 0, w: 640, h: 360 };
  assert.throws(() => imageSnapshot(fixture, fonts), /whole slide/);
  image.asset = "../outside.png";
  assert.throws(() => imageSnapshot(fixture, fonts), /asset ownership/);
  const { ir } = imageSnapshot(source, fonts);
  const invalid = structuredClone(ir);
  invalid.slides[0].nodes[0].placement.box.x -= 1;
  assert.throws(() => snapshot(invalid), /anchor/);
});
