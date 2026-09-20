# Measured composition and truthful charts

> **Purpose:** Explain measured composition and chart semantics.
>
> **Trigger:** Use when selecting variants or evaluating chart fidelity.
>
> **Prereqs:** A valid reviewed Plan 2.0 and local Chromium.
>
> **Next:** [browser-quality-gate.md](browser-quality-gate.md)
>
> **Contract:** Measured geometry never certifies aesthetic preference.

The runtime retains Plan 2.0 and the optional presentation-package 1.0.0 protocol.

Quality and balanced pipeline runs measure up to six candidates per slide in local Chromium. Each candidate is a real render of an approved layout variant with normal or compact spacing. Hard browser findings take precedence over measured line breaks, near-alignment deviations and internal card whitespace; adjacent-page repetition breaks ties only. `composition-report.json` records every candidate, finding, selected ID and browser version. Spatial evidence includes text boxes/line counts, quadrant box occupancy and image share; it does not enforce a universal whitespace target. It is hash-bound in the Skill extension. Draft/build-only output explicitly records `not-run`. Unresolved candidates still go through the normal blocking QA gate.

Optional `slide.composition` fields:

```json
{"allowedVariants":["summary-flat","summary-stack"],"alignment":"start","mainRegion":"balanced"}
```

Variant IDs must belong to the slide archetype. `alignment` accepts `start` or `center` for the header. `mainRegion` accepts `balanced`, `visual` or `text` for image/caption allocation. The `image-wide` evidence-image variant puts a full-width image above a shallow caption, without equal-height cards. Existing asset focal points still control image cropping. Optional `designIntent.renderControls` contains boolean `shadows`, `decoration`, and `imagePriority`. Recompute design/review locks after changing approved inputs. Free-text techniques are still Host advice; motion fields describe static delivery and do not produce animation.

The repair order is measured variant selection, spacing, line-height, then the final bounded font-size repair. No fact deletion, summarization, or unapproved continuation is performed. The scorecard remains a rule-compliance diagnostic, not an aesthetic percentage. Aesthetic preference requires independent blind review.

Charts render offline static SVG for horizontalBar, groupedBar, stackedBar, kpiGroup, sparkline, line and area. The native chart marker contains the same categories, series, values, palette, font and numeric axis domain. Grouped/stacked charts require identical series keys. The domain includes zero; negative stacks accumulate separately; all-zero data receives a nondegenerate domain. Long labels remain complete and visible-overflow failures return to the Host instead of truncating labels. kpiGroup/sparkline retain geometric editability; native chart kinds retain workbook semantics downstream. A successful build alone does not certify that browser and Office font rendering are identical.

The runtime does not claim the planned 20-pair / 70% independent aesthetic acceptance until real blind-review evidence is supplied.
