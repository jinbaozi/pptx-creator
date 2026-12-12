# 阶段三首批实施记录

2026-12-12 · 基准 69f7f69 · 实现截至 5a55a9d · 分支 refactor/slide-ir

**三包已能独立加载同一份 SlideIR 契约。文本草稿开始报告文风问题。** 三个正式渲染流程尚未切换至 SlideIR。图片示例仍未达到现有视觉门槛，当前版本不可作为三包验收通过的发行版。

后续提交、新版排版和实测数据见[文本渲染与 PPTX 联测](text-implementation.md)。以下保留首批实现时的状态。

## 分工和进度

| 顺序 | 状态 | 已提交与剩余工作 |
|---|---|---|
| 01 共享核心与独立安装 | 首批完成 | fa5077c、1b66943、acdb645。版本、结构、引用、摘要、冻结、几何、文字修复事务、复制校验和隔离验证。物理文件、字体和像素归属仍须由技能适配器验证 |
| 02 设计与文风 | 基础模块完成 | ae3c0e7、d8b1076。五套候选主题、四种文风、IR 与静态 HTML 检查。原八套主题锁保持有效。新主题仍需进入排版和审批流程 |
| 03 文本转 HTML | 已开始 | 5a55a9d。脚手架和草稿预览返回 writingReport。下一步将计划、来源与锁映射至 draft，完成排版实测与 HTML 渲染。需复核正文、署名、页首标签、移动阅读和审批失效 |
| 04 HTML 转 PPTX | 待实施 | 批量采集 DOM，分离行距缺省值和显式值，复用原生输出与等价比图。验证实际字形、表格、图表和 SVG |
| 05 图片转 PPTX | 待实施 | 把锚点和字体修复接入实际分析、重建与回渲，再处理 OCR 批次、像素归属和超时 |
| 06 删除与验收 | 待实施 | 逐条替换并删除通过等价测试的旧路径。复测 1、20、50 页及完整视觉集，复核行数、速度、可编辑性和全部交接路径 |

## 源码和运行边界

- [主文件](../../../skills/text-to-html/scripts/core/ir/)与[结构契约](../../../skills/text-to-html/schemas/slide-ir.schema.json)放在文本包内。其余两包各自持有完整副本。[复制清单](../../contracts/copies.json)登记文件、消费者、导入与摘要。只改主文件，显式执行同步。只读校验在构建、验包前执行。当前覆盖静态 ESM 和 JSON，Python 与渲染器依赖闭包在后续引入时扩展。
- [snapshot](../../../skills/text-to-html/scripts/core/ir/snapshot.mjs) 生成内部候选，支持限制为 resolved。快照检查重复键、有限数、字素边界、表格覆盖、图表摘要、局部降级区域等。深度上限 96，单表最多 100 万格。真实资源内容、授权、拼图遮挡及 Office 输出仍依赖外层检查。公开交接协议保持 presentation-package 1.0.0。
- [repairText](../../../skills/text-to-html/scripts/core/ir/repair.mjs) 支持文本框宽度、字号和字距。调用方提供旧摘要、证据、旧值、数值范围与重测函数。回归用例中左锚点 x=104，宽 394 → 556。字号 16.5 → 18.81 pt，其他对象不变。候选返回失效项，外层还须重算并复核，未自动晋级。该用例使用测试度量，不能推断原图片已修好。
- [候选主题](../../../skills/text-to-html/scripts/core/design-system/compile.mjs)在 1280 × 720 画布上生成 12 或 24 列网格、字阶、行高、字距、回退栈和配色。70 个静态色对最低 6.3998∶1。透明、渐变与图片上的实际对比度需渲染后测量。
- [规则](../../../skills/text-to-html/scripts/core/writing-styles/writing-policy.json)默认 executive-brief，正文每条 22 字，最多三个信息块。product-keynote 全页 15 字。只有可信查询回传可核对的来源与原文时才豁免紧接数字的单位或把逐字内容降为提示。独立命令默认保守检查，不自动批准引文、删改原文或跳过人工判断。HTML 检查关闭页面脚本与外部资源，适用于静态结构和内联样式。运行时样式、动态生成节点和移动断行留给浏览器 QA。
- [计划解析](../../../skills/text-to-html/scripts/parsers/text/plan.mjs)在脚手架和 draft 预览中输出位置与原因，不在日志回显正文。检查未修改获批计划、草稿状态、正式交付规则或输出协议。仓库三页示例计划命中 3 处，静态 HTML 另命中 3 个页首标签和 3 个页码。

## 验证结果

| 检查 | 结果 |
|---|---|
| 结构契约与规则 | 3 份原始夹具、23 个拒绝用例、5 个主题草稿和 70 组色对通过 |
| 仓库治理、独立性、打包和验包 | 均通过。两次构建同一技能的 SHA-256 一致。修复了原文本包缺少 layout-archetypes 目录的问题，逐项检查 14 个定义 |
| 解包目录离线安装与单元测试 | 文本 103、HTML 60、图片 31，合计 194 项通过。每包均独立加载 3 份 IR 夹具 |
| 浏览器、视觉回归与 Python | 文本 7 + 2，HTML 8 + 7，图片 Python 87 项通过。本轮未跑完整图片视觉语料 |
| 源目录隔离转换 | 文本和 HTML 通过。图片完成安装后进入转换，未通过视觉门槛 |
| 集成 | 79 项通过，1 项需显式运行。显式组合测试改动前后均为 2 项通过、1 项失败 |
| 组合路径 | 文本 → HTML → PPTX 通过。图片独立转换失败，余下 3 条未运行。失败目录没有 final.pptx |

图片样例返回 E_QUALITY_GATE。SSIM 为 0.90406463，要求至少 0.94。OCR 字符错误率 0.15331，框交并比 0.512874，色差 P95 为 14.209254，高置信文字召回率 0.8。四个候选均因 E_FONT_INVENTORY 被拒绝，与阶段一一致。保留原阈值和失败证据。

| 运行源码物理行 | 阶段一 | 当前 | 差额 |
|---|---:|---:|---:|
| text-to-html | 8,705 | 9,414 | +709 |
| html-to-pptx | 20,667 | 21,049 | +382 |
| image-to-pptx | 13,726 | 14,108 | +382 |
| 合计 | 43,098 | 44,571 | +1,473 |

按阶段一口径统计三包 scripts 下执行源码及文本包 assets/deck.js、deck.css，逐文件按 splitlines 计空行和注释。三包副本全部计入。当前共 121 个文件，较基准增加 3.42%。距离 21,549 行上限仍需净减 23,022 行。本轮未对三条生产路径做同负载的性能复测。

## 复查命令

在已安装根依赖的仓库执行。隔离复查需要本地 npm 缓存，真实转换另需各包运行依赖。

~~~sh
npm run check:copies
node integration/rfc/0001-slide-ir/verify.mjs
npm run test:integration
npm run package:skills
npm run verify:skills
node integration/rfc/0001-slide-ir/probe-packages.mjs
npm run test:composition
~~~

只有修改共享主文件后才运行 npm run sync:copies，再审阅所有副本及清单。以下命令在 skills/text-to-html 内执行。前两条使用已知含问题的仓库样例，预期退出码为 1。格式或运行异常为 2。

~~~sh
node scripts/verify/lint_text.mjs examples/minimal/presentation-plan.json --format json
node scripts/verify/lint_text.mjs examples/minimal/generated/index.html --format json
node scripts/verify/lint_text.mjs ../../integration/rfc/0001-slide-ir/examples/text.json
~~~
