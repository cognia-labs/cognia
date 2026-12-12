# 首页与外壳实施计划（ADR-0270）

日期：2026-12-12
关联：[ADR-0270](../content/docs/en/adr/0270-the-home-starts-a-new-task-and-every-entry-has-one-place.md)；修订 ADR-0268 §4、ADR-0015、ADR-0098、ADR-0191；术语见 `CONTEXT.md`「Home and shell」一节。

## 背景与决定

2026-12-12 的设计讨论梳理了默认界面的动线问题：`/` 没有明确用途（启动就恢复旧对话），导航在 `/` 和其它页面之间变形，同一个动作有多个入口且行为不一致，欢迎页控件悄悄改写全局默认，缺模型时不出声，用词混乱。决定全部记在 ADR-0270，讨论中用可点击原型比较过各方案。本计划给出分阶段实现，使用者审完再动代码。

约束沿用仓库规则：

- **每阶段完整交付。** 双语 i18n 改 `i18n/messages/{en,zh-CN}/**` 后运行 `pnpm i18n:build`；每个新增或改动的组件都带同目录测试；不留占位实现。
- **死代码直接删除。** 被替代的组件、设置项和测试一起删掉，不做兼容层。
- **每阶段一份 changeset**（`cognia-next`，minor）。
- **改 `packages/plugin-contract/src/**` 会使 authoring kit pin 失效。** 这里的 `types/shell/bars.ts`、设置类型都在其中，合入后要重建 kit 并更新 `authoring-kit.lock.json`。
- **工作树是共享的。** 只暂存、提交自己改过的路径。
- **新文案从一开始就用 ADR-0270 §11 的用词。** H7 只负责存量文案。

## 现状核对

以下在 `dev` 的 `e1187dbdce` 上核对过。

| 位置               | 代码事实                                                                                                                                                                                                                                                                                                                                                 |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 冷启动恢复（桌面） | `planGuildReconcile`（`lib/shell/guild-session-sync.ts`）在没有当前对话时选所选范围里最新的对话。`selectedGuild` 会持久化，`activeSessionId` 不会。                                                                                                                                                                                                      |
| 冷启动恢复（手机） | `components/app-shell-mobile.tsx` 的自动选择 effect 取 `sessions.find(kind !== "team")`，可能跨工作区。同一个 effect 在有当前对话时把 `selectedGuild` 写回，所以抽屉里的群聊按钮会被重置。                                                                                                                                                               |
| 导航折叠           | `useSidebarNavHost`（`components/desktop/channel-list.tsx`）接管导航；`DesktopAppShell` 用 `sidebarHostsNav` 把 `GuildRail` 收到零宽。侧栏里的导航行在 `components/shell/sidebar-nav-section.tsx`。                                                                                                                                                      |
| 图标栏             | `components/shell/guild-rail.tsx`：工作区切换器、对话、画布与插件模式、置顶、更多、按群聊动态生成的图标、创建、设置。默认置顶 `DEFAULT_PINNED_IDS`（`packages/plugin-contract/src/types/shell/sidebar.ts`）。                                                                                                                                            |
| 侧栏底部           | `components/shell/sidebar-footer.tsx`、`components/shell/sidebar-user-card.tsx`（用户卡菜单里有设置）。                                                                                                                                                                                                                                                  |
| 标题栏             | 侧栏头投影到标题栏左侧：`WorkspaceContextBar`（`components/workspace/workspace-context-bar.tsx`，切换器 + 分支）。搜索下拉：`components/desktop/title-bar-command-center-menu.tsx`。                                                                                                                                                                     |
| 状态栏             | 项目定义在 `packages/plugin-contract/src/types/shell/bars.ts`；运行状态 `components/desktop/status-bar-run-state.tsx`；分支 `components/source-control/status-bar-branch.tsx`，它持有 git 文件监听。                                                                                                                                                     |
| 分组               | `effectiveGroupBy = merged ? "team" : groupBy`（`channel-list.tsx`）；默认 `workspace`（`lib/chat/conversation-grouping.ts`）；分区顺序 置顶 → 文件夹 → 主轴，在 `lib/chat/conversation-list-model.ts`。                                                                                                                                                 |
| 「需要你」信号     | `useSessionRunStatusMap`（流式、待审批、出错，只在内存里）；`useSessionNeedsYou`（单个对话里合并审批、`ask_user`、外部请求）；`lib/attention/`（状态栏用的更大集合）。                                                                                                                                                                                   |
| 个人状态           | `sessionState` 表（`lib/db/schema.ts`、`lib/db/session-state.ts`）存未读，经 `lib/sync/handlers/session-state.ts` 同步到配对设备。对话上没有完成或稍后提醒字段。                                                                                                                                                                                         |
| 列表投影           | `SESSION_LIST_FIELDS`（`lib/db/session-list.ts`）决定列表能读到哪些对话字段。                                                                                                                                                                                                                                                                            |
| 新建入口           | 侧栏行和「+」菜单、对话组悬停「+」、空列表按钮在 `channel-list.tsx`；右键新建在 `components/shell/sidebar-guild-sections.tsx`；`components/chat/conversation-create-menu.tsx`；⌘N 在 `lib/desktop/menu-actions.ts`。侧栏行调用 `requestChatHome()` 时不带范围（`desktop-chat-workspace.tsx`）。群聊「+」立刻 `create()`（`handleNewTeamConversation`）。 |
| 欢迎页             | `components/chat/empty-state.tsx`（`welcomeStyle` 默认 `rich`，见 `components/settings/personalization-card.tsx`）、`components/chat/chat-view.tsx`、`components/chat/composer/bottom-toolbar.tsx`、`components/chat/composer/context-bar.tsx`、`components/chat/composer/helper-hints.tsx`。起手建议点击即调用 `handleFirstTurn`。                      |
| 控件写入范围       | 没有对话时：模型写 `defaultModel`（`model-picker.tsx`），模式写 `setDefaultComposition`（`composition-chip.tsx`），运行时写 `chooseNewThreadRuntimeRef`（`runtime-selector.tsx`），分支立即 `gitCheckoutBranch`，桥缺席时用 `MOCK_BRANCHES`（`context-bar.tsx`）。                                                                                       |
| 缺模型             | `deriveSetupGaps`（`lib/onboarding/setup-status.ts`）能识别；`shouldShowFinishBar`（`lib/onboarding/gate.ts`）只对主动跳过的人显示；欢迎页没有提示。                                                                                                                                                                                                     |
| 右侧坞             | `dockCollapsed: true`；`DEFAULT_WORKBENCH_RAIL_PERSISTENT = false`，已符合 §10。                                                                                                                                                                                                                                                                         |

## 分阶段

阶段按依赖排序：H1 给出骨架，H2–H5 在骨架上改首页，H6 让手机对齐，H7 统一存量用词，H8 验收。

### H1 外壳骨架（桌面与 Web）

- **图标栏常驻。** 删除 `useSidebarNavHost`、`sidebarHostsNav` 及让图标栏随侧栏展开收起的动画分支；图标栏在所有路由显示。删除 `sidebar-nav-section.tsx` 及其测试和故事。
- **图标栏内容。** 去掉群聊图标块和创建入口（群聊只在侧栏）；底部加头像菜单（账户、主题切换、退出）和齿轮，菜单内容复用 `sidebar-user-card.tsx` 的部分；删除 `sidebar-footer.tsx`。头像上的状态与现在的用户卡一致。
- **标题栏。** 侧栏头投影只保留分支标签；删除 `title-bar-command-center-menu.tsx`，搜索框直接打开 ⌘K。Web（ADR-0191）的侧栏头不再画工作区切换器。
- **状态栏。** 从 `bars.ts` 删除 `runStatus` 项和 `status-bar-run-state.tsx`；账户项默认隐藏（kit 需要重建）。
- **自定义。** 删掉侧栏底部齿轮上的右键入口，其余不动。
- **测试。** 改 `desktop-app-shell`、`guild-rail`、`channel-list`、`title-bar*`、`status-bar*` 的测试；删除已删组件的测试。

### H2 冷启动落在欢迎页

- **桌面。** `planGuildReconcile` 区分冷启动和应用内导航：冷启动（本次运行还没有选过对话）不恢复，把范围设为直聊、落在欢迎页；应用内回到 `/` 仍恢复内存里的当前对话。持久化的画布或插件视图范围在冷启动时不恢复（§1 要求落在直聊欢迎页）。
- **深链接。** 通知、永久链接、`?session=` 的消费者（`app/(app)/page.tsx`）不变，有测试锁住。
- **手机。** 删除 `app-shell-mobile.tsx` 的自动选择 effect 和写回 `selectedGuild` 的分支，改用与桌面同一个规则。
- **测试。** `guild-session-sync.test.ts` 覆盖冷启动、应用内返回和深链接三种情况；更新 `desktop-chat-workspace` 和 `app-shell-mobile` 的测试。

### H3 欢迎页与输入框

- **布局。** `empty-state.tsx` 删除「继续」列表；使用概览只在丰富模式出现；`welcomeStyle` 默认值改为 `minimal`；右上角改成显示当前模式的两态控件。两套空状态合成一套：已存在的空对话也画同一个欢迎布局。
- **输入框控件。** 没有对话时 `bottom-toolbar.tsx` 常显引擎、模型、effort、权限、附件和发送；模式、路由、插件槽、网络和沙箱、语音、角色、IM 通知移进「更多」。删除欢迎页工具栏的角色按钮（`desktop-chat-workspace.tsx`）。
- **草稿范围。** 新对话草稿持有引擎、模型、effort、权限、模式、角色预设、仓库、分支和检出方式，首条消息创建对话时写到对话上。先定位现有的权限草稿机制并复用，不另建一套。模型、模式、运行时的选择器在没有对话时写草稿，不再写全局默认。改动过的控件出现「设为默认」，它调用现有的默认值写入。实现时改成欢迎页这一行上的一个集中控件：只在有选择不同于默认值时出现，逐项或一次全部设为默认（权限芯片是循环按钮，没有菜单可放；集中一处也明说这些选择只属于这次对话）。
- **角色。** 在「更多」里选角色，只把它的预设填进草稿，不再立刻建对话（替换 `handleCharacterPick` 的行为）。实现：草稿记角色，并把它的默认运行时（ADR-0220）解析成预览；欢迎页的引擎、模型、起手建议和各项检查都按这个角色算，选回角色自己的引擎或模型就不算选择。从「角色已不存在」提示里换角色，也先回到欢迎页。
- **分支。** `context-bar.tsx` 选分支只写草稿；发送首条消息前才 checkout。如果 `useLocalCheckoutPeers` 显示检出被占用，先询问并提供改用工作树。删除 `MOCK_BRANCHES` 和吞掉失败的 `catch`；没有 git 桥时不显示分支控件。工作区名改为只读。
- **起手建议。** 点击只填入输入框（替换 `handleUseSample`）。来源按上下文：有仓库 → 编码类；无仓库 → 通用类；草稿带角色 → 角色示例；群聊 → @ 成员示例。始终有一行。
- **缺模型。** 欢迎页读 `deriveSetupGaps` 的模型缺口：内联卡片「还没有连接模型」，带「连接模型」，发送禁用；手机共用 `chat-view.tsx`，同样生效。`FinishSetupBar` 不再显示这一缺口。
- **测试。** 覆盖 `empty-state`、`chat-view`、`bottom-toolbar`、`context-bar`、`model-picker`、`composition-chip`、`runtime-selector`，以及草稿在发送时落到对话上的流程。

### H4 实时区与「需要你」

- **汇总信号。** 新增一个按对话汇总「需要你」原因（审批、提问或外部请求、出错）的 hook，数据源是 `useSessionRunStatusMap`、ask-user store 和外部请求 store；先确认没有现成的汇总可复用（`lib/attention/` 的集合更大，不直接用）。
- **列表模型。** `conversation-list-model.ts` 在置顶之前加「需要你」「进行中」两个分区，行从原位置提上来，不重复出现；`/conversations` 管理页保持平铺。实现说明：分区由 `liveBand` 选项产生，只在未归档的分组浏览里出现，搜索、平铺和归档都没有；实时区的行按活动时间排序，不能拖动排序。指针悬停时列表冻结顺序（`conversation-order-freeze.ts`），冻结期间进入实时区的行留在原处，指针离开后才提上去；同时修复了冻结投影的一个旧问题：只在实时数据里出现的新分区以前被追加到最后，且会和冻结的位置重复显示同一行。手机列表用的是同一个模型，这一步也一起画出实时区（H6 的抽屉直接沿用）。
- **分组。** 删除 `effectiveGroupBy` 的强制分支，`groupBy` 处处生效；默认值改为 `team`，界面名「按群聊」。实现说明：展开侧栏只在按群聊分组时画成范围树（每个群聊一个可折叠标题、组内按日期分段、底部「创建团队」行），选别的分组时和收起侧栏一样画普通分组或日期分段；「组内按日期分段」开关也只在按群聊时出现。列表向会话查询上报实际分组的 `onEffectiveGroupByChange` 随强制分支一起删除，查询直接读设置。选项顺序把「按群聊」排在第一个；手机设置页的同一选项同步改名。
- **行操作。** `sessionState` 新增 `snoozedUntil` 和已确认的出错运行 ID；`lib/sync/handlers/session-state.ts` 和账号同步的捕获规则随之扩展，并确认配对设备收得到。字段不建索引，所以 Dexie 版本不变；如果实现时发现需要索引，按 `dexie-migration` 流程处理并先询问。到点后重新计算。实现说明（与上文的出入）：
  - 「已处理」记的是 Host 时钟的时间 `errorsHandledThrough`，不是运行 ID：会话切片上的出错状态不带运行 ID，所以切片在进入出错时记下 `errorAt`，`errorsHandledThrough >= errorAt` 就算已处理；之后再出错，`errorAt` 更新，行重新回到实时区。
  - 新增 `attentionAt` 作为这两个字段的同步水位，不动 `updatedAt`，未读和已读水位的语义保持不变；配对同步的增量游标取两者中较晚的一个。
  - 配对设备通过新的线上命令 `session_set_attention` 写到 Host，和已读、未读走同一条有序通道，并先在本地乐观应用；待发期间同步处理器保留本地的稍后提醒和更晚的「已处理」。Host 不认识这个命令（旧版本）时菜单不出现，直接调用会报错而不是排进一个永远失败的队列。
  - 账号同步不用扩展：`sessionState` 本来就不在账号同步的表里，已读状态跟着 Host 走，配对设备从 Host 收到。
  - 稍后提醒的选项是「1 小时后」「今晚」（20 点，离 20 点不到一小时时不出现）「明天早上」（9 点），按点击时的时间计算。hook 在最早结束的稍后提醒到点时重新计算。
- **入口。** 桌面侧栏和手机抽屉的行菜单或悬停操作加「标记已处理」（只对出错）和「稍后提醒」。实现说明：放在行菜单（⋯ 和右键）和手机的行操作面板里，不加悬停按钮。实时区里的行有「稍后提醒」，出错的行另有「标记已处理」；被稍后提醒的行不在实时区，留在原来的分区里，菜单换成「取消稍后提醒」。H4c 的状态和 H4d 的入口合成一次提交。
- **角标。** 图标栏「对话」图标显示「需要你」的数量。
- **测试。** 列表模型（提升、回原位、稍后提醒、确认出错后再出错）、hook、同步处理器、行操作和角标。

### H5 新建对话的三个入口

- **侧栏新建。** 侧栏的「新建对话」传入直聊范围（`requestChatHome({ kind: "dm" })`）。
- **删除多余入口。** 删除「+」菜单、对话组悬停「+」、右键新建；空列表改成一行说明。
- **通过邀请加入。** 移到 ⌘K 动作和文件菜单。文件菜单是原生菜单，桌面端要在 `src-tauri` 的菜单装配里加一项，其余平台走应用内菜单。
- **群聊「+」。** 改为 `requestChatHome({ kind: "team", teamId })`，落到同一个欢迎页：显示范围标签，隐藏引擎，起手建议换成 @ 成员示例，首条消息时才创建对话。`handleFirstTurn` 已支持在群聊范围创建，`handleNewTeamConversation` 的立即创建分支删除。
- **测试。** 每个入口的范围行为，以及群聊欢迎页。
- **实现说明。**
  - 侧栏「新建对话」旁的「+」菜单删除。侧栏不并入标题栏时（右侧或收起的紧凑侧栏），列表头部的「+」改成普通按钮：在群聊范围里打开这个群聊的欢迎页，其余情况开始直接对话。
  - 右键菜单不再有「新建」：范围树的分组标题和群聊列表行都去掉了，`GuildScopeMenuItems` / `SidebarGuildSectionRows` 的 `onNewConversation` 一并删除。
  - 空列表：紧凑侧栏的空列表改成一行说明（`emptyLine.dm` / `emptyLine.team`），「聊天」分组为空时也只是一行文字。归档视图为空时保留「返回对话」按钮，它不是新建入口。
  - 群聊「+」改为 `requestChatHome({ kind: "team", teamId })`；原来的 `handleNewTeamConversation` 改名 `createTeamConversation`，只给欢迎页的首条消息用。
  - 群聊欢迎页：输入框上方显示「在「X」群聊里开始」（`components/chat/welcome-room-scope.tsx`），输入框的 `engineHidden` 让行内和「更多」里都不出现引擎控件。
  - 通过邀请加入：新增请求通道 `lib/chat/join-invite-request.ts`，宿主 `components/chat/join-invite-host.tsx` 挂在两个外壳里与工作区对话框宿主相同的位置。⌘K 动作 `join-invite`，应用内文件菜单（`APP_MENUS`）和原生文件菜单（菜单 ID `join-invite`）各加一项。共享对话不可用时，请求会用提示说明原因，代替以前菜单里置灰的项。
  - 手机列表的「+」菜单（`ConversationCreateMenu`）留到 H6，和手机的新建入口一起处理。
  - 顺带修复：原生 Go 菜单里 `go-conversations` 的英文名改为「Manage conversations」，与 H1 改过的侧栏名称一致（`menu-actions.test.ts` 的对齐测试此前失败）。
  - `src-tauri` 的菜单改动只做了 rustfmt 检查，没有编译（磁盘空间不足）；菜单 ID 的两端对齐由 `menu-actions.test.ts` 解析 Rust 源码检查。H8 的 Tauri 冒烟会编译它。

### H6 手机对齐

- **顶栏。** `app-shell-mobile.tsx` 顶栏常驻 ✎；工作区标签保留为切换器，抽屉里的工作区头像只显示。
- **抽屉。** 图标栏一列加上与桌面相同的分组和实时区（`mobile-channel-list.tsx` 用 H4 的列表模型）。在对话里点「对话」tab 打开抽屉（`components/mobile/shell/mobile-tab-bar.tsx`）。
- **⋮ 菜单。** 只放当前页面的动作；「共享对话」和「导出 / 分享」合并为「分享…」；删除新建和设置。
- **Glance。** 手机欢迎页也提供精简 / 丰富切换（以前窄屏强制精简），丰富模式才显示 `MobileGlanceHome`。去掉 `welcomeExtras.hideSamples`，起手建议行在两种模式都出现（H3 的来源规则已就绪）。
- **清理。** 角色选择器从输入框「更多」打开，删掉未接线的挂载点；更新 `app-shell-mobile.tsx` 头部过时的注释。
- **测试。** `app-shell-mobile`、`mobile-tab-bar`、`mobile-channel-list`、手机欢迎页。
- **实现说明。**
  - 顶栏的 ✎（`mobile-new-conversation`）在搜索之后、⋮ 之前，任何页面都在；它和命令面板的「新建对话」、速览快捷入口都走 `requestChatHome({ kind: "dm" })`。输入框的 `/clear` 走对话区自己的 `onCreate`，回到当前范围的欢迎页（在群聊里就回到这个群聊的欢迎页），与桌面的 `handleCreate` 一致。
  - 抽屉列表头部的「+」菜单删除，`ConversationCreateMenu` 组件和它的测试一起删除（只剩这一个使用者）。空列表改成一行说明（`mobile.home.emptyLine`），归档视图为空时仍保留「返回对话」。
  - 手机也有群聊「+」：按群聊分组时，每个群聊的分组标题右侧有「+」（「聊天」分组和归档视图里没有），打开这个群聊的欢迎页。H1 去掉了图标栏的群聊图标后，手机原本没有在群聊里开始对话的入口。手机欢迎页随之支持群聊范围：显示范围标签、隐藏引擎、关闭运行时路由，首条消息在这个群聊里创建对话。
  - 抽屉图标栏的工作区头像改成只显示（`WorkspaceBadge`），桌面图标栏仍是切换器。
  - 「对话」tab：在 `/` 上再点不再导航，而是通过 `lib/shell/chat-tab-reselect.ts` 通知外壳；有对话打开时外壳打开抽屉，欢迎页和画布上不做任何事。
  - ⋮ 菜单：对话里是查找、对话设置、分享…、删除；欢迎页上只有丰富模式才有「自定义首页」。按宽度折叠进来的顶栏控件（收件箱、速览、后台任务、制品）保留，它们是顶栏的溢出，不是菜单自己的项。对话类动作统一以「有对话且不在画布」为条件，画布上不再出现删除当前对话。
  - 「分享…」打开一个选择面板（`components/mobile/chat/mobile-share-sheet.tsx`）：邀请他人（实时共享，不可用时保留并说明原因）或导出 / 分享链接。已共享的对话由自己的共享条管理成员，「分享…」直接打开导出。
  - 精简 / 丰富：手机读取存储的 `welcomeStyle` 并显示两态切换（粗指针下每半边 44px）；`MobileGlanceHome` 只在丰富模式画出。`welcomeExtras.hideSamples` 删除，起手建议在手机上也出现。
  - 角色：欢迎页输入框「更多」里加「角色」一行（`WelcomeCharacterControl`），打开外壳已挂载的选择器。IM 通知这一行没有加到手机：它的控件是桌面尺寸，手机上的投递也没有验证过，留作后续。
  - 用到旧入口的三个手机 E2E（`standalone-chat`、`shared-chat`、`offline-queue`）改用 ✎；`mobile.shell` 里不再使用的 `newChat`、`settings`、`exportConversation`、`shareConversation` 删除。

### H7 存量用词

- **清单。** 按 ADR-0270 §11 列出要改的键：按命名空间和键归类每条含义，不做全局替换。终端、浏览器、登录会话里的「会话」，组织团队的「团队」，网络代理的「代理」保持不变。
- **范围。** 中文：智能体 / 代理（指 Agent）→ Agent；聊天、会话（指对话）→ 对话；团队（指 Room）→ 群聊；代理团队 / Agent 团队 → 小队；代理运行时 / 运行时（界面）→ 引擎。英文对应改为 conversation、group chat、Squad、engine。
- **步骤。** 改 split sources → `pnpm i18n:build` → `pnpm lint:i18n`，必要时更新基线；修正断言文案的测试。
- **另开任务。** 文档站里对界面的引用、CLI TUI 文案单独处理。
- **实现说明。**
  - 候选键按含义逐条判定，没有做全局替换：中文 3521 条候选改了约 2360 条，英文 2432 条候选改了约 1220 条。分五批并行判定，再人工复核跨批一致性。英文判定时参考同一个键的中文结论；两边结论不一致的地方回头读代码定，再改中文。
  - 读代码定下的归属：数据导出和「发现」里的 teams 是 Room 表（群聊）；工作流的「创建 / 更新团队」节点写的是 Room 表（群聊），其余 team 节点是小队；Prompt Center 的成员覆盖属于群聊，`team-protocol` 和 `team-template` 属于小队；对话模板里的 `agent` 资源是 @Agent 提及。
  - 保持不变的：引擎自己的会话（Claude Code、Codex、ACP、SDK 会话、导入的会话）、终端 / 浏览器 / 登录会话、沙箱运行时（外部 Agent 回执里的 runtime）、IM 平台的聊天和群、Claude Code 自己的 Agent Teams、「旁聊」这个功能名，以及搜索别名（旧词保留，方便搜到）。
  - 设置里的标签：短标签（设置导航、输入框的引擎选择器、「设置 > 引擎」这类引用）用「引擎 / Engine」，分区标题保留「Agent 引擎 / Agent engine」。
  - ⌘N 和托盘里的「快速对话 / Quick Chat」改为「新建对话 / New Conversation」，与侧栏按钮同名（§5 一个动作一个名字）。macOS 原生菜单和托盘的启动菜单在 Rust 里写死英文，一起改（`src-tauri/src/menu.rs`、`src-tauri/src/tray/defaults.rs`；`go-dms` 改为 Conversations，「New Agent Team」改为 New Squad）。
  - 默认标题从「新建会话」变成「新建对话」后，标题生成器只覆盖它认得的默认标题，所以 `PLACEHOLDER_TITLES` 加上新旧两种写法。
  - IM 的「group chat」（IM 群）在英文里和群聊同名，这次没有改：ADR 把它叫作 IM group，需要另做一次判断。
  - 断言旧文案的单元测试和 E2E 一起更新；E2E 未运行，留到 H8。

### H8 验收

- **每阶段：** 受影响套件的单元测试、`pnpm typecheck`、`pnpm lint`、`pnpm audit:colocated-tests`、`pnpm audit:modules`、`pnpm lint:i18n`、`pnpm i18n:build:check`；改了 plugin-contract 的阶段重建 authoring kit。
- **文档：** `pnpm docs:build`（ADR-0270 和四份修订）。
- **E2E：** 找出依赖自动恢复、侧栏导航行或旧新建入口的用例并更新；静态构建上跑 `pnpm test:e2e:changed`。
- **浏览器验收：** 1440、900、390 三种宽度，覆盖冷启动、新建三入口、群聊欢迎页、缺模型、实时区和稍后提醒、精简 / 丰富。dev server 约需 3 GB，2026-12-12 磁盘只剩 3.5 GB，验收前请使用者腾出空间。
- **桌面壳：** 用 Tauri 冒烟检查标题栏、状态栏、原生文件菜单、托盘重开恢复对话。

## 暂不做

- 手机「工作流」「发现」「我」三个 tab 的内部。
- 置顶指向的页面和右侧坞的面板。
- 文档站界面截图和 CLI TUI 的用词（H7 之后另开任务）。

## 默认值（2026-12-12 使用者确认）

| 项         | 默认                                                 |
| ---------- | ---------------------------------------------------- |
| 冷启动     | 落在直聊欢迎页；应用内返回和托盘重开恢复离开时的对话 |
| 默认置顶   | `scheduler`、`plugins`、`squads`、`inbox`            |
| 分组方式   | `team`（按群聊），展开侧栏也生效                     |
| 欢迎页样式 | 精简；丰富 = 日期、大问候、使用概览（手机为 Glance） |
| 「需要你」 | 审批、提问或外部请求、出错；跑完未读不算             |
| 稍后提醒   | 1 小时、今晚、明天                                   |
| 右侧坞窄栏 | 关闭                                                 |
| 状态栏     | 删除运行状态；账户默认隐藏；分支保留                 |

## 进度

| 阶段                                     | 状态                       | 提交       |
| ---------------------------------------- | -------------------------- | ---------- |
| ADR-0270、四份修订、`CONTEXT.md`、本计划 | 已提交                     | fe1cac406b |
| H1 外壳骨架                              | 已完成（kit 待随下次重建） | 见 git log |
| H2 冷启动                                | 已完成                     | 见 git log |
| H3 欢迎页与输入框                        | 已完成                     | 见 git log |
| H4 实时区                                | 已完成                     | 见 git log |
| H5 新建入口                              | 已完成                     | 见 git log |
| H6 手机对齐                              | 已完成                     | 见 git log |
| H7 存量用词                              | 已完成                     | 见 git log |
| H8 验收                                  | 未开始                     | —          |
