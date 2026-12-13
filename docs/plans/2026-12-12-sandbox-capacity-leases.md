# 沙箱容量租约与运行回执实施计划（F2 + F7 归因）

日期：2026-12-12
关联：[ADR-0269](../content/docs/en/adr/0269-a-sandbox-start-holds-a-capacity-lease-before-anything-is-prepared.md)、ADR-0221（远程 provider）、ADR-0248（人工优先）、ADR-0244（停止证明）、ADR-0259（容量与 SLO）、[审计账本](../evidence/2026-12-11-container-scheduling-resource-agent-gap-audit.md)

## 背景与决定

2026-12-11 的审计和对抗复审给出了三步顺序：先收敛启动和停止的生命周期，再校正有效资源，最后才做容量预留。前两步已经落地：

- 生命周期：F3、F8–F10（`9a0298e178`），F11–F14（`d2ef7af72c`）。
- 有效资源：F4（`fd73310a86`）、F6 内存（`05ae75593d`）、F6 CPU（`88232cd8d0`）。
- 能力前置：F1（`8c079a14d1`）、F5（`61002e6e96`）。F7 的 `browserSidecar` 已整体删除（`9ffad9506b`）。

使用者决定本轮只出设计，不改代码。本计划给出 ADR-0269 的分阶段实现。

约束沿用仓库规则：

- 每阶段完整交付：Rust、TS、companion 契约、双语 i18n，并附带测试。不做占位实现。
- 新逻辑放进 crate（`cognia-sandbox-pool`、`cognia-external-agent`），不加到 `src-tauri/src`。
- 改 `packages/plugin-contract/src/types/sandbox/**` 会使 authoring kit pin 失效，合入后要重建 kit。
- 新类型不带版本后缀。
- companion 请求或响应的形状一变，就要更新 `protocol/companion-*-schemas.json` 并运行 `node scripts/build/gen-companion-api.mjs`。

## 现状核对

以下都在 2026-12-12（`9ffad9506b`）的源码中核对过。

| 层             | 代码事实                                                                                                                                                                                                               |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 档位           | `SizeClass`（`crates/cognia-environment/src/catalog.rs`）有 `cpu_millis`、`memory_mib`、`ephemeral_storage_mib`、`volume_mib`。准入后，驱动按档位设置单个容器的上限。                                                  |
| 本机驱动       | `MAX_CONCURRENT_PREPARES = 4`（`crates/cognia-sandbox-pool/src/docker.rs`）只限制并行准备。没有跨容器、按 Host 总资源记账的预算。                                                                                      |
| 远程成员       | `remote_slot`（`docker/remote_prep.rs`）先比较 `instances.len()` 和 `max_concurrent`，再在 `CAPACITY_WAIT` 内等信号量。满额时返回 fault `sandbox_provider_capacity`。持久实例用 `claims` 挂多个 session，不限数量。    |
| 故障规则       | `spawn_routed`（`crates/cognia-external-agent/src/sandbox_routing_backend.rs`）遇到 fault 时，只要 `fault_allows_fallback` 和 `fallback_can_carry` 成立，就退回既有执行路径。容量满额也走这条路。                      |
| Provider 选择  | `chooseSandboxTarget`（`lib/sandbox/sandbox-target.ts`）只看可达性和隔离档位。`ProviderView.usage`（`RemoteUsage { instances, sessions }`）已经下发，但没有参与选择。                                                  |
| 来源（origin） | ADR-0248 仍是 Proposed。broker、scheduler 和 team 的租约都还没有 `origin` 字段，只有 steer 队列定义了 `SteerOrigin = "person" \| "derived"`（`lib/execution/steer-queue.ts`）。                                        |
| 放置契约       | `SandboxPlacement::Container`（`sandbox_routing_backend.rs`）由 Host 的准入决定 `stamp`，客户端不能自带 binding。                                                                                                      |
| K8s 等待       | `wait_ready`（`remote/kubernetes.rs`）把 Pending 计入启动时限，超时就删除 Pod。                                                                                                                                        |
| 回执           | 放置回执有档位、隔离档位、出网，F4 之后还有 `disk`（`ephemeralStorageMib`、`enforced`、`workspaceMib`）。task shell 回执有 `maxMemoryMb`、`maxCpuSeconds`、`maxDiskMb`。没有排队时间、峰值用量、退出原因和可恢复范围。 |

## 分阶段

前一阶段是后一阶段的前提。

### C1 容量账本核心（Rust，纯逻辑）

- 新模块 `crates/cognia-sandbox-pool/src/capacity.rs`：
  - `Resources`：CPU 毫核、内存 MiB、临时盘 MiB、工作区卷 MiB、实例数。
  - `Budget`：每个维度一个上限，加上“该维度不记账”的标记。磁盘不受驱动约束时，对应维度标为不记账（F4 的 `StorageQuota`）。
  - `Ledger`：按操作 ID 记录租约，分 person 和 derived 两档排队，另有为人工保留的份额。
- 接口：
  - `acquire(op_id, request, origin, owner, deadline, cancel)` 返回已准入的 `Lease`，或者一串等待事件，最后可能以超时拒绝结束。
  - `release_confirmed(op_id)`：只在资源确认已经消失时调用。
  - `abandon(op_id)`：在实际运行前结束（拒绝、取消、准备失败）时立即释放。
  - `view()`：返回各维度剩余量和两档的队列长度。
- 规则：
  - 同一操作 ID 重复请求，返回同一份租约，不会重复记账。
  - derived 只能用到“预算减去保留份额”。保留份额取该成员允许的最大档位，可以配置。
  - 准入顺序：person 先于 derived。derived 内部按 owner 当前占用份额从低到高排，同份额按到达顺序。
  - 已准入的租约不会被抢占。
- 测试（表驱动，不依赖时间）：
  - 任意准入序列都不超出任何一个维度。
  - 取消或失败必定释放。
  - 同 ID 重试只记一次账。
  - derived 拿不到保留份额。
  - person 必定先于所有排队中的 derived 准入。
  - 两个 owner 的 derived 按份额交替准入。

### C2 本机驱动接入

- 预算：
  - 从 Docker `/info` 读取 `NCPU` 和 `MemTotal`，扣掉 Host 预留后作为预算。
  - 部署配置可以覆盖预算和预留，字段加在 sandbox pool 现有的配置结构上。
  - 磁盘维度只在 `StorageQuota::Enforced` 时记账。
- 接入点：
  - 在 `spawn` 进入 `prepare_slots` 之前取租约，也就是镜像解析、bundle 暂存、容器创建都在取到租约之后。
  - `MAX_CONCURRENT_PREPARES` 保留为短时节流。
- 持久运行时：
  - 新增 `maxSessions`。复用时在该运行时上取 session 租约，不再新增实例租约。
- 释放：
  - 容器删除返回成功（现有回收路径）后调用 `release_confirmed`。
  - Host 重启接管的容器在重启前先取租约。
- 测试：用现有 Docker fake 注入 `/info`，覆盖满额排队、取消释放、删除失败时保留租约、`maxSessions` 生效。

### C3 远程成员接入

- 用账本替换 `remote_slot` 的计数检查和信号量。`CAPACITY_WAIT` 改为排队截止时间。
- `RemoteLimits` 新增可选的 CPU、内存、存储总量，与 `maxConcurrent` 并列。provider 配置和 companion 视图同步更新。
- provider 自身的配额拒绝映射为“该维度已满”，进入等待，不算 fault：
  - Kubernetes 创建 Pod 返回 403，消息含 `exceeded quota`。
  - E2B 的并发上限响应，状态码和消息实现时先对照官方 API 文档核实。
- 释放以确认删除为准：
  - Kubernetes 沿用 F12 的区分：请求删除不释放，观察到 Pod 终止才释放。
  - E2B 以 API 报告 killed 为准。
- 测试：用 fake provider 延迟删除，验证终止前不释放；配额 403 变成等待；接管实例先取租约。

### C4 来源与归属进入放置契约

- `SandboxPlacement::Container` 新增 `origin`（`person` 或 `derived`）和 `owner`（ADR-0253 的 partition）：
  - 由 Host 在 `stamp` 时根据准入决定写入，客户端提交的值会被拒绝，与 `binding` 的规则相同。
  - 缺省为 `derived`。
- TS 端把 `SteerOrigin` 提升为共享的执行来源类型（放在 `types/` 下），steer 队列和放置共用。
- 入口设定来源：
  - person：交互式聊天发送；IM 会话里本人的消息；用户点名的运行（`isNamedRunOrigin`）。
  - derived：定时任务、bot、工作流、Agent Team、协调器线程、重试和恢复。
- 契约：更新 companion 请求 schema，再运行 `gen-companion-api`。
- 测试：
  - 客户端自带 `origin` 被拒。
  - 每个入口的来源都有用例覆盖。
  - 缺省为 `derived`。

### C5 排队可见、可取消、有截止

- 事件：sink 新增 `sandbox_capacity_wait`，字段为成员、不满足的维度、队列位置和档（person 或 derived）。等待期间位置变化时重发。
- 界面：
  - 放置徽标（`components/agent/external-agent/sandbox-placement-badge.tsx`）增加“排队中”状态，tooltip 写明哪个维度不足、排在第几位。
  - 移动端的运行状态同步显示。
  - 两种语言的 i18n 都要补。
- 取消：走现有停止路径。停止不占许可，也不排队（ADR-0248 规则 1）。
- 截止：
  - 超时拒绝 `sandbox_capacity_timeout`，属于 refusal。
  - 在 `REFUSAL_KEYS` 里加对应文案（`lib/sandbox/environment-outcome-message.ts`）。
- 测试：等待事件的顺序、取消后释放并停止重发、超时后的拒绝文案。

### C6 故障规则收紧

- 删除 fault `sandbox_provider_capacity`。容量不足只会等待或超时拒绝。
- `spawn_routed` 的退回路径只处理基础设施故障：daemon 不可达，或者与配额无关的 provider API 错误。
- 测试：满额成员永远不会产生 fallback 放置；不可达成员仍按 ADR-0221 处理。

### C7 `auto` 在已授权候选间选择

- `ProviderView` 增加账本视图：各维度剩余量和两档队列长度。
- `chooseSandboxTarget` 的候选仍是 ADR-0221 允许的两个：本机驱动和默认远程 provider，各自都要满足隔离下限。
  - 两个都合格时，优先选现在就放得下的那个。
  - 都放不下时，在 ADR-0221 原本会选的成员上排队。
- 显式指定的成员（`local` 或 `provider`）不改派。
- 测试：在 `sandbox-target.test.ts` 的表驱动用例里补充“都放得下”、“只有远程放得下”、“都放不下”、“显式指定”四类。

### C8 每次运行一份回执（F7 归因）

- 类型：Rust 和 TS 同步定义 `SandboxRunReceipt`。
  - 有效上限：每个维度的请求值、生效值、是否强制。
  - 等待：排队时长、等待的维度、档。
  - 启动：冷启动或温启动（新实例、复用持久运行时、从快照恢复）、准备耗时。
  - 用量：峰值内存、累计 CPU 时间，并标明来源是精确读数还是采样。
  - 退出原因：`completed`、`stopped`、`oom_killed`、`evicted`、`deadline`、`idle_reclaimed`、`provider_lost`，附带驱动的原始信息。
  - 可恢复范围：文件、Agent 会话、运行中进程各自能否恢复。
- 各驱动的数据来源（实现前逐项对照官方文档核实）：
  - Docker：
    - 退出信息看 `inspect` 的 `State.OOMKilled` 和 `ExitCode`。
    - 累计 CPU 看 stats 的 `cpu_usage.total_usage`。
    - cgroup v2 下 stats 不给峰值内存。Host 能读容器 cgroup 时用 `memory.peak`，否则用采样最大值。
  - Kubernetes：
    - 退出原因看 Pod `status.reason`（`Evicted`、`DeadlineExceeded`）和容器 `lastState.terminated.reason`（`OOMKilled`）。
    - 用量只在装了 metrics API 时有采样值。
  - E2B：退出看超时和 kill 状态，用量看 sandbox metrics（采样）。
- 数据来源核对（2026-12-12，对照官方文档和源码）：
  - Docker（Engine API 1.57 `ContainerStats`、moby `daemon/stats_unix.go`）：
    - `cpu_stats.cpu_usage.total_usage` 的单位是纳秒；cgroup v2 下由 `cpu.stat` 的 `usage_usec × 1000` 得到，是精确读数。
    - cgroup v2 下没有 `memory_stats.max_usage` 和 `failcnt`。峰值内存只能读容器 cgroup 的 `memory.peak`（Linux 5.19 起），Host 读不到时取采样的 `usage − stats.inactive_file` 最大值，标为采样。
    - OOM 看 `ContainerInspect` 的 `State.OOMKilled`，退出码看 `State.ExitCode`。
  - Kubernetes（Pod v1 API 参考、kubelet `active_deadline.go`、`eviction/helpers.go`）：
    - 驱逐：Pod `status.phase` 为 `Failed` 且 `status.reason` 为 `Evicted`。
    - 截止：`activeDeadlineSeconds` 到期时 kubelet 写 `status.reason = DeadlineExceeded`。
    - OOM：容器 `state.terminated.reason`（重启过的看 `lastState.terminated.reason`）为 `OOMKilled`，退出码 137。
    - 用量只能来自 metrics API（`metrics.k8s.io`），是采样值；没装就标为不可用。
  - E2B（E2B 文档 Sandbox metrics、lifecycle events API 与 webhooks）：
    - 修正上面的写法：退出原因不靠轮询超时状态，读生命周期事件 `GET /events/sandboxes/{id}` 里 killed 事件的 `eventData.kill_reason`：`request` 对应 `stopped`，`timeout` 对应 `deadline`，其余取值都对应 `provider_lost`，原值记为驱动信息。事件只保留 7 天，要在运行结束时读取。
    - 2026-12-13 实现前对照 E2B infra 源码复核（`sandboxtypes/states.go`、orchestrator `emitSandboxKilled`）：事件类型是 `sandbox.lifecycle.killed`，`kill_reason` 现有 `unknown`、`request`、`timeout`、`admin`、`orphaned`、`base_template_missing`、`team_deleted`、`guest_poweroff`、`ended_on_node`。上面列过的 `resume_failed`、`seal_failed` 已不存在。空值写成 `unknown`。
    - 用量：`GET /sandboxes/{id}/metrics` 每 5 秒一个样本（`cpuUsedPct`、`cpuCount`、`memUsed` 字节等），第一个样本出来前返回空数组。峰值内存和累计 CPU 时间都标为采样。
    - E2B 的 OOM 发生在微虚拟机内部，杀的是进程，不会结束 sandbox，所以 E2B 没有 `oom_killed` 这种退出。
- 可恢复范围的矩阵（实现时按真实能力核对）：

  | 驱动        | 文件                   | Agent 会话            | 运行中进程                                             |
  | ----------- | ---------------------- | --------------------- | ------------------------------------------------------ |
  | 本机 Docker | 保留的停止容器可取回   | 取决于 Agent 协议续跑 | 不保留                                                 |
  | Kubernetes  | `emptyDir` 随 Pod 丢失 | 取决于 Agent 协议续跑 | 不保留                                                 |
  | E2B         | pause 时保留           | 取决于 Agent 协议续跑 | 只有带内存的完整 pause 保留；仅文件系统的 pause 不保留 |

- 存储与展示：
  - 回执挂在运行的租约上，通过 sink 上报，并随运行记录保存。
  - 存储（2026-12-12 决定）：新建 Dexie 表 `sandboxRunReceipts`，按 `agentId` 和启动它的执行运行 id 记录。一个沙箱容器可能跨多个回合，和 `executionRuns` 不是一一对应，所以不写成运行事件。放置徽标、Agent 详情和运行详情都从这张表读。
  - 放置徽标 tooltip 和运行详情页显示回执，两种语言的 i18n 都要补。
- 测试：
  - 每个驱动的 fake 各覆盖 OOM、驱逐（K8s）、截止、空闲回收、用户停止五种退出。
  - 用量字段要么有值，要么明确标为不可用。

### C9 验收

- 双 owner、双 Host 共用一个 fake provider：derived 按份额公平准入，配额拒绝变成等待，显式份额成立。
- 真实环境：
  - 一台被 derived 任务占满的 Docker Host，人工启动最多等一份租约释放就能准入。
  - Docker、Kubernetes、E2B 都能在回执中看到 OOM 和驱逐原因。
  - 采集队列 P95、冷启动 P95、OOM 和驱逐率，交给 ADR-0259 的容量评估。

## 暂不做

- 跨 Host 共享租约。可选方案是 Kueue 管理 Plain Pods 加 `schedulingGates`，或在协作服务器上建租约表。回执显示 Host 之间长期容量偏斜时再评估。接 Kueue 之前，K8s 驱动要先把“排队（gated）”、“已调度”和“运行中”的时限分开。
- 抢占已运行的租约。
- GPU 维度。准入目前明确拒绝 GPU 档位。

## 默认值（2026-12-12 使用者确认）

实施时采用以下默认值，部署配置都可以覆盖：

- 排队截止时间：person 10 分钟，derived 60 分钟。
- 本机 Host 预留：1 核和 2 GiB 内存，或者总量的 10%，取较大者。
- 持久运行时的 `maxSessions` 默认值：4。
- 人工保留份额：每个成员保留一个最大档位。成员太小时不保留，只按顺序优先。

## 进度

- C1 容量账本：`ea3bc5113e`。
- C3 远程成员、C6 故障规则、C5 排队徽标：`f0a800081e`、`7c30ad1dd4`。
  - 等待事件沿用 `external-agent://placement`，以 `kind: "waiting"` 的放置表示，没有另设 `sandbox_capacity_wait` 事件。最终放置替换它；等待后没有启动时，路由层补发 `not_started`。
  - 移动端在智能体详情里显示同一徽标，明细直接写出，不用 tooltip。
- C2 本机驱动：
  - 预算 = `/info` 的 `NCPU`、`MemTotal` 减去 Host 预留，变量见 `deploy/compose/README.md`。预留的默认值另设上限：不超过总量的一半，避免 2 GiB 的容器虚拟机预算为零。
  - 临时容器在准入后、暂存 bundle 和探测镜像之前取租约，租约挂在注册表条目上，删除确认后才释放。
  - 持久运行时在创建或重新启动容器前取租约，不在 `prepare_local` 里取（那时还不知道运行时是否已在运行）。每个运行时按 runtime key 限制会话数，超出的会话排队，原因是 `sessions`。运行时停止后只保留磁盘份额，删除后全部释放，由每个运行时的轮询任务跟踪。
  - Host 重启后，`reap_orphans` 先为留下的持久运行时记账。
  - 提交：`e1187dbdce`。
- C4 来源与归属、人工保留份额：
  - 信任规则（2026-12-12 决定）：`origin` 与 `config` 并列随启动请求传入，Host 只接受自己发布的代码的声明。多用户 Host 上是 person-brain；单用户 Host 上任何调用方都接受。多用户 Host 上其他设备带 `origin` 一律拒绝（`placement_origin_client_supplied`）。在放置里写 `origin`、`owner` 的，任何调用方都拒绝。
  - Rust 侧 `ExecutionOrigin` 定义在 `spawn_authority`，账本的 `Origin` 由它转换而来。TS 侧 `types/execution/origin.ts` 取代 `SteerOrigin`，steer 队列和放置共用。
  - 保留份额默认取管理员允许档位的逐维最大值。本机用 `COGNIA_SANDBOX_RESERVED_SIZE_CLASS` 配置，远程成员用 `limits.reservedSizeClass` 配置，取值为档位 id 或 `none`。写了未知档位时拒绝，不会悄悄不保留。
  - 已接入的入口：
    - 桌面输入框发送（本机通道）：持人工标记，直到回合结束。
    - person-brain：它只为成员自己的消息启动智能体，所以都声明 `person`。
    - 只有本机 Host 接收 `origin`；连到远程 Host 的设备从不发送。
  - 后续接入的入口（2026-12-13，等另一会话的改动落地后接）：
    - Host 运行面：`external_agent_run_turn` 新增可选的 `origin`（`person` 或 `derived`），能力标记 `external_agent_run_turn_origin`。旧 Host 的请求 schema 是封闭的，客户端只对带标记的 Host 发送，其余按 derived 处理。运行服务（`RemoteRunRequest.origin`）在挂载前按配置 id 持有人工标记，运行结束或启动失败时释放，所以挂载、重连和崩溃重启的沙箱启动都按本人排队。只有单用户 Host 提供这个运行面（多用户 Host 整体拒绝），按上面的规则采信调用方。
    - 谁会声明 `person`：
      - 配对设备或连到远程 Host 的桌面上，本人从输入框发送（`localChatRunAuthorization`）。
      - IM：平台上本人发来的消息。Host 自己发起的群聊回合（Squad 结果回到群里）和崩溃恢复的重放是 derived。来源经 `RunAndCaptureOptions.executionOrigin` 和 PII 包装层传到 Host 回合。
    - Squad 运行：`buildSquadStartInput` 按入口判断。控制台的启动（本机或配对设备）、本人在聊天里的发送、从 issue 跟踪器发起的运行（`isNamedRunOrigin`）记 `person`；定时、bot、工作流、插件、IM 路由、重试和子运行都是 derived。来源随这一次启动传给 `runSquadLifecycle`，进入 `TeamRunContext.executionOrigin`，不写进冻结的 `executionConstraints`，所以从记录恢复的运行是 derived。
    - 团队成员：外部智能体成员在首次连接（`resolveTeammateExternalAgent`）和每个回合的放置与执行期间持有人工标记；走 Host 运行面的成员把来源交给 `runAndCapture`。
    - 仍按 derived 处理：分配给单个智能体的 issue 运行走调度器（`agent-task-adapter` → `startAgentTaskNow`），调度器的启动要等 ADR-0248 在任务层接入来源后才能区分。
  - 顺带修复 C3 的缺陷：桌面编辑 provider 时会丢掉 `maxCpuMillis` 等容量字段，现在原样保留。
- C7 `auto` 按账本选成员：
  - Rust：`SandboxDriverStatus::capacity()` 返回账本视图，本机驱动读本机账本，远程成员读自己的账本。`ProviderView.capacity` 随驱动状态下发，响应 schema 补了 `capacity` 和 `SandboxCapacityResources`。
  - TS：`startFitsNow` 按账本自己的准入规则判断：person 可以用到预算上限，derived 只能用到预算减保留份额。有可能排在前面的启动在等待时，一律算放不下（偏保守）。
  - `placeOnTarget` 用 catalog 的尺寸档给启动计价，来源取 person 持有。只有本机已知放不下、而默认远程已知放得下时，才改派到远程，原因是 `local-full`。都放不下或不知道时，仍在本机排队。显式指定的目标和只能在本机跑的任务不改派。
- C8a 本机 Docker 回执：
  - Rust：回执类型在 `cognia-external-agent` 的 `sandbox_receipt.rs`，经 sink 的 `sandbox_receipt` 发到 `external-agent://sandbox-receipt`。运行器注册表在进程退出后、删除容器前调用 `RunObserver`，所以还能读到 `State.OOMKilled`。
  - 等待：每次启动带一个等待记录，`take_lease` 把每段等待记进去（会话槽和运行时租约是同一次启动的两段）。远程 `provider_full` 的重试也记一段。回执取总时长，原因取最长的一段。
  - 启动方式：新建、加入运行中的运行时、重新启动已停止的运行时（新增 `resumed_runtime`：文件在，进程不在）、从快照恢复。准备耗时从请求进入 `spawn_sandboxed` 算起，含排队。
  - 用量：独占容器每 5 秒取一次 stats。cgroup v1 有 `max_usage` 时峰值内存是精确值，否则取 `usage − inactive_file` 的采样最大值；CPU 取最后一个样本的累计值，标为采样。不读 `memory.peak`：容器停止后 cgroup 已删除，运行在容器里或虚拟机后面的 Host 也读不到（ADR 第 7 条已同步改写）。持久运行时的会话共用容器，用量标为不可用（`shared_runtime`）。
  - 退出：`OOMKilled` 表示容器里有进程因内存被杀。独占容器在退出码非 0 时才算 `oom_killed`；共用运行时只在会话退出码为 137 或没有退出码时才算，避免把别的会话的 OOM 记到这个会话头上。
  - 本机驱动没有运行时限，也不会在会话进行中空闲回收（运行时只在没有会话时空闲退出），所以本机回执不会出现 `deadline` 和 `idle_reclaimed`。
  - TS：`lib/sandbox/run-receipt.ts` 解析（新 Host 带来的未知取值记为 `unknown`，不丢整份回执）。v278 新表 `sandboxRunReceipts` 最多保留 2,000 条。外部智能体管理器启动时开始记录（仅桌面，和退出订阅一致）。回合运行期间在智能体上持有自己的运行 id，放置事件到达时绑定运行，回执按这个运行入库。
  - 展示：放置徽标加上一次运行的结束方式、峰值内存和等待时长；运行详情列出该回合启动的所有沙箱的完整回执。
  - 顺带修复：`external-agent://workspace-publish` 一直没有登记到 companion 频道目录，配对客户端收不到。现在和回执频道一起登记。
  - 未覆盖：headless Host 和配对客户端不记录回执（管理器的事件订阅只在桌面上开）。
- C8b 远端会话与 Kubernetes 回执：
  - 远端会话走同一个回执：上限取档位的 CPU、内存、磁盘和实例时限，全部标为生效（provider 按档位创建实例，时限由 provider 执行）。启动方式：新建实例为 `new`，复用运行中的持久实例为 `warm_runtime`，重新启动已停止的为 `resumed_runtime`。文件：持久实例保留，临时实例发布后销毁，记为丢失。持久实例上的会话和本机共用运行时一样，用量标为 `shared_runtime`。
  - 回执读它启动时的实例，不读运行器句柄上的容器 id：远端会话的进程句柄不一定带实例 id。
  - 结束原因的优先级：provider 给出的结束原因 → OOM → 请求的停止 → provider 回答实例已不存在且没有退出码（`provider_lost`，`instance_gone`）→ `completed`。接口的默认实现改为报错（"不记录运行如何结束"），不再返回"实例不存在"，否则没实现的驱动会把每次运行都记成 `provider_lost`。
  - Kubernetes 结束原因（核对过 Pod v1 API）：`status.reason` 为 `Evicted` 记 `evicted`，为 `DeadlineExceeded` 记 `deadline`，附 `status.message`。被外部打断的 Pod（drain 的驱逐 API、污点、抢占）只带 `DisruptionTarget` 条件，同样记 `evicted`；其中 `DeletionByPodGC`（节点已不在）记 `provider_lost`。沙箱容器 `state`（重启过的看 `lastState`）的 `terminated.reason` 为 `OOMKilled` 记 OOM，并带退出码。
  - Kubernetes 用量：读 `metrics.k8s.io/v1beta1` 的 `PodMetrics`，取沙箱容器的内存（工作集）和 CPU 速率。速率按采样间隔折算成 CPU 时间，峰值内存和 CPU 都标为采样。metrics-server 还没采到这个 Pod 时（`NotFound` 带 Pod 名）继续采样；集群没有 metrics API 时（不带名字的 404）停止采样，回执写 `no_samples`。数量单位（`n`、`m`、`Ki`、`Mi`、指数写法等）由一个小解析函数处理。
  - 顺带整理：运行器条目除进程外持有的东西（会话槽或租约、回执观察者）合成一个 `RunnerAttachments`，调用处不再传两个位置参数。
  - 测试：fake provider 能按实例返回结束状态和用量；临时实例回执的上限、来源和采样，持久实例第二个会话的 `warm_runtime` 和驱逐原因；Kubernetes 的驱逐、截止、`DisruptionTarget`、OOM、数量解析、PodMetrics 解析，以及模拟 API server 上 metrics API 缺失、未采到、有数据三种情况。
  - 运维注意：读用量需要 `metrics.k8s.io` 上 `pods` 的 `get` 权限。没有这个权限（403）时停止采样，并记一条 warn 日志说明缺的权限，回执写 `no_samples`；API server 暂时不可用（5xx）时下次采样再试。
- C8c E2B 回执：
  - 客户端（`cognia-e2b`）新增 `sandbox_metrics`（`GET /sandboxes/{id}/metrics?start=`，沙箱不存在时返回 `None`）和 `sandbox_events`（`GET /events/sandboxes/{id}?types=&limit=&orderAsc=false`，新的在前，404 视为没有事件）。
  - 用量：每次采样只取最近 30 秒的窗口（不带 `start` 时 E2B 返回沙箱整个生命周期的降采样数据），用最新一条。`cpuUsedPct` 是所有核合计的百分比（envd 用 gopsutil `cpu.Percent(0, false)`），换算成 `cpuUsedPct × cpuCount × 10` 毫核；内存取 `memUsed`，不含页缓存。还没有样本（刚启动或已暂停）时继续采样，沙箱不存在时停止。
  - 结束：沙箱还在（running 或 paused）说明只是进程结束，不写 provider 原因。沙箱已不存在时读 killed 事件：事件是异步写入的，最多读 3 次，间隔 2 秒，都在回执 10 秒的读取上限内。`request` 记 `stopped`，`timeout` 记 `deadline`，其余（含以后新增的取值）记 `provider_lost`，原值写在 `kill_reason=…`。读不到事件就是 `provider_lost`（`instance_gone`）。
  - E2B 的 OOM 发生在微虚拟机里，只杀进程，不会结束沙箱，所以 E2B 回执不会出现 `oom_killed`（模块文档已写明）。
  - 测试：kill_reason 映射、样本换算、模拟 E2B 上的样本窗口和最新样本、延迟写入的 killed 事件（两次空读后读到）、没有事件的消失沙箱。
- C9 验收（fake 部分）：
  - 测试 `two_hosts_and_two_owners_share_one_provider_by_share_then_quota`：两个 Host（部署 id 不同，互不清理对方的实例）共用一个 fake provider。provider 配额 2 个实例，两个 Host 各配了 2 个份额，合计超出配额（ADR 第 6 条的配错情形）。
  - 显式份额：Host A 的 owner X 占满自己的 2 份额后，后续启动在 A 自己的账本上排队，不去占 B 的份额；A 向 provider 只申请过 2 次。
  - 按份额公平：X 的第 3 个启动先到，Y 的第 1 个后到；Y 当前持有 0，排到第 1 位，X 排第 2 位。X 的一个会话结束后，Y 先拿到份额和 provider 的空位。
  - 配额拒绝变成等待：B 的份额是空的但 provider 已满，B 的启动显示 `provider_full` 等待，A 的会话陆续结束后按退避重试成功，不报故障。
  - fake provider 新增全账户配额（`quota`），不区分是哪个 Host 申请的；测试工具新增按 Host 配置部署 id、按智能体结束会话。
  - 连跑 6 次结果一致（暂停时间，确定性）。
- 待做：
  - C4 剩余入口：已接入（见上面 C4 的"后续接入的入口"）。分配给单个智能体的 issue 运行走调度器，等 ADR-0248 的任务层来源。
  - C9 真实环境：被 derived 占满的 Docker Host 上人工启动的等待；Docker、Kubernetes、E2B 回执里的 OOM 和驱逐原因；队列 P95、冷启动 P95、OOM 和驱逐率交给 ADR-0259。需要真实集群和 E2B 账号。
