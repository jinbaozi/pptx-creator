# text-to-html

把讲稿、Markdown 或提纲排成可离线放映的 1280 × 720 幻灯片。用现成示例可以直接生成网页。换成自己的材料时，先核对每页的判断、数据来源和素材使用权。

在 Codex 中可以这样请求。

> 用 `$text-to-html` 把 `pilot.md` 整理成三页试点简报，供项目组决定范围和验收日期。先给我核对每页结论和来源，确认后再生成离线网页。

## 运行三页示例

需要 Node.js 20+ 和 Playwright Chromium。在 `text-to-html` 目录执行。

```bash
npm ci
npx playwright install chromium
node scripts/run-pipeline.mjs examples/minimal/presentation-plan.json ./output/web
```

打开 `output/web/index.html` 放映，查看 `speaker-notes.md` 阅读讲者备注。`preview/` 保存桌面、标准和移动视口的预览。复制或分享时保留整个输出目录。

## 从自己的讲稿起草

把第一条命令中的输入换成自己的 `.md` 或 `.txt` 文件。下面的示例保留原文结构，生成可预览的草稿。

```bash
node scripts/scaffold-plan.mjs examples/minimal/input.md draft-plan.json
node scripts/run-pipeline.mjs draft-plan.json ./output/preview --mode draft
```

草稿状态为 `pending`。按[计划契约](references/plan-contract.md)补齐受众、叙事、设计、来源和授权。宿主审核并锁定计划后，把正式运行命令中的示例路径换成审核后的 `presentation-plan.json`。计划字段 `version` 仍取 `"2.0.0"`。脚本不调用语言模型，也不会代填审批。

## 选择主题和文风

在审核前设置 `designIntent.themeId` 和 `designIntent.writing_style`。单页可用 `writing_style` 覆盖全稿设置。修改已审核的设计后需要重新确认。

| 主题 | 网格 | 适合的页面 |
| --- | ---: | --- |
| `swiss-data` | 12 列 | 数字、短标题、横向比较 |
| `keynote-black` | 12 列 | 深色背景上的单一结论 |
| `restrained-business` | 24 列 | 财务表格、分组对比 |
| `editorial-magazine` | 12 列 | 图文叙事、案例 |
| `hardware-bento` | 24 列 | 产品细节、规格与局部放大 |

| 文风 | 写法 |
| --- | --- |
| `executive-brief`（默认） | 标题直接给判断。每页最多 3 个信息块，每项最多 22 字 |
| `engineering-spec` | 说明边界、机制、实测值和代价，术语前后一致 |
| `editorial-minimal` | 每段写一个动作或事实，排版后不超过 3 行 |
| `product-keynote` | 每页只保留一个重点，按规则计数不超过 15 字 |

例如，标题可以直接写成「Q3 营收 4200 万，同比增 38%」。正文再说明哪个地区贡献了增量。只有原稿提供了这些数字才能使用。

`writing-report.json` 记录禁用词、句式、装饰符号和字数问题。新写或改写的文案按[写作规则](scripts/core/writing-styles/writing-policy.json)检查。逐字引文、注册名和代码只报告问题，保留原文。

## 交付前检查

1. 对照 `sources.json` 和 `asset-ledger.json` 核对数字、引文与素材。资源必须随包提供，禁止使用越界路径或符号链接。
2. 检查三种视口的预览。若 `visual-scorecard.json` 显示 `attention-required`，按[复核流程](references/review-and-delivery.md)逐项记录决定。
3. 确认 `qa-report.json` 的 `status` 和 `presentation-package.json` 的 `validation.status` 均为 `passed`。需要 PPTX 时，把完整目录交给 `html-to-pptx`，以 `presentation-package.json` 为入口。`slide-ir.json` 只用于核对内部布局。

[技能使用说明](SKILL.md) · [浏览器验收](references/browser-quality-gate.md) · [演示包协议](references/presentation-package-protocol.md)
