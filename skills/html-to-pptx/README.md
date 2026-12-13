# html-to-pptx

把本地 HTML 演示文稿导出为 PowerPoint。可以用[单页示例](examples/minimal/index.html)试一试。导出后在 PowerPoint 里单击蓝色的 `92%`，可以直接改这个数字，周围的边框和正文各自独立。

## 导出第一份文件

准备 Node.js 20+、Python 3.10+、LibreOffice 和 Poppler 的 `pdftoppm`。在 `html-to-pptx` 目录运行以下命令。如果 Python 依赖装在单独的环境里，用 `HTML_TO_PPTX_PYTHON` 指定解释器。

```bash
npm ci
npx playwright install chromium
python3 -m pip install -r requirements.txt
node scripts/convert.mjs examples/minimal/index.html ./output/demo
```

完成后打开 `output/demo/final.pptx`。转换器先用 Chromium 量出文字、形状、表格和图表的位置，再用 LibreOffice 把 PPTX 渲染成图片，逐页与网页对照。

## 换成自己的网页

把命令中的 `examples/minimal/index.html` 换成下表中的一种输入。给每次导出选一个新目录。确认要替换已有结果时才加 `--overwrite`。

| 输入 | 转换器从哪里开始读 |
| --- | --- |
| `.html` 或 `.htm` 文件 | 按文件所在目录查找相对路径引用的图片、样式和字体 |
| 网页目录 | 打开 `index.html`。没有这个文件时，目录里只能有一个 HTML 文件 |
| 演示包 | 指定 `presentation-package.json`、`deck-manifest.json` 或所在目录。保留完整资源，协议须为 `1.0.0`，验证状态须为 `passed` |

默认读取本地资源。只有获准联网取用素材时才加 `--allow-remote-assets`。

自己编写页面时，建议每张幻灯片用一个 `.pptx-slide`，尺寸固定为 1280 × 720 px。用 `data-slide-id` 标识页面，`data-pptx-id` 标识对象。讲者备注写在页面的 `data-notes` 里。

在 Codex 里也可以直接指定要核对的内容。

> 用 `$html-to-pptx` 转换 `report/index.html`。保留表格和文字的可编辑性，逐页核对金额与换行，列出仍是图片的部分。

## 怎样检查一个数字有没有走样

默认检查要求可编辑等级至少为 3，原生对象覆盖率至少为 90%。表格、图表、SVG、富文本、变换、分组、裁剪和局部图片还会单独比对。

如果一个数字的位置特别重要，可以在 HTML 里明确标出它。把示例另存为 `input.html`，将显示 `92%` 的一行改为下面这样。

```html
<p class="metric" data-pptx-id="metric-001" data-pptx-visual-key="true">92%</p>
```

```bash
node scripts/convert.mjs ./input.html ./output/strict --quality-profile replica-strict
```

这次在 LibreOffice 里回渲，整页结构相似度（SSIM）为 0.953，高于严格档要求的 0.90。严格档还检查了四处文字，只有数字过了 0.94 的线。

| 区域 | 对象 ID | SSIM |
| --- | --- | ---: |
| 数字 92% | `metric-001` | 0.966 |
| 来源说明 | `source-001` | 0.888 |
| 正文 | `message-001` | 0.862 |
| 标题 | `title-001` | 0.780 |

所以这次严格检查没有生成 `final.pptx`。在 `evidence/attempt-0/visual-comparison.json` 里按对象 ID 查分数，`component-diff/` 里有每处的差异图。换一台机器，字体和渲染环境可能会影响结果。

严格档至少要标出一个稳定可见的区域。可编辑等级须达到 4，原生对象覆盖率和语义覆盖率均须达到 90%。来源文字和对象也要通过检查。具体阈值见[验收规则](references/quality-gates.md)。

## 对照预览排查问题

在输出目录的 `preview/` 里找到对应页。以下文件都在同一次运行的输出目录里。

| 看到的问题 | 先查什么 |
| --- | --- |
| 字形变了，或多换了一行 | `font-report.json` 里的字体替换、缺字和中英文分段用字 |
| 元素移位 | 对照 `layout-measurements.json` 的浏览器布局框和 `pptx-geometry-report.json` 的 PPTX 坐标 |
| 一段文字选不中 | 在 `fallback-ledger.json` 查局部图片的范围，再用 `source-content-audit.json` 核对原文 |
| 修复前后位置不同 | 比较 `evidence/attempt-N/slide-ir.json`，沿 `meta.parentSha256` 查上一版 |

正交二维变换和常用的 `object-position` 可以直接映射。倾斜、三维变换、复杂滤镜或裁剪可能需要局部图片。能分离的文字仍会生成文本框。整页转成截图会被拒绝。

交付前查看 `editable-report.json`，确认 `qa-report.json` 的 `status` 为 `passed`，有 `final.pptx` 且没有 `failure-report.json`。如果现场用 PowerPoint 或 WPS 放映，建议在那台设备上再看一次字体和换行。

[技能说明](SKILL.md) · [输入输出契约](references/input-output-contract.md) · [CSS 支持范围](references/css-pptx-compatibility.md)
