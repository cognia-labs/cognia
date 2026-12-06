# Cognia 文件工作收敛分阶段实施计划

| 项目     | 内容                                                                                                                                                                                                                              |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 状态     | 可评审草案，2026-12-06                                                                                                                                                                                                            |
| 决策     | [ADR-0267 文件工作在对话旁边完成，每项文件能力只有一个归处](../content/docs/zh/adr/0267-file-work-happens-beside-the-conversation-and-each-capability-has-one-home.md)                                                            |
| 来源     | [文件管理差距审计](../evidence/2026-11-17-file-management-gap-audit.md)，以及 2026-12-06 的代码盘点和开源对照（t3code、Codex app、opencode、Zed、LibreChat、LobeHub、Open WebUI、Cherry Studio、AnythingLLM、AionUi，链接见 ADR） |
| 证据基线 | Cognia `2d66f7396c`                                                                                                                                                                                                               |

Cognia 的文件能力齐全，但现在是按“数据从哪来”分成六层：`/files`、Conversation files 面板、Workspace 面板、Project 和 Source control 面板、任务账本面板、团队文件。同一个文件会在几处出现，每处能做的事都不一样；而最常用的几个动作反而慢，或者根本没有。本计划**一个功能都不删**，只做三件事：

- 按使用频率重新分层：对话流内、会话侧面板（「改动」「文件」两个标签）、完整页面；
- 把主路径上缺的动作补齐；
- 每种能力只留一份实现。

桌面端和配对 Host 的网页端要做到对等。

## 已定决策

完整理由见 ADR-0267。

| 维度       | 决定                                                                                                                                       |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| 主战场     | 会话侧面板；`/files` 是配套资料库                                                                                                          |
| 场景优先级 | 写代码 > 资料库 > 团队                                                                                                                     |
| 原则       | 能力完整；按频率分三层呈现；一项能力一份实现；低频功能用到或开启后才出现；重复组件跟着主路径改造一起迁移                                   |
| 端         | 桌面和网页（配对 Host）对等；手机保持只读，只保证不回退                                                                                    |
| 侧面板     | 两个标签：「改动」（diff 来源、逐文件/逐块撤销与应用、提交、行评论）和「文件」（FileSpace 挂载根 → 文件树 → Monaco 或预览）                |
| 编辑器     | Monaco 工作台的功能全部保留，入口提到右键菜单、⌘P 和工具栏；Pro IDE 切换保留                                                               |
| 回滚       | 任务工作区账本是唯一核心，补逐文件和逐块撤销；「回到这里」一个对话框完成；删除 SDK 检查点；git discard 只出现在「未提交」来源下            |
| Open in    | 桌面：检测多种编辑器、记住首选、跳到行列。远程 Host：经中继打开 code-server（一次性票据换会话 cookie），有 SSH 绑定时另给 Remote-SSH 链接  |
| 网页对等   | Host 端按需监听并推送文件和 git 变化；浏览器写入时取得审批租约；配对判断统一为一个；改动记录同步到配对客户端                               |
| 选择器     | 一个分组的 `@`，空查询时列最近 5 个；同一份索引供 ⌘K 和 ⌘P 使用                                                                            |
| 审阅反馈   | 按行选择并写评论，攒成一批发送；三套逐块模型共用一个中立的块视图                                                                           |
| `/files`   | 功能全部保留；固定到侧栏；会话里提供「在文件库中显示」；Use in chat 先问发到哪个对话；高级功能用到才出现；团队文件位置只在服务端开启时出现 |
| 分享       | 一个入口，三种方式（快照链接、实时网络盘、团队授权）                                                                                       |
| 验收       | 4 条任务脚本，桌面和网页各跑一遍，改造前后都记录                                                                                           |
| 范围外     | 手机端、worktree 生命周期、团队文件 S7、文件库内部功能                                                                                     |

## 阶段总览

| 阶段 | 内容                      | 依赖                                           | 退出条件                                                                                           |
| ---- | ------------------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| F0   | 改造前基线走查            | 无                                             | 4 条脚本在桌面和网页各跑一遍，记下步数、是否离开 Cognia、死路，写入证据账本                        |
| F1   | 网页对等地基              | 无                                             | 网页端能保存文件，文件树和 git 状态能自动刷新，各处配对判断一致，桌面发起的轮次在网页上有改动卡    |
| F2   | 账本统一回滚              | 无（逐文件撤销用于重叠运行时依赖 ADR-0255 §5） | 卡片、「回到这里」和「改动」标签都走账本；能逐文件、逐块撤销；SDK 检查点已删除；Squad 等运行能撤销 |
| F3   | 侧面板「改动」标签        | F2；网页部分依赖 F1                            | 四个旧面板里的改动功能都并入此标签；diff 来源齐全；每个 diff 都能跳到行编辑                        |
| F4   | 侧面板「文件」标签        | 网页部分依赖 F1                                | FileSpace 挂载根加工作区树；编辑器功能入口已提上来；Conversation files 面板退役                    |
| F5   | Open in                   | 入口依赖 F3、F4；核心部分可并行                | 桌面端多编辑器可用；远程 Host 经中继打开 code-server；安全评审通过                                 |
| F6   | 统一 `@` 选择器与文件索引 | 无                                             | `@` 能分组搜到四类文件；⌘K 能搜到工作区文件；⌘P 与 `@` 共用索引                                    |
| F7   | 审阅反馈闭环              | F3                                             | diff 能按行写评论，攒批发送，Agent 按评论修改；编辑器评论带上代码                                  |
| F8   | `/files` 与分享           | 无                                             | 固定到侧栏；双向跳转；高级功能用到才出现；团队文件按服务端能力显示；一个分享对话框                 |
| F9   | 验收与文档                | F1–F8                                          | 4 条脚本在两端都通过；ADR 改为 Accepted；子系统文档和 CLAUDE.md 更新                               |

每个阶段单独提交。面向用户的阶段（F1–F8）各附一个 changeset（`cognia-next`，minor）。重复组件按「组件正本」一节，在碰到它的阶段里迁移，不单开重构阶段。

## 组件正本与迁移归属

| 能力          | 正本                                                                                               | 迁移的调用方                                                                                                                                                                                                                                                                                                       | 迁移阶段                                                            |
| ------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------- |
| 文件树        | `components/editor/project/project-file-tree.tsx`（底层是 `components/ai-elements/file-tree.tsx`） | `components/skills/editor/skill-file-tree.tsx`、`components/devices/granted-workspaces/granted-workspace-browser.tsx`、`components/shell/workspace-folder-picker.tsx`、`components/team-files/team-folder-picker.tsx`、`components/files-library/files-folder-tree.tsx`、`components/share/share-files-picker.tsx` | F4（工作区类）、F8（`/files` 与团队类）；Skill 编辑器在 F4 末尾迁移 |
| 改动列表      | `components/source-control/changes-view.tsx`                                                       | `components/chat/turn-changes-card.tsx`、`components/artifacts/workspace-mode/snapshot-review.tsx`、`task-resources-panel.tsx`、`components/context-workbench/panels/source-control-workbench-panel.tsx`、`components/mobile/remote-sessions/session-changes-panel.tsx`                                            | F3（手机端只做展示迁移，不加功能）                                  |
| diff          | `components/source-control/diff-viewer.tsx` + `components/diff/line-diff-view.tsx`                 | `task-resources-panel.tsx` 中裸 `<pre>` 的 diff；凡是展示文件 diff 的 Monaco 封装                                                                                                                                                                                                                                  | F3                                                                  |
| 逐块审阅      | 新建中立块视图 `{id, header, range, status, comment?, actions}`                                    | `components/artifacts/review-hunk-item.tsx`、`components/source-control/hunk-review-item.tsx`、账本面板的逐块复选框                                                                                                                                                                                                | F3 建立，F7 接入评论                                                |
| 预览          | `components/file-viewer/file-preview-surface.tsx`                                                  | `components/files-library/files-preview-pane.tsx` 的预览主体、`workspace-file-preview.tsx`、`components/skills/skill-file-preview.tsx`、`project-file-fallback.tsx`、账本面板的 Source/Preview                                                                                                                     | F4、F8                                                              |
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
3. **「回到这里」一个对话框。** 两个选项：“只退对话”和“对话和文件一起退”。后者沿用 `lib/chat/restore-point.ts` 的整体预检和冲突即停。对话框中嵌的 `CheckpointAction` 删除。
4. **删除 SDK 检查点。** 删除 `checkpoint-action.tsx` 及其入口、`agent-execution-handle.ts` 中的 `rewindFiles` 路径、`enableFileCheckpointing` 接线（`claude-sdk-options.ts`、`build-options.ts`），以及只服务于检查点的标志分支。`claudeSdkParityV1` 若还有其他用途就保留。sidecar 控制面上对应的 control 也删掉。
5. **补写改动记录。** Squad 队友（`lib/squads/`）、定时任务执行器、best-of-n、harness、连接器 ai-loop：只要打开了账本租约，就在结算时写入改动记录，复用 `lib/code-adoption/turn-tracker.ts` 的结算入口，不另写。这样它们的轮次在所属会话中会显示卡片。没有会话的运行（例如纯后台定时任务），其记录只出现在 `/files` 的工作区文件和账本里。
6. **确认 a2a 和网络端点。** 查明这些适配器是否会写本地工作区：
   - 不写：卡片显示“此运行的文件改动不在本机”。按 Rule 7 三个轴同时落实：类型注释、UI 标签、测试。
   - 写：改为走 observed run 捕获。

测试：

- Rust：选择性撤销、部分撤销状态、重叠运行逐文件规则。
- Jest：恢复对话框的两个选项、origin 必传、各执行器写记录。
- 删除检查点后，相关测试一并删除或改写。

## F3　侧面板「改动」标签

现状：

- 改动相关功能分散在四处：Workspace 面板的 Review（`components/artifacts/workspace-mode/workspace-review.tsx`、`snapshot-review.tsx`）、Project 面板（`project-overview-panel.tsx` 内嵌 `ChangesView`）、Source control 停靠面板、账本面板。
- 「本轮」来源由 `hooks/git/use-session-turn-reviews.ts` 和 `review-scope-picker.tsx` 计算。快照审阅是只读的，也没有打开某一行的入口。
- 「发送这一块/这个文件」已经接入（`snapshot-review.tsx`、`components/source-control/hunk-actions.ts`、`file-chat-context.ts`）。

做法：

1. 新建 dock 标签「改动」，在 `components/artifacts/chat-dock-panels.tsx` 的面板注册里登记。哪个模块拥有它由 `pnpm audit:modules` 决定：优先放进已有模块的 manifest，不新建顶层目录。
2. **diff 来源选择器**提供五种来源：本轮、指定一轮（账本运行）、未提交、分支、某次提交。复用 `review-scope-picker.tsx` 的逻辑和 `lib/review/scope.ts`。非 git 根目录只提供账本来源。
3. **文件列表用 `ChangesView`。** 每个文件和每一块都提供以下动作：
   - 撤销（F2）；
   - 应用（隔离运行尚未应用时，沿用账本面板的 Apply 和选择）；
   - 暂存；
   - 发给 Agent（F7 加评论）；
   - 打开到行（「文件」标签）；
   - Open in（F5）。
4. diff 本体用 `diff-viewer.tsx`。快照来源下也提供「打开到行」。工作区来源保留可编辑的右侧。
5. 来源是 git 工作区时，底部显示提交框（复用 `CommitBox`）。
6. 本轮卡片的「查看改动」打开「改动」标签并定位到本轮；卡片里的文件列表改用 `ChangesView` 的紧凑模式。
7. **旧面板退役。** Workspace 面板的 Review 和 Current task、Project 面板、Source control 停靠面板、账本面板从 dock 注册中删除，组件文件一并删除。会话中保存的旧 tab id 在恢复时丢弃（ADR-0214 的 tab 恢复路径要能跳过未知 id；加测试确认）。
8. 建立中立块视图，接入 AI 提议、git、账本三个适配器。账本面板的复选框和 `hunk-review-item` 改为调用它。

测试：

- 每个新组件和改动过的组件都配同目录测试，覆盖来源切换、撤销与应用、恢复时丢弃旧 tab。
- E2E：新增 `tests/e2e/web/conversation-changes-tab.spec.ts`（静态构建 + 模拟 Host），覆盖本轮卡片 → 改动标签 → 撤销一个文件。按 `cognia-e2e` skill 选择模拟边界。

i18n：

- 新增键放在 `i18n/messages/{en,zh-CN}/` 下对应命名空间，然后运行 `pnpm i18n:build`。
- 退役面板的键一并删除，再运行 `pnpm lint:i18n`。

## F4　侧面板「文件」标签

现状：

- Conversation files 面板只列挂载行、上传和产物，目录交给 Workspace 面板处理（`components/filespace/conversation-files-panel.tsx`）。
- 工作区树和编辑器在 Workspace 面板的 All workspace + Editor 下面（`project-editor-workbench.tsx`）。
- 编辑器侧栏的逐文件 AI、Comments、Inspect、Proposal 藏在第 5 层。

做法：

1. 新建 dock 标签「文件」，以 `filespace` 模块为宿主。它已拥有 Conversation files 面板，在 `components/filespace/module.ui.ts` 中登记。
2. **根列表**来自 `lib/filespace/resolve.ts` 的挂载：工作区根、`/uploads`、`/artifacts`。工作区根展开后就是 `ProjectFileTree`，不再转交给别的面板。`/uploads` 和 `/artifacts` 用同一棵树展示虚拟目录。
3. 点击文件后在本标签内打开 Monaco 工作台或共享预览。原 Workspace 面板的编辑器能力整体移入，`ProjectEditorFileWorkbench` 不重写。
4. **入口上提：**
   - 文件树右键：逐文件 AI、Inspect、在文件库中显示、Open in。
   - 编辑器右键和选区工具栏：Comment、Add to chat、Ask AI。选区工具栏 `editor-selection-toolbar.tsx` 已有这三项。
   - 编辑器工具栏：大纲、Problems、Proposal review、分屏。
   - ⌘P 在侧面板内全局可用，不再要求编辑器先获得焦点。
5. **退役 Conversation files 面板和 Workspace 面板。** 面板里的行动作（分享、复制链接、下载、存到团队文件）移到「文件」标签的右键菜单；分享先接旧对话框，F8 改成统一对话框。
6. **合并投影。** `lib/files-library/sources.ts` 与 `lib/filespace/sources.ts` 的上传/产物投影合成一份（放在两者都能按 G3 规则导入的 `api` 文件里）。命名规则以 F03 修复后的 `lib/filespace/sources.ts` 为准，旧深链继续能解析。
7. 迁移工作区类文件树：`granted-workspace-browser.tsx`、`workspace-folder-picker.tsx`、`share-files-picker.tsx`、`skill-file-tree.tsx` 改用 `ProjectFileTree`。若只需要选择不需要编辑，就用它的只读模式；没有只读模式就加一个，不另写树。
8. 预览统一：`workspace-file-preview.tsx`、`project-file-fallback.tsx` 改用 `file-preview-surface.tsx`。
9. 删除 `editor-engine-toggle.tsx`、`code-server-pane.tsx`、`use-project-editor.ts`、`hooks/codeserver/use-code-server-chat-bridge.ts` 中指向已退役 Agent Team 编辑器宿主的残留引用。

测试：

- 根列表、虚拟目录、右键入口、⌘P 全局可用、投影合并后的命名与深链兼容。
- E2E：新增 `tests/e2e/web/conversation-files-tab.spec.ts`，覆盖打开、编辑、保存、外部修改后刷新（依赖 F1）。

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
   - 打开时带上文件和行号，复用 `codeserver_open_file`。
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
3. **共用文件索引。** 工作区文件搜索、库条目搜索和团队文件搜索在一个 `lib/` 查询模块里合并，`@`、⌘K 的文件提供方和侧面板 ⌘P 都调用它。工作区部分继续用原生 `fs_search_workspace`，不在浏览器里建第二份索引（与 G01 的边界一致）。搜索缓存的键包含 Host 身份（F11 修复已做）。
4. ⌘K 加上工作区文件，打开时进入其会话的「文件」标签。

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
3. **攒批发送。** 把 `ReviewFeedbackBundle` 泛化：去掉写死的 `sessionId: "source-control"` 假设，按会话保存待发评论，一键作为一批标签发出。若需要持久化表，按 `dexie-migration` skill 处理并先问用户，不做 `upgrade()` 回填。
4. 编辑器 Comments 发送时附带锚定的代码片段。
5. `/source-control` 的逐块评论加上「发到对话」，发到当前会话或让用户选择会话。
6. 中立块视图（F3）接入评论字段。

测试：按行选择、评论编辑、批量发送的格式、编辑器评论带代码。E2E：A3 脚本的网页版。

## F8　`/files` 与分享

现状：

- `/files` 在侧栏的 auxiliary 组里，固定区是 issues、inbox、workflows、squads（`packages/plugin-contract/src/types/shell/sidebar.ts`）。
- 聊天界面里没有任何入口指向 `/files`。
- Use in chat 默认用当前会话（`lib/files-library/use-in-chat.ts:103`）。
- 团队文件的入口一直画出来（`lib/team-files/ports/team-files.ts`），服务端默认关闭（`COLLAB_TEAM_FILES_ENABLED=false`）。
- 「Documents」只包含画布（`lib/files-library/filter.ts`）。
- 分享分在三处，分享记录在设置 → 数据里（`components/settings/data/tabs/backup-restore-tab.tsx`）。
- 「Shared with me」既是一个视角，也是团队文件下的一个位置。

做法：

1. **固定到侧栏。** 把 `files` 加入固定集合。这会改动 `packages/plugin-contract`，authoring kit 的 pin 因此失效，要按 §26 从干净的 checkout 重建并发布 kit，再更新 `authoring-kit.lock.json`。这一步单独提交。
2. **双向跳转。** 对话文件卡片和「文件」标签的右键菜单提供「在文件库中显示」（打开 `/files?item=`）；`/files` 的 Open 打开会话的「文件」标签。
3. **Use in chat 先问。** 弹出「当前对话 / 新对话」两个选项；当前会话不可写时只给新对话。
4. **用到才出现。**
   - 智能集合分组只在已有集合时显示；标签筛选只在已有标签时显示。
   - 五个视角收进一个下拉菜单，当前视角显示在页头。
   - 手机端的紧凑布局同步调整。
5. **团队文件按能力显示。** 团队文件的侧栏分组、「+ ▸ 团队文件」和「存到团队文件」只在协作服务对某个工作区公布 `team-files` 时出现。没有任何工作区开启时，设置里的团队文件分区说明如何开启。原来「已登录但未开启」的空态删除。
6. **改名。** 画布专用的分区改成能看出只含画布的名字，PDF 等文档仍归在上传里，但分区说明写清楚。
7. **统一分享对话框。**
   - 新建一个分享对话框，内含三种方式：快照链接（复用 `components/share/share-link-dialog.tsx`）、实时网络盘（复用 `live-share-dialog.tsx` 的授权逻辑，在 Host 文件共享服务可用时出现）、团队授权（复用 `team-share-access-dialog.tsx`，在团队文件中出现）。
   - 每种方式说明谁能看、快照还是实时、何时失效、如何撤回。
   - 所有「分享」入口都打开这个对话框。
   - 分享记录从设置 → 数据移到对话框的「已有分享」和文件的访问区（`lib/files-library/access.ts`）。
   - 团队文件下的「Shared with me」位置改名。
8. 迁移 `files-menu.tsx` 到 `menu-kit`；`/files` 文件夹树和团队文件夹选择器改用 `ProjectFileTree` 的只读模式；`files-preview-pane.tsx` 的预览主体改用 `file-preview-surface.tsx`，侧边信息保留。

测试：侧栏固定、双向跳转、Use in chat 选择、用到才出现的条件、团队文件按能力显示、分享对话框三种方式的出现条件与撤回。E2E：更新 `tests/e2e/web/files-library.spec.ts` 和 `tests/e2e/mobile/files-library.spec.ts`。

## F9　验收与文档

1. 用改造后的版本重跑 F0 的 4 条脚本，两端都跑，填写对比表。任何一端出现死路就算不通过。
2. ADR-0267 改为 Accepted，补齐实施记录。ADR-0222 和 ADR-0223 的修订由「提议中」改为已实施。
3. 用 `subsystem-docs` skill 更新 `docs/content/docs/{en,zh}/subsystems/files/`，新增侧面板与 Open in 的说明；运行 `pnpm docs:build`。
4. 更新 CLAUDE.md 子系统表的 Files page、Conversation FileSpace、Source control 行（侧面板标签、编辑器注册表 crate、退役的面板）。
5. 运行 `preflight` skill，跑一遍相关门禁：`pnpm typecheck`、`pnpm lint`、`pnpm lint:i18n`、`pnpm audit:colocated-tests`、`pnpm audit:modules`、`pnpm audit:rust-architecture`、companion API 检查，以及受影响的 Jest 套件和 cargo 测试。不跑覆盖率。

## 验收脚本

每条在桌面（本机 Host）和网页（浏览器配对 Host）各跑一遍，改造前（F0）和改造后（F9）各记录一次：步数、是否离开 Cognia、死路。

| 编号 | 名称         | 步骤                                                                                                                                 | 通过标准                                                                                               |
| ---- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| A1   | 审改动与回滚 | 让 Agent 修一个 bug → 在本轮卡片上查看改动 → 逐个文件看 diff → 撤销其中一个文件 → 用「回到这里」把对话和文件一起退回到更早的一条消息 | 不离开对话和侧面板；撤销单个文件后其他文件不受影响；回退后磁盘内容和对话都回到那条消息时的状态         |
| A2   | 接手编辑     | 从 diff 跳到文件，改一行并保存 → 在 VS Code 或 Cursor 中打开到这一行                                                                 | 从 diff 到编辑一步；保存在网页端成功；外部编辑器打开到正确的行（网页端打开的是 Host 上的 code-server） |
| A3   | 审阅反馈     | 在 diff 中选几行写评论，共写 3 条 → 一起发给 Agent → Agent 按评论修改                                                                | 3 条评论作为一批标签发出，每条都带代码和评论；Agent 的回复逐条对应                                     |
| A4   | 找回与引用   | 新对话中用 `@` 同时引用一个工作区文件和一份以前上传的 PDF → 用 ⌘K 找到上周 Agent 写的文件并在会话中打开                              | `@` 一次能搜到两类文件；⌘K 能搜到工作区文件，并直接打开到其会话的「文件」标签                          |

## 风险与待验证

| 编号 | 内容                                                                                       | 处理                                                                   |
| ---- | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| R1   | 网页端保存会被拒（428），目前只是推断                                                      | F1 第一步复现，结论写进账本                                            |
| R2   | 逐文件撤销在重叠运行中依赖 ADR-0255 §5，而 §5 尚未落地（`PatchFile` 没有 reversible 字段） | F2 先做非重叠运行；重叠运行在 §5 落地前保持只读，并显示原因            |
| R3   | a2a 和网络端点的 Agent 是否写本地工作区未知                                                | F2 第 6 步查明，按结论走两个分支之一                                   |
| R4   | 中继票据换 cookie 是新的认证面                                                             | F5 上线前必须完成安全评审；票据一次性、短时、绑定；cookie 范围限定     |
| R5   | Host 端监听在多用户 Host 上会占用资源                                                      | 引用计数，无人查看时关闭；每个 Host 设监听根数量上限，超出时退回轮询   |
| R6   | 改动 `packages/plugin-contract` 会让 authoring kit 的 pin 失效                             | F8 第 1 步单独提交，按 §26 重建 kit                                    |
| R7   | 删除旧面板后，会话里保存的旧 tab id 恢复失败                                               | F3、F4 加「跳过未知 id」的测试                                         |
| R8   | 共享工作树中有其他会话在改同一批文件                                                       | 按 CLAUDE.md Rule 8 只提交自己的路径；被其他会话改过的文件按 hunk 暂存 |

## 范围外

- 手机端：保持只读，F3 只把它的改动列表迁到 `ChangesView` 做展示，不加功能。
- worktree 生命周期：保留数量、删除前快照、include 列表。
- 团队文件真实网络和真实存储桶的验收（ADR-0262 S7）。
- 文件库内部功能：标签、智能集合、全文分段索引、传输中心本身不改，只改展示方式。
