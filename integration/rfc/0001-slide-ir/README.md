# RFC 0001 · v3.0 的 SlideIR 与独立安装

三个技能使用同一套 SlideIR 数据结构，各自携带运行所需的文件。文本和图片可以独立生成演示包，HTML 转换器读取演示包后重新测量页面。运行时无需从仓库根目录或其他技能加载代码。

[最终验收](final-acceptance.md) · [数据契约](contract.md) · [设计与文风](design.md) · [验收标准](acceptance.md) · [原始提案与预算推导](https://github.com/jinbaozi/pptx-creator/blob/0a5aaafe026363f5d9e390ed081af8aa85d8b694/integration/rfc/0001-slide-ir/README.md)

## 数据在哪里交接

| 数据 | 版本 | 用途 |
| --- | --- | --- |
| `presentation-plan.json` | `2.0.0` | 文本技能读取经过审核的计划、来源和素材记录 |
| [SlideIR](../../../skills/text-to-html/schemas/slide-ir.schema.json) | `1.0.0-draft.1` | 在技能内部记录画布、坐标、样式、对象、资源和修改关系 |
| [presentation-package.json](../../protocol/presentation-package.schema.json) | `1.0.0` | 跨技能交接已通过检查的 HTML、资源及其摘要 |

公开命令接收原始输入或受支持的演示包。`slide-ir.json` 用于定位问题，不能直接提交给转换命令。接收端检查版本、验证状态、资源路径和摘要后，独立测量 DOM 和回渲结果。

## 从输入到输出

| 路径 | 关键代码 | 可以核对的证据 |
| --- | --- | --- |
| 文本 → HTML | [计划解析](../../../skills/text-to-html/scripts/parsers/text/plan.mjs)、[主题](../../../skills/text-to-html/scripts/core/design-system/themes.json)、[文风](../../../skills/text-to-html/scripts/core/writing-styles/writing-policy.json)、[网页渲染](../../../skills/text-to-html/scripts/renderers/html/document.mjs) | 来源、审批、字数、网格和三种视口的预览 |
| HTML → PPTX | [布局快照](../../../skills/html-to-pptx/scripts/parsers/html/slide-ir.mjs)、[原生对象映射](../../../skills/html-to-pptx/scripts/renderers/pptx/project.mjs) | 浏览器布局框、PPTX 几何、字体、局部图片和逐页差异 |
| 图片 → PPTX | [识别与分层](../../../skills/image-to-pptx/scripts/analyze_images.py)、[图层快照](../../../skills/image-to-pptx/scripts/parsers/image/slide-ir.mjs)、[对象重建](../../../skills/image-to-pptx/scripts/renderers/pptx/image.mjs) | OCR 观测框、字形、掩码、像素归属和修改记录 |

HTML 和图片共用 [PPTX 写入模块](../../../skills/html-to-pptx/scripts/renderers/pptx/package.mjs)。对象绑定和部分绘制逻辑各自保留。需要改写 XML 时，每批最多处理 4 页。最终 ZIP 以流写入临时文件后再重命名，前面的 PptxGenJS 步骤仍需整包内存。

HTML 导出的每次尝试保存在 `evidence/attempt-N/`。图片重建使用 `reports/attempt-N/`。排查文字移位时，先核对源字形和测量框，再对照本次快照、PPTX 对象和回渲。只比较布局框会漏掉字体替换造成的可见偏移。

## 修改共享文件

[复制清单](../../contracts/copies.json)记录六份文件的维护目录、接收方、依赖和 SHA-256。每份文件只在维护目录修改。

| 维护目录 | 文件 | 同步到 |
| --- | --- | --- |
| `skills/text-to-html` | `schemas/slide-ir.schema.json` 与 `scripts/core/ir/` 下的 `value.mjs`、`geometry.mjs`、`snapshot.mjs`、`repair.mjs` | 两个 PPTX 技能 |
| `skills/html-to-pptx` | `scripts/renderers/pptx/package.mjs` | 图片技能 |

在仓库根目录安装依赖。修改维护源后执行 `npm run sync:copies`，将维护源、同步副本和清单一同提交。只查看一致性时，运行 `npm run check:copies` 即可。

```bash
npm ci
npm run check:copies
node integration/rfc/0001-slide-ir/verify.mjs
npm run test:integration
```

[验证脚本](verify.mjs)检查 Schema、[文本](examples/text.json)、[HTML](examples/html.json)和[图片](examples/image.json)样例、跨字段约束、配色对比度、文风阈值与预算。检查通过只说明契约成立，渲染效果仍要对照实际输出。

修改依赖、打包或交接协议后，另跑独立构建与组合测试。

```bash
npm run package:skills
npm run verify:skills
npm run test:composition
```

[隔离安装检查](probe-packages.mjs)另需三个技能的 npm 缓存。它会比较两次构建的摘要，在独立目录里安装并测试每个技能。回退时恢复同一提交的完整技能目录、清单和锁文件，重新生成输出。

## 已测结果与未达目标

2026 年 12 月 12 日在同一台主机上逐项运行公开命令。基线为 `69f7f69`，运行版本为 `5d303db`。以下为单次记录。

| 项目 | 基线 | 当前实测 |
| --- | ---: | ---: |
| 50 页文本计划转 HTML | 22.717 秒 | 18.014 秒 |
| 50 页 HTML 转 PPTX | 82.252 秒 | 19.919 秒 |
| 同一张图重复输入 50 次 | 超时 | 37.852 秒，250 个可编辑文字框 |
| HTML 单页文字最大偏移 | 7.00 px | 1.00 px |
| 图片单页文字最大偏移 | 82.10 px | 1.00 px |
| 生产代码物理行数 | 43,098 | 45,370 |

重复图片共用 OCR 结果，每页独立建立掩码和对象。该耗时不能代表 50 张不同图片。55 张独立合成图在原尺寸、零修复条件下均未通过全部质量检查。候选文件中，560 个标注文字块有 390 个精确匹配。两份单页样例的整页 RGB SSIM 都未达到 0.98。

代码量统计包含各技能的发行副本。原[分组预算](budget.json)为 21,300 行，减半上限为 21,549 行，实际超出上限 23,821 行。完整路径与原始摘要见[源码清单](inventory.csv)。

[阶段一基准](baseline.csv) · [前后对照](final-benchmarks.csv) · [55 张图的逐项评分](final-images.csv) · [独立分发初测](checks.txt)

## 实施记录

- [核心与独立安装](implementation.md)记录快照、引用和副本同步。
- [文本排版与交接](text-implementation.md)记录主题、文风和浏览器测量。
- [HTML 原生导出](html-implementation.md)记录字形、表格、图表和局部检查。
- [图片分层重建](image-implementation.md)记录 OCR、像素归属和字体求解。
