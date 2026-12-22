---
title: "ADR-0115：统一 Memory 与 RAG 基础设施"
description: 为 Memory、Twin、Project Knowledge、Knowledge Base 和 External RAG 提供唯一的安全检索内核与可恢复控制面。
---

# ADR-0115：统一 Memory 与 RAG 基础设施

## 状态

已接受（2026-08-13）。这是 Heavy ADR。采用分阶段上线；每阶段都必须具备独立开关、兼容边界、质量门禁和回滚演练。

2026-11-09 修订（§11，恢复语义）；2026-11-24 修订（§12，统一检索入口，代码成为一个域；取代 §3 的兼容段落和 External RAG 域）。

## 背景

Cognia 有五个检索域：长期 Memory、Digital Twin、Project Knowledge、Knowledge Base 和 External RAG。它们的所有权、授权、保留、审阅与展示语义不同，不能合并成同一业务实体。但它们重复实现了 query embedding、词法检索、向量融合、重试、索引生命周期与诊断。

重复实现造成了真实缺口：locality 有时错误地按 vector backend 判断；部分聊天和 Workflow 路径绕过 PII 边界；向量故障会被当作空结果；旧索引可能在新索引成功前被删除；Memory job 把无输出、跳过和成功都记成 `completed`；trace/cache 没有统一的无正文身份与保留策略；未审阅 procedural 内容可能进入检索；旧治理字段把未知值表示为已知值。

## 决策

### 1. Canonical profile 与 locality

`RetrievalProfileV1` 是稳定配置边界，记录 embedding provider/model、vector backend、预算、expansion/rerank 与安全策略。其规范化 SHA-256 fingerprint 不受对象键顺序影响。fingerprint 改变必须构建新 generation，禁止原地修改 serving generation。

Provider locality 只读取 `@cognia/provider-embedding/embedding-catalog`。`native-local`、`local-openai`、`browser` 为本地；Bedrock 与托管 provider 始终为远端，与 vector database 是否本地无关。

### 2. 唯一出站 embedding 网关

所有应用拥有的 query/document embedding 必须经过 `SafeEmbeddingGateway`：

- 远端 provider 只接收脱敏投影；脱敏后仍检测到 PII 时 fail closed；
- 本地 provider 仅在 profile 显式允许时接收原文，默认仍脱敏；
- cache key 为 `provider:model:SHA256(safeText)`，结果、job、trace、cache 均无正文；
- 空向量、非有限数值和维度不匹配在 vector search 前失败。

Query expansion、云 rerank 和最终完整 prompt 也执行相同 locality/PII 总闸。检索内容始终按 data-only 边界注入。

### 3. 唯一组合式检索内核

`@cognia/rag` 拥有唯一融合与预算编排内核。请求携带 reader scope、允许域、query、预算、可选的安全预计算 embedding 和取消信号。Domain adapter 只负责授权 join、域特有评分、加密正文解析和 UI 映射。

词法检索始终可用。向量未配置、embedding 失败、超时或维度不匹配时返回明确的 BM25 partial/degraded 结果及机器可读原因，禁止伪装成正常空结果。

旧 `RAGRuntime`、`RAGPipeline`、Workflow、Plugin、MCP、RPC 和 Companion 接口在兼容周期内保持签名，只作为新服务的 façade。

> **2026-11-24 由 §12 取代。** 不再设兼容周期。`RAGRuntime`、`RAGPipeline` 以及其他没有调用方的模块直接删除；旧的工作流节点、MCP 工具和 Agent 工具由 `retrieval_*` 入口替换。

### 4. 无正文 trace

`RetrievalTraceV1` 仅保存 query hash、profile fingerprint、generation id、候选/命中 ID、分项分数、排除原因、cache、预算、延迟和 grounding 计数。禁止 query 正文、content、path 和用户标识；写入时拒绝正文型字段。

成功/no-output job 与 trace 保留 30 天且每 profile 最多 20,000 条；失败、隔离与安全事件 90 天；无正文 audit 180 天。

### 5. Generation 索引

每个 corpus/profile 通过 `staging → validating → active → retiring` 构建，`failed` 为终态分支。校验记录 count、content hash 和 vector dimension。事务同时切 active pointer 并退休旧 generation；失败不得修改 pointer。云向量必须使用 generation namespace 或强制 metadata filter。Project snapshot 只在 activation 后推进。

### 6. 可靠任务

`RetrievalJob` 与 `MemoryJob` 统一为：

`queued | running | retry_wait | succeeded | no_output | skipped | failed | cancelled`。

任务具备 lease、heartbeat、attempt 上限、dedupe、取消和过期租约恢复；重试使用指数退避。策略拒绝是 `skipped`，没有可持久化结果是 `no_output`，重试耗尽是 `failed`，都不得报告为成功。

Memory consolidation 按 profile + scope + namespace 串行；Memory 变更、evidence 绑定与 audit 投影必须原子提交。对账检测 orphan vector、missing chunk 和错误 active pointer。

### 7. Memory 治理与多 Agent 隔离

全局 `useMemory`、`learnFromChats` 只是默认值；session 的 `inherit/on/off` 可以覆盖。硬门禁仍是 `enabled`、temporary、Agent operations/scopes、external-context policy 与 `autoExtract`。

自动写入在有 Project 时默认 workspace，否则 global。character/agent/branch/path 缩窄必须有明确 applicability rationale。读取始终携带 project、agent、Git branch 与规范化 workspace-relative path。

用户、assistant、tool evidence 使用不同 role。Assistant 输出不得伪装成用户事实。Team、subagent 与外部 Agent finding 首先成为私有、untrusted inbound draft；共享 Memory 需要 supervisor policy 或用户显式晋升。

旧未审阅 procedural 行迁移到 `pending_instruction`，检索硬排除。接受后通过既有 inbound draft/materializer 晋升为 verified instruction、disabled Skill 或 Workflow。

排序纳入 relevance、recency、importance、confidence、provenance、feedback、staleness、review 与 contamination；expired、conflict、quarantined、pending procedural 为硬排除。

### 8. 加密与设备密钥

Canonical 正文、safe projection、evidence excerpt 和 lexical segment 只以 `EncryptedContentEnvelopeV1` 落盘：AES-256-GCM、key id、随机 96-bit IV、ciphertext 与 AAD hash。Profile DEK 与 pairing/signing key 分离。

每台设备在自身安全边界生成 wrapping key：Desktop 使用 OS keyring，Mobile 使用 SecureStorage，Headless 使用配置的 secret store，Web 使用解锁后的 Browser Vault。Vault locked 是明确状态，禁止明文降级。

同步只传 ciphertext envelope；不支持 key protocol 的客户端收到 `upgrade_required`。Portable backup 使用既有 backup passphrase/key 封装 DEK。Plaintext export 必须单独确认并审计。

### 9. 授权、信任与删除

Source authorization 与 workspace trust 在评分前判断。撤权立即从 eligibility 排除，再退休 generation 并异步清理 vector/cache。Chunk 携带 trust/contamination；高风险 prompt-injection chunk 隔离，canonical 正文不被静默修改。

删除级联业务实体、source/chunk/evidence、加密 index/cache 与 sync tombstone。Tombstone 等所有已知设备确认后至少再保留 30 天。Audit 只保留去正文、去标识事件。

### 10. Grounding 与压缩连续性

RAG 回答生成 claim→chunk 支持和精确 offset。交互聊天在流结束后标注 unsupported claim；自动化、对外发送和高风险路径低于门槛时阻止或安全重试。

Compaction 复用 working set、boundary、undo 与 Optical Archive。`CompactionCheckpointV1` 保存 goal、已完成工作、活动状态、决策/依据、evidence ref、阻塞、下一步、约束、do-not-repeat、精确重注入版本与 token 计数。resume/fork/model-switch 在预算内确定性重注入 policy、verified instruction、working set、selected Skill 和 eligible Memory/RAG。

### 11. 恢复语义的精确化（2026-11-09 修订）

一次记忆支持审计（`docs/evidence/2026-11-08-memory-support-audit.md`）复现了把失败记为 `no_output`、超出重试预算、或在来源消失后仍写入的任务。§6 与 §7 现在的含义如下：

- **失败不是空结果。** 回合提取在 provider 出错、输出格式错误或 consolidation 失败时抛出带类型的 `MemoryExtractionError`，任务经 `retry_wait` 走到 `failed`。`no_output` 只用于模型确实没有提取到内容，以及有意的门禁（关闭、入站来源、不显著、PII 不安全）。
- **统一的尝试预算。** 每次领取（首次、计划重试或过期租约恢复）都消耗 `attempt`；领取、回收和失败处理都在 `maxAttempts` 处停止。已过期但未被回收的租约仍可结算：过期由 fencing epoch 定义，旧 epoch 会被拒绝。
- **去重包含等待中的任务。** 处于 `retry_wait` 的同 key 任务视为活跃，每日向量对账不会被重复排队。
- **硬门禁在任务执行时检查，而不是入队时。** 会写文本的任务（回合提取、会话蒸馏、项目挖掘、生命周期清理）在 `enabled: false` 或临时模式下跳过；此时向量对账只做清理；断言重新校验（只会撤销支持）照常运行。
- **规范写入由其来源围栏保护。** 持久提取在写入记忆的事务内重新确认：领取 epoch 仍是当前的、任务未被取消、会话以及提取器实际读取的消息仍然存在。模型调用期间删除来源不会留下任何记忆、证据或向量。证据与审计随变更一起提交。
- **向量带有回执。** `Memory.vectorTextHash` 是生成向量所用文本的哈希，只在 upsert 成功后写入，任何文本变化都会清除它。对账会重新嵌入回执缺失或过期的行（每次最多 500 条，沿用现有可见性与 PII 门禁），因此失败的 upsert 不会让旧向量为新文本作证。该回执只证明本设备的索引：账户同步将其归类为 `local`，配对同步会从明文元数据中剥离它。
- **相关性有绝对下限。** 余弦 ≤ 0 的向量命中在融合前丢弃，只由向量路命中的结果相关性不得超过其原始余弦；单纯的排名归一化不再把无关的唯一结果抬到相关性 1。查询扩展按扩展后查询的有效词进行门控，仍拒绝只匹配停用词的结果。

### 12. 统一检索入口，代码成为一个域（2026-11-24 修订）

2026-11-24 对所有检索链路做了一次梳理，发现 §3 并没有落地。实施计划见 `docs/plans/2026-11-24-unified-retrieval-implementation.md`。

- **只有一条路径用了内核。** `createRetrievalKernel` 只服务于 Knowledge Base 的关键词路径。Project Knowledge、Twin、Knowledge Base 的向量路径和 External Bridge 各自实现了一套检索流程，合计用了五种融合权重和三份 LLM 重排。
- **兼容 façade 实际上什么也没保护。** `@cognia/rag` 里有 14 个模块（约 5700 行）没有任何调用方，其中包括 `RAGRuntime` 和 `RAGPipeline`。
- **知识类入库依赖 Twin。** Project Knowledge 和 Knowledge Base 的向量依赖都从 Twin 运行时设置构建，并以 `workerEnabled` 为门槛，而它默认是 `false`。所以在默认设置下，工作区文件会被静默跳过，Knowledge Base 导入会报「后端不可用」。
- **Code Wiki（`lib/wiki/`）只能索引本仓库。** 它的文件过滤写死成 Cognia 自己的目录；写入的 `embedding` 字段没有任何读取方；5 张表没有调用方；它还用正则重新构建了 Code Graph 已经抽取出来的 import 关系。给人读的仓库 Wiki，内置的 RepoWiki 插件（ADR-0146）已经提供。
- **`vector_search` 只能搜自己写进去的内容。** 它只返回 Agent 用 `vector_add_document` 写入的内容，而且默认关闭。它的 embedding 配置读自插件用的向量存储（`stores/vector/vector-store.ts`），保存 Twin 运行时设置时会同步写入这份配置。
- **Code Graph 自成一体。** sidecar 里基于 tree-sitter 和 SQLite FTS5 的代码索引既没有 ADR，也没有和文档类域共用的入口。

本修订取代 §3 的兼容段落和 External RAG 域：

1. **域。** 检索域为 `project`、`kb`、`twin`、`code` 和 `memory`，删除 `external`。External Bridge 是对外提供这些域的一个出口，不再是独立的语料。
2. **唯一流程。** 所有域都通过 `createRetrievalKernel` 检索。Adapter 只负责授权、本域的关键词与向量候选、正文解析和 UI 映射。其余都由内核负责，而且每一项只有一份实现：
   - 一套 RRF 权重；
   - 预算；
   - 重排；
   - 纠错评分；
   - trace 和降级原因；
   - 一种命中与引用结构（`RetrievalHit`、`RetrievalCitation`）。
3. **代码是一个域。** 它的关键词路就是 Code Graph 的 FTS5 检索，在索引所在的地方执行：桌面端在 sidecar 里，通过一个 `feature_call` 操作调用；CLI 和 Host 在进程内调用。
   - **Markdown。** Code Graph 还会把仓库里的 Markdown 按标题分节（过长的章节按行切成连续的分块，搜索只返回其中最匹配的一块），写入同一个 FTS5 索引。代码域不生成 embedding，也不生成 LLM 文章。
   - **导航工具保留。** `codegraph_status`、`codegraph_node`、`codegraph_callers`、`codegraph_callees`、`codegraph_impact` 和 `codegraph_files` 保留为专用工具，因为沿图导航不是排序问题。
   - **按需开启（ADR-0268 P4a，2026-12-13）。** Code Graph 工具与聊天后自动学习默认关闭。沿用已有的显式设置，标准模式保留记忆召回。
   - **只用 SQLite。** 存储只有 SQLite 一种。索引损坏或被锁时，先删除并重建一次；仍然失败就把代码域标为不可用，并给出原因，不再改用另一种排序。
4. **关键词优先入库。** 不管有没有配置 embedding，每个域在入库时都写入关键词行；配置了 embedding 再补向量。profile 变化仍然生成新的 generation（§1）。关键词索引按 generation 缓存，不再每次请求重建。
5. **唯一配置。** 新的 `retrieval` 模块持有共用设置，并在自己的设置页展示：
   - embedding provider 与模型、向量后端，以及它们的凭据；
   - 重排：词面打分、配合重排模型的 AI SDK `rerank()`，或 LLM 打分；
   - 查询扩展；
   - 共用的 topK 和 token 预算。

   Twin、Project Knowledge、Knowledge Base 和 Memory 都读这一份配置。单个 Twin 的 embedding 覆盖、Memory 的自定义后端，以及各域的检索策略选择都删除。Twin worker 开关只管 Twin 自己的蒸馏。各域的开关仍由各自的模块持有。
6. **何时检索。**
   - **Project 和 Knowledge Base** 每轮自动检索，写入同一个提示区，共用一个预算。
   - **Twin** 仍在 identity 区，改为通过内核检索。
   - **Code** 只在 Agent 主动调用时检索。
   - **Memory** 保留自己的提示区，也自己给命中排序：资格判断、稳定键、时间点历史、按类型的时近衰减、来源可信度和信念强度都留在 `@cognia/memory`。它以「成员自排」的域接入内核，内核保留它的顺序；一次检索覆盖多个域时，再用 RRF 和其他域的排序融合。Memory 自己的 LLM 重排和 `llmRerank` 开关删除；检索设置打开重排时，召回改用共用的重排器。profile 变化时重新生成记忆的向量集合。
7. **唯一的 Agent 入口。**
   - **搜索。** `retrieval_search` 接受 `query`、`domains` 和 `topK`，可选域为 `project`、`kb`、`twin` 和 `code`。
   - **阅读。** `retrieval_list_sources`、`retrieval_read_outline`、`retrieval_read` 和 `retrieval_locate` 可以读取任何文档类命中。
   - **替换的工具。** 它们替换 `knowledge_*` 阅读工具，以及 `codegraph_search`、`codegraph_context` 和 `codegraph_explore`。
   - **Twin 文本。** Twin 的命中在应用内和 MCP 上都只返回脱敏投影（ADR-0003 §3）。
8. **到处都是同一个入口。** 这个入口在以下位置都可用：
   - 桌面端的各个 runtime；
   - CLI；
   - 经 tool host 的 `cognia-plugin-tools` 服务接入的引擎；
   - External Bridge MCP 服务，按域授权 `retrieval:code`、`retrieval:project`、`retrieval:kb` 和 `retrieval:twin`。启用 Bridge 时默认只授予 code 和 project；
   - 工作流节点 `retrieval.search`。只有这个节点还能检索 `memory`：个人记忆加上运行所在工作区的项目记录，以运行身份按触发绑定授权读取，可再限定到一个角色和若干记忆类型。它取代 `action.memory.recall`。Agent 的 `retrieval_search` 和 External Bridge 都不检索记忆。
9. **直接删除，不保留兼容层。**
   - Code Wiki：`lib/wiki/`（包括 Wiki Lint，即 ADR-0060 第二阶段）、它的表、`wiki-rebuild` 和 `wiki-lint` 定时任务、`wiki_search`、`wiki_read`、`rag_search`，以及 `wiki:` 和 `rag:` 授权。
   - `vector_*` Agent 工具。它们读取的向量存储配置保留，因为插件的 `ctx.vector` 也在用；这份配置改为跟随检索设置，不再跟随 Twin 设置。
   - `@cognia/rag` 里 14 个没有调用方的模块。
   - 重复的原语：Twin 重排器、corrective filter、手写的 Cohere 重排、MMR 和 adaptive reranker。
   - Code Graph 的内存存储。
   - 工作流节点 `knowledge.retrieve` 和 `action.twin.rag`。

   索引和配置从已存的原文重建，不做任何迁移。插件的 `ctx.vector`、RepoWiki、编辑器 LSP、项目文本搜索和全局搜索保持不变。

影响：

- 从删除阶段到上线 `retrieval_*` 的阶段之间，External Bridge 没有任何检索工具。这段空窗期已经确认接受。
- Memory 最后迁到内核。它的治理规则不变：保留期不参与排序（ADR-0202），命名空间隔离和审核也照旧。
- 真实 embedding provider 和默认的关键词路径分开验证。

## 存储、迁移与回滚

Dexie v163 新增 profile、generation、active pointer、job、trace、encrypted content、tombstone 与 migration journal。v164 新增 Memory 治理索引并迁移 job 状态，v165 为派生 RAG chunk 增加 generation 索引，v166 增加共享上线 kill switch，v167 为 Companion 有界同步增加 Memory updatedAt 索引。旧 confidence/expiry/staleness 明确保持 unknown；旧未审阅 procedural 进入 pending review。

迁移采用可恢复 journal/watermark：新增 schema → 双读比对 → 有界批次加密正文/词法段 → 补 unknown 治理字段 → 构建并校验 generation → 质量门禁 → 原子切读写 → 验证后清空旧明文。

回滚只切 active pointer 与 compatibility adapter；不恢复明文，也不降级到无法解密当前 envelope/key protocol 的客户端。单一 kill switch 停止新 kernel、新摄取与新晋升，同时保留解密、导出、删除、对账与安全 BM25 读取。

## 容量与 SLO

Desktop/Headless 每 profile 目标 100,000 Memory 历史、1,000,000 chunks、10 GB canonical 内容。Web/Mobile 使用同一契约的有界离线集合与最近命中缓存，认证 Desktop/Headless 为在线 authority。

- 热 BM25 p95 ≤ 150 ms；
- native hybrid p95 ≤ 500 ms；
- 首批 context ≤ 700 ms；
- 额外峰值内存 ≤ 512 MB；
- UI 主线程不执行索引。

超时返回明确 BM25 partial result。

## 验证

必须覆盖 locality/PII fail-closed、session override/scope、治理排序与硬排除、任务状态/lease 故障注入、generation 切换失败、encryption/AAD/key rotation、撤权/删除/tombstone、grounding、迁移重启/回滚、中英固定语料 eval、规模/SLO、coverage/type/lint/i18n/static-export/data-governance audit、plugin/companion contract、build 和 Web/Mobile/Tauri E2E。
