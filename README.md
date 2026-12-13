# pptx-creator · v3.0

用 Markdown 做一份能离线放映的幻灯片，或把手头的网页和截图转成 PowerPoint。

同一页既有 HTML 又有截图，优先用 HTML。比如一张柱形图，网页里如果附了原始数据，就有机会导出能改数据的图表。只剩截图时，可以照着轮廓重画柱子，但没法找回工作簿。

| 你手里有 | 用哪个技能 | 得到什么 |
| --- | --- | --- |
| 讲稿、提纲、Markdown | [text-to-html](skills/text-to-html/README.md) | 离线网页、讲者备注、三种尺寸的预览 |
| HTML 文件、目录或演示包 | [html-to-pptx](skills/html-to-pptx/README.md) | PPTX、逐页对照图、字体替换记录 |
| PNG、JPEG、WebP | [image-to-pptx](skills/image-to-pptx/README.md) | PPTX、识别出的文字、保留为图片的区域清单 |

三个技能可以单独安装。已有网页或截图，点表里的技能名就能直接开始。

## 把一份简报做成网页，再导出 PPTX

[示例简报](skills/text-to-html/examples/minimal/input.md)只有三条试点条件和一项待确认的决定。仓库里有一份[审核过的三页计划](skills/text-to-html/examples/minimal/presentation-plan.json)，可以直接拿来试。

安装 Node.js 20 或更高版本，运行以下命令。

```bash
git clone --branch v3.0 https://github.com/jinbaozi/pptx-creator.git
cd pptx-creator/skills/text-to-html
npm ci
npx playwright install chromium
node scripts/run-pipeline.mjs examples/minimal/presentation-plan.json ./output/web
```

打开 `output/web/index.html` 就能放映。把网页发给同事时，请连同整个 `web` 目录一起发，否则对方可能看不到图片和样式。

要带到 PowerPoint 里改，先装好 Python 3.10+、LibreOffice 和 Poppler 的 `pdftoppm`。接着在刚才的终端里运行下面几行。

```bash
cd ../html-to-pptx
npm ci
npx playwright install chromium
python3 -m pip install -r requirements.txt
node scripts/convert.mjs ../text-to-html/output/web/presentation-package.json ./output/deck
```

转换器会打开网页测量排版，再把生成的 PPTX 渲染成图片，逐页比对。`output/deck/qa-report.json` 中的 `status` 为 `passed` 后，打开 `output/deck/final.pptx`。可以试着在第二页选中「两分钟」，直接修改这行文字。

## 选用前看这两组结果

**从 HTML 导出。** 同一台机器各跑一次，50 页用时从 82.25 秒降至 19.92 秒。另测一份单页 HTML，四处文字的最大位置偏差为 1 px。这组结果用 LibreOffice 回渲，尚未在 PowerPoint 或 WPS 上复核。

**从截图重建。** 照片、复杂效果和辨认不清的小字可能保留为局部图片。55 张合成图按原尺寸转换，关闭自动修复后，首轮没有一张通过全部检查。拿到一批截图，建议先挑字最小、内容最密的一页试转。

[验收报告](integration/rfc/0001-slide-ir/final-acceptance.md) · [耗时和内存](integration/rfc/0001-slide-ir/final-benchmarks.csv) · [55 张图的评分](integration/rfc/0001-slide-ir/final-images.csv)

## 给 Codex 打包

在仓库根目录运行。将需要的 `.skill` 文件导入 Codex，浏览器、OCR 和办公软件按各技能的说明安装。

```bash
npm ci
npm run package:skills
npm run verify:skills
find dist -name '*.skill'
```

维护共享文件时运行 `npm run check:copies`。改动演示包协议后，再跑 `npm run test:integration` 和 `npm run test:composition`。技能间使用 `pptx-creator.presentation-package` 1.0.0 交接，内部布局记录 SlideIR 的版本独立管理。

[架构和验证方法](integration/rfc/0001-slide-ir/README.md) · [贡献规则](AGENTS.md) · [MIT 许可证](LICENSE)
