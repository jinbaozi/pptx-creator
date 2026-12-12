// Development and CI only. Skills never execute this code.
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, dirname, posix } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { init, parse } from "es-module-lexer";
import { SKILL_NAMES } from "./check-v2-skill-independence.mjs";

const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const fail = (why, file) => { throw Error(why + ": " + file); };
const schema = "schemas/slide-ir.schema.json";
const allowed = /^scripts\/(?:core\/(?:ir|design-system)|renderers\/(?:html|pptx)|verify\/pptx)\/(?:[a-z0-9_-]+\/)*[a-z0-9_.-]+\.(mjs|json)$/;

function inspect(root, relative, optional = false) {
  let file = root;
  const parts = relative.split("/");
  for (const [i, name] of parts.entries()) {
    file = join(file, name);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat && optional) return null;
    if (!stat || (i === parts.length - 1 ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory())) {
      fail("missing or unsafe path", file);
    }
  }
  return readFileSync(file);
}

function dependencies(entry, bytes) {
  const code = bytes.toString("utf8");
  if (entry.language === "json") {
    JSON.parse(code);
    return [];
  }
  const deps = new Set();
  for (const { n, d } of parse(code)[0]) {
    if (d === -2) continue; // import.meta
    if (d !== -1 || !n) fail("dynamic import", entry.path);
    deps.add(n);
  }
  const urls = [...code.matchAll(/\bnew\s+URL\s*\(\s*["']([^"']+)["']\s*,\s*import\.meta\.url\s*\)/g)];
  if (urls.length !== (code.match(/\bnew\s+URL\s*\(/g) ?? []).length || /\brequire\s*\(/.test(code)) {
    fail("non-static dependency", entry.path);
  }
  for (const match of urls) deps.add(match[1]);
  return [...deps].sort();
}

function publish(file, bytes) {
  mkdirSync(dirname(file), { recursive: true });
  const temp = file + "." + randomUUID();
  try {
    writeFileSync(temp, bytes, { flag: "wx" });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

export async function checkSourceCopies(root, { write = false } = {}) {
  await init;
  const manifest = "integration/contracts/copies.json";
  const doc = JSON.parse(inspect(root, manifest));
  if (doc.version !== 1 || !Array.isArray(doc.files)) fail("invalid manifest", manifest);
  const records = new Map();
  const planned = [];
  const packageDeps = new Map(SKILL_NAMES.map(name =>
    [name, JSON.parse(inspect(root, "skills/" + name + "/package.json")).dependencies ?? {}]));
  for (const entry of doc.files) {
    const { owner, path, consumers, language, sha256 } = entry;
    const names = [owner, ...consumers];
    if (!consumers.length || new Set(names).size !== names.length || names.some(n => !SKILL_NAMES.includes(n)) ||
        (path !== schema && !allowed.test(path)) || !["mjs", "json"].includes(language) ||
        !path.endsWith("." + language) || records.has(path) || !/^[a-f0-9]{64}$/.test(sha256)) {
      fail("invalid or duplicate ownership", path);
    }
    const ir = path === schema || path.startsWith("scripts/core/ir/");
    if (ir && (owner !== "text-to-html" || names.length !== SKILL_NAMES.length)) fail("incomplete IR distribution", path);
    const source = inspect(root, "skills/" + owner + "/" + path);
    const digest = hash(source);
    const deps = dependencies(entry, source);
    if (JSON.stringify(deps) !== JSON.stringify(entry.dependencies)) fail("dependency mismatch", path);
    if (!write && digest !== sha256) fail("source drift", path);
    for (const name of consumers) {
      const target = "skills/" + name + "/" + path;
      const previous = inspect(root, target, true);
      if (previous?.equals(source)) continue;
      if (!write || (previous && hash(previous) !== sha256)) fail("missing or modified copy", target);
      planned.push([join(root, target), source]);
    }
    entry.sha256 = digest;
    records.set(path, { names, deps, ir });
  }

  if (!records.has(schema)) fail("missing IR schema", manifest);
  for (const name of SKILL_NAMES) {
    const irDir = join(root, "skills", name, "scripts/core/ir");
    if (lstatSync(irDir, { throwIfNoEntry: false })) {
      for (const file of readdirSync(irDir, { withFileTypes: true })) {
        const ref = posix.join("scripts/core/ir", file.name);
        if (!file.isFile() || !records.has(ref)) fail("untracked IR file", file.name);
      }
    }
  }
  const active = new Set(), checked = new Set();
  function visit(path) {
    if (checked.has(path)) return;
    if (active.has(path)) fail("dependency cycle", path);
    active.add(path);
    const { names, deps, ir } = records.get(path);
    for (const spec of deps) {
      if (spec.startsWith(".")) {
        const ref = posix.join(posix.dirname(path), spec);
        const other = records.get(ref);
        if (!other || names.some(name => !other.names.includes(name)) || (ir && !other.ir)) fail("missing local dependency", spec);
        visit(ref);
      } else if (!["node:crypto", "node:fs"].includes(spec) &&
                 !(!ir && ["node:fs/promises", "node:stream/promises"].includes(spec))) {
        const pkg = spec.split("/").slice(0, spec.startsWith("@") ? 2 : 1).join("/");
        const versions = names.map(name => packageDeps.get(name)[pkg]);
        if ((ir && pkg !== "ajv") || !versions[0] || new Set(versions).size !== 1) fail("undeclared or inconsistent package", spec);
      }
    }
    active.delete(path);
    checked.add(path);
  }
  for (const path of records.keys()) visit(path);
  // No writes until the entire dependency graph and every previous copy have passed.
  if (write) {
    for (const [file, bytes] of planned) publish(file, bytes);
    publish(join(root, manifest), JSON.stringify(doc, null, 2) + "\n");
  }
  return { files: records.size, written: planned.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== "--write")) throw Error("expected [--write]");
  console.log(await checkSourceCopies(fileURLToPath(new URL("../../", import.meta.url)), { write: !!args.length }));
}
