# html-to-pptx

把本地 HTML 演示文稿转换成可编辑的 PPTX。Chromium 先测量页面，转换器再生成文字框、形状、表格和支持的图表。LibreOffice 逐页回渲，检查字体、位置和视觉差异。

在 Codex 中可以这样请求。

> 用 `$html-to-pptx` 转换 `report/index.html`。保留可编辑表格和文字，逐页核对金额与换行，列出改用局部图片的区域。

## 导出示例

需要 Node.js 20+、Python 3.10+、LibreOffice 和 Poppler 的 `pdftoppm`。在 `html-to-pptx` 目录执行。可用 `HTML_TO_PPTX_PYTHON` 指定已安装依赖的 Python 解释器。

```bash
npm ci
npx playwright install chromium
python3 -m pip install -r requirements.txt
node scripts/convert.mjs examples/minimal/index.html ./output/demo
```

转换成功后打开 `output/demo/final.pptx`。替换第一个参数即可处理自己的材料。

| 输入 | 准备工作 |
| --- | --- |
| 单个 `.html` 或 `.htm` | 保留相对路径引用的图片、字体和样式 |
| 网页目录 | 提供 `index.html`，或确保目录里只有一个 HTML 文件 |
| `presentation-package.json`、`deck-manifest.json` 或含清单的目录 | 保留完整演示包。协议版本须为 `1.0.0`，验证状态须为 `passed` |

自己编写 HTML 时，建议每页使用一个 `.pptx-slide`，固定为 1280 × 720 px。用 `data-slide-id` 标识页面，用 `data-pptx-id` 标识对象，讲者备注放在页面的 `data-notes` 中。

默认使用本地资源。只有获得授权后才添加 `--allow-remote-assets`。需要替换已有输出时，先核对目标目录，再加 `--overwrite`。

## 选择验收标准

默认档要求可编辑等级至少为 3，原生对象覆盖率至少为 90%。转换器还会检查表格、图表、SVG、富文本、变换、分组、图片裁剪和局部栅格化区域。

如果标题、价格或图表刻度的位置影响阅读，给源 HTML 中至少一个稳定可见的元素添加 `data-pptx-visual-key="true"`。

```html
<h2 data-pptx-id="revenue-title" data-pptx-visual-key="true">Q3 营收 4200 万</h2>
```

保存修改后，在独立目录执行严格检查。

```bash
node scripts/convert.mjs ./input.html ./output/strict --quality-profile replica-strict
```

严格档要求可编辑等级至少为 4，原生对象和语义覆盖率均至少为 90%。整页 SSIM 至少为 0.90，关键区域至少为 0.94。来源文字和对象检查也必须通过。缺少有效关键区域时，严格档会拒绝交付。

## 定位导出差异

| 现象 | 先查哪份文件 | 核对内容 |
| --- | --- | --- |
| 字形或换行改变 | `font-report.json` | 字体替换、缺字、中英文分段选用的字体 |
| 元素移位 | `layout-measurements.json`、`pptx-geometry-report.json` | 浏览器边界、变换前的布局框与 PPTX 坐标 |
| 文字变成图片 | `fallback-ledger.json`、`source-content-audit.json` | 局部裁剪范围、原因、仍可编辑的文字 |
| 修改后仍有差异 | `evidence/attempt-N/slide-ir.json` | 对照不同尝试的布局快照，沿 `meta.parentSha256` 追溯前一版 |

正交二维变换和常用 `object-position` 写法可直接映射。倾斜、三维变换、复杂滤镜或裁剪可能需要局部图片。能分离的文字保留为文本框。整页栅格化会阻止交付。

交付前确认 `qa-report.json` 的 `status` 为 `passed`，存在 `final.pptx` 且没有 `failure-report.json`。查看 `preview/` 和 `editable-report.json`。在 PowerPoint 或 WPS 中放映时，建议用目标设备复核字体和换行。

[技能使用说明](SKILL.md) · [输入输出契约](references/input-output-contract.md) · [CSS 支持范围](references/css-pptx-compatibility.md) · [验收规则](references/quality-gates.md)
