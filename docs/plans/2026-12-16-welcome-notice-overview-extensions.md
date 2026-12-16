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

### W0 核对（2026-12-16 完成，不改产品代码）

1. **额度路由对得上。** `components/chat/header-account-switcher.tsx` 已经按 ADR-0028 的顺序算出实际账户：订阅 provider 由 `useSubscriptionProviders` / `subscriptionAccountProviderFor` 得出，账户 = 对话 `accountId` ?? 角色 `accountIdOverride` ?? `defaultAccountIds[provider]` ?? `useAccounts(provider).activeAccountId`；走手动密钥时没有账户，也就没有额度读数。`build-quota.ts` 的键是 `quotaKey(account.provider, account.providerAccountId)`，provider 与 `useAccounts` 同一套 id。结论：W2 可做，先把这段计算抽成共用 hook，账户切换器和额度来源一起用它。
2. **注册表分层。** `modules`、`chat`、`plugin` 都是 kernel，kernel 之间可以互相引用。欢迎页可以像 `components/modules/slots.tsx` 那样读 `activeUiModules()`（`components/modules/registry.ts`，`experimental` 模块自动不参与），自己挂载 `welcomeNotices` 来源、合并 `welcomeStarters`。缺模型来源读 `useLiveModelAccess`（`hooks/onboarding`，属于 shell），只能由外壳挂载。Glance（模块）组件和 `useGlanceSources` 不能被 chat 引用，所以桌面速览和手机一样由外壳渲染、以属性传进欢迎页（手机现在用 `welcomeExtras.quickActions` 传 `MobileGlanceHome`）。`check-modules.mjs` 对 UI 清单各字段有专门校验，新字段要补对应校验。
3. **「上手」的信号。** 使用者 2026-12-16 确认改为三项：打开项目文件夹（工作区有根目录，`stores/project/project-store.ts` 的 `roots`）、在群聊里开始一个对话（对话列表里有群聊对话且有 `lastMessageAt`，`SESSION_LIST_FIELDS` 含 `kind`、`teamId`、`lastMessageAt`）、创建一个定时任务（定时任务存在，`build-agenda.ts` 已读取）。去掉「连接模型」（欢迎页提示负责，且模型可用性属于 onboarding shell）；「@ Agent」改为「开始一个对话」（判断是否 @ 过要扫描消息正文，没有可靠信号）。ADR 已同步。
4. **第一个真实的起手建议。** `project-coordinator`（`stable`）的工具在有对话和项目时可用（`when: { requires: ["session", "project"] }`），`propose_threads` 先列出建议的并行对话再由使用者确认（`consent: "allow"`）。贡献一条 `workspace` 上下文的建议，大意「把这个项目接下来要做的拆成几条并行对话，先列给我确认」。W3 用真实模型在浏览器里走通一次再提交。
5. **网格。** `GlanceStack` 已有 `variant: "cards"`（手机首页用，每个模块一张卡）。加 `variant: "grid"`：同样的卡片放进容器查询网格，`expanded` 占两列，`compact`、`standard` 占一列。

### W1 提示队列与缺模型（A1、A2）

- **队列（chat）：** 提示数据类型（标题、说明、`blocksSend`、操作）、按 id 和优先级的队列 store、`useWelcomeNotice`、输入框顶边提示条组件（上下文条上方、同一边框，收起动画尊重减少动态效果）。`EmptyChatState` 删除 `noticeSlot`；`ChatView`、`ChatPaneGroup` 删除 `welcomeNotice` / `welcomeSendBlocked`，发送拦截改读队列。
- **缺模型来源（外壳）：** 桌面和手机外壳挂载，读 `useLiveModelAccess`（W0-2：只有外壳能读）；首次运行（无 `completedAt`）时把起手建议行换成三张接法卡片，否则走提示条。
- **模型芯片与发送：** 缺模型时芯片显示「未连接模型」（虚线、钥匙），点开是三种接法；禁用的发送按钮有悬停说明和 `aria-describedby`。
- **onboarding 路由：** focus 增加接法（订阅、密钥、本机），模型步骤按它预选分组。
- **模块贡献：** UI 清单新增 `welcomeNotices`（类型、`check-modules` 校验、`MODULES.md`），欢迎页从 `activeUiModules()` 读取并挂载（W0-2）；本阶段没有模块贡献者，用门禁和注册表测试覆盖。
- **删除：** `WelcomeNoModelCard`、`components/mobile/chat/welcome-model-notice.tsx` 及其测试和文案。
- **测试：** 队列排序与拦截、提示条、芯片、首次运行切换、两个外壳的挂载、路由 focus 解析。

**W1 实际落地（e8d21b5977）与上面的出入：**

- `components/mobile/chat/welcome-model-notice.tsx` 没有删，改成转出 onboarding 的来源组件：app shell 只能经手机外壳碰到 onboarding（W0-2 的分层）。
- 「是否首次运行」放在 `hooks/onboarding/use-setup-status.ts` 的 `useSetupCompleted`，来源组件不直接读设置 store（G7 设置 store 引用数不涨）。
- `lib/chat` 属于 kernel，模块可以直接引用，所以 `module-ownership.json` 只把 `hooks/chat/use-welcome-notice.ts` 列为 `api`。
- 接法参数是 `?focus=model&way=subscription|key|local`；密钥和本机两种直接打开填密钥面板（本机预选 Ollama 并填好地址），订阅打开选择页。
- 浏览器（独立模式）只给密钥和本机两种接法；卡片列数跟接法数走。
- 提示条在窄宽度只留标题（说明在手机宽度隐藏、中等宽度省略），出现和收起按高度动画，减少动态效果时直接切换；对话里的输入框始终包一层，提示条消失时输入框不会重新挂载。
- 未发布的 `.changeset/welcome-no-model-card.md` 并入 `welcome-model-notice.md`，免得更新日志写一张已经不存在的卡片。
- 验证：相关 23 个测试文件 850 项里 845 项通过，失败的 5 项在 `composer.test.tsx`，换回 HEAD 的 `composer.tsx` 同样失败，来自其他会话未提交的附件改动；`audit:modules` 剩下的 G3 报错是其他会话的 squads → terminal 引用。浏览器在 1440 / 900 / 375 宽度看过首次运行卡片、提示条、芯片菜单、发送按钮说明和两种接法的跳转。

### W2 额度提示（A1 第二个来源，取决于 W0-1）

- 把 `header-account-switcher.tsx` 里的实际账户计算抽成共用 hook（W0-1），账户切换器改用它。
- 额度来源：所选模型的实际账户对应的读数为 `exhausted` 时上报提示：重置时间 + 「换个模型」（打开模型选择）。不拦发送。走手动密钥时不上报。
- 测试：对应成功 / 对不上 / 读数过期三种情况。

**W2 实际落地（5b6e5429a7）与上面的出入：**

- 额度提示不进队列：路由是每个窗格自己的（对话的账户、角色、草稿模型），由窗格用 `hooks/chat/use-welcome-quota-notice.ts` 算出，`useCurrentWelcomeNotice(local)` 按优先级和队列里的提示比较（额度 900，缺模型 1000 仍然优先）。
- 共用 hook 是 `lib/subscription/core/hooks.ts` 的 `useEffectiveSubscriptionAccount`，拆成纯函数 `resolveEffectiveSubscriptionAccount`（加 `findSubscriptionDefinition`）和 hook；账户切换器的测试整体 mock 了这个模块，mock 里组合真实的纯函数。
- 除了手动密钥，以下情况也不上报：Auto、群聊、外部运行时、Host 承接的对话、角色还没加载完。
- 「读数过期」定为最短查询间隔的三倍（15 分钟），常量 `LIMITS_READING_STALE_MS` 放在 `lib/subscription/limits/exhaustion.ts`，Glance 额度卡片的过期窗口改读同一个常量。重置时间已过的计量不算；重置时间取用完的计量里最晚的一个，有一个没给就显示「没有给出恢复时间」。
- 只读已有的读数，不主动刷新；相对时间只在有用完的计量时每 30 秒更新一次。
- 「换个模型」通过 `ComposerHandle.openModelPicker()` 点输入框自己的模型按钮（`data-model-select-trigger`），弹层和手机抽屉都和点按一样打开。
- 验证：相关 10 个测试文件 419 项里 414 项通过，失败的 5 项还是 `composer.test.tsx` 里其他会话的附件 / 转交改动；`audit:modules` 剩下的 G3 报错仍是 squads → terminal。浏览器用 Tauri stub（订阅账户）加预置的 `providerLimits` 读数在真实页面上看过：提示条出现、「换个模型」打开模型选择、有内容时发送可用；别的账户的读数和过期读数都不显示。

### W3 起手建议贡献（A4）

- UI 清单新增 `welcomeStarters`（id、Lucide 图标名、标题和提示 i18n 键、`context`、`order`），生成注册表，`MODULES.md` 和门禁。
- 欢迎页合并：内置编码类 / 通用类排序 10–40，贡献按 `order` 插入；显示前四条，其余在「更多建议」弹层；点击只填入。`chat-view.tsx` 里输入框提示词的兜底改读合并后的列表。
- 欢迎页从 `activeUiModules()` 读取贡献（W0-2）。
- 第一个真实贡献：`components/project-coordinator/module.ui.ts` 的一条 `workspace` 建议（W0-4），真实模型走通后提交。
- 测试：上下文过滤、排序、溢出、群聊与角色示例仍然优先。

**W3 实际落地（29f25358d8）与上面的出入：**

- **W0-4 的结论有误。** `propose_threads` 和其余协调工具只提供给「已开启协调的工作区里的协调者对话」（`toolFamily.surface` → `projectRoleToolsApply`），欢迎页新开的普通对话拿不到，那条建议发出去会落空。使用者 2026-12-16 选定改由 artifacts 贡献「做个小工具」（`context: "any"`，`order: 35`，两种上下文里都排第 4 位，原第 4 条进「更多建议」）。
- **新增可选字段 `setting`。** 关掉「Agent 创建产物」（`artifacts.agentAuthoring = false`）时这一轮没有产物工具，使用者选择加一个设置条件：指向一个默认开启的布尔设置，读到 `false` 时不显示这条建议。门禁检查它从 `AppSettings` 的键开始；ADR A4 和 `MODULES.md` 已同步。
- **门禁多查一项：** 标题和提示键必须在每种语言的生成目录里都有文案（`check-modules` 新增 `messages` 词表）。
- **不需要新的生成注册表：** 和 `welcomeNotices` 一样，欢迎页读已有的 UI 注册表（`activeUiModules()`）。
- **列表由窗格算好再传进去：** 欢迎页代码不碰设置 store（G7 不涨），`chat-view.tsx` 读出各建议依赖的设置，用 `useWelcomeStarters` 算出列表，作为 `starters` 传给 `EmptyChatState`；`EmptyChatState` 删掉 `workspaceAvailable`，不再自己挑内置组。纯排序在 `lib/chat/welcome-starters.ts`，内置组和读注册表的 hook 在 `components/chat/welcome/welcome-starters.ts`。界面自带的 `override.samples`（工作流、Agent Builder）仍然全部放在这一行，不进「更多建议」。
- **「更多建议」是一个 ⋯ 图标按钮**（名称和提示都是「更多建议」），写成文字时它和 ✕ 在桌面宽度也会挤到第二行。菜单里选中后等菜单关闭再填入输入框，否则菜单的焦点陷阱会把焦点从输入框拉回去。1440 宽时通用组这一行仍放不下 ✕（需要 724px，列宽 704px），✕ 换到下一行；编码组在 W3 之前就是这样。
- **提示词点名「产物」。** 真实模型第一次收到「做一个可以在这里直接用的番茄钟」时，回复说聊天里不能运行按钮、给了一个要另存的 HTML 文件，没有调用 `artifact_create`：Cognia 循环默认不带产物路由提示（`build-options.ts` 只在 `agentAuthoring === true` 时加），这个条件影响每一轮，另一个会话正在改 `resolveSendOptions`，所以没在这里动。提示改成「做一个番茄钟产物……」后，模型调用了 `artifact_create`，产物在回复里和产物面板里都能预览。
- **修复 W1、W2 的聚合文案顺序。** 那两次提交把新键插进 `i18n/messages/{en,zh-CN}.json` 时没按构建的排序，干净检出时 `i18n:build:check` 会失败；这次通过仓库自己的 `serialize()` 写聚合，并用 `build-messages` 对提交树重建核对过。
- 验证：相关 6 个测试文件 252 项通过，门禁测试 98 项通过；`audit:modules` 剩下的 G3 报错仍是其他会话的 squads → terminal 引用。浏览器：预览里看过这一行、「更多建议」菜单、选中后填入并聚焦输入框、「做个小工具」填入；真实模型在独立的 Playwright 配置里经临时中转（用完即停）走通。模型用的是代理目录里的 `gpt-6.1-sol`：浏览器里的 OpenAI 模型选择只列目录模型，`gemini-4-neon` 要先配置自定义提供方。第一次发送撞上已知的 X4（开发服务器上 `goal/active-goal` 贡献 2000 ms 超时），重发后正常。

### W4 丰富模式速览（A3）

- **plugin-contract：** `GlanceHomeSettings` 与 `AppSettings.welcomeGlanceLayout`；删除 `welcomeStats` 与 `welcome-stats-prefs`。
- **lib/glance：** 规范化与默认（`fleet`、`recents`、`agenda`、`quota`、`usage` 显示，`activity`、`pet` 隐藏，不提供 `quick`）；`speaksOnHome` 从手机移到这里共用，手机首页改用它。
- **GlanceStack：** 新增 `variant: "grid"`（W0-5）。
- **欢迎页：** 速览组件放在 glance 一侧，由桌面外壳渲染并以属性传进 `ChatView`（W0-2，和手机的 `welcomeExtras.quickActions` 同一方式）；它用 `useGlanceSources` 的快照绘制网格。「自定义」打开 `GlanceLayoutEditor`（可从托盘或手机复制）。日期后摘要用 `fleet` 计数，卡片在屏时点击滚动到它；摘要数字也由外壳传入。
- **删除：** `components/chat/welcome/welcome-stats.tsx` 及测试、`statsSlot`、设置页里使用概览的恢复入口和文案。
- **测试：** 规范化、隐藏规则、网格、摘要、编辑器接线、设置页改动。

**W4 实际落地（d3c7a8d07b）与上面的出入：**

- **欢迎页有自己的预设表**（`lib/glance/home-layout.ts`），不复用托盘的：托盘的四个预设都带 `quick`，而且按纵向列表排。欢迎页的网格宽时两列、`expanded` 占两列，每个预设都排满整行；默认（Balanced）是运行中、最近、计划、额度各一列，用量占两列。
- **摘要在卡片隐藏时也有。** 欢迎页的构建总是带上 `fleet`（`homeSourceConfig`），卡片隐藏或安静时摘要是纯文本，卡片在网格里时每一部分是按钮，滚动并聚焦到运行中卡片。先聚焦再滚动：先滚动再 `focus()` 会让 Chromium 打断平滑滚动，卡片停在原处。
- **托盘的请求执行器移到 `lib/glance/desktop-requests.ts`。** 欢迎页（glance 模块）不能引用 initializers 外壳，所以把路由、额度、桌宠和插件动作抽成两边共用的执行器；布局请求由各自的界面处理，欢迎页没有宽度、高度和委派栏，这三种请求返回 `errors.requestFailed`。
- **外壳经 `welcomeExtras` 传入。** 桌面外壳调用 `useWelcomeGlanceSlots`，把速览节点和摘要放进 `welcomeExtras.overview` / `.summary`，经 `ChatPaneGroup` 传给每个窗格；内嵌的 `ChatPane`（Agent 构建器、工作台聊天）不再显示概览。速览挂载时才登记，精简模式、对话中或窗口隐藏时不构建。
- **一并删除** `useActivityStats`（只有 `WelcomeStats` 用它）和 `chat.empty.stats` 文案；`SectionHeading` 留下，速览的标题和「自定义」用它。设置页的恢复入口只管起手建议；「丰富」的说明改为日期、摘要和速览。
- **子系统文档** `subsystems/tray-panel` 中英文各加「桌面欢迎页」一节和代码位置。
- 验证：相关 Jest 2290 项通过；唯一失败是 `tray-panel-settings.test.tsx` 期望默认宽度 `standard`，代码与 HEAD 都是 `wide`，两个文件都没改过，W4 之前就存在。tsc、eslint、prettier、`lint:i18n`、`i18n:build:check`、`lint:claude-md`、`gen-settings-sync --check`、`audit:colocated-tests` 通过；`audit:modules` 只剩其他会话的 squads → terminal G3，`settingsStoreImporters` 降到 531。浏览器（1280 宽）：新设备上运行中、最近、用量安静不显示，计划和额度两列；写入一条运行中的工作流后摘要出现「1 task running」，运行中卡片加入网格，点击摘要在 600 高的视口里把卡片滚到可见并聚焦；「自定义」对话框在网页版没有托盘复制、手机复制按钮禁用并有说明，添加桌宠、应用 Usage first 后网格立即更新，刷新后仍保留。

### W5 「上手」模块（A3）

- `GlanceModuleId` 增加 `start`（plugin-contract），构建器 `lib/glance/build-start.ts`，模块组件 `components/glance/modules/glance-start-module.tsx`。
- 三项：打开项目文件夹、在群聊里开始一个对话、创建一个定时任务（W0-3），信号进 `useGlanceSources` 的快照。每项带一个入口：打开文件夹、打开群聊欢迎页、新建定时任务。
- 所有界面的编辑器都可添加；两个欢迎页默认显示；三项全部完成或被隐藏后不再出现。
- 测试：每一项的判定、全部完成后消失、手机与桌面默认值。

**W5 实际落地（7ca1a4e512）与上面的出入：**

- **`start` 没有所属界面**（`owner: null`），不能按工作区限定，排在 `GLANCE_MODULE_IDS` 末尾。配对手机不从桌面取它（不在 `GLANCE_HOST_MODULES`），每台设备按自己的状态判断；远程请求白名单不变。
- **做不到的一步不列出。** 打开文件夹只在本机能选文件夹（Tauri 或已配对主机提供 `fs_list_workspace_dir`）或已有带根目录的工作区时列出，网页版因此只有两步；定时任务只在调度器跑在本机时列出；群聊总是列出，没有群聊时入口改为「创建群聊」，打开设置 › 群聊。`useCanOpenFolder` 从 `workspace-picker-list.tsx` 移到 `hooks/workspace/use-can-open-folder.ts` 共用。
- **定时任务只算用户自己的。** 浏览器里打开 `/scheduler` 后这一步立刻变成完成：调度器会种入系统维护任务（`createdBySource` 也是 `user`）和插件任务。`isUserScheduledTask` 排除 `isMaintenanceTask` 和 `createdBy.kind === "plugin"`。
- **两个新请求。** `start-step` 走各自的执行器：桌面先把主窗口带到前面再执行（托盘与欢迎页共用 `desktop-requests.ts`），手机直接执行，失败时以 toast 报告；`hide-module` 由托盘、欢迎页、手机各自的布局写入处理，隐藏后预设变为自定义。
- **默认值。** 欢迎页 Balanced 把 `start`（expanded）放在第一位，手机 Balanced 放 `start`（standard）第一位；其他预设和已保存的布局补上隐藏的 `start`，老用户在编辑器里添加或重新应用 Balanced 才会看到。全部完成后在首页界面安静（`speaksOnHome`）；托盘和抽屉画出每个可见模块，显示「全部完成」和隐藏按钮。
- **样式。** 展开尺寸的步骤格子不加边框（与 Quick actions 去底板一致），网格用 `auto-fit minmax(12rem,1fr)`，两步时不留空列。英文第二步标题改为 "Talk in a group chat"，390 宽不截断。
- **顺带修正**手机定时任务页：暂存的草稿与任务默认值合并（默认值在下），和桌面一致，空草稿不再丢掉默认值。
- **子系统文档** `subsystems/tray-panel` 中英文加「上手」一节（步骤表、省略规则、出现位置、隐藏与请求）和代码位置。
- 验证：相关 Jest 71 个套件 2063 项通过，唯一失败仍是 W4 之前就有的 `tray-panel-settings.test.tsx` 默认宽度用例；手机定时任务页 15 项通过。tsc（只剩其他会话 logging 的错误）、eslint、prettier、`lint:i18n`、`i18n:build:check`、`lint:claude-md`、`audit:colocated-tests` 通过；`audit:modules` 只剩其他会话的 squads → terminal G3。浏览器：1280 宽编辑器可添加「上手」，应用 Balanced 后排第一；网页版两步，「New task」打开创建对话框、取消后仍未完成，「Open group chat」打开带群聊范围的欢迎页，隐藏后预设变自定义；390 宽手机首页「上手」在 Quick actions 上方。

### W6 `welcome.section` 扩展点（A5）

- `plugin-points.ts` 登记 `welcome.section`：`ui-slot`、`block`、`binding` 为 `components/chat/empty-state.tsx`、文档与 `requiredTests`。
- `EmptyChatState` 在丰富模式末尾挂 `<PluginExtensionSlot point="welcome.section" />`；精简模式不挂。
- 插件作者文档（文档站扩展点页）补充这一项；`pnpm audit:slots` 通过。
- 测试：只在丰富模式挂载；模块 `slots` 贡献能渲染。

**W6 实际落地（cfa7224a68）与上面的出入：**

- **只在外壳自己的欢迎页挂。** `EmptyChatState` 新增 `pluginSection` 属性，由聊天窗格决定：`richWelcome && welcomeExtras !== undefined`。桌面和手机外壳都传 `welcomeExtras`，内嵌窗格（Agent 构建器的测试聊天、工作台聊天）不传，有自己欢迎文案的界面（工作流编辑器聊天标签）`richWelcome` 为假，都没有区块。首页和空对话的欢迎页都挂，和速览一致。
- **空的点也挂上。** 只在有贡献时挂会让 `onView:welcome.section` 永远不触发，懒激活的插件醒不过来。所以开着就挂，空时什么都不画；用 `usePluginSlotHasExtensions` 判断是否有内容，有内容才并入下方区带（触发 2:3 布局），空的点不移动首屏。手机没有速览时，区块自己成为区带，位于首页速览之后、随页面滚动，输入框仍停靠在底部。
- **没有 context 包**，文档写明；可见性用 `when`。
- **生成文件按 HEAD 重新生成再提交。** 其他会话改了 `catalog.json`，工作区里 `generate-contract.mjs` 的输出含有它们的改动；在 HEAD 快照（`git archive` + 我的 `plugin-points.ts`）里生成，`plugin-points.json`、CLI 的 `contract.rs`、Python 的 `_generated_contract.py` 都只多出这一项。
- **`author-types.json` 留给 W7。** 它在 HEAD 上早已过期（W4、W5 的 Glance 类型以及其他会话的改动都没进去），与 kit 一起在 W7 重建。
- **文档：** 文档站扩展点页（中英文）加「欢迎页区块」一节；`extension-point-consumers.md` 加一行；`surfaces.mdx` 里写死的「57 个」已过时（HEAD 已是 60），改为指向 `CANONICAL_EXTENSION_POINTS`。
- 验证：`empty-state` 与 `chat-view` 测试 230 项通过（新增 8 项：贡献在速览之后、模块 `slots`、无速览时独立区带、空的点不占位但已挂载、运行中注册立即出现、精简不挂、窗格未开不挂、手机在首页速览之后）；契约、SDK 对齐与槽位覆盖套件 527 项通过，唯一失败 `runtime-proof-audit` 是其他会话删除 `app/(app)/chat-copilot/page.tsx` 导致的。`audit:slots`（61 个已实现，`welcome.section` 绑定 `empty-state.tsx`）、tsc、eslint、prettier、`lint:i18n`、`audit:colocated-tests`、`lint:claude-md` 通过；HEAD 快照里 `generate-contract.mjs --check` 通过；`audit:modules` 只剩其他会话的 squads → terminal G3。浏览器：通过一个内置插件的 context 临时注册区块（不持久），1280 宽丰富模式下出现在速览之后、与速览同一左边和宽度；切到精简后消失；390 宽手机在首页速览之后、随页面滚动；注销后手机首屏恢复居中、无区带。

### W7 验收

- **每阶段：** 受影响套件的单元测试、`pnpm typecheck`、`pnpm lint`、`pnpm audit:colocated-tests`、`pnpm audit:modules`、`pnpm lint:i18n`、`pnpm i18n:build:check`；W6 加 `pnpm audit:slots`。
- **文档：** `pnpm docs:build`（ADR-0270、ADR-0225 修订和扩展点文档）。
- **E2E：** 找出依赖 `welcome-no-model`、`WelcomeStats`、丰富模式的用例并更新；静态构建上跑 `pnpm test:e2e:changed`。
- **浏览器验收：** 1440、900、390 三种宽度：缺模型（首次运行 / 之后）、连接后提示条收起、丰富模式速览与自定义、新用户「上手」、`welcome.section` 挂载。开 dev server 前确认磁盘空间。
- **桌面壳：** Tauri 冒烟检查欢迎页两种模式。
- **kit：** 合入后按 `cognia-plugins` 的流程重建 authoring kit。

**W7 实际结果（2026-12-16）：**

- **每阶段的门禁**已在 W1–W6 各自提交前跑过（见各阶段记录）；W7 没有新的产品代码。
- **文档：** `pnpm docs:build` 的 Next 构建通过，1100 多个页面全部预渲染，没有 MDX 错误（ADR-0270、ADR-0225 修订、tray-panel 与扩展点文档都在其中）。随后 `prepare-docs-pages.mjs` 失败：压缩后的搜索索引 25.53 MiB，超过 Cloudflare Pages 的 25 MiB 上限（原始 127.8 MiB）。本计划在文档里加的内容压缩后只有几 KB，超出的约 0.5 MiB 是文档总量越过上限，需要单独处理（裁剪索引内容或分片）。
- **E2E：** 没有用例引用被删除或改名的 test id（`welcome-no-model`、`WelcomeStats`、丰富模式的 testid）；经过欢迎页的用例只用 `welcome-composer`，未变。静态 E2E 构建（`pnpm test:e2e:build`）在 webpack 缓存写到 12 GB 时磁盘写满（ENOSPC）失败，已删除这次构建自己生成的 `.next/cache`，`out/` 未被改动。用户决定这次不跑 E2E，记为**未验证**：`web/chat-lifecycle`、`web/standalone-chat`、`web/dock-narrow-window`、`web/codex-workflow-entry`、`mobile/chat-surface`、`mobile/standalone-chat` 待磁盘宽裕时在静态构建上跑。
- **浏览器验收**（dev server；需要改状态的部分用 `127.0.0.1:3000`，它是独立的源，存储全新，不动共享的 localhost 开发账户）：
  - 1440：丰富模式，首次运行时三种连接方式占住起手建议行，输入框有「No model connected」芯片、发送禁用；速览为上手（expanded，占两列）、计划、额度；「自定义」对话框列出上手在首位（Balanced），可添加 Activity、Pet。
  - 新设备（127.0.0.1）：默认精简，首次运行卡片代替起手建议，发送禁用。点「API key」卡片打开 `onboarding?focus=model&way=key`；保存一个假 key 后显示「You're connected」，回到欢迎页提示消失、芯片消失，起手建议恢复（Draft a document、Organise material、Research a topic、Build a small tool）。
  - 900：桌面外壳，速览两列与输入框同一左边和宽度（left 328、width 556），无横向滚动。
  - 390：手机外壳，起手建议 + ⋯ 更多，上手在 Quick actions 之上，输入框停靠底部，无横向滚动。小问题：起手建议的 ✕ 换到单独一行。
  - **没覆盖：**「之后」的提示条（`completedAt` 已盖章但没有模型）。跳过设置会清掉盖章（设计如此），要走到这一状态得先用真实模型跑完首个任务，假 key 做不到；该状态由 W1 的单元测试和当时的浏览器检查覆盖。`welcome.section` 挂载在 W6 已于浏览器验证。
- **桌面壳：** 用户决定这次**跳过** Tauri 冒烟（其他会话有未提交的 Rust 和 `Cargo.lock` 改动，cargo 会重编不少，而磁盘只剩约 12 GiB）。上手里的「打开项目文件夹」一步只在桌面壳出现，仍未在真实桌面壳里看过。
- **author-types：** 在干净的 `~/kit-wt`（detached，位于 dev）重新生成 `crates/cognia-cli/assets/author-types.json`，`--check` 通过，提交 3613087c01；它同时带上了其他会话已提交的 provider 类型改动，没有任何未提交的源码。
- **kit：** 按用户 12-12 的决定，**仍等订阅相关的契约改动落地**后与 cognia-plugins v0.2.8 一起重建并推送；W4–W6 的契约改动（`start`、`GlanceHomeSettings`、`welcomeGlanceLayout`、`welcome.section`）会随那次重建进入 kit。

## 暂不做

- 插件贡献起手建议、插件贡献提示。
- 对话内输入框的警告（保持现状）。
- 问候区和精简模式的扩展点。

## 进度

| 阶段                             | 状态                                     | 提交       |
| -------------------------------- | ---------------------------------------- | ---------- |
| ADR-0270 / ADR-0225 修订、本计划 | 已审过                                   | af66c57e63 |
| W0 核对                          | 已完成                                   | 本文       |
| W1 提示队列与缺模型              | 已完成                                   | e8d21b5977 |
| W2 额度提示                      | 已完成                                   | 5b6e5429a7 |
| W3 起手建议贡献                  | 已完成                                   | 29f25358d8 |
| W4 丰富模式速览                  | 已完成                                   | d3c7a8d07b |
| W5 「上手」模块                  | 已完成                                   | 7ca1a4e512 |
| W6 `welcome.section`             | 已完成                                   | cfa7224a68 |
| W7 验收                          | 部分完成：E2E、Tauri 未跑，kit 待 v0.2.8 | 3613087c01 |
