# Visual design and layout selection

> **Purpose:** Turn a Host-approved visual direction into safe, readable layout choices within the Plan 2.0 contract.
>
> **Trigger:** Use while defining `designIntent`, selecting layout archetypes, or resolving a visual QA finding that does not change meaning.
>
> **Prereqs:** A reviewed brief, slide-level semantic intent, available local assets, and the theme/token choices named in the plan.
>
> **Next:** [browser-quality-gate.md](browser-quality-gate.md)
>
> **Contract:** The Host locks visual intent in the plan; deterministic rendering applies only supported archetypes and bounded token overrides.

## Contents

- Design tokens
- Visual translation
- Responsibility boundary
- Layout invariants
- Density and type floors
- Connectors and media

## Design tokens

Keep fonts, type scale, colors, spacing, radius, shadow, and grid in `design-tokens.json`. Start from `assets/design-tokens.default.json`; override only tokens supported by the plan contract. Use at most two font families. Keep body/background contrast at 4.5:1 and large text at 3:1 or higher.

## Visual translation

Choose the visual container that best exposes the message:

- one number → `metrics`;
- trend → a supplied local chart image or a clearly structured timeline until a native chart contract exists;
- category comparison → `comparison`;
- composition → explicit grouped metrics or supplied chart evidence;
- ordered steps → `process`;
- evolution → `timeline`;
- abstract concept → `statement`, `bullets`, or a supplied local diagram;
- atmosphere → `image`;
- definition or quotation → `quote`.

Do not add decorative icons, gradients, shadows, or diagrams that do not strengthen the conclusion. Do not invent chart values. A visual recommendation may remain Host-authored when deterministic rendering cannot express it safely.

### Applying a presentation reference

Inspect a title slide, a comparison and a dense evidence slide from the supplied
HTML or PowerPoint template. Record the master’s title/body families (including East
Asian fonts), left and right guides, heading-to-body scale, and the use of the
theme accent. Match those observations to the existing theme tokens and approved
variants. Compare at the actual 16:9 canvas size before locking the plan.

For a comparison, align the two column headings on one baseline and reserve a
single accent rule for the emphasized side. For a metric sequence, align the
numerals and labels across columns. For an image-led argument, give the image
the largest area and keep its source and caption adjacent. Review the slide
at thumbnail size to check which element the reader sees first, then at full
size to check line breaks and contrast. These checks adapt the hierarchy and
restraint guidance from [Taste Skill](https://github.com/Leonxlnx/taste-skill)
and [Impeccable](https://github.com/pbakaus/impeccable).

The 30-deck reference collection offers 120 example slides. Use these four
directions when selecting a theme:

| Reference direction | Theme | Layout decision |
|---|---|---|
| 05 Consulting / 22 Dense consulting | restrained-business | Put the conclusion above a rule. Align its supporting evidence below. |
| 03 Grid / 12 Swiss | swiss-data | Align large figures and compare values along one baseline with square edges. |
| 11 Magazine / 23 Data journalism | editorial-magazine | Pair a display headline with small folio metadata and a ruled source area. |
| 24 Dark product | dark-technical | Separate the panel from the canvas by luminance. Keep one accent on the comparison. |

### A–M PowerPoint references

Use `node scripts/scaffold-plan.mjs notes.md draft-plan.json --template G` to
apply a reference at draft creation. The plan stores the template letter,
base theme, explicit token overrides and source style name before locking the
design. Inspect the draft with the usual plan and browser checks. The supplied
13-slide decks inform the typography, palette and selected layout details.
The input text determines the slide content and pagination.

| Choice | Direction | Choice | Direction |
|---|---|---|---|
| A | Swiss Ledger | H | Emerald Deco |
| B | Midnight Editorial | I | Neo-Brutalist Pop |
| C | Marigold Color Field | J | Ink and Vermilion |
| D | Government Briefing | K | Blueprint Paper |
| E | Academic Presentation | L | Graphite Rail |
| F | Terracotta Atelier | M | Docs Indigo |
| G | Terminal Grid | | |

The source theme's major and minor Latin typefaces lead each font stack;
local CJK and generic fallbacks follow. On light pages with a bright yellow
or orange accent, labels use a darker theme color for contrast.

## Responsibility boundary

The Host selects the visual proposition, reference signals, theme, imagery strategy, and permitted techniques based on the actual brief and evidence. The renderer does not infer a brand, source, chart value, or design rationale; it only realizes the locked plan with supported layouts and bounded repairs.

## Layout invariants

- Use one `.pptx-slide` per 1280×720 canvas.
- Preserve one stable margin/grid system and a footer-safe band.
- Prefer flex/grid; reserve absolute positioning for the canvas, bounded decorations, and connector SVG.
- Keep images proportional with `object-fit: contain|cover` and explicit focal position.
- Give each major editable element `data-pptx-id`, `data-pptx-kind`, `data-type-tier`, and `data-qa-region`.
- Mark the single semantic content root with `data-qa-content-root` and the footer safe band with `data-qa-footer`.
- Mark top-level collision modules with `data-qa-box`.
- Use only local relative resources.
- Keep notes in hidden `<aside class="speaker-notes">`.

Mobile is a scaled reading surface, not a content reorder. It must preserve slide order, avoid horizontal scrolling, and keep navigation operable. Print displays every slide at the canonical size with controls and notes hidden.

## Density and type floors

The bounded repair levels never cross:

- display/hero text: 38px;
- slide title: 38px (about 28.5pt);
- card/section title: 24px (18pt);
- body/list: 22px (about 16.5pt);
- label: 15px;
- source: 12px (9pt).

When these floors cannot fit, return to the Host: shorten, split, change the visual form, or move secondary detail to notes.

Titles use strict CJK line breaking and may use supported balanced wrapping. Browser QA measures actual rendered line boxes and blocks a title above its declared two-line maximum. A very short final title line remains a visual warning for Host judgment rather than an automatic content rewrite.

Layout variants declare a real `data-layout-silhouette`. Process, timeline, and comparison slides use deterministic finite candidate scoring based on their reviewed slot counts and adjacent silhouettes. The selector never changes content and does not perform a global optimization pass.

## Connectors and media

Process connectors are SVG paths with source and target IDs. Runtime code anchors each path from the source right edge to the target left edge after layout. QA checks endpoint attachment, direction, marker presence, and crossing of unrelated modules.

Every image must load, have natural dimensions, include non-empty alt text, and use `contain` or `cover`. `fill` stretching is rejected. A full-slide bitmap is not generated by this Skill.
