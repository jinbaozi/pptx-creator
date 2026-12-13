# image-to-pptx

如果只剩一批幻灯片截图，先挑字最小的一页试转。打开生成的 PPTX，点一下金额、单位和图例，看看哪些能改字，哪些仍是图片。

清晰的文字可以还原成文本框。直线、色块和能辨认结构的表格可以单独调整。照片、复杂纹理和读不准的小字会保留为局部图片。柱形图可以按轮廓重画，带数据的原生图表需要可追溯的源数据。

## 先跑一遍英文样例

在 `image-to-pptx` 目录里操作。需要 Node.js 20+、Python 3、Tesseract 及英文语言包、LibreOffice 和 Poppler 的 `pdftoppm`。如果系统有多个 Python 环境，用 `IMAGE_TO_PPTX_PYTHON` 指定解释器。

```bash
npm ci
python3 -m pip install -r requirements.txt
node scripts/image-to-pptx.mjs doctor
node scripts/image-to-pptx.mjs build --output ./output/demo examples/minimal/input.png
```

`doctor` 会检查文字识别、字体度量和回渲工具。样例通过后，打开 `output/demo/final.pptx`。同目录下的 `sources/` 存原图，`preview/` 存从 PPTX 渲染出的页面，方便并排看。

## 再换成中文截图

默认只识别英文。下例有两张同样大小的中英文截图。先安装 `chi_sim` 和 `eng` 两个语言包，再运行命令。

```bash
node scripts/image-to-pptx.mjs build --langs chi_sim+eng --source-size --output ./output/report slide-01.png slide-02.png
```

如果截图大小不同，去掉 `--source-size`，程序会统一到 1280 px 宽。保留这个选项时，程序按原图像素和 96 DPI 换算位置。两种方式都要求各页宽高比相差不超过 1%。

| 输入 | 怎么准备 |
| --- | --- |
| 多个文件 | 按放映顺序列出路径 |
| 整个目录 | 按文件名排序。建议用 `01`、`02`、`10` 这样的编号 |
| 单张图片 | 本地 PNG、JPEG 或 WebP。每张最多 50 MiB、1600 万像素，单边不超过 8192 px |
| 语言不确定 | `--langs auto` 依赖 Tesseract OSD 判断文字系统。识别不出或缺少语言包时会报错 |

用 Codex 处理整批截图时，可以先约定核对方式。

> 用 `$image-to-pptx` 按文件名顺序处理 `slides/` 里的中英文截图。先试字最密的一页。金额或单位看不清就保留原图裁剪，告诉我需要核对哪几处。

## 一个数字识别错了，怎么改

先在 `ocr-report.json` 里找识别结果。默认置信阈值为 0.70。低于阈值的文字会保留为局部裁剪，可在 `reports/low-confidence/` 查看。分数再高，金额和小数点也值得对照原图读一遍。

核实原文后，按[纠正文件格式](schemas/corrections.schema.json)填写原图摘要、对象 ID、修改前的文字、审核人和理由。重新运行 `build`，加上 `--corrections ./corrections.json` 并选择新输出目录。程序会重新排版和检查，保留原始识别置信度。更换字体或离线模型的要求见[离线识别与人工纠正](references/optimization-contract.md)。

如果数字没错，位置却不对，可以按下面的顺序查。

1. 用 `analysis.json` 和 `slide-ir.json` 比较原始识别框与排版后的文字框。
2. 在 `reports/font-inventory.json` 查使用的字体，在 `reports/visual-report.json` 看文字框的重合度和颜色差异。
3. 若文字和原图叠在一起，查 `reports/degradation-log.json` 和 `reports/ownership/`，确认哪些区域保留了图片。

## 哪份文件可以交付

默认最多自动修复三轮。确认 `qa-report.json` 的 `status` 为 `passed`，并按 `run.json` 核对原图、预览和 `final.pptx` 来自同一次运行。整页贴图不能通过检查。

退出码 `1` 表示输入、环境或转换出错，`2` 表示质量未达标。从 `failure.json` 和 `reports/attempt-*/` 查原因。`failed-candidate.pptx` 仅供排查。

程序默认还会生成 `html-package/presentation-package.json`。要交给 `html-to-pptx` 继续处理，保留整个 `html-package/` 目录。只要 PPTX 时加 `--no-html-package`。

**批量转换前的参考数据**　55 张合成图按原尺寸关闭自动修复后，首轮没有一张通过全部检查。其中 47 张的原图和回渲图经 OCR 识别后，字符错误率超过 2%。这个指标比较两次识别结果，不能直接推算原稿里有多少字认错了。

[技能说明](SKILL.md) · [输入输出契约](references/input-output-contract.md) · [验收与错误处理](references/qa-and-errors.md)
