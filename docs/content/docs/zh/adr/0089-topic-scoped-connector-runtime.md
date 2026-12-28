---
title: "0089 — 话题级 IM 会话运行时"
description: "为 IM 连接器提供持久化的话题隔离、激活、派发、恢复与能力降级展示。"
---

# ADR 0089 — 话题级 IM 会话运行时

- **状态：** Accepted
- **日期：** 2026-07-22
- **Schema：** Dexie v120
- **替代范围：** ADR-0009 的内存入站 FIFO/恢复机制，以及 ADR-0025 的执行进度展示路径

## 背景

一个 IM 群并不等于一个会话。飞书群可以同时包含多个话题；每个话题都必须拥有独立的上下文、回复锚点、历史窗口、执行队列、审批和进度卡片。拆解 `conversationKey` 反推投递目标、拉取整群历史、或在执行前提交去重记录，都可能造成跨话题泄漏或崩溃后丢消息。

## 决策

核心代码将 `conversationKey` 视为不透明稳定标识。适配器提供 `ConversationAddress`，每次入站事件刷新持久化的 `ConversationDeliveryTarget`，其中包含适配器自有引用、来源消息与最新回复锚点。会话、执行绑定、历史、卡片、回调、审批和主动发送统一解析此目标。

入站消息先创建持久化任务，再由 `ConnectorBus` 结合适配器默认值、话题覆盖、激活状态、身份和 readiness 执行准入。策略包括 `mention_each`、`mention_activates`、`always` 和 `direct_only`。飞书话题默认首次 @ 激活，24 小时按真人消息滑动过期；父群与其他话题互不影响。免 @ 必须通过显式探测：管理员确认控制台配置后启动探测，运行时实际观察到未 @ 的群消息才标记 `all_messages_verified`。

`connectorInboundJobs` 是入站执行的事实来源。`queue` 保留每条独立 FIFO turn；`steer` 仅在当前运行时与阶段明确支持安全注入时使用，否则原始消息和附件会持久化，并在最早安全边界逐条重放。运行租约过期会进入 `recovery_required`，不会假设模型或工具副作用可恢复。

历史新接口接收完整 target 和强类型 cursor。飞书只接受时间戳/page token，按群分页后在本地严格过滤目标 `thread_id`；消息 ID 永远不会被当作时间戳。

展示统一到 durable execution presentation runner，删除未接线的 `TurnActivityDispatcher`。每个适配器声明 `ConnectorRuntimeCapabilityMatrix`；隔离、身份、授权、去重、持久化派发与恢复不可降级，只有流式/卡片/编辑等展示能力可以显式降级。

飞书 CardKit 使用稳定 element ID。文本预览走流式内容更新，阶段和按钮走组件更新，结构变化与最终冻结才使用整卡替换。每次 mutation 先持久化 `{sequence, uuid, operation}`，成功确认前重试必须复用；`200810`、序列冲突、实体缺失/过期、30 KB 限制和 14 天有效期均分类处理。

## 修订 — 2026-12-28（谁可以回复，以及已停用的连接）

- **人工接管在任何入口都会让 AI 停下。** 会话的回复策略（`lib/connectors/held-reply.ts:readConversationReplyPolicy`）在生成过程中、入队时和真正发往平台之前都会重新读取。一旦由人来回复，就中止生成，已写完或已排队的回复立即改为草稿；如果会话只是要求先看再发，则让回复写完并存为草稿。正在运行的 `/goal` 会暂停，摘要会停止。已经送达一部分的回复不改为草稿：任务保留剩余部分，由人决定是否续发。AI 写的出站任务带有 `aiReply`，指明由哪个会话的策略决定；人工、工作流和命令发出的消息不带。
- **已停用的连接保持安静。** 消息照常入库，SLA 照常计时并提醒内部人员，但不会交给 AI、Bot 或工作流，不向外发送，升级动作也不改动会话。`AdapterInstanceRow.offPeriod` 记录停用时段和对它的决定：`until` 表示还没人决定，`continuedAt` 是最近一次选择继续处理的时间，`recordUntil` 之前的内容永久只留作记录。由重新启用的人选择；如果是其他途径启用的，这部分继续等待并提示选择，新消息照常处理。被保留的消息（`ConnectorInboundJobRow.keptWhileOff`）恢复处理时与到达时一致：附件完整，排在同一会话的新消息之前，不再重复计入限流，也只交给当时正在监听的工作流。
- **工作只交给原本的对象。** 入站消息只交给接收时正在监听的工作流触发器（`automationFanOut.workflowTriggers`）。迟到的 Squad 结果回到它自己的会话；会话或指定成员已不存在时，转为待办并写明原本要给谁。
- **没有消息 ID 的 2xx 应答不算送达。** 记为 `delivery_unknown`，由人核对。只有能识别重复请求的平台（Matrix 事务）才会重试。

## 结果

- Dexie v120 新增 `connectorConversationStates` 与 `connectorInboundJobs`。
- 激活策略与运行中派发模式（`queue` / `steer`）相互独立，默认 `queue`。
- 话题是共享协作上下文，但每条消息保留真实发送者身份。
- 静态机器人菜单只承载 status/new/help；CardKit 是持久进度面。跟随气泡通过 `push_follow_up` 仅在机器人单聊作临时增强，群聊/话题明确降级为 CardKit 按钮。
- 第三方适配器可以降低展示丰富度，但必须显式声明，并在远端无幂等能力且结果不确定时进入 reconciliation，而不是自动重复发送。

## 修订 — 2026-08-18（ADR-0131 跨壳收件箱中继）

中继逼出的两点澄清：

- **引用回复与后续气泡相互独立。** 引用决定出站消息是否引用触发它的那条消息；后续气泡决定多段回答如何拆分。中继的人工回复通过 `connector_enqueue_outbound` 原样携带 `replyTo`，因此手机回复的引用行为与桌面回复完全一致。
- **入站"可通知性"现在是共享谓词。** `lib/connectors/inbound-notifiability.ts:isNotifiableInboundEvent`（从通知中心桥抽出）是桌面通知路径与中继 `connector://message-added` 推送共同查询的对象。编辑、删除、表情回应以及机器人自己的出站回声只在一个地方被排除，因此两个面永远不会对"什么算新消息"产生分歧。

