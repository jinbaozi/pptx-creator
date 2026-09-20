# Offline recognition, corrections and fidelity evidence

Tesseract remains the default. Optional providers are explicit and never download models during inference. Prepare Python packages and licensed model resources before disconnecting. The standard package does not bundle or claim a license for third-party model weights.

```bash
python3 -m pip install -r requirements-rapidocr.txt
python3 scripts/prepare_rapidocr_resources.py ./models
node scripts/image-to-pptx.mjs build --ocr-provider rapidocr-onnxruntime --model-manifest ./models/models.json --langs chi_sim+eng --output ./output slide.png
```

RapidOCR uses the stable `rapidocr-onnxruntime==1.4.4` adapter, CPU ONNX inference, and four mandatory resource IDs: `detection`, `classification`, `recognition`, `dictionary`. The model manifest follows `schemas/model-resources.schema.json`. Every resource declares a relative path, SHA-256, original source, version and license. Unsupported requested languages, missing files, wrong hashes and path escapes fail before model initialization. The preparation command copies only the fixed model bytes already installed with the 1.4.4 wheel, verifies the bundled profile hashes, and extracts the recognition dictionary from its bound ONNX metadata; it makes no downloads. The profile and third-party provenance are in `rapidocr-1.4.4-models.json`. Inference uses a complete local configuration, CPU only, one intra/inter-op thread and disabled ONNX telemetry. Blank dictionary entries are rejected because they shift token indices. Raw provider confidence is kept provider-local; it is not calibrated or averaged with Tesseract. Tesseract remains a dependency of independent roundtrip measurement/OSD even when RapidOCR performs source recognition.

Optional structure analysis:

```bash
python3 -m pip install -r requirements-layout.txt
node scripts/image-to-pptx.mjs build --layout-model-manifest ./structure/models.json --langs chi_sim+eng --output ./output slide.png
```

The manifest provider is `pp-structure-v3`. Resource `pipeline-config` is a local PaddleX YAML configuration; every configured model must have a local `model_dir`, and every file beneath it must have a manifest hash. Unspecified model directories are rejected. The adapter stores source-bound region, reading-order and table-cell topology candidates, checks bounds/spans/text ownership, and binds table candidates into the existing component-candidate/region planning flow. They remain `inferred` and `nativeEligible:false`: model text is not silently approved as source truth or substituted for independent OCR. Actual model compatibility, complex merged-table reconstruction and default-provider promotion require real model/corpus validation. This adapter is an experimental opt-in, not a completed real-page quality claim.

Use `--corrections ./corrections.json` with `schemas/corrections.schema.json` for reviewed text, boxes, font families and reading-order corrections. Every entry binds the original input SHA-256, exact object ID, expected previous text, reviewer and reason. Stale IDs/text/hashes and invalid bounds fail. Changes apply before ownership, rebuilding, font solving and QA; raw OCR confidence is not manufactured. Font changes must explicitly cover every member of the affected shared typography tier with the same installed Fontconfig family. Explicit reviewed families enter the bounded candidate list before generic preferences; more than six reviewed families or unavailable families fail. Low-confidence source text can remain a crop despite a transcription correction. Correct the source analysis and rerun; never edit a final QA report.

Font identity includes file digest and collection face index. Fontconfig, fontTools and Pillow use that same index. The analyzer recognizes every input once, then uses those actual strings (plus reviewed replacement text) to select a shared bounded inventory before reconstruction. Candidate families prefer required glyph coverage, not font file counts. Fontconfig generic families and the installed Arial-compatible family supply a stable style prior on ties; this is a heuristic, not font identification from pixels. Required glyph checks still filter actual fitting candidates. Named variable instances are excluded until explicit axis support exists; default variable axes are used. Zero-spacing masks shape whole text runs. Joining scripts require Pillow RAQM/HarfBuzz and use zero-spacing candidates. The inventory records the actual shaping capability; this is not a guarantee of Office typography.

`reports/raster-coverage.json` separates each page's bounding-box union and alpha union, with per-asset edge alpha counts. Alpha coverage is diagnostic and does not relax the bounding-box raster budget. The 65% budget is also enforced per page, so sparse pages cannot subsidize a nearly rasterized page.

Source/roundtrip OCR agreement is a consistency check, not independent proof of correct transcription. Human ground truth, critical-number correctness, real failure rates and PowerPoint editing evidence are separate acceptance dimensions. The current synthetic corpus is not a substitute for 60 licensed real pages. Font lineage is checked before each repair candidate renders. Existing font-size/spacing calibration that mutates style without refreshing measured evidence is rejected; this work does not certify that calibration path as repaired. No default OCR switch is authorized by adapter unit tests alone.


For an independent source OCR comparison, run:

```bash
python3 scripts/compare_ocr.py slide.png --model-manifest ./models/models.json --langs chi_sim+eng --output ./ocr-comparison.json
```

The report binds the image and model resources, retains each engine's confidence separately, matches regions geometrically, and flags text/critical-number conflicts and unmatched secondary regions. Whitespace normalization preserves word boundaries. It does not choose truth, infer reading order from string agreement, mutate QA, or automatically replace source text. Review conflicts using the original and, if necessary, submit source-bound corrections. Actual real-page CER acceptance remains separate.

Model provisioning follows the pinned [RapidOCR 1.4.4 repository](https://github.com/RapidAI/RapidOCR/tree/v1.4.4) and its Apache-2.0 declaration; that repository attributes OCR model copyright to Baidu. Runtime APIs for this adapter are pinned to that release, not the newer `rapidocr` package's API.

PowerPoint export/import is also available from this Skill alone. On Windows, use `scripts/export-powerpoint-evidence.ps1` with the exact generated PPTX. Back on the offline verification machine, run `node scripts/verify_powerpoint.mjs ./output ./powerpoint-export ./powerpoint-review`. This validates the package lineage, exact PPTX/page/font hashes and page dimensions, then applies the unchanged image visual gates to actual Office-exported pages. The separate report never edits original QA or converts a failed candidate into a published final. Edit/save/reopen acceptance is still `not-performed` until independently exercised in PowerPoint.


`verification-state.json` is indexed with the run artifacts and separates visual consistency, independent content correctness, semantic editability and PowerPoint status. Source/roundtrip OCR agreement never promotes independent correctness to `passed`. Target evidence remains a separate imported report.
