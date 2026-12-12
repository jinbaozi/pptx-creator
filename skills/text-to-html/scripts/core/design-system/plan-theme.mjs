import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { compileDesign, designIds } from "./compile.mjs";
import { freeze } from "../ir/value.mjs";

const sha = url => createHash("sha256").update(readFileSync(url)).digest("hex");
const manifest = "scripts/core/design-system/themes.json";
const catalogSha256 = sha(new URL("./themes.json", import.meta.url));
const noticeSha256 = sha(new URL("../../../LICENSE", import.meta.url));

export const registryRenderer = "text-to-html@2.0.0-registry";
export const irRenderer = "text-to-html@2.0.0-slide-ir";

// Existing approvals hash the renderer version. New plans and style changes require a new lock.
export function rendererFor(plan) {
  const intent = plan.designIntent;
  return intent.lock?.rendererVersion === registryRenderer && !intent.writing_style &&
    !plan.slides?.some(s => s.writing_style) && !["keynote-black", "hardware-bento"].includes(intent.themeId)
    ? registryRenderer : irRenderer;
}

export function compiledTheme(id) {
  if (!designIds.includes(id)) return;
  const design = compileDesign(id);
  const { theme: { styles, colors, radii }, canvas: { grid } } = design;
  const stack = role => styles[role].families.map(name => name.includes(" ") ? '"' + name + '"' : name).join(", ");
  const type = Object.fromEntries(Object.entries(styles).map(([key, style]) => [key, style.sizePx]));
  // The Plan token contract bounds display text to 96 CSS px on a 1280 px canvas.
  type.display = Math.min(96, type.display);
  type.source = 16;
  return freeze({
    id, design, paths: { manifest, notice: "LICENSE" },
    fingerprints: { catalogSha256, noticeSha256, designSha256: design.theme.lockSha256 },
    tokens: {
      version: "1.0.0", canvas: { width: 1280, height: 720, aspectRatio: "16:9" },
      fonts: { display: stack("display"), body: stack("body") },
      colors: { background: colors.background, surface: colors.surface, text: colors.ink, muted: colors.muted,
        primary: colors.primary, primarySoft: colors.surface, accent: colors.secondary, positive: colors.success, border: colors.muted },
      type, space: { canvasX: grid.margin.left, canvasY: grid.margin.top, gap: grid.gap, small: grid.baseline },
      radius: { card: radii.panel, pill: 12 }, shadow: { card: "none" }
    }
  });
}
