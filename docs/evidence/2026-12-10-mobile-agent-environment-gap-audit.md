# Cognia 移动端 Agent 与执行环境缺口

- Status: verifying
- Lane: deep
- Created: 2026-12-10
- Updated: 2026-12-10
- Related: [原生能力审计](2026-12-03-mobile-native-capabilities-audit.md) · [任务交接审计](2026-11-17-handoff-task-dispatch-gap-audit.md)

## Original request

> 帮我分析一下现在的移动端的缺口，看看对各种agent和环境支持情况，看看差什么功能，或者存在什么问题，并且对照业内的优秀实践

> 做一次对抗性审查

## Knowledge

以下以 2026-12-10 的 `dev` 工作树为准，HEAD 为 `e5c68f16dd`。工作树含并行的协议、Host 能力与其他改动。源码结论限于实际追踪的入口，测试结论限于对应的测试环境。

| ID  | Statement                                                                                                                                    | State    | Basis                                                                                                                                                                                                                                                                                                                                                                                             | Depends on |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| G1  | 明确手机能发起、接管、审批、恢复和验收哪些 Agent 任务，以及它们实际运行在哪里。                                                              | Agreed   | 用户请求。                                                                                                                                                                                                                                                                                                                                                                                        | -          |
| O1  | 独立模式在 WebView 直接调用模型，可运行受限工具循环。配对模式通过 Host 执行。                                                                | Verified | [运行目标](../../lib/runtime/runtime-target.ts#L35) · [独立引擎](../../lib/ai/chat/standalone-engine.ts#L217) · [工具策略](../../lib/ai/chat/standalone-tools.ts#L311)                                                                                                                                                                                                                            | -          |
| O2  | 外部 Agent 手机入口支持查看、新建、启停与编辑 Host 配置。进程启动权限、版本、适配器和运行时状态分别约束可用操作。                            | Verified | [移动入口](<../../app/(app)/me/external-agents/page.tsx#L24>) · [Host 配置](../../components/mobile/external-agents/host-agent-list.tsx#L277) · [进程可达性](../../lib/ai/agent/external/capability/process-plane.ts#L154)                                                                                                                                                                        | O1         |
| O3  | 手机新开聊天会保存 checkout、worktree 或基线选择。配对 Host 会话创建缺执行上下文，外部 Agent 的 Host 工作区路径对托管运行写死 workingState。 | Verified | [移动首轮](../../components/app-shell-mobile.tsx#L583) · [创建请求](../../lib/chat/host-session-create.ts#L55) · [Host 放置](../../lib/ai/agent/external/runtimes/remote/remote-run-service.ts#L547) · [工作区基线](../../lib/task-workspace/host-turn.ts#L66)。独立源码复核。                                                                                                                    | O2         |
| O4  | 已打开内联问答的配对 Codex App Server 会话无法走原生非阻塞回答 RPC。标为 secret 的回答可能进入普通消息及记录。                               | Verified | [Codex 事件](../../packages/agent-codex/src/app-server-client.ts#L3220) · [远端回答目标](../../hooks/chat/agent-chat-external-turn.ts#L1017) · [卡片提交分支](../../components/chat/message-parts/async-questions-card.tsx#L140)。独立源码复核，未使用真实敏感输入。                                                                                                                              | O2         |
| O5  | Host 外部 Agent 审批及 elicitation 经实时流，持有进程内决策与 120 秒超时。此路径未接内置远端会话的定向待办推送。                             | Verified | [超时](../../lib/ai/agent/external/runtimes/remote/remote-run-service.ts#L72) · [外部决策注册](../../lib/ai/agent/external/runtimes/remote/remote-run-service.ts#L930) · [内置通知](../../hooks/chat/agent-chat-events.ts#L1253)。独立源码复核。                                                                                                                                                  | O2         |
| O6  | 常开 Headless 可使用项目环境或部署默认，手机已有环境管理入口。显式远端文件系统与部分远程放置缺 Host 侧变更捕获。                             | Verified | [工作区入口](../../components/workspace/workspace-overview.tsx#L689) · [Host 环境放置](../../lib/sandbox/host-agent-placement.ts#L89) · [变更归属](../../lib/task-workspace/capture-support.ts#L31)                                                                                                                                                                                               | O2         |
| O7  | 手机有 Remote Sessions、审阅页、远程终端和 Host 切换。Remote Sessions 首页从本地同步表取最近 50 条，单行只显示标题。                         | Verified | [会话列表](../../components/mobile/remote-sessions/remote-sessions-list.tsx#L31) · [会话控制](../../components/mobile/remote-sessions/remote-session-detail.tsx#L88) · [远程终端](../../components/mobile/mobile-terminal-screen.tsx#L85) · [Host 菜单](../../components/account/runtime-target-menu-section.tsx#L203)                                                                            | O1         |
| O8  | 自签名 LAN Host 的 per-pair SPKI 在默认移动壳上不能由原生网络栈证明。无可用 Relay 或公开信任路径时不可直连。                                 | Verified | [移动打包配置](../../mobile/capacitor.config.ts#L125) · [直连诊断](../../lib/tauri/transport-companion.ts#L2162) · [原生能力审计 F1](2026-12-03-mobile-native-capabilities-audit.md)                                                                                                                                                                                                              | O1         |
| O9  | Agent 目录检查通过，包含 41 个 runtime 与 44 个 preset。单个目录项的操作可用性由 Host 和会话继续协商。                                       | Verified | `pnpm audit:external-agent-runtimes` · [目录](../../protocol/external-agent-runtimes.json) · [能力声明](../../protocol/agent-capabilities.json)                                                                                                                                                                                                                                                   | O2         |
| O10 | 竞品把已连接的执行机、云环境和长任务的操作面做成用户可见选择。                                                                               | Verified | [OpenAI Remote](https://learn.chatgpt.com/docs/remote-connections) · [OpenAI Cloud](https://learn.chatgpt.com/docs/environments/cloud-environments) · [Claude Remote Control](https://code.claude.com/docs/en/remote-control) · [GitHub Mobile](https://docs.github.com/en/enterprise-cloud%40latest/copilot/how-tos/use-copilot-agents/cloud-agent/use-cloud-agent-on-mobile)，2026-12-10 核对。 | -          |
| O11 | Host 的会话下行同步可清除手机执行上下文。配对外部 Agent 的每轮放置都从 Host 读取，桌面 Host 分支跳过项目运行环境放置。                       | Verified | [Host 投影](../../lib/sync/desktop-sync-source.ts#L387) · [手机合并](../../lib/sync/handlers/sessions.ts#L26) · [外部放置](../../lib/ai/agent/external/runtimes/remote/remote-run-service.ts#L547)。2026-12-10 独立复核与合成接单探针。                                                                                                                                                           | O3, O6     |
| O12 | Codex App Server 的阻塞提问和 MCP 表单也需要答案字段，配对远端审批通道只发送批准种类及通用 elicitation。                                     | Verified | [请求字段](../../protocol/companion-request-schemas.json#L7829) · [Host 回传](../../lib/ai/agent/external/runtimes/remote/remote-run-service.ts#L1068) · [Codex 表单消费](../../packages/agent-codex/src/app-server-client.ts#L3614)。2026-12-10 独立复核。                                                                                                                                       | O4, O5     |
| O13 | 短暂断线可依赖活订阅回放。手机进程重建后没有按原 run 恢复外部执行的入口。Host 重启还会丢失外部 native session 的内存归属。                   | Verified | [订阅清理](../../lib/ai/agent/external/runtimes/remote/remote-run-client.ts#L460) · [原生 watcher](../../lib/ai/agent/external/runtimes/remote/remote-run-service.ts#L1823) · [归属校验](../../lib/ai/agent/external/runtimes/remote/remote-run-service.ts#L1630)。2026-12-10 独立复核。                                                                                                          | O5, O7     |
| O14 | 失控或接单响应丢失可落入普通失败及 Retry。Retry 生成新的外部 runId，可能重做原 Host 已执行的工作。                                           | Verified | [失控语义](../../lib/ai/agent/external/runtimes/remote/remote-execute.ts#L376) · [错误收尾](../../hooks/chat/agent-chat-external-turn.ts#L1687) · [重试按钮](../../components/chat/message-parts/turn-admission-badge.tsx#L87) · [新 runId](../../hooks/chat/agent-chat-external-turn.ts#L615)。2026-12-10 独立复核。                                                                             | O13        |
| O15 | 通用 Remote Sessions 覆盖最近同步会话。协商 HostState 时提交给只处理内置引擎的调度入口。内置审批推送按 Host 缓存的前后台状态抑制。           | Verified | [通用发送](../../hooks/data/use-remote-session-stream.ts#L489) · [HostState 引擎门禁](../../lib/sync/host-state-service.ts#L521) · [推送门禁](../../lib/companion/device-presence-registry.ts#L467)。2026-12-10 源码复查和 Host 定向探针。                                                                                                                                                        | O5, O7     |
| O16 | 桌面交接至常开 Host 的有效代码 checkout 写入会话 workingDir，配对外部运行没有读取这个字段。                                                  | Verified | [交接校验](../../lib/thread-handoff/host-dispatch.ts#L116) · [写入](../../lib/thread-handoff/service.ts#L351) · [取工作目录](../../lib/ai/agent/external/runtimes/remote/remote-run-service.ts#L547)。2026-12-10 独立复核。                                                                                                                                                                       | O3, O11    |
| O17 | Remote Sessions 的 Changes 页可把在当前 Host 有捕获台账但无 patch 的远程文件系统运行显示成没有改动。Host 终止帧已有不可捕获原因。            | Verified | [远程放置](../../lib/ai/agent/external/runtimes/remote/remote-run-service.ts#L1225) · [审阅读取](../../components/mobile/remote-sessions/use-session-changes.ts#L178) · [审阅状态](../../components/mobile/remote-sessions/session-changes-panel.tsx#L111)。2026-12-10 独立复核。                                                                                                                 | O6, O7     |
| Q1  | 锁屏、杀进程、Host 重启、跨网和通知冷启动在真实设备上会恢复到什么状态？                                                                      | Open     | 没有连接 Android / iOS 设备，当前检查没有使用真实配对与模型账号。                                                                                                                                                                                                                                                                                                                                 | O3, O5, O8 |

## Problem frame

判断用户从手机选择 Agent 与执行地点开始，到 Host 接单、请求人类输入、返回结果这一条路径能否完成。最关键的证据是 Host 实际采用的工作区、回答的收件人，以及应用退出后可找回的运行状态。范围覆盖独立模式、桌面配对、常开 Headless、Host 管理的容器与远程沙箱、SSH 能力边界。系统相机、分享和通知桥接的完整盘点见原生能力审计。

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                                                      |
| ------------ | ------ | -------------------------------------------------------------------------------- |
| scale        | high   | 协议、会话创建、Host agent runner、项目环境、移动界面和系统通知均参与。          |
| technical    | medium | 现有 Host 能力、事件流、运行台账和审批基础可复用。非阻塞问答与恢复需要协议增量。 |
| coupling     | high   | 桌面、Headless 和不同版本配对客户共享协议。远程沙箱还拥有独立文件系统。          |
| requirement  | medium | 审计目标已知。后续产品范围需要选择首批承诺的 Agent、OS 和运行环境组合。          |
| verification | high   | 可用单测确认分支。设备生命周期、已安装运行时和安全配对需要实机与专用 Host。      |
| risk         | high   | 误选代码基线会影响提交，错误的输入路由可把敏感回答带入聊天。                     |

## Risks

| ID  | Risk (impact)                                            | Severity | Source                                 | Claim                                            | Refuted by                                               |
| --- | -------------------------------------------------------- | -------- | -------------------------------------- | ------------------------------------------------ | -------------------------------------------------------- |
| R1  | 外部 Agent 在用户未选的代码基线或 checkout 上开始工作。  | high     | ADR-0182、ADR-0268、Host 工作区路径    | 首轮的 Host 放置回执与用户选择一致。             | Worktree 或指定 Git ref 被替换成 workingState。          |
| R2  | 秘密输入进入对话，原生等待没有收到回答。                 | high     | Codex adapter、输入卡片、独立复核      | 原生问答通过所属请求提交，聊天历史仅保留掩码。   | 原生请求未答复，普通聊天或持久化出现原值。               |
| R3  | 手机进入后台后错过审批，恢复时运行已拒绝或取消。         | high     | 外部 runner、内置通知、OS 后台策略     | 有权决策的设备能收到提示并在重开时查询真实待办。 | 运行进入等待但没有可达通知，或恢复时看不到仍有效的决策。 |
| R4  | 同一目录项或相同连接标签被用户理解为相同执行及交付能力。 | medium   | ADR-0090、ADR-0170、能力清单与审阅路径 | 启动前能识别实际目标、支持操作和阻塞原因。       | Host 不支持仍呈现可执行，或无变更捕获却看起来没有改动。  |
| R5  | 重连后无法区分任务执行、客户端失联及 Host 重启后的中断。 | high     | ADR-0224、运行事件序列、设备生命周期   | 可按原 Host 和 run 查询状态，恢复不会再次发起。  | 任务丢失、重复发起或客户端将失联当作已停止。             |

## Verification obligations

| ID  | Risk               | Method                                                                     | Independence | Evidence                                                                                                                    | Coverage                                                           | Status  |
| --- | ------------------ | -------------------------------------------------------------------------- | ------------ | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | ------- |
| V1  | R1, R2, R3         | 从移动入口核对到 Host 字段、Agent RPC 和通知生产者，独立复核。             | subagent     | 复核结果见 O3–O5。分别定位了错误的基线来源、缺少的回答目标和实时流与通知之间的缺口。                                        | 源码分支和必要前置条件。                                           | passed  |
| V2  | R1, R2, R3, R4, R5 | 定向跑仓库现有 Jest 和 runtime 目录门禁。                                  | tool         | 分两批共 18 suites，701 tests 通过、1 跳过。目录门禁通过，41 runtimes、44 presets。                                         | 运行契约、UI 和桥接替身。详见验证记录。                            | passed  |
| V3  | R3, R4, R5         | 用 Pixel 7 Playwright 项目驱动已存在的代表性流程。                         | tool         | 发现 5 个文件共 14 用例。开发服务写入 `.next/dev` 时出现 `ENOSPC: no space left on device`，用例未开始。                    | 浏览器和合成 Host。                                                | blocked |
| V4  | R1, R2, R3, R4, R5 | 签名 iOS / Android 运行桌面、Headless、真实 Agent 和推送链路。             | real-env     | `adb devices` 无连接设备，`xcrun devicectl list devices` 返回 No devices found。                                            | 原生冷启动、真实网络、推送供应商、SDK 会话。                       | blocked |
| V5  | R4, R5             | 通过官方产品和平台资料复核可迁移做法。                                     | tool         | OpenAI、Anthropic、GitHub、Replit、Apple 与 Android 一手资料，见行业对照。                                                  | 厂商公开文档中的产品行为和平台约束。                               | passed  |
| V6  | R1, R2, R3, R4, R5 | 两条独立反证审查、端点源码复核和隔离探针。                                 | subagent     | 2026-12-10 追加审查。相关 Jest 8 suites / 307 tests 通过。合成接单及推送定向探针各通过一组。                                | 证实控制分支和协议。未验证真实重试副作用、设备恢复和 OS 后台时序。 | passed  |
| V7  | R1, R4, R5         | 补跑会话同步、HostState、Handoff 及 Changes 页面现有用例，单独复跑失败项。 | tool         | 4 suites 通过，1 suite 失败。226 项通过，1 项失败。无 hunks 文件测试在当前可从保留 blob 重构 diff 的语义下仍要求 0 次读取。 | 明确该失败是已有测试与生产行为的契约漂移。                         | failed  |

## Decisions

| ID  | Date       | Decision                                                                           | Action   | Based on                | Reversal trigger                                                                  |
| --- | ---------- | ---------------------------------------------------------------------------------- | -------- | ----------------------- | --------------------------------------------------------------------------------- |
| D1  | 2026-12-10 | 以同一 Host、Agent、工作区和会话上的实际操作与回执来审计。                         | diagnose | O1, O2, O6, O9          | 实际产品另有主入口和独立权威运行路径。                                            |
| D2  | 2026-12-10 | 优先处理首轮执行归属、敏感回答和外部审批恢复，再扩充环境及适配器覆盖。             | harden   | O3, O4, O5              | 当前客户端可稳定把执行选择、结构化回答和待办送达绑定到同一个 Host run。           |
| D3  | 2026-12-10 | 执行归属扩展到所有续轮，将 Host 权威运行状态和结果未知时的重试保护提升到首批范围。 | harden   | O11, O12, O13, O14, O15 | 收到确认的断连结果后可在原 run 上恢复状态与待办，且验过工作区选择和所有问答类型。 |

## Residual risks

| ID  | Residual                                        | From       | Why still open                                                                      | Next action                                                   | Status |
| --- | ----------------------------------------------- | ---------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------- | ------ |
| X1  | 真实设备和配对 Host 尚无端到端结果。            | V4         | 当前没有连接设备或已授权的验收环境。                                                | 按本文验收矩阵验证真实移动壳、网络切换、进程恢复及三种推送。  | open   |
| X2  | 代表性浏览器移动路径未运行。                    | V3         | 实测磁盘仅余约 249 MiB，开发服务写入失败，现存 `out/` 来自 2026-11-08。             | 在有可用空间的环境重跑，或者生成当前树的新 E2E 静态包后验收。 | open   |
| X3  | 三处源码缺口已有证据，实际设备影响范围待测。    | R1, R2, R3 | 取决于新建入口、内联设置、Agent 事件类型、手机后台状态及 Host 版本。                | 先用合成凭据与临时仓库做回归，再在真机上收集 Host 回执。      | open   |
| X4  | 现有 Changes 测试与保留 blob 的 diff 契约漂移。 | V7         | fixture 的 beforeHash 与 afterHash 不同，符合可恢复文本条件，但旧断言要求跳过请求。 | 分别给有保留 blob 和确无文本来源的文件建立对应断言。          | open   |

## Outcome

| ID  | Signal                                                  | How / when measured                                        | Result                                 | Status  |
| --- | ------------------------------------------------------- | ---------------------------------------------------------- | -------------------------------------- | ------- |
| M1  | 可根据入口、Agent、Host、环境和回执判断移动端支持边界。 | 2026-12-10，源代码双向追踪，独立复核，现有测试与官方对照。 | 下文给出矩阵、问题、优先级和验收条件。 | met     |
| M2  | 首轮执行、原生问答与审批恢复在发布包上闭环。            | 修复后用签名设备和隔离 Host 工作区验证。                   | 待实现及设备验收。                     | pending |

## Agent 支持矩阵

| Agent / 通道                 | 手机当前可达能力                                                                           | 主要边界                                                                                                   |
| ---------------------------- | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| Cognia 独立模式              | BYOK 对话、流式回复、部分 renderer 工具与本地审批。                                        | 网络仍用于模型调用。没有手机原生 CLI、PTY 和 Host 文件系统权限。需要 Host 权限档位或原生扩展的请求会拒绝。 |
| Cognia Host 引擎             | 配对后发起或打开会话，已有跟进、停止、工具审批、结果查看及租约/重连。                      | 依赖 Host 在线、账户及能力；桌面休眠与手机退出是不同故障。                                                 |
| Codex App Server / Codex ACP | Host 配置可用于聊天与远程运行，转向、模型及会话操作按适配器能力。                          | App Server 非阻塞问答有 F1。ACP 与 App Server 为不同适配，不共享全部操作。                                 |
| Claude Code / Anthropic SDK  | Claude Code 的 ACP Host 配置可走外部运行。配对内置执行可走 Host 侧 SDK。                   | 独立 BYOK 使用 Anthropic API 属于模型调用。CLI 收到的工具、密钥及工作目录由 Host 运行配置决定。            |
| Pi RPC、DeepSeek Harness     | 有相应 Host 运行时目录和配置链。文本、取消、恢复、模型和工具需按运行时协商。               | 目录当前按 Host OS 声明分发。Pi / DSH 无移动原生进程路径。本轮未验证真实登录和 SDK 会话。                  |
| OpenCode、Crush、Rovo Dev    | Host 侧拥有 HTTP/SSE 适配。OpenCode 另有 ACP、显式远程服务器和 V2 路径。                   | 明确地址的远程服务有独立文件系统。Host 所有的本地服务与外部端点的权限和 diff 捕获不能等同。                |
| 通用 ACP                     | 可通过设定支持的 Host 运行时接入 Gemini、Copilot CLI、Qwen、Goose、Kimi、Cursor Agent 等。 | 目录、已安装、已授权、已连接、可恢复分别判断。文件、图片、steer、审批、重启恢复按运行时和会话能力。        |
| A2A、第三方适配器            | A2A 有独立任务协议，第三方适配器声明自己的能力。                                           | A2A 的 Agent Card 和服务端决定交互能力，没有通用反向工具通道。无移动端逐项运行证据。                       |
| Squad、Workflow、MCP         | 已有远程 Squad 发起及启停入口、工作流触发与待审批页、MCP 镜像和工具规则。                  | MCP 移动页侧重管理已配配置。外部 Agent run 明确拒绝挂载手机侧的 MCP 配置。                                 |

参考 [Host 外部运行能力](../../lib/ai/agent/external/runtimes/remote/remote-host-configs.ts#L57) · [Agent 运行时目录](../../protocol/external-agent-runtimes.json) · [能力声明](../../protocol/agent-capabilities.json) · [手机 MCP](<../../app/(app)/me/mcp/page.tsx#L45>) · [外部 MCP 边界](../../lib/ai/agent/external/runtimes/remote/remote-execute.ts#L338)。

## 执行环境支持矩阵

| 环境                                | 当前入口                                                                 | 主要缺口                                                                                          |
| ----------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| 手机 WebView                        | 独立模式与本地记录。                                                     | 独立模式需要可达模型服务。系统回收进程后的持续执行无产品契约。                                    |
| macOS / Windows / Linux 桌面 Host   | 配对后使用 Host 已授权工作区、Agent 与终端。                             | 在线及授权是前置条件。各适配器的 OS 支持由目录及已安装环境决定。苹果与 Android 对应设备均需取证。 |
| 自建常开 Headless                   | 可作为配对执行 Host，部署提供运行时和沙箱池，项目可定义环境及默认项。    | 尚需改善发送前的环境选择、准备状态与放置回执。账号、能力及沙箱由 Host 提供。                      |
| Host checkout / worktree / Git 基线 | 手机新建页已有切换，Workspace 与会话设置能管理项目环境。                 | F2 明确存在于 Host 外部 Agent 首轮及托管工作区路径，需要端到端覆盖。                              |
| Host 容器 / 远程沙箱                | 项目配置、目录镜像、部署默认与自建远程提供方由 Host 解析。               | 远程放置可能拿不到变更补丁，面板应展示原因与实际位置。不可用时应先拒绝或由用户改选。              |
| SSH / PTY                           | 手机终端经 Host 的 WS / WebRTC，SSH 连接可走 Host 保存的配置及单独授权。 | 终端可达与 Agent 的项目工作空间是两套权限。此入口未提供通用 SSH Agent 环境配置。                  |
| LAN / 公网信任路径 / Relay          | 配对后可按路由能力使用公网信任、隧道或 Relay。                           | 默认壳纯 LAN 自签名有 F4；各通道及跨网重连仍须真机。                                              |

参考 [常开 Host](../content/docs/en/companion/always-on-host.mdx#L360) · [项目运行时](../../components/settings/project-environment-runtime.tsx#L119) · [SSH 与终端](../../components/mobile/mobile-terminal-screen.tsx#L166) · [终端路由](../../lib/terminal/pick-transport.ts#L33)。

## 优先问题

1. **F1 · P1** 保护 Codex 非阻塞问答。配对 Host 路径未注册回答目标，密码样式字段仍可提交到普通聊天并持久化。应先阻止秘密输入降级，随后实现绑定 run、设备和原生 request 的结构化回答。Codex 阻塞表单同样有缺口，见 F7。 [事件消费](../../hooks/chat/agent-chat-external-turn.ts#L1017) · [提交与持久化](../../components/chat/message-parts/async-questions-card.tsx#L140)
2. **F2 · P1** 修复执行位置。配对创建请求不携带 executionContext，Host 外部 Agent 每轮通过 Host 会话记录取 context。托管分支固定取 workingState，足以覆盖手机选定的 ref，Host 行随后还能覆盖手机的选择。Headless 仍可能应用项目默认环境。应以 Host 校验并返回的归属为准，显示 repo、分支或 ref、checkout/worktree、环境和实际执行机。 [创建协议](../../lib/chat/host-session-create.ts#L55) · [Host 基线](../../lib/task-workspace/host-turn.ts#L66) · [下行合并](../../lib/sync/handlers/sessions.ts#L26)
3. **F3 · P1** 为外部 Agent 补待你处理通知和重开查询。当前实时事件能显示审批，但外部 runner 未接入同一 push 生产链。现有 120 秒到期默认拒绝或取消。通知应只投递给有权回答且需要提示的设备，冷启动按 Host、run 与 decision 还原真实状态。 [外部通道](../../lib/ai/agent/external/runtimes/remote/remote-run-service.ts#L930) · [内置推送发布](../../lib/companion/needs-input-notifier.ts#L78)
4. **F4 · P1，限纯内网部署** 默认打包没有可证明成对 pin 的原生连接。Relay 与公网受信路径都不可用时，手机即使同网也连不上。签名壳需同时验 RPC 和事件流。带 pin 的 LAN WebSocket 独立走 Relay 分支，仅补 HTTP 不会恢复实时流。 [pin 判定](../../lib/tauri/pinned-fetch.ts) · [Companion 路由](../../lib/tauri/transport-companion.ts#L2162) · [WebSocket 路由](../../lib/tauri/transport-companion.ts#L2730)
5. **F5 · P2** 统一手机任务入口。Remote Sessions 只列 50 个标题，现有 Agent 配置、任务、审批、diff 和验证入口分散。提供 Host、Agent、仓库、状态、待审批筛选及不可用原因，回到原 run 后将已捕获的 diff、测试日志和交付链接排在同页。 [会话列表](../../components/mobile/remote-sessions/remote-sessions-list.tsx#L31) · [详情](../../components/mobile/remote-sessions/remote-session-detail.tsx#L88)
6. **F6 · P2** 让附件、MCP、结果捕获按执行组合预告。外部运行的图片传输依赖 Host capability 与适配器和上传结果，手机侧 MCP 不能作为该 run 的服务器。远端文件系统常无法由当前 Host 生成补丁。提交前明确显示哪些输入会送达、结果由谁保管。 [发送边界](../../lib/ai/agent/external/runtimes/remote/remote-execute.ts#L317) · [文件归属](../../lib/task-workspace/capture-support.ts#L31)

## 业内实践对照

| 对照                               | 官方公开行为                                                                                                                                                                                                                                                                                                                                                                                                           | Cognia 可采用的做法                                                                                      |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| OpenAI Codex Remote / Cloud        | 手机上可选已连接电脑或可用云环境，并操作原会话。Remote 有审批、转向、diff、测试与任务提醒。Cloud 环境可复用，每个任务有独立 workspace。 [Remote](https://learn.chatgpt.com/docs/remote-connections) · [Cloud 环境](https://learn.chatgpt.com/docs/environments/cloud-environments)                                                                                                                                     | 发送前把 Host、环境、仓库及版本放在同一个选择流程。沿用已存在的工作区、连接和审阅能力，补实际放置回执。  |
| Claude Code Remote Control / Cloud | 手机接手本地正在执行的会话，原机工具和文件继续可用。Cloud 是可独立启动的路径。文档描述了断开、被接管或失效时的反馈。 [Remote Control](https://code.claude.com/docs/en/remote-control) · [Cloud](https://code.claude.com/docs/en/claude-code-on-the-web)                                                                                                                                                                | 明确显示源 Host、在线状态、是否接管与同一 native session 续接。区分聊天上下文交接和运行中 Agent 的接管。 |
| GitHub Copilot Mobile / CLI        | 在手机按 repo、branch、environment、Agent 发起及跟踪，选择环境后运行绑定该环境。远程 CLI 有设备与组织策略，并接受有效的第一份答复。 [Mobile](https://docs.github.com/en/enterprise-cloud%40latest/copilot/how-tos/use-copilot-agents/cloud-agent/use-cloud-agent-on-mobile) · [CLI remote](https://docs.github.com/en/copilot/concepts/agent-capabilities/agent-powered-workflows-and-operations/about-remote-control) | 首轮确认目标并显示已接受的执行位置。保留设备授权，重复点击、丢 ACK 和双端审批用原 run/decision 去重。    |
| Replit Mobile                      | 手机可创建、编辑、与 Agent 对话并发布 Web 项目。 [Replit Mobile](https://docs.replit.com/features/platforms/mobile-app)                                                                                                                                                                                                                                                                                                | 在代码结果页接回当前 run 的 diff、测试、可用的预览与发布状态。                                           |
| iOS / Android                      | iOS 后台刷新推送由系统调度，Android Doze 限制空闲期间网络与执行。 [Apple](https://developer.apple.com/documentation/UserNotifications/pushing-background-updates-to-your-app) · [Android](https://developer.android.com/training/monitoring-device-state/doze-standby)                                                                                                                                                 | Host 持有长任务和待办。推送用于提醒，回到前台以状态查询和事件回放收敛。                                  |

## 建议顺序与验收

| 优先级   | 交付                                                                                                     | 完成判据                                                                                                        |
| -------- | -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| 第一批   | 修复 F1–F3，用 Cognia builtin、Codex App Server、Claude Code ACP、Pi 跑代表性矩阵。                      | 非阻塞和保密回答落到原 RPC，历史只显示掩码。手机选非默认 Git ref 时 Host 回执吻合。后台待办可重开并只处理一次。 |
| 第二批   | 新任务入口提供按 Host 能力筛选的环境和 Agent，并补任务列表和审阅。                                       | 桌面与 Headless 上可从手机启动、追问、停止、查看变更及验证。缺授权、没装、环境故障、无可捕获变更分别有状态。    |
| 发布验收 | 签名 iOS、GMS Android、HMS Android，配对桌面和 Headless，跑 LAN、Relay、切网、锁屏、杀进程与 Host 重启。 | 不重复执行，不向错误设备发送待办，可重新打开原任务并看见最终状态。纯 LAN 部署公布实际支持范围。                 |

## 验证记录

- `pnpm test --runInBand --runTestsByPath …` 首批覆盖移动路由边界、独立工具、远端配置与运行、移动流、推送、项目运行时和验证页，11 suites / 402 tests 通过。第二批覆盖 Codex adapter、回答卡片、外部 turn、Host 创建与工作区、Host 路由和 pinned fetch，7 suites / 299 tests 通过，1 跳过。现有用例分别覆盖组件与接口，未覆盖 F1–F3 的完整跨层路径。
- `pnpm audit:external-agent-runtimes` 退出码 0，运行目录与 DeepSeek Harness 认证清单均为最新生成结果。
- `pnpm exec playwright test --list --project=mobile-pixel-7 …` 成功列出独立 BYOK、远端会话控制、Host 失败提示、Squad 与推送的 14 个现有用例。运行命令用端口 3127、单 worker 和合成 fixture，开发服务因磁盘空间不足未启动完成。签名移动壳和真实运行时验证另列 V4。

## 2026-12-10 对抗性复审

### 新增问题

1. **F7 · P1 · Codex 阻塞式问答及 MCP 表单缺答案载荷。** 远端权限协议只能传允许、拒绝或单独的 elicitation 字段。Codex 将这些表单报告为带结构化问题元数据的权限请求，Host 回传时只构造 grant 与 option，导致自由输入及多字段回答丢失，MCP 表单可能以 decline 结束。通用 ACP 工具批准和 Pi elicitation 是独立路径。验收需同时覆盖自由文本、多字段、拒绝和秘密字段，并确保原 RPC 只结算一次。 [远端 schema](../../protocol/companion-request-schemas.json#L7829) · [Host 回传](../../lib/ai/agent/external/runtimes/remote/remote-run-service.ts#L1068) · [Codex 消费](../../packages/agent-codex/src/app-server-client.ts#L3614)
2. **F8 · P1 · 手机重启后可见会话与原运行脱节。** runId 在发送时生成，订阅及设备/Host 关联由内存持有。重开后的原生 watcher 接收带外事件和少量会话元数据，原 run 的流与运行中决定未由这个 watcher 接管。通用 Remote Sessions 则监听另一条 SDK 事件流。Host 重启会清空 native session 的内存归属。当手机保留 native ID 且未要求 reset 时，下一轮会在适配器尝试恢复前被拒绝。活订阅下同账号切 Host 和短暂断线有保留来源、回放和排序保护。验收应覆盖手机进程回收与 Host 重启，能找回原 run、终态、待办，或明确显示已中断。 [订阅来源](../../lib/ai/agent/external/runtimes/remote/remote-run-client.ts#L460) · [原生 watch](../../lib/ai/agent/external/runtimes/remote/remote-run-service.ts#L1823) · [续轮检查](../../lib/ai/agent/external/runtimes/remote/remote-run-service.ts#L1210) · [归属校验](../../lib/ai/agent/external/runtimes/remote/remote-run-service.ts#L1630)
3. **F9 · P1 · 结果未知时 Retry 可以再次启动。** Host 已接单后出现长断线或丢失接单响应，手机可能进入普通失败，清理临时回复并提供 Retry。再次点击使用新 runId。即使 Host 在原 run 活跃时拒绝并发，原 run 先完成而手机未见终态时，下一次请求仍可执行。已验证代码分支，尚无真实双执行记录。验收应在提交响应与终态分别丢失时，先查询原 run 再决定能否重试。 [RPC 等待及清理](../../lib/ai/agent/external/runtimes/remote/remote-execute.ts#L538) · [失败处理](../../hooks/chat/agent-chat-external-turn.ts#L459) · [Retry](../../components/chat/message-parts/turn-admission-badge.tsx#L87)
4. **F10 · P1 · 桌面 Host 外部 Agent 跳过项目运行环境放置。** 携带有效 Host 项目环境的会话也会命中 `!isHeadlessHost()` 的提前返回。桌面本地 Agent 入口则会读取项目环境并先做放置。因此“已配环境”不能推导出“手机启动的桌面 Host Agent 在这个环境运行”。该结论针对项目运行环境放置，外部 Agent 自有的进程隔离仍由原配置负责。验收需直接核对桌面和 Headless 实际启动位置，从 Host 配置中读取环境要求并在无法满足时给出明确结果。 [配对放置](../../lib/ai/agent/external/runtimes/remote/remote-run-service.ts#L578) · [桌面本地放置](../../hooks/chat/agent-chat-external-turn.ts#L317)
5. **F11 · P2 · 通用 Remote Sessions 无法保证续接原外部 Agent。** 列表可以打开同步过来的外部 Agent 记录。协商 HostState 后通用发送提交 `message.enqueue`，只接内置引擎的 HostState 调度会拒绝 Host 行上明确的外部运行轨道。如果外部选择只保存在手机，且 Host 默认使用内置引擎，跟进可能落到内置引擎。旧 Host 的直发分支调用 sidecar，也没有转入外部 Agent runner。应按运行轨道展示能力并引导到原 Agent 控制面。 [会话列表](../../components/mobile/remote-sessions/remote-sessions-list.tsx#L34) · [发送分支](../../hooks/data/use-remote-session-stream.ts#L512) · [HostState 门禁](../../lib/sync/host-state-service.ts#L521) · [设备级选择](../../lib/agent/session-runtime-choice.ts#L36)
6. **F12 · P2 · 内置审批的通知抑制存在前后台状态窗口。** 手机按 attach/续租发送可见性。后台切换发生在两次上报之间，且 Host 仍认为流就绪时，一次性的提醒可能被抑制。实测 Host 缓存前台时抑制，收到后台状态后恢复定向。真实 iOS/Android 的切换、冻结和重连顺序仍需设备验证。 [移动续租](../../hooks/data/use-remote-session-stream.ts#L285) · [Host 抑制条件](../../lib/companion/device-presence-registry.ts#L467)
7. **F13 · P1 · 手机续接已交接的代码可能打开原项目。** 桌面将代码交接至常开 Host 时，合法 checkout 的路径存入 Host 会话的 `workingDir`。交接完成后，从手机打开同步过来的会话并选用 Host 外部 Agent，Host 放置优先使用 executionContext、项目首个根目录或 Agent 配置目录，跳过交接路径。缺失或归属错误的 checkout 已在交接时安全拒绝。验收应在交接目录和原项目并存时核对实际 cwd。 [交接校验](../../lib/thread-handoff/host-dispatch.ts#L116) · [写入路径](../../lib/thread-handoff/service.ts#L351) · [Host 放置](../../lib/ai/agent/external/runtimes/remote/remote-run-service.ts#L547)
8. **F14 · P2 · 远程文件系统结果可能被显示成零改动。** Headless 在选定远端前先打开自己一侧的 Task Workspace，随后标记捕获不可用。聊天路径记录 Host 终止帧中的原因。Remote Sessions 的 Changes 页通过配对 RPC 只查当前 Host 的 Task Workspace 捕获台账，在有台账但没有补丁时会显示本回合没有改动。结果应按同一 run 的捕获状态区分零改动、不可用和仍在收集。 [运行顺序](../../lib/ai/agent/external/runtimes/remote/remote-run-service.ts#L1225) · [聊天侧记录](../../lib/ai/agent/external/runtimes/remote/remote-execute.ts#L468) · [读取补丁](../../components/mobile/remote-sessions/use-session-changes.ts#L178) · [空态](../../components/mobile/remote-sessions/session-changes-panel.tsx#L111)

### 修正后的交付顺序

先阻断敏感回答进入普通消息，并为阻塞与非阻塞表单建立可验证的答案通道。并行修复执行归属和运行回执，使 Host 在执行前确认项目 checkout 与环境，在结果未知时阻止无状态重试。随后补重开查询与提醒，通知打开后按同一 Host 的决策状态恢复。最后扩展 Agent 矩阵和任务聚合界面。

### 复审验证

- 两位独立审查者分别核对运行放置和跨设备续接。第二轮校正了 HostState 与旧 Host 直发的适用范围，以及审阅页的 Host 台账来源。主审逐项核实生产调用路径。没有运行真实账号、签名设备或 Agent 进程。
- `pnpm test --runInBand --runTestsByPath …` 重跑远程客户端、Host runner、外部执行、设备状态、通知、会话流、Host 创建和工作区，8 suites / 307 tests 通过。这批与首轮覆盖重叠。
- 第二批补跑 HostState、会话同步、Handoff 和 Changes UI，226 项通过、1 项失败。单独复跑稳定失败。用例预期没有 hunks 时不请求，fixture 却有不同的前后 hash。当前共享投影明确允许读取由保留 blob 重构的文本差异，这项失败不能作为远程文件修改丢失的运行证据。 [失败断言](../../components/mobile/remote-sessions/use-session-changes.test.ts#L210) · [文本可用性](../../lib/task-workspace/run-changes.ts#L126)
- 两个内存探针均使用合成标识及替身。一个穿过会话创建的正式入口，确认 Host 报接受时传送的 seed 只有项目 ID，没有执行上下文和外部 runtimeRef。另一个穿过 Host attach 和定向查询，在流仍就绪时对比缓存前台与上报后台两条路径。
- 核对了现有保护。活动订阅可钉住原 Host 并处理回放，重复的同一审批受到 Host 序列化和归属检查。已有 Headless 放置路径明确拒绝不可满足的环境。新的 runId、手机进程重建、Host 重启和桌面配对项目放置需要各自验证。 [拒绝分支](../../lib/sandbox/host-agent-placement.ts#L153)

## 2026-12-12 · 移动端 M01–M44 修复复核

用户要求“修复这些问题”。本轮沿用 Agent 和原生审计，新增的 M 编号对应复查清单。恢复完成时，空、部分和全量消息窗口必须保留历史，写入失败和未确认停止不能丢弃跟踪，旧推送不得结算新运行。用实际 Dexie 测试与原反例作对照。分享、通知和审批须覆盖切换归属、并行上传和乱序返回。针对命令历史以 5,000 条查询验证挂载规模及全量检索。设备生命周期与真实发布包另列验收，不从模拟层推定。

### 本次修复索引

沿用移动端复查的 M01–M44。下表记录工作区改动及测试边界。原文 2026-12-10 的 F 编号及当时的失败记录保留作历史依据。没有用未提交工作区中的其他改动判定这些问题已关闭。

| 编号 | 已处理的行为                                                                                                                 | 代码入口及复核重点                                                                                     |
| ---- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| M01  | 恢复只提交该轮消息增量。写入失败保留未解决状态。                                                                             | `lib/db/messages.ts` 和 `remote-run-client.ts`。空窗口、部分窗口、完整窗口和写入失败均有回归。         |
| M02  | 延迟通知不能清除新运行。原问题后已有其他提问时拒绝把旧回复追加到末尾。                                                       | `chat-session-gates.tsx` 优先处理当前跟踪记录，数据库事务复核父消息。                                  |
| M03  | 分享建会话、保存草稿使用开始时的账号和数据库作用域。                                                                         | `app/(app)/share-target/page.tsx`。等待期间换账号不会写入后一个账号。                                  |
| M04  | 移动通知页和通知中心按推送归属打开 Host。                                                                                    | `push-host.ts`。无法选中时保持未处理。跨库切换后原库记录可能仍为未读。                                 |
| M05  | 每个文件字段分别显示上传状态。待完成或失败时阻止审批，允许重选。                                                             | `pending-human-input-card.tsx`。覆盖并行和乱序完成。                                                   |
| M06  | 唯一 Host 撤销成功后再停队列及订阅。                                                                                         | `host-removal.ts`。撤销失败时仍可继续投递。                                                            |
| M07  | 推送监听初始化失败单独报告，其余入口继续启动。                                                                               | `companion-boot-provider.tsx`。深链、分享及返回键初始化仍执行。                                        |
| M08  | 配对绑定启动时的账号，切换后不写入新账号。                                                                                   | `pair-onboarding-client.tsx`。邀请已消费时提示重新配对。                                               |
| M09  | 重接先取运行正文和序号，再消费后续事件，结束时按 Host 正文校准。                                                             | `remote-run-service.ts` 和 `remote-run-client.ts`。前台补到终态后释放对应输入框。                      |
| M10  | 长按、编辑重发、重新生成受同一未确认状态约束。                                                                               | `message-action-sheet.tsx` 和 `agent-chat-edit-regenerate.ts`。检查后仍须用户明确重做。                |
| M11  | 检查执行位置、根目录、环境和版本支持，避免静默改用其他目录。                                                                 | `host-session-create.ts` 和 `host-state-store.ts`。覆盖创建及实际启动。                                |
| M12  | 不再从设备前台或流连接推断审批已呈现。                                                                                       | `needs-input-notifier.ts`。目前缺逐请求显示回执，前台也可能收到提示。                                  |
| M13  | 已下发后请求停止仍跟踪原运行，未确认时保存该轮标记。                                                                         | `remote-execute.ts` 和 `agent-chat-external-turn.ts`。覆盖中止、失联及本地失败。                       |
| M14  | 手动和自动查询均按原 Host 及运行处理失败、取消、完成和中断。                                                                 | `turn-admission-badge.tsx`。保留原运行来源，只在落盘后解除相应标记。                                   |
| M15  | 权威快照收起失效问答、审批和表单，保留其他运行及已答记录。                                                                   | `chat-decision-bridge.ts`。冷启动无内存登记时也关闭对应存储卡片。                                      |
| M16  | 远程会话可翻页，搜索覆盖完整本地镜像，增加状态、主机、执行环境和代码位置。                                                   | `remote-sessions-list.tsx`。查询范围限已同步记录。                                                     |
| M17  | Host 回传会话是否由原 Agent 持有，不能续接时禁用通用发送及分支入口。                                                         | `use-remote-session-stream.ts` 和 `remote-session-detail.tsx`。提示回原主机继续。                      |
| M18  | Changes 区分采集中、失败、不可用和确实无变更。                                                                               | `session-changes-panel.tsx`。旧台账用相同状态表示取消和不可捕获，合并说明。                            |
| M19  | 区分截断和中断，保留本地已有正文。                                                                                           | `remote-run-service.ts`。每会话保留最近至多 20 项，合计 1,310,720 个 UTF-16 代码单元。中断不自动重放。 |
| M20  | 发送前展示 Host 工具来源、图片和变更采集能力。                                                                               | `components/chat/composer.tsx`。实际能力仍取决于所选适配器和执行环境。                                 |
| M21  | 新列表结果优先，离线标记旧数据，恢复后刷新。                                                                                 | `pending-human-input-card.tsx`。旧请求晚到不会重现已处理卡片。                                         |
| M22  | Host 单独返回当前设备已答状态，重开后显示等待其他人。                                                                        | `desktop-write-source.ts`。保留 Host 的去重逻辑。                                                      |
| M23  | 敏感短文本遮挡，其他敏感字段提示，提交后卸载输入。                                                                           | `pending-human-input-card.tsx`。覆盖等待他人审批的界面。                                               |
| M24  | 启动区分网络在线和同步完成，失败表单独重试。                                                                                 | `companion-boot-provider.tsx`。含正常返回但 ok 为 false 的情况。                                       |
| M25  | 显式启动目标优先于旧分享，前台恢复可继续接收分享。                                                                           | `companion-boot-provider.tsx`。系统冷启动实际回调顺序待测。                                            |
| M26  | 标题贯穿分享深链、路由、预览及草稿。                                                                                         | `cognia-deeplink.ts` 和 `deeplink-router.ts`。覆盖文本及链接。                                         |
| M27  | 草稿必须确认已保存才释放源文件。                                                                                             | `chat-drafts.ts`。目标会话被删除时分享流程不报成功。                                                   |
| M28  | 以分享标识隔离页面复用，避免旧附件串入新分享。                                                                               | `share-target/page.tsx`。热分享文件及文本切换已做组件验证。                                            |
| M29  | 按相机恢复回执去重。                                                                                                         | `use-composer-camera-recovery.ts`。草稿已提交后相同回执不再重复添加。                                  |
| M30  | 登录回调只消费对应尝试。                                                                                                     | `oauth-login-button.tsx` 和 `packages/provider-core/src/providers/oauth.ts`。旧结果不能清除新登录。    |
| M31  | 从系统设置返回并重新取得权限后补调度备份提醒。                                                                               | `companion-boot-provider.tsx`。系统实际闹钟和通知投递待测。                                            |
| M32  | 配对前说明可信连接路径及恢复方式，保留连接校验。                                                                             | `discover-step.tsx`。没有新增自签名纯局域网的原生信任能力。                                            |
| M33  | iOS 增加 Associated Domains、分享扩展、共享文件收件箱、Capacitor 桥和发布校验。`public/_worker.js` 直接返回 Apple 关联文件。 | `mobile/ios/App/CogniaShare/`。主应用下次打开或回到前台接收分享。外部发布配置见下方。                  |
| M34  | 读取 V2 时保留旧 V1 记录，指引重新授权。                                                                                     | `credential-book/stores.ts`。未自动恢复旧授权，实际 V1 分发范围待查。                                  |
| M35  | 从“我”进入 /agents 及其子页时保持 Tab 选中。                                                                                 | `mobile-tab-bar.tsx`。有路由归属回归。                                                                 |
| M36  | 命令历史每页 50 条，搜索覆盖保留窗口，翻页回到列表开头。                                                                     | `mobile-command-history.tsx`。浏览器中查到第 5,000 条并可清空返回首页。                                |
| M37  | 镜像与源端共用 5,000 条上限，在同步事务内裁剪，旧镜像读入也限量。                                                            | `handlers/terminal-history.ts` 和 `lib/db/terminal-history.ts`。两轮滚动淘汰及超限读取已测。           |
| M38  | 实际进入视口的通知批量标记，避免每条入库都重新提交其余条目。                                                                 | `notification-feed-mobile.tsx`。视口外记录保持原状态。                                                 |
| M39  | 六张修订表的初次同步每页最多 500 条，保留起始修订位置并追补分页期间的写入。                                                  | `desktop-sync-source.ts`。会话来源历史查询并发上限为 8，保留原读者投影逻辑。                           |
| M40  | 共享文件读取减少 Blob 和 FileReader 临时副本，iOS 扩展分块复制。                                                             | `share-intake.ts`。附件草稿仍可能同时保存 6 × 10 MiB 字节，低内存设备峰值未测。                        |
| M41  | 修正 Me 子页测试路径，补全入口与图标资源清单对应。                                                                           | `sub-page-shell.test.tsx` 和 `icon-manifest.json`。按当前可见项检查。                                  |
| M42  | 用实际委派配置和镜像回执验证单 Agent、团队及工作流。                                                                         | `connector-policy-sheet.test.tsx`。保留单 Agent 后台委派。                                             |
| M43  | 修复原生签名断言及配置相对导入基准。                                                                                         | `android-native-policy.test.mjs` 和 `mobile-config.test.mjs`。移动脚本复跑。                           |
| M44  | Android CI 调试构建复用同一次 mobile 导出，新增导航及分享草稿重载验证，定时和手动任务启用长会话门槛。                        | `.github/workflows/test.yml`。本地已检查工作流契约及用例发现，整包和 CI 执行待验。                     |

### 2026-12-12 验证结果

- **工作区**　从 `f0a800081e` 开始，复验时为 `7c30ad1dd4`。共享工作区存在大量并行修改。保留原工作树，未暂存、提交或部署。
- **回归**　开启 `DB_QUERY_BENCHMARK=1` 后，移动、Host、恢复、数据库、同步与相邻 UI 范围内的 289 套 Jest 共 5,289 项通过，无跳过。分享页另含在原生侧 11 套 305 项验证中，各组有重叠。若干已有 React act 日志仍可见。
- **工程检查**　根 TS 检查、移动工作区类型检查、分组 ESLint、静态导出检查、i18n 生成、生成一致性及文案检查通过。Android 站点关联测试使用 `integrations/cognia-services.json` 锁定修订的 Worker 文件，在独立目录运行，移动脚本 246 项通过，无跳过。Pages 路由 6 项通过。独立 i18n 复查核对了 34 个新增键和双语分片。
- **对抗性复查**　复现了停止时未保存未知标记，以及前台查询已完成但输入框仍显示生成中。补测了无内存登记的旧表单、恢复运行前文及失去本地运行记录时的再查询路径。上述入口已修改。对于无法由原消息 ID 或显式运行标记定位的旧记录，禁止凭最后一条消息猜测归属。
- **命令历史**　5,000 条同项目合成命令，Chromium 158，Pixel 7 视口，生产 React，模拟查询和翻译，简化样式，三轮中位数。DOM 元素从 100,011 降为 1,015，挂载同步耗时从 481.3 ms 降为 5.5 ms，匹配全量的一次输入从 208.4 ms 降为 2.6 ms。三轮均能进入第二页、找到最后一条、清空后返回第一页。未计真机 WebView、数据库取数或完整输入到绘制时间。
- **同步**　使用真实同步读取函数和 fake-indexeddb，以短标题合成 1,000 和 10,000 条会话。完整首包分别为 74,176 和 740,177 字节，游标首包为 37,287 和 37,288 字节，各 500 条。旧实现首批来源会话读取并发实测 500，修复后回归上限 8。先测分页时，万条数据首包读取两次约 90 和 118 ms。先测完整扫描再测分页时约 4.31 秒，受执行次序和环境影响明显。只据此确认包体、读取数量和并发上限，真机峰值与首屏耗时待测。
- **iOS**　分享扩展通过无签名独立编译，桥接使用 Capacitor 8.6.0 类型检查。另有 Swift 本地文件读写、大小边界及过期测试，签名、工程配置和版本共 67 项检查通过，版本镜像 16 项一致。原先 Pages 对 Apple 关联文件返回 302，现对签名主应用 ID 返回 200 JSON，缺配置时返回 404。
- **发布待验**　按 [iOS 配置](../../mobile/IOS_BOOTSTRAP.md) 注册扩展，主应用与扩展启用 `group.com.cognia.mobile.share`，主应用启用 Associated Domains，重新签发两份描述文件，配置 `IOS_SHARE_PROVISION_PROFILE_BASE64`。分享站点的 Cloudflare Pages 需配置 `SHARE_IOS_APPLICATION_ID`，使用签名主应用的 application-identifier，并重新部署。未修改线上站点及开发者账号。参见 [Apple 的关联声明格式](https://developer.apple.com/documentation/bundleresources/applinks/details-swift.dictionary)。
- **整体验收边界**　Playwright 发现 4 个 mobile 导出用例，含导航、分享草稿保存及重载、两条长会话性能用例。工作流新增契约通过。没有可用的已连接设备及真实配对 Host。先前全应用试跑在账号准备阶段超时并遇到磁盘不足。未验证当前整包、签名发布、真机低内存、锁屏通知、相机恢复和跨设备执行。
- **其他检查**　工作流契约 52 通过、4 失败，使用起始提交的工作流与配置单独复现同样四项，涉及 Agent 镜像标签、生成物排除、Playwright helper 的 Jest 项目归属及 report.yml 缓存。仓库同目录测试检查另报并行修改的 `src-tauri/src/pi_sessions.rs` 缺测试。未变更这些逻辑及检查基线。

本次本地记录在 `.cache/mobile-fixes-20261212/` 的 `fullmobile.log`、`browser-final.log`、`m39-bounded.log`、`m39-cold.log`、`scripts-pinned.log`、`aasa.log`、`playwright-final.log`、`workflow-before.log` 等文件。原生、生命周期与执行路径的分组记录在 `.cache/mobile-review-20261212/`。这些缓存仅供本次本地复核。
