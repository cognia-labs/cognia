# Cognia Fusion 多模型协作与提示缓存研究

研究日期为 2026-12-21。以下开源实现按链接中的提交核对。源码和上游测试能说明设计意图与断言，实际命中率、任务成本和通过率需要在 Cognia 单独测量。

**结论**　如果用户期待在一次改码、跑测、纠错的过程中自动调动不同模型，桌面聊天的默认路径满足不了这个预期。现有 Fusion 更擅长对一轮文本请求做复核或综合。独立编排、账本和验收能力可以保留。建议先补齐上下文和用量，再验证执行中按需咨询能否改善交付结果。本文只记录调查和建议，未调整运行时。

## 一次编码请求会走到哪里

| 用户操作                               | 当前路径                                                                                                                                                                                                                                                       | 体验上的影响                                                                                                 |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| 保留默认配置                           | [总开关默认打开，聊天路由默认关闭](../../packages/router-fusion/src/settings/switches.ts#L40)，[获批规则默认为空](../../packages/router-fusion/src/settings/settings.ts#L129)                                                                                  | Agent 或工作流有账本记录，不能据此推断一次聊天调动了多个模型。                                               |
| Claude Code 或 Codex 线程选择 Auto     | [构建选项](../../lib/claude/build-options.ts#L2276) 把引擎线程视为需要工具，[自动路由](../../lib/router-fusion/chat/chat-fusion-turn.ts#L69) 在此退出                                                                                                          | 即使用户开启普通聊天路由，这些线程仍走原生引擎，保留编辑、测试与审批。                                       |
| Cognia 自有循环选择 Auto               | 需启用聊天路由、批准规则且未被判为需要工具。聊天[没有传 JSON Schema](../../lib/router-fusion/chat/chat-fusion-turn.ts#L162)，[自动 Cascade 规则](../../packages/router-fusion/src/routing/action-router.ts#L62) 指向 schema 检查                               | 普通聊天里实际可用的自动多模型机会主要是研究综合类 Panel。工具判断使用任务提示，未覆盖所有实际工具。         |
| 桌面会话手选 Cascade 或 Panel          | [入口](../../components/chat/composer/fusion-mode-chip.tsx#L76) 经[发送分支](../../hooks/chat/agent-chat-send.ts#L3114) 把整轮交给编排器。官方引擎的[角色调用](../../lib/router-fusion/calls/engine-role-executor.ts#L5) 是独立只读回合                        | 适合质询和评审。不能指望普通改码任务在同一轮里继续执行写入和跑测。                                           |
| 在适用的工作流或 Run API 选择 Delegate | [Lead 与 Worker 分工](../../packages/router-fusion/src/config/builtin-catalog.ts#L117)，[需要沙箱和批准的验收配置](../../lib/router-fusion/routing/delegate-capabilities.ts#L5)，[执行、修复和接管](../../packages/router-fusion/src/workflows/delegate.ts#L6) | 有真实的编码编排能力。聊天的[可选模式](../../lib/router-fusion/chat/chat-fusion-turn.ts#L54) 没有 Delegate。 |

普通循环已经实现了[稳定系统前缀和动态尾部拆分](../../sidecar/src/runtimes/ai-sdk/index.ts#L935)，[缓存优化默认启用](../../lib/claude/build-options.ts#L2733)。Fusion 另有[按别名沿用部署](../../lib/router-fusion/routing/run-route.ts#L222)、[分类结果复用](../../lib/router-fusion/routing/llm-classifier.ts#L308)和[已完成步骤重放](../../packages/router-fusion/src/workflows/durable-call.ts#L107)。应分别统计它们。选到同一部署仍需提供商找到相同前缀，重放成功则无需再次请求模型。

## 离线复现

### Panel 追问丢失了指代对象

用 [Panel 现有测试夹具](../../packages/router-fusion/src/workflows/panel.test.ts#L37) 的 `harness`、`healthyScript` 和 `text_review` 跑三次 `runPanel`。首条用户消息是夹具中的 `TASK` 加 800 次 `" Source material. "`，中间的助手消息分别写入两个不同的第二方案标记，最后只问“检查上次回答的第二个方案”。每次收集 Fake Provider 收到的五个请求。

- 改变上次回答，两个候选、裁判、综合和终审的请求里均找不到上次的方案标记。首位候选的输入完全相同。脚本答案仍然得到 `accepted`。这说明现有夹具无法衡量指代是否正确。
- [聊天转录](../../hooks/chat/router-fusion-chat-turn.ts#L68) 保留助手文本，但 [Panel](../../packages/router-fusion/src/workflows/panel.ts#L441) 用 [taskContract](../../packages/router-fusion/src/workflows/prompting.ts#L42) 生成任务要求，按设计排除了助手消息。[现有测试](../../packages/router-fusion/src/workflows/prompting.test.ts#L34) 固定了这一行为。建议保留指令和历史材料的分界，另附带来源的历史答案作为参考材料，禁止把先前模型输出提升为用户指令。
- [非图片文件的测试](../../hooks/chat/router-fusion-chat-turn.test.ts#L139) 也明确允许只留下“总结”而忽略文件部分。应检查已授权的提取文本是否进入请求。材料不全时，Auto 回到能处理该材料的路径，手选模式明确提示缺失项。

### 重复相同任务时，前缀在正文之前就发生变化

固定任务和模型，分别用 `run-1` 和 `run-2` 重跑，取首个候选的 [sdkPrompt](../../lib/router-fusion/calls/role-call-executor.ts#L145)，按 instructions、messages 的顺序用换行连接 content。16,473 个 JavaScript 字符中，前 1,627 个相同，任务正文从索引 1,959 开始。首次差异是 [candidate_id](../../packages/router-fusion/src/workflows/panel.ts#L583)，它由 runId 和角色生成，写进了系统指令。

只在内存中把这一行移到末尾，再比较两个字符串，相同前缀变为 16,438 / 16,474 字符。这个实验只测字符位置，未测分词、服务端序列化、缓存命中或节省金额。建议优先验证候选 ID 是否可以仅由宿主维护。工具权限、文件范围等约束即使动态变化也必须由运行时强制执行。

### 缓存参数与账单口径

通过 [createRoleCallExecutor](../../lib/router-fusion/calls/role-call-executor.ts#L258) 运行非流式 Worker，启用 `cacheOptimizationEnabled`，在独立进程拦截 fetch 并返回构造的响应。输入为重复 6,000 次的 `"test "` 和一条工作说明。Anthropic 请求没有 `cache_control`，OpenAI Chat 请求没有 `prompt_cache_key`。前者值得对照 [sidecar 的断点](../../sidecar/src/runtimes/ai-sdk/index.ts#L2111) 检查。后者可走自动缓存，缺少显式参数无法证明没有命中。这些观察限于本次 Provider 调用，不能推断原生引擎的内部行为。

将同一组合成用量送入 [Fusion 角色适配器](../../lib/router-fusion/calls/role-call-executor.ts#L81) 和 [sidecar 适配器](../../sidecar/src/runtimes/common/call-ledger-gate.ts#L151)，用[同一个定价函数](../../lib/router-fusion/db/ledger-store.ts#L1848) 比较。以下费率仅用于复现，普通输入、读取、5 分钟写、1 小时写和输出每百万 token 分别设为 1、0.1、1.25、2、2 美元。预留额为 10,000 微美元。

| 构造的成功响应                                    | Fusion 角色  | sidecar          | 影响                                                                                                              |
| ------------------------------------------------- | ------------ | ---------------- | ----------------------------------------------------------------------------------------------------------------- |
| 完全没有 usage                                    | actual 0     | estimated 10,000 | [缺失标记](../../lib/ai/llm-client-contract.ts#L91) 在转换时丢失，零填充值被当成真实计费数据。                    |
| 输入 1,000，含读取 100 和 1 小时写入 400，输出 10 | actual 1,030 | actual 1,330     | 角色调用丢失写入时长，[归一化](../../packages/router-fusion/src/usage/normalize.ts#L78) 将扁平写入量归入 5 分钟。 |

第二行验证收到 1 小时写入时的处理，不代表当前请求主动开启了 1 小时缓存。应统一解析规则，保留用量缺失、写入时长和估算状态，同时保留[按冷缓存预留预算](../../packages/router-fusion/src/routing/estimate.ts#L6)的保守策略。

## 供应商与编码引擎的做法

**先按调用形态决定是否付出缓存写入成本。** 同一执行模型反复读历史、强模型隔几步回来复核、顾问只被调用一次，三种情况下可复用的输入量差别很大。共享任务历史不等于模型之间能共享 KV。以 A → B → A 为例，应衡量第二次 A 能否读回第一次 A 的前缀，并单列 B 的首次请求。

| 实现               | 一手证据                                                                                                                                                                                                                            | Cognia 可借鉴的处理                                                                                                                                                            |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Claude Code        | [opusplan](https://code.claude.com/docs/en/model-config#opusplan-model-setting) 在规划和执行阶段分别选 Opus、Sonnet                                                                                                                 | 有原生能力的引擎优先验证其阶段切换。是否支持、如何计费、工具权限是否保持，需要按实际接入方式探测。                                                                             |
| Claude Advisor     | [官方工具](https://platform.claude.com/docs/en/agents-and-tools/tool-use/advisor-tool) 由执行模型决定咨询时机，顾问无工具。执行侧与顾问侧独立缓存，顾问用量按迭代另算                                                               | 官方针对该工具的估计为约三次咨询才达到缓存收支平衡。单次咨询先控输入和输出预算，长会话再测顾问缓存。会话开始时决定配置，避免中途变化影响工具前缀。这个次数不能外推到其他接口。 |
| Claude Messages    | [缓存层次](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) 依次为工具、系统指令、消息。提供读取与写入计数                                                                                                     | 稳定工具集合、顺序和 schema，显式断点按预算分配。权限收紧时立即更新可用工具并接受必要失效。                                                                                    |
| OpenAI 和 Codex    | [API 文档](https://developers.openai.com/api/docs/guides/prompt-caching) 要求渲染后的前缀一致，键的路由作用随模型而异。[Codex 工程记录](https://openai.com/index/unrolling-the-codex-agent-loop/) 描述了 MCP 工具顺序和会话中途变更 | 先做确定性排序，把允许追加的环境变化放到新消息。按模型能力选择路由键，读实际 cached tokens。避免每轮生成随机键，也不要把键当作授权边界。                                       |
| Gemini 与 DeepSeek | [Gemini](https://ai.google.dev/gemini-api/docs/caching) 支持隐式复用，显式缓存的可用性因模型而异。[DeepSeek](https://api-docs.deepseek.com/guides/kv_cache/) 区分命中与未命中的输入 token                                           | 以提供商和模型能力为准，保留原始用量语义。对未上报的读写量标记未知，禁止从请求字段猜命中。                                                                                     |
| 自托管 vLLM        | [前缀缓存隔离](https://docs.vllm.ai/en/latest/design/prefix_caching/) 允许以 cache_salt 分隔不同信任域                                                                                                                              | 若由 Host 控制服务，在后端按授权边界隔离复用。角色标识、租户隔离、模型路由应独立处理。                                                                                         |

## 三个开源实现如何处理模型协作

### OpenCode 把前缀布局、请求路由和实际命中分开

- **前缀布局**。支持显式缓存标记的模型可以复用工具定义、基础系统指令、项目指令和会话尾部。OpenCode 先扣除手工标记占用的名额，再按模型能力填充可用位置。它还把媒体裁剪分成触发值与目标值，超过上限才一次裁到较低水位，减少新增一张图就改变历史前缀的机会。[位置选择](https://github.com/anomalyco/opencode/blob/03a30c32444674a1925b9862bef950700b603a0f/packages/ai/src/cache-policy.ts#L1-L12) · [能力与断点预算](https://github.com/anomalyco/opencode/blob/03a30c32444674a1925b9862bef950700b603a0f/packages/ai/src/cache-policy.ts#L203-L243) · [媒体裁剪](https://github.com/anomalyco/opencode/blob/03a30c32444674a1925b9862bef950700b603a0f/packages/core/src/session/model-request.ts#L412-L443)
- **请求路由**。子会话优先使用父会话 ID，分支使用来源会话 ID，其余使用自身 ID。请求构建时传出这个亲和标识，深层分支尚未统一追溯到根。对 Cognia 的启示是让真正共享长前缀的调用在同一授权范围内保持稳定标识。若规划和咨询的系统指令、工具或模型不同，应分别验证各自的前缀复用。[标识选择](https://github.com/anomalyco/opencode/blob/03a30c32444674a1925b9862bef950700b603a0f/packages/core/src/session/affinity.ts#L6-L8) · [请求组装](https://github.com/anomalyco/opencode/blob/03a30c32444674a1925b9862bef950700b603a0f/packages/core/src/session/model-request.ts#L537-L554)
- **实际命中**。上游录制回放测试检查第二次相同请求的缓存读取量大于零，还构造 11 次工具调用，追加一轮后检查旧前缀读取量与新增写入量。Cognia 可以把同样的检查扩展到规划、执行、再规划三次调用，比较两次规划请求的前缀和账单。[测试输入与断言](https://github.com/anomalyco/opencode/blob/03a30c32444674a1925b9862bef950700b603a0f/packages/ai/test/provider/anthropic-messages-cache.recorded.test.ts#L36-L107)

### Pi 在发送前转换历史，保留各模型再次接手的条件

Pi 依据提供商、API 和模型 ID 判断消息来源。切换模型时保留可见文本与工具结果，去掉异源推理块和工具签名。工具调用 ID 如需转换，返回结果也按同一映射更新。Anthropic 适配器在构建请求时调用这层转换。[消息转换](https://github.com/earendil-works/pi/blob/8c9aa787aa4c4f57491f692a10b56f9bd355732b/packages/ai/src/api/transform-messages.ts#L91-L175) · [调用位置](https://github.com/earendil-works/pi/blob/8c9aa787aa4c4f57491f692a10b56f9bd355732b/packages/ai/src/api/anthropic-messages.ts#L1345-L1357)

**建议**。Cognia 保留一份有权限边界的任务记录，发送前按目标模型构建可见历史。模型 A 交给 B 时禁止转发 A 的私有推理，也避免为适配 B 改写 A 再次接手所需的原始记录。回归测试应覆盖 A → B → A、工具调用与返回配对、取消后续跑、跨提供商授权和脱敏。

### Aider 让编辑模型只接手明确的修改方案

Aider 的 Architect 生成方案后，按配置等待确认，再选择 Editor 或沿用原模型。编辑器清空当前和以往的对话列表，以方案文本发起执行，关闭主动提示缓存与预热，最后回传累计成本。这里的开关控制客户端行为，无法证明提供商侧没有隐式缓存。[Architect 与 Editor 交接](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/architect_coder.py#L11-L48)

**建议**。将短小、边界清楚的改动作为这种交接方式的对照组。对于依赖多轮工具证据的排障任务，另测保留历史的方式，比较重复读文件次数、返工轮次、独立验收通过率和每个通过任务的成本。两种方式都应计入规划及执行开销。

## 建议的验证顺序

1. **先让一次运行可以解释。** 区分请求的模式、实际执行的模式和回退原因。按任务关联角色、实际模型与部署、调用次数、用量是否完整、缓存读写、首 token 延迟和结束时间。记录位置或长度即可，遥测不收录原始提示、附件和工具内容。区分只记账、实际多模型参与、只读评审和实际完成编辑。一个 Panel 中的多个角色可能使用同一个模型。
2. **恢复输入完整性，再稳定请求。** 先测“按上次第二个方案修改”和“根据附件验收”两条路径。给普通循环和 Fusion 角色使用同一组缓存与计费契约测试。逐项改变候选 ID、工具顺序、schema、权限和压缩版本，定位首次差异。先验证本地序列化，再用隔离的真实请求核对读取量和写入成本。上下文压缩只在没有待返回工具结果的安全点执行，[现有工作流有对应边界](../../packages/router-fusion/src/workflows/context-window.ts#L134)。
3. **试点运行中咨询。** 在支持该能力的运行时由根任务发起。主执行者保留写入与跑测权，顾问只看授权且脱敏的目标、决策、相关差异与失败证据，返回短建议。禁止递归、限制次数与费用、沿用停止信号和审批。首轮比较不咨询、最多一次、最多三次。记录是否解决卡点和追加成本，不能把本来就更难的多次咨询组直接和零咨询组比较。
4. **最后验证阶段切换。** 对耦合较强的改动试验 A 规划、B 执行、A 复核。A 交接文件与符号、约束、验收命令和重新规划条件。优先在重复失败、偏离范围或用户改需求时复核，固定步数仅作为可调的对照。Cognia 当前 [setModel](../../sidecar/src/runtimes/ai-sdk/index.ts#L3051) 对已经开始的回合只排队到下一轮。支持同轮交接前，必须定义在途工具结算、取消和恢复边界，避免重复执行副作用。

### 什么结果值得上线

按同一任务、同一仓库基线、相同权限与验收脚本，配对比较经济单模、强单模、同一强模型分阶段、经济模型加顾问、双模型分阶段。独立子任务可另加 Delegate 对照。按小修复、大仓跨模块修改、长链路调试分别看结果。随机化执行顺序，分开冷启动和暖缓存，避免先运行的方案替后面的方案暖缓存。

- 主指标采用[每个独立验收通过任务的成本](../../packages/eval-core/src/routing/grouped-bootstrap.ts#L5)，把失败、重试、咨询和验收成本一起计入。质量看独立测试、实际采纳和返工。[现有路由样本](../../lib/router-fusion/eval/sample-collector.ts#L81) 读取运行自身的质量结论，需要补上外部验收信号。订阅、按量计费和本地推理分开比较。
- 同时报告端到端耗时中位数和 P95、模型切回后的首个请求读量、冷输入、写入时长、重复读文件、总调用数与回退率。按角色汇总读命中比例时，用总读取量除以去重后的总输入量，不平均各请求的百分比。单列未上报用量的请求比例。
- 可复用[现有配对统计门槛](../../packages/eval-core/src/routing/grouped-bootstrap.ts#L99)。默认至少 30 个独立组，比较通过率差的下界与每通过任务成本差的上界。样本不足、用量缺失或仅有模拟结果时，保持手选，不对外展示节省百分比。

## 本次验证范围

- `pnpm test -- --maxWorkers=3 --silent 'packages/router-fusion/src/|lib/router-fusion/|components/router-fusion/|hooks/chat/router-fusion-chat-turn.test.ts|lib/claude/build-options-cache-opt.test.ts|components/chat/composer/fusion-mode-chip.test.tsx'` 通过 170 个套件、2,414 个测试。已有测试包含上文指出的历史过滤行为。
- `pnpm router-fusion:live-smoke --fake` 全程零网络请求。Direct 和 Cascade 为 accepted。[Panel 夹具](../../packages/router-fusion/src/live/cases.ts#L166) 没有证据工具，预期返回 degraded。Delegate 因 SANDBOX_UNAVAILABLE 和 ACCEPTANCE_PROFILE_MISSING 跳过。[脚本测试](../../scripts/smoke/router-fusion-live.test.mjs#L60) 也预期跳过，不能凭此断言真实桌面环境一定不可用。
- `pnpm audit:router-fusion-gate` 失败。关闭功能时仍有三处静态引用，分别在 [run-budget-rail.ts](../../lib/execution/run-budget-rail.ts#L15)、[catalog.ts](../../lib/prompts/catalog.ts#L38) 和 [web-tool-deps.ts](../../cli/src/config/web-tool-deps.ts#L14)。该检查衡量加载边界，不衡量调用率或质量。
- 未读取用户会话和真实账单，未进行付费模型、桌面或线上对照实验。本文无法给出真实流量中的 Fusion 使用率、缓存命中率、节省比例或质量提升。
