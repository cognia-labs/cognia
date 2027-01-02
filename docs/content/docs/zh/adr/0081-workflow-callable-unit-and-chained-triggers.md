---
title: ADR-0081 — 工作流可调用单元收敛与链式触发
description: 所有已发布工作流统一由一个共享类型化 runner 执行（避免工具已声明但无法执行），工作流技能保证 runner 在会话内可用，trigger.workflow.completed 以深度与自触发防护实现解耦的工作流链。
---

# ADR-0081 — 工作流可调用单元收敛与链式触发

**状态**：已接受（2026-07-17）

## 背景

发布一个工作流（ADR-0011，`lib/workflow/CONTEXT.md` 的 D5）会登记三个调用面：类型化 agent 工具、类型化 `flow.subworkflow` 目标、以及 `kind:"workflow"` 的技能目录条目。其中两个调用接口与实际实现不一致：

1. 生成的技能正文指示模型调用每工作流的 `wf_<slug>` 工具，但**全库没有任何代码注册它**——真正的 runner 是通用的 `wf_run_workflow_typed`（按 name 参数分发）。启用工作流技能的模型被指向一个幽灵工具。
2. 启用 `kind:"workflow"` 技能既不特判渲染，也不保证 runner 工具在会话中——图能否被调用完全取决于 `cognia-workflow-ai` 插件恰好处于启用状态。
3. 没有原生的「工作流 A 完成 → 启动工作流 B」联动。唯一的组合方式是 `flow.subworkflow`（父运行内嵌子运行）和一条狭窄的调度器事件任务路径。

## 决策

1. **一个共享类型化 runner，不注册每工作流工具。** `wf_run_workflow_typed`（名称与定义的唯一来源是 `lib/workflow/publish/runner-tool.ts`，插件注册与所有其他表面共享它）是已发布工作流的调用面。`published.toolName`（`wf_<slug>`）仅作展示。执行核心位于 `lib/workflow/publish/run-workflow-typed-tool.ts`；插件注册只是薄包装。
2. **图体技能自愈并保证 runner 可用。** `renderSkillsSection` / `renderSkillsCatalog` 特判 `kind:"workflow"`：正文/目录行在渲染时由工作流名重新推导（修复前存量行里指向 `wf_<slug>` 的旧正文无需迁移即自愈），并以精确的 `{ "name": … }` 调用形态指向共享 runner。`lib/claude/build-options.ts` 的技能→工具投射在工作流技能激活且插件未提供时自动补齐 runner 清单项（在语义裁剪之后追加，不会被裁掉）；插件解析未命中时, `lib/claude/plugin-tool-ipc.ts` 直接执行共享核心。修订（2026-11-08，ADR-0250 §14）：这一保证现在是 workflow 模块的工具贡献（`lib/workflow/agent-tools.ts`，`precedence: "fallback"`），工作流技能激活或处于 `ultracode` 档时提供；上述两个文件都不再提到 runner。
3. **`trigger.workflow.completed` 链接解耦的工作流。** 编排器在每个真实终态（succeeded/failed——含校验、preflight、排序失败）经 `lib/workflow/runtime/workflow-completion-fanout.ts` 火并遗忘地发布完成事件。匹配的订阅（可按来源 `workflowId` 与结果 `status` 过滤）经由规范触发桥分发，载荷为 `{ workflowId, workflowName, runId, status, output?, error?, chainDepth }`。
4. **防环/防风暴。** 链深上限 `MAX_WORKFLOW_CHAIN_DEPTH`（10），通过触发载荷（`chainDepth`）继承；工作流永远不会触发自身（即使订阅未加过滤）。只有正式运行（按不可变部署准入、带 `executionBinding` 的运行）才发布完成事件：草稿与编辑器运行（包括完整预览）永远不会启动已发布的下游工作流或 Bot。catch 子运行（`suppressCatch`）与局部运行（`startStepId` / `restrictToStepIds`）同样不发布。订阅所指的工作流是事件来源而非依赖，准入时不锁定它，来源撤销发布也不会阻断订阅方自己的入口。
5. **事件等待成真。** `flow.wait` 的 event 模式在进程内 wake 总线（`subscribeWake`）上阻塞，键为用户声明的 `eventKey`（缺省为运行级 `runId:stepId`），可选超时；`wf_emit_workflow_event` 是 agent 可达的唤醒源。订阅前到达的事件被丢弃，不排队。

## 影响

- 模型启用任何已发布工作流技能都能实际执行图——指令、清单与执行兜底对同一个工具名达成一致。
- 「A 完成 → 跑 B」通过在 B 中放置 `trigger.workflow.completed` 节点表达，B 不再内嵌于 A 的运行、预算或错误策略。
- 校验现在拒绝所有环（配套的 topo-sort 变更）：旧的「授权回边」容忍度让永不迭代的图通过校验。迭代唯一由 `flow.loop` v2 容器表达。
- 链式载荷携带来源运行的完整输出；消费方经 `$trigger.payload.output`（或触发节点自身的透传输出）读取。

## 修订（2026-12-23）：启动输入只在一处读取

手动启动的运行有两种输入位置：IM、配对设备、调度器和编辑器把输入直接作为 payload，HTTP API、MCP、类型化 runner、应用和 `flow.subworkflow` 则放在 `payload.input` 下。同一个引用无法在所有入口生效，写错的那个会静默解析为空。

- **启动输入统一用 `$trigger.payload.<字段>` 引用，适用于所有入口。** 运行开始时，`withStartInputs`（`lib/workflow/runtime/start-inputs.ts`）把输入放到步骤所见的 payload 上。运行记录仍保存入口传来的原始 payload，供重试、恢复和应用绑定读取。声明的 schema 也按同一读法校验。
- **`$trigger.payload.input.<字段>` 继续可用**，以此保存的工作流无论从哪个入口启动都能运行。
- **输入优先于入口附带的同名记录**（`source`、`appId`、`depth` 等）。引擎代码从运行记录或谱系读取这些值：子工作流深度按谱系计算，`trigger.manual` 上的 `chainDepth` 与 `correlationId` 被忽略。
- **名为 `input` 的启动字段**同样用 `$trigger.payload.input` 读取。声明了该字段的工作流经 API 启动时，得到的是该字段的值，不再是整个输入对象。
- **编辑器在运行前询问已声明的输入**，桌面端、手机端以及针对配对 Host 的运行都是如此（`workflow_preview_run` 接受可选的 `inputs`）。手机工作流库的「运行」同样会询问，问的是已发布版本的输入（`runInputSchema`）。
- **命令行里的输入写作 `--字段 值`**，用于聊天里的 `/workflow` 和终端里的 `/workflow run`（`lib/workflow/definition/input-args.ts`）。值一直读到下一个 `--字段`；字段名不存在或值的类型不对时不会启动。命令里没写全的用表单补填；没有必填项时，单独写 `--` 可跳过表单。

## 修订（2027-01-02）：环境与链深度贯穿所有启动方式

草稿预览可以启动已发布的子工作流，而子工作流自己的完成事件会到达生产环境；staging 运行也被当作生产运行通知出去。循环保护把触发器和子工作流分开计数，同时使用两者的循环永远达不到上限。

- **预览标记会继承。** `lineage.preview` 标记草稿启动的一切，包括子工作流；带标记的运行不发出通知。staging 运行的子工作流解析 staging 部署。
- **只有生产运行会通知完成。** 工作流、Bot 和定时任务统一由 `isFormalProductionWorkflowRun` 判断。
- **链深度只有一个。** `chainDepthOfRun`（`lib/workflow/runtime/event-cause.ts`）读取触发器携带的深度或谱系继承的深度，子工作流会继续传递。
- **通知可靠交付。** 结束运行的事务同时在 host 派发队列写入一行 `workflow-completion`（`lib/workflow/runtime/workflow-completion-delivery.ts`），取代原来发出即忘的调用。监听方按运行识别事件，重复通知不会重复启动。

## 参考

- `docs/plans/2026-07-16-workflow-linkage-remediation.md` —— 驱动本决策的审计。
- ADR-0011（工作流子系统）、ADR-0022（并发）、ADR-0034（错误分支）。
