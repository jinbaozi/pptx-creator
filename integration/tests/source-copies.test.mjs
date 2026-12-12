import { afterEach, beforeEach, expect, it } from "vitest";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { checkSourceCopies } from "../scripts/check-source-copies.mjs";

const schema = "schemas/slide-ir.schema.json";
const core = "scripts/core/ir/index.mjs";
const [owner, first, last] = ["text-to-html", "html-to-pptx", "image-to-pptx"];
const path = (skill, file = schema) => join(root, "skills", skill, file);
const record = (file, dependencies = []) => ({
  path: file, owner, consumers: [first, last], sha256: "0".repeat(64), language: file.split(".").pop(), dependencies
});
let root;
function write(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}
function manifest(...extra) {
  write(join(root, "integration/contracts/copies.json"), JSON.stringify({ version: 1, files: [record(schema), ...extra] }));
}
const sync = () => checkSourceCopies(root, { write: true });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "source-copies-"));
  for (const skill of [owner, first, last]) write(path(skill, "package.json"), "{}");
  write(path(owner), "{}");
  manifest();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("never writes in check mode and preflights all targets before replacing any", async () => {
  await expect(checkSourceCopies(root)).rejects.toThrow(/drift/);
  await expect(sync()).resolves.toMatchObject({ written: 2 });
  write(path(owner), '{"v":1}');
  await expect(checkSourceCopies(root)).rejects.toThrow(/drift/);
  write(path(last), '{"local":true}');
  await expect(sync()).rejects.toThrow(/modified/);
  expect(readFileSync(path(first), "utf8")).toBe("{}");
  expect(readFileSync(path(last), "utf8")).toBe('{"local":true}');
  write(path(last), "{}");
  await sync();
  await expect(checkSourceCopies(root)).resolves.toMatchObject({ written: 0 });
  rmSync(path(first));
  await expect(checkSourceCopies(root)).rejects.toThrow(/missing/);
  rmSync(path(owner));
  await expect(sync()).rejects.toThrow(/missing/);
});

it("rejects hard links and symlinked parents", async () => {
  await sync();
  rmSync(path(last));
  linkSync(path(first), path(last));
  await expect(sync()).rejects.toThrow(/unsafe/);
  rmSync(dirname(path(last)), { recursive: true });
  symlinkSync(dirname(path(first)), dirname(path(last)), "dir");
  await expect(sync()).rejects.toThrow(/unsafe/);
});

it.each([schema, "../escape.json", "schemas/SLIDE-IR.schema.json", "scripts/core/ir/../bad.mjs"])(
  "rejects unsafe or duplicate records %s", async file => {
    manifest(record(file));
    await expect(sync()).rejects.toThrow(/ownership/);
  });

it.each([
  ['import "./missing.mjs"', [], /mismatch/],
  ['import "./missing.mjs"', ["./missing.mjs"], /local dependency/],
  ['import "./index.mjs"', ["./index.mjs"], /cycle/],
  ['import "ajv/dist/2020.js"', ["ajv/dist/2020.js"], /package/],
  ['import("fs")', [], /dynamic/],
  ['new URL(name, import.meta.url)', [], /non-static/]
])("rejects incomplete dependency closure for %s", async (source, deps, error) => {
  write(path(owner, core), source);
  manifest(record(core, deps));
  await expect(sync()).rejects.toThrow(error);
});

it("rejects IR modules omitted from the distribution manifest", async () => {
  write(path(last, core), "export default 0;");
  await expect(sync()).rejects.toThrow(/untracked IR file/);
});
