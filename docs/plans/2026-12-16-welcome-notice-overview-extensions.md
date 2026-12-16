# 欢迎页提示、丰富速览与扩展点实施计划（ADR-0270 修订 2026-12-16）

日期：2026-12-16
关联：[ADR-0270](../content/docs/en/adr/0270-the-home-starts-a-new-task-and-every-entry-has-one-place.md) 文末修订 A1–A5；[ADR-0225](../content/docs/en/adr/0225-the-tray-panel-is-a-glance-surface-assembled-from-modules.md) 2026-12-16 修订；上一份计划 [2026-12-12-home-and-shell.md](./2026-12-12-home-and-shell.md)。

## 背景与决定

2026-12-16 评审已上线的欢迎页，提出三个问题：缺模型卡片和页面不协调；丰富模式内容太少；首页没有扩展点。用可点击原型比较了四种提示位置（A 融进输入框、B 只改工具栏、C 问候下胶囊、D 用接入方式替换建议）和两种丰富布局（R1 速览卡片、R2 双栏），使用者确认：

| 项       | 决定                                                                                          |
| -------- | --------------------------------------------------------------------------------------------- |
| 缺模型   | A + D：首次运行占用起手建议行（三种接法），之后用输入框顶边提示条；模型芯片显示「未连接模型」 |
| 丰富模式 | R1：日期后一行摘要 + Glance 速览网格，复用托盘和手机的模块与布局编辑器，删除 `WelcomeStats`   |
| 扩展     | 桌面丰富模式用 Glance；提示队列；起手建议贡献点；新增 `welcome.section` 扩展点                |
| 推进     | 先修订 ADR、使用者审过再实现                                                                  |

约束沿用上一份计划：

- **每阶段完整交付。** 双语 i18n 改 `i18n/messages/{en,zh-CN}/**` 后运行 `pnpm i18n:build`；新增或改动的组件都带同目录测试；不留占位实现。
- **死代码直接删除。** 被替代的组件、属性、设置项和测试一起删掉，不做兼容层。
- **每个面向用户的阶段一份 changeset**（`cognia-next`，minor）。
- **改 `packages/plugin-contract/src/**` 会使 authoring kit pin 失效**（W4–W6 会改），合入后重建 kit 并更新 `authoring-kit.lock.json`。
- **工作树是共享的。** 只暂存、提交自己改过的路径。2026-12-16 工作树里有别的会话删除 `app/(app)/tray-panel/` 等窗口路由的改动，本计划不碰这些文件。
- **分层。** `chat` 是 kernel，`onboarding` 是 shell，`subscription` 是 kernel，`glance` 是模块行（无清单）。kernel 不能引用 shell 或模块：缺模型来源由外壳挂载，模块贡献由外壳从生成的注册表挂载。

## 现状核对

以下在 `dev` 的 `c945a28799` 上核对过。

| 位置       | 代码事实                                                                                                                                                                                                                                                                                                                               |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 缺模型卡片 | `components/onboarding/welcome-no-model-card.tsx`（`GuideCallout`，`tone="brand"`），手机版 `components/mobile/chat/welcome-model-notice.tsx`；外壳传 `welcomeNotice` / `welcomeSendBlocked` 给 `ChatView`，再到 `EmptyChatState` 的 `noticeSlot`。                                                                                    |
| 模型芯片   | `components/chat/composer/model-picker.tsx`；缺模型时仍显示默认模型名。                                                                                                                                                                                                                                                                |
| 接法       | 设置流程的模型步骤 `components/onboarding/steps/provider-step.tsx`：订阅登录（Claude Pro/Max、ChatGPT Plus/Pro、OpenCode Zen）、API 密钥、本机运行分组。`onboardingHref(focus)` 只认 `model` / `task` 两种 focus（`lib/onboarding/route.ts`）。                                                                                        |
| 首次运行   | `OnboardingProgress.completedAt`（`packages/plugin-contract/src/types/agent-config/onboarding.ts`），设备本地。                                                                                                                                                                                                                        |
| 丰富模式   | `EmptyChatState` 的 `statsSlot` = `<WelcomeStats />`（`components/chat/welcome/welcome-stats.tsx`），偏好在 `AppSettings.welcomeStats`（`packages/plugin-contract/src/lib/chat/welcome-stats-prefs.ts`），设置页恢复入口在 `components/settings/personalization-card.tsx`。                                                            |
| Glance     | 模块 `components/glance/modules/*`；`GlanceStack`（纵向堆叠）；快照来源 `useGlanceSources`（`hooks/glance/use-glance-sources.ts`，设置页预览已在主窗口里用）；布局 `trayPanelLayout`、`mobileGlanceLayout`；预设与规范化 `lib/glance/presets.ts`（新增条目追加为隐藏）；插件条目由编辑器列出、默认隐藏（`glance-layout-editor.tsx`）。 |
| 手机首页   | `components/mobile/glance/mobile-glance-home.tsx`，`speaksOnHome` 在这里。                                                                                                                                                                                                                                                             |
| 额度       | `lib/glance/build-quota.ts`：读数按 `${provider}:${providerAccountId}` 归档，`exceeded` 窗口使状态为 `exhausted`。                                                                                                                                                                                                                     |
| 扩展点     | `packages/plugin-contract/src/lib/plugin/contracts/plugin-points.ts` 没有 `welcome.*`；欢迎页输入框挂了 `chat.input.*`（`composer.tsx`、`composer/bottom-toolbar.tsx`）；`pnpm audit:slots` 检查挂载与 `binding`。                                                                                                                     |
| 模块清单   | UI 清单只有 `slots`、`settingsSections`、`effects`（`lib/modules/manifest-types.ts`）；注册表由 `scripts/build/gen-module-registry.mjs` 生成。                                                                                                                                                                                         |

## 分阶段

### W0 核对（不改产品代码，结论写回本计划）

1. **额度路由能否对上读数。** 输入框所选模型最终走的 provider 和账户，能否得到 `build-quota.ts` 的同一个键。对不上就停在这里，带证据回来问使用者（ADR 修订已写明）。
2. **贡献注册表怎么到达欢迎页。** 参照 `components/modules/slots.tsx` 读取 `slots` 的方式，确定 `welcomeNotices`、`welcomeStarters` 由谁读取、挂载，满足 G2（kernel 不引用模块和 shell）。
3. **`start` 模块四项的信号。** 连接模型、打开项目文件夹、在群聊里 @ Agent、创建定时任务，每一项都要能在主窗口快照里构建（Glance 模块只读快照，不读 store）。哪一项没有可靠信号就回来问。
4. **第一个真实的起手建议贡献。** 从现有清单模块（`components/*/module.ui.ts`）里挑一个提示能端到端完成的（Agent 有对应工具），记下证据。
5. **网格排布。** `GlanceStack` 加网格变体，还是欢迎页自己按模块尺寸排网格；模块尺寸到列跨度的映射。

### W1 提示队列与缺模型（A1、A2）

- **队列（chat）：** 提示数据类型（标题、说明、`blocksSend`、操作）、按 id 和优先级的队列 store、`useWelcomeNotice`、输入框顶边提示条组件（上下文条上方、同一边框，收起动画尊重减少动态效果）。`EmptyChatState` 删除 `noticeSlot`；`ChatView`、`ChatPaneGroup` 删除 `welcomeNotice` / `welcomeSendBlocked`，发送拦截改读队列。
- **缺模型来源（外壳）：** 桌面和手机外壳挂载，读 `useLiveModelAccess`；首次运行（无 `completedAt`）时把起手建议行换成三张接法卡片，否则走提示条。
- **模型芯片与发送：** 缺模型时芯片显示「未连接模型」（虚线、钥匙），点开是三种接法；禁用的发送按钮有悬停说明和 `aria-describedby`。
- **onboarding 路由：** focus 增加接法（订阅、密钥、本机），模型步骤按它预选分组。
- **模块贡献：** UI 清单新增 `welcomeNotices`（类型、`define` 校验、生成注册表、`MODULES.md`、`check-modules` 门禁），外壳挂载；本阶段没有模块贡献者时，用门禁和注册表生成测试覆盖。
- **删除：** `WelcomeNoModelCard`、`components/mobile/chat/welcome-model-notice.tsx` 及其测试和文案。
- **测试：** 队列排序与拦截、提示条、芯片、首次运行切换、两个外壳的挂载、路由 focus 解析。

### W2 额度提示（A1 第二个来源，取决于 W0-1）

- subscription 读数 → 当前路由对应的读数为 `exhausted` 时上报提示：重置时间 + 「换个模型」（打开模型选择）。不拦发送。
- 测试：对应成功 / 对不上 / 读数过期三种情况。

### W3 起手建议贡献（A4）

- UI 清单新增 `welcomeStarters`（id、Lucide 图标名、标题和提示 i18n 键、`context`、`order`），生成注册表，`MODULES.md` 和门禁。
- 欢迎页合并：内置编码类 / 通用类排序 10–40，贡献按 `order` 插入；显示前四条，其余在「更多建议」弹层；点击只填入。`chat-view.tsx` 里输入框提示词的兜底改读合并后的列表。
- W0-4 选定的真实贡献随本阶段上线。
- 测试：上下文过滤、排序、溢出、群聊与角色示例仍然优先。

### W4 丰富模式速览（A3）

- **plugin-contract：** `GlanceHomeSettings` 与 `AppSettings.welcomeGlanceLayout`；删除 `welcomeStats` 与 `welcome-stats-prefs`。
- **lib/glance：** 规范化与默认（`fleet`、`recents`、`agenda`、`quota`、`usage` 显示，`activity`、`pet` 隐藏，不提供 `quick`）；`speaksOnHome` 从手机移到这里共用，手机首页改用它。
- **欢迎页：** 桌面丰富模式用 `useGlanceSources` 的快照绘制网格；「自定义」打开 `GlanceLayoutEditor`（可从托盘或手机复制）；日期后摘要（`fleet` 计数，卡片在屏时点击滚动到它）。
- **删除：** `components/chat/welcome/welcome-stats.tsx` 及测试、`statsSlot`、设置页里使用概览的恢复入口和文案。
- **测试：** 规范化、隐藏规则、网格、摘要、编辑器接线、设置页改动。

### W5 「上手」模块（A3）

- `GlanceModuleId` 增加 `start`（plugin-contract），构建器 `lib/glance/build-start.ts`，模块组件 `components/glance/modules/glance-start-module.tsx`。
- 所有界面的编辑器都可添加；两个欢迎页默认显示；四项全部完成或被隐藏后不再出现。
- 测试：每一项的判定、全部完成后消失、手机与桌面默认值。

### W6 `welcome.section` 扩展点（A5）

- `plugin-points.ts` 登记 `welcome.section`：`ui-slot`、`block`、`binding` 为 `components/chat/empty-state.tsx`、文档与 `requiredTests`。
- `EmptyChatState` 在丰富模式末尾挂 `<PluginExtensionSlot point="welcome.section" />`；精简模式不挂。
- 插件作者文档（文档站扩展点页）补充这一项；`pnpm audit:slots` 通过。
- 测试：只在丰富模式挂载；模块 `slots` 贡献能渲染。

### W7 验收

- **每阶段：** 受影响套件的单元测试、`pnpm typecheck`、`pnpm lint`、`pnpm audit:colocated-tests`、`pnpm audit:modules`、`pnpm lint:i18n`、`pnpm i18n:build:check`；W6 加 `pnpm audit:slots`。
- **文档：** `pnpm docs:build`（ADR-0270、ADR-0225 修订和扩展点文档）。
- **E2E：** 找出依赖 `welcome-no-model`、`WelcomeStats`、丰富模式的用例并更新；静态构建上跑 `pnpm test:e2e:changed`。
- **浏览器验收：** 1440、900、390 三种宽度：缺模型（首次运行 / 之后）、连接后提示条收起、丰富模式速览与自定义、新用户「上手」、`welcome.section` 挂载。开 dev server 前确认磁盘空间。
- **桌面壳：** Tauri 冒烟检查欢迎页两种模式。
- **kit：** 合入后按 `cognia-plugins` 的流程重建 authoring kit。

## 暂不做

- 插件贡献起手建议、插件贡献提示。
- 对话内输入框的警告（保持现状）。
- 问候区和精简模式的扩展点。

## 进度

| 阶段                             | 状态   | 提交 |
| -------------------------------- | ------ | ---- |
| ADR-0270 / ADR-0225 修订、本计划 | 待审   | —    |
| W0 核对                          | 未开始 | —    |
| W1 提示队列与缺模型              | 未开始 | —    |
| W2 额度提示                      | 未开始 | —    |
| W3 起手建议贡献                  | 未开始 | —    |
| W4 丰富模式速览                  | 未开始 | —    |
| W5 「上手」模块                  | 未开始 | —    |
| W6 `welcome.section`             | 未开始 | —    |
| W7 验收                          | 未开始 | —    |
