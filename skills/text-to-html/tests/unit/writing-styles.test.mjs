import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lintPages, policy } from "../../scripts/core/writing-styles/lint.mjs";
import { textPages } from "../../scripts/parsers/text/plan.mjs";
import { examplePlan } from "../helpers.mjs";

const part = (text, path = "/text") => ({ text, path });
const block = (text, meta) => ({ id: "a", parts: [part(text)], ...meta });
const lint = (blocks, options) => lintPages([{ id: "s", blocks }], options);
const check = (text, options) => lint([block(text)], options);
const keynote = { style: "product-keynote" };
const engineering = { style: "engineering-spec" };

test("hard limits count graphemes, digits, and punctuation using 22 and 15", () => {
  for (const [options, max] of [[{}, 22], [keynote, 15]]) {
    const sample = "𠮷e\u0301" + "数".repeat(max - 3) + "7";
    assert.equal(check(sample, options).blocked, false);
    assert.equal(check(sample + "。", options).blocked, true);
  }
  assert.equal(check("1234567890123456", keynote).blocked, true);
  assert.equal(lintPages(textPages([{ title: "判断", items: ["一", "二", "三"] }])).blocked, false);
  assert.equal(lintPages(textPages([{ items: ["一", "二", "三", "四"] }])).blocked, true);
  assert.throws(() => check("字", { style: "other" }), /style/);
  assert.equal(lintPages(textPages({ writing_style: "engineering-spec", slides: [
    { writing_style: "product-keynote", text: "数".repeat(16) }
  ] })).blocked, true);
});

test("units need exact source evidence, longest suffix wins and digits remain", () => {
  const text = "123456789012345\u202f万元";
  const item = block(text, { sourceRefs: ["src"] });
  const lookup = () => ({ text, sourceRef: "src", scope: "authored" });
  assert.equal(lint([item], keynote).blocked, true);
  const result = lint([item], { ...keynote, lookup });
  assert.equal(result.slides[0].characters, 15);
  assert.equal(result.blocked, false);
  assert.equal(lint([block("x" + text, { sourceRefs: ["src"] })], { ...keynote, lookup }).blocked, true);
});

test("blacklist, rhetorical forms, decorations and decorative labels are blocking", () => {
  for (const text of [...policy.banned, "不仅快而且稳", "既快又准还便宜", "通过复制实现重用从而发布", "为什么质量如此重要",
    "随着计算机的发展", "Page 1 of 3", "🚀 标题", "第一——第二——第三", "过量！"]) {
    assert.equal(check(text).blocked, true, text);
  }
  assert.equal(check("第一——第二，−2 至 4").blocked, false);
  assert.equal(check("⌘ K").blocked, false);
  assert.equal(lint([block("closing", { chrome: true })]).blocked, true);
  assert.equal(check("营收增长").issues[0].severity, "REVIEW");
});

test("zero-width and inline boundaries preserve original ranges without overlapping words", () => {
  const raw = { id: "n", parts: [part("甲全\u200B景", "/1"), part("洞察乙", "/2")] };
  const { issues } = lint([raw]);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].snippet, "全景洞察");
  assert.deepEqual(issues[0].ranges, [{ path: "/1", start: 1, end: 4 }, { path: "/2", start: 0, end: 2 }]);
  assert.equal(lint([block("全"), block("景")]).blocked, false);
});

test("authenticated quotes are preserved and unauthenticated exemption labels have no effect", () => {
  const item = block("赋能", { sourceRefs: ["src"], scope: "verbatim" });
  const lookup = () => ({ scope: "verbatim", sourceRef: "src", text: "赋能" });
  assert.equal(lint([item]).blocked, true);
  const result = lint([item], { lookup, strict: true });
  assert.equal(result.issues[0].severity, "INFO");
  assert.equal(result.blocked, false);
  assert.equal(item.parts[0].text, "赋能");
  assert.equal(lint([item], { lookup: () => ({ ...lookup(), sourceRef: "other" }) }).blocked, true);
});

test("only adjacent prefixes within a single list count", () => {
  const a = block("**高效协同：**记录", { list: "1" });
  const b = block("**高效协同：**记录", { list: "2" });
  assert.equal(lint([a, a, a], engineering).blocked, true);
  assert.equal(lint([a, a, b], engineering).blocked, false);
  assert.equal(lint([a, a, block("正常"), a], engineering).blocked, false);
});

test("engineering density warns, editorial line count blocks", () => {
  assert.equal(check("文".repeat(61), engineering).blocked, false);
  assert.equal(check("文".repeat(61), { ...engineering, strict: true }).blocked, true);
  assert.equal(lint([block("一段", { lines: 4 })], { style: "editorial-minimal" }).blocked, true);
});

test("Plan slots and visible claims are scanned without reading approvals or notes", async () => {
  const { plan } = await examplePlan();
  plan.slides[0].speakerNotes = "赋能";
  const report = lintPages(textPages(plan));
  const issues = report.issues.filter(i => i.rule === "banned-word");
  assert.equal(issues.length, 1);
  assert.equal(issues[0].ranges[0].path, "/slides/1/takeaway");
});

test("the CLI distinguishes content errors from invalid invocation", () => {
  const run = file => spawnSync(process.execPath, ["scripts/verify/lint_text.mjs", file, "--format", "json"], { encoding: "utf8" });
  const report = run("examples/minimal/presentation-plan.json");
  assert.equal(report.status, 1);
  assert.equal(JSON.parse(report.stdout).slides.length, 3);
  assert.equal(run("invalid.txt").status, 2);
});

test("scaffolding reports the original location, preserves submitted text and keeps approval pending", t => {
  const dir = mkdtempSync(join(tmpdir(), "draft-source-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, "input.md"), output = join(dir, "draft.json");
  writeFileSync(source, "# 测试报告\n\n## 记录\n- 赋能区域团队。\n");
  const result = spawnSync(process.execPath, ["scripts/scaffold-plan.mjs", source, output], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const { writingReport, reviewRequired } = JSON.parse(result.stdout);
  assert.equal(reviewRequired, true);
  assert.equal(writingReport.blocked, true);
  assert.equal(writingReport.issues.find(i => i.rule === "banned-word").ranges[0].path, "/slides/1/slots/points/0/text");
  assert.doesNotMatch(result.stdout, /赋能/);
  const plan = JSON.parse(readFileSync(output));
  assert.equal(plan.review.content.status, "required");
  assert.equal(plan.slides[1].slots.points[0].text, "赋能区域团队。");
  assert.equal(plan.writingReport, undefined);
});

test("approval cannot bypass the authored writing gate and drafts retain the exact flagged claim", async t => {
  const { buildDesignLock, buildReviewArtifactHashes } = await import("../../scripts/lib/plan.mjs");
  const { buildDeck } = await import("../../scripts/lib/render.mjs");
  const dir = mkdtempSync(join(tmpdir(), "writing-gate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { plan } = await examplePlan();
  plan.designIntent.writing_style = "engineering-spec";
  plan.slides[0].writing_style = "product-keynote";
  plan.designIntent.lock = buildDesignLock(plan);
  for (const a of Object.values(plan.review)) a.artifactHashes = buildReviewArtifactHashes(plan);
  const path = join(dir, "fixture.json");
  writeFileSync(path, JSON.stringify(plan));
  const rejected = join(dir, "rejected");
  await assert.rejects(buildDeck(plan, path, rejected), e => e.code === "E_WRITING_STYLE" &&
    e.details.issues.some(i => i.rule === "banned-word") && e.details.issues.some(i => i.rule === "slide-density"));
  const draft = join(dir, "preview");
  await buildDeck(plan, path, draft, { allowUnreviewed: true });
  const report = JSON.parse(readFileSync(join(draft, "writing-report.json")));
  assert.equal(report.blocked, true);
  assert.equal(report.enforcement, "authored");
  assert.ok(report.issues.every(i => !("snippet" in i)));
  assert.ok(readFileSync(join(draft, "index.html"), "utf8").includes(plan.slides[1].takeaway));
  assert.equal(JSON.parse(readFileSync(join(draft, "presentation-package.json"))).validation.status, "pending");
});
