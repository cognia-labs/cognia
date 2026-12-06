# Cognia 文件工作收敛分阶段实施计划

| 项目     | 内容                                                                                                                                                                                                                              |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 状态     | 可评审草案，2026-12-06                                                                                                                                                                                                            |
| 决策     | [ADR-0267 文件工作在对话旁边完成，每项文件能力只有一个归处](../content/docs/zh/adr/0267-file-work-happens-beside-the-conversation-and-each-capability-has-one-home.md)                                                            |
| 来源     | [文件管理差距审计](../evidence/2026-11-17-file-management-gap-audit.md)，以及 2026-12-06 的代码盘点和开源对照（t3code、Codex app、opencode、Zed、LibreChat、LobeHub、Open WebUI、Cherry Studio、AnythingLLM、AionUi，链接见 ADR） |
| 证据基线 | Cognia `2d66f7396c`                                                                                                                                                                                                               |

Cognia 的文件能力齐全，但现在是按“数据从哪来”分成六层：`/files`、Conversation files 面板、Workspace 面板、Project 和 Source control 面板、任务账本面板、团队文件。同一个文件会在几处出现，每处能做的事都不一样；而最常用的几个动作反而慢，或者根本没有。本计划**一个功能都不删**，只做三件事：

- 按使用频率重新分层：对话流内、dock 里各管一件事的标签（工作区、对话改动、源代码管理、对话文件、项目、Pro IDE）、完整页面；
- 把主路径上缺的动作补齐；
- 每种能力只留一份实现。

桌面端和配对 Host 的网页端要做到对等。

## 已定决策

完整理由见 ADR-0267。

| 维度       | 决定                                                                                                                                                                                                                                                                                                                                                          |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 主战场     | 对话旁的 dock 标签；`/files` 是配套资料库                                                                                                                                                                                                                                                                                                                     |
| 场景优先级 | 写代码 > 资料库 > 团队                                                                                                                                                                                                                                                                                                                                        |
| 原则       | 能力完整；按频率分三层呈现；一项能力一份实现；低频功能用到或开启后才出现；重复组件跟着主路径改造一起迁移                                                                                                                                                                                                                                                      |
| 端         | 桌面和网页（配对 Host）对等；手机保持只读，只保证不回退                                                                                                                                                                                                                                                                                                       |
| dock 标签  | 保持多标签（ADR-0214），去掉标签内部的开关，每个标签只管一件事：工作区（磁盘，多根树 → Monaco）、对话改动（账本：本轮/某一轮/整个对话）、源代码管理（git：未提交/暂存/提交/分支/推送，discard 只在这里）、对话文件（上传 + 产物 + 分享，并入「浏览产物」标签）、项目（概览，一行分支摘要）、Pro IDE（code-server）；新标签页磁贴 + 对话内卡片直达，不自动打开 |
| 编辑器     | Monaco 工作台的功能全部保留，入口提到右键菜单、⌘P 和工具栏；「在 Pro IDE 中打开」切到 Pro IDE 标签                                                                                                                                                                                                                                                            |
| 回滚       | 任务工作区账本是唯一核心，补逐文件和逐块撤销，撤销后可重新应用；删除 SDK 检查点；git 的「丢弃更改」只在源代码管理标签                                                                                                                                                                                                                                         |
| Open in    | 桌面：检测多种编辑器、记住首选、跳到行列。远程 Host：经中继打开 code-server（一次性票据换会话 cookie），有 SSH 绑定时另给 Remote-SSH 链接                                                                                                                                                                                                                     |
| 网页对等   | Host 端按需监听并推送文件和 git 变化；浏览器写入时取得审批租约；配对判断统一为一个；改动记录同步到配对客户端                                                                                                                                                                                                                                                  |
| 选择器     | 一个分组的 `@`，空查询时列最近 5 个；同一份索引供 ⌘K 和 ⌘P 使用                                                                                                                                                                                                                                                                                               |
| 审阅反馈   | 按行选择并写评论，每条评论成为带代码的输入框标签，输入框就是批次；三套逐块模型共用一个中立的块视图                                                                                                                                                                                                                                                            |
| `/files`   | 功能全部保留；固定到侧栏；会话里提供「在文件库中显示」；Use in chat 先问发到哪个对话；高级功能用到才出现；团队文件位置只在服务端开启时出现                                                                                                                                                                                                                    |
| 分享       | 一个入口，三种方式（快照链接、实时网络盘、团队授权）                                                                                                                                                                                                                                                                                                          |
| 验收       | 4 条任务脚本，桌面和网页各跑一遍，改造前后都记录                                                                                                                                                                                                                                                                                                              |
| 范围外     | 手机端、worktree 生命周期、团队文件 S7、文件库内部功能                                                                                                                                                                                                                                                                                                        |
| 与变更集   | 对话改动看本对话每一轮（账本）；`/source-control` →「智能体改动」看仓库级 changeset（ADR-0227）；本对话的工作已生成 changeset 时，对话改动顶部显示一行状态并互相链接                                                                                                                                                                                          |
| 分工       | dock 看这个对话，`/files` 找所有对话：同一份数据的两个范围；`/files` 每项标明来源对话，加「只看我保留的」筛选；`/files` 的「工作区文件」分区改名「智能体写过的文件」                                                                                                                                                                                          |
| 回退用词   | 「撤销」只用于 Agent 的一轮、一个文件、一块（本轮卡片、对话改动标签）；「回到这里」只在消息菜单；「丢弃更改」只在源代码管理，确认框写明会丢掉自己的修改                                                                                                                                                                                                       |
| 撤销之后   | 输入框自动放一个「已撤销：第 N 轮对 x 的改动」标签，随下一条消息告诉 Agent，可手动删掉；已撤销的可以重新应用                                                                                                                                                                                                                                                  |
| 回到这里   | 「只退对话」和「对话和文件一起退（撤销 N 个文件）」两个按钮并列、不设默认；后者先列出将撤销的轮次和文件，不能撤销时置灰并说明原因                                                                                                                                                                                                                             |
| 冲突       | 单轮或单文件撤销：能撤的照常撤，冲突文件逐个用账本现有的三种处理解决；「回到这里」保持整体预检，有冲突就不开始并列出冲突文件                                                                                                                                                                                                                                  |
| 删除对话   | 确认框列出本对话未保留的上传和产物数量，提供「保留到文件库」勾选；已收藏、在文件夹里的照常保留                                                                                                                                                                                                                                                                |
| 执行顺序   | F0 之后先把桌面主路径用顺（第一批），再做逐文件撤销、网页对等、`@`、评论、`/files`；主线串行，Rust 底层在独立 worktree 并行                                                                                                                                                                                                                                   |

## 阶段总览

| 阶段 | 内容                                 | 依赖                                                               | 退出条件                                                                                                                                     |
| ---- | ------------------------------------ | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| F0   | 改造前基线走查                       | 无                                                                 | 4 条脚本在桌面和网页各跑一遍，记下步数、是否离开 Cognia、死路，写入证据账本                                                                  |
| F1   | 网页对等地基                         | 无                                                                 | 网页端能保存文件，文件树和 git 状态能自动刷新，各处配对判断一致，桌面发起的轮次在网页上有改动卡                                              |
| F2   | 账本统一回滚                         | 无（逐文件撤销用于重叠运行时依赖 ADR-0255 §5）                     | 卡片、「回到这里」和对话改动标签都走账本；能逐文件、逐块撤销并重新应用；冲突逐个处理；撤销会告知 Agent；SDK 检查点已删除；Squad 等运行能撤销 |
| F3   | 对话改动与源代码管理标签             | 无（先沿用现有整轮撤销，F2 完成后接入逐文件撤销）；网页部分依赖 F1 | 四处「显示改动」收敛为两个标签：账本归对话改动、git 归源代码管理；来源齐全；每个 diff 都能跳到行编辑                                         |
| F4   | 工作区、对话文件、项目、Pro IDE 标签 | 网页部分依赖 F1                                                    | 工作区标签无开关、多根树、编辑器入口已上提；对话文件并入浏览产物；项目去掉重复；Pro IDE 成为独立标签                                         |
| F5   | Open in                              | 桌面部分随第一批；网页部分（中继票据）随 F1                        | 桌面端多编辑器可用；远程 Host 经中继打开 code-server；安全评审通过                                                                           |
| F6   | 统一 `@` 选择器与文件索引            | 无                                                                 | `@` 能分组搜到四类文件；⌘K 能搜到工作区文件；⌘P 与 `@` 共用索引                                                                              |
| F7   | 审阅反馈闭环                         | F3                                                                 | diff 能按行写评论，评论成为输入框标签一起发送，Agent 按评论修改；编辑器评论带上代码                                                          |
| F8   | `/files` 与分享                      | 无                                                                 | 固定到侧栏；双向跳转；高级功能用到才出现；团队文件按服务端能力显示；一个分享对话框                                                           |
| F9   | 验收与文档                           | F1–F8                                                              | 4 条脚本在两端都通过；ADR 改为 Accepted；子系统文档和 CLAUDE.md 更新                                                                         |

每个阶段单独提交。面向用户的阶段（F1–F8）各附一个 changeset（`cognia-next`，minor）。重复组件按「组件正本」一节，在碰到它的阶段里迁移，不单开重构阶段。

## 执行顺序

阶段编号按主题划分，实际执行顺序如下。主线一次只推进一个阶段，提交后再开始下一个。账本和编辑器注册表这类 Rust 底层工作可以在独立 worktree 里并行，完成后再接入界面。

| 批次 | 内容                                                                                                                | 说明                                                                             |
| ---- | ------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| 0    | F0 基线走查                                                                                                         | 先记录改造前的状态                                                               |
| 1    | F4（工作区标签去掉开关、Pro IDE 独立、对话文件和项目去重）→ F5 桌面部分 → F3（两个改动类标签，先沿用整轮撤销）      | 先解决日常最痛的三件事：没有 Open in、diff 不能跳去编辑、标签里一堆开关          |
| 2    | F2（逐文件和逐块撤销、重新应用、冲突逐个处理、撤销后告知 Agent、「回到这里」两按钮、删除 SDK 检查点、补写改动记录） | Rust 部分（选择性撤销、已撤销到已应用、整个对话的净改动）可在批次 1 期间并行开发 |
| 3    | F1 网页对等 + F5 网页部分（中继票据换 cookie）                                                                      | 安全评审在本批次完成                                                             |
| 4    | F6 `@` 选择器与文件索引 → F7 审阅反馈                                                                               | F7 依赖 F3 的 diff                                                               |
| 5    | F8 `/files` 与分享                                                                                                  | 含 authoring kit 重新 pin                                                        |
| 6    | F9 验收与文档                                                                                                       | 依赖搜索索引超限修复（R9）                                                       |

## 组件正本与迁移归属

| 能力          | 正本                                                                                               | 迁移的调用方                                                                                                                                                                                                                                                                                                       | 迁移阶段                                                            |
| ------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------- |
| 文件树        | `components/editor/project/project-file-tree.tsx`（底层是 `components/ai-elements/file-tree.tsx`） | `components/skills/editor/skill-file-tree.tsx`、`components/devices/granted-workspaces/granted-workspace-browser.tsx`、`components/shell/workspace-folder-picker.tsx`、`components/team-files/team-folder-picker.tsx`、`components/files-library/files-folder-tree.tsx`、`components/share/share-files-picker.tsx` | F4（工作区类）、F8（`/files` 与团队类）；Skill 编辑器在 F4 末尾迁移 |
| 改动列表      | `components/source-control/changes-view.tsx`                                                       | `components/chat/turn-changes-card.tsx`、`components/artifacts/workspace-mode/snapshot-review.tsx`、`task-resources-panel.tsx`、`components/context-workbench/panels/source-control-workbench-panel.tsx`、`components/mobile/remote-sessions/session-changes-panel.tsx`                                            | F3（手机端只做展示迁移，不加功能）                                  |
| diff          | `components/source-control/diff-viewer.tsx` + `components/diff/line-diff-view.tsx`                 | `task-resources-panel.tsx` 中裸 `<pre>` 的 diff；凡是展示文件 diff 的 Monaco 封装                                                                                                                                                                                                                                  | F3                                                                  |
| 逐块审阅      | 新建中立块视图 `{id, header, range, status, comment?, actions}`                                    | `components/artifacts/review-hunk-item.tsx`、`components/source-control/hunk-review-item.tsx`、账本面板的逐块复选框                                                                                                                                                                                                | F3 建立，F7 接入评论                                                |
| 预览          | `components/file-viewer/file-preview-surface.tsx`                                                  | `components/files-library/files-preview-pane.tsx` 的预览主体、`workspace-file-preview.tsx`、`components/skills/skill-file-preview.tsx`、`project-file-fallback.tsx`、账本面板的 Source/Preview                                                                                                                     | F4、F8                                                              |
| 对话产物列表  | 对话文件标签                                                                                       | `components/artifacts/artifact-list.tsx`（「浏览产物」标签），筛选和右键菜单并入                                                                                                                                                                                                                                   | F4                                                                  |
| 菜单          | `components/shared/menu-kit.tsx`                                                                   | `components/files-library/files-menu.tsx`                                                                                                                                                                                                                                                                          | F8                                                                  |
| 上传/产物投影 | 一份投影，供 `lib/files-library` 和 `lib/filespace` 共用                                           | `lib/files-library/sources.ts`、`lib/filespace/sources.ts`                                                                                                                                                                                                                                                         | F4                                                                  |
| 小工具        | 文件名清洗、`formatBytes`、产物图标映射各留一份                                                    | `lib/files-library/safe-filename.ts` 与 `fileSpaceSegmentName`；`lib/storage/usage.ts` 与 `lib/perf/backend/format.ts`；`files-entry-icon.tsx` 与 `artifact-icons.tsx`                                                                                                                                             | 碰到哪个阶段就在哪个阶段做                                          |

迁移时，被替换组件的测试改为覆盖正本的调用方。被删掉的文件从 `scripts/gates/colocated-test-baseline.json` 中移除（该表只减不增）。

## F0　改造前基线走查

1. 在 `docs/evidence/` 新建账本 `2026-12-06-file-work-convergence.md`，用 `evidence-driven-dev` 的格式。
2. 按「验收脚本」一节的 A1–A4，分别在桌面（本机 Host）和网页（浏览器配对桌面 Host）各跑一遍。每一步记录：点击或按键次数、是否需要离开 Cognia（Finder、外部编辑器、终端）、死路和报错原文。网页端的已知死路（无法保存、不自动刷新、看不到改动卡）照实记录，不先修。
3. 截图放在账本旁的目录里，账本中引用。

退出：两端 × 4 条脚本的基线表齐全。

## F1　网页对等地基

现状：

- 浏览器配对 Host 后，文件读写、搜索、账本补丁集与撤销、git 读写都能走 companion RPC，桌面 Host 和无界面 Host 都行（`crates/cognia-companion-rpc`）。
- 文件监听（`plugin_fs_watch`）、`git_watch_*`、`fs_walk_workspace` 都是 client-only，浏览器收不到变化事件。
- `lib/files/workspace-fs.ts` 写文件时不取交互审批租约，而 Host 对 `workspace.write` 要求租约（`crates/cognia-companion-rpc/src/rpc/remote_execution.rs`）。推断网页端保存会被拒（428），未实测。
- 配对判断分散在三处，读的是不同的存储：`hasWorkspaceFsBackend`（`lib/files/workspace-backend.ts`）、`hasWebCompanionTarget`（`lib/files/workspace-search.ts`）、`detectHostProfile`（`lib/platform/capabilities.ts`）。
- 改动记录（`codeAdoptionTurns`）不在任何 companion 同步表里。

做法：

1. **先复现。** 在网页配对桌面 Host 的环境里保存一个文件，确认是否被拒；结果写进账本。若确实被拒，`workspace-fs.ts` 的写入、建目录、改名、删除、回收、复制、上传都要先取得交互租约，复用 `lib/task-workspace/user-action.ts` 和 `runGitUserAction`（`lib/git/commands.ts`）已有的租约路径，不另写。
2. **统一配对判断。** 新增一个谓词“当前能否到达执行 Host”，同时读凭据簿和远程 Host 存储（与 `detectHostProfile` 同源）。上面三处改为调用它，并删掉各自的判断。`lib/git/commands.ts` 中关于“desktop-only for now”的过时注释一并删除。
3. **Host 端监听推送。**
   - Host 新增 `fs_watch_start` / `fs_watch_stop` 和 `git_watch_start` / `git_watch_stop`（目标为 execution，能力为 `host.observe` / `workspace.read`），按客户端和根目录做引用计数：有人看就开监听，没人看就关。
   - 变化事件走 companion 事件总线，做法参照 `task-workspace://resources-changed`（`crates/cognia-companion-bus/src/event_channels.rs`）。
   - 文件监听复用 `crates/cognia-plugin-runtime/src/fs_watcher.rs`，git 监听复用 `crates/cognia-git/src/watcher.rs`，但都要去掉对 Tauri 的依赖（ADR-0196：Tauri 适配放在 `tauri-host` feature 后面）。
   - 监听失败时，客户端退回现有的 5 秒元数据轮询（F10 修复，`lib/files/workspace-watch.ts`）。
   - 桌面连远程 Host 时同样走这条路径。
4. **改动记录同步。** `codeAdoptionTurns` 由拥有它的模块在 manifest 的 `syncHandlers` 里登记（ADR-0250 §14），配对客户端拉取会话时一起拿到。不改 Dexie schema。如果需要新索引，按 `dexie-migration` skill 走，并先问用户。
5. companion API 的目录、响应 schema 和生成文件按现有流程更新，`protocol/headless-command-dispositions.json` 同步更新。

测试：

- 新谓词和租约写入加 Jest 单测。
- Rust 监听引用计数加 in-file 测试，包括无人查看时关闭、失败时上报。
- 推送事件加一个 companion 合约测试。

验证：在网页配对桌面 Host 和配对无界面 Host 两种环境下，确认保存成功、外部修改文件后树和 git 状态在 2 秒内刷新。

## F2　账本统一回滚

现状：

- 本轮卡片的 Undo、「回到这里」和账本面板的 Undo 都走 `undoTaskWorkspace` → `ledger::undo`（`crates/cognia-task-workspace/src/ledger.rs:193`），只能整轮撤销。Apply 已经支持 `PatchSelection`。
- 账本面板调用时不带 origin（`task-resources-panel.tsx:391`）。
- SDK 检查点（`components/chat/checkpoint-action.tsx`、`rewindFiles`）绕过账本。
- Squad 队友、定时任务、best-of-n、harness、连接器运行持有租约，但不写改动记录。
- a2a、网络端点和未知适配器的运行记为 `measurement: "unavailable"`（`lib/task-workspace/capture-support.ts`）。

做法：

1. **撤销支持选择。** `ledger::undo` 增加与 Apply 相同的文件/块选择参数，`task_workspace_undo` 和 `undoTaskWorkspace` 同步扩展。
   - 选择范围内的文件做三方合并；未选中的文件保持 applied。
   - 补丁状态新增“部分撤销”，否则卡片会误以为整轮已撤销。具体名称和取值在实现时与 `PatchState` 对齐。
   - 重叠运行（ADR-0255 §2）中，只有写入回执能解释全部改动的文件才可逐个撤销。这依赖 ADR-0255 §5 的逐文件 reversible 标记，当前 `PatchFile` 还没有这个字段。§5 未落地前，重叠运行保持只读，并显示原因。
2. **origin 一律传入。** 所有账本调用都带上运行的 origin，修掉 `task-resources-panel.tsx:391`。该面板在 F3 退役，修复先落在共享的 client 层，加一个回归测试，保证不带 origin 无法调用。
3. **「回到这里」一个对话框。**
   - 两个按钮并列、不设默认：「只退对话」和「对话和文件一起退（撤销 N 个文件）」。
   - 后者先列出将撤销的轮次和文件；有文件不能撤销（未记录、不可逆）时，按钮置灰并写明原因。
   - 文件部分沿用 `lib/chat/restore-point.ts` 的整体预检，有冲突就不开始，并列出冲突文件。
   - 对话框中嵌的 `CheckpointAction` 删除。
4. **删除 SDK 检查点。** 删除 `checkpoint-action.tsx` 及其入口、`agent-execution-handle.ts` 中的 `rewindFiles` 路径、`enableFileCheckpointing` 接线（`claude-sdk-options.ts`、`build-options.ts`），以及只服务于检查点的标志分支。`claudeSdkParityV1` 若还有其他用途就保留。sidecar 控制面上对应的 control 也删掉。
5. **补写改动记录。** Squad 队友（`lib/squads/`）、定时任务执行器、best-of-n、harness、连接器 ai-loop：只要打开了账本租约，就在结算时写入改动记录，复用 `lib/code-adoption/turn-tracker.ts` 的结算入口，不另写。这样它们的轮次在所属会话中会显示卡片。没有会话的运行（例如纯后台定时任务），其记录只出现在 `/files` 的工作区文件和账本里。
6. **确认 a2a 和网络端点。** 查明这些适配器是否会写本地工作区：
   - 不写：卡片显示“此运行的文件改动不在本机”。按 Rule 7 三个轴同时落实：类型注释、UI 标签、测试。
   - 写：改为走 observed run 捕获。
7. **重新应用。** 账本允许「已撤销 → 已应用」：`ledger::apply` 目前只接受 `Ready` 和 `Conflict`，改为也接受 `Reverted`，同样做三方合并，冲突时提示。按轮、按文件、按块都可以重新应用。逐文件、逐块的选择沿用第 1 步的选择参数。
8. **冲突逐个处理。** 单轮或单文件撤销时，能干净合并的文件照常撤销；冲突的文件列在对话改动标签里，每个文件用账本现有的三种处理（`RetryMerge`、`ApplyTask`、`KeepCurrent`）解决。整轮状态在全部冲突解决前显示为「部分撤销」。
9. **撤销后告知 Agent。** 撤销或重新应用成功后，在该对话的输入框里放一个标签，例如「已撤销：第 3 轮对 a.ts 的改动」，复用 ADR-0181 的标签暂存路径，随下一条消息发出，用户可以删掉。同一文件的多次操作合并成一个标签，只描述最终状态。
10. **用词。** 「撤销」只用于 Agent 的轮、文件、块；「回到这里」只出现在消息菜单；「丢弃更改」只出现在源代码管理，确认框写明「会同时丢掉你自己的修改」。i18n 键按这三个词分开，不复用。

测试：

- Rust：选择性撤销、部分撤销状态、重叠运行逐文件规则。
- Jest：恢复对话框的两个选项、origin 必传、各执行器写记录。
- 删除检查点后，相关测试一并删除或改写。

## F3　对话改动与源代码管理标签

现状：

- 「显示改动」散在四处：Workspace 标签的 Review（`components/artifacts/workspace-mode/workspace-review.tsx`、`snapshot-review.tsx`）、项目标签（`project-overview-panel.tsx` 内嵌 `ChangesView`）、Source control 标签（`components/context-workbench/panels/source-control-workbench-panel.tsx`）、账本面板（`task-resources-panel.tsx`）。
- Review 的「本会话」来源实际上是按路径过滤 git 未提交改动（`types/review.ts`、`workspace-review.tsx`），不是账本。
- 「本轮」来源由 `hooks/git/use-session-turn-reviews.ts` 和 `review-scope-picker.tsx` 计算。快照审阅是只读的，也没有打开某一行的入口。
- 「发送这一块/这个文件」已经接入（`snapshot-review.tsx`、`components/source-control/hunk-actions.ts`、`file-chat-context.ts`）。
- `/source-control` 已有「智能体改动」视图（`components/source-control/agent-changes/`），按仓库列出 ADR-0227 的 changeset。

边界：**对话改动只看账本，源代码管理只看 git。** 非 git 根目录只有对话改动。

做法：

1. **对话改动标签（新）。** 在 `components/artifacts/chat-dock-panels.tsx` 注册，英文名 Conversation changes。由哪个模块拥有，以 `pnpm audit:modules` 的结论为准：优先放进已有模块的 manifest，不新建顶层目录。
   - 来源选择器：本轮、指定一轮、整个对话。复用 `review-scope-picker.tsx` 与 `lib/review/scope.ts` 的账本部分。
   - 「整个对话」是新能力：账本把本对话各轮补丁合成一份净改动。合成规则在 `crates/cognia-task-workspace` 中实现：基线取第一轮之前，结果取当前状态，被撤销的轮次不计入。
   - 文件列表用 `ChangesView`，diff 用 `diff-viewer.tsx`。每个文件和每一块提供：撤销（第一批先整轮，F2 后逐文件、逐块和重新应用）、应用（隔离运行尚未应用时，沿用账本面板的 Apply 和选择）、写评论（F7）、在工作区打开到行、Open in（F5）。
   - 本对话的工作已生成 changeset 时，顶部显示一行状态（例如「已固定为 changeset · 待审核」），链接到 `/source-control` →「智能体改动」中对应的条目；那边的条目也加上「打开对话」。
   - 不提供 git discard，也不提供暂存或提交。
2. **源代码管理标签（收窄）。** 保留现有 Source control 标签，只管 git。
   - 来源：未提交、已暂存、某次提交、分支。
   - 文件列表改用 `ChangesView`，替换该面板自己的行渲染；diff 用 `diff-viewer.tsx`。
   - 操作：暂存/取消暂存、discard（只在这里）、逐块操作、提交框（复用 `CommitBox`）、推送、写评论发回 Agent（F7）。
   - 分支头复用 `BranchHeader`。完整功能（worktree、冲突、stack、智能体改动）仍在 `/source-control`，标签里提供跳转。
   - 原 Review 的「本会话」路径过滤，作为一个筛选开关保留在这里（只看本对话碰过的路径）。
3. **本轮卡片。** 「查看改动」打开对话改动标签并定位到本轮；卡片里的文件列表改用 `ChangesView` 的紧凑模式。
4. **退役。** Workspace 标签的 Review 和 Current task 开关、账本面板从 dock 注册中删除，组件文件一并删除。会话中保存的旧 tab id 在恢复时丢弃（ADR-0214 的恢复路径要能跳过未知 id，加测试确认）。
5. **中立块视图。** 建立 `{id, header, range, status, comment?, actions}` 视图，接入 AI 提议、git、账本三个适配器；`review-hunk-item`、`hunk-review-item` 和账本复选框改为调用它。

测试：

- 两个标签的来源切换；整个对话的净改动合成（Rust 单测，覆盖被撤销的轮次）；撤销与应用；discard 只在源代码管理出现；changeset 状态行与互链；恢复时丢弃旧 tab。
- E2E：新增 `tests/e2e/web/conversation-changes-tab.spec.ts`（静态构建 + 模拟 Host），覆盖本轮卡片 → 对话改动 → 撤销一个文件。按 `cognia-e2e` skill 选择模拟边界。

i18n：

- 新增键放在 `i18n/messages/{en,zh-CN}/` 下的对应命名空间，然后运行 `pnpm i18n:build`。
- 退役面板的键一并删除，再运行 `pnpm lint:i18n`。
- 标签名：对话改动 / Conversation changes，源代码管理 / Source Control（沿用现有）。

## F4　工作区、对话文件、项目、Pro IDE 标签

现状：

- Workspace 标签内有三排开关（`components/artifacts/workspace-mode/dock-workspace.tsx`）。工作区树和编辑器在 All workspace + Editor 下（`project-editor-workbench.tsx`）。编辑器侧栏的逐文件 AI、Comments、Inspect、Proposal 藏在第 5 层。
- 对话文件面板（`components/filespace/conversation-files-panel.tsx`，中文名「对话文件」）列出工作区挂载、上传和产物，目录转交给 Workspace 标签。
- 「浏览产物」标签（`components/artifacts/artifact-list.tsx`）也列出本对话的产物，带筛选和右键菜单。
- 项目标签（`components/artifacts/workspace-mode/project-overview-panel.tsx`）包含根目录切换、分支头、端口租用、会话数，以及一份完整的 `ChangesView`。

做法：

1. **工作区标签（保留名称，去掉开关）。**
   - 只管磁盘。根列表来自 `lib/filespace/resolve.ts` 的工作区挂载：项目根、附加目录、隔离运行的 worktree，每个根都是 `ProjectFileTree` 的顶层节点，并标明类别。搜索和 ⌘P 覆盖所有根。
   - 点击文件后在本标签内打开 Monaco 工作台或共享预览。原有编辑器能力整体保留，`ProjectEditorFileWorkbench` 不重写。
   - 入口上提：
     - 文件树右键：逐文件 AI、Inspect、在文件库中显示、Open in、在 Pro IDE 中打开。
     - 编辑器右键和选区工具栏：Comment、Add to chat、Ask AI。选区工具栏 `editor-selection-toolbar.tsx` 已经有这三项。
     - 编辑器工具栏：大纲、Problems、Proposal review、分屏。
     - ⌘P 在标签内全局可用，不再要求编辑器先获得焦点。
   - 删除三排开关。Current task 和 Review 已在 F3 移走；引擎切换改由第 4 步的 Pro IDE 标签承担。
2. **对话文件标签（收窄并合并）。**
   - 只管本对话的上传、产物和分享，不再列工作区挂载。
   - 「浏览产物」标签的筛选和右键菜单并入后，该标签退役；点开产物仍然打开它自己的产物标签。
   - 行动作：打开、分享（先接旧对话框，F8 改为统一对话框）、复制链接、下载、存到团队文件、在文件库中显示。
3. **项目标签（去重）。** 保留根目录、端口租用、会话数；内嵌的 `ChangesView` 和分支操作换成一行摘要（例如「3 个未提交 · main」），点击打开源代码管理标签。
4. **Pro IDE 标签（新）。** 把 `code-server-pane.tsx` 和 `code-server-web-pane.tsx` 从 Workspace 标签的引擎切换中拿出来，注册为独立标签。
   - 工作区标签的「在 Pro IDE 中打开」切到这里，并定位到同一文件和行。
   - 未安装 code-server 时，标签内显示安装入口；Rule 7 的三处（类型、UI 标签、测试）同时落实。
   - 删除 `editor-engine-toggle.tsx`，只保留其中「本机 VS Code 可用时」的回退，并入 F5 的编辑器注册表。
5. **入口。** 新标签页（`components/artifacts/dock-new-tab-page.tsx`）的「本任务的工具」把这六个标签按可用性做成磁贴，「More tools」里不再重复列出。对话里的卡片直达对应标签，任何标签都不自动打开。
6. **合并投影。** `lib/files-library/sources.ts` 与 `lib/filespace/sources.ts` 的上传/产物投影合成一份，放在两者都能按 G3 规则导入的 `api` 文件里。命名以 F03 修复后的 `lib/filespace/sources.ts` 为准，旧深链继续能解析。
7. **迁移工作区类文件树。** `granted-workspace-browser.tsx`、`workspace-folder-picker.tsx`、`share-files-picker.tsx`、`skill-file-tree.tsx` 改用 `ProjectFileTree`。只需选择、不需编辑的场景用它的只读模式；如果还没有只读模式就加一个，不另写树。
8. **统一预览。** `workspace-file-preview.tsx`、`project-file-fallback.tsx` 改用 `file-preview-surface.tsx`。
9. **清理残留。** 删除 `editor-engine-toggle.tsx`、`code-server-pane.tsx`、`use-project-editor.ts`、`hooks/codeserver/use-code-server-chat-bridge.ts` 中指向已退役 Agent Team 编辑器宿主的引用。

测试：

- 工作区标签：多根树、右键入口、⌘P 全局可用。
- 对话文件：不再出现工作区挂载；产物筛选和右键菜单可用。
- 项目：分支摘要能跳转。
- Pro IDE：未安装时的状态；从工作区跳转后定位正确。
- 新标签页：磁贴按可用性出现。
- 投影合并后的命名与深链兼容。
- E2E：新增 `tests/e2e/web/workspace-tab.spec.ts`，覆盖打开、编辑、保存、外部修改后刷新（依赖 F1）。

## F5　Open in

现状：

- 桌面端只有只支持 VS Code 的 `codeserver_open_in_local_vscode` / `codeserver_local_vscode_available`（`src-tauri/src/codeserver/commands.rs:756,780`）。二进制查找走 `src-tauri/src/cli_bridge/detect.rs`。
- TUI 里有编辑器检测（`cli/src/tui/runtime/editor.ts`），但没有 Zed，且只能在 Node 中运行。
- 远程 Host 的 code-server 只能在 Host 本机的浏览器里嵌入（`lib/codeserver/web-embed.ts`）。中继要求每个请求都带 bearer，iframe 带不上。
- 只有通过桌面安装器装的 Host 才有 SSH 绑定（`stores/remote-host/remote-host-store.ts`）。
- 「在 Finder 中显示」只看 `isTauri()`，桌面连远程 Host 时会拿 Host 的路径在本机打开（`project-editor-workbench.tsx:1898`）。

做法：

1. **编辑器注册表（Rust）。**
   - 按 `scripts/gates/rust-architecture.json` 选出最低能承载进程启动的 crate；没有合适的就新建一个并登记层级。
   - 把 `cli_bridge::detect` 的二进制查找下沉到那里，`src-tauri` 只保留 command 薄壳（`tauri-host` feature）。
   - 支持的编辑器：VS Code / Insiders / VSCodium、Cursor、Windsurf、Zed、JetBrains 系、Sublime、系统文件管理器。逐个查证命令行跳转参数（`--goto file:line:col`、`zed file:line:col`、JetBrains `--line` 等）并写进注释。
   - 返回已安装列表，并支持打开 `path:line:col`。
2. **首选编辑器**作为设置项，由拥有它的模块在 manifest 中认领（`settings.keys`），通过 settings view 读写，不往 `SettingsState` 里加 setter。
3. **入口**：文件树、编辑器工具栏、每个 diff 头、对话文件卡片、本轮卡片。都用同一个 `Open in ▾` 组件：主按钮打开首选编辑器，下拉列出其他编辑器。
4. **远程 Host 的判断**：当工作区所在的 Host 不是本机时，不调用本机打开，改走第 5 步。「在 Finder 中显示」同样加上这个判断，修掉现有的坑。
5. **中继票据换 cookie。**
   - Host 新增 `codeserver_relay_ticket`（执行目标，需要该工作区的读权限），返回一次性票据。票据有效期很短，绑定设备、Host 和工作区根。
   - 中继 `/ide/relay` 新增票据兑换：成功后设置 HttpOnly、Secure、SameSite=Strict、Path 限定在中继前缀的会话 cookie，此后 iframe 和新标签页里的请求凭 cookie 通过。
   - 会话 cookie 有效期与设备授权绑定，设备被撤销时立即失效。
   - 在 Pro IDE 标签中打开，带上文件和行号，复用 `codeserver_open_file`。
   - 上线前跑 `security-review`，并由 `tauri-rust-reviewer` 审 Rust 部分。
6. **Remote-SSH 链接**：Host 有 SSH 绑定时，下拉中额外提供 VS Code 和 Cursor 的 Remote-SSH 链接。链接格式在实现时按各自的官方文档核实。
7. **惰性状态（Rule 7）**：Host 未安装 code-server 时，网页端的 Open in 显示「Host 未安装 Pro IDE」并给出安装入口；类型注释、UI 标签和测试三处同时落实。

测试：

- Rust：每种编辑器的检测与参数拼装；票据一次性、过期、绑定校验。
- Jest：入口组件、远程判断、惰性状态。

## F6　统一 `@` 选择器与文件索引

现状：

- `@` 只搜工作区文件（`fs_search_workspace`，200 ms 防抖，最多 50 条）。
- 产物和画布在「+ ▸ Records」里（`lib/chat/mentions/entity-sources.ts`）。
- 库里的上传和图片在输入框里选不到。
- ⌘K 的文件提供方跳过 `workspace-file`（`lib/global-search/providers/files.ts`）。

做法：

1. `@` 弹层分四组：工作区文件/文件夹、我的文件（上传/图片）、产物/画布、团队文件（工作区开启时）。四组共用 `lib/chat/mentions/pick-registry.ts` 的注册表。新增「我的文件」的 pick handler，选中时按附件放入，复用 `use-in-chat.ts` 已有的附件转换。
2. 空查询时列出最近 5 个，来源是各组最近使用和最近修改的合并。
3. **共用文件索引。** 工作区文件搜索、库条目搜索和团队文件搜索在一个 `lib/` 查询模块里合并，`@`、⌘K 的文件提供方和工作区标签的 ⌘P 都调用它。工作区部分继续用原生 `fs_search_workspace`，不在浏览器里建第二份索引（与 G01 的边界一致）。搜索缓存的键包含 Host 身份（F11 修复已做）。
4. ⌘K 加上工作区文件，打开时进入其对话的工作区标签。

测试：分组和最近列表、库文件作为附件、⌘K 打开工作区文件、Host 切换后缓存失效。

## F7　审阅反馈闭环

现状：

- diff 到输入框标签的链路已通（`buildDiffContextSelection`），但只能整块发送。标签不能写评论：store 只有增、删、替换、提升（`stores/chat/chat-store.ts`）。
- 编辑器 Comments 发送时不带代码（`context-comments-panel.tsx`）。
- `/source-control` 的逐块评论只存在 localStorage 里（`stores/git/diff-review-store.ts`）。
- `ReviewFeedbackBundle` 只用于 GitHub PR（`types/review.ts`）。

做法：

1. `diff-viewer.tsx` 支持按行选择，行号锚定用新侧的行区间，复用 `FileSelectionRef` 的行区间字段。
2. 标签可以就地写评论：store 增加“设置评论”动作，`artifact-selection-chips.tsx` 的评论从只读改为可编辑。格式化输出已支持 `Comment:`（`lib/artifacts/format-selection-context.ts`）。
3. **输入框就是批次。** 每条评论直接成为输入框里带代码和评论的标签；写几条就有几个标签，发送消息时一起发出。不另建队列，`ReviewFeedbackBundle` 仍只用于 GitHub。实现前确认输入框标签在切换对话、刷新后是否保留；如果不保留，按现有草稿机制补上，不新建表。
4. 编辑器 Comments 发送时附带锚定的代码片段。
5. `/source-control` 和源代码管理标签的逐块评论加上「发到对话」，以标签形式进入当前对话的输入框；在 `/source-control` 页面上先选择对话。
6. 中立块视图（F3）接入评论字段。

测试：按行选择、标签评论编辑、多个评论标签一起发送时的格式、编辑器评论带代码。E2E：A3 脚本的网页版。

## F8　`/files` 与分享

现状：

- `/files` 在侧栏的 auxiliary 组里，固定区是 issues、inbox、workflows、squads（`packages/plugin-contract/src/types/shell/sidebar.ts`）。
- 聊天界面里没有任何入口指向 `/files`。
- Use in chat 默认用当前会话（`lib/files-library/use-in-chat.ts:103`）。
- 团队文件的入口一直画出来（`lib/team-files/ports/team-files.ts`），服务端默认关闭（`COLLAB_TEAM_FILES_ENABLED=false`）。
- 「Documents」只包含画布（`lib/files-library/filter.ts`）。
- 分享分在三处，分享记录在设置 → 数据里（`components/settings/data/tabs/backup-restore-tab.tsx`）。
- 「Shared with me」既是一个视角，也是团队文件下的一个位置。
- 删除对话时，没收藏、没放进文件夹的上传和产物会一起删除，删除确认框里没有提到这一点（保留规则见 ADR-0200，文案见 `files.preview.sourceDeleted`）。
- 「工作区文件」分区列出各对话里 Agent 写过的文件（账本索引，仅桌面），名字容易和 dock 的工作区标签混淆。

做法：

1. **固定到侧栏。** 把 `files` 加入固定集合。这会改动 `packages/plugin-contract`，authoring kit 的 pin 因此失效，要按 §26 从干净的 checkout 重建并发布 kit，再更新 `authoring-kit.lock.json`。这一步单独提交。
2. **双向跳转。** 对话里的文件卡片、工作区标签和对话文件标签的右键菜单提供「在文件库中显示」（打开 `/files?item=`）；`/files` 中的 Open 打开对话的工作区标签（磁盘文件）或对话文件标签（上传和产物）。
3. **Use in chat 先问。** 弹出「当前对话 / 新对话」两个选项；当前会话不可写时只给新对话。
4. **用到才出现。**
   - 智能集合分组只在已有集合时显示；标签筛选只在已有标签时显示。
   - 五个视角收进一个下拉菜单，当前视角显示在页头。
   - 手机端的紧凑布局同步调整。
5. **团队文件按能力显示。** 团队文件的侧栏分组、「+ ▸ 团队文件」和「存到团队文件」只在协作服务对某个工作区公布 `team-files` 时出现。没有任何工作区开启时，设置里的团队文件分区说明如何开启。原来「已登录但未开启」的空态删除。
6. **改名。**
   - 画布专用的分区改成能看出只含画布的名字；PDF 等文档仍归在上传里，但分区说明写清楚。
   - 「工作区文件」分区改名「智能体写过的文件」，定位为跨对话的智能体写入历史；打开时进入所属对话的工作区标签并定位到文件。网页端在 F1 之后经 Host 可用。
7. **统一分享对话框。**
   - 新建一个分享对话框，内含三种方式：快照链接（复用 `components/share/share-link-dialog.tsx`）、实时网络盘（复用 `live-share-dialog.tsx` 的授权逻辑，在 Host 文件共享服务可用时出现）、团队授权（复用 `team-share-access-dialog.tsx`，在团队文件中出现）。
   - 每种方式说明谁能看、快照还是实时、何时失效、如何撤回。
   - 所有「分享」入口都打开这个对话框。
   - 分享记录从设置 → 数据移到对话框的「已有分享」和文件的访问区（`lib/files-library/access.ts`）。
   - 团队文件下的「Shared with me」位置改名。
8. **来源与「只看我保留的」。** `/files` 的每一项都标明来源对话（列表列、卡片角标、预览侧栏），并新增「只看我保留的」筛选，只显示收藏、在文件夹里或打了标签的项。来源对话已删除的项沿用现有的「所在对话已删除」说明。
9. **删除对话时说清楚。** 删除确认框（经 `lib/chat/session-archive-writes.ts` 的删除路径，批量删除同样适用）先统计本对话未保留的上传和产物，显示「N 个上传、M 个产物未保留，会一起删除」，并提供「保留到文件库」勾选。勾选后，删除前先把这些项放进一个以对话标题命名的文件夹。已收藏或在文件夹里的照常保留，归档不受影响。
10. 迁移 `files-menu.tsx` 到 `menu-kit`；`/files` 文件夹树和团队文件夹选择器改用 `ProjectFileTree` 的只读模式；`files-preview-pane.tsx` 的预览主体改用 `file-preview-surface.tsx`，侧边信息保留。

测试：侧栏固定、双向跳转、Use in chat 选择、用到才出现的条件、团队文件按能力显示、分享对话框三种方式的出现条件与撤回、来源标注与「只看我保留的」、删除对话时的统计与保留（单个和批量）。E2E：更新 `tests/e2e/web/files-library.spec.ts` 和 `tests/e2e/mobile/files-library.spec.ts`。

## F9　验收与文档

1. 用改造后的版本重跑 F0 的 4 条脚本，两端都跑，填写对比表。任何一端出现死路就算不通过。
2. ADR-0267 改为 Accepted，补齐实施记录。ADR-0222 和 ADR-0223 的修订由「提议中」改为已实施。
3. 用 `subsystem-docs` skill 更新 `docs/content/docs/{en,zh}/subsystems/files/`，新增文件类 dock 标签与 Open in 的说明；运行 `pnpm docs:build`（需先解决搜索索引超限，见 R9）。
4. 更新 CLAUDE.md 子系统表的 Files page、Conversation FileSpace、Source control 行：文件类 dock 标签、编辑器注册表 crate、退役的面板。
5. 运行 `preflight` skill，跑一遍相关门禁：`pnpm typecheck`、`pnpm lint`、`pnpm lint:i18n`、`pnpm audit:colocated-tests`、`pnpm audit:modules`、`pnpm audit:rust-architecture`、companion API 检查，以及受影响的 Jest 套件和 cargo 测试。不跑覆盖率。

## 验收脚本

每条在桌面（本机 Host）和网页（浏览器配对 Host）各跑一遍，改造前（F0）和改造后（F9）各记录一次：步数、是否离开 Cognia、死路。

| 编号 | 名称         | 步骤                                                                                                                                                                       | 通过标准                                                                                                                                                |
| ---- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A1   | 审改动与回滚 | 让 Agent 修一个 bug → 在本轮卡片上查看改动 → 逐个文件看 diff → 撤销其中一个文件 → 重新应用它 → 再撤销一次并发一条消息 → 用「回到这里」把对话和文件一起退回到更早的一条消息 | 不离开对话和 dock；撤销单个文件后其他文件不受影响；重新应用后内容与撤销前一致；下一条消息带上「已撤销」标签；回退后磁盘内容和对话都回到那条消息时的状态 |
| A2   | 接手编辑     | 从 diff 跳到文件，改一行并保存 → 在 VS Code 或 Cursor 中打开到这一行                                                                                                       | 从 diff 到编辑一步；保存在网页端成功；外部编辑器打开到正确的行（网页端打开的是 Host 上的 code-server）                                                  |
| A3   | 审阅反馈     | 在 diff 中选几行写评论，共写 3 条 → 一起发给 Agent → Agent 按评论修改                                                                                                      | 3 条评论作为一批标签发出，每条都带代码和评论；Agent 的回复逐条对应                                                                                      |
| A4   | 找回与引用   | 新对话中用 `@` 同时引用一个工作区文件和一份以前上传的 PDF → 用 ⌘K 找到上周 Agent 写的文件并在会话中打开                                                                    | `@` 一次能搜到两类文件；⌘K 能搜到工作区文件，并直接打开到其对话的工作区标签                                                                             |

## 风险与待验证

| 编号 | 内容                                                                                       | 处理                                                                                  |
| ---- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| R1   | 网页端保存会被拒（428），目前只是推断                                                      | F1 第一步复现，结论写进账本                                                           |
| R2   | 逐文件撤销在重叠运行中依赖 ADR-0255 §5，而 §5 尚未落地（`PatchFile` 没有 reversible 字段） | F2 先做非重叠运行；重叠运行在 §5 落地前保持只读，并显示原因                           |
| R3   | a2a 和网络端点的 Agent 是否写本地工作区未知                                                | F2 第 6 步查明，按结论走两个分支之一                                                  |
| R4   | 中继票据换 cookie 是新的认证面                                                             | F5 上线前必须完成安全评审；票据一次性、短时、绑定；cookie 范围限定                    |
| R5   | Host 端监听在多用户 Host 上会占用资源                                                      | 引用计数，无人查看时关闭；每个 Host 设监听根数量上限，超出时退回轮询                  |
| R6   | 改动 `packages/plugin-contract` 会让 authoring kit 的 pin 失效                             | F8 第 1 步单独提交，按 §26 重建 kit                                                   |
| R7   | 删除旧面板后，会话里保存的旧 tab id 恢复失败                                               | F3、F4 加「跳过未知 id」的测试                                                        |
| R8   | 共享工作树中有其他会话在改同一批文件                                                       | 按 CLAUDE.md Rule 8 只提交自己的路径；被其他会话改过的文件按 hunk 暂存                |
| R9   | 文档站搜索索引压缩后超出 Cloudflare Pages 25 MiB 上限（加入 ADR-0267 后超出 77 KB）        | 另开任务修复，例如按语言拆分索引、ADR 只索引标题和摘要；F9 的 `docs:build` 依赖它     |
| R10  | 「已撤销 → 已应用」改变账本状态机，可能与 ADR-0255 的不可逆标记、重叠运行规则冲突          | F2 的 Rust 测试覆盖：不可逆补丁不能重新应用；重叠运行中只有回执能解释的文件可重新应用 |
| R11  | 删除对话时「保留到文件库」要在删除之前完成；批量删除时数量可能很大                         | 先写入文件夹再删除，失败则不删除对话；批量删除给出汇总并支持取消                      |

## 范围外

- 手机端：保持只读，F3 只把它的改动列表迁到 `ChangesView` 做展示，不加功能。
- worktree 生命周期：保留数量、删除前快照、include 列表。
- 团队文件真实网络和真实存储桶的验收（ADR-0262 S7）。
- 文件库内部功能：标签、智能集合、全文分段索引、传输中心本身不改，只改展示方式。
