# Cognia 插件中心（`/plugins`）v2 全面改版项目计划

日期：2026-12-17  
基线核对：`f0fd0feb49`  
本地交互原型：`.cache/plugins-page-replica.html`（内置「现状 v1 / 改版 v2」实时切换，已通过 Playwright Chromium 亮暗色与三端视口验证）  
在线原型、可视化对比文档与项目计划文档：未随仓库发布，以本地交互原型和本文为准  
关联既有 ADR：`ADR-0209`（Cogpack / Cogset）、`ADR-0210`（Pi Package 承载）、`ADR-0196`（Rust crate 分层）、`ADR-0250`（模块所有权与 `audit:modules`）

---

## 1. 现状代码审计与核心改版决定

经全量代码核查（`app/(app)/plugins/*`、`components/plugins/*`、`components/feature-shell/*`、`hooks/plugins/*`、`stores/plugins/*`、`lib/plugin/*`、`src-tauri/tauri.conf.json`），当前 `/plugins` 存在 **8 类结构性短板**，v2 改版决策如下：

| 模块                          | 代码实测现状（v1 问题）                                                                                                                                                                                                                                                                                                                                        | v2 改版最终方案                                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. 顶栏与导航去重**         | `PluginPanelToolbar` 绕过 `FeaturePageHeader` 槽位（`@3xl` 错位、缺 Tooltip 与下拉箭头）；`CliStatusChip` 挤占 Library 工具条且与左侧「开发工具」入口重复；`plugin-library-row.tsx` 与 `plugin-signature-badge.tsx` 同用 `ShieldCheckIcon` 造成语义冲突；排序/来源沿用原生 `<select>`。                                                                        | 严格对齐 `FeaturePageHeader` 槽位顺序（`[刷新] → [Cogset ▾] → [检查更新 N] → [+ 安装 ▾]`）；顶部导航收敛为 4 项用户工作区，底部固定唯一开发者入口 **「● 开发工具 · Cognia CLI」**；权限数改 `KeyRoundIcon`、已验证签名改翠绿 `BadgeCheckIcon`；全量替换为 Cognia 自定义弹出菜单。                                                                                                                                 |
| **2. 概览富媒体与 Tauri CSP** | `PluginScreenshotGallery` 仅画无交互 `<img>` 条且市场详情未渲染；`tauri.conf.json:38` 设 `img-src 'self' data: blob:` 且未开 `assetProtocol`，导致第三方插件本地截图（`convertFileSrc` → `asset://`）与远程 HTTPS 图在桌面端被 CSP 静默拦截；README 相对路径 `./docs/*` 404、`untrusted` 未开启、`enableMermaid={false}`；宽屏右侧「关于/依赖/关键词」不吸顶。 | 宽屏右侧栏加 `@2xl/plugin-detail:sticky top-0 self-start`；本地媒体统一走 Rust IPC `plugin_read_entry_base64 → blob:`；第三方 README 强制 `untrusted={true}` + `enableMermaid={true}`，外链图片/视频默认启用防追踪占位（支持单次安全代理加载与外部观看）；**严格复用 `components/chat/renderers/*`**，禁止重复造轮子。                                                                                            |
| **3. 详情页 5 标签升级**      | **数据页**为 6 段纯文本堆叠无图表；**配置页**缺作用域、JSON 视图、单字段重置与凭证测通（`SecretInput` 未区分钥匙串与普通文本）；**能力页** 3 次重复渲染能力/贡献标签且无单能力控制；**权限页**缺态势总览、`allowedDomains` 编辑与内联分段策略。                                                                                                                | **数据**：复用 `components/ui/chart`（Recharts）构建 24h/7d/30d 观测台（KPI Sparkline、调用/异常面积图、延迟分位、2×2 配额环、Dexie 存储条、SVG 依赖拓扑、定时任务近 10 次健康条）；**配置**：全局/工作区作用域 + 表单/JSON + 凭证独立卡片（`$ENV` / 测试连接）+ 吸顶保存条；**能力**：上下文 Token 预算 + 单能力启停开关 + Schema 展开；**权限**：态势条 + 三态分段策略 + `allowedDomains` 白名单 + 内联审计流。 |
| **4. 核心弹窗与抽屉**         | 筛选抽屉维度浅、无实时计数；Cogset 缺工作区绑定与切换 diff；更新弹窗未前置展示 `UpdateScopeReview` 与 Cogset 锁定；安装入口割裂、卸载缺影响扫描。                                                                                                                                                                                                              | 升级高级多维筛选抽屉（5 快捷预设 + 7 维度多选 + 能力 OR/AND + 吸顶计数）、Cogset 3 标签管理器（成员锁版本 / 工作区一对一绑定与 `+N/-M` 切换差异 / 始终启用）、安全更新中心（权限扩大复核拦截 + 回滚快照）、三步安装向导与四宫格卸载影响扫描。                                                                                                                                                                     |
| **5. 发现市场（Discover）**   | `storeQuery` 在 `builtin`/`workspace`/精选视图下失效；`pluginLearningEngine.generateRecommendations`（`lib/plugin/utils/analytics.ts:409`）零 UI 调用；`RECOMMENDED_MARKETPLACE_SOURCES = []`；`plugin-marketplace-store.ts` 已持久化 `favorites` 等切片但未接线；缺 Cogpack 展示与发布推送。                                                                  | 全源统一检索；接线 `favorites` 与全源并排对比矩阵；接入本地仓库信号工作区推荐（隐私零上传、可关闭）；填充推荐 GitHub 目录源；新增订阅源温和发布推送条与 Ed25519 签名 **Cogpack v2** 货架。                                                                                                                                                                                                                        |
| **6. 多宿主 Agent 扩展包**    | `agent-packages-pane.tsx` 硬编码仅支持 Pi（`lib/pi-packages/`），而 `lib/plugin/convert/delivery.ts` 已定义 16 个 `PLUGIN_ECOSYSTEMS` 未联动。                                                                                                                                                                                                                 | 扩展为 **6 宿主中心**（`Pi / Claude Code / Codex CLI / Gemini CLI / OpenCode / Cursor`），提供统一上下文预算、同宿主/跨宿主重叠冲突图、单行直连 `lib/plugin/convert` 保真度评估与转换，以及 **Cogpack v2** 联合打包导出（兼容 ADR-0209）。                                                                                                                                                                        |
| **7. 治理中心（Governance）** | 5 个平级标签缺全局风险视图；`permission-guard.ts:84` 审计日志仅内存 200 条环缓冲；`rate-limiter.ts` 配额无治理 UI；切换 `Strict` 态势前看不到影响面。                                                                                                                                                                                                          | 重组为 **4 域**（`总览与风险` / `权限与信任` / `策略与限额` / `审计与运行态`）：新增 4 项 Posture KPI + 可一键处置风险队列、3 列信任账本、`Strict` 态势影响半径实时预览、可编辑 `PluginRateLimiter` 配额表，以及 Dexie 持久化审计与 CSV/JSON 导出。                                                                                                                                                               |
| **8. 开发工具（Devtools）**   | 6 张重卡片纵向堆叠 2400px，顶栏二级区闲置，卡片内部多层嵌套 Tab，热重载与监听目录分散在多处。                                                                                                                                                                                                                                                                  | 统一接入顶栏二级 **4 视图工作台**（`开发会话与热重载` / `清单校验与脚手架` / `托管 IDE 开发模式` / `API 与生命周期诊断`），消除嵌套 Tab，一屏闭环遥测条、8 阶段管线、合并热重载/监听与结构化日志流。                                                                                                                                                                                                              |

---

## 2. 严格复用现有仓库组件契约（零重复实现）

| v2 所需能力                    | 直接复用的现有组件 / 模块                                                                    | 模块边界与接入注意点                                                                                                                                                                            |
| ------------------------------ | -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **全屏图片灯箱**               | `components/chat/renderers/image-lightbox.tsx`（`ImageLightbox`）                            | 已支持键盘翻页、缩放、旋转、下载、焦点恢复与 `headerActions` 槽位；需在 `scripts/gates/module-ownership.json` 将其加入 `chat` 模块公开 `api`（或提炼至共享媒体层）并通过 `pnpm audit:modules`。 |
| **画廊 + README 统一灯箱集合** | `components/chat/renderers/message-image-collection.tsx`（`MessageImageCollectionProvider`） | 用其包裹 `PluginDetailOverview` 与 `PluginMarketplaceDetail`，画廊截图与 README 内嵌 `ImageBlock` 自动合入同一个灯箱翻页队列。                                                                  |
| **缩略图画廊 / 音视频播放**    | `components/chat/renderers/message-image-gallery.tsx`、`video-block.tsx`、`audio-block.tsx`  | 复用现有错误边界、进度条、静音、全屏与下载能力，不另写独立播放器。                                                                                                                              |
| **README 与 Mermaid 渲染**     | `components/chat/markdown-renderer.tsx`、`components/chat/renderers/mermaid-block.tsx`       | 已在 `PluginDetailOverview` 中引用；补传 `untrusted={source !== "builtin"}` 与 `enableMermaid={true}`，移除市场详情内层 `max-h-[40vh]` 滚动陷阱。                                               |
| **数据页可视化图表**           | `components/ui/chart.tsx`（shadcn Recharts `ChartContainer` / `ChartTooltip`）               | 面积图、延迟分位条与配额环图统一基于 Recharts 封装并配合 `next/dynamic` 懒加载。                                                                                                                |
| **跨生态保真转换与本地推荐**   | `lib/plugin/convert/delivery.ts`、`lib/plugin/utils/analytics.ts`（`pluginLearningEngine`）  | 直接消费既有 `PLUGIN_ECOSYSTEMS` / `PluginDeliveryAssessment` 与 `generateRecommendations`。                                                                                                    |

---

## 3. 整体排期与依赖拓扑（6 周 / M0–M3 / 12 个独立 PR）

```mermaid
gantt
  title Cognia /plugins v2 改版实施排期（6 周）
  dateFormat  YYYY-MM-DD
  axisFormat  W%W

  section M0 基线与壳层对齐
  PR-01 ADR-0271 与模块 API 导出         :m0a, 2026-12-21, 2d
  PR-02 顶栏槽位/去重导航/图标与下拉      :m0b, 2026-12-22, 3d
  PR-03 概览吸顶/Tauri IPC媒体/README沙箱 :m0c, 2026-12-23, 3d

  section M1 详情页与核心弹窗
  PR-04 富媒体画廊与聊天灯箱复用          :m1a, after m0a, 4d
  PR-05 数据页 Recharts 观测图表与拓扑    :m1b, after m0b, 5d
  PR-06 配置/能力/权限三标签全面升级      :m1c, after m0b, 6d
  PR-07 筛选/Cogset/更新/安装/卸载弹窗群  :m1d, after m0b, 6d

  section M2 四大工作区重构
  PR-08 Discover 全源检索/推荐/Cogpack v2 :m2a, after m1a, 5d
  PR-09 多宿主 Agent 中心与生态互转       :m2b, after m0a, 8d
  PR-10 Governance 4域与 Dexie 持久化     :m2c, after m1c, 6d
  PR-11 Devtools 4视图工作台重构          :m2d, after m0b, 5d

  section M3 联调验收与发布
  PR-12 三端 E2E/Tauri Smoke/双语与发布   :m3a, after m2a, 5d
```

---

## 4. 分阶段 WBS 与 PR 拆分清单

### M0（Week 1）：架构协议定稿与壳层对齐

| PR        | 任务目标                                                                                                           | 涉及核心文件 / 路径                                                                                                                                                                                                                                                                          | 验收标准                                                                                                                                                                                                                        |
| --------- | ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **PR-01** | 编写 **ADR-0271**（Cogpack v2 Schema、6 宿主 Agent 适配器契约、审计持久化与媒体 IPC 协议）并开放共享媒体模块出口   | `docs/content/docs/{en,zh}/adr/0271-*.md`<br/>`scripts/gates/module-ownership.json`                                                                                                                                                                                                          | 双语 ADR 落盘且 `pnpm --filter docs typecheck` 通过；`chat/renderers/*` 共享媒体文件加入导出白名单并通过 `pnpm audit:modules`。                                                                                                 |
| **PR-02** | 顶栏对齐 `FeaturePageHeader` 槽位、左侧导航去重（底部固定唯一「开发工具 · Cognia CLI」）、图标消歧与自定义下拉替换 | `components/plugins/plugin-panel.tsx`<br/>`components/plugins/plugin-panel-toolbar.tsx`<br/>`components/plugins/plugin-nav-sidebar.tsx`<br/>`components/plugins/library/plugin-library-row.tsx`<br/>`components/plugins/plugin-card.tsx`<br/>`components/plugins/plugin-signature-badge.tsx` | 顶栏 `@2xl` 响应对齐；`devtools` 入口全局唯一；`KeyRoundIcon`（敏感琥珀）与 `BadgeCheckIcon`（已验证翠绿）语义清晰；列表/市场排序筛选无原生 `<select>`；附 co-located 单测。                                                    |
| **PR-03** | 概览宽屏右侧栏吸顶 + Tauri 本地媒体 IPC 安全读取 + 第三方 README 沙箱加固                                          | `components/plugins/detail/plugin-detail-overview.tsx`<br/>`lib/plugin/bridge/plugin-file-path.ts`<br/>`crates/`（含文件体积上限与 MIME 白名单校验）                                                                                                                                         | 宽屏滚动右侧「关于/依赖/关键词」零漂移；第三方插件本地媒体通过 `plugin_read_entry_base64 → blob:` 正常显示不受 CSP 拦截；第三方 README 启用 `untrusted={true}` 与 `enableMermaid={true}`；`pnpm audit:rust-architecture` 通过。 |

### M1（Week 2–3）：详情页 5 标签与核心弹窗升级

| PR        | 任务目标                                                                | 涉及核心文件 / 路径                                                                                                                                                                                                                                                                       | 验收标准                                                                                                                                                                                                                                                 |
| --------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **PR-04** | 概览与市场详情富媒体画廊（复用 `chat/renderers/*`）+ 外部媒体防追踪占位 | `components/plugins/_shared/plugin-screenshot-gallery.tsx`<br/>`components/plugins/detail/plugin-detail-overview.tsx`<br/>`components/plugins/marketplace/plugin-marketplace-detail.tsx`                                                                                                  | 复用 `MessageImageCollectionProvider` / `ImageLightbox` / `MessageImageGallery` / `VideoBlock`；兼容 `manifest.media[]` 与 `screenshots[]`；移除市场详情内层 `max-h-[40vh]` 滚动容器；外链图片/视频默认占位且支持单次加载或外部打开。                    |
| **PR-05** | 数据标签页可视化观测台与依赖拓扑重构                                    | `components/plugins/detail/plugin-detail-data.tsx`<br/>`components/plugins/detail/plugin-analytics.tsx`<br/>`components/plugins/detail/plugin-resource-manager.tsx`<br/>`components/plugins/detail/plugin-dependency-graph.tsx`                                                           | 基于 `components/ui/chart`（Recharts）实现 24h/7d/30d 切换、KPI Sparkline、调用/失败面积图、P50–P99 延迟分位、2×2 配额环图、Dexie 存储构成条、快照时间线、定时任务近 10 次健康条与 SVG 依赖拓扑；图表按需懒加载。                                        |
| **PR-06** | 配置、能力、权限三标签页深度升级                                        | `components/plugins/detail/plugin-config-form.tsx`<br/>`components/plugins/detail/plugin-detail-configure.tsx`<br/>`components/plugins/detail/plugin-detail-capabilities.tsx`<br/>`components/plugins/detail/plugin-detail-permissions.tsx`                                               | **配置**：全局/工作区作用域、Form/JSON 双向同步、字段级重置、凭证独立卡片（`$ENV` + 测试连接）、底部吸顶保存条与 Python 宿主操作；**能力**：Token 预算、单能力启停、Schema 展开；**权限**：风险态势条、三态分段策略、`allowedDomains` 管理与内联审计流。 |
| **PR-07** | 核心弹窗与抽屉交互升级（筛选 / Cogset / 更新 / 安装 / 卸载 / 宽屏权限） | `components/plugins/dialogs/plugin-filter-sheet.tsx`<br/>`components/plugins/cogsets/cogset-manager-dialog.tsx`<br/>`components/plugins/dialogs/plugin-update-dialog.tsx`<br/>`components/plugins/dialogs/plugin-delete-dialog.tsx`<br/>`components/plugins/plugin-permission-review.tsx` | 高级筛选支持 5 快捷预设 + 7 维度多选实时计数 + OR/AND；Cogset 覆盖成员/工作区绑定与 `+N/-M` 切换差异/始终启用；更新弹窗前置展示变更日志、Cogset 锁定、`UpdateScopeReview` 与自动回滚；统一三步安全安装向导与四宫格卸载影响评估。                         |

### M2（Week 4–5）：四大核心工作区重构

| PR        | 任务目标                                                                 | 涉及核心文件 / 路径                                                                                                                                                                                                                           | 验收标准                                                                                                                                                                                                   |
| --------- | ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **PR-08** | 发现市场统一检索、收藏、本地工作区推荐、推送与 Cogpack v2 货架           | `components/plugins/marketplace/plugin-marketplace.tsx`<br/>`hooks/plugins/use-plugin-marketplace.ts`<br/>`stores/plugin-runtime/plugin-marketplace-store.ts`<br/>`lib/plugin/package/recommended-marketplace-sources.ts`                     | 全源统一检索；接线 `favorites` 与全源并排对比；调用 `pluginLearningEngine.generateRecommendations` 呈现本地可关闭推荐；填充推荐 GitHub 源、上线发布推送横幅与 Cogpack v2 货架及清单预览导入。              |
| **PR-09** | 多宿主 Agent 扩展包中心（6 宿主）+ 冲突图 + 跨生态互转与 Cogpack v2 打包 | `components/plugins/agent-packages/*`<br/>`lib/pi-packages/*`（扩展为多宿主适配层）<br/>`crates/`（本机多宿主路径只读探测）<br/>`components/plugins/dialogs/plugin-conversion-dialog.tsx`                                                     | 探测 `Pi / Claude Code / Codex CLI / Gemini CLI / OpenCode / Cursor`；提供统一上下文预算、跨宿主重叠冲突图、直连 `lib/plugin/convert` 16 生态保真转换与 Cogpack v2 联合签名导出；桌面与 Web 边界降级清晰。 |
| **PR-10** | 治理中心 4 域重组 + Dexie 审计持久化与限额配置                           | `components/plugins/governance/*`<br/>`lib/db/schema.ts`（递增 `CURRENT_SCHEMA_VERSION`）<br/>`lib/data-governance/table-catalog.ts`（补齐 `CORE_TABLE_NAMES`）<br/>`lib/plugin/security/{permission-guard,rate-limiter,security-posture}.ts` | 重组为 `总览与风险 / 权限与信任 / 策略与限额 / 审计与运行态`；运行 `pnpm db:governance:write` 同步治理清单；Strict 态势切换前展示影响半径；支持可编辑配额与审计 CSV/JSON 导出。                            |
| **PR-11** | 开发工具 4 视图工作台重构                                                | `components/plugins/devtools/plugin-devtools-pane.tsx`<br/>`components/plugins/devtools/plugin-dev-session-workbench.tsx`<br/>`components/plugins/devtools/managed-ide/managed-ide-dev-mode-card.tsx`                                         | 接入顶栏二级 4 视图（会话热重载 / 清单脚手架 / 托管 IDE / API 诊断），消除卡片内多层嵌套 Tab；整合热重载与监听目录、新增 CLI 脚手架生成器与独立托管 IDE Broker 调试台。                                    |

### M3（Week 6）：三端适配、E2E 回归与发布

| PR        | 任务目标                                                           | 涉及核心文件 / 路径                                                                                                                                                                                                          | 验收标准                                                                                                                                                                                                |
| --------- | ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **PR-12** | 移动端抽屉对齐、Playwright E2E 补齐、Tauri 真壳 Smoke 与 Changeset | `components/mobile/plugins/plugins-mobile-body.tsx`<br/>`tests/e2e/plugin-ui-surfaces.spec.ts`<br/>`tests/e2e/plugins/{responsive,style-containment}.spec.ts`<br/>`i18n/messages/{en,zh-CN}/plugins/*`<br/>`.changeset/*.md` | 补齐 390px/900px/1440px 响应式与核心用户路径 E2E；`pnpm test:e2e:build && pnpm test:e2e:static` 通过；桌面 Tauri 真壳完成 IPC 媒体、多宿主探测与热重载 Smoke 验证；提交 `cognia-next` minor changeset。 |

---

## 5. 风险矩阵与回滚策略

| 风险项                                  | 级别 | 预防与缓解措施                                                                                                                                                                     | 降级 / 回滚方案                                                                            |
| --------------------------------------- | ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| **Dexie Schema 并发版本号冲突**         | 高   | PR-10 合并前按 `dexie-migration` 规范即时核对最新 `CURRENT_SCHEMA_VERSION`（当前 `280`），递增版本号、补齐 `CORE_TABLE_NAMES` 并执行 `pnpm db:governance:write`。                  | 审计持久化保留内存 200 条环双写兜底，新表异常时自动降级不中断权限判定。                    |
| **Tauri 桌面端 CSP 与大体积媒体 OOM**   | 高   | 插件本地媒体全部走 Rust `plugin_read_entry_base64 → blob:`（强校验 MIME 白名单与单文件大小上限，组件卸载释放 `URL.revokeObjectURL`）；外链媒体默认防追踪占位、按需经安全代理拉取。 | 单张媒体加载失败独立降级为错误占位卡片，绝不阻塞概览与 README 渲染。                       |
| **跨模块引用触发 `audit:modules` 失败** | 中   | M0（PR-01）先行维护 `scripts/gates/module-ownership.json` 并运行 `pnpm audit:modules` 确认零违规。                                                                                 | 若团队不希望扩大 `chat` 公开导出面，则将无状态媒体原语下沉至共享目录后再双端引用。         |
| **外部 Coding Agent 配置格式升级漂移**  | 中   | 6 个宿主适配器彼此隔离、只读探测优先、容忍未知字段与未安装态，解析逻辑放在独立 `crates/` 模块并附 fixture 单测。                                                                   | 单个宿主探测失败仅该宿主标签降级显示「配置不可解析 / 未安装」，不影响 Pi 与其他宿主。      |
| **静态导出与移动端包体膨胀**            | 低   | Recharts 图表与 Mermaid 统一经 `next/dynamic`（`ssr: false`）懒加载；Node 依赖登记至 `next.config.ts` 的 `NODE_ONLY_MODULES`。                                                     | 移动端默认优先展示核心 KPI 与操作抽屉，图表按需展开，通过 `pnpm lint:static-export` 守门。 |

---

## 6. 强制工程门禁与上线前验收清单（DoD）

每个 PR 合并前必须满足以下全部适用门禁（遵循 `AGENTS.md` Working Rules）：

- [ ] **单元测试（Working Rule 3）**：所有新建或改动源码文件均有同目录 co-located `*.test.ts(x)` 或 Rust `#[cfg(test)]`；`pnpm audit:colocated-tests` 与 `pnpm test:changed` 通过。
- [ ] **双语国际化（Working Rule 4）**：新增文案同步写入 `i18n/messages/en/plugins/*` 与 `i18n/messages/zh-CN/plugins/*`，运行 `pnpm i18n:build && pnpm i18n:build:check && pnpm lint:i18n` 通过，禁止刷新 baseline 掩盖新问题。
- [ ] **类型、Lint 与架构门禁**：`pnpm lint`、`pnpm typecheck`、`pnpm audit:modules`、`pnpm audit:rust-architecture`、`pnpm lint:static-export`、`pnpm audit:public-entry` 全部通过。
- [ ] **静态导出与 E2E 验收**：`pnpm test:e2e:build && pnpm test:e2e:static` 通过，覆盖桌面（1440px）、平板（900px）、移动（390px）与亮暗主题。
- [ ] **Tauri 桌面真壳 Smoke**：在真实桌面壳验证本地插件媒体 IPC 加载（无 CSP 报错）、多宿主 Agent 探测与开发模式热重载。
- [ ] **版本变更记录（Working Rule 6）**：按用户可见变更提交 `pnpm changeset`（`cognia-next`，`minor`）。
