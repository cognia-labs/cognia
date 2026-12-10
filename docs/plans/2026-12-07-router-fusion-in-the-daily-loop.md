# Router+Fusion 投入日常编码循环

日期：2026-12-07
关联：ADR-0188（Router+Fusion）、ADR-0268（日常编码驱动）、`docs/plans/2026-12-06-coding-daily-driver.md`

## 背景与决定

ADR-0268 §11 原定删除 Fusion、Council、Ensemble。2026-12-07 使用者改为：

1. **保留 Router+Fusion，并让 Cascade/Panel 在 Claude Code 和 Codex 线程上也能运行。**
2. **Council 和 Ensemble 并入 Panel**，删除 `lib/ai/council`、`lib/ai/ensemble` 的独立实现，入口改走 Panel。
3. **宗旨：** 死代码直接删除；保留的功能必须有真实入口、合理默认值、可发现的配置，并在使用者实际使用的引擎上端到端可用。不以「收进高级设置」或「标为休眠」作为终态。

## 现状（调查结论）

- 全部默认关闭。入口只有「设置 → 提供商 → 路由 → Router + Fusion」：一个总开关加六个分面开关（`packages/router-fusion/src/settings/settings.ts`）。
- Codex 和外部 Agent 完全绕过：外部运行时的回合会强制关闭 gate（`lib/claude/build-options.ts` 中的 router-fusion gate）。
- Claude Code 线程选 Cascade/Panel 时，回合会变成渲染进程里的纯文本 AI SDK 调用（`lib/router-fusion/calls/role-call-executor.ts`）。这需要提供商 API key，Claude Code 登录用不上。
- fusion 答案行没有 `run.providerId`（`lib/router-fusion/db/session-transcript.ts` 的 `answerMessage`）。`laneMemoryOf` 因此返回 null（`lib/chat/turn-route/history.ts`），下一回合的 Claude Code 会话看不到这次交流。
- 打开 `chat` 账本会关闭 Claude Code 的重试和备用模型，订阅渠道却按零价估算，收益接近零。
- 验收配置（acceptance profiles）的审批界面锁在总开关后面（`components/router-fusion/delegate-acceptance-profiles.tsx`）。但以下几处在用它：
  - SCM 变更检查（`lib/scm/runtime.ts`、`lib/scm/verify/changeset-checks.ts`）；
  - Agent Team 的必需检查；
  - harness 任务检查编辑器。
- 角色别名 `fast` / `balanced` / `powerful` 需要映射到不同模型，Panel 才有意义。界面上没有任何提示。
- 死代码与不会生效的部分见「R1」（清单来自代码核对）。

## 可复用的现成部件

- **单回合 LLM 客户端：** `lib/ai/headless-turn-llm-client.ts` 在一个不持久化的会话 id 上跑一回合（`runAndCaptureAssistantReply`），订阅凭证留在宿主侧。
- **外部 Agent 单回合：** `runAndCaptureAssistantReply` 遇到外部 Agent 的 provider id 时走外部运行时，Codex 单回合可以复用。
- **角色调用契约：** `packages/router-fusion/src/workflows/ports.ts` 的 `RoleCallExecutor`。部署 id 形如 `provider::model`。账本、预留、结算、重放全部在执行器外面，执行器只负责一次调用。
- **执行器注入点：** `lib/router-fusion/runtime/orchestrator-host.ts` 接受 `deps.executor`。

## 阶段

### R0　记录决定

- ADR-0268 §11 改为：Router+Fusion 保留并扩展；Council/Ensemble 并入 Panel。并在实现记录中加条目。
- ADR-0188 写修订：说明引擎角色后端、聊天面的新位置、默认值的变化。
- 本计划和 `2026-12-06-coding-daily-driver.md` 的 P3.5 改为指向本计划。

### R1　删除死代码

依据代码核对清单逐项删除，连同测试、设置键、i18n 键和文档一起删，不留兼容层。已知候选（待清单确认）：

- `runCaptureWithFusionAction` / `cap.fusion`（`lib/ai/agent/execution/run-and-capture.ts`）：没有调用方传 `cap.fusion`；
- 永远不会被选中的动作（如 `cascade_code`）；
- 在聊天中永远匹配不到的动作（如 `cascade_verifiable`）；
- 不改变任何行为的 learned-router 晋升逻辑。

### R2　验收配置归入项目（已完成，2814152f13）

- 审批界面移到工作区页面的「环境」标签（`components/workspace/workspace-acceptance-profiles.tsx`），不再依赖总开关；它服务的是 SCM 检查、Agent Team 检查和 delegate。
- 修正 `lib/project-environment/workspace-config-trust.ts` 中「只有 Router + Fusion 调用」的过时注释。

### R3　引擎角色后端（已完成）

- 新增两种部署：`claude-code::<model>` 和 `cognia:external-agent:<agentId>::<model>`（`lib/router-fusion/engine/engine-lane.ts`）。
- 一个按部署前缀分发的执行器：
  - 引擎部署走 `runAndCaptureAssistantReply`，使用不持久化的会话；
  - 其余部署照旧走 AI SDK。
- 每个角色调用是一个**只读回合**：
  - 在线程的工作目录里运行；
  - Claude Code 用计划/只读权限，只给 Read、Grep、Glob、WebSearch、WebFetch；
  - Codex 用只读沙箱，审批策略为 never；
  - 角色的 system 消息作为系统提示，其余消息拼成一次输入。
- JSON 输出沿用 `jsonSystemInstruction`，由工作流负责校验。
- 引擎部署不提供 Cognia 的「只请求不执行」工具。引擎自带的只读工具代替它们，因此 Panel 成员可以真实地查看代码库。
- 用量从回合结果进入账本。订阅渠道按零价、`estimated` 记账。
- 凭证跟随线程的账号通道（ADR-0268 P1.3），不需要渲染进程持有 API key。

### R4　官方引擎线程上的聊天（已完成；Direct 不经 chat 账本一项随 R7 的 seal 改动完成）

- fusion 芯片在 Claude Code 和 Codex 线程上也显示（Auto / Direct / Cascade / Panel），并说明当前角色映射。
- 默认角色映射跟随线程引擎：
  - Claude Code：`fast` = Haiku，`balanced` = Sonnet，`powerful` = Opus；
  - Codex：使用其配置中的模型；
  - 装了 Codex 的 Claude Code 线程，Panel 可以跨引擎组队。
- 使用者可以在设置里改。设置页提供一步完成的别名配置（`router-fusion-role-models.tsx`：列出每个角色别名在密钥、Claude Code、Codex 上对应的模型，评审团无法安排两个模型时警告，一键补全缺少的别名）。
- fusion 答案带上 lane memory，下一回合交接给该线程的引擎会话。
- Auto 判断「回合需要工具」时计入引擎自带工具。
- 在官方引擎线程上，Direct 就是普通回合，不经过 chat 账本。

### R5　Council / Ensemble 并入 Panel（已完成）

- `/council`、Squad 自动编排中的选项、工作流节点改为发起 Panel 运行，共用账本、角色别名和运行记录。
- 删除 `lib/ai/council`、`lib/ai/ensemble` 及其提示词条目和测试。

### R6　多模型变更审查

- 在 SCM 变更审查（`lib/scm/review/review-changeset.ts`）中，把 Panel/Cascade 作为可选审查方式，使用同一套角色映射，在变更卡片上显示结果。

### R7　账本默认值（已完成）

- 默认打开 `utilityLedger` 和 `agentsWorkflows`，作为用量观测；总开关默认打开，普通聊天、网关和 companion 路由仍需手动开启。
- 显式的 Cascade、Panel 和融合动作只需总开关（`routerFusionExplicitGate`），已开始的运行按同一道门停止和审批（`routerFusionRunGate`）。
- chat 账本跳过 Claude Code 和订阅渠道，保留重试与备用模型；envelope 模式整条链（sidecar hook、观测调用入账、卡片上的通道行）已删除。

### R8　其余部分逐项定案

实验与 shadow router、LLM 分类器、动作目录编辑器、手机端选择器、`cognia/*` 模型、Run API：死的删除；活的给出真实入口并确认能端到端走通。不留「仅高级设置可见」的半成品。

`pnpm audit:router-fusion-gate` 目前还有两处既有违规：`lib/execution/run-budget-rail.ts` 静态引用引擎包，`lib/prompts/catalog.ts` 静态引用角色提示词。R8 结束时这道门必须全绿。

## 测试

- 引擎执行器：部署分发、只读回合的选项、用量入账、失败分类、取消。
- 官方引擎线程上的 Cascade/Panel：芯片、角色映射、答案的 lane memory 与交接。
- `/council` 等入口走 Panel。
- 验收配置不需要总开关也能审批。
- 删除后运行 `pnpm audit:modules`、`pnpm audit:colocated-tests`、`pnpm audit:router-fusion-gate`。

## 待最终统一验证

- 真实 Claude Code 订阅和 Codex 上各跑一次 Cascade 与 Panel，各跑一次多模型变更审查。
- authoring kit 重钉（如果改动了 plugin-contract）。
