import { EMU_PER_INCH } from "./group-renderer.mjs";

export function finding(slideId, elementId, kind, message, details = {}) {
  return { slideId, elementId, kind, severity: "critical", message, ...details };
}

function expectedGroups(slide) {
  return (slide?.elements ?? []).filter((element) => element?.type === "group" && typeof element.id === "string");
}

function expectedGroupTransform(group) {
  const toEmu = (value) => Math.round(Number(value) * EMU_PER_INCH);
  return {
    off: { x: toEmu(group.x), y: toEmu(group.y) },
    ext: { cx: toEmu(group.w), cy: toEmu(group.h) },
    chOff: { x: toEmu(group.x), y: toEmu(group.y) },
    chExt: { cx: toEmu(group.w), cy: toEmu(group.h) }
  };
}

function expectedChildTransform(element) {
  const x = Number(element?.x);
  const y = Number(element?.y);
  const w = Number(element?.w);
  const h = Number(element?.h);
  const line = element?.type === "line";
  const offX = line && w < 0 ? x + w : x;
  const offY = line && h < 0 ? y + h : y;
  return {
    off: { x: Math.round(offX * EMU_PER_INCH), y: Math.round(offY * EMU_PER_INCH) },
    ext: { cx: Math.round(Math.abs(w) * EMU_PER_INCH), cy: Math.round(Math.abs(h) * EMU_PER_INCH) },
    flipH: line && w < 0,
    flipV: line && h < 0
  };
}

function childTransformPassed(expected, actual) {
  return Boolean(actual)
    && expected.off.x === actual.off?.x
    && expected.off.y === actual.off?.y
    && expected.ext.cx === actual.ext?.cx
    && expected.ext.cy === actual.ext?.cy
    && expected.flipH === Boolean(actual.flipH)
    && expected.flipV === Boolean(actual.flipV);
}

function transformPassed(expected, actual) {
  if (!actual) return false;
  return [
    [expected.off?.x, actual.off?.x],
    [expected.off?.y, actual.off?.y],
    [expected.ext?.cx, actual.ext?.cx],
    [expected.ext?.cy, actual.ext?.cy],
    [expected.chOff?.x, actual.chOff?.x],
    [expected.chOff?.y, actual.chOff?.y],
    [expected.chExt?.cx, actual.chExt?.cx],
    [expected.chExt?.cy, actual.chExt?.cy]
  ].every(([left, right]) => Number.isFinite(left) && left === right);
}

export function auditGroups(slide, tree) {
  const expected = expectedGroups(slide);
  const actual = tree.topLevel.filter((object) => object.isGroup);
  const byName = new Map(tree.flat.filter((object) => object.name).map((object) => [object.name, object]));
  const actualByName = new Map(actual.filter((object) => object.name).map((object) => [object.name, object]));
  const expectedByName = new Map((slide?.elements ?? []).filter((element) => element?.id).map((element) => [element.id, element]));
  const audits = [];
  const groupFindings = [];
  const nameCounts = new Map();
  for (const object of tree.flat) {
    if (object.name) nameCounts.set(object.name, (nameCounts.get(object.name) ?? 0) + 1);
  }
  const duplicateObjectNames = [...nameCounts.entries()].filter(([, count]) => count > 1).map(([name]) => name);
  if (duplicateObjectNames.length > 0) {
    groupFindings.push(finding(slide.id, duplicateObjectNames[0], "pptx-object-name-duplicate", `PPTX contains duplicate object names: ${duplicateObjectNames.join(", ")}.`, { duplicateObjectNames }));
  }
  const actualExpectedNames = new Set();
  for (const group of expected) {
    const object = actualByName.get(group.id) ?? byName.get(group.id);
    actualExpectedNames.add(group.id);
    const actualChildren = object?.children?.map((child) => child.name).filter(Boolean) ?? [];
    const expectedChildren = Array.isArray(group.children) ? [...group.children] : [];
    const childOrderPassed = Boolean(object?.isGroup)
      && object.parentGroupId === null
      && actualChildren.join("\u0000") === expectedChildren.join("\u0000");
    const expectedTransform = expectedGroupTransform(group);
    const actualTransform = object?.transform ?? null;
    const groupTransformPassed = Boolean(object?.isGroup) && transformPassed(expectedTransform, actualTransform);
    const ungroupedChildIds = expectedChildren.filter((childId) => {
      const child = byName.get(childId);
      return !child || child.parentGroupId !== group.id;
    });
    const unexpectedChildIds = actualChildren.filter((childId) => !expectedChildren.includes(childId));
    const childTransformMismatches = expectedChildren.flatMap((childId) => {
      const expectedElement = expectedByName.get(childId);
      const actualElement = byName.get(childId);
      if (!expectedElement || !actualElement) return [{ childId, expected: expectedElement ? expectedChildTransform(expectedElement) : null, actual: actualElement?.transform ?? null }];
      const expectedTransform = expectedChildTransform(expectedElement);
      const actualTransform = { ...actualElement.transform, flipH: actualElement.flipH, flipV: actualElement.flipV };
      return childTransformPassed(expectedTransform, actualTransform) ? [] : [{ childId, expected: expectedTransform, actual: actualTransform }];
    });
    const passed = childOrderPassed && groupTransformPassed && ungroupedChildIds.length === 0 && unexpectedChildIds.length === 0 && childTransformMismatches.length === 0;
    const audit = {
      slideId: slide.id,
      elementId: group.id,
      expectedChildren,
      actualChildren,
      expectedTransform,
      actualTransform,
      childOrderPassed,
      groupTransformPassed,
      ungroupedChildIds,
      unexpectedChildIds,
      childTransformMismatches,
      role: group.role ?? null,
      backgroundKind: group.backgroundKind ?? null,
      passed
    };
    audits.push(audit);
    if (!childOrderPassed || unexpectedChildIds.length > 0) {
      groupFindings.push(finding(slide.id, group.id, "group-child-order", `Group child order or membership mismatch for ${group.id}.`, audit));
    }
    if (!groupTransformPassed) {
      groupFindings.push(finding(slide.id, group.id, "group-transform", `Group transform mismatch for ${group.id}.`, audit));
    }
    if (ungroupedChildIds.length > 0) {
      groupFindings.push(finding(slide.id, group.id, "group-ungrouped-child", `Group children are missing from the declared top-level group for ${group.id}.`, audit));
    }
    if (childTransformMismatches.length > 0) {
      groupFindings.push(finding(slide.id, group.id, "group-child-transform", `Group child transform mismatch for ${group.id}.`, audit));
    }
  }
  const unexpectedGroups = actual.filter((object) => object.name && !actualExpectedNames.has(object.name)).map((object) => object.name);
  if (unexpectedGroups.length > 0) {
    groupFindings.push(finding(slide.id, unexpectedGroups[0], "group-unexpected", `PPTX contains undeclared top-level groups: ${unexpectedGroups.join(", ")}.`, { unexpectedGroups }));
  }
  if (actual.length !== expected.length) {
    groupFindings.push(finding(slide.id, expected[0]?.id ?? actual[0]?.name ?? "__slide__", "group-count", `Group count mismatch on ${slide.id}.`, {
      expectedGroupCount: expected.length,
      actualGroupCount: actual.length
    }));
  }
  const expectedGridCount = expected.filter((group) => group.backgroundKind === "grid" && String(group.role ?? "").toLowerCase() === "background").length;
  const actualGridCount = actual.filter((object) => expected.some((group) => group.id === object.name && group.backgroundKind === "grid" && String(group.role ?? "").toLowerCase() === "background")).length;
  if (expectedGridCount > 1 || actualGridCount > 1 || (expectedGridCount > 0 && actualGridCount !== expectedGridCount)) {
    groupFindings.push(finding(slide.id, expected.find((group) => group.backgroundKind === "grid")?.id ?? "__slide__", "group-background", `Explicit grid background must remain one top-level group on ${slide.id}.`, {
      expectedGridCount,
      actualGridCount
    }));
  }
  return {
    audits,
    findings: groupFindings,
    expectedGroupCount: expected.length,
    actualGroupCount: actual.length,
    expectedGridCount,
    actualGridCount
  };
}
