# AI SDK 状态图复查 · 2026-12-13

本报告是[首轮 65 项审查](2026-12-13-ai-sdk-chain-audit.md)的时序补充。范围为 Cognia 当前开发工作区 `7da5ab390f` 及并行未提交改动，AI SDK 7.0.163。仅做离线复查，未修改产品代码。

**最先修复的是已受理但还没开始执行的轮次。** 等待手动压缩时，Host 已经接受下一条提问，侧车却仍把自己视为空闲。此时停止会被清掉，恢复历史可以覆盖提问，关闭会话可能只通知资源释放。同一个状态缺口引出三种用户可见的错误。

| 分类         | 数量 | 范围                                                        |
| ------------ | ---: | ----------------------------------------------------------- |
| 新增离线复现 |   13 | ST01–03、ST05–14。7 项 P1、6 项 P2                          |
| 条件性风险   |    2 | ST04 和 ST15。均为 P2，需要特定调度窗口或故障注入           |
| 首轮问题扩展 |    2 | ST16 扩展 C06，ST17 扩展 S09，均为 P1。合并统计时不重复新增 |

P1 优先处理错误执行、输入丢失、请求归属或终态问题。P2 涉及较窄的时序、状态展示和统计偏差。优先级只表达修复建议。按可分别验收的行为计数，同一根因可能对应多项。

## 1. 会话与轮次

下图给出建议的状态约束。会话拥有压缩和资源释放，轮次拥有输入、取消和结果。后台压缩不应改变已经受理的输入，也不应被另一个轮次清掉取消状态。

```mermaid
stateDiagram-v2
  [*] --> Idle
  Idle --> Compacting : 手动压缩
  Idle --> Running : 受理请求
  Compacting --> Queued : 受理 B
  Compacting --> Idle : 压缩结束
  Queued --> Running : 压缩结束且 B 仍有效
  Queued --> Stopped : 停止 B
  Queued --> Closed : 关闭并明确结束 B
  Queued --> Queued : 拒绝或延后恢复历史
  Running --> Stopped : 停止
  Running --> Settling : 已接受最终结果
  Stopped --> Settling : 结清已知用量
  Settling --> Idle : 清理完成
  Idle --> Closed : 关闭
  Closed --> [*]
```

| 观察点                       | Host 已有待处理轮次 | 侧车 active | 实际影响                         |
| ---------------------------- | ------------------- | ----------- | -------------------------------- |
| A 清理后                     | 否                  | 否          | 正常复用                         |
| B 等待空闲压缩               | 是                  | 否          | 发送检查视为忙，恢复接口视为空闲 |
| B 已发 session_ended，清理中 | 否                  | 是          | 调用方已得结果，复用检查仍拒绝   |
| B 清理后                     | 否                  | 否          | 正常复用                         |

不要简单把两个布尔量合并。等待执行与已发布结果的收尾都需要独立语义。按轮次保存不可变输入，轮次终态只写一次，会话资源另行结清。

### ST01　停止后仍执行排队消息（P1，新增复现）

`开始压缩 → 收到 B → 停止 → 压缩退出`　样本 `host.compactStop`，参照 `host.compactSend`。

A 已结束。B 在手动压缩期间被接受，turnPending=true、active=false。中断使压缩失效，runTurn 醒来后把 cancelled 清零，模型仍拿到 SECOND。

**建议验收**　把 B 的取消状态绑定到 B 自身。等待结束只启动仍有效的 B，停止后零次新调用且只发一次中止终态。

[sidecar/src/host/index.ts:231-242,461-475](../../sidecar/src/host/index.ts#L231) · [sidecar/src/host/sessions/lifecycle.ts:397-403](../../sidecar/src/host/sessions/lifecycle.ts#L397) · [sidecar/src/runtimes/ai-sdk/index.ts:1024-1046,1146-1154,2660-2668](../../sidecar/src/runtimes/ai-sdk/index.ts#L1024)

### ST02　恢复历史覆盖已受理的提问（P1，新增复现）

`开始压缩 → 收到 B → 恢复旧历史 → 模型读取`　样本 `host.compactRestore`，参照 `host.compactSend`。

先向 conversation 写入 B，再等待 idleCompaction。restoreConversation 只看 active 和 closing，返回 true 并覆盖列表。模型收到 RESTORED，没有 SECOND，B 仍以 success 结束。

**建议验收**　把恢复限制在没有待处理轮次的空闲态。将用户输入随轮次排队，取得执行权后才提交。验证恢复与发送两个先后顺序。

[sidecar/src/runtimes/ai-sdk/index.ts:1146-1155,2660-2668,2836-2847](../../sidecar/src/runtimes/ai-sdk/index.ts#L1146) · [sidecar/src/host/sessions/lifecycle.ts:412-434](../../sidecar/src/host/sessions/lifecycle.ts#L412)

### ST03　关闭会话时排队轮次没有结束通知（P1，新增复现）

`开始压缩 → 收到 B → 关闭 → 释放`　样本 `host.compactClose`，参照 `host.normal`。

B 已受理但还未发 executor_started。关闭后只有 A 的 session_ended。B 收到 turn_settled 和 session_disposed，缺少中止或拒绝结果。Rust 将执行器释放与未启动轮次拒绝分开处理。未验证桌面端是否长期残留。

**建议验收**　按 turnId 结清每条已受理输入。未启动的 B 发明确未启动终态并核对上层等待释放。

[sidecar/src/runtimes/ai-sdk/index.ts:1149-1153,2654-2703,2849-2876](../../sidecar/src/runtimes/ai-sdk/index.ts#L1149) · [sidecar/src/host/sessions/lifecycle.ts:437-461](../../sidecar/src/host/sessions/lifecycle.ts#L437) · [crates/cognia-sidecar/src/supervisor.rs:246-277,313-334](../../crates/cognia-sidecar/src/supervisor.rs#L246)

### ST04　结果已发布，下一轮尚不能复用（P2，条件性风险）

`流式生成 → 结束 A → 微任务内检查 → 清理完成`　样本 `host.normal`，参照 `host.compactSend`。

session_ended 后微任务读取 turnPending=false、active=true。restartReason 返回 turn still active，指定 expectedRuntimeSessionId 的复用检查为 false。清理后通过。未实测正常 IPC 会命中此窗口。

**建议验收**　区分收尾和运行。复用请求在收尾时排到 ready，超时恢复独立处理。注入慢清理并验证既不误重启也不丢历史。

[sidecar/src/host/sessions/lifecycle.ts:79-91,264-269](../../sidecar/src/host/sessions/lifecycle.ts#L79) · [sidecar/src/runtimes/ai-sdk/index.ts:2633-2646](../../sidecar/src/runtimes/ai-sdk/index.ts#L2633) · [sidecar/src/host/index.ts:408-435](../../sidecar/src/host/index.ts#L408) · [sidecar/src/host/commands/send.ts:52-57](../../sidecar/src/host/commands/send.ts#L52)

## 2. 预留、模型调用和流

一次尝试只有在预留、发起请求、输出归属、用量结算指向同一模型时才可审计。取消的处理取决于请求是否已经发送。下图的“已提交”指用户或下游已观察到不可撤回的事件。

```mermaid
stateDiagram-v2
  [*] --> Preparing
  Preparing --> Reserving : 需要预留
  Preparing --> Ready : 无需预留
  Preparing --> Cancelled : 停止
  Reserving --> Ready : 预留批准
  Reserving --> Cancelled : 停止并撤销等待
  Ready --> Cancelled : 停止并释放未发预留
  Ready --> Sending : 使用冻结的模型与部署
  Sending --> Preparing : 无输出且允许重试
  Sending --> Committed : 文本或文件或引用或工具
  Sending --> Settled : 请求失败或中止
  Committed --> Settled : 完成或失败或中止
  Settled --> [*]
  Cancelled --> [*]
```

| 事件顺序               | 模拟模型调用次数 | 观测                                   |
| ---------------------- | ---------------: | -------------------------------------- |
| 先停止，再到达预留点   |                0 | 停止后仍发申请，需探针释放等待         |
| 已申请，等待中停止     |                0 | 正确结束                               |
| 已批准，恢复执行前停止 |                1 | SDK 收到已取消的信号，模拟模型仍被调用 |
| 预留 A，切到 B，批准 A |                1 | 发给模型 B，预留仍指向 A               |

### ST05　先停止，随后又申请预留（P1，新增复现）

`准备 → 立即停止 → 到达预留点 → 结束`　样本 `legs.stopEarly`，参照 `legs.stopReserve`。

stopEarly 与 closeEarly 都在 drain 之后才发 call_reserve_request。25 ms 观察期内未结束，探针主动回拒才退出。无应答定时器配置为 30 秒，本轮未实等 30 秒。反序先申请再停止能正确退出。

**建议验收**　让取消成为该轮不可逆的终态，调度器停止产生新工作。覆盖准备期间、等待预留中和关闭三种时序。

[sidecar/src/runtimes/ai-sdk/index.ts:1024-1046,1416-1425,1918-1946,2853-2858](../../sidecar/src/runtimes/ai-sdk/index.ts#L1024) · [sidecar/src/runtimes/common/call-ledger-gate.ts:93,310-326,389-396](../../sidecar/src/runtimes/common/call-ledger-gate.ts#L93)

### ST06　预留刚批准时停止仍进入 SDK（P1，新增复现）

`申请 → 批准 → 停止 → 恢复执行`　样本 `legs.stopGrant`，参照 `legs.stopReserve`。

在 resolveCallReserve 返回后、等待者继续前发停止。捕获 SDK 输入信号已 aborted，账本为 unknown，模拟模型的 doStream 仍被调用一次。不能据此断言真实网络已发送或收费。

**建议验收**　以请求交给传输为分界。批准后先核对轮次是否仍有效，未发送则释放，已发送未知才保留待核。

[sidecar/src/runtimes/ai-sdk/index.ts:1918-1948,2061-2066,2348-2383](../../sidecar/src/runtimes/ai-sdk/index.ts#L1918) · [sidecar/src/runtimes/common/call-ledger-gate.ts:337-363](../../sidecar/src/runtimes/common/call-ledger-gate.ts#L337)

### ST07　预留的部署与实际请求模型不一致（P1，新增复现）

`预留 A → 切模型 → 批准 → 请求`　样本 `legs.switchReservation`，参照 `legs.normal`。

在等待预留时 setModel。事件部署为 openai::from，传给 SDK 的实际模型句柄为 new-model，仍沿用原申请结算。渲染端按事件中的部署估价。

**建议验收**　申请前冻结本次模型、参数和部署。切换只改下一次选择，若当前请求需改选则先释放并重新申请。

[sidecar/src/runtimes/ai-sdk/index.ts:1918-1965,2746-2753](../../sidecar/src/runtimes/ai-sdk/index.ts#L1918) · [sidecar/src/runtimes/common/call-ledger-gate.ts:322-330](../../sidecar/src/runtimes/common/call-ledger-gate.ts#L322) · [lib/router-fusion/chat/chat-runs.ts:393-405,432-437](../../lib/router-fusion/chat/chat-runs.ts#L393)

### ST08　同一回复出现两个模型标签（P2，新增复现）

`模型 A 已发 → 收到文本 → 切到 B → 生成文件`　样本 `host.switchPartial`，参照 `host.normal`。

同一请求的文字归 from，文件归 to。切换落在首块前时，文本和文件都标 to，原请求仍是 from。此处核对输出归属，与 07 的预留错位分开验收。

**建议验收**　在发起请求时固定本次输出归属，文件、文本、引用及 span 读取同一个请求快照。

[sidecar/src/runtimes/ai-sdk/index.ts:1962,2746-2753](../../sidecar/src/runtimes/ai-sdk/index.ts#L1962) · [sidecar/src/runtimes/ai-sdk/events.ts:87-89,305,607-630,715-726](../../sidecar/src/runtimes/ai-sdk/events.ts#L87)

## 3. 独立聊天中的停止与换模型

```mermaid
stateDiagram-v2
  [*] --> Streaming
  Streaming --> Projecting : 收到增量
  Projecting --> Streaming : 仍是当前轮且允许派发
  Streaming --> Sealing : 上游流耗尽
  Streaming --> Stopped : 用户停止
  Projecting --> Stopped : 转换期停止
  Sealing --> Stopped : 最终结果发布前停止
  Sealing --> Completed : 发布最终结果
  Streaming --> Retrying : 未提交且本类和全局预算均允许
  Retrying --> Streaming : 新候选
  Completed --> [*]
  Stopped --> [*]
```

此处对停止的验收假设是用户仍可点击停止时，最终结果尚未承诺成功。若产品明确选择上游耗尽时即完成，则需要同步让后续停止不可用。ST09 是对该边界的实测，未声称已经在真机上点中该窗口。

### ST09　收尾阶段的停止被成功覆盖（P2，新增复现）

`流结束 → 等待封口 → 停止 → 发结果`　样本 `renderer.stopOnAssistant`，参照 `renderer.normal`。

stopFinish、stopUsage 及真实 SDK 的 stopOnAssistant 都在上游流耗尽后、会话结果发布前触发停止，最后收到 success。若产品希望流耗尽即完成，应同步关闭停止入口。

**建议验收**　明确唯一完成时刻。时刻前停止必须生效，时刻后停止不再被接受。检查结果事件和 session_ended 一致。

[lib/ai/chat/standalone-engine.ts:461-483,491-535,600-604](../../lib/ai/chat/standalone-engine.ts#L461)

### ST10　异步转换后仍派发新文本（P2，新增复现）

`读取增量 → 转换中停止 → 转换返回 → 收尾`　样本 `renderer.stopProject`，参照 `renderer.normal`。

在异步 transformModelStreamPart 中触发停止后才返回。实际顺序为 stop、delta、assistant、aborted_streaming。复用真实 SDK，异步转换使用可控替身。

**建议验收**　只封口停止前已经派发的内容。待返回的转换结果归属于原轮次，停止后不再对外追加。

[lib/ai/chat/standalone-engine.ts:443-460,463-483](../../lib/ai/chat/standalone-engine.ts#L443)

### ST11　不同错误类别共用了重试计数（P2，新增复现）

`候选一 429 → 切换 → 候选二 503 → 选择下一步`　样本 `renderer.mixed`，参照 `renderer.serverThenOk`。

限流和服务错误各允许 1 次，全局上限 3。单独 503 能切换，连续两次 429 正确停止。429 后 503 只尝试两个模型。桌面同样用候选下标判断分类预算，仅做源码核对。

**建议验收**　总尝试次数与本类已用次数分开记。验证混合类别、同类连续、禁用某类和全局上限。

[lib/ai/chat/standalone-engine.ts:270-274,571-587](../../lib/ai/chat/standalone-engine.ts#L270) · [packages/provider-types/src/model-mapping.ts:68-72](../../packages/provider-types/src/model-mapping.ts#L68) · [lib/claude/routing-fallback.ts:591-603](../../lib/claude/routing-fallback.ts#L591)

## 4. 工作流的生成、校验和纠偏

```mermaid
stateDiagram-v2
  [*] --> Generating
  Generating --> Validating : 本次模型已返回并归集开销
  Validating --> Generating : 首次校验失败且未取消
  Validating --> Publishing : 校验成功
  Validating --> Failed : 纠偏后仍失败
  Generating --> Stopped : 取消
  Validating --> Stopped : 取消
  Publishing --> Settling : 只发布有效结果
  Failed --> Settling : 保留已知开销
  Stopped --> Settling : 保留已知开销
  Settling --> [*]
```

### ST12　取消后仍可启动 JSON 纠偏（P1，新增复现）

`调用一 → 格式错误 → 用户停止 → 下一步`　样本 `node.stopRepair`，参照 `node.repair`。

ai.prompt 路由分支漏传 ctx.signal。已取消、流中取消及纠偏前取消样本中，模拟客户端均未收到信号。最后一种收到第二次请求并返回结果。外层执行器可能已将步骤标记为取消。

**建议验收**　从 attemptSignal 到 runRoutedPrompt 再到客户端透传同一信号。校验失败后仅在仍运行时允许纠偏。显式路径已有信号。

[lib/workflow/nodes/ai/ai-prompt.ts:237-246,346-352](../../lib/workflow/nodes/ai/ai-prompt.ts#L237) · [lib/workflow/nodes/ai/ai-prompt-routed.ts:303-306,427-446](../../lib/workflow/nodes/ai/ai-prompt-routed.ts#L303) · [lib/workflow/runtime/step-executor.ts:430-443](../../lib/workflow/runtime/step-executor.ts#L430)

### ST13　无效和纠正后的 JSON 拼在同一条流（P2，新增复现）

`首次生成 → 校验失败 → 再次生成 → 流封口`　样本 `node.repair`，参照 `node.normal`。

真实 createStreamSink 收到 {"wrong":1}{"answer":2}，最终 output.completion 只有第二份。内部纠偏共用同一次工作流执行的 sink。

**建议验收**　结构化输出校验通过再发布，或给预览明确版本和替换事件。断言最终流可解析且与节点结果一致。

[lib/workflow/nodes/ai/ai-prompt.ts:164-188,237-245,354-360](../../lib/workflow/nodes/ai/ai-prompt.ts#L164) · [lib/workflow/runtime/step-executor.ts:403-423](../../lib/workflow/runtime/step-executor.ts#L403) · [lib/workflow/runtime/stream-sink.ts:50-76](../../lib/workflow/runtime/stream-sink.ts#L50)

### ST14　结构校验失败时已知用量没有上报（P2，新增复现）

`首次 12 → 纠偏 12 → 校验拒绝 → 步骤结算`　样本 `node.invalid`，参照 `node.repair`。

两次均返回已知用量，最终 SchemaViolationError，reportUsage 调用为零。纠偏成功的对照中 reportUsage=24，但节点输出 usage=12、attempts=1。不能推断独立账本也丢账。

**建议验收**　完成一次模型调用就归集已知用量，步骤成功和失败各只结算一次。明确最后一次与整步统计字段，并扣除已另记部分。

[lib/workflow/nodes/ai/ai-prompt.ts:230-281,373-392](../../lib/workflow/nodes/ai/ai-prompt.ts#L230) · [lib/workflow/runtime/step-executor.ts:419-423](../../lib/workflow/runtime/step-executor.ts#L419)

### ST15　成功后的本地异常可重新开启候选选择（P2，条件性风险）

`模型已答 → 标记成功 → 记录日志失败 → 异常分支`　样本 `workflow.afterDone`，参照 `workflow.normal`。

注入同步日志异常后，先给候选二记成功再记失败，随后请求候选三。另一次注入估价错误也令非流式请求重新生成。正常缺价格返回 undefined，未证明默认日志或估价会抛异常。

**建议验收**　限制可切换候选的异常范围，仅包含尚未提交时的模型请求失败。把本地日志和成本计算移到生成状态之外。

[lib/workflow/nodes/ai/ai-prompt-routed.ts:331-360,371-400](../../lib/workflow/nodes/ai/ai-prompt-routed.ts#L331) · [packages/provider-routing/src/routing-attempt-controller.ts:34-73](../../packages/provider-routing/src/routing-attempt-controller.ts#L34) · [lib/workflow/runtime/step-executor.ts:436-440](../../lib/workflow/runtime/step-executor.ts#L436)

## 5. 首轮问题的新反例

### ST16　文件和引用已发出仍重试（P1，旧项扩展）

`开始生成 → 文件已派发 → 503 → 下一步`　样本 `legs.fileError`，参照 `legs.textError`。

扩展首轮 C06。侧车 file 和 source 各自遇到 503 都触发第二次请求，文本对照只调用一次。独立聊天也复现引用后换候选。

**建议验收**　用对外不可撤回的事件定义提交，统一文本、工具、文件、引用。不拦截还没有输出时的合法重试。

[sidecar/src/runtimes/ai-sdk/index.ts:2090-2126,2153-2166,2193-2207](../../sidecar/src/runtimes/ai-sdk/index.ts#L2090) · [lib/ai/chat/standalone-engine.ts:87-97,446-460](../../lib/ai/chat/standalone-engine.ts#L87) · [sidecar/src/runtimes/ai-sdk/events.ts:607-635](../../sidecar/src/runtimes/ai-sdk/events.ts#L607)

### ST17　未知结束连续出现时每次都登记正常停止（P1，旧项扩展）

`有输出 → 结束原因未知 → 继续三次 → 轮次结束`　样本 `legs.unknownRepeated`，参照 `legs.unknownFirst`。

扩展首轮 S09。持续返回 other，四次调用均记录 succeeded/stop，最终会话失败。fileEOF 也出现成功账目和失败会话。继续生成有明确设计依据，问题在结束原因被抹平。

**建议验收**　将请求是否收到响应、原始结束原因、轮次结果分别建模。保留实际用量和未知原因，持续异常后的用户结果应能追溯。

[sidecar/src/runtimes/ai-sdk/index.ts:2348-2383,2407-2436,2477-2499](../../sidecar/src/runtimes/ai-sdk/index.ts#L2348)

## 6. 状态枚举与反证

用现有 RoutingAttemptController 实例和独立参考转移函数逐条对照。固定 3 个候选、最多 2 次换候选，事件为 begin、commit、complete、cancel、failAndAdvance，长度 1 到 5。参考模型只允许在 planned 时开始，inFlight 和 committed 时完成或取消。已提交后不允许转到另一候选。最终态是否吸收迟到事件作为额外假设单独检验。

| 事件集                                 | 结果                                   | 可以推断的结论                                                     |
| -------------------------------------- | -------------------------------------- | ------------------------------------------------------------------ |
| 全部 3,905 条非空序列                  | 含人为构造的非法顺序                   | 仅用于搜索边界，不用于推算发生概率                                 |
| 37 条正常前缀和完整序列                | 0 条状态或候选下标偏差                 | 常规路径与参考模型一致                                             |
| 正常到达终态，再增加一个事件，共 80 条 | 48 条改变终态，其中 18 条重回 inFlight | 类本身没有保证终态不可再进入。可观察风险取决于调用方是否会再次派发 |
| begin → complete → failAndAdvance      | 返回下一候选                           | 与 ST15 的日志异常分支相符                                         |
| begin → cancel → failAndAdvance        | 首次不会换候选，状态改为 failed        | 现有测试明确接受这一语义。单独改状态名没有足够收益                 |

[控制器实现](../../packages/provider-routing/src/routing-attempt-controller.ts#L33) · [既有终态测试](../../packages/provider-routing/src/routing-attempt-controller.test.ts#L71)。不建议在每个方法开头增加重复判断。先收窄调用方的异常边界，确保完成后的日志、定价和汇报不再驱动模型请求。控制器是否拒绝非法事件按统一契约决定。

其他反证如下。

- 空路由计划注入独立引擎会落到默认模型，但正常路由引擎无候选会抛 [RoutingNoCandidatesError](../../packages/provider-routing/src/provider-routing-engine.ts#L385)。未列为生产问题。
- 关闭时可能再次发出 turn_settled。这是资源状态通知，不能当作重复 session_ended，也不能替代缺失的轮次结果。
- 正常工具执行样本为两次调用、一次工具执行。首次无输出的 503 可以按预算重试。已经派发普通文本后再报错的对照不重试。未知结束后继续生成有明确的次数上限。
- 工作流生产估价函数在价格未知时通常返回 undefined，[源码](../../packages/provider-core/src/providers/model-pricing.ts#L183)。ST15 的异常由探针主动注入，未把缺价格等同于异常。
- 预取消的独立聊天会进入 SDK 包装层，但本次没有触发模拟模型。与 ST06 所用侧车入口及模型替身不同。

## 7. 复跑范围与剩余验证

| 验证                                                | 结果                                                                                                                 |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| 离线事件脚本                                        | 5 组共 44 个场景，另有 1 组控制器枚举。以日志驱动 150 次条件比较，按触发机制归为上述 17 项。比较次数会随轨迹长度变化 |
| 侧车生命周期、预留、执行、事件和压缩测试            | 5 套，413 通过，0 失败，0 跳过                                                                                       |
| 路由控制器、桌面回退、工作流、独立聊天与映射器 Jest | 5 套共 219 项，218 通过，1 失败。为首轮 T02 工具名排序断言                                                           |
| 交互复查页                                          | 在浏览器检查选择、筛选、逐步重放、原始对照以及 390 像素宽度的移动布局                                                |

证据包中的 host.mjs 使用真实 dispatchAiSdk、makeWrappedEmit、复用判断和路由函数，手动控制压缩回调与模型返回顺序。legs.mjs 使用项目 SDK 和模拟语言模型，记录预留、模型调用和账本事件。renderer.cjs 使用真实独立引擎，部分时序通过受控结果 getter 和异步转换触发。workflow.cjs 使用真实路由执行器并注入成本与日志故障。node.cjs 直接编译当前节点源码，使用真实路由、结构化校验及流缓冲器，替换依赖装配和云调用。原始记录在同名 log 中，controller.cjs 负责路由参考状态枚举，check.mjs 对运行日志检查不变量。交互页展示的是本次审查的固定快照。

从仓库根目录解包，使用已安装的依赖运行下列命令。repeat.zsh 会重新生成包目录内的日志和 checked.json。修复后允许反例减少，交互页的说明仍对应原始快照。

```sh
rtk proxy zsh .cache/ai-sdk-statechart-20261213/repeat.zsh
rtk proxy node scripts/test/run-sidecar-tests.mjs sidecar/src/host/sessions/lifecycle.test.ts sidecar/src/runtimes/common/call-ledger-gate.test.ts sidecar/src/runtimes/ai-sdk/index.test.ts sidecar/src/runtimes/ai-sdk/events.test.ts sidecar/src/runtimes/ai-sdk/compaction.test.ts
rtk proxy pnpm test --runInBand --runTestsByPath packages/provider-routing/src/routing-attempt-controller.test.ts lib/claude/routing-fallback.test.ts lib/workflow/nodes/ai/ai-prompt-routed.test.ts lib/ai/chat/standalone-engine.test.ts lib/ai/chat/sdk-event-mapper.test.ts
```

此次未连接真实 Provider，未运行桌面 IPC、移动端实际聊天、真实计费及生产负载验证。线上频率、费用和用户实际遇到的时序窗口仍待验证。复查没有新增外部模型调用。侧车 Rust 部分仅核对接收语义，未执行 Rust 集成测试。
