---
title: "0258 — 每个环境按同一份契约替换插件包"
description: "覆盖安装、更新和回滚插件是同一个操作：替换已安装的包。执行它的每个环境（桌面端更新器与回滚、CLI、VS Code 扩展安装、无头 Host、配对客户端）都遵守同样五条：只安装审核过的内容，提交前响应取消，把运行时恢复到原来的状态，让包、运行时条目、Dexie 行和安装来源保持一致，失败后只留下两种指定的恢复结果之一。这些条款以数据形式写在 lib/plugin/lifecycle/contract.ts，每个环境用自己的测试框架运行，尚未补齐的缺口逐条列出并由测试固定。"
---

# ADR 0258 — 每个环境按同一份契约替换插件包

**状态：** 已接受
**日期：** 2026-11-18

**相关：**
- [ADR-0209](./0209-a-cogpack-pins-plugins-and-a-cogset-owns-what-runs)：安装来源。对齐条款包括让来源记录保持最新。
- [ADR-0145](./0145-python-plugin-runtime-alignment)：Python 运行时，就绪状态描述的就是它的环境准备。
- [ADR-0224](./0224-an-always-on-host-is-a-peer-the-user-brings)：无头 Host，本契约覆盖的环境之一。

**证据：** 审计 `docs/evidence/2026-11-08-plugin-support-audit.md`（问题 PL01–PL19，缺口 ENV01–ENV07）。修复提交 `de7889b157..81c5c55bc4` 对齐了桌面端更新器与回滚、CLI 和 VS Code 扩展安装。方案：`docs/plans/2026-11-18-plugin-environment-readiness.md`。

## 背景

插件包会在好几个地方被替换，每处都是分别写的：

- 桌面端注册表更新器（`lib/plugin/lifecycle/updater.ts`）和显式回滚（`rollback.ts`）；
- CLI 的 GitHub 安装与更新（`cli/src/plugin/install.ts`、`cli/src/plugin/host.ts`、`cli/src/tui/runtime/plugin-controller.ts`）；
- VS Code 扩展安装（`lib/plugin/vscode-shim/install-vscode-extension.ts`），以及驱动它的 Open VSX 依赖图；
- 无头 Host 在原生安装之后的对齐（`cli/src/serve/plugin-runtime-adapter.ts`）；
- 配对客户端，其安装和分阶段更新通过 companion RPC 在 Host 上执行（`crates/cognia-companion-rpc/src/rpc/plugins.rs`）。

审计在这些地方发现了同一批缺陷的不同组合：
- 有的安装了审核之外的字节（PL02、PL03、PL12、PL14、PL15）。
- 有的在取消之后继续执行（PL16）。
- 有的把只是加载过、或者用户已停用的插件激活了（PL07、PL18）。
- 有的让数据库行、store 条目或安装来源记录的版本与磁盘上的不一致（PL04、PL05、PL10）。
- 有的在失败后留下停止的运行时或替换到一半的包（PL08、PL09、PL13）。

每次修复都只在本地，没有任何东西阻止下一个环境重犯同样的错误。

## 决定

### 1. 一个操作，五条条款

覆盖安装已有副本、更新和回滚都是同一个操作：**替换已安装的包**。执行它的每个环境都满足以下条款：

1. **身份绑定。** 提交的包就是审核过的那个：插件 ID 相同、版本相同，来源有摘要时摘要也相同（VSIX 的 sha256、GitHub commit、随包目录的文件清单）。不匹配时，在动任何已安装内容之前拒绝。
2. **取消。** 在提交（磁盘上的包发生变化的那一刻）之前响应取消。提交之后，操作把记录补完，并且不报告成功。
3. **运行时状态恢复。** 运行时回到原来的状态，即 `enabled`、`suspended`、`loaded` 或 `stopped` 之一（`lib/plugin/lifecycle/runtime-state.ts`）。替换不是激活一个只是加载过的插件、唤醒一个挂起的插件、或启动一个已停止或已停用插件的理由。
4. **对齐。** 完成后，磁盘上的包、运行时 store 条目、Dexie 行和安装来源描述的是同一个版本，插件数据也处在这个包能读取的数据版本上。数据版本就是包的主版本号。已停止或已停用的插件同样要检查；插件行未能保存，算作提交后的失败。回滚越过一次数据迁移时，要在用户确认会丢弃的内容之后，用该次迁移之前拍下的快照把数据恢复回来；没有快照时，在动任何东西之前拒绝。
5. **恢复验收。** 失败绝不报告为成功。提交前失败时，一切保持原样，包括运行时。提交后失败时，只允许两种恢复结果之一：
   - 旧包回来了，运行时要么回到原来的状态，要么已停止并要求重启；
   - 新包保留，记录描述的是新包，运行时已停止，并告知调用方必须重启。

   两者之间的任何状态都不可接受：新包跑在旧记录上、旧字节配新数据库行、或运行时停留在替换到一半的包上继续运行。

### 2. 就绪状态是契约的一部分

准备插件的环境（目前是 Python 依赖）是独立的操作，有自己的授权，不藏在安装里。它的结果是一个就绪状态，由 Host 根据构建环境时记录的信息计算，绝不靠猜测导入名：

| 状态 | 含义 |
| --- | --- |
| `not-required` | 插件没有声明环境。 |
| `not-prepared` | 从未为这个包构建过环境。 |
| `needs-uv` | 插件带锁（`uv.lock`）且未安装 uv；不会退回到无锁安装。 |
| `stale` | 环境是按其他依赖、其他锁或其他解释器构建的。 |
| `preparing` | 正在准备。 |
| `ready` | 环境与包匹配。 |
| `failed` | 上一次准备失败。 |
| `user-managed` | 用户自己运行解释器，不使用托管环境；不检查就绪。 |

解释器不满足插件要求时，增加一条警告（`interpreterWarning`），不阻止运行。这些状态在方案的 P3 中实现；本 ADR 先固定词汇。

### 3. 条款是数据，由各环境的测试框架运行

`lib/plugin/lifecycle/contract.ts` 以数据形式保存契约：

- `REPLACEMENT_SCENARIOS`：每一种原运行时状态，外加身份不匹配、提交前失败、提交后失败和取消；
- `contractViolations(scenario, versions, observed)`：某次观察违反了哪些条款；测试框架报告 `dataVersion` 时也检查数据条款；
- `CONTRACT_GAPS`：某个环境尚未补齐的条款，每条附原因；
- `MIRROR_CLAUSES` 和 `mirrorViolations(observed)`：镜像 Host 插件的客户端必须满足的条款。它不替换任何包，自己不运行插件；它发出的开关在 Host 回复之前标为“已排队”，Host 回复之后从 Host 读回插件行。

每个环境用已有的测试框架运行 `scenariosFor(environment)`，观察结果、磁盘上的包、它的记录以及之后的运行时。这样适配代码就挨着它所测试的代码。共用一个测试框架则要把每个环境的外部依赖重新 mock 一遍。`contract.test.ts` 固定缺口清单和镜像条款，所以补齐一个缺口或新增一个环境时，要同时修改本 ADR、该模块和测试。

所有会替换包的环境共用一份步骤实现：`lib/plugin/lifecycle/replace-package.ts`。它先预留插件的依赖图，停下正在运行的部分，在包锁内提交，再登记磁盘上现在的 manifest，然后把每个插件恢复到原来的状态。持久意图为 `disabled` 的插件保持停止；Host 上原本没有的插件进入调用方指定的状态。CLI 更新、无头 Host 对齐、设备请求 Host 做的包变更，以及迁移到 Host 的 cogpack 都调用它。

### 4. 各环境现状

| 环境 | 身份 | 取消 | 运行时状态 | 对齐 | 恢复 | 运行用例 |
| --- | --- | --- | --- | --- | --- | --- |
| 桌面端注册表更新（`updater.ts`） | 是 | 是：`cancelUpdate`，最后一次检查在写入恢复标记之前 | 是 | 是 | 旧包回来，运行时已停止，要求重启 | `updater.test.ts` |
| 桌面端回滚（`rollback.ts`） | 是：备份里是其他版本时，Host 在替换之前拒绝；注册表版本在暂存时验证 | 是：`RollbackOptions.signal`，最后一次检查在恢复或安装提交之前 | 是 | 是，包括数据 | 安全快照恢复旧包，运行时已停止，要求重启 | `rollback.test.ts` |
| CLI 更新（`plugin-controller.ts`） | 是 | 是 | 是 | 是 | 新包保留，运行时已停止，要求重启 | `plugin-lifecycle.integration.test.ts` |
| VS Code 扩展安装 | 是 | 是：`signal`，最后一次检查在宿主解包之前；已暂存的下载不提交即丢弃 | 是 | 是 | 旧包、数据库行、条目和来源恢复，运行时回到原状态 | `install-vscode-extension.test.ts` |
| 无头 Host 对齐（`plugin-runtime-adapter.ts`） | 不适用：变更包的命令已经检查过 | 不适用：事件到达之前包已变更 | 是；意图为停用的插件保持停止 | 是；Host 自己的处理已应用的变更，其事件会被跳过 | 新包保留，运行时已停止，记录 `restartRequired` | `plugin-runtime-adapter.test.ts` |
| 设备请求 Host 做的包变更（`host-package-change.ts`） | 是：暂存的更新只按审核过的 `expectedVersion` 提交，替换之前在 Rust 中再查一次；manifest 安装只认它自己的 id；GitHub 安装先暂存 | 是：调用方用 `execution.id` 给变更编号，再用 `cancel: true` 重发同一命令；最后一次检查在原生提交之前，Host 暂存的内容会丢弃。卸载不支持取消 | 是 | 是：版本无法读取插件数据时，Host 在原生提交之前拒绝；暂存的包在发现登记之后才确认 | 发现拒绝的包会回滚；其他情况下新包保留，运行时已停止，返回 `plugin_restart_required` | `host-package-change.test.ts` |
| 桌面端本地文件：加载未打包插件和 cogpack 内嵌成员（`replaceLocalPluginPackages`） | 是：宿主拒绝清单指向其他插件或审核后已变更的目录或文件树，也拒绝其他插件的回执 | 是：`signal`，每写入一个包之前检查一次；已写入的保留，其余的保留旧包和原运行时 | 是 | 是：运行时恢复之前，发现必须登记新版本 | 写入被拒时恢复原运行时；文件变更后失败则保留新文件，运行时已停止，返回 `plugin_restart_required` | `plugin-tree.test.ts`、`install-from-directory.test.ts` |
| 迁移到 Host 的 cogpack（`transfer-install.ts`） | 是：manifest 哈希和成员清单，外加 Host 自己的签名与策略检查 | — | 是，包括 Host 上已在运行的成员 | 是 | 无法启动的成员报告为未安装 | `transfer-install.test.ts` |
| 配对客户端：手机或网页（`paired-host-packages.ts`、`paired-host-updater.ts`、`plugin-transfer.ts`） | Host 安装审核过的那个提交，并用审核过的 id 核对它的回复 | 是：`signal`，转成 Host 自己的取消请求 | 由 Host 负责 | 开关在 Host 回复之前为“已排队”；包变更之后从 Host 读回插件行 | 由 Host 负责；设备上不能回滚 | `paired-host-packages.test.ts`、`paired-host-updater.test.ts`、`plugin-transfer.test.ts`、`mirrored-toggle-receipt.test.ts`、`uninstall-plugin.test.ts` |

### 5. 配对设备上的对话可以使用 Host 的插件

手机或网页用自己的插件管理器组装每一轮对话，而它安装的插件运行在 Host 上。如果不做处理，设备上的对话看不到这些插件的工具和技能。

- **读取。** `plugin_agent_catalog_get`（能力 `plugins.agent`）返回 Host 的插件工具和技能，并带一个修订号，只回答所有者的设备；成员的设备得到空列表。操作 Host 自身屏幕、剪贴板或浏览器窗口的工具不在其中，与应用或模块工具重名的也不在其中。设备把结果保存在 `lib/plugin/agent-catalog/paired-catalog.ts`，在连接时、插件变化时以及副本过旧时重新读取。
- **提供。** 设备把每个 Host 工具加入本轮，并标上 `runsOnHost: true`。重名时设备自己的工具优先，沙箱工具除外：沙箱绑定在执行这一轮的机器上，所以由 Host 换成自己的。智能体的插件工具开关和允许列表与本地工具一样生效。
- **准入。** Host 不信任收到的条目。`admitHostTools` 用 Host 当前的条目替换每一项，去掉 Host 没有提供或调用方无权使用的，并重新计算权限类别，因此设备不能靠改写工具的标注来绕过审批。
- **执行。** 由谁执行 sidecar 交出的调用，只看一条规则 `ownsProxiedToolCall`：带 `runsOnHost` 的由 Host 的运行时执行，其余由发起这一轮的设备执行。事件总线据此投递，回复也只接受来自投递对象的那一方。在此之前，设备这一轮里本该由设备执行的工具，Host 也会执行一遍，所以 `ask_user`、`dispatch_agent` 和插件工具可能运行两次。
- **放置。** 这些工具在哪里运行由 Host 按自己的规则决定（`lib/sandbox/paired-turn-placement.ts`）：常驻 Host 上放在容器里（ADR-0224），其他情况按对话、角色和应用设置的选择。设备给出的放置只属于设备自己的进程，会被丢弃。Host 给不出放置时，被拒绝的是沙箱命令，而不是这一轮对话。在常驻 Host 上，这一轮自带的命令行和文件工具也遵守同一规则（`lib/sandbox/container-turn.ts`）。
- **私人内容。** 只有设备和 Host 都确认这次运行不含私人内容，这一轮才能使用网络（ADR-0243）。Host 读取自己的运行记录，因为设备单方面的回答不能作为证明。成员的对话始终不能联网。在设备上，`bindToolCallEgressRun` 指明一次调用携带的是哪次运行的内容，审批步骤据此检查；它不赋予这次调用任何权限。
- **回合编号。** Host 用自己的编号运行这一轮，并把设备的编号保存为 `clientTurnId`。sidecar 在这一轮的每一帧里带上它，设备的传输层再把它读回 `turnId`。没有这一步时，设备会把这些帧当作别的回合丢掉，于是看不到实时回复，也看不到审批卡片。
- **工作区。** 第一条消息把对话绑定到 Host，但不改变用户选择的文件夹。自动创建的工作区，其文件夹在 Host 上创建并受信任，而不是在设备上。
- **限制。** 不经过 Host 内置智能体的对话（外部智能体、设备直连的模型服务）得不到 Host 的工具。Host 插件的上下文提供者、钩子、斜杠命令和消息渲染器也不会进入设备上的对话。

## 影响

- 新的会替换包的环境，或新的失败方式，都先在 `contract.ts` 里加一个场景或缺口。代码评审因此看到的是契约变更，而不是一处本地修复。
- 缺口都是显式的。剩下的有：无头 Host 的协调在提交之后才开始，提交之前没有可检查、可失败或可取消的步骤。补齐的办法是在提交之前加上对应的检查或取消点，然后删除缺口条目。
- 取消 Host 上的变更是另一个请求，两者到达的先后不定，也可能来自任何设备。先到的取消，Host 会记住 30 秒，并且只对同一台已认证设备、同一命令、同一编号的变更生效。被取消的变更自己返回 `plugin_change_cancelled`；取消请求只确认已送达，所以调用方要等变更本身的回复才知道结果。`cognia-agent api call` 按 Ctrl-C 时就是这样做的。
- cogpack 导入到一半被取消时，已安装的成员保留并记录，其余成员列为已取消，与部分失败时的记录方式相同。第一个成员安装之前就取消，则不留任何记录。
- 新包保留而运行时无法恢复时，无论由谁执行，共用的替换流程都会在插件的生命周期记录中写入 `restartRequired`。插件页面会显示它，配对客户端随插件行收到它，`plugin_list` 报告状态 `restart_required`。插件重新运行、被关闭或所在 Host 重启之后，该状态清除。
- 插件数据纳入契约（方案 P1）。数据迁移之前，插件的行会在同一事务中复制成一份快照。更新失败和崩溃恢复会用这份快照撤销该次更新所做的迁移。显式回滚要在用户确认之后才恢复快照。快照放不下时，用户在不留快照继续和取消升级之间选择；没有人可问的无头 Host 不留快照继续。无论哪种情况，插件页面都会标出哪个数据版本没有快照。
- 无头 Host 和配对客户端最后对齐（方案 P5），“尚未运行用例的环境”清单随之删除。配对设备或远程 API 调用方请求 Host 做的包变更，不再先在 Rust 中执行。除 Host 自己的 service principal 之外，RPC arm 把所有调用方都交给 Host 的插件管理器，桌面端和无头 Host 都一样。插件管理器先停下运行时，再以 service principal 的身份回调原生命令，最后恢复运行时。因此桌面端 Host 会立即应用这类变更，而不是等到下次重新加载。
- 手机或网页可以在所配对的 Host 上安装、更新和卸载插件，所以没有桌面的 Host 不需要有人守在旁边。`plugin_install_from_github` 和 `plugin_uninstall` 要求由管理这台 Host 的设备当场批准：所有者的设备直接获准，其他设备会显示一个代码，在 Host 一侧批准。接受这些请求的 Host 会声明 `plugins.packages`；旧版 Host 要求签名策略，而没有客户端能提供，设备会提示它版本过旧。
- 未经沙箱隔离的 JavaScript 的信任边界（ADR 0013）属于 Host。配对设备的插件页面通过 `plugin_frontend_trust_get` 显示 Host 是否信任它，并通过 `plugin_frontend_trust_set` 更改；更改需要与安装相同的当场批准。对于直接放进无人值守 Host 文件夹的插件，这是授予信任的唯一途径。Host 只对已安装的插件作答。安装时可以一并授予信任：设备上的安装审核会说明代码将在 Host 上不受沙箱限制地运行，批准后随请求发送 `trustFrontend`。Host 在包确认之后、启动之前记录这项信任，并在插件卸载时收回，任何环境都一样。服务器 Host 把信任保存在 `plugin-state.json`，所以重启后插件仍会启动；在终端里，信任只在本次会话有效。没有这个字段时，这类插件装好后保持停止。
- 从设备安装的插件使用默认设置。缺少的依赖、冲突和命令行工具由 Host 处理：审核会指出缺少哪个依赖，而不会代为安装。
- 服务器 Host 会把每个插件的生命周期记录复制到它的数据行，因为配对设备只能看到这一行。没有这份复制时，设备上所有正在运行的插件都显示为已停用。
- 插件能否在没有屏幕的 Host 上运行，只在加载之前根据清单判断一次。清单没有写 `headless` 时，从 `browser` 或 `tauri` 继承。早先的版本在每次调用时又判断一遍，并拒绝了只是继承到支持的插件所做的注册，所以 `cognia-ocr`、`cognia-screenshot` 和 `cognia-prompt-templates` 在这类 Host 上可以启用，却启动失败。
- 只有屏幕才会显示的部分，在没有对应界面的运行时上一律跳过，对所有插件都一样。声明的视图、面板、渲染器和外观，不加载入口模块。快捷操作、菜单、快捷键、面板以及对它们的监听不起作用，只返回一个 disposer，旁边的工具和定时任务照常启动。要在屏幕上执行的调用，以及缺少了也不会被察觉的调用，会被拒绝。有一个测试要求接口目录中的每个注册和监听都归入其中一类。
- 同时有前端和后端的插件仍是一个包。主入口离开页面就无法导入时，在这类 Host 上由 `runtimeCompatibility.headless.entrypoint` 代替；指向 `main` 的 contribution 随之改用它。
- 剩下的问题：Host 没有亲自做的变更，无头对齐仍然只能在包变更之后才停下插件，因为事件在提交之后才到达。设备请求的 GitHub 安装只绑定它给出的仓库和 ref。设备如果要绑定审核过的版本，应当用 `deferCommit` 暂存安装，再带上 `expectedVersion` 提交。
- 本契约约束的是宿主的行为，不改动插件契约（`@cognia/plugin-contract`），因此不影响创作工具包的固定版本。
