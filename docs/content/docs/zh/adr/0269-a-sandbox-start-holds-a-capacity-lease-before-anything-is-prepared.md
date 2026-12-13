---
title: "0269 — 沙箱启动在准备任何东西之前先持有容量租约"
description: "现在决定沙箱能否启动的是几个计数器，它们不知道 CPU、内存和磁盘。启动要到真正创建实例时才发现 provider 已满，这时报的是 fault，可能退回到没有沙箱的执行路径。本 ADR 给每个 provider 成员一本容量账本。启动在解析镜像、准备 bundle 或创建实例之前，先按准入档位拿到租约。账本满了就进入可见、可取消的队列等待。只有确认运行时已经消失，才释放租约。人工启动有保留份额并且优先（ADR-0248），自动派生的启动按归属公平分享其余容量。容量不足永远不会触发退回。每次运行生成一份回执，写明生效上限、等待、峰值用量、退出原因和哪些状态还能恢复。"
---

# ADR 0269 — 沙箱启动在准备任何东西之前先持有容量租约

**状态：** 已接受，已实现（2026-12-13）：计划切片 C1–C8 及 C9 的 fake provider 部分；真实环境验收（C9）尚未进行。
**日期：** 2026-12-12

**相关：**
- [ADR-0182](./0182-a-project-names-the-image-it-runs-in) 和 [ADR-0183](./0183-the-agent-is-brought-to-the-image)：档位、准入和 Agent bundle。准入后的档位就是租约的请求量。
- [ADR-0221](./0221-a-remote-sandbox-is-a-provider-behind-the-same-seam)：provider 成员、`auto` 放置和故障规则。本 ADR 改变了“provider 已满”对这两者的含义。
- [ADR-0248](./0248-a-person-is-never-queued-behind-automated-work)：person/derived 来源、保留许可和两档队列。账本是该 ADR 下的又一个限流器。
- [ADR-0244](./0244-a-remote-run-has-stopped-only-when-its-worker-says-so)：停止证明。租约按同样的证明释放，删除请求本身不算。
- [ADR-0253](./0253-a-members-standing-reaches-the-host-and-every-partition-effect-answers-to-it)：运行所属的 partition，也就是公平分享的单位。
- [ADR-0259](./0259-a-journey-is-judged-by-its-field-slo-and-capacity-by-an-open-arrival-rate)：容量按实测到达率核定，本 ADR 的回执是它的输入。

**依据：** `docs/evidence/2026-12-11-container-scheduling-resource-agent-gap-audit.md` 的 F2、F7，以及对抗复审给出的顺序。该顺序分三步。第一步是生命周期修复（F3、F8–F14：`9a0298e178`、`d2ef7af72c`）。第二步是有效资源（F4、F6：`fd73310a86`、`05ae75593d`、`88232cd8d0`）。第三步才是容量。前两步已经落地，本 ADR 是第三步。下文代码事实读自 `dev` 的 `9ffad9506b`。

## 背景

### 三层准入，都不看资源

沙箱启动要过三道关，每道关数的东西都不一样：

- **任务层。** 执行 broker（`lib/execution/broker.ts`）是 AI 轮次上的加权信号量。调度器（`lib/scheduler/concurrency-limit.ts`）限制并发执行数。持久 Agent Team 调度器（`packages/agent-orchestration/src/fair-scheduler.ts`）按优先级和老化限制派发。它们都不知道一次启动需要什么镜像、CPU、内存或磁盘。
- **Provider 选择。** `chooseSandboxTarget`（`lib/sandbox/sandbox-target.ts`）在本机驱动满足 spec 的最低隔离档位时选本机，否则在默认远程 provider 满足时选它。它只看可达性和档位，不看 Host 已经下发的 `ProviderView.usage`。
- **驱动。** 远程成员先比较 `instances.len() >= max_concurrent`，再在 `CAPACITY_WAIT` 内等待信号量许可（`crates/cognia-sandbox-pool/src/docker/remote_prep.rs` 的 `remote_slot`）。本机 Docker 驱动允许四个并行准备，并把档位套到每个容器上，但不按 Host 的实际资源跨容器记账。

### 问题

- **失败太晚。** 任务层的每道关都可能放行一次启动。它拉完镜像、准备完 bundle，才发现 provider 已满。`sandbox_provider_capacity` 是 fault。按 ADR-0221 的故障规则，单租户且隔离不是强制的 Host 会改走既有的、无沙箱的路径。provider 一忙，代码运行的位置就悄悄变了。
- **数的是个数，不是资源。** `maxConcurrent` 数的是本 Host 进程跟踪的实例。持久运行时可以服务多个 session，一个实例能挂任意多个 Agent。两个 Host 配到同一个 provider，都以为自己独占全部容量。
- **没给人留位置。** 自动化可以占满所有实例。ADR-0248 在任务层每个限流器里保留了一个许可，但驱动自己的上限不区分来源，人工的交互启动仍可能是失败的那一个。
- **没有核定容量的依据。** 放置回执写了档位，F4 之后还写明根盘上限是否生效。没有回执记录启动等了多久、实际用了多少内存和 CPU，也没有记录退出原因（OOM、驱逐、截止、空闲回收、停止）和哪些状态还在。
- **各后端保留的东西不同。** 远程 Kubernetes 把工作区放在 `emptyDir` 里，E2B 会暂停，Docker 会留下停止的容器，Agent 协议会续跑 session。它们保留的状态各不相同，没有回执说明是哪些。

### 成熟调度器的做法

- **Kubernetes** 按 *requests* 放置、按 *limits* 约束，每个 namespace 有 `ResourceQuota`（[资源管理](https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/)、[配额](https://kubernetes.io/docs/concepts/policy/resource-quotas/)）。
- **Kueue** 在工作负载启动前预留配额，未准入的工作负载带着原因排队，队列按用量公平排序（[准入](https://kueue.sigs.k8s.io/docs/concepts/admission/)、[准入公平分享](https://kueue.sigs.k8s.io/docs/concepts/admission_fair_sharing/)）。Plain Pod 可以用 `schedulingGates` 挂住，直到准入（[Plain Pods](https://kueue.sigs.k8s.io/docs/tasks/run/plain_pods/)）。
- **Modal** 报告 sandbox 的 CPU 和内存请求值与上限、实测用量和退出原因，并把空闲时限和最长时限分开（[资源](https://modal.com/docs/guide/sandbox-resources)、[生命周期](https://modal.com/docs/guide/sandboxes)）。

## 决定

### 1. 每个 provider 成员一本容量账本

Host 的 provider 集合（`ProviderSet`，包括本机驱动）里每个成员一本账本。账本记录每个维度的**预算**和记在预算上的**租约**。

- **维度：** CPU 毫核、内存 MiB、临时盘 MiB、工作区卷 MiB、实例数、每个持久运行时的 session 数。前四个是档位已有的字段（`cpu_millis`、`memory_mib`、`ephemeral_storage_mib`、`volume_mib`），后两个是计数。
- **本机驱动预算：** 从 daemon 读取（`/info` 的 `NCPU` 和 `MemTotal`），扣掉 Host 预留，部署配置可以覆盖。磁盘只在驱动真正约束时记账（F4 的 `StorageQuota::Enforced`），否则该维度报告为“不记账”，而不是“有空余”。
- **远程预算：** 成员的配置上限，在 `maxConcurrent` 之外新增可选的 CPU、内存和存储总量。provider 自己的配额拒绝（Kubernetes 的 `exceeded quota` 403、E2B 的并发上限）把对应维度标为已满，不算 fault。
- **Session：** 持久运行时新增 `maxSessions`。加入运行时是在它上面拿一份 session 租约，不再新增实例租约。

账本取代 `remote_slot` 里的计数检查和信号量，也给本机驱动补上缺少的跨容器预算。准备节流（四个并行准备）保留为单独的短时限制。

### 2. 准备任何东西之前先拿租约

池子接受一次已放置的 spawn 时就拿租约，也就是在解析镜像、暂存 bundle 或创建实例**之前**。租约的请求量是准入后的档位。租约 ID 是放置的操作 ID，同一次启动重试会拿到同一份租约，不会重复记账。在真正运行前就结束的启动（拒绝、取消、准备失败）立即释放租约。

只有确认运行时**已经消失**，才释放租约。证明标准与 ADR-0244 和 F12 相同。例如：

- 删除 Kubernetes Pod 后观察到它终止；
- Docker 删除容器的调用已经返回；
- E2B API 报告 sandbox 已被 kill。

只发出了删除请求的，继续持有租约。Host 重启后接管的实例，在重启它之前先拿租约，与 `remote_slot` 现在对已跟踪实例的做法一致。

### 3. 账本满了就可见地、可取消地等待，绝不退回

请求放不下时，启动在成员的队列里**等待**。它报告 `waiting_for_capacity`，写明成员、放不下的维度和队列位置。等待可以通过正常的停止路径取消，停止不占许可（ADR-0248 规则 1）。超过排队截止时间后，以 `sandbox_capacity_timeout` 拒绝。这是 refusal，不是 fault。

容量从故障规则里移除。`sandbox_provider_capacity` 不再作为 fault 存在，满额的 provider 永远不会把 Agent 送到无沙箱路径。只有基础设施故障还沿用 ADR-0221 的退回行为：daemon 不可达，或者与配额无关的 provider API 错误。

### 4. 人工有保留份额并且优先

放置带上启动的 ADR-0248 来源（`person` 或 `derived`）。准入这项工作的入口负责设定，Host 在写入准入决定时一并写入，客户端无法自称。没有来源的放置按 `derived` 处理。ADR-0248 仍是提议状态，来源还没有进入任务层限流器。沙箱入口先设定它，取值与 steer 队列相同（`types/execution/origin.ts`）。

- **谁可以声明来源（2026-12-12 决定）。** 入口运行在客户端：桌面渲染进程、多用户 Host 上每人一个的 person-brain、Host 自己的 brain。准入只知道调用方，同一个 person-brain 既跑本人的聊天也跑本人的自动化，所以来源随启动请求一起传（与 `config` 并列的 `origin`），Host 只接受它自己发布的代码的声明：多用户 Host 上是 person-brain；单用户 Host 上任何调用方都接受，因为唯一的那个人只会调整自己工作的先后。多用户 Host 上的设备声明来源会被拒绝（`placement_origin_client_supplied`），在放置里写来源或归属者的也一律拒绝。来源由 Host 写入，有准入时归属者是被准入的那个人。

- **回合和团队运行同样带来源。** Host 运行面上的回合（`external_agent_run_turn`：配对设备的输入框、IM 回复、团队成员）在提示词旁声明来源，运行服务在运行结束前把这个智能体按本人持有，挂载或重启时的启动都算本人的。只有单用户 Host 提供这个运行面，所以按上面的规则采信调用方。Squad 运行的来源取自本人点名它的入口（控制台的启动、本人在聊天里的发送、从 issue 跟踪器发起的运行），每个成员的启动都继承它。来源跟着这一次启动走，不进运行冻结的权限，所以重试和恢复都是 derived。

- **保留份额。** 每本账本为一次人工启动保留容量，按该成员允许的最大档位计算，可以按成员配置。derived 启动拿不到这部分。成员太小、留不出这份容量时就不保留，只按顺序优先。ADR-0248 规则 3 对上限为 1 的限流器也是这样处理。
- **顺序。** 排队中的人工启动先于任何排队中的 derived 启动准入。
- **derived 之间的公平。** derived 启动按归属者当前在账本上的占用份额排序，低的先准入，同份额按到达顺序。归属者是 ADR-0253 的 partition：多用户 Host 上是成员，个人 Host 上就是本人。只有一个归属者时就是 FIFO。

准入从不抢占正在运行的租约。人工启动最多等到一份合适大小的租约被释放。

### 5. `auto` 可以选另一个已授权的成员，显式指定的成员不变

`chooseSandboxTarget` 读取每个成员的账本视图。`auto` 下的候选仍是 ADR-0221 已经允许的两个：本机驱动和默认远程 provider，各自都要满足 spec 的最低隔离档位。两个都合格时，优先选现在就放得下的那个。都放不下时，在 ADR-0221 原本会选的成员上排队。项目显式指定成员（`local` 或 `provider`）时，始终在那个成员上排队。不会为了少等一会儿，把启动换到更低档位的成员，或者换到 `auto` 本来就不能用的成员。

“现在就放得下”用的是账本自己的准入规则，读的是成员的 `capacity` 视图（`lib/sandbox/sandbox-target.ts` 的 `startFitsNow`）。请求量是 spec 尺寸档的一个实例，按 catalog 计价，所在的档由这次启动的 person 持有决定。判断偏保守：只要有可能排在它前面的启动正在等待，就算放不下。没有报告账本的成员（预算读不到，或是旧版 Host）不算放得下，因此不会因为有空间而被优先选中。

### 6. 多个 Host 共用一个 provider：先用显式份额

账本属于持有它的那个 Host。多个 Host 共用一个 provider 时，每个 Host 配置的上限就是**它的份额**。运维要让各份额加起来不超过 provider 的总量。加错了，provider 的配额拒绝（决定 1）会把它变成等待，而不是迟到的 fault。

跨 Host 共享的租约存储暂缓。候选方案是 Kueue 管理带 scheduling gate 的 Plain Pod，或在协作服务器上建租约表。等决定 7 的回执显示 Host 之间长期容量偏斜再做。要先接 Kueue，Kubernetes 驱动得把“排队（gated）”、“已调度”和“运行中”的时限分开。目前 `wait_ready` 把 Pending 的 Pod 计入启动时限，超时就删除。

### 7. 每次运行一份回执，写明拿到了什么、发生了什么

每次沙箱运行结束时，在租约上生成一份回执，经事件 sink 上报。一个沙箱会跨过启动它的回合继续运行，所以回执存在单独的表里，按智能体和启动沙箱的那个回合的运行记录，不作为运行的事件：

- **生效上限**，按维度：请求值、实际应用值、驱动是否强制。这是把 F4 的磁盘回执形状推广到所有维度。
- **等待：** 排队时长、等待的维度、来源档。
- **启动：** 冷启动还是温启动（新实例、加入运行中的持久运行时、重新启动已停止的持久运行时、从快照恢复），以及准备耗时。
- **用量：** 驱动能读到时，记录峰值内存和累计 CPU 时间。Docker 的 stats API 给出累计 CPU（`cpu_usage.total_usage`）。cgroup v1 上它给出 cgroup 自己记录的峰值（`max_usage`），是精确读数。cgroup v2 上它不给峰值，峰值内存取采样到的最高用量减去可回收的页缓存，并标注为采样值。不读容器 cgroup 的 `memory.peak`：容器停止后 cgroup 就没了，而运行在容器里或虚拟机后面的 Host 根本读不到。持久运行时上的会话和其他会话共用容器，用量标为不可用。Kubernetes（装了 metrics API 时）和 E2B（它的 sandbox metrics）只有采样值，同样标注。其余情况标为不可用。
- **退出原因：** `completed`、`stopped`、`oom_killed`、`evicted`、`deadline`、`idle_reclaimed`、`provider_lost` 之一，附带驱动的原始信息。provider 自己给出的结束原因（Kubernetes 的驱逐或 `activeDeadlineSeconds` 到期，E2B 的 `kill_reason`）优先于进程的退出。provider 回答沙箱已不存在时记为 `provider_lost`。驱动没有记录运行如何结束时，不写原因。
- **还剩什么：** 文件、Agent 会话、运行中的进程能否恢复，按驱动的真实能力填写。依据是 Docker 停止的容器、E2B 暂停、Kubernetes `emptyDir`（随 Pod 丢失）和协议续跑。

## 后果

- provider 忙的时候，启动会带着原因等待，不再在准备之后失败，也不再把 Agent 挪到无沙箱路径。原本依赖容量退回的单租户 Host 现在会等待，截止时间保证等待是有限的。
- 每个成员上 derived 的吞吐会少掉保留份额。
- 每个驱动都必须报告确认删除。做不到的（比如节点不可达的 Kubernetes）会一直持有租约，直到能确认。这是安全的方向：容量只会显得比实际小，不会显得比实际大。
- 回执给 ADR-0259 提供排队时间、峰值用量、OOM 和驱逐率，用于核定预算和决定是否引入集群级队列。

## 验证

- **账本性质测试：**
  - 任何已准入的集合在任何维度上都不超预算。
  - 取消或失败的启动必定释放租约。
  - 重试的操作 ID 只记一次账。
  - derived 永远拿不到保留份额。
  - 人工启动先于所有排队中的 derived 启动准入。
- **两个归属者、两个 Host 共用一个 fake provider：** derived 按份额公平排序，provider 配额拒绝变成等待，显式份额成立。
- **故障规则测试：** 满额成员永远不产生退回放置；不可达成员仍按 ADR-0221 处理。
- **只在确认删除时释放：** Pod 仍在终止的 Kubernetes 删除继续持有租约（F12 的 fake）。
- **真实环境：**
  - 被 derived 启动占满的 Docker Host，人工启动最多等一份租约释放就能准入。
  - Docker、Kubernetes 和 E2B 的回执里都能看到 OOM 和驱逐原因。

## 实施

计划：`docs/plans/2026-12-12-sandbox-capacity-leases.md`。
