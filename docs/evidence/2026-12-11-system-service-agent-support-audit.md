# Evidence ledger: Cognia 系统服务与 Agent 支持审计

- Status: verifying
- Lane: deep
- Created: 2026-12-11
- Updated: 2026-12-11
- Related: [ADR-0224 常驻 Host](../content/docs/en/adr/0224-an-always-on-host-is-a-peer-the-user-brings.md) · [常驻 Host 与云桌面旧审计](2026-11-17-cloud-desktop-and-always-on-host-gap-audit.md) · [外部 Agent SDK 旧审计](2026-12-01-external-agent-sdk-support-audit.md) · [移动端环境审计](2026-12-10-mobile-agent-environment-gap-audit.md)

<!--
Edit by hand; keep the table shapes, because `ledger.mjs check` parses them.
Status: exploring | building | verifying | closed
Lane:   standard | deep
IDs are unique across the whole file. Depends-on / Risk / From cells take
comma-separated IDs. Use "-" for an empty cell.
-->

## Original request

> 帮我分析一下现在的系统服务相关的缺口，看看对各种agent的支持情况，看看差什么功能，或者存在什么问题，并且对照业内的优秀实践

## Knowledge

| ID  | Statement                                                                                            | State    | Basis                                                                                       | Depends on |
| --- | ---------------------------------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------- | ---------- |
| G1  | 查清常驻服务和系统唤醒能交付哪些 Agent 场景，定位差距，并用业内官方实践排序。                        | Agreed   | 2026-12-11 用户请求。                                                                       | -          |
| C1  | 工作树包含并行修改。本轮写入审计台账。                                                               | Observed | 2026-12-11 本地 dev 检出 f2687d4ce693 及当时工作树，含 Host feature manifest 变更。         | -          |
| O1  | Host 安装器覆盖 macOS、Linux，桌面 OS 调度是唤起应用，T2 则另有工作区环境和镜像条件。                | Verified | V1、V2，2026-12-11 源码、服务 crate 和定时任务测试。                                        | -          |
| O2  | 外部 Agent 目录有 41 个运行时、44 个预设，配置的协议、系统二进制、版本认证和实际可运行条件各自独立。 | Verified | V2，2026-12-11 生成校验与统计，另核对 Host 探测和实际调度调用。                             | -          |
| O3  | 外部 Agent 定时执行入口没有把 AbortSignal 交给底层 Agent。                                           | Verified | V3，2026-12-11 从实际源码抽取执行器做隔离探针，另核对调度器及 manager 调用。                | -          |
| O4  | 配对外部回合已有心跳、有限重传、缺帧失败和用量回执。本回合终态仍依赖运行进程和事件通道。             | Verified | V3，2026-12-11 核对 Host、RPC 和客户端。测试为进程内范围。                                  | -          |
| O5  | 在线备份的写入静默统计依附于 HTTP 请求，已建立的 WebRTC 数据通道进入另一条分派路径。                 | Observed | 2026-12-11 跟踪备份、middleware、WebRTC 与公共 RPC 入口。检查点是否不一致见 V4。            | -          |
| O6  | Oh My Pi 目录支持区间与测试断言不一致，另有 Files library manifest 数量断言失败。                    | Verified | V6，2026-12-11 Jest 和 git status。                                                         | -          |
| H1  | 安装后的实际可执行性取决于不同于进程就绪和目录收录的条件。                                           | Verified | O1、O2。系统服务账号、工作区环境、Agent 安装、登录和授权均有单独的路径。                    | O1, O2     |
| H2  | 服务重启保障与 Agent 回合可恢复性之间存在缺口。                                                      | Verified | O3、O4。分支中已有进程监督与部分持久化对象，当前配对外部回合缺按 runId 的持久终态读取路径。 | O3, O4     |
| Q1  | 各目标机在冷启动、登出、运行中重启下的真实表现如何？                                                 | Open     | 2026-12-11 只有本机隔离测试和源码，见 V4。                                                  | -          |
| C2  | 对抗性复审在当前会话自行完成。                                                                       | Observed | 2026-12-11 用户要求不调用外部 Agent。本轮使用源码、测试与本地无副作用夹具。                 | -          |
| O7  | 调度外部 Agent 的正常新记录在授权入口返回 run_not_found。                                            | Verified | V7 使用真实调度数据库写入、执行器、manager 和授权解析。                                     | -          |
| O8  | 配对外部回合对客户端报告失败或取消，同一请求创建的 Host 执行行却记为 completed。                     | Verified | V8 在真实服务和持久化写入路径上复现两种终态。                                               | O4         |
| O9  | 旧执行器未返回时，新一次手动触发可以在取消后立即继续。                                               | Verified | V9 对真实调度器做顺序探针，旧执行器保持阻塞。                                               | O3         |
| O10 | 配对外部回合可活跃于远端运行表，Brain 上报用于升级的 broker 运行数却为零。                           | Verified | V8，复现计数遗漏，实际升级还需 V4。                                                         | O4         |
| O11 | Headless 持久化显式排除 scheduledTaskRuns。                                                          | Verified | V10，源码路径和默认账户快照测试。                                                           | -          |
| O12 | 硬退出后未正常释放的外部配置版本租约缺启动对账。                                                     | Observed | 版本 lease 保存于 IndexedDB，GC 排除所有非空 lease，启动注册和释放调用的源码检索。          | O4         |
| C3  | 第二轮补用三个当前会话内的独立审查分工。                                                             | Observed | 用户明确询问 subagent。审查均只读本地，没有外部 Agent、模型服务或 CLI 审查。                | -          |
| O13 | 配对回合的 active map 在首次异步准入结束后才写入，并发同一 runId 可启动两个调用。                    | Verified | V11 受控本地探针。                                                                          | O4         |
| O14 | manager 初始化失败时，已经入库的配置版本租约缺异常释放。                                             | Verified | V12 使用真实准入与配置表，只替换 readiness 和 manager 初始化。                              | O12        |
| O15 | 配对回合启动收据丢失或控制链中断时，设置为 fallback 的自动委派可以向内置链再发起一轮。               | Observed | 远端客户端提交、控制丢失和聊天 fallback 的源码追踪。                                        | O4         |
| O16 | 两个调度实例共用账户库时，手动触发可绕开任务的 overlapPolicy。                                       | Verified | V13，使用真实调度实例、同一个内存 IndexedDB、旧执行器阻塞。                                 | O9         |
| O17 | 原生回合停止的控制句柄未接入配对 Composer，停止经现有 native session 链或通用 fallback。             | Observed | Composer 未传 signal，Stop 未按配对 runId 发控制；检查原始 Host 绑定和无 session 的情况。   | O4         |
| O18 | Compose 自动升级的最后激活栅栏没有保留初始 brain_unavailable 判定。                                  | Observed | 前置 gate、Compose activate gate 与 idle.rs 的 disconnected 语义核对；实际切换留给 V4。     | O10        |

## Problem frame

以常驻 Host 和桌面 OS 唤醒为入口，查清在指定 OS、工作区环境和账号下，Agent 能否发现、启动、执行和取消，出错后能否找回原任务。G1 的交付是当前支持矩阵、风险排序和验收项。历史专项审计用于定位，本轮结论以当前源码和测试为准。实际可生产运行的范围受 Q1 约束。

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                                               |
| ------------ | ------ | ------------------------------------------------------------------------- |
| scale        | high   | 41 个目录运行时、四种主要执行位置、多个任务入口，另有可配置协议。         |
| technical    | high   | 进程和沙箱、协议握手、Host 写入及运行生命周期有独立的所有者。             |
| coupling     | high   | 安装和更新影响 Rust 与 Node，Agent 可执行性还要经过调度、权限和远程投影。 |
| requirement  | medium | 本轮明确为分析，Windows/HA 是否进入发布范围仍是后续产品决策。             |
| verification | high   | 单测能证实配置和边界，重启、真正的桌面登录与供应商授权需要目标环境。      |
| risk         | high   | 取消、维护静默和重启中的任务终态会影响工作区改动、外部副作用和费用。      |

## Risks

| ID  | Risk (impact)                                      | Severity | Source                       | Claim                                                   | Refuted by                                                    |
| --- | -------------------------------------------------- | -------- | ---------------------------- | ------------------------------------------------------- | ------------------------------------------------------------- |
| R1  | 安装或重启后服务表面在线，关键路径不可用。         | high     | 服务安装和生命周期。         | 进程、就绪和降级状态可区分。                            | 服务启动成功后设备可见，目标 Agent 仍不能执行且没有明确原因。 |
| R2  | Agent 在桌面可用而在服务账户或沙箱中无法执行。     | high     | 环境、隔离、凭据与协议差异。 | 提交前能解释该 Agent、该 Host、该工作区的前置条件。     | 开始执行后才发现缺二进制、未登录或无隔离能力。                |
| R3  | 取消、断线或重启后，执行器和用户看到的状态不一致。 | high     | 持久化与进程边界。           | 原 runId 能查回状态，取消回执能区分已请求与底层已停止。 | 原回合无可查终态，或取消后进程仍继续写。                      |
| R4  | 在线备份期间存在未纳入静默栅栏的写入口。           | high     | HTTP/WebRTC 路由交界。       | 要求静默的写入由同一权威入口拒绝或计数。                | 新写入走另一入口，或已发出的长任务未在约定检查点停下。        |

## Verification obligations

| ID  | Risk           | Method                                                                    | Independence | Evidence                                                                                                                | Coverage                                                      | Status  |
| --- | -------------- | ------------------------------------------------------------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ------- |
| V1  | R1             | 核对 OS 定义及状态，并运行服务 crate。                                    | tool         | cargo test --locked -p cognia-host-service --lib，56 通过。                                                             | 安装计划、配置渲染、回滚、状态绑定与本地 socket；无系统安装。 | passed  |
| V2  | R2             | 统计目录、运行发布 gate，追踪 Host 探针和调度入口。                       | tool         | pnpm audit:external-agent-runtimes 通过，41 runtime、44 preset、0 unpinned waiver。                                     | 目录完整性、平台和安装策略；无供应商会话认证。                | passed  |
| V3  | R3             | 跟踪当前运行与终态，执行聚焦 Jest 与取消探针。                            | tool         | 远端 service、execute 和 3 个 scheduler 套件通过。另跑外部调度执行器 11 项全通过。取消探针复现 F1。                     | 取消边界与进程内事件逻辑；重启行为留给 V4。                   | passed  |
| V4  | R1, R2, R3, R4 | 在目标 Host 环境完成冷启动、维护静默、真凭据和故障注入矩阵。              | real-env     | 现场是 macOS 开发工作树，未安装受测服务，也没有本轮独立的 Linux 或生产凭据验收。                                        | 系统注销/重启和真实 Agent 的副作用停机范围。                  | blocked |
| V5  | R1, R2, R3     | 对照官方文档并核对对应的本仓实现。                                        | self         | 见「业内实践」。均核对原始规范或产品文档。                                                                              | 检查能力准入、主机就绪和运行状态模型。                        | passed  |
| V6  | R1, R2         | 运行 manifest 和 Agent 安装目录断言。                                     | tool         | 合并运行 8 套件，6 通过，2 失败。358 项中 356 通过、2 失败。                                                            | F7 两处契约/测试漂移。                                        | failed  |
| V7  | R2             | 用生产执行器和 manager 查询一条刚写入的调度记录。                         | tool         | 内存 IndexedDB 中 scheduledTaskRuns 有记录而 executionRuns 无同 ID；真实 executeExternalAgentTask 返回 run_not_found。  | 任务启动前的授权链、隔离环境；未启动实际 Agent。              | passed  |
| V8  | R1, R3         | 执行配对回合并比较终态、Host 执行行和 activeRuns 计数。                   | tool         | 本地 adapter 夹具分别产生 failed、cancelled；真实服务写入的行均为 completed；活动回合数 1 时 broker countRunning 为 0。 | 终态和计数交界；不触发备份或系统升级。                        | passed  |
| V9  | R3             | 用真实调度器取消一条未停止的本地执行，然后重新触发。                      | tool         | 首条处于 cancelled，夹具仍阻塞；第二条已 completed。                                                                    | 手动取消后再运行，真实 provider 进程停机另验。                | passed  |
| V10 | R1, R2, R3     | 重跑调度器、执行器、远端回合、两套授权及 CLI 数据库套件。                 | tool         | pnpm test --runInBand，6 套件 562 项通过。检查两条 headless 存储路径均显式排除 scheduledTaskRuns。                      | 既有测试及其 mock 边界。                                      | passed  |
| V11 | R3             | 对同一 runId 的直接 Host 服务入口并行提交两个本地夹具，控制准入结束时机。 | tool         | 两个启动均返回 started；两个调用进入，active map 只有一条，任一先结束后 active map 变空。                               | 局部运行身份和释放竞态。RPC 幂等键复用的传输重试另有防护。    | passed  |
| V12 | R3             | 通过真实准入和版本存储，令 manager 初始化在 mount 前失败。                | tool         | Host 服务抛出错误，活动回合为零，revision 的 leaseRuns 仍包含该 run ID。                                                | 预启动异常清理，无外部 Agent。                                | passed  |
| V13 | R3             | 两个真实调度实例共享一个数据库，分别手动触发禁止重叠的同一任务。          | tool         | 第一个执行器未完成，第二条已完成。                                                                                      | 证明两实例的准入，浏览器分标签页场景待真机。                  | passed  |
| V14 | R1, R2, R3, R4 | 三个会话内 reviewer 分别找调度、配对回合和常驻维护的反例。                | subagent     | 三组独立源码追踪；主会话重新核对 A7–A12 对应路径并运行 V11–V13。                                                        | 分工源码复核与本地探针，不跑生产 Host、Agent 或跨模型。       | passed  |

## Decisions

| ID  | Date       | Decision                                                                                   | Action   | Based on        | Reversal trigger                                                                         |
| --- | ---------- | ------------------------------------------------------------------------------------------ | -------- | --------------- | ---------------------------------------------------------------------------------------- |
| D1  | 2026-12-11 | 对各入口沿实际调用路径取证，从 OS 生命周期到 Agent 执行和状态回执。                        | diagnose | G1, C1          | 找到另一个产品中名为「系统服务」且用户指定的主要入口。                                   |
| D2  | 2026-12-11 | 将取消和持续状态列为第一批，安装就绪与矩阵并行。                                           | diagnose | O1, O2, O3, O4  | 下游存在已生效的停止信号或按同一 runId 持久化的查询证据。                                |
| D3  | 2026-12-11 | 维护静默先在隔离 Host 做验证，再决定栅栏范围。                                             | spike    | O5              | 公共分派或备份已有跨传输和长任务的静默协调。                                             |
| D4  | 2026-12-11 | 将调度执行记录和外部授权身份的接线故障置于取消修复之前。终态一致性与活动计数同时列入首批。 | diagnose | O7, O8, O9, O10 | 新证据显示正常入口已在 dispatch 前建立对应授权行、持久化相同终态并在升级活动计数内登记。 |

## Residual risks

| ID  | Residual                                                 | From       | Why still open                                                                     | Next action                                                      | Status |
| --- | -------------------------------------------------------- | ---------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ------ |
| X1  | macOS LaunchDaemon、Linux systemd 与 T2 真实运行范围。   | V4         | 未安装、登出、重启、切网或使用供应商登录。                                         | 在隔离主机上做完整矩阵，保存发布版本、运行身份和工作区环境。     | open   |
| X2  | 在线备份期间持久化检查点是否出现业务不一致。             | R4, V4     | 源码可见入口差异，未运行带数据的备份并恢复。                                       | 用无副作用夹具验证统一拒绝或等待，再读回恢复现场。               | open   |
| X3  | Oh My Pi 合法版本范围及 Files library 断言应该如何更新。 | V6         | 测试和当前实现冲突，Files library 的源文件和测试有并行修改。                       | 用已认证二进制及已发布协议契约分别核对期望。                     | open   |
| X4  | 运行中升级的实际处置以及外部配置版本的硬退出后清理。     | R1, R3, V4 | 复现运行计数遗漏，租约缺启动清理有源码证据。其他 idle 分量和真实退出时机尚待验证。 | 用隔离服务验证升级前、准备中、切换前的请求和硬退出后的租约回收。 | open   |

## Outcome

| ID  | Signal                                              | How / when measured                                 | Result                                             | Status  |
| --- | --------------------------------------------------- | --------------------------------------------------- | -------------------------------------------------- | ------- |
| M1  | 交付当前支持矩阵、证据与差距优先级。                | 2026-12-11 审计完成后复核代码引用、测试和官方来源。 | 已列出可用入口、已复现问题、源码缺口和待验证条件。 | met     |
| M2  | 指定的 Agent 可以端到端完成无人值守任务并查回结果。 | 发布安装包和正式沙箱的真实环境测试。                | 保留到 V4。                                        | pending |

## 支持矩阵

| Agent / 类型                                                            | 当前接入                                                                                     | 常驻服务边界                                                                                                        |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Cognia 内置对话、Agent、Skill、Team、Plan/Goal                          | Host 的 Rust server 监督 Node brain 和 sidecar，已有定时、Bot、workflow trigger、Room/Team。 | 模型凭据需由执行 Host 提供。使用工作区工具时需有适用的项目环境，或显式选择 Host 进程并受权限限制。                  |
| Codex App Server / Codex ACP                                            | 专用 App Server 与 ACP 两条入口。App Server 有会话和增量控制。                               | 两条入口的版本、会话控制、模型与工具能力要分别验收。系统安装、容器 bundle 和实际登录都是运行条件。                  |
| Claude Code                                                             | 内置 Claude sidecar 与外部 Claude Code ACP。                                                 | 两个执行入口各有凭据、工具、权限和会话状态。Claude Code ACP 按服务运行环境发现。                                    |
| Pi / Oh My Pi                                                           | Pi 使用原生 RPC。Oh My Pi 产品入口为 ACP。                                                   | Pi 还依赖 extension/tool host 配置。OMP 当前目录只列 18.22.2 为已认证，其他区间内版本需同意，区间上界的测试有漂移。 |
| OpenCode                                                                | 本地 V1 HTTP / ACP，另有远端 V1 HTTP 与 V2 service。                                         | 本地要在正确的执行环境发现二进制，远端要独立核对连通性、认证及会话能力。旧审计对两个 V2 版本有过分版本 smoke。      |
| Gemini CLI、Copilot CLI、Qwen Code、Goose、Cursor、Kiro、Droid、Grok 等 | 通用 ACP 目录共 29 条，包含上述品牌及其他预设。                                              | 以目标环境的二进制、版本/同意、登录、隔离和握手为准，图片、MCP、resume、审批等按 Agent 能力判断。                   |
| DeepSeek Harness                                                        | 独立安装通道及 DSH 适配，目录为 managed，一条运行时对应三个预设。                            | 走通道认证矩阵和相应策略，按平台、后端及安装结果判断。                                                              |
| Aider、OpenClaude、Crush、Continue、Rovo Dev、Codebuff                  | 各有 CLI、HTTP 或 SDK 桥接。                                                                 | 目录接线能证实入口存在，服务环境的子依赖和供应商登录仍需单独验收。                                                  |
| A2A 及插件协议                                                          | 可配置 A2A 远端客户端，插件可贡献自己的协议适配。                                            | A2A 有任务读取/重新订阅及会话存储。插件按已启用、可在目标 Host 启动和注入权限判断，桌面 UI 插件有明确边界。         |

入口证据。[Host 文档](../content/docs/zh/companion/always-on-host.mdx#L268) · [headless runtime roster](../../lib/headless/runtimes/index.ts#L55) · [外部运行时目录](../../protocol/external-agent-runtimes.json) · [安装探测](../../lib/ai/agent/external/config/installed-runtimes.ts#L32) · [A2A Host 注册](../../lib/ai/agent/external/integrations/a2a.ts) · [插件集成](../content/docs/en/chat/external-agents/integration.mdx#L162)

41 条中 38 条由系统提供、2 条连接远端、1 条由 Cognia 管理，12 条写了支持区间，9 条目录记录包含 Windows。该目录各条的 distributions 当前为空。T2 的独立镜像 bundle 和 DeepSeek 的独立安装通道另行管理。没有区间的可解析版本按未认证处理，使用前需要明确同意。Windows 的九条目录项中，七条是本地系统安装，两条是远程 OpenCode 入口。发布 gate 的 0 waiver 指未钉住的网络解析启动豁免计数。

ACP 组的 29 个目录项包括 Antigravity、Grok、MiniMax Code、Kimi、Cline、Qoder、Goose、Devin、Codex ACP、Claude Code ACP、Gemini CLI、Copilot CLI、Kiro CLI、Qwen Code、Droid、Cursor CLI、OpenCode ACP、Auggie、Autohand Code、CodeBuddy、Command Code、Kilo Code、Mistral Vibe、MiMo Code、Hermes Agent、Oh My Pi、Muse、Amp、ZCode。 [版本判定](../../packages/agent-runtime-kit/src/lifecycle/runtime-version.ts#L275) · [T2 bundle](../../deploy/compose/docker-compose.t2.yml#L70)

| 环境                             | 当前能力与限制                                                                                                                                                  |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| macOS LaunchDaemon / LaunchAgent | 系统级服务开机启动，由非 root 账号运行。用户级 Agent 随登录启动。桌面 GUI、浏览器 UI、用户授权回调取决于单独的会话和运行能力。                                  |
| Linux systemd                    | 系统级或用户级服务。用户级要验证 linger，系统级用 systemd credential 提供主密钥。外部 Agent 要结合服务账号和实际沙箱。                                          |
| Windows                          | 桌面 OS scheduler 及一部分外部 Agent 适配已有入口。当前原生 always-on 安装器与安装包矩阵只有 macOS、Linux，Windows Service 安装、恢复、更新暂无这里的交付路径。 |
| Docker T2 / Kubernetes           | T2 有容器 runner 和项目沙箱池，项目沙箱依赖 digest 固定的 Agent bundle。K8s 基础部署有 startup/liveness/readiness 探针，单副本 StatefulSet 和 RWO 盘。          |
| Web / 手机                       | 独立 Web 是 in-webview，配对 Web 和手机通过目标 Host 的 RPC，权限及可执行能力跟随目标。                                                                         |
| 桌面系统定时任务                 | 使用带 token 的 deep link 唤起桌面 app，由 app 执行。只支持可映射 cron、interval、once。无人登录、系统休眠、App 无法启动等场景需按常驻 Host 的验收口径验证。    |

环境证据。[服务平台](../../crates/cognia-host-service/src/lib.rs#L51) · [四种发布包](../../scripts/build/package-host-archive.mjs#L67) · [部署](../../deploy/k8s/base/cognia-server.yaml#L11) · [宿主形态](../../lib/platform/capabilities.ts#L120) · [桌面定时提升](../../lib/scheduler/promote-to-system.ts#L139)

## 缺口与优先级

本节记录首轮发现。后续对抗性复审将调度外部 Agent 的授权接线阻断提到最先，并补收终态和升级计数缺口。 [复审](#2026-12-11-对抗性复审)

| ID  | 优先级 | 当前证据与影响                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | 交付和验收                                                                                                                                                                                |
| --- | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F1  | P1     | **已复现。** 调度器有 AbortController，外部执行器把 signal 传给 checkout，却在调用 manager 时丢掉。调度端可先结算取消，实际 Agent 直到自己的退出条件才结束。后续仍可能发生工具动作或费用，具体 provider 需真环境验证。 [取消入口](../../lib/scheduler/task-scheduler.ts#L2987) · [执行器](../../lib/scheduler/executors/index.ts#L1630) · [调度 race](../../lib/scheduler/task-scheduler.ts#L5309)                                                                                                                                                                                                                                                                                                                                           | 传递 run 级 signal，等到底层 stop 或标记停止未确认，并记录产物实际状态。覆盖取消、超时、cancel-previous 的无副作用假 Agent 和代表性真实 Agent。                                           |
| F2  | P1     | **源码确认。** 配对外部回合的 active run、待回复决策和终态重传在进程内。提交 RPC 需要幂等键，但返回启动收据。Host 另有工作区结算、租约及执行记录，当前这条回合链仍缺由原始 runId 查询最终状态和补回丢失结果的权威接口。旧审计的终态只发一次、缺帧仍成功、用量缺失三条已改变。 [运行表](../../lib/ai/agent/external/runtimes/remote/remote-run-service.ts#L334) · [结束回执](../../lib/ai/agent/external/runtimes/remote/remote-run-service.ts#L873) · [缺帧处理](../../lib/ai/agent/external/runtimes/remote/remote-execute.ts#L433) · [RPC 契约](../../protocol/companion-commands.json#L10494)                                                                                                                                             | 先持久化 runId 和终态快照，补查询和事件游标。重启后原任务能显示完成、中断或待确认状态。副作用重试按幂等键对账。是否续跑同一回合由 adapter 的恢复能力决定。                                |
| F3  | P1     | **源码确认写入范围差异。** 在线备份用 HTTP mutation 计数等静默。WebRTC 已连接数据通道直接进同一 RPC 执行器，当前共同入口没有复用该栅栏。后台任务也需要单独覆盖。SQLite 在线快照、WAL 安全复制与二进制 GC 栅栏已存在。当前证据指向跨入口静默和跨数据源检查点问题，实际恢复结果待验证。 [SQLite 与二进制快照](../../crates/cognia-companion/src/backup.rs#L866) · [备份](../../crates/cognia-companion/src/maintenance.rs#L24) · [HTTP 栅栏](../../crates/cognia-companion/src/server.rs#L1203) · [WebRTC](../../crates/cognia-companion/src/signaling/dispatch.rs#L836) · [RPC 共同入口](../../crates/cognia-companion/src/remote_execution.rs#L248)                                                                                          | 先用隔离夹具验证备份和升级时的静默行为，在共同写入口及后台任务上用同一契约。                                                                                                              |
| F4  | P1     | **产品及部署缺口。** Host feature manifest 会检查 RPC 是否健康，Agent 探测也能读取执行 Host 的路径和版本。但 /readyz 衡量 Host、brain、sidecar、storage 等共同依赖。定时任务类型 gate 对外部 Agent 只要求 shell，实际工作区 placement、Agent 配置与凭据在后续路径判定。T2 默认开启池、bundle 值默认空。原生服务 PATH 较窄由单独 resolver 补常见目录，不能据此认定所有用户安装都丢失。 [Host readiness](../../crates/cognia-companion/src/healthz.rs#L59) · [Host feature 操作](../../lib/platform/host-feature-manifest.ts#L1166) · [scheduler gate](../../lib/scheduler/host-support.ts#L126) · [placement](../../lib/scheduler/executors/index.ts#L1632) · [PATH resolver](../../crates/cognia-external-agent/src/command_resolver.rs#L79) | 在安装后和任务提交前暴露按 Agent、账号、工作区计算的可执行状态。区分缺 CLI、版本待同意、未登录、缺镜像、工作区不可达、权限不足和握手能力缺失。保持 Host readiness 与单 Agent 降级可区分。 |
| F5  | P2     | **运维缺口。** Linux unit 用 Type=simple、Restart 和启动限频，已有独立 /readyz、Brain crash-loop park 和回滚。生成的 native unit 无就绪通知或外层进程 watchdog，活着但卡住的外层进程仍可能保持 active。系统范围已有 User 和 LoadCredential。 [unit](../../crates/cognia-host-service/src/lib.rs#L508) · [进程监督](../../crates/cognia-server/src/brain.rs#L291) · [K8s 探针](../../deploy/k8s/base/cognia-server.yaml#L302)                                                                                                                                                                                                                                                                                                                 | 补独立 watchdog/健康诊断，区分不可恢复死锁与预期降级。验证服务级目录权限、日志轮转和资源预算，避免把 Brain 的可修复安全模式变成系统重启循环。                                             |
| F6  | P2     | **范围限制。** Windows 无原生 SCM 安装路径，基础 Kubernetes 为一副本。桌面 OS 调度也依附桌面 app。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | 文档和 UI 按运行模式表达。若正式支持 Windows SCM 或 Host HA，分别立项验收；HA 需先证明运行所有权与定时触发不会重复。                                                                      |
| F7  | P2     | **测试已失败。** Oh My Pi 生产目录是 ≥18.22.2、<20.0.0，测试上界为 <19.0.0。Files library 操作有 28 项，断言为 23。前者是认证策略与测试漂移，后者是当时工作树的交叉检查失败。 [OMP 目录](../../protocol/external-agent-runtimes.json#L769) · [OMP 断言](../../lib/ai/agent/external/config/install-catalog.test.ts#L104) · [Files 断言](../../lib/platform/host-feature-manifest.test.ts#L51)                                                                                                                                                                                                                                                                                                                                                | 核验版本政策后同步断言。Files 以允许的操作集合和协议比较校验，避免只断言总数。                                                                                                            |

## 业内实践

| 参照                         | 可直接采用的验收方式                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| systemd / Kubernetes / Apple | 分开验收「进程活着」「控制面已就绪」「指定 Agent 可执行」。Linux 可以让服务管理器看到就绪和 watchdog，macOS 继续保持 daemon 与登录用户会话各自的权限边界。现有 K8s 已分 readiness 与 liveness/startup，原生安装可补同等级诊断。 [systemd.service](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html) · [Kubernetes probes](https://kubernetes.io/docs/concepts/workloads/pods/probes/) · [Apple Service Management](https://developer.apple.com/documentation/servicemanagement?language=swift) |
| VS Code Remote Tunnels       | 将运行位置、身份、登录、服务保持在线和机器休眠分别表达。Cognia 已有安装状态和配对，在同一 Host 状态页补「当前环境」和「该 Agent 能否运行」。 [VS Code Remote Tunnels](https://code.visualstudio.com/docs/remote/tunnels)                                                                                                                                                                                                                                                                                                   |
| ACP / A2A                    | 以初始化返回的实际能力决定图片、MCP、会话加载/恢复等动作。断线后基于任务 ID 读取快照并重新订阅。Cognia 已有 ACP 协商和 A2A 任务读取，可把同样的状态模式用于自身配对回合。 [ACP 初始化](https://agentclientprotocol.com/protocol/v1/initialization) · [A2A 规范](https://a2a-protocol.org/latest/specification/)                                                                                                                                                                                                            |
| Temporal                     | 将已完成步骤、结果和外部输入记入持久历史。Cognia 优先补可查询终态、中断、审批及副作用对账，逐步为支持恢复的 adapter 增加检查点。 [Temporal Durable Execution](https://docs.temporal.io/durable-execution)                                                                                                                                                                                                                                                                                                                  |
| GitHub Copilot cloud agent   | 以任务列表进入同一个会话，查日志、用量、停止结果、产物及提交来源。采用单次运行环境和 scoped secrets/网络策略，Cognia 已有沙箱、产物和授权基础，可用同一个 runId 串起来。 [GitHub 会话管理](https://docs.github.com/en/copilot/how-tos/copilot-on-github/use-copilot-agents/manage-and-track-agents) · [GitHub Runner 环境](https://docs.github.com/en/copilot/how-tos/copilot-on-github/customize-copilot/customize-cloud-agent/customize-the-agent-environment)                                                           |

## 交付验收矩阵

1. 先补 F1–F3。以 Cognia 内置、Codex App Server、Claude Code ACP、Pi 为代表运行，覆盖定时与配对交互，检查取消回执、终态、产物、审批及用量可对账。
2. 补 F4 并用三类平台夹具验收。macOS LaunchDaemon 无登录、Linux systemd 重启、T2 固定镜像，分别覆盖无 CLI、无登录、环境拒绝、可信工作区、真实工具调用。OpenCode V2 或 A2A 增加一条远程服务线路。
3. 补 F5 与认证矩阵的回归。让旧/新 Host 都能解释降级，使用已签名安装包演练进程异常、备份期间写入、升级、回滚以及恢复。
4. F6 依目标用户评估。当前可承诺范围仅由平台证据和发布验收决定。

## 检查记录

- Rust 命令为 `cargo test --locked -p cognia-host-service --lib`，56 项通过。
- `pnpm audit:external-agent-runtimes` 通过，统计与生成文件一致。
- Jest 的 8 套件覆盖 brain profile、任务 Host 支持、任务提升和唤醒、manifest、安装目录、配对远程 service 和 execute。6 套件、356 项通过，2 套件各 1 项失败。聚焦 `lib/scheduler/executors/index.test.ts -t executeExternalAgentTask` 另有 11 项通过。
- F1 独立探针通过 TypeScript AST 从执行器源码抽取 `executeExternalAgentTask`，注入一个可延迟完成的 adapter。等待进入 adapter 后调用 AbortController.abort，再让 adapter 正常结束。观察到 adapter 参数中 signal 为 undefined，执行器仍收到 success。该探针无模型、外部发送或工作区副作用。调度器外层 race 何时结算及真实子进程收尾行为分别由源码和 V4 解释。

## 2026-12-11 对抗性复审

复审基线为 dev f2687d4ce693 及当时工作树。使用已注册的本地夹具、真实执行器、真实 manager 和内存 IndexedDB。未调用 Agent 进程、模型服务或外部审查 CLI。问题编号使用 A1–A6。

| ID  | 优先级       | 结果和适用范围                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | 验收条件                                                                                                                                          |
| --- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| A1  | P1，入口阻断 | **已复现。** 新任务只写入 scheduledTaskRuns；外部调度执行器把同一个 ID 作为 executionRunId 绑定给真实 manager，授权解析从 executionRuns 读取，返回 run_not_found。此前 11 个调度执行器测试将 manager 调用 mock 掉，绕过了这一层。对于只有正常调度记录的新运行，在调用外部适配器前失败。 [调度写入](../../lib/scheduler/scheduler-db.ts#L592) · [外部执行器](../../lib/scheduler/executors/index.ts#L1647) · [授权绑定](../../lib/ai/agent/external/policy/run-authority.ts#L271) · [授权读取](../../lib/execution/run-authority.ts#L67)                                                                                               | 调度入口在 dispatch 前建立正确的 Host 授权行，保留 scheduled/service 身份和 run tree 权限，按实际执行结果结算。真实执行器接本地夹具就应穿过授权。 |
| A2  | P1           | **已复现。** 配对外部回合在相同请求里发出 failed 或 cancelled 事件，真实 Host executionRuns 行却为 completed。beginRemotePersonalRun 的 finish 调用没有传递结果，finishToolExecutionRun 默认成功。查回接口若直接读此行会给出错误终态。 [回合开始](../../lib/ai/agent/external/runtimes/remote/remote-run-service.ts#L339) · [回合结束](../../lib/ai/agent/external/runtimes/remote/remote-run-service.ts#L1340) · [持久化终态](../../lib/execution/acting-authority.ts#L392)                                                                                                                                                          | 终态确定后，以同一个 runId 原子记录结论、错误、取消和捕获状态，客户端事件与 Host 行一致。覆盖失败、取消、工作区捕获失败和迟到重传。               |
| A3  | P1           | **已复现。** 首轮 F1 的信号遗漏仍存在。泛化到调度器后，前一个执行器仍阻塞时，手动取消让外层先返回，finally 从 runningByTask 移除运行。后来的触发只从该索引找待取消的旧运行，找不到仍在排队等释放的 Promise。直接由一次 cancel-previous 触发的等待路径有测试覆盖。此次复现为手动取消后再触发。 [运行索引](../../lib/scheduler/task-scheduler.ts#L717) · [替换等待](../../lib/scheduler/task-scheduler.ts#L3893) · [取消清理](../../lib/scheduler/task-scheduler.ts#L4539)                                                                                                                                                              | 后续执行以真实停止或确认退出作为资源释放条件。测试手动取消、超时及 cancel-previous 紧接第二次和第三次启动。                                       |
| A4  | P1，升级风险 | **复现活动计数遗漏。** Brain 当前给升级 idle probe 上报 broker.countRunning。配对外部回合可在 remote service 的运行表执行，夹具观测到 activeRemoteExternalRuns 为 1，broker 为 0。升级确有暂停后复查和 jobs、worker slots、HTTP mutations、admin leases 等额外条件。如果这些计数均空，同一运行仍可被视为空闲。未在本轮执行升级。 [Brain 上报](../../cli/src/serve/serve-command.ts#L346) · [活动运行](../../lib/ai/agent/external/runtimes/remote/remote-run-service.ts#L1399) · [升级条件](../../crates/cognia-companion/src/host_update/idle.rs#L33) · [切换前复查](../../crates/cognia-companion/src/host_update/updater.rs#L1148) | 将可阻止升级的运行和新启动许可交给同一处登记。从等待开始覆盖脱离 RPC 的任务，并在准入冻结后重验。                                                 |
| A5  | P1，当前取舍 | **源码与现有测试确认。** Headless 有意排除 scheduledTaskRuns，默认快照和 durability 源均一致。计划、挂起的起跑信息与部分通知另有持久化。仅凭定时执行 ID，重启后可能找不到已有运行行。首轮提出的「按原 runId 查回」若覆盖定时任务，还需要这条路径。 [排除策略](../../lib/scheduler/scheduler-db.ts#L55) · [durability 源](../../cli/src/serve/durability.ts#L56) · [现有测试](../../cli/src/db/bootstrap.test.ts#L1100)                                                                                                                                                                                                                | 为定时任务保留紧凑的运行收据和有界留存。验证重启后按原 ID 读终态或中断，已认领的触发不重复，未确认副作用可对账。                                  |
| A6  | P2，源码确认 | **租约清理缺口。** 配对运行在异步执行前将 runId 固定到配置版本，活动表在内存。硬退出可能越过终态释放。版本 GC 只回收 leaseRuns 为空的条目，未找到启动按运行所有者回收或租约到期的路径。已发现显式 release RPC 可回收已知 ID。 [租约取得](../../lib/ai/agent/external/policy/run-admission.ts#L130) · [版本 GC](../../lib/db/external-agent-configs.ts#L384) · [显式释放](../../lib/companion/desktop-write-source.ts#L4110)                                                                                                                                                                                                           | 以可重建的宿主所有权对账清除失效租约，保留仍有运行持有的版本。隔离验证旧进程硬退出、版本替换及 GC。                                               |

### 原结论如何调整

- **F1** 的信号缺失存在，A1 对正常新定时任务更早发生。首轮「可以由常驻 Host 执行」表述应限定为入口已注册，当前外部 Agent 调度的可执行性被 A1 阻断。A3 是独立复现的调度器竞态。
- **F2** 缺查询路径的判断保留。A2 发现已有持久记录本身也需要修正。A5 另涉及定时执行，已有通知和持久队列可用于恢复，但仅凭原 executionId 无完整历史。
- **F3** 的跨传输写入范围问题保留。SQLite 在线快照和二进制 GC 有独立一致性保障，未证实备份内容损坏。升级还有 A4，先做统一准入与活动登记即可分别验证两者。
- **F4** 要细分按入口的覆盖。配对即时运行已经按配置 revision/generation 做运行时 readiness 检查，再做 placement。仍需把结果提前投影到调度提交和按工作区的 Host 检查。 [配对运行准入](../../lib/ai/agent/external/policy/run-admission.ts#L101)
- **F5** 的缺口限定在 systemd 对最外层 server 进程的就绪和 watchdog。Brain 本身已有 hello、pong 和 required-runtime 监督，首轮不应让读者误以为全栈缺 watchdog。 [Brain 监督](../../crates/cognia-server/src/brain.rs#L4)
- **F6–F7** 仍按原分类。Windows 原生服务和 HA 是支持范围；两个目录与 manifest 断言的问题留在首轮验证记录，本轮 6 套件的统计范围另列。

### 验证记录与交付次序

- V7、V8、V9 为隔离脚本。V7 只模拟桌面壳标记，以真实 scheduler DB、executor 和 manager 验证。V8 只替换放置、运行时、事件传输和准入边界，真实执行记录不 mock。V9 使用真实调度器、实时时序和可手动释放的本地阻塞执行器。
- 六个聚焦 Jest 套件共 562 项通过。覆盖 task-scheduler、executors/index、remote-run-service、外部 run-authority、Host run-authority、CLI DB bootstrap。DB bootstrap 的 ENOSPC 和丢锁日志来自本身的故障注入用例。
- 建议先修 A1 并纳入无需供应商的集成验收，随后联修 A2、A3 与原 F1、F2。用相同的运行登记解决 A4，完成 A5 的最小运行收据。A6 与 F3 的真机确认依套件和部署验收推进。

## 会话内 subagent 独立复核

三个会话内的审查分别承担调度与取消、配对回合与租约、常驻服务维护与重启。主会话核对源码及本地验证结果。当前 checkout 有并行改动，serve-command 的差异未改变本轮读取的 activeRuns 计数行。

| ID  | 优先级           | 证据和影响                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | 验收                                                                                                             |
| --- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| A7  | P1               | **本地复现双启动。** 同一 runId 的两个调用都可跨过 active map 检查，在 await 准入后各自登记并开始执行。后写入的覆盖前一个；任一先结束会移除 map 项并释放共同配置租约，另一个正在运行的调用也从状态中消失。复用同一个 RPC 幂等键受 transport receipt 保护，这个探针覆盖 Host 运行标识的约束。现行 RPC receipt 按幂等键区分请求，也没有把启动收据作为最终回执。 [Host 运行准入](../../lib/ai/agent/external/runtimes/remote/remote-run-service.ts#L1149) · [共享终态清理](../../lib/ai/agent/external/runtimes/remote/remote-run-service.ts#L873) · [RPC receipt](../../crates/cognia-companion/src/remote_execution.rs#L661) | 首次等待前保留 runId，终态完成前保持所有权，重复提交返回同一次工作的状态或清晰拒绝，租约只由持有者释放。         |
| A8  | P2               | **本地复现预启动租约残留。** 真实准入先记录版本 lease，随后 getManager 拒绝。该调用位于 mount 失败处理之外，未登记 active run，也未释放 lease；无需等进程硬退出就可发生 A6 的残留。 [错误边界](../../lib/ai/agent/external/runtimes/remote/remote-run-service.ts#L1153) · [租约持久化](../../lib/db/external-agent-configs.ts#L347)                                                                                                                                                                                                                                                                                         | 管理器装载、mount、取消、退出和回收覆盖同一套租约所有权，确保未开始的调用及时释放。                              |
| A9  | P1，源码确认分支 | **启动或控制结果不明确时可触发重复执行。** 若 Host 已接受，但客户端收据丢失或到达控制丢失边界，客户端会放弃原监听。用户启用了自动委派的 fallback，且任务未走托管 Gateway 时，聊天路径可再次向内置 Agent 提交同一轮。已有「终态到了但缺帧」保护。没有观察到真实工具被执行两次。 [配对发起与清理](../../lib/ai/agent/external/runtimes/remote/remote-execute.ts#L538) · [启用 fallback 的条件](../../hooks/chat/agent-chat-external-turn.ts#L474) · [缺帧保护](../../hooks/chat/agent-chat-external-turn.ts#L1687)                                                                                                            | 仅在确定原运行未接受或已确认停止时选择自动 fallback；状态未知时按原 runId 对账并在界面展示不确定性。             |
| A10 | P1，源码确认分支 | **配对聊天的 Stop 没接到固定 runId 与原 Host。** Composer 仅在本地 lane 建立 AbortController；配对调用没传 signal。Stop 依赖 native session link 和当前 Host 控制面。首次提交还没建立 session link，或用户切换 Host 时，界面先标记中断，原运行未必收到对应取消。 [配对执行选项](../../hooks/chat/agent-chat-external-turn.ts#L1578) · [停止分派](../../hooks/chat/agent-chat-session-controls.ts#L76) · [本地状态结算](../../hooks/chat/agent-chat-session-controls.ts#L247)                                                                                                                                                | 在提交前绑定原 runId 与 Host。验证无 session link、回执待定、切换 Host、ACP 迟到回执和取消结果与账本一致。       |
| A11 | P2，跨实例       | **本地复现两个实例绕开禁止重叠。** 手动启动只检查任务所属 Host，运行索引属于各调度实例；两实例访问同一数据库但生成不同执行 ID。夹具中第一条仍阻塞，第二条已完成。浏览器多标签页是相应的待验收环境。 [手动启动](../../lib/scheduler/task-scheduler.ts#L2947) · [实例内状态](../../lib/scheduler/task-scheduler.ts#L712) · [数据库约束](../../lib/scheduler/scheduler-db.ts#L592)                                                                                                                                                                                                                                             | 每个任务的准入和并发限制由跨实例单一所有者裁决。验证两个标签页的手动触发和计划触发碰撞。                         |
| A12 | P1，源码确认分支 | **Compose 自动升级只在早期拒绝 Brain 失联。** 在准备或写入静默期间失联时，最后 Compose gate 可能仍判空闲，触发 Activate。断开的 Brain 被计为零，最后 gate 没有复用 early gate 的 brain_unavailable 条件。native 最终还有活跃 baseline，Compose 切换后仍有试运行和回滚。 [初次判定](../../crates/cognia-companion/src/host_update/updater.rs#L875) · [最终激活](../../crates/cognia-companion/src/host_update/updater.rs#L980) · [失联计数](../../crates/cognia-companion/src/host_update/idle.rs#L53) · [镜像准备](../../crates/cognia-deploy-agent/src/host_updates/agent.rs#L303)                                         | 在实际激活前取得新鲜的运行快照和准入静默，重复检查自动升级条件。故障注入覆盖准备前、拉取期间和暂停写入后的失联。 |

补充核对。Host 升级的活跃快照既不含独立调度路径，也允许上一次心跳的零值在三个 25 秒周期内有效，因此 A4 的测试矩阵还应包含「最后一次零值上报后立即开始运行」。在线备份自身有 SQLite 快照和 binary GC fence。调度重启另有持久队列，重启恢复的队列项在被重新准入前可能没有可查行。 [活动有效期](../../crates/cognia-companion/src/ws_bridge.rs#L585) · [调度队列恢复](../../lib/scheduler/task-scheduler.ts#L1325) · [插件调度契约](../content/docs/en/plugin-dev/scheduler.mdx#L169)

三条路径共同指向同一个先决条件：建立贯穿提交、权限、活动登记、终态和重连的运行所有权。安装与 Agent 能力矩阵可以独立完成，实际升级和备份行为仍需要隔离环境验收。
