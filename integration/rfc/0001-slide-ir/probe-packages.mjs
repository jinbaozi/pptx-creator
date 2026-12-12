// Rebuild twice and verify isolated copies against the canonical contract.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { packageV2Skills } from "../../scripts/package-v2-skills.mjs";
import { verifyV2Skills } from "../../scripts/verify-v2-skills.mjs";
import { SKILL_NAMES } from "../../scripts/check-v2-skill-independence.mjs";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const temp = await mkdtemp(join(tmpdir(), "slide-ir-probe-"));
const spec = await readFile(new URL("../../../skills/text-to-html/schemas/slide-ir.schema.json", import.meta.url));
const input = await Promise.all(["text","html","image"].map(async key =>
  JSON.parse(await readFile(new URL("examples/" + key + ".json", import.meta.url), "utf8"))));
const env = { ...process.env, NODE_PATH: "", PYTHONPATH: "" };
const install = ["ci", "--offline", "--ignore-scripts", "--no-fund", "--no-audit"];
try {
  for (const name of ["integration/contracts/copies.json", "integration/protocol/presentation-package.schema.json",
    "integration/scripts/validate-presentation-package.mjs", ...SKILL_NAMES.map(n => "skills/" + n)]) {
    await cp(join(repo, name), join(temp, name), {
      recursive: true, filter: path => !/(^|[/\\])(node_modules|output|dist|__pycache__)$/.test(path)
    });
  }
  for (const name of SKILL_NAMES) {
    const path = join(temp, "skills", name, "schemas", "slide-ir.schema.json");
    assert.deepEqual(await readFile(path), spec);
  }
  const { skills } = await packageV2Skills(temp);
  await verifyV2Skills(temp);
  const again = await packageV2Skills(temp);
  assert.deepEqual(skills.map(a => a.archiveSha256), again.skills.map(a => a.archiveSha256));
  await verifyV2Skills(temp);
  for (const {skillName, archiveSha256} of skills) {
    const cwd = await mkdtemp(join(tmpdir(), "slide-ir-isolated-"));
    try {
      await cp(join(temp, "dist/v2", skillName), cwd, {recursive:true});
      assert.deepEqual(await readFile(join(cwd, "schemas/slide-ir.schema.json")), spec);
      execFileSync("npm", install, { cwd, env });
      execFileSync(process.execPath, ["--input-type=module", "-e", `
        import {readFileSync} from 'node:fs';
        import {resolve} from 'node:path';
        import {createRequire} from 'node:module';
        import { snapshot } from './scripts/core/ir/snapshot.mjs';
        import { repairText } from './scripts/core/ir/repair.mjs';
        const require = createRequire(import.meta.url);
        if (!require.resolve('ajv').startsWith(resolve('node_modules')+'/')) throw Error('non-local Ajv');
        if (typeof repairText !== "function") throw Error("missing repair module");
        for (const d of JSON.parse(readFileSync(0,'utf8'))) {
          if (snapshot(d).sha256 !== snapshot(JSON.stringify(d)).sha256) throw Error("unstable IR");
        }
      `], { cwd, env, input: JSON.stringify(input) });
      execFileSync("npm", ["run", "test:unit"], { cwd, env, stdio: "inherit" });
      console.log(skillName, archiveSha256, "byte-identical builds, isolated core, unit tests, 3/3 fixtures");
    } finally {
      await rm(cwd, { recursive:true, force:true });
    }
  }
} finally {
  await rm(temp, {recursive:true, force:true});
}
