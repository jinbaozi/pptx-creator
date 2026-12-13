# pptx-creator · v3.0

把讲稿排成离线幻灯片，或把已有的 HTML、截图转成可编辑的 PowerPoint。三个技能可以单独安装。手头有 HTML 原稿时，直接用它导出，能保留文字、表格和图表结构，也省去截图识别。

| 手头的材料 | 选择技能 | 主要输出 |
| --- | --- | --- |
| Markdown、讲稿或提纲 | [text-to-html](skills/text-to-html/README.md) | 离线网页、讲者备注、三种视口的预览 |
| HTML 文件、网页目录或演示包 | [html-to-pptx](skills/html-to-pptx/README.md) | PPTX、字体替换记录、逐页视觉对照 |
| PNG、JPEG 或 WebP | [image-to-pptx](skills/image-to-pptx/README.md) | PPTX、文字识别结果、局部图片清单 |

## 从三页示例开始

检出 `v3.0` 分支，安装 Node.js 20 或更高版本。以下命令用[已审核的试点简报](skills/text-to-html/examples/minimal/presentation-plan.json)生成网页。

```bash
git clone --branch v3.0 https://github.com/jinbaozi/pptx-creator.git
cd pptx-creator/skills/text-to-html
npm ci
npx playwright install chromium
node scripts/run-pipeline.mjs examples/minimal/presentation-plan.json ./output/web
```

打开 `output/web/index.html` 即可放映。分享时保留整个 `web` 目录，图片、字体和样式都从本地加载。

需要 PPTX 时，先准备 Python 3.10+、LibreOffice 和 Poppler 的 `pdftoppm`。在刚才的目录继续执行。

```bash
cd ../html-to-pptx
npm ci
npx playwright install chromium
python3 -m pip install -r requirements.txt
node scripts/convert.mjs ../text-to-html/output/web/presentation-package.json ./output/deck
```

检查 `output/deck/qa-report.json` 的 `status`。通过后打开 `output/deck/final.pptx`。两个技能只通过演示包交接，转换器会重新测量页面并逐页比对导出结果。

## 哪些内容可以编辑

- **文字与排版**　制作新稿时可选 12 列或 24 列网格、五套新主题和四种文风。原稿里的数字、引文和来源保留在审核记录中。
- **HTML**　浏览器测量字形和位置。支持的文字、形状、表格和图表会生成原生对象。复杂滤镜等效果可能保留为局部图片。
- **截图**　OCR 识别清晰文字，图形按轮廓和颜色重建。无法确认的小字保留局部裁剪。只有柱形图截图时，可以修改重建的柱形，无法从图上找回原始工作簿。

## 实测范围

同机单次测试中，50 页 HTML 导出用时 **19.92 秒**，基线为 82.25 秒。单页样例的四个文字区域最大偏移为 1 px。回渲使用 LibreOffice，尚未在 PowerPoint 和 WPS 上复核。

图片重建对原图质量敏感。55 张合成图按原尺寸关闭自动修复后，首轮无一通过全部检查。密集中文、小字号和复杂叠层建议先试一页，再决定是否批量处理。

[完整验收报告](integration/rfc/0001-slide-ir/final-acceptance.md) · [计时与内存](integration/rfc/0001-slide-ir/final-benchmarks.csv) · [逐图评分](integration/rfc/0001-slide-ir/final-images.csv)

## 构建独立安装包

在仓库根目录执行。按需将生成的 `.skill` 文件导入 Codex。各技能所需的浏览器、OCR 和办公软件按对应安装说明准备。

```bash
npm ci
npm run package:skills
npm run verify:skills
find dist -name '*.skill'
```

维护共享代码或交接协议时，运行 `npm run check:copies`、`npm run test:integration` 和 `npm run test:composition`。内部布局快照 SlideIR 与公开的 `pptx-creator.presentation-package` 协议分开维护。交接协议版本为 `1.0.0`。

[架构与验证方法](integration/rfc/0001-slide-ir/README.md) · [贡献规则](AGENTS.md) · [MIT 许可证](LICENSE)
