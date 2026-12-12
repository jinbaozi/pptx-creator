function normalizeSemanticKey(value) {
  return String(value ?? "")
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
}

function semanticBase(value, fallback) {
  const candidates = value && typeof value === "object"
    ? [value.id, value.name, value.label]
    : [value];
  for (const candidate of candidates) {
    const normalized = normalizeSemanticKey(candidate);
    if (normalized) return normalized;
  }
  return fallback;
}

export function semanticKeys(values, fallbackRole) {
  const occurrences = new Map();
  return values.map((value, index) => {
    const base = semanticBase(value, `${fallbackRole}__position-${index + 1}`);
    const occurrence = (occurrences.get(base) ?? 0) + 1;
    occurrences.set(base, occurrence);
    return occurrence === 1 ? base : `${base}__occurrence-${occurrence}`;
  });
}
