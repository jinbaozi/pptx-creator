import { readFileSync } from "node:fs";
import { digest, freeze, requireIR } from "../ir/value.mjs";
import { gridBox } from "../ir/geometry.mjs";
import { contrastRatio } from "./contrast.mjs";

const { themes, roles, version } = JSON.parse(readFileSync(new URL("./themes.json", import.meta.url), "utf8"));
export const designIds = Object.freeze(Object.keys(themes));
const steps = { label: -1, body: 0, section: 1, title: 3, display: 5 };
const sans = ["Noto Sans CJK SC", "Source Han Sans SC", "PingFang SC", "Microsoft YaHei"];
const serif = ["Noto Serif CJK SC", "Source Han Serif SC", "Songti SC", "SimSun"];
const compiled = new Map();

// Authored drafts only. Keep the separately approved Plan 2.0 registry and locks intact.
export function compileDesign(id) {
  if (compiled.has(id)) return compiled.get(id);
  requireIR(designIds.includes(id), "unknown design", "/theme/id");
  const spec = themes[id];
  const { palette, marginXY: [x, y], gap, columns, baseline, base, ratio, radius } = spec;
  const grid = { columns, gap, baseline, margin: { left: x, right: x, top: y, bottom: y } };
  const canvas = { width: 1280, height: 720, unit: "px", grid };
  gridBox(canvas);
  const colors = Object.fromEntries(roles.map((role, index) => [role, palette[index]]));
  const contrast = palette.slice(0, 2).flatMap(bg => palette.slice(2).map(fg => contrastRatio(bg, fg)));
  requireIR(palette.length === roles.length && contrast.every(r => r >= 4.5), "contrast", "/theme/colors");
  const styles = {}, lineHeights = {};
  for (const [role, exponent] of Object.entries(steps)) {
    const heading = exponent > 0;
    const magazine = id === "editorial-magazine" && heading;
    const families = magazine ? [...serif, "Georgia", "Liberation Serif", "serif"]
      : [id === "editorial-magazine" ? "Inter" : spec.display, ...sans, "Arial", "Liberation Sans", "sans-serif"];
    const sizePx = Math.max(16, Math.round(2 * base * ratio ** exponent) / 2);
    const index = heading ? 0 : 1;
    lineHeights[role] = Math.ceil(sizePx * spec.leading[index]);
    styles[role] = {
      families, sizePx, weight: heading ? 600 : 400, color: { token: role === "label" ? "muted" : "ink" },
      letterSpacingPx: sizePx * spec.trackingEm[index], features: ["tnum"]
    };
  }
  const theme = { id, colors, styles, spaces: { gap, baseline }, radii: { panel: radius }, fontScale: ratio };
  theme.lockSha256 = digest({ version, canvas, theme, lineHeights });
  const result = freeze({ version, canvas, theme, lineHeights, contrast });
  compiled.set(id, result);
  return result;
}
