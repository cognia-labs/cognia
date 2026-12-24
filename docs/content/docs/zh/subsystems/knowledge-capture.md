---
title: 个人知识捕获
description: ADR-0060 一并引入的三个模块 —— 捕获（按指纹去重、由网页阅读器或 OCR 富化的剪藏）、网页阅读器本身（定制抓取器优先于通用抽取），以及注意力雷达（对已捕获内容的周期性 LLM 报告）。
---

# 个人知识捕获

<Status variant="beta">Beta · ADR-0060 · capturedItems v97 · radarReports v96</Status>

<TLDR>
  三个模块协同处理知识捕获。**捕获**把一个已确认的候选变成持久化条目 ——
  按指纹去重、富化、保存（`lib/capture/capture-manager.ts`）。
  富化环节遇到 URL 时会调用**网页阅读器**。它会在通用抽取**之前**先试定制抓取器，
  因为对少数几个站点而言，定制抓取器的抽取效果优于通用抽取。
  **注意力雷达**随后按间隔对累积的条目跑 `collect → generate → persist`，产出一份 LLM 报告 ——
  并带有守卫：当新材料不足以抵偿 token 成本时，跳过整轮处理。
</TLDR>

<StatGrid>
  <Stat label="Dexie 表" value="2" hint="capturedItems v97 · radarReports v96" />
  <Stat label="平台抓取器" value="3" hint="微信 · X/Twitter · YouTube" />
  <Stat label="雷达阶段" value="3" hint="collect → generate → persist" />
  <Stat label="富化路径" value="2" hint="URL 阅读器 · OCR" />
</StatGrid>

设计动机见 [ADR-0060](../adr/0060-personal-knowledge-capture-and-insights) —— 三者是在同一个决策中一并引入的。

## 捕获：指纹、富化、保存

`captureManager` 接收一个已确认的 `CaptureCandidate`，产出持久化的 `CapturedItem`。表上的指纹索引（`capturedItems: "&id, capturedAt, kind, sourceApp, fingerprint"`）让去重成为一次查找而非一次扫描 —— 同一段内容剪藏两次不会产生两条记录。

富化为剪藏内容补充信息：URL 由网页阅读器处理，图片由 OCR 处理。`enrich.ts` 以注入式 `EnrichDeps` 接收依赖，生产接线由 `buildEnrichDeps()` 提供 ——因此 manager 无需网络、也无需 OCR 引擎即可测试。

```
lib/capture/
  capture-manager.ts   # 去重 → 富化 → 保存
  detect.ts            # detectKind · buildTextCandidate
  enrich.ts            # enrichCandidate · buildEnrichDeps
lib/db/captured-items.ts · packages/plugin-contract/src/types/capture/ · stores/capture/ · hooks/capture/
components/capture/ · src-tauri/src/capture/
```

## 网页阅读器：定制抓取器优先

`scrapePlatform`（`lib/web/reader/dispatch.ts`）会在 `web_fetch` 的通用「抓取 + 抽取」路径**之前**被尝试。对微信文章、X/Twitter 长帖与 YouTube 页面，定制抓取器能返回通用抽取无法提供的干净 Markdown。其余站点则返回 `null`，调用方回落到本地抽取 —— 若结果仍过于稀薄，再回落到 Jina。

这个先后顺序就是全部路由规则：定制 → 本地通用 → 远程兜底，只有上一步未提供结果时，才进入下一步。

```
lib/web/reader/
  dispatch.ts      # 主机名 → 抓取器路由
  jina.ts          # 远程兜底
  types.ts
  platform-scrapers/  wechat.ts · x-twitter.ts · youtube.ts
lib/web/web-tools-core.ts
packages/document/.../html-parser.ts
```

## 注意力雷达：带守卫，而非无脑定时

`radar-runner.ts` 编排 `collect → generate → persist`。多久跑一次完全由定时任务决定。如果雷达或它的计划在此期间被关闭，或者刚刚才产出过一份报告，定时运行就不再产出报告。条目少于 `RADAR_MIN_ITEMS` 时，任何运行都不产出报告，除非其中有待办事项或来自已连接账号的信号。没有产出报告的运行会说明原因（`RadarSkipReason`），「没有可报告的内容」与「某个来源读取失败」是两种不同的结果。它解析模型的方式与会话标题生成器一致，都经由 `buildUtilityLlmClient()`，因此一份后台报告绝不会悄悄消耗主聊天提供方的额度。

`collect.ts` 返回条目，同时返回每个来源的覆盖情况：已读取、被截断或失败。提示词和保存的报告也带着这份覆盖情况。待办事项来自 `lib/db/obligations.ts`，与「待我处理」列表用的是同一份读取。它们有自己的名额，彼此之间无论措辞多相似都不会合并。其余名额留给知识类条目：`prefilter.ts` 的 `selectKnowledge()` 按重要度选取，并略过与已选条目重复的内容，因此计算量随名额增长，而不是随全部条目数的平方增长。

```
lib/radar/
  radar-runner.ts     # collect → generate → persist，含守卫
  collect.ts          # 汇集条目 + computeHeatmap
  prefilter.ts        # 重要度 · 近重复 · 选取
  generate.ts  prompts.ts
  radar-cron-bridge.ts   # 保存设置，并让定时任务与之保持一致
  suggestions.ts      # 仍待决定的建议，以及决定本身
  briefing-notice.ts  # 定时报告的不含内容的通知
lib/db/radar-reports.ts · packages/plugin-contract/src/types/radar/
components/radar/radar-settings-section.tsx · components/radar/radar-panel.tsx
lib/scheduler/executors/radar-report-executor.ts
```

报告有自己的设置区「设置 → 注意力雷达」，由雷达模块的 UI 清单（`components/radar/module.ui.ts`）贡献。`radar-panel.tsx` 展示最新报告、「立即运行」按钮以及采集与调度设置。它原先放在桌宠控制台的「扩展」标签页里，新报告还会弹出一个桌宠气泡；ADR-0273 把两者都删除了。现在，定时运行产出的报告如果带有可执行建议，会发出一条不含内容的通知，点开就是「待我处理」中这份报告的建议（`briefing-notice.ts`）；报告正文从不进入通知。

## 相关文档

<Cards>
  <Card title="ADR-0060" href="../adr/0060-personal-knowledge-capture-and-insights" description="覆盖三个模块的决策记录" />
  <Card title="OCR" href="./ocr" description="另一条富化路径" />
  <Card title="调度器" href="./scheduler" description="驱动雷达 cron 桥的地方" />
</Cards>
