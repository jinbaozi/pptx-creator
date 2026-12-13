# text-to-html

[示例讲稿](examples/minimal/input.md)里写着「成员能在两分钟内找到已批准版本」。这是试点的验收标准。写成「成员已经能在两分钟内找到文件」，就把目标写成了结果。

用自己的讲稿做幻灯片，先核对这类判断，再定版式。想先看看成品，可以直接运行仓库里的三页示例。

## 放映三页示例

在 `text-to-html` 目录里安装依赖。需要 Node.js 20 或更高版本。

```bash
npm ci
npx playwright install chromium
node scripts/run-pipeline.mjs examples/minimal/presentation-plan.json ./output/web
```

打开 `output/web/index.html`，就能离线放映 1280 × 720 的幻灯片。讲者备注在同目录的 `speaker-notes.md`。`preview/` 里有桌面、标准和移动三种尺寸的预览。

## 换成自己的材料

在 Codex 里，可以把受众和需要做的决定写进请求里。

> 用 `$text-to-html` 把 `pilot.md` 做成三页简报。项目组今天要定负责人、资料范围和验收日期。先列出每页的结论和出处，等我核对后再排版。

如果从命令行起草，把下面的 `examples/minimal/input.md` 换成自己的 Markdown 或纯文本文件。

```bash
node scripts/scaffold-plan.mjs examples/minimal/input.md draft-plan.json
node scripts/run-pipeline.mjs draft-plan.json ./output/preview --mode draft
```

草稿保留原文结构。预览显示 `pending` 是正常的，草稿还没经过正式检查。脚本不调用语言模型，也不会替你审批。

按[计划契约](references/plan-contract.md)确认受众、叙事、设计、来源和素材授权。由宿主审核并锁定计划后，运行第一组命令的最后一行，把示例路径换成审核后的 `presentation-plan.json`。计划文件的 `version` 填 `"2.0.0"`，它与仓库分支名各自独立。

## 先定写法，再选版式

`designIntent.writing_style` 管全稿。某一页要换写法，就在那一页设置 `writing_style`。例如，技术汇报可以用 `engineering-spec` 交代测量条件，开场页用 `product-keynote` 只放一个结果。

| 文风 | 适合写什么 | 检查重点 |
| --- | --- | --- |
| `executive-brief`（默认） | 需要当场做的决定 | 标题给出判断，每页最多 3 个信息块，每条正文最多 22 字 |
| `engineering-spec` | 测试结果、实现取舍 | 条件、机制、指标和代价写清楚，同一术语前后保持一致 |
| `editorial-minimal` | 人物和案例 | 一段只写一件事，排版后最多 3 行 |
| `product-keynote` | 新品或单项指标 | 每页一个重点，按规则计数最多 15 字 |

`writing-report.json` 会列出套话、重复句式、装饰符号和超长段落。[写作规则](scripts/core/writing-styles/writing-policy.json)约束新写和改写的文字。对有依据的逐字引文、注册名和代码，只标出问题，保留原文。

主题填在 `designIntent.themeId`。改动已审核的设计后，需要重新确认。

| 画面里的重点 | 主题 | 网格 |
| --- | --- | ---: |
| 并排比较几个数字 | `swiss-data` | 12 列 |
| 深色背景上的一句话 | `keynote-black` | 12 列 |
| 财务表格和分组数据 | `restrained-business` | 24 列 |
| 照片配一段叙述 | `editorial-magazine` | 12 列 |
| 产品细节和规格 | `hardware-bento` | 24 列 |

## 发给同事前

打开三种尺寸的预览，留意标题换行和表格边缘。`visual-scorecard.json` 若显示 `attention-required`，按[复核流程](references/review-and-delivery.md)逐项记录决定。用 `sources.json` 核对数字和引文，用 `asset-ledger.json` 核对素材。资源必须随包提供，路径不能越出目录，也不能使用符号链接。

确认 `qa-report.json` 的 `status` 和 `presentation-package.json` 的 `validation.status` 都是 `passed`。分享网页时复制整个输出目录。要导出 PowerPoint，把同一目录里的 `presentation-package.json` 交给 `html-to-pptx`。`slide-ir.json` 留作排查版式问题。

[技能说明](SKILL.md) · [浏览器检查](references/browser-quality-gate.md) · [演示包协议](references/presentation-package-protocol.md)
