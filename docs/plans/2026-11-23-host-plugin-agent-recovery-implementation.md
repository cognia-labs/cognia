# Cognia Host 安全启动与插件止损实施计划（M1）

- **状态**　已评审，待实施 · 2026-11-23 · 基线 `7b55bb0039`
- **决策**　[ADR-0260 崩溃循环的 Host 进入安全启动，嫌疑插件在加载前被跳过](../content/docs/zh/adr/0260-a-crash-looping-host-boots-safe-and-skips-the-suspect-before-it-loads.md)
- **范围**　本计划只覆盖里程碑 M1。M2–M4 只写方向和进入条件（§8），等 M1 验收后各自出计划。
- **执行方式**　按 §5 的切片顺序由会话实施，每个切片单独提交。

## 1. 目标与完成标准

插件或 Agent 拖垮主服务后，管理员能从独立入口阻止故障插件加载、重启原 Host，并读回已持久化的对话。

M1 完成的标准是 §6 的验收场景在三个环境里全部通过，三个环境分别是：这台 Mac 上的打包 Desktop、本机真实的 `cognia-server` 加 Brain、colima 上的 Compose 容器。每个环境都要读回崩溃前的对话，并完成一个新任务。只通过 Jest 和 cargo 不算完成。

## 2. 当前代码事实

| 事实                                                                                                                                                                                                                                                  | 位置                                                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 原生恢复控制器：同一构建 10 分钟内两次异常启动就进入安全模式，子进程最多重启 3 次。`RecoveryStateV1` 每个构建重新开始，存放在 `diagnostics/recovery/recovery-state.json`。                                                                            | [recovery.rs](../../crates/cognia-observability/src/recovery.rs#L25) · [record_start](../../crates/cognia-observability/src/recovery_runtime/controller.rs#L199) · [文件路径](../../crates/cognia-observability/src/recovery_runtime/controller.rs#L489) · [Tauri 接入](../../src-tauri/src/startup/telemetry.rs#L47)                                                                                               |
| 安全模式下，`RecoveryBootGate` 只渲染 `SafeModeShell`，子树完全不挂载；离开安全壳后，所有插件照常加载。`disabledSubsystems` 在前端只用来跳过探针。                                                                                                    | [门](../../components/runtime/app-runtime.tsx#L232) · [安全壳](../../components/providers/recovery-boot-gate.tsx#L58) · [探针跳过](../../hooks/recovery/use-recovery-gate.ts#L247)                                                                                                                                                                                                                                  |
| 插件初始化挂在门内，`PluginManager.initialize()` 依次执行 Python 初始化、扫描和 `restorePluginStates`。单个插件激活超时为 30 秒。前端插件在 WebView 主线程上 eval；Python 和 Node 插件跑在子进程里；WASM 在进程内运行；VS Code 扩展跑在 ext-host 里。 | [初始化器](../../components/runtime/app-runtime.tsx#L255) · [initialize](../../lib/plugin/core/manager.ts#L2381) · [restore](../../lib/plugin/core/manager.ts#L2822) · [超时](../../lib/plugin/core/manager.ts#L109) · [按类型加载](../../lib/plugin/core/loader.ts#L202)                                                                                                                                           |
| 插件启用意图：Desktop 存在 Dexie 的 `lifecycle.intent` 中，只有 WebView 能读写；Headless 存在 `~/.cognia/plugin-state.json` 中，可以离线修改。插件行的 `source` 字段区分 `builtin` 和用户安装来源。                                                   | [plugin-state](../../cli/src/plugin/plugin-state.ts#L51)                                                                                                                                                                                                                                                                                                                                                            |
| WebView 看门狗：15 秒没有心跳就重载；Rust 的托盘原生动作在 `tray/mod.rs` 中分发。目前没有安全模式托盘项，没有启动参数，也没有能离线跳过插件的 CLI。                                                                                                   | [看门狗](../../src-tauri/src/webview_watchdog.rs#L47) · [原生动作](../../src-tauri/src/tray/mod.rs#L315) · [允许列表](../../src-tauri/src/tray/dto.rs#L95)                                                                                                                                                                                                                                                          |
| Headless 的三层重启都没有上限：systemd 用 `Restart=always`、`RestartSec=5`，没有 StartLimit；launchd 用 `KeepAlive`，没有节流；Brain 监督器的退避最长 30 秒，不限次数。只有退出码 78 会让监督器停住。                                                 | [launchd](../../crates/cognia-host-service/src/lib.rs#L457) · [systemd](../../crates/cognia-host-service/src/lib.rs#L522) · [监督循环](../../crates/cognia-server/src/brain.rs#L453) · [退避表](../../crates/cognia-core/src/supervision_backoff.rs#L15) · [停住](../../crates/cognia-server/src/brain.rs#L498)                                                                                                     |
| 服务端每 25 秒 ping 一次 Brain，pong 超时只会把读数标为过期，不会杀掉 Brain。hello 的截止时间是 90 秒。runtime 在 hello 之后才启动，没有截止时间；必需 runtime 未就绪时 `/readyz` 返回 503，但没有任何组件处理。插件 runtime 被标为必需。             | [心跳](../../crates/cognia-companion/src/ws_bridge.rs#L80) · [required_ready](../../crates/cognia-companion/src/ws_bridge.rs#L456) · [hello 截止](../../crates/cognia-server/src/brain.rs#L150) · [runtime 启动](../../cli/src/serve/serve-command.ts#L379) · [readyz](../../crates/cognia-companion/src/healthz.rs#L50) · [必需 runtime](../../lib/headless/runtimes/plugin-runtime.ts#L74)                        |
| 开机重放全部没有门控：工作流续跑（不限次数）、连接器入站任务、Bot 过期投递、定时任务补跑和未开始的运行、Work Submission 发件箱、Squad 恢复，以及用户开启的后台任务自动续跑。                                                                          | [工作流](../../lib/headless/runtimes/initializers.ts#L152) · [连接器](../../lib/connectors/bootstrap/install-connector-runtime.ts#L777) · [Bot](../../lib/headless/runtimes/bots.ts#L32) · [调度](../../lib/scheduler/task-scheduler.ts#L971) · [发件箱](../../lib/work-submission/outbox-runner.ts#L271) · [Squad](../../lib/squads/bootstrap.ts#L172) · [后台任务](../../lib/background-tasks/redispatch.ts#L337) |
| 配对端 `plugin_set_enabled` 在插件管理器不可用或报「Plugin not found」时，退化为写 `plugins.enabled`。权威值是 `lifecycle.intent`，所以调用方收到成功，但插件状态没有改变。                                                                           | [退化路径](../../lib/companion/desktop-write-source.ts#L2059)                                                                                                                                                                                                                                                                                                                                                       |
| 已有可以复用的模式：deploy-agent 通过受限的本地 Unix socket 与服务通信；typed topic 可以跨模块发布状态。                                                                                                                                              | [update_agent socket](../../crates/cognia-host-service/src/update_agent.rs#L31) · [TopicMap](../../lib/runtime/topics.ts#L30)                                                                                                                                                                                                                                                                                       |

## 3. 已定决策

2026-11-23 的评审定下以下决策。理由和被否决的方案见 ADR-0260。

| #   | 决策                                                                                                                          |
| --- | ----------------------------------------------------------------------------------------------------------------------------- |
| D1  | 计划改写为由会话执行的切片，删除角色、截止日和人周排期。                                                                      |
| D2  | 不做兼容：去掉旧 Host 和旧客户端的能力协商，不保留回退后的隔离决定（原 A15），新记录不带版本字段。                            |
| D3  | M1 只做关键链路。执行身份隔离与配额、Ops Controller 远程急救、Standalone Web、配对端回执和更新激活回滚都移出 M1。             |
| D4  | M2–M4 拆成后续计划。                                                                                                          |
| D5  | 在 Desktop 安全壳里增加「跳过用户插件并启动」和「隔离此插件」，跳过后进入正常界面。                                           |
| D6  | Desktop 入口：托盘「以安全模式重启」、`cognia recovery` 离线写策略、启动参数 `--disable-plugins` 和 `--disable-plugin <id>`。 |
| D7  | 插件激活前后各记一条 checkpoint。嫌疑插件自动跳过一次；持久隔离由管理员确认。                                                 |
| D8  | 批量跳过只跳过非 `builtin` 插件，`dev` 插件也在跳过之列；内置插件可以单独隔离。                                               |
| D9  | 安全启动时暂停全部开机重放，「恢复自动任务」后立即续跑。把崩溃归因到具体任务放到 M2。                                         |
| D10 | Headless 的重启预算由 `cognia-server` 管理，服务管理器只为 `cognia-server` 自身兜底。                                         |
| D11 | 每个安装实例一份原生策略文件，不改用户自己的启用意图。                                                                        |
| D12 | 隔离按插件 ID 生效；装了新版本只提示，不自动解除。                                                                            |
| D13 | 同一插件 7 天内第二次成为嫌疑，就转为待确认隔离。                                                                             |
| D14 | Headless 提供 `cognia-server recovery` 子命令，配合数据目录中权限为 0600 的 socket 使用。                                     |
| D15 | 删除配对端的退化写入，配对端只读显示隔离状态。                                                                                |
| D16 | 验收门槛是本机真实进程加 Compose；Linux systemd 冷启动留到 M2 开工前在云主机上做。                                            |
| D17 | 决策写入新的 ADR-0260，ADR-0102 加指针指向它。                                                                                |
| D18 | 预算触发的安全启动跨重启保留，直到管理员解除。                                                                                |
| D19 | 安全启动时 `/readyz` 返回 200，并标注 `mode: "safe"`。                                                                        |
| D20 | 阈值按 §4.4 执行，WP0 基线测完后可以调整。                                                                                    |

以下几项由实施方按默认值处理，评审时未单独讨论：

- 本机管理员指能写该数据目录的 OS 用户。
- 审计记录在诊断壳和 `recovery status` 中查看。
- Desktop 运行中时，CLI 写入的策略在下次启动生效。

## 4. 设计要点

### 4.1 策略文件

文件名为 `startup-policy.json`，和 `recovery-state.json` 放在同一目录：Desktop 在 `<dataLocalDir>/Cognia/diagnostics/recovery/`，Headless 在服务数据目录下的 `diagnostics/recovery/`。它由 `cognia-observability` 的恢复模块持有，写入时加文件锁，先写临时文件再重命名，并递增 `revision`。文件跨构建保留。

```text
StartupPolicy
  revision
  safeBoot        { on, reason, enteredAt, enteredBy } | 无
  replaysHeld     { since, reason } | 无，lastResumedAt
  plugins[id]     { state: skipOnce | pendingQuarantine | quarantined,
                    version, packageDigest, reasonCode, suspectAt[] }
  audit[]         { at, entry: shell|tray|launchArg|cli|socket|automatic,
                    actor, change, revisionAfter }   // 最多 200 条
```

文件缺失时正常启动。文件读不了、解析失败、属主或权限不对时，进入最小诊断，用户插件和开机重放全部暂停，诊断界面给出原因和修复命令。

激活标记属于本次启动，写在 `recovery-state.json` 中，格式为 `{ bootId, pluginId, startedAt, finishedAt? }`。判定启动不健康时，嫌疑结论会转写到策略文件。

### 4.2 准入与嫌疑判定

- 插件管理器增加一个准入函数，拿本次启动的策略决定和插件的 `source`，结果为放行，或者跳过并给出原因。所有执行插件代码的入口都调用它：启动激活和状态恢复、手动启用、依赖激活、热重载、更新后恢复、激活事件，以及 VS Code 扩展宿主的激活触发。Headless 插件 runtime 适配器也调用同一个函数。
- 插件代码运行前，先写「激活开始」标记，必须等原生写入完成后再继续。激活返回或超时后，写「激活结束」标记。
- 启动被判定为不健康时，有「开始」标记而没有「结束」标记的插件就是嫌疑。处理分三种：
  - 第一次成为嫌疑：写入 `skipOnce`。
  - 7 天内第二次成为嫌疑：写入 `pendingQuarantine`。
  - 找不到嫌疑：Desktop 交给安全壳由用户选择；Headless 在重启预算用完后进入安全启动。
- `skipOnce` 在本次启动所有获准插件都激活完时消费掉。

### 4.3 开机重放门

在 `types/recovery/` 中声明 typed topic `recovery.boot`，内容为 `{ mode, replaysHeld, revision }`。各宿主要在任何重放入口运行之前发布它：Desktop 在拿到 `recovery_startup_begin` 的决定之后发布，Headless 在 `bootstrapHeadlessRuntimes` 之前发布。每个重放入口在重放前调用 `whenBootReplayAllowed()`。门关闭时，入口保持记录原样，并上报挡住的条数；门打开时，Promise resolve，入口立即重放，不需要重启。「恢复自动任务」写入策略，然后重新发布 topic。

### 4.4 阈值

| 项                   | 值                                                                                                                     |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| 不健康启动窗口       | 10 分钟内 2 次（Desktop 现有；Headless 新增）                                                                          |
| Brain 不健康判定     | 非 78 的退出码；90 秒内没收到 hello；pong 连续 3 次超时（75 秒）后杀掉；hello 后 120 秒内必需 runtime 未启动完成，杀掉 |
| 安全启动也不健康     | 停住 Brain，`cognia-server` 保持存活                                                                                   |
| 单个插件激活超时     | 30 秒（现有）                                                                                                          |
| 待确认隔离           | 同一插件 7 天内第二次成为嫌疑                                                                                          |
| `cognia-server` 自身 | systemd `StartLimitIntervalSec=600`、`StartLimitBurst=5`；launchd `ThrottleInterval=10`                                |
| Desktop 渲染器       | 沿用：5 分钟内自动重载 1 次，看门狗心跳 15 秒                                                                          |

所有阈值都写成常量，并在 ADR-0260 中列出。

### 4.5 就绪与指标

- 安全启动时，`/readyz` 返回 200，响应中包含 `mode: "safe"`、被跳过的插件数、被挡住的重放数和原因。被策略挡住的插件 runtime 不算失败。
- 只跳过嫌疑插件时，返回 `mode: "normal"`，并在 `skippedPlugins` 中列出被跳过的插件。
- Brain 停住时，返回 503，原因为 `brainParked`。
- `/livez` 不变。新增 gauge `host_safe_boot{mode,reason_class}`，只使用低基数标签。

## 5. 实施切片

切片按顺序执行，每个切片单独提交，并且必须带上 co-located 测试。从 S2 到 S7，每个切片都是面向用户的改动，提交时要附带 `cognia-next` 的 minor changeset。提交时只 stage 本切片改动的路径。

### S0 故障夹具与基线

- **内容**：
  - 故障插件生成器 `make-fault-plugin.mjs`：生成 manifest 合法的 `recovery-fault` 插件，模式在生成时写入，分为激活时死循环、退出进程、抛错和正常四种。每次激活先输出一行控制台标记，再尽量向插件数据目录的 `activations.log` 追加一行，用来证明被跳过的那次启动一次都没执行。
  - 测量不依赖构建的基线：单次激活标记的追加耗时。
  - 让 Brain 退出的工作流写法（候选是 `data.code@1` 节点里调用 `process.exit`），移到 S5，与重放门一起做。
  - 各环境的崩溃循环复现，移到第一个构建该环境的切片里做，并且要在写门控之前完成：Desktop 在 S2，Headless 在 S6。种子数据随复现一起准备。见 ledger D2。
- **落点**：`tests/e2e/fixtures/recovery/`；基线记录写入 `docs/evidence/2026-11-23-host-recovery-m1.md`。
- **完成**：生成器测试通过，生成的 manifest 通过 `validatePluginManifest`，没有错误和警告；标记追加耗时已写入 ledger（O7：p50 40 µs，p95 56 µs）。

### S1 原生启动策略（`cognia-observability`）

- **内容**：
  - 新增模块 `recovery_runtime/startup_policy.rs`，包含：
    - 类型定义；
    - 存储：文件锁、原子替换、`revision` 递增；
    - 状态转换：`skipOnce` 的消费、嫌疑累计与 7 天升级、管理员确认和解除、安全启动的进入和退出、重放暂停与恢复；
    - 文件不可用时的判定；
    - 审计记录，上限 200 条。
  - `RecoveryController` 增加激活标记：在 `record_start` 时根据上一次 boot 的标记判出嫌疑，并把嫌疑写入策略。
  - 对外提供一个启动决定，由 `RecoveryBoot` 扩展而来：本次模式、被跳过的插件及原因、重放是否被挡、策略 revision。
- **测试**：in-file `#[cfg(test)]` 覆盖以下情况：多次崩溃、写到一半中断、并发写入时 revision 冲突、文件缺失、文件损坏、权限错误、跨构建保留、7 天窗口边界、`builtin` 不参与批量跳过、审计截断。
- **完成**：`cargo test --locked -p cognia-observability` 通过；`pnpm audit:rust-architecture` 通过。

### S2 Desktop 原生入口

- **内容**：
  - Tauri 命令放在 `src-tauri/src/recovery/`，只做适配，逻辑留在 S1。
    - 启动决定按插件启动认领，不并入 `recovery_boot_get`：渲染进程每次重载都是一次新的插件启动，需要新的 boot id。命令统一放在 `recovery.startup` 资源下。
      - `recovery_startup_begin`：只有插件运行时所在的 `main` 窗口认领本次启动，返回 S1 的启动决定；其他窗口只读到当前决定。
      - `recovery_startup_get`：读策略、当前决定和策略文件路径，不认领。
      - `recovery_startup_mark`：写一条激活标记；`recovery_startup_finish`：本次启动到达就绪点，消耗它认领的一次性跳过。
      - `recovery_startup_apply`：一个请求类型（`action` 标签）覆盖跳过、隔离、解除、安全启动开关和恢复任务，带上用户看到的 revision。
      - `recovery_startup_reset`：把不可信的策略文件移到一边。
    - 渲染端封装在 `lib/tauri/recovery.ts`，类型在 `@cognia/logging` 的 `startup-policy.ts`。桌面上调用失败或返回未知形状时按最小决定处理（挡住全部用户插件和重放），不当作「什么都不挡」。
    - 所有新命令都要登记 ACL 和 capability。
  - 启动参数：`main.rs` 和 `startup/` 解析 `--disable-plugins`、`--disable-plugin <id>`，作用只限本次启动，并写入审计。
  - 托盘：「以安全模式重启」是 Rust 自己拥有的菜单项，不进原生动作允许列表。原因有两个：渲染进程推送菜单（`tray_set_menu`）会整体替换 Rust 的启动菜单，WebView 卡死时推送的菜单里就没有它；把动作加进 `TrayNativeAction` 联合类型会改动插件契约源码，作废 authoring kit 的 pin。做法：`tray/menu_builder.rs` 在每次构建菜单后把它插到「退出」之前，推送的菜单项不能占用它的 id；渲染端只随推送附上本地化标签。点击后的处理全部在 Rust 里完成，不转发给 WebView：在单独线程上写入「本次跳过用户插件」，再调用 `request_restart()`。不能用 `restart()`：在主线程上调用时它跳过 `ExitRequested` 和 `Exit`，子进程不会被清理，崩溃哨兵也不会标记为正常退出。策略文件不可信时照样重启，因为下一次启动是最小决定；其他写入失败时不重启，弹出本地化的原生对话框，提示用 CLI 或 `--disable-plugins`。渲染端随菜单推送附上菜单项和对话框的译文。
  - CLI：在 `crates/cognia-cli` 中新增 `cognia recovery status|skip|quarantine|release|safe-boot|resume-tasks`。它直接读写 Desktop 的策略文件，路径解析和 S1 共用；应用正在运行时，提示「下次启动生效」。
- **测试**：Rust 单测覆盖参数解析、托盘动作和 CLI 写入。用 tauri-rust-reviewer 检查锁跨越 await 和命令注册。
- **完成**：`cargo test` 覆盖到所有改动的 crate；托盘、参数和 CLI 三个入口都能在打包应用里改变下一次启动的决定（S8 验收）。

### S3 插件准入统一（Desktop 与 Headless 共用）

进度：S3a（准入核心）已完成。插件管理器在 `loadPluginInner` 唯一的 `loader.load` 之前调用准入，并且在加载 bundle 之前写入开始标记；`enablePluginInner` 和激活事件也会挡下被挡住的插件；有近期嫌疑的插件在本层其他插件之后单独激活（决定里新增 `isolate`，见 ledger D6）；所有启动激活完成后上报就绪点。Desktop 在 `plugin-runtime-initializer` 中认领决定。S3b 已完成：插件列表卡片显示徽标，详情页显示说明和操作（确认隔离、解除、「有新版本，解除并试用」）。说明里区分本次启动的判定和下次启动的策略：解除只对下次启动生效，并在页面上写明。被挡住的内置插件会注明它提供的功能本次不可用。Headless Brain 的决定来源随 S6 接入（ledger X5）。

- **内容**：
  - 新增 `lib/plugin/core/startup-admission.ts`，实现准入函数和激活标记的调用。上面列出的所有启动入口都改为调用它，Headless 的 `cli/src/serve/plugin-runtime-adapter.ts` 也一样。
  - 未获准的插件状态显示为「已跳过」「待确认隔离」或「已隔离」。插件页显示原因，并提供管理员操作：确认、解除、「有新版本，解除并试用」。
  - 依赖被挡住的内置插件的功能，按 Rule 7 标为不可用。
  - 新增文案写入 `i18n/messages/{en,zh-CN}/` 的拆分源。
- **测试**：用一个枚举测试列出插件代码的所有启动入口，逐个断言未获准的插件零执行。另外覆盖标记顺序：先写开始标记，等写入完成后才执行插件代码。
- **完成**：相关 Jest 通过；`pnpm typecheck` 通过；`pnpm lint:i18n` 通过。

### S4 Desktop 安全壳与横幅

进度：S4 已完成。安全壳新增「如何启动」卡片：跳过用户插件并启动、隔离嫌疑插件（按挂起强度排序）、退出安全启动、移开不可信的策略文件，以及最近 10 条审计。原因未知（没有嫌疑子系统，策略也没有挡住任何插件）的安全启动不再自动跑检查并进入应用，而是等用户选择「跳过用户插件并启动」或「正常启动」（ledger D11）。「保持禁用」改为如实说明效果：插件保持关闭时，原生控制器把它变成启动决定里的 `keptOff`，挡住全部用户插件，直到重新检查（D9）；连接器、工作流、外部 Agent 只跳过检查，按钮改名为「跳过此项检查」（X6）；数据库不提供。安全壳里的页面链接离不开安全壳，改为打开日志和崩溃报告文件夹（D10）。正常界面左下角的横幅按本次启动认领的决定显示原因，按当前策略说明下次启动是否仍然跳过，并提供相同操作和「重新开启插件」。重放门在 S5 之前不存在，所以安全壳和横幅暂不显示「自动任务已暂停」和「恢复自动任务」（D12，`BOOT_REPLAY_GATE_WIRED`）。

- **内容**：`SafeModeShell` 新增以下内容：「跳过用户插件并启动」「隔离此插件」（嫌疑插件排在最前）「退出安全启动」「恢复自动任务」，以及审计列表。跳过后进入正常界面，并显示安全启动横幅，横幅上提供相同操作。需要修正现有的「保持禁用」状态和导航。
- **测试**：组件测试覆盖每个按钮对应的策略写入，以及安全启动横幅的显示和隐藏。
- **完成**：Jest、i18n 和静态导出检查（`pnpm lint:static-export`）都通过。

### S5 开机重放门

进度：S5 已完成。门放在基础层 `lib/runtime/boot-replay.ts`（`whenBootReplayAllowed`、`heldAsLeftOver`、挡住条数上报），topic `recovery.boot` 和 `recovery.bootReplayHolds` 在 `types/recovery/events.ts` 声明。这样拥有重放入口的内核与模块都不用导入 recovery 模块，也就不需要登记 `api`（ledger D13）。桌面端在挂载应用之前由恢复读取发布门：读不到策略时挡住（`unavailable`），策略不可信时按 `minimal` 挡住且不提供恢复（D14）。Web、移动端和 S6 之前的 Brain 不发布门，重放照常运行（X5）。九个入口都改为等待门（O17，枚举测试 V5）。只做修复、不重放的启动工作照常运行（O18）。同时服务新工作的排空路径（连接器自动化分发、Bot 到期批次和首轮冲刷、发件箱）只跳过本次启动之前接受的条目，新消息、新投递和新轮次照常流转（D15）。各页面显示「暂停中」及原因，策略允许时提供「恢复自动任务」；本次启动之前排队的轮次显示为暂停而不是排队（D16）。安全壳和横幅去掉 `BOOT_REPLAY_GATE_WIRED`，显示并恢复被挡住的任务（D12 反转，V15）。Brain 退出的工作流写法已复现：`data.code@1` 在 Host 自身进程里运行，`process.exit(70)` 会结束 Brain；发布会拒绝这个节点，所以只有草稿运行和规则出现前发布的版本会运行它（O19，夹具 `tests/e2e/fixtures/recovery/exit-workflow.json`，剩余风险 X8）。`pnpm audit:modules` 仍失败，但所有条目都来自其他会话，没有一条落在 S5 的文件上；`lib/connectors/bus.test.ts` 的两个 steer 用例在 HEAD 上同样失败（O20）。

- **内容**：
  - 在 `types/recovery/` 中声明 topic；在 recovery 模块里实现 `whenBootReplayAllowed()` 和挡住条数的上报，并按 ADR-0250 §14 登记为 `api`。
  - 两端的重放入口都改为等待这道门：工作流续跑、连接器入站任务续跑（Headless 和 `connector-bus-provider`）、Bot 过期回收和首轮冲刷、调度补跑和未开始运行的恢复、Work Submission 发件箱首轮（`lib/work-submission/bootstrap.ts`）、Squad 恢复，以及后台任务自动续跑（Headless 和 `background-task-initializer`）。
  - 被挡住的任务在各自页面显示为「暂停中」，并给出原因。
- **测试**：一个枚举测试列出所有重放入口，断言门关闭时零重放、门打开后立即重放。每个入口在 owning module 内另有单测。
- **完成**：Jest 通过；`pnpm audit:modules` 通过。

### S6 Headless 接入

- **内容**：
  - `cognia-server`：从数据目录读取策略；Brain 监督器增加不健康判定、10 分钟窗口和按策略拉起 Brain，安全启动也失败时停住 Brain。
  - `ws_bridge`：pong 连续 3 次超时就杀掉 Brain；hello 后 120 秒内必需 runtime 未就绪，同样杀掉。
  - Brain 拉起时传入策略路径和启动决定，Brain 在 runtime 启动之前发布 `recovery.boot`。
  - `/readyz` 按 §4.5 返回，并新增 `cognia_host_safe_boot` 指标。
  - `cognia-server recovery status|safe-boot on|off|quarantine|release|resume-tasks|restart-brain`：服务未运行时写文件；运行中时，经 `<data>/recovery.sock`（权限 0600）通知服务，并读回 revision 和 Brain 代号。socket 协议放在 `cognia-host-service`，与 `update_agent` 同层。
  - systemd 单元加 StartLimit，launchd plist 加 ThrottleInterval。
- **测试**：
  - Rust 单测覆盖预算窗口、各种不健康判定、停住状态、socket 权限和协议、单元文本。
  - 真实子进程集成测试：一个会卡死的假 Brain、一个会退出的假 Brain，以及 runtime 超时。
- **完成**：`cargo test --locked -p cognia-server -p cognia-companion -p cognia-host-service` 通过；companion API 与 schema 目录生成检查通过。

进度：S6 已完成。先在 HEAD 的构建上复现了无头的崩溃循环：Brain 启动时崩溃会带退避无限重启（O22）；本地前端插件在运行任何代码之前就被信任闸拒绝，所以 H3 需要受信任的插件或 dev 插件（O21）。`cognia-server` 从 `<data>/diagnostics/recovery/` 读取策略。监督器按不健康启动计数（非 78 退出、90 秒内没有 hello、连续 3 次 pong 超时、hello 后 120 秒必需 runtime 未就绪），10 分钟窗口内满 2 次就按策略拉起：有嫌疑插件就跳过它，没有就进入安全启动；安全启动在窗口内再次用完预算时停住 Brain（D17）。管理员重启不计入预算。必需 runtime 就绪后由服务端消耗一次性跳过，Brain 侧的 `finish` 什么都不做（D18）。Brain 通过 `COGNIA_STARTUP_DECISION` 和 `COGNIA_RECOVERY_DIR` 拿到决定，从第一次插件激活起按它准入并写激活标记，在 runtime 启动之前发布 `recovery.boot`；决定读不出来时按不可信策略处理（D22）。放行通过 Brain 的 bridge 连接通知，而不是事件总线，因为总线只到配对设备（O23）；Brain 还没 hello 时，就在 hello 时补发（D21）。`/readyz` 在安全启动时返回 200 并带 `recovery` 块；Brain 停住时返回 503 和 `brainParked`。指标名是 `cognia_host_safe_boot`（D19）。`cognia-server recovery` 在服务停止时直接写文件，运行中经 `recovery.sock`（0600）通知并读回 revision 和 Brain 代号；Brain 的门不提供恢复，交给 `resume-tasks`（D20）。systemd 单元加了 StartLimit，launchd 加了 ThrottleInterval。另外修了 S2 留下的问题：`recovery_startup_*` 登记为已审查的非执行命令（O24）。三个 crate 一起跑时磁盘不够，改为逐个 crate 跑；`cognia-companion` 有 11 个失败用例早于 S6，和本次改动无关（O25，X9）。

### S7 配对端

- **内容**：删除 `pluginSetEnabled` 的退化写入。管理器不可用或插件未找到时，返回明确的错误码。Host 新增只读命令 `recovery_startup_status`（桌面端由 src-tauri 读本地策略，无头服务由 cognia-server 读策略和 Brain 监督器，Brain 停住时也能回答），配对端插件页读取它只读显示，收到 `recovery://startup-changed` 时重新读取。按需同步更新 companion 响应 schema 目录。
- **测试**：退化路径删除后的单测；配对端的显示测试。
- **完成**：Jest 和 companion API 检查都通过。

进度：S7 已实现，尚未提交：`cognia-server` 的改动还没能编译（磁盘不足，X12），编译和测试通过后再提交。`plugin_set_enabled` 不再退化写 `plugins.enabled`：Host 的写入臂抛出带标记的拒绝，companion RPC 把它映射成各自的错误码，`plugin_manager_unavailable`（503，可重试）、`plugin_not_found`（404）和 `plugin_startup_held`（409；意图保留到下次启动，和桌面端一致）（D24）。配对端的队列不再重试这类拒绝，镜像会重新拉取 Host 的行。按用户的决定，暂停状态不放进插件列表，而是新增只读命令 `recovery_startup_status`（D23）：返回本次启动的决定、下次启动的决定、策略暂停的插件，无头 Host 还带 Brain 是否停住；返回前去掉启动 ID、包摘要、操作人、不可信文件的原因和审计记录。策略存储新增观察者，每次真正写入后通知一次；无头服务把它接到事件总线，`cognia-server recovery` 在另一个进程写文件后经 socket 让服务 reload 时也会通知（O26）。配对端插件卡片和详情页只读显示 Host 的暂停（不提供操作，并说明去 Host 上更改），插件页顶部显示安全启动、不可信策略和 Brain 停住。桌面端的接线写在 `src-tauri/src/startup/telemetry.rs`，但 HEAD 上桌面 crate 编译不过（X4），还没有编译和运行（X11）。

### S8 真实环境验收

在三个环境中逐项执行 §6，结果写入 `docs/evidence/2026-11-23-host-recovery-m1.md`。每一项都要记录：构建版本、安装方式、触发方式、恢复耗时、读回的对话和新任务的结果。中英文恢复指南写进现有的常驻 Host 文档，然后运行 `pnpm docs:build`。

进度：中英文恢复指南已写入常驻 Host 文档的「从崩溃循环中恢复」一节（`docs/content/docs/{en,zh}/companion/always-on-host.mdx`）：自动行为、`/readyz` 与指标、配对端只读显示、`cognia-server recovery` 和桌面端的托盘、启动参数、`cognia recovery`，以及不可信策略文件的处理。两页都能用文档站的 MDX 编译器编译；`pnpm docs:build` 因磁盘不足未运行（X14）。指南随 S7 一起提交。三个环境的验收还没开始。

依赖关系：S0 → S1 → S2 / S6 的原生部分 → S3 → S4、S5 → S7 → S8。S2 和 S6 都只依赖 S1，可以先后交给两个会话，但两者不能同时改动同一批文件。

## 6. M1 验收场景

| ID  | 环境                  | 触发                                                                                               | 可接受的结果                                                                                                                                                               |
| --- | --------------------- | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R01 | Desktop               | `recovery-fault` 激活时死循环                                                                      | 看门狗重载后再次卡死，进入安全壳，嫌疑点名为该插件；跳过后对话和附件可读、新任务完成；标记文件证明本次零执行                                                               |
| R02 | Headless、Compose     | `recovery-fault` 激活时死循环                                                                      | pong 超时后杀掉 Brain；第二次不健康后跳过嫌疑插件一次，`/readyz` 返回 200 且 `mode: "normal"`，`skippedPlugins` 中列出该插件；对话可读，新任务完成                         |
| R03 | Headless、Compose     | `recovery-fault` 激活时退出进程                                                                    | 同 R02，判定依据是退出码                                                                                                                                                   |
| R04 | 三个环境              | 同一插件 7 天内第二次成为嫌疑                                                                      | 转为待确认隔离，之后每次启动都跳过；管理员确认后变为已隔离；装新版本后仍被跳过，只出现提示；解除后又出故障时重新走嫌疑流程                                                 |
| R05 | Headless、Compose     | 测试工作流让 Brain 退出，每次开机重放都会触发                                                      | 预算用完后进入安全启动，工作流显示暂停中，`/readyz` 返回 200 且 `mode: "safe"`；服务重启后仍是安全启动；`recovery resume-tasks` 后工作流重放，Brain 再次崩溃，回到安全启动 |
| R06 | Headless              | 安全启动时 Brain 仍然崩溃                                                                          | Brain 停住，`/readyz` 返回 503（`brainParked`），`cognia-server` 存活；`recovery status` 可读；修正策略后执行 `restart-brain`，返回新的 revision 和 Brain 代号             |
| R07 | Desktop               | WebView 卡死时点托盘「以安全模式重启」；用 `--disable-plugin <id>` 启动；应用关闭时用 CLI 隔离插件 | 三个入口都在下一次启动生效，并且都写入审计                                                                                                                                 |
| R08 | 三个环境              | 策略文件损坏，或属主错误                                                                           | 进入最小诊断，用户插件和开机重放暂停，界面或 CLI 给出原因和修复命令                                                                                                        |
| R09 | Desktop、Headless     | 内置插件成为嫌疑；同时执行批量跳过                                                                 | 批量跳过不影响内置插件；内置插件可以单独隔离，依赖它的功能标为不可用                                                                                                       |
| R10 | Desktop 配对 Headless | 管理器不可用时在配对端切换插件；Host 处于安全启动                                                  | 切换返回明确的错误；配对端只读显示安全启动和隔离状态                                                                                                                       |
| R11 | Headless              | 非服务账号的用户执行 `recovery` 或连接 socket                                                      | 权限不足，被拒绝，策略不变                                                                                                                                                 |

Linux systemd 无人登录冷启动下的 R02 和 R05，放到 M2 开工前在云主机上补做。

## 7. 合入门禁

- TS：`pnpm test --runInBand --runTestsByPath <改动的测试>`、`pnpm typecheck`、`pnpm lint`。有 UI 文案时，运行 `pnpm i18n:build`、`pnpm i18n:build:check` 和 `pnpm lint:i18n`；有页面改动时，运行 `pnpm lint:static-export`。还要运行 `pnpm audit:modules` 和 `pnpm audit:colocated-tests`。
- Rust：对改动的 crate 运行 `cargo test --locked -p <crate>`，并运行 `pnpm audit:rust-architecture`。Tauri 命令要验证注册、ACL、序列化和锁释放。
- 文档：`pnpm audit:adr-catalog`；产品文档有改动时，运行 `pnpm docs:build`。
- 不跑全量测试，不跑覆盖率。

## 8. 移出 M1 的项目与后续计划

| 后续                      | 方向                                                                                                                                                                                                                                                          | 进入条件                                  |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| **M2 业务对账与资源回收** | 按任务归因：同一任务连续两次在崩溃时运行，就停止重放，转为 `recovery_required`。还包括外部动作的 `prepared → dispatched → committed/outcome_unknown` 回执、执行代停止证明、Sandbox 和云电脑清理账本、恢复报告、配对端和远端操作回执（原 A05）、配对端解除隔离 | M1 验收通过；Linux systemd 冷启动补测通过 |
| **M2 附带**               | 执行身份隔离与资源配额（原 A17）、Ops Controller 和 Deploy Agent 的远程急救、Standalone Web 同源安全启动（原 A20）、更新激活失败的自动回滚（原 A06）                                                                                                          | 各自单独评审                              |
| **M3 新卷灾备**           | 原卷校验、加密恢复点、新卷试运行与切换、失败回退、跨 Host 接管前的旧代写入隔离                                                                                                                                                                                | M2 的停止证明和回执已经可用               |
| **M4 诊断 Agent**         | 独立管理进程消费按 Host 和 boot 去重的事件，使用脱敏证据和受限 Runbook；先只读建议，之后开放经过批准的有限操作                                                                                                                                                | M1–M3 的原语和审计已经可用                |

## 来源

- 决策：[ADR-0260](../content/docs/zh/adr/0260-a-crash-looping-host-boots-safe-and-skips-the-suspect-before-it-loads.md)
- 相关机制：[ADR-0102 恢复与诊断](../content/docs/zh/adr/0102-unified-observability-crash-diagnostics.md)、[ADR-0224 常驻 Host](../content/docs/zh/adr/0224-an-always-on-host-is-a-peer-the-user-brings.md)、[ADR-0258 插件包替换](../content/docs/zh/adr/0258-every-environment-replaces-a-plugin-package-under-one-contract.md)、[ADR-0125 持久化提交](../content/docs/zh/adr/0125-durable-work-submission.md)
- 外部参照：
  - [VS Code 禁用扩展](https://code.visualstudio.com/docs/configure/command-line)：`--disable-extensions` 不会停用内置扩展，内置扩展只能逐个禁用。
  - [systemd StartLimit](https://www.freedesktop.org/software/systemd/man/latest/systemd.unit.html)
  - [Kubernetes 探针](https://kubernetes.io/docs/concepts/workloads/pods/probes/)：readiness 失败会把 Pod 从 Service 摘除。
