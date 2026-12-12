export function asArray(value) {
  return Array.isArray(value) ? value : [];
}

export function reportStatus(errors, warnings) {
  if (errors.length > 0) return "failed";
  return warnings.length > 0 ? "attention-required" : "reported";
}

export function finding(code, path, message, details) {
  return {
    code,
    path,
    message,
    ...(details === undefined ? {} : { details })
  };
}

export function duplicateIds(ids) {
  const seen = new Set();
  const duplicates = new Set();
  for (const id of ids) {
    if (seen.has(id)) duplicates.add(id);
    seen.add(id);
  }
  return [...duplicates];
}

export function coverageDiagnostic({ expectedIds, actualIds, path, code, label, errors, actualKey = "actualSlideIds" }) {
  const expected = new Set(expectedIds);
  const actual = new Set(actualIds);
  const details = {
    expectedSlideIds: [...expectedIds],
    [actualKey]: [...actualIds],
    missingSlideIds: expectedIds.filter(id => !actual.has(id)),
    unknownSlideIds: actualIds.filter(id => !expected.has(id)),
    duplicateSlideIds: duplicateIds(actualIds)
  };
  const matches = actualIds.length === expectedIds.length && actualIds.every((id, index) => id === expectedIds[index]);
  if (!matches) errors.push(finding(code, path, label + " must cover slides exactly once in slide order", details));
  return { ...details, matches };
}
