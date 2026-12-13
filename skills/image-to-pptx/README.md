# image-to-pptx

把截图或扫描页重建成 PPTX。清晰文字可改写，直线、色块和可识别的表格可单独调整。照片、复杂纹理和无法确认的小字保留为局部图片。原图越清晰，需要手动核对的区域通常越少。

在 Codex 中可以这样请求。

> 用 `$image-to-pptx` 按文件名顺序重建 `slides/` 里的中英文截图。先试文字最密的一页，标出看不清的数字和仍需手工确认的区域。

## 先试一页

需要 Node.js 20+、Python 3、Tesseract 和相应语言包、LibreOffice、Poppler 的 `pdftoppm`。在 `image-to-pptx` 目录执行。可用 `IMAGE_TO_PPTX_PYTHON` 指定 Python 解释器。

```bash
npm ci
python3 -m pip install -r requirements.txt
node scripts/image-to-pptx.mjs doctor
node scripts/image-to-pptx.mjs build --output ./output/demo examples/minimal/input.png
```

`doctor` 检查 OCR、字体度量和回渲依赖。示例通过检查后，打开 `output/demo/final.pptx`，对照 `sources/` 和 `preview/` 核对文字、数字与位置。

## 转换多页中文截图

```bash
node scripts/image-to-pptx.mjs build --langs chi_sim+eng --source-size --output ./output/report slide-01.png slide-02.png
```

- 支持本地 PNG、JPEG、WebP。指定多个文件时按参数顺序分页，指定目录时按文件名排序。单图上限为 50 MiB、1600 万像素，单边不超过 8192 px。
- 页面宽高比差异不得超过 1%。默认统一到 1280 px 宽。`--source-size` 按 96 DPI 换算原图坐标，要求各页宽高完全一致。
- 默认语言为 `eng`。中文和英文混排需安装 `chi_sim` 与 `eng`。`--langs auto` 依赖 Tesseract OSD 判断文字系统。缺少语言包或无法判断时会报错。
- 默认另存 `html-package/presentation-package.json`，可把完整目录交给 `html-to-pptx`。只需要 PPTX 时加 `--no-html-package`。

## 核对可编辑内容

| 要核对的内容 | 记录位置 | 处理方式 |
| --- | --- | --- |
| 小字、金额、单位 | `ocr-report.json`、`reports/low-confidence/` | 默认置信阈值为 0.70。低置信文字保留裁剪，不猜写数值 |
| 柱形、折线和表格 | `analysis.json`、`slide-ir.json` | 可以重建可见几何。生成带数据的原生图表需要可追溯的源数据 |
| 图片和图层 | `reports/degradation-log.json`、`reports/ownership/` | 核对哪些区域仍是图片、哪些像素已由文字或图形覆盖 |
| 字体和偏移 | `reports/font-inventory.json`、`reports/visual-report.json` | 对照原图和回渲，检查字形、颜色和文字框重合度 |

确认误识别后，可按[纠正格式](schemas/corrections.schema.json)提供 `--corrections ./corrections.json`。每条纠正都要对应原图摘要、对象 ID 和原文字，并记录审核人和原因。程序会重新排版和验收。[离线识别与人工纠正](references/optimization-contract.md)列出了模型和字体要求。

## 判断能否交付

默认最多修复三轮。只有 `qa-report.json` 的 `status` 为 `passed`，且 `run.json` 中的来源、预览和 `final.pptx` 属于同一次运行，才可交付。整页贴图会被拒绝。

退出码 `1` 表示输入、环境或转换出错，`2` 表示质量未达标。查看 `failure.json` 和 `reports/attempt-*/` 排查。`failed-candidate.pptx` 仅供诊断。

原尺寸首轮测试中，55 张合成图片均有至少一项未达标，其中 47 张的原图与回渲 OCR 字符错误率超过 2%。这组测试关闭了自动修复。批量处理前，建议先试文字最密的一页。

[技能使用说明](SKILL.md) · [输入输出契约](references/input-output-contract.md) · [验收与错误处理](references/qa-and-errors.md)
