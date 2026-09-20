# 真实样本与独立盲评验收契约

这是验证工具，不是第四个运行 Skill。它检查本地文件、来源声明、摘要和统计条件；授权声明、人工转录和评审身份的真实性仍需项目维护者确认。

```bash
node integration/scripts/verify-real-benchmark.mjs corpus.json acceptance.json ocr-results.json blind-review.json
```

输入缺失或门槛未满足时，输出失败报告并返回非零状态。不会修改三个 Skill 的默认 Provider，也不会修改生产 QA。

## corpus.json

顶层使用 `version: "1.0.0"` 和 `samples` 数组。每页包含：

- `id`：唯一页面 ID；`deckId`：原始文稿 ID；`split`：`tuning` 或 `heldout`。同一文稿不能跨集。
- `synthetic: false`；`rights.basis`：实际授权依据；`rights.source`：原始出处或授权记录。
- `source: {path, sha256}`：原始页面文件及摘要。重复原图不能充当多个样本。
- `transcription: {path, sha256, reviewer}`：人工转录文件及摘要、转录者。
- `categories`：包括所适用的 `dense-chinese`、`bilingual`、`photography`、`complex-chart`、`borderless-table`、`low-resolution`、`special-font`。

所有文件路径相对清单；禁止路径越界及向外逃逸的符号链接。人工转录文件使用 `{version:"1.0.0", text:"真实逐字转录", reviewer:"与清单一致"}`。保留数字、单位、负号、小数点和有意义的空格。

至少 60 张不同的有授权真实页面；至少三分之一按原稿分组进入保留集；七类均须覆盖。合成样本继续运行独立回归，不计入此数量。

## ocr-results.json

声明 `referenceCpu`、`baselineIdentity`、`candidateIdentity`，并为每个保留集页面提供一项 `samples`：

`{id, sourceSha256, baselineText, candidateText, baselineMs, candidateMs, baselineCriticalCorrect, candidateCriticalCorrect, candidatePassed}`。

运行标识应包含实际引擎/版本、模型清单摘要、线程配置及运行环境。时间必须为同一参考 CPU 上实际采集的正毫秒值；关键事实布尔值来自与人工转录逐项对照的审查；失败页仍必须保留。

工具从人工转录和两个实际输出文本重算 NFC Unicode 字符编辑距离，不采信预填 CER。中文页面指人工转录中含汉字的页面；对这些页面的完整文字按字符总数加权，统计中文/双语页面整体 CER（包括数字、符号及空格），并非只统计汉字。只有相对 CER 降幅至少 20%、关键正确案例无回退、参考 CPU p95 耗时比不超过 2，才满足默认入口变更的必要条件。报告同时保留失败数和失败率；这些统计不证明视觉门槛或 PowerPoint 编辑验收通过。

## blind-review.json

`pairs` 至少包含 20 组不同内容。每组提供 `id`、`contentPath/contentSha256`、`aPath/aSha256`、`bPath/bSha256`、`newVersion: "A"|"B"`，以及 `votes: [{reviewer, preference:"A"|"B"|"tie"}]`。

content 是锁定的同一内容输入，A/B 是实际可供评审的图像；路径相对此评审清单并检查真实文件摘要。每组至少三位不重复的独立评审者；评审界面隐藏新旧身份。新版获得严格多数票的组数占比至少 70%。重复内容、缺文件、摘要错误和无效票不能算作有效成功。

当前仓库没有用程序生成的“真实 60 页”、虚构投票或编造运行结果填充这些验收输入。
