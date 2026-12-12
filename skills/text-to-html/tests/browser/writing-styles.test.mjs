import assert from "node:assert/strict";
import test from "node:test";
import { htmlPages } from "../../scripts/verify/lint_text.mjs";
import { lintPages } from "../../scripts/core/writing-styles/lint.mjs";

test("HTML extracts actual sections once and ignores notes, controls, scripts and hidden descendants", async () => {
  const pages = await htmlPages('<style>.off { display:none }</style><script>document.body.remove()</script>' +
    '<section class="pptx-slide" id="first"><img><p>全<b>景</b><br>现场</p><aside class="speaker-notes">抓手</aside>' +
    '<i class="off">赋能</i><span hidden>颠覆性</span></section>' +
    '<section class="pptx-slide" id="second" aria-hidden="true"><div class="eyebrow">closing</div>' +
    '<ul>' + '<li><strong>高效协同：</strong>记录</li>'.repeat(3) + '</ul></section>' +
    '<aside class="mobile-reader">赋能</aside>');
  assert.equal(pages.length, 2);
  assert.equal(pages[0].blocks[0].parts.map(p => p.text).join(""), "全景\n现场");
  const { issues } = lintPages(pages, { style: "engineering-spec" });
  assert.deepEqual(issues.map(i => i.rule), ["banned-word", "generated-chrome", "template-bold-prefix"]);
  assert.equal(issues[0].ranges.length, 2);
  assert.equal(issues[1].slide, "second");
});
