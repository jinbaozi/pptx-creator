# RFC 0001 · 三个技能怎样共用 SlideIR

只安装 `image-to-pptx`，也能从截图生成 PPTX。它用到的坐标计算、快照校验和文件写入代码都在自己的目录里。维护者只改一处源码，打包前把指定文件同步到需要它们的技能。

这样做有个代价。相同源码在仓库里占了多份，统计代码量时每份都要算。`v3.0` 三个技能共 45,370 行，超过了原定的减半上限。

[最终验收](final-acceptance.md) · [数据契约](contract.md) · [设计与文风](design.md) · [验收标准](acceptance.md) · [原始提案与预算推导](https://github.com/jinbaozi/pptx-creator/blob/0a5aaafe026363f5d9e390ed081af8aa85d8b694/integration/rfc/0001-slide-ir/README.md)

## 导出 PPTX 应该传哪个 JSON

把 `text-to-html` 的输出交给 `html-to-pptx` 时，传 `presentation-package.json`，并保留它旁边的网页和资源。图片技能生成的可选 HTML 包也按这个约定交接。

三个文件各有用途，版本号也分别维护。

| 文件 | 版本 | 谁在使用 |
| --- | --- | --- |
| `presentation-plan.json` | `2.0.0` | 文本技能读取已经审核的内容、设计、来源和授权 |
| [slide-ir.json](../../../skills/text-to-html/schemas/slide-ir.schema.json) | `1.0.0-draft.1` | 技能内部记录某次排版的画布、对象、坐标、样式、素材和修改关系 |
| [presentation-package.json](../../protocol/presentation-package.schema.json) | `1.0.0` | 接收方检查演示包的协议、状态、资源路径和摘要 |

转换命令不接收 `slide-ir.json`。即使演示包里附有这份快照，HTML 转换器也会在当前环境重新测量 DOM。字体一变，同样大小的文本框里就可能多出一行字。

## 出现偏移时从哪里查

先比较原文和导出后的字形。文字框坐标相同，字形仍可能因字体替换而移动。再找到对应尝试的 `slide-ir.json`，对照浏览器或 OCR 的测量记录、PPTX 对象和回渲图。

| 问题 | 从哪段代码查起 | 对照材料 |
| --- | --- | --- |
| 讲稿在手机上多换了一行 | [计划解析](../../../skills/text-to-html/scripts/parsers/text/plan.mjs)、[主题](../../../skills/text-to-html/scripts/core/design-system/themes.json)、[文风](../../../skills/text-to-html/scripts/core/writing-styles/writing-policy.json)、[网页渲染](../../../skills/text-to-html/scripts/renderers/html/document.mjs) | 审核后的计划、字数与网格设置、三种尺寸的预览 |
| 网页转成 PPTX 后标题移位 | [布局快照](../../../skills/html-to-pptx/scripts/parsers/html/slide-ir.mjs)、[原生对象映射](../../../skills/html-to-pptx/scripts/renderers/pptx/project.mjs) | `evidence/attempt-N/` 下的布局、几何和局部差异 |
| 截图重建后数字重叠 | [识别与分层](../../../skills/image-to-pptx/scripts/analyze_images.py)、[图层快照](../../../skills/image-to-pptx/scripts/parsers/image/slide-ir.mjs)、[对象重建](../../../skills/image-to-pptx/scripts/renderers/pptx/image.mjs) | `reports/attempt-N/` 下的识别框、字体、掩码和像素归属记录 |

两个转换器各自完成对象绑定和部分绘制，共用 [PPTX 写入模块](../../../skills/html-to-pptx/scripts/renderers/pptx/package.mjs)。需要改写 XML 时，每批最多处理 4 页。最终 ZIP 以流写入临时文件，写完再改名。估算峰值内存时还要算上 PptxGenJS 先生成的整包缓冲区。

## 改共享文件时，先找维护目录

[复制清单](../../contracts/copies.json)列出了六个文件的维护者、接收方、依赖和 SHA-256。比如要改坐标换算，在文本技能里改 `geometry.mjs`，再同步给两个 PPTX 技能。

| 维护目录 | 改哪些文件 | 谁接收副本 |
| --- | --- | --- |
| `skills/text-to-html` | `schemas/slide-ir.schema.json` 和 `scripts/core/ir/` 下的 `value.mjs`、`geometry.mjs`、`snapshot.mjs`、`repair.mjs` | `html-to-pptx` 和 `image-to-pptx` |
| `skills/html-to-pptx` | `scripts/renderers/pptx/package.mjs` | `image-to-pptx` |

在仓库根目录运行 `npm ci`。改完维护目录下的文件，执行 `npm run sync:copies`，把源码、同步副本和清单一起提交。只核对现有副本时，跳过同步，直接运行下面的检查。

```bash
npm run check:copies
node integration/rfc/0001-slide-ir/verify.mjs
npm run test:integration
```

[验证脚本](verify.mjs)用[文本](examples/text.json)、[HTML](examples/html.json)和[图片](examples/image.json)样例核对 Schema、字段间约束、配色对比度、文风阈值和预算。要确认实际版式，还得运行转换命令，看生成的页面。

改过依赖、打包方式或交接协议，再运行下面三条命令。

```bash
npm run package:skills
npm run verify:skills
npm run test:composition
```

[隔离安装脚本](probe-packages.mjs)需要三个技能的 npm 缓存。它会比对两次构建的摘要，然后在独立目录安装和测试每个技能。需要回退时，从同一提交恢复完整技能目录、复制清单和锁文件，重新生成输出。

## 实测结果怎么读

2026 年 12 月 12 日在同一台机器上逐项运行公开命令，每项测一次。基线为 `69f7f69`，运行版本为 `5d303db`。

| 项目 | 基线 | 本轮 |
| --- | ---: | ---: |
| 50 页文本计划转 HTML | 22.717 秒 | 18.014 秒 |
| 50 页 HTML 转 PPTX | 82.252 秒 | 19.919 秒 |
| 同一张图重复输入 50 次 | 超时 | 37.852 秒，250 个可编辑文字框 |
| HTML 单页文字最大偏移 | 7.00 px | 1.00 px |
| 图片单页文字最大偏移 | 82.10 px | 1.00 px |
| 生产代码物理行数 | 43,098 | 45,370 |

**重复图片只做一次 OCR。** 每一页仍会单独生成掩码和对象。换成 50 张不同的图片，不能沿用表里的耗时估计。

**偏移和相似度要分开看。** 两份单页样例的最大文字偏移都降到了 1 px，整页 RGB SSIM 仍低于 0.98。另测 55 张合成图，按原尺寸关闭自动修复后，首轮均未通过全部检查。候选文件里的 560 个标注文字块有 390 个精确匹配。

**代码减半的目标没有达到。** [分组预算](budget.json)合计 21,300 行。按基线减半，上限是 21,549 行，实际超出 23,821 行。各文件的原始路径、行数和摘要见[源码清单](inventory.csv)。

[阶段一基准](baseline.csv) · [前后对照](final-benchmarks.csv) · [逐图评分](final-images.csv) · [独立分发初测](checks.txt)

## 实施记录

[核心与独立安装](implementation.md) · [文本排版与交接](text-implementation.md) · [HTML 原生导出](html-implementation.md) · [图片分层重建](image-implementation.md)
