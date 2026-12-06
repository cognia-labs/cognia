---
title: "0267 — 文件工作在对话旁边完成，每项文件能力只有一个归处"
description: "Cognia 的文件能力已经齐全，但按数据来源组织：Files 文件库、对话文件面板、带三行开关的 Workspace 面板、Source control 面板、任务账本面板和团队文件。同一个文件出现在其中好几处，每处能做的操作不同，而最常用的操作反而慢或者没有。所有能力都保留，按使用频率重新分组：对话流里、对话侧面板的两个标签（改动和文件）、完整页面（/files、/source-control）。任务工作区账本成为唯一的回滚核心。桌面端可以在外部编辑器中打开文件，网页端通过 code-server 打开。桌面和网页经由 Host 达到对等。输入框、⌘K 和 ⌘P 共用一个 @ 选择器和一份文件索引。审阅评论可以攒成一批发回给 Agent。Files 保留全部功能，进入侧栏固定区，高级组织功能用到才出现。分享只有一个入口，提供三种方式。每个重复实现的基础组件只保留一份。"
---

# ADR 0267 — 文件工作在对话旁边完成，每项文件能力只有一个归处

**状态：** 提议中
**日期：** 2026-12-06

**相关：**
- [ADR-0222](./0222-a-conversations-files-are-a-view-and-sharing-them-is-a-grant)：FileSpace。它的挂载模型成为文件标签的根目录列表，它的面板并入这个标签。修订见该 ADR。
- [ADR-0223](./0223-files-is-a-space-you-manage)：Files 页面。功能全部保留，入口、默认展示和 Agent 文件的处理方式改变。修订见该 ADR。
- [ADR-0214](./0214-the-chat-dock-is-a-tabbed-browser-that-remembers-each-task)：承载侧面板标签的对话 dock。
- [ADR-0255](./0255-runs-that-share-a-directory-keep-their-diffs-and-lose-undo)：重叠运行失去撤销；它 §5 的写入回执让这类运行也能逐文件回滚。
- [ADR-0088](./0088-pro-ide-code-server) 和 [ADR-0263](./0263-third-party-vsix-extensions-converge-on-code-server)：code-server，它成为网页端的外部编辑器。
- [ADR-0157](./0157-references-and-result-reuse) 和 [ADR-0181](./0181-what-the-user-staged-is-what-the-model-reads)：选择器和审阅评论要用的 @ 注册表与暂存标签。
- [ADR-0129](./0129-unified-global-search)：⌘K，新增工作区文件。
- [ADR-0262](./0262-team-files-are-a-files-location-the-collaboration-server-stores)：团队文件，它的位置只在服务端提供时出现。
- [ADR-0196](./0196-a-library-crate-links-tauri-only-when-asked) 和 [ADR-0250](./0250-the-runtime-is-a-headless-kernel-the-desktop-embeds) §14：新的 Rust 代码和模块代码放在哪里。

**证据：** 计划 `docs/plans/2026-12-06-file-work-convergence.md`；审计 `docs/evidence/2026-11-17-file-management-gap-audit.md`，它的后续修复给 Files 加了标签、智能集合、分段全文搜索、版本入口、访问说明、传输托盘和分页。下文的代码事实已在 `dev` 的 `2d66f7396c` 上核对。开源项目的对比于 2026-12-06 读自各项目的仓库和文档，链接见正文。

## 背景

### 能力齐全，但按数据来源组织

现在要处理 Agent 的文件，会碰到六层，每一层单独看都是完整的：

| 层 | 内容 | 怎么到达 |
|---|---|---|
| `/files`（ADR-0223） | 产物、画布、图片、视频、上传、Agent 写的工作区文件、文件夹、回收站、团队文件 | 侧栏的 **More** 折叠区（`group: "auxiliary"`，`packages/plugin-contract/src/types/shell/sidebar.ts`）；`components/chat/**` 里没有任何地方链接过去 |
| 对话文件面板（ADR-0222） | 对话的挂载根目录、上传和产物；它自己不浏览文件夹 | dock 的 **More tools** |
| Workspace 面板 | 三行开关：Current task / All workspace、Editor / Review、Monaco / Pro IDE（`components/artifacts/workspace-mode/dock-workspace.tsx`） | dock 新标签页上的磁贴 |
| Project 和 Source control 面板 | 一个嵌入 `ChangesView` 的概览；一个精简的 git 列表 | dock 的 **More tools** |
| 任务账本面板 | 运行、补丁集、应用、撤销（`components/artifacts/workspace-mode/task-resources-panel.tsx`） | Workspace → Current task |
| 团队文件（ADR-0262） | 按工作区保存在服务端的文件 | `/files` 侧栏里的一组；即使服务端没开这个功能，桌面和网页也总是画出来（`lib/team-files/ports/team-files.ts`） |

同一份上传会同时出现在 `/files` 和对话文件面板里，由两套投影从同样的 Dexie 行生成（`lib/files-library/sources.ts`、`lib/filespace/sources.ts`），名称和操作都不一样。

### 最常用的操作反而最慢

- **没有在外部编辑器中打开。** 唯一的命令只支持 VS Code（`codeserver_open_in_local_vscode`，`src-tauri/src/codeserver/commands.rs:780`），而且只在 Pro IDE 不可用时才露出来。
- **一轮的 diff 是只读的。** `snapshot-review.tsx` 没有跳到行的操作；要编辑改过的文件，得切换三四次。
- **回滚有五种方式，分在五个地方：** 本轮卡片的撤销、回到这里、SDK 检查点图标、账本面板的撤销和 git discard。
  - 前三种和账本面板共用 `undoTaskWorkspace` → `ledger::undo`（`crates/cognia-task-workspace/src/ledger.rs:193`），只能整轮撤销。
  - 账本面板调用时没有带上运行的 origin（`task-resources-panel.tsx:391`），所以在配对 Host 上的运行可能在错的机器上被撤销。
  - SDK 检查点（`components/chat/checkpoint-action.tsx`，受 `claudeSdkParityV1` 和 `claudeSdkCheckpoint` 控制）绕过账本回退文件，回退之后撤销按钮还在。
- **浏览工作目录要三四步**，⌘K 也搜不到工作区文件（`lib/global-search/providers/files.ts` 跳过了 `workspace-file`）。
- **输入框里选不到文件库里的上传和图片**，只能选到产物和画布（`lib/chat/mentions/entity-sources.ts`）。**在对话中使用**只有 `/files` 上有，而且不提示就投到当前对话（`lib/files-library/use-in-chat.ts:103`）。
- **Squad 队友、定时任务、best-of-n、harness 和连接器的轮次不写轮次记录**，所以没有本轮卡片，也无法回滚。

### 同一项能力实现了好几遍

| 能力 | 实现 |
|---|---|
| 文件树 | 8 个以上（`project-file-tree`、`skill-file-tree`、授权工作区浏览器、工作区文件夹选择器、团队文件夹选择器、`/files` 文件夹树、插件树视图、对话面板的行） |
| 改动文件列表 | 7 个（`ChangesView`、source control dock 的行、本轮卡片、快照审阅、账本面板、手机端会话改动、changeset 行） |
| Diff | 4 个 Monaco DiffEditor 封装、3 个独立视图、一个裸 `<pre>`；3 套逐块模型（AI 提议、git、账本） |
| 预览 | 6 个（`file-preview-surface` 加五个各自的实现） |
| 菜单模型 | `files-menu` 和 `menu-kit` |
| 小工具 | 两个文件名清理函数、两个 `formatBytes`、两张产物图标映射 |

每个副本的行为都略有不同，在一处学会的操作，换个地方就不灵了。

### 网页对等大部分已经有了

浏览器配对桌面 Host 或无界面 Host 之后，已经能通过 companion RPC（`crates/cognia-companion-rpc`）读写文件、搜索、读取账本补丁集和撤销，也能做 git 读写。缺口不大：
- 文件和 git 的变化事件到不了浏览器。文件监听和 `git_watch_*` 只在客户端本地运行。
- 浏览器写工作区文件时，不会申请 Host 要求的交互审批租约（`lib/files/workspace-fs.ts`）；git 和账本的用户操作会申请。这一点是从代码推断的，还没有实际观察到。
- 判断是否已配对的几处代码读的是不同的存储（`hasWorkspaceFsBackend`、`hasWebCompanionTarget`、`detectHostProfile`）。
- 轮次记录不同步，所以在桌面上发起的轮次，在浏览器里看不到卡片。
- 网页端没有“在外部编辑器中打开”。code-server 只能嵌入运行在 Host 本机的浏览器里，因为中继要求每个请求都带 bearer token（`lib/codeserver/web-embed.ts`）。

### 成熟的开源工具怎么做

**编程 Agent 的图形界面**把文件工作放在对话旁边的一个侧面板里，深度编辑交给用户自己的编辑器。它们都没有文件库、网盘或分享层。
- [t3code](https://github.com/pingdotgg/t3code) v0.1.14 有一个 Files 标签和一个可选来源（本轮、未提交、分支、提交）的 diff 面板。在 diff 里选中的行会变成输入框里的标签。每轮的检查点提供“回退但保留改动”和“连文件一起回退”。它的 “Open in” 注册表认识 22 种编辑器。
- [Codex 应用](https://learn.chatgpt.com/docs/code-review)和 [opencode](https://github.com/anomalyco/opencode) 也是这样。
- [Zed v1.27](https://github.com/zed-industries/zed/releases/tag/v1.27.0) 因为 Agent 检查点在大仓库上会卡住，把它删掉了。

**聊天应用**保留一个上传文件库和一个输入框选择器。
- [LibreChat 的输入框](https://www.librechat.ai/docs/features/composer)显示最近 5 个文件，外加搜索。
- [Open WebUI](https://docs.openwebui.com/features/workspace/knowledge/) 只有一个 `#` 菜单。
- 用户抱怨集中在两类地方：要自己选目标、范围或生命周期；删除前看不到还有什么在引用这个文件。

Cognia 保留自己更大的能力集合。从这些工具身上学的是组织原则，不是它们的规模。

## 决策

### 1. 所有能力都保留，展示位置按使用频率决定

不删除任何文件能力。每项能力放在与使用频率相符的那一层，每一层都能链接到下一层：

| 层 | 内容 | 目标 |
|---|---|---|
| **对话里** | 本轮卡片（改动的文件、查看、逐文件回滚、在编辑器中打开）、文件卡片（打开、在编辑器中打开、在面板中显示、在 Files 中显示）、@ 选择器 | 大多数日常操作不用离开对话 |
| **侧面板** | 改动和文件两个标签 | 关于这个对话工作区的一切 |
| **完整页面** | `/files`（跨对话的全部文件资产）、`/source-control`（分支、worktree、冲突、stack）、Pro IDE | 深度工作 |

链接是双向的：**查看改动**（对话 → 面板）、**在 Files 中显示**和**在 Source control 中打开**（面板 → 页面）、**在对话中打开**（页面 → 面板）。

高级功能留在原地，但在用到或开启之前不占位置（§8、§9）。

### 2. 侧面板有两个标签：改动和文件

Workspace、Project、Source control、对话文件四个面板和账本面板，合并成两个 dock 标签。

**改动**是唯一的审阅界面：
- 一个 **diff 来源**选择器：本轮、选定的某一轮（一次账本运行）、未提交、分支或某个提交。非 git 的根目录只提供账本来源。
- 文件列表就是 `ChangesView`。每个文件和每个块都可以：回滚（§3）；在运行是隔离的、尚未应用时应用；暂存；附上评论发给 Agent（§7）。
- 每个 diff 都能在文件标签里打开到对应的行，也能在外部编辑器中打开（§4）。
- 来源是 git 工作区时，底部是提交框。

**文件**是唯一的浏览器：
- 它的根目录就是 FileSpace 的挂载：各个工作区根目录、`/uploads` 和 `/artifacts`（ADR-0222）。文件树用 `ProjectFileTree`。
- 文件在 Monaco 工作台或共用的预览里打开。Monaco 工作台保留全部功能：标签页、分屏、快速打开、大纲、问题、评论、逐文件 AI、检查和提议审阅。这些功能的入口从第五层提到文件和编辑器的右键菜单、⌘P 和编辑器工具栏。Pro IDE 切换保留。

### 3. 任务工作区账本是唯一的回滚核心

- 本轮卡片、回到这里和改动标签都通过 `ledger::undo` 回滚。
- `ledger::undo` 和应用一样接受文件与块的选择（`PatchSelection`）。在重叠运行里，只有 ADR-0255 §5 的回执能解释某个文件的全部改动时，这个文件才可以回滚；ADR-0255 的这一步是本决策的前提。
- **回到这里**是一个对话框，两个选项：**只回退对话**，或**对话和文件一起回退**。文件那一半保留现在的“要么全部、要么不做”的预检。
- 删除 SDK 检查点（`rewindFiles`）。账本本来就记录 SDK 的轮次。
- git discard 保留，但只在**未提交**来源下提供，并标明是丢弃工作区改动，而不是回滚 Agent 的一轮。
- Squad 队友、定时任务、best-of-n、harness 和连接器的运行，只要持有账本租约就写轮次记录，这样它们的轮次也有本轮卡片，也能回滚。
- 没通过捕获支持检查的适配器（`lib/task-workspace/capture-support.ts`：a2a、网络端点、未知适配器），先确认它们到底会不会写本地工作区。如果不写，它们的轮次标明文件改动不适用；如果写，就作为观察运行来捕获。
- 每次调用账本都带上运行的 origin。

### 4. 在外部编辑器中打开

**工作区在本机时（自带 Host 的桌面端）：**
- Cognia 检测已安装的编辑器，记住首选的一个，按行和列打开路径。支持的编辑器有：VS Code、Insiders 和 VSCodium；Cursor；Windsurf；Zed；JetBrains 系列 IDE；Sublime；以及文件管理器。
- 入口在文件树、编辑器工具栏、每个 diff 的标题、对话里的文件卡片和本轮卡片。
- Rust 代码从 `src-tauri` 移到一个 crate 里（ADR-0196），复用现有的可执行文件检测，不再另写一套。

**工作区在别的 Host 上时（浏览器，或连着远程 Host 的桌面端）：**
- Cognia 永远不拿 Host 上的路径在本机打开。
- 它通过中继打开 Host 上的 code-server，定位到文件和行：用一张一次性票据换取一个 HttpOnly 会话 cookie，cookie 只在中继路径下有效。票据绑定设备、Host 和工作区根目录，有效期很短。这样任何机器上的 iframe 或新标签页都能加载 code-server。
- 访问权限沿用设备现有的工作区权限。
- Host 有 SSH 绑定时，另外提供 VS Code 和 Cursor 的 Remote-SSH 链接。

### 5. 桌面和网页经由 Host 达到对等

- Host 只监听客户端正在查看的根目录，通过 companion 事件总线推送文件和 git 变化。监听失败时改为轮询，没人查看时停止监听。连着远程 Host 的桌面端也走这条路。
- 浏览器写工作区文件时申请交互审批租约，和 git、账本的用户操作一样。
- 用同一个配对判断回答“能不能连到 Host”，所有入口都用它。
- 轮次记录同步到配对客户端，所以在哪里打开对话都能看到本轮卡片。
- 手机端保持现在的只读行为，不能退化。

### 6. 一个 @ 选择器，一份文件索引

`@` 在一个列表里搜所有类型的文件。
- **分组：** 工作区文件和文件夹；我的文件（文件库里的上传和图片）；产物和画布；工作区开启团队文件时的团队文件。
- 查询为空时显示最近的五个。
- 每类文件交给 Agent 的方式不变：工作区路径、附件、实体引用或固定版本的运行输入。
- ⌘K（新增工作区文件）和 ⌘P 用同一份索引。
- `/files` 上的**在对话中使用**会询问用当前对话还是新对话。

### 7. 审阅评论成批发回给 Agent

- 可以在任何 diff 里选中几行并写评论。标签里带着代码和评论。
- 评论先攒成一批，再一起发送。`ReviewFeedbackBundle` 模型（`types/review.ts`）不再只用于发布到 GitHub。
- 编辑器里的评论发送时带上对应的代码。
- `/source-control` 里的逐块评论可以发到对话里。
- 三套逐块模型共用一个中性的块视图（`{id, header, range, status, comment?, actions}`），AI 提议、git 和账本各自提供适配器，负责自己的应用逻辑。

### 8. Files 保留全部功能，挪到前面

- `/files` 进入侧栏固定区。对话里的文件卡片和文件标签提供**在 Files 中显示**。
- ADR-0223 和 2026-11-22 后续修复的所有功能都保留。标签和智能集合在有了第一个之后才出现在侧栏里。五个视角收进一个下拉菜单。
- 团队文件位置和**保存到团队文件**，只在协作服务为某个工作区声明 `team-files` 时出现。
- 只放画布文档的那个分区改用能说明这一点的名字。PDF 和其他文档不再藏在让人误解的标题下。
- 工作区文件能用 ⌘K 搜到，并在所属对话的文件标签里打开。

### 9. 一个分享入口，三种方式

每个分享操作都打开同一个对话框，提供三种方式：
- 快照链接，默认；
- 实时网络盘，在 Host 的文件共享服务开启时出现；
- 团队访问，在团队文件里出现。

每种方式都写明谁能读、是快照还是实时、什么时候失效、怎么撤销。分享记录从设置 → 数据移到这个对话框和文件的访问区域里。重复的“与我共享”标签，在两处中的一处改名。

### 10. 每项能力只有一个实现

| 能力 | 正本 | 迁移的调用方 |
|---|---|---|
| 文件树 | `components/editor/project/project-file-tree.tsx`（基于 `components/ai-elements/file-tree.tsx`） | Skill 编辑器的树、授权工作区浏览器、工作区文件夹选择器、团队文件夹选择器、`/files` 文件夹树 |
| 改动文件列表 | `components/source-control/changes-view.tsx` | 本轮卡片、快照审阅、账本面板、手机端会话改动 |
| Diff | `components/source-control/diff-viewer.tsx` + `components/diff/line-diff-view.tsx` | 其他显示文件 diff 的 Monaco 封装和独立视图 |
| 逐块审阅 | 中性的块视图（§7） | `review-hunk-item`、`hunk-review-item`、账本面板的勾选框 |
| 预览 | `components/file-viewer/file-preview-surface.tsx` | `/files` 预览主体、工作区预览、Skill 预览 |
| 菜单 | `components/shared/menu-kit.tsx` | `files-menu` |
| 上传和产物投影 | `lib/files-library` 和 `lib/filespace` 共用一套投影 | 两者 |
| 文件名清理、字节数格式化、产物图标 | 各保留一个 | 那些重复的实现 |

主路径的工作改到哪个界面，就顺手把那里的副本迁移掉。不单独安排重构阶段。

### 11. 验收是两个端上的四条用户路径

每条路径都在桌面端和配对 Host 的浏览器里各走一遍，改造前后各一次。每次记录步数、是否不得不离开 Cognia，以及有没有走进死路。
- **审阅和回滚：** Agent 修了一个 bug。用户从本轮卡片逐个文件审阅，回滚其中一个文件，再把对话和文件一起回退到更早的一条消息。
- **接手编辑：** 用户从 diff 进入文件，改一行并保存，然后在 VS Code 或 Cursor 里打开到这一行。
- **审阅反馈：** 用户在 diff 的几行上写评论，把三条评论作为一批发送，Agent 据此修改。
- **查找和引用：** 用户新开一个对话，用 @ 引用一个工作区文件和一份之前上传的 PDF。然后用 ⌘K 找到上周 Agent 写的文件，并在它所属的对话里打开。

### 12. 不在范围内

- 手机端保持只读。
- worktree 的生命周期：保留策略、删除前快照、包含列表。
- 团队文件在真实网络和真实存储桶上的验收（ADR-0262 S7）。
- Files 各项功能的内部实现（标签、集合、全文分段、传输托盘）不改，只改展示方式。

## 影响

- dock 去掉四个面板 id，新增两个标签。保存过已退役面板 id 的会话，重新打开时不再有这些面板。
- SDK 检查点的界面、两个开关下的检查点路径和 `enableFileCheckpointing` 的接线一并去掉。
- `ledger::undo` 增加选择参数。重叠运行里的逐文件回滚要等 ADR-0255 §5。
- Squad、定时任务、best-of-n、harness 和连接器的运行会写轮次记录，存储量随账本的 30 天保留期增长。
- Host 新增客户端可以启停的监听器和新的总线事件。中继新增“票据换 cookie”，上线前要经过安全评审。
- 好几个组件不再自带文件树、列表、diff、预览和菜单的副本，它们的测试转到正本组件的调用方。
- `/files` 进入侧栏固定区，所有人的侧栏都会变。

## 被否决的方案

- **把 Files 和编辑器缩减到 t3code 的规模。** 用户要求保留现有能力。问题在于组织，不在于数量。
- **去掉 Files 页面。** AionUi 是这样做的，但跨对话查找、回收站和分享就没有别的去处了。
- **保留四个 dock 面板，只修入口。** 同一个文件仍会出现在好几个地方，操作各不相同。
- **三个标签，附件单独一个。** FileSpace 已经把上传和产物建模成挂载，第三个标签只是把文件树再画一遍。
- **用 t3code 式的 git 检查点代替账本。** 等于重写，不支持非 git 根目录，而账本已经覆盖了重要的运行时。
- **保留 SDK 检查点作为兜底。** 它绕过账本写文件，回退之后撤销按钮还在。
- **网页端只提供 Remote-SSH 链接。** 大多数配对 Host 没有 SSH 绑定。
- **网页端不提供外部编辑器。** 那样对等就只到面板为止。
- **浏览器轮询来实时刷新。** 有延迟，还让 Host 一直忙。
- **在 @ 旁边另做一个“我的文件”选择器。** 一件事两个选择器。
- **三个分开的分享入口。** 用户分不清它们。
- **专门安排一个组件统一阶段。** 迁移跟着改到每个界面的主路径工作一起做。

## 实施记录

尚未落地。阶段安排见计划。
