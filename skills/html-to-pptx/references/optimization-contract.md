# Content fidelity and target-software evidence

Use `--quality-profile replica-strict` for replica acceptance. Both whole-page and component normalized MAE limits are 12/255; strict SSIM remains 0.90 whole-page and 0.94 per selected component. Titles and ordinary body text, tables, charts and groups are selected automatically. A tiny incorrect title can therefore block a page with a high whole-page score. Default CLI behavior is retained.

`editable-report.json` keeps area-based `nativeObjectCoverage` and the older weighted canvas measure. Neither means “percent of source content editable.” The new `contentSemanticEditabilityCoverage` excludes the slide background, unowned decorative shapes and replaceable photos; no-content pages record `not-applicable`. Its evidence is a manifest estimate. Geometry-only charts are identified separately and weighted 0.6 for this content-semantic metric, so editable shapes do not masquerade as native workbook data. `source-content-audit.json` separately consumes an independent browser text inventory against emitted OOXML text, reporting non-whitespace Unicode character retention and source-to-target IDs/boxes. It also checks explicit semantic DOM objects, tables and images independently of the conversion manifest, traces emitted groups/objects or geometry, and binds the source HTML and PPTX hashes. Unannotated visual shapes still rely on browser coverage and pixel gates; the report states that scope. This prevents an omitted source paragraph from disappearing from the denominator. Chart text is delegated to the chart semantic audit. Group ownership prevents primitive expansion from multiplying source-object counts. Unmatched output text is reported for review; exact duplicate source text and missing speaker notes block strict acceptance. Pure graphics pages have no fabricated text denominator. Manifest object counts and independent DOM owner counts are reported separately.

Native table auditing checks native identity, cell count, per-cell text and merged-cell topology, and records emitted row heights. Native chart auditing validates caches, category/series order, finite numeric values, package relationships and embedded workbook cells referenced by the chart. Editing data in PowerPoint itself remains a distinct acceptance task. Speaker notes in `.speaker-notes` and `.presenter-notes` are preserved in addition to `data-notes`.

SVG M/L/H/V/C/Q/Z paths support bounded custom geometry and composed supported transforms. Unsupported arcs, shorthand commands, masks, filters and even-odd fills retain the existing vector/local fallback policy. Custom geometry is written with a structured XML operation, preserving shape identity; its command/control-point stream is independently checked. Whole-slide raster substitution remains forbidden.

The visual report identifies `tiled-grayscale-ssim` version 1.0.0, window 8, range 255. It must not be compared directly with the image Skill's Gaussian/color SSIM threshold.

For PowerPoint evidence on a Windows machine with locally installed PowerPoint:

```powershell
powershell -File scripts/export-powerpoint-evidence.ps1 -Pptx final.pptx -Output powerpoint-export
```

Import it offline with:

```bash
node scripts/verify-office-matrix.mjs --pptx final.pptx --source-dir source-pngs --render-dir powerpoint=powerpoint-export --output office-matrix.json
```

The export directory must contain `office-evidence.json` and exactly the recorded `slide-NNN.png` files. Evidence binds PPTX SHA-256, application version, export method, timestamp, font file names/digests, slide dimensions and PNG dimensions/digests. A missing application on the reviewing machine does not invalidate correctly bound external evidence. Missing/stale evidence remains `unverified`. Evidence records are supplied by the trusted local exporter, not cryptographic software attestation. The exporter is not a test that editing text/cells/chart values and saving/reopening succeeds: that field starts `not-performed`. LibreOffice preflight is never reported as PowerPoint validation.
