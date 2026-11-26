# 统一检索入口实施计划

- **状态**　已评审，待实施 · 2026-11-24 · 基线 `b8ecefb670`
- **决策**　[ADR-0115 §12 统一检索入口，代码成为一个域](../content/docs/zh/adr/0115-unified-memory-rag-infrastructure.md)。ADR-0008 和 ADR-0060 已加注记，指向这次修订。
- **范围**　P1–P6 全部阶段，覆盖 Code Graph、Code Wiki、Project Knowledge、Agent Knowledge Base、`vector_*` 工具、Digital Twin 和 Memory 的检索链路。编辑器 LSP、项目文本搜索、全局搜索、RepoWiki 插件和插件 `ctx.vector` 不在范围内。
- **执行方式**　按 §5 的阶段顺序由会话实施，每个阶段单独提交，阶段内可以再拆成切片。工作树是多个会话共用的，只暂存自己改过的路径（CLAUDE.md 规则 8）。

## 1. 目标与完成标准

Agent 只用一个入口就能同时查代码、项目资料、知识库和 Twin。没有配置 embedding 也能入库和检索。重复的检索链路和死代码全部删除。

完成标准是 §6 里每个阶段的验收场景都通过。关键词路径要在桌面开发环境、CLI 和 External Bridge MCP 上做真实端到端验证。向量路径用固定的假 embedding 验证融合、降级和索引代切换。真实 embedding 服务的实测要等用户提供 key，列为残余风险（§7）。只通过 Jest 不算完成。

## 2. 当前代码事实

| 事实                                                                                                                                                                                                                                                                                | 位置                                                                                                                                                                                                                                                                     |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 统一内核已经存在：领域类型是 `memory \| twin \| project \| kb \| external`，融合权重固定为词法 0.4、向量 0.6。只有 Agent 知识库的关键词路径在用它。                                                                                                                                 | [内核](../../packages/rag/src/retrieval-kernel.ts#L194) · [融合](../../packages/rag/src/retrieval-kernel.ts#L280) · [唯一调用](../../lib/knowledge-base/runtime/retrieve.ts#L212)                                                                                        |
| Project Knowledge、Twin、External Bridge 和 Memory 各自写了一套检索循环，各自调用 RRF，权重各不相同。                                                                                                                                                                               | [Project](../../lib/project-knowledge/runtime/retrieve.ts#L142) · [Twin](../../lib/twin/runtime/apply-twin-context.ts#L420) · [Bridge](../../lib/external-bridge/handlers/rag.ts#L285) · [Memory](../../packages/memory/src/retrieve/retriever.ts#L670)                  |
| `packages/rag` 里有 14 个模块没有任何调用方，约 5700 行，按传递闭包计算（§8 附录 C）。`@cognia/rag` 的顶层导出只被用到 control-plane、retrieval-profile、answer-grounding、retrieval-kernel 和 safe-embedding-gateway 里的符号。                                                    | [index.ts](../../packages/rag/src/index.ts)                                                                                                                                                                                                                              |
| Project Knowledge 和 Agent 知识库的向量依赖都从 `tryBuildTwinDeps()` 构建，而它要求 `workerEnabled`，默认是 `false`。结果是工作区文件入库会静默返回，知识库导入会报「后端不可用」。                                                                                                 | [门槛](../../lib/twin/runtime/build-deps.ts#L122) · [默认值](../../packages/plugin-contract/src/types/twin/index.ts#L771) · [静默返回](../../lib/project-knowledge/wire-ingest.ts#L102) · [报错](../../components/settings/knowledge-base-manager.tsx#L160)              |
| `TwinRuntimeSettings` 同时装着全局检索配置（storage、embedding、reranker、queryExpansion）和 Twin 自己的配置（workerEnabled、llm、extraNameHints）。这一行存在 Dexie `settings` 表里，密钥走 keyring 引用。                                                                         | [字段](../../packages/plugin-contract/src/types/twin/index.ts) · [存储](../../lib/db/twin-runtime-settings.ts#L1)                                                                                                                                                        |
| 插件 `ctx.vector` 和 `vector_*` 工具读的是 `stores/vector/vector-store.ts`。保存 Twin 运行时设置时会同步写入这份配置。                                                                                                                                                              | [同步写入](../../lib/db/twin-runtime-settings.ts#L164) · [ctx.vector](../../lib/plugin/api/vector-api.ts#L50)                                                                                                                                                            |
| Code Wiki 的文件过滤写死成 Cognia 自己的 `lib/app/components/hooks/types`，embedding 字段写入的是占位值，重建时也没有传入 embedding 实现。                                                                                                                                          | [过滤](../../lib/wiki/file-walker.ts#L16) · [占位](../../lib/wiki/orchestrator.ts#L59) · [重建](../../lib/wiki/rebuild-runner.ts#L175)                                                                                                                                   |
| External Bridge 的共用类型（`BridgeScope`、`ExternalBridgeSettings`、`DEFAULT_ENABLED_SCOPES = ["wiki:cognia", "rag:cognia"]`、`McpAuditLogRow`、`WORKFLOW_MCP_LIFECYCLE_TOOL_NAMES`）放在 Wiki 的类型文件里，大约 25 个非 Wiki 文件导入它们。Rust 侧也写死了 `wiki:`/`rag:` 授权。 | [类型](../../packages/plugin-contract/src/types/wiki/index.ts#L219) · [Rust](../../crates/cognia-companion/src/external_bridge.rs#L19) · [MCP 服务](../../crates/cognia-mcp-server/src/http_server.rs#L557)                                                              |
| Code Graph 跑在 sidecar 里：tree-sitter 解析 TS/JS、Python、Rust，写入 `.cognia/codegraph.db`（FTS5）。另有一套纯 JS 内存存储作兜底。默认值桌面是关、CLI 是开。                                                                                                                     | [索引接口](../../sidecar/src/services/code-graph/index-service.ts#L72) · [兜底](../../sidecar/src/services/code-graph/store.ts#L68) · [桌面默认](../../packages/plugin-contract/src/types/agent-config/index.ts#L269) · [CLI 默认](../../cli/src/config/schema.ts#L1621) |
| CLI `/review` 的提示词无条件要求调用 `codegraph_impact`。                                                                                                                                                                                                                           | [提示词](../../lib/agent/prompts/cli-prompts.ts#L312)                                                                                                                                                                                                                    |
| 前端通过 `feature_call` 按操作名调用 sidecar。tool host 提供两个 MCP 服务：`cognia-tools` 放内置工具，`cognia-plugin-tools` 放模块和插件工具。                                                                                                                                      | [分发](../../sidecar/src/host/feature-call/index.ts#L313) · [客户端](../../lib/ai/agent/execution/sidecar-feature-client.ts) · [两个服务](../../sidecar/src/mcp/servers/tool-host.ts#L111)                                                                               |
| 提示区是一个封闭列表，Project Knowledge 和 Agent 知识库各占一个。                                                                                                                                                                                                                   | [列表](../../lib/ai/agent/execution/contributions/context-contributions.ts#L52) · [类型](../../lib/modules/manifest-types.ts#L394)                                                                                                                                       |
| 知识库阅读器已经能同时读知识库和项目文件，插件 `ctx.project` 和来源卡片也在用它。                                                                                                                                                                                                   | [阅读器](../../lib/knowledge-base/runtime/progressive-reading.ts#L106) · [ctx.project](../../lib/plugin/api/project-api.ts#L103)                                                                                                                                         |
| 原文都还在库里：Twin 源文件存在 `messageMedia`（`original.mediaKey`），知识库源存在 `KnowledgeBaseSource.content`，项目文件存在工作区知识列表里。                                                                                                                                   | [Twin](../../packages/plugin-contract/src/types/twin/index.ts) · [知识库](../../types/knowledge-base.ts#L37)                                                                                                                                                             |
| sidecar 依赖里没有 Markdown 解析器，`tree-sitter-wasms` 也没有 Markdown 语法。                                                                                                                                                                                                      | [依赖](../../sidecar/package.json)                                                                                                                                                                                                                                       |

## 3. 已定决策

2026-11-24 的 `/grill-me` 评审定下以下决策。理由写在 ADR-0115 §12。

| #   | 决策                                                                                                                                                                                                                                                                                                                                                            |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | 分层合并：各数据源保留自己建索引的方式，原语和检索流程收进内核，Agent 只有一个入口。                                                                                                                                                                                                                                                                            |
| D2  | 范围是代码加知识。LSP、项目文本搜索、全局搜索、RepoWiki 和插件 `ctx.vector` 不动。                                                                                                                                                                                                                                                                              |
| D3  | 不做兼容：旧索引、旧配置和旧 MCP 工具名直接删除或改名，不写迁移，从已存的原文重建。                                                                                                                                                                                                                                                                             |
| D4  | embedding 可选：入库时一律先写关键词行，配置了 embedding 再补向量。                                                                                                                                                                                                                                                                                             |
| D5  | Code Wiki 整条删除，包括 Wiki Lint。                                                                                                                                                                                                                                                                                                                            |
| D6  | 代码作为内核里的一个域。                                                                                                                                                                                                                                                                                                                                        |
| D7  | project 和 kb 每轮自动注入，合成一个提示区，共用一个预算；Twin 留在 identity 区，改走内核；Memory 的提示区不变。                                                                                                                                                                                                                                                |
| D8  | 新建 `retrieval` 模块和「检索」设置页，放共用的 embedding、向量后端、凭据、重排、查询扩展、topK 和预算。                                                                                                                                                                                                                                                        |
| D9  | Memory 纳入内核，放在最后一个阶段。                                                                                                                                                                                                                                                                                                                             |
| D10 | 删除 `vector_*` 三个工具。它们读的向量存储配置保留给 `ctx.vector`，P2 起改为跟随检索设置。评审时的说法是连这份配置一起删，清点后更正为保留。                                                                                                                                                                                                                    |
| D11 | Code Graph 在桌面和 CLI 都默认开启，`/review` 的提示词改成看工具是否可用。                                                                                                                                                                                                                                                                                      |
| D12 | 工具形态：`retrieval_search` 加 `retrieval_list_sources`、`retrieval_read_outline`、`retrieval_read`、`retrieval_locate`。删除 `knowledge_*` 四个阅读工具和 `codegraph_search`、`codegraph_context`、`codegraph_explore`，保留 `codegraph_status/node/callers/callees/impact/files`。                                                                           |
| D13 | External Bridge 提供同一套 `retrieval_*`，按域授权 `retrieval:code\|project\|kb\|twin`，启用时默认只开 code 和 project。删除 `rag_search`、`wiki_search` 和 `wiki_read`。                                                                                                                                                                                       |
| D14 | 只保留一套全局配置，删除单个 Twin 的 embedding 覆盖和 Memory 的自定义后端。                                                                                                                                                                                                                                                                                     |
| D15 | 工作流新增 `retrieval.search` 节点，删除 `knowledge.retrieve` 和 `action.twin.rag`。`action.memory.recall` 在 P6 并入。                                                                                                                                                                                                                                         |
| D16 | 代码域只在 Agent 调用工具时检索，不自动注入。                                                                                                                                                                                                                                                                                                                   |
| D17 | Code Graph 只保留 SQLite 存储。索引损坏或被锁时，删掉重建一次；仍然失败就把代码域标为不可用并给出原因。                                                                                                                                                                                                                                                         |
| D18 | 仓库里的 Markdown 进代码域：按标题分节，写入同一个 FTS5 索引。                                                                                                                                                                                                                                                                                                  |
| D19 | 共用原语按 ADR-0115 §12 第 2 条收成一套（清单见 §4.3）。                                                                                                                                                                                                                                                                                                        |
| D20 | Twin 命中在应用内和 MCP 上一律返回脱敏文本。                                                                                                                                                                                                                                                                                                                    |
| D21 | 删除各域的检索策略选择和 Twin 的 `enableHybrid`、`hybridKeywordWeight`，topK 和预算合并到检索设置页。各域开关留在原处。                                                                                                                                                                                                                                         |
| D22 | 设计决策写成 ADR-0115 的修订（§12），ADR-0008 和 ADR-0060 加注记。                                                                                                                                                                                                                                                                                              |
| D23 | 先删后建：P1 删除 → P2 底座 → P3 文档域 → P4 代码域与工具 → P5 对外 → P6 Memory，每个阶段单独提交。P1 到 P5 之间 External Bridge 没有检索工具，已确认接受。                                                                                                                                                                                                     |
| D24 | 向量路径先用固定的假 embedding 验证，真实 embedding 实测等用户提供 key。                                                                                                                                                                                                                                                                                        |
| D25 | changeset：P1、P4、P5 用 major，P2、P3、P6 用 minor。                                                                                                                                                                                                                                                                                                           |
| D26 | P5 开工前定（2026-11-25）：External Bridge 的 code 和 project 域跟随工作区授权（`workspaceGrants`）。code 查授权给这个客户端的根目录的 Code Graph，project 查这些根目录所属项目的知识文件；没有授权根目录时两个域都查不到东西，和 `workspace:*` 一样。                                                                                                          |
| D27 | 同上：`retrieval_search` 请求的域只有一部分授权时，只查已授权的域，其余在 `degraded` 里报告为未授权，审计记下实际查询的域；请求的域一个都没授权才拒绝。                                                                                                                                                                                                         |
| D28 | 同上：`retrieval:twin` 授权后由客户端指定 `twinId`，可以查用户的任意 Twin，`retrieval_list_sources` 列出可查的 Twin；结果一律是脱敏文本（D20），不指定就不查 twin 域。                                                                                                                                                                                          |
| D29 | 同上：`retrieval:kb` 按知识库现有的 `mcp` 公开入口规则检查每个来源，没有 ACL 的旧来源不可读；范围是用户的全部知识库，客户端可以指定 id 缩小范围。                                                                                                                                                                                                               |
| D30 | P5 工作流部分开工前定（2026-11-25）：`retrieval.search` 节点四个域都能查。project 查本次运行所属工作区的知识文件；kb 查参数列出的知识库，沿用 `knowledge.retrieve` 的规则（按运行入口和触发者做 ACL，依赖锁冻结的版本生效）；twin 查参数指定的 `twinId`（脱敏）；code 查运行工作区的根目录（多个根时用 `rootId`），没有 Code Graph 的宿主在 `degraded` 里说明。 |
| D31 | 同上：节点输出完整片段（twin 为脱敏文本）、分数、引用和来源，另给一段可直接放进提示词的 `context`，以及 `degraded` 和预算。                                                                                                                                                                                                                                     |
| D32 | 同上：`inbox-triage-twin` 模板和 RAG FAQ 种子工作流改用 `retrieval.search`，不删除。                                                                                                                                                                                                                                                                            |
| D33 | P6 开工前定（2026-11-26）：memory 成员自己排序（资格、稳定键、时间点、时近、可信度、信念都留在 `@cognia/memory`），交给内核的命中带分数和 `ranked`，内核保留这个顺序；一次检索有多个域时，用 RRF 把它和内核对其他域的排序融合。                                                                                                                                 |
| D34 | 同上：删除 Memory 的 `llmRerank` 开关和它的重排提示词。只有检索设置打开重排时，召回才重排，用的是检索设置的共用重排器（选了模型走 `retrieval.rerank` 提示词，否则做词面重排）。                                                                                                                                                                                 |
| D35 | 同上：memory 域读个人记忆加上运行工作区的项目记录，以运行身份按触发绑定授权；可选一个角色收窄读取范围，可按记忆类型过滤；相关度下限取 Memory 设置。                                                                                                                                                                                                             |
| D36 | 同上：P6 的 changeset 改用 major，因为删除了 `action.memory.recall` 节点和 `llmRerank` 设置。取代 D25 里 P6 用 minor 的约定。                                                                                                                                                                                                                                   |

以下几项由实施方按默认值处理，评审时没有单独讨论。如有异议，在对应阶段开工前提出：

- **检索设置的存储。** 沿用 Twin 运行时设置的做法：`settings` 表里一行 `retrieval-runtime`，密钥用 `createKeyringStore("retrieval-runtime")` 存引用，归 `retrieval` 模块所有。`storage`、`embedding`、`reranker` 和 `queryExpansion` 从 `TwinRuntimeSettings` 移走，Twin 只留 `workerEnabled`、`llm`、`extraNameHints` 这类自己的字段。
- **重排和查询扩展用的 LLM。** 在检索设置页从已配置的模型里选一个，不再借用 Twin 的蒸馏模型。不选时只做词面重排和启发式同义词扩展。
- **默认预算。** topK 8，token 预算 2000。原来是项目 topK 5，知识库每库 topK 5、预算 2000。
- **融合。** 统一使用内核现有的 RRF 权重（词法 0.4、向量 0.6，k = 60）。
- **域的接入方式。** 新增集合端口 `retrieval-domain`（`types/modules/ports/retrieval-domain.ts`，并入 `PortCollectionMap`）。project-knowledge、knowledge-base 和 twin 模块各提供一个成员，code 成员由 `retrieval` 模块提供，memory 成员在 P6 加入。内核通过 `loadPortCollection` 读取这些成员，不直接 import 各模块。
- **Markdown 解析。** 给 sidecar 加 `mdast-util-from-markdown`，它符合 CommonMark，代码块里的 `#` 不会被当成标题。
- **关键词缓存。** 在 `retrieval` 模块里做一个 LRU，键是 `(domain, corpusId, generationId)`，新的索引代激活时失效。
- **Twin 的阅读范围。** `retrieval_read` 读 Twin 命中时，只返回脱敏后的片段和相邻片段，不提供大纲和原文。代码命中的详细信息改用 `codegraph_node` 查看。
- **工具权限。** `retrieval_*` 都声明为 `effect: "read"`、`consent: "default"`。
- **External Bridge 的旧授权。** 加载设置时丢掉 `wiki:` 和 `rag:` 授权，不做迁移。

## 4. 设计要点

### 4.1 模块与归属

新建 `lib/retrieval/`，`module.ts` 用 `defineHostModule` 定义，UI 放在 `components/retrieval/module.ui.ts`。它持有：

- **设置**：检索设置行，以及 `components/retrieval/` 下的设置页。设置页在 manifest 的 `settingsSections` 里声明，不改 `settings-nav-config.ts`。
- **内核接线**：从 `retrieval-domain` 集合端口读取各域，统一构建运行时 `buildRetrievalRuntime()`，取代 `tryBuildTwinDeps()` 在检索里的用途，不再检查 `workerEnabled`。
- **入库流水线**：`prepareChunks`、`embedRedactedChunks`、解析逻辑从 `lib/twin/ingest/` 迁过来，`generation-ingest.ts` 和 `safe-embedding.ts` 从 `lib/rag/` 迁过来。只保留一张切块策略表。
- **context 贡献** `retrieval`，占用新的 `retrieval` 提示区。
- **tools 贡献** `retrieval_*`，**workflowNodes 贡献** `retrieval.search`，**prompts 贡献**：P6 时从 Memory 迁过来的重排提示词。

`lib/rag/` 剩下的文件（chat-grounding、compaction-*、profile-dek-store）留在原处。`lib/rag/content-migration.ts` 没有调用方，在 P1 删除。各 manifest 的 `dependsOn: ["rag"]` 在迁移后要改正，`audit:modules` 会检查。

### 4.2 配置

| 设置项                                  | P2 之前                        | P2 之后                   |
| --------------------------------------- | ------------------------------ | ------------------------- |
| embedding 模型、向量后端、云后端凭据    | Twin 设置页                    | 检索设置页                |
| 重排、查询扩展                          | Twin 运行时设置                | 检索设置页                |
| Twin worker 开关                        | 同时卡住项目资料和知识库的入库 | 只管 Twin 蒸馏            |
| 单个 Twin 的 embedding 覆盖             | Twin 设置卡片                  | 删除                      |
| Memory 的检索后端（跟随 Twin / 自定义） | Memory 检索面板                | 删除，Memory 只读检索设置 |
| `ctx.vector` 的向量存储配置             | 保存 Twin 设置时同步           | 保存检索设置时同步        |
| 检索策略、Twin hybrid 开关和权重        | 工作区、知识库、Twin 各自配置  | P3 删除                   |
| topK 和 token 预算                      | 各域各自配置                   | P3 合并到检索设置页       |

### 4.3 内核与原语

保留下来的实现：

- **流程**：`createRetrievalKernel` 是唯一的检索流程。
- **关键词**：`BM25Index` 加按索引代的缓存。
- **融合**：内核里的 RRF。
- **重排**：默认词面打分。配置了重排模型时用 AI SDK `rerank()`，复用 `lib/ai/operations/handlers/ai-sdk-surface.ts` 里的 `rerankGated`；也可以选 LLM 打分。
- **纠错**：`packages/rag` 的 `retrieval-grader`。
- **结构**：命中和引用统一用 `RetrievalHit`、`RetrievalCitation`。
- **向量工具函数**：`provider-embedding` 里各保留一份。

删除的实现：

- 各域自己的检索循环；
- Twin 的 `bm25-index.ts` 和 `reranker.ts`；
- `lib/ai/retrieval/corrective-filter.ts`；
- `packages/rag/src/reranker.ts` 里的 `rerankWithCohere`、`rerankWithMMR`、`rerankWithHeuristics`；
- Memory 的 `llm-rerank.ts` 和 `lib/memory/runtime/rerank-prompt.ts`（P6）；
- `provider-embedding` 里重复的 `euclideanDistance`、`normalize` 和 `findMostSimilar`。

### 4.4 入库

各域共用一条流水线：

1. 由域提供源和解析结果；
2. 按统一的策略表切块；
3. 写入关键词行，即各域原有的 `projectChunks`、`knowledgeBaseChunks`、`twinChunks`；
4. 配置了 embedding 时，云端后端先脱敏，再 embed 并写入向量；
5. 通过 `runGenerationSwap` 激活新的索引代。

没有配置 embedding 时，新的索引代只有关键词，内核的向量路返回 `vector_not_configured`。检索配置的指纹变化时，所有语料都按已存的原文重建一次，这就是 ADR-0115 §1 说的「指纹变化生成新的索引代」，复用 `lib/db/retrieval-control.ts` 里的索引代和检索任务。P2 开工前要核实现有代码有没有「指纹变化后重建」这条路径，没有就补上。按 CLAUDE.md，不写 Dexie `upgrade()` 回填。

### 4.5 检索与注入

`retrieval` 贡献每轮执行一次内核请求，`domains` 取当前可用的 project 和 kb：

- project：会话绑定了工作区，并且开启了 Project Knowledge；
- kb：角色绑定了知识库，并且开启了知识库阅读。

结果写入 `retrieval` 提示区，来源写在 `contextSources["retrieval.search"]` 下。`sources-part`、`sdk-message-adapter`、`context-detail-panel` 这些界面改为读这个键。提示区列表里删掉 `project-knowledge` 和 `agent-knowledge`，加上 `retrieval`。Twin 的 identity 贡献改为调用内核的 twin 域，命中给出 `contentRedacted`。

### 4.6 代码域

- **桌面端。** sidecar 新增 `feature_call` 操作 `code-graph-search`，按仓库根目录打开或复用索引，返回候选结果、代码片段和位置。
- **CLI 和 Host。** 在进程内直接调用 Code Graph 服务。P4 已核实可行：`cli/src/runtime/code-search-backend.ts` 在 CLI 主进程里通过 `setCodeSearchBackend`（`lib/retrieval/code-search.ts`）装上进程内的检索后端。
- **Markdown 节点。** 节点类型为 `section`，名称是标题文字，记录文件路径和行范围，FTS 覆盖标题和正文。
- **不可用的报告方式。** 代码域不可用时，`codegraph_status` 和 `retrieval_search` 的 `degraded` 都会给出原因：SQLite 绑定缺失、重建失败，或者没有工作目录。

### 4.7 工具与对外入口

- `retrieval_search({ query, domains?, topK? })` 返回 `hits[]` 和 `degraded[]`。每个 hit 包含 `id`、`domain`、`source`、`snippet`、`score` 和 `citation`。
- 阅读工具基于现有的 `createKnowledgeReader` 扩展，覆盖 project 和 kb 的源；Twin 只读脱敏片段。阅读器迁到 `lib/retrieval/reading/` 并列为模块 `api`，`ctx.project` 和来源卡片继续使用。
- 这些工具通过模块 tools 贡献到达桌面端两种 runtime、CLI broker 和 tool host 的 `cognia-plugin-tools`。External Bridge 在 `mcp-server/server.ts` 里注册同一套工具，通过 `scripts/build/lib/mcp-host-bridge.mjs` 转发给同样的函数。

## 5. 阶段

每个阶段都要：

- 先写或更新同目录测试（规则 3）；
- 新增的文案同时加 `en` 和 `zh-CN`，然后运行 `pnpm i18n:build`（规则 4）；
- 写 changeset（D25）；
- 更新受影响的 CLAUDE.md 子系统表行和 `docs/content/docs/{en,zh}/` 下的文档；
- 运行 §6 列出的验证。

测试只跑受影响的测试文件，不跑全量（`pnpm test -- <path>`）。

### P1 删除（major）

1. **搬出 External Bridge 的共用类型。** `BridgeScope`、`ALL_BRIDGE_SCOPES`、`DEFAULT_ENABLED_SCOPES`、`ExternalBridgeSettings`、`DEFAULT_EXTERNAL_BRIDGE_SETTINGS`、`McpAuditLogRow` 和 `WORKFLOW_MCP_LIFECYCLE_TOOL_NAMES` 搬到 `packages/plugin-contract/src/types/external-bridge/` 和 `types/external-bridge/`，改掉附录 A.2 里的导入方。删除 `wiki:` 和 `rag:` 授权，在 P5 加回 `retrieval:*` 之前，默认授权为空，Rust 侧的默认值同步修改。
2. **删除 Code Wiki。**
   - 删掉附录 A.1 的全部文件。
   - Dexie 的 wiki 表置为 `null` 并升版本号，按 `dexie-migration` skill 操作：同步 table catalog，运行 `pnpm db:governance:write`。
   - 调度器去掉 `wiki-rebuild` 和 `wiki-lint` 两种任务，重新生成 companion schema、host-command-catalog 和 device-plane-overrides。
   - Prompt Center 去掉 Wiki 提示词。
   - External Bridge 去掉 `wiki.ts`、`rag.ts`、资源和编排里的 Wiki 分支，以及工具注册和说明文字。
   - 删除聊天里 `wiki_search`、`wiki_read`、`rag_search` 的结果渲染。
   - 删除设置页的 Wiki 面板。
   - 同步各个 gate 的基线（附录 A.3），删除 `module-ownership.json` 里的 `wiki` 行。
   - 删除或改写 External Bridge 相关的子系统文档，重新生成 `support-docs.generated.json`。
3. **删除 `vector_*` 工具。**
   - 删掉 `lib/vector/agent-{tools,vector-service,collections,tool-audit,tool-permissions}.ts` 及其测试，`lib/vector/module.ts` 去掉 tools。
   - 改掉 `best-of-n`、`probe-policy` 里的工具名，删除 `selfInvokeTools.vector` 及其设置开关，删除 `2026-11-07-vector-agent-tools-stores` 基线例外。
   - 保留 `stores/vector/vector-store.ts` 和 `lib/vector/runtime-adapters.ts`。
4. **删除 `packages/rag` 的 14 个死模块**（附录 C）及其测试，同时删掉 `index.ts` 里的对应导出。同步 `personal-egress-network-sites.json`、`llm-ledger-boundary-baseline`、convergence 盘点里的条目。删除 `lib/rag/content-migration.ts`。
5. **删除 Code Graph 的内存存储。**
   - 删掉 `store-memory.ts`、`store-memory.test.ts` 和 `store-parity.test.ts`。
   - 其他文件从 `store-memory.ts` 导入的类型，挪到 `store.ts` 或一个新的类型文件。
   - 去掉 `forceMemory` 选项，测试改用 SQLite 的 `:memory:`。
   - 实现 D17 的「重建一次，再失败就报不可用」。

### P2 底座（minor）

1. 按 §4.1 新建 `retrieval` 模块、`retrieval-domain` 端口和检索设置行（含 keyring）。
2. 把入库流水线和相关工具函数迁进 `retrieval` 模块，Twin、Project Knowledge 和知识库改为通过模块 `api` 调用。
3. 实现 `buildRetrievalRuntime()`，Project Knowledge、知识库、Twin 和 Memory 都换成用它，不再检查 `workerEnabled`。
4. 入库改为关键词优先（§4.4）：
   - `wire-ingest.ts` 在没有 embedding 时也照常入库；
   - 知识库管理器不再报「后端不可用」；
   - 工作流的 `knowledge.embed` 节点改用批量的 `embedRedactedChunks`；
   - 实现「指纹变化后重建」。
5. 新建检索设置页，按 §4.2 的表把设置项从 Twin 设置页移过来。删除单个 Twin 的 embedding 覆盖（卡片、状态、解析函数、Dexie 写入和类型），删除 Memory 检索面板里「跟随 Twin / 自定义」的选择。`ctx.vector` 的向量存储配置改为在保存检索设置时同步。
6. CLAUDE.md 子系统表新增 Retrieval 一行。

### P3 文档域走内核（minor）

1. 实现 project、kb、twin 三个 `retrieval-domain` 成员，内核成为唯一的检索流程。按 §4.3 删除旧的检索循环和重复原语。
2. 新建 `retrieval` 提示区和 context 贡献，删除 `project-knowledge.retrieval` 和 `knowledge-base.retrieval` 两个贡献。界面消费方改为读 `contextSources["retrieval.search"]`。
3. Twin 的 identity 贡献改走内核，统一脱敏。
4. 删除各域的检索策略选择、Twin 的 `enableHybrid` 和 `hybridKeywordWeight`、项目的 `ragTopK`，以及知识库的 `topKPerBase` 和 `ragTokenBudget`，改由检索设置页的共用预算控制。同时改掉 `twin-binding-section`、`twin-header-badge`、`workspace-knowledge-section` 和 `knowledge-base-manager`。

### P4 代码域与统一工具（major）

1. Code Graph 加上 Markdown 解析（§4.6）和 `code-graph-search` 操作，接入内核的 code 域。
2. `retrieval` 模块上线 `retrieval_*` 五个工具，阅读器迁到 `lib/retrieval/reading/`。
3. 删除 `knowledge_*` 四个工具（`lib/knowledge-base/agent-tools.ts`、manifest、`probe-policy` 和测试），`reader` 贡献迁进 `retrieval` 模块。
4. 删除 `codegraph_search`、`codegraph_context` 和 `codegraph_explore`，以及只有它们在用的 `context-builder.ts` 和 random-walk 代码。工具名只在 `names.ts` 里定义一份：`builtin-tools-data.json` 和 `cli/src/tui/commands/builtins.ts` 由测试对照 `names.ts` 检查。同步 golden 工具清单。
5. 把 `DEFAULT_BUILTIN_TOOLS.codeGraph` 改为 `true`，去掉 `desktopOnly`。`/review` 的提示词（`cli-prompts.ts`、`review-command.ts`）改为按工具是否可用。
6. CLAUDE.md 补上 Code Graph 和检索工具的说明。

### P5 对外（major）

1. External Bridge 注册 `retrieval_*`，按域授权 `retrieval:*`，默认授权为 code 和 project。同步修改授权面板、`permission-gate`、审计，以及 Rust 侧的默认值和类型。

   实现（D26–D29）：`lib/retrieval/external.ts` 用授权拼出的选择构造对话上下文，复用 `retrieval_*` 的工具代码；`lib/external-bridge/handlers/retrieval.ts` 把授权换成选择，客户端用 `root`、`twinId`、`knowledgeBaseIds` 指定范围；`checkRetrievalCall` 按域拆分授权。每次调用重新取范围，有自己的阅读预算。桥上没有 `codegraph_*`，代码命中用 `workspace_read` 读。

2. 按 `workflow-node` skill 新增 `retrieval.search` 节点。删除 `knowledge.retrieve` 和 `action.twin.rag`：
   - 节点目录、参数 schema、执行器、step-executor 和 execution-authority；
   - 插件契约里的节点类型；
   - fixture、seed、`inbox-triage-twin` 模板、配置界面和 i18n；
   - 两个 e2e 用例。

   Dify 导入改为映射到 `retrieval.search`。

   实现（D30–D32）：节点放在工作流模块（`lib/workflow/nodes/retrieval/`），没有作为 `retrieval` 模块的 `workflowNodes` 贡献，因为工作流已经依赖检索，反过来注册会形成模块环；它只通过检索的 api 文件 `lib/retrieval/external.ts`（`searchSelectedRetrieval`）检索，和 `retrieval_search` 共用 `searchCapturedDomains`。kb 域成员在搜索前检查固定版本是否还在，固定版本的检索失败会让步骤失败。Dify 的 `score_threshold` 不再映射，导入时给出 `feature_not_ported` 警告。`lib/knowledge-base/runtime/retrieve.ts` 在生产中已无调用方；结构化阅读评测的 fixture 测试改为直接调用 `searchRetrieval` 后，它和它的测试一并删除。

### P6 Memory（major，见 D36）

1. Memory 召回改为内核里的 memory 成员，保留治理规则：保留期不参与排序、命名空间隔离、审核。按 §4.3 删除 Memory 自己的 LLM 重排和重排提示词，重排提示词迁到 `retrieval` 模块的 prompts 贡献。
2. `action.memory.recall` 并入 `retrieval.search`，工作流节点可以选 memory 域。Agent 用的 `retrieval_search` 仍然不含 memory。
3. Memory 的提示区不变。

   实现（D33–D36）：
   - **成员。** `lib/memory/retrieval-domain.ts` 是 `retrieval-domain` 的 memory 成员。它沿用 `retrieveMemoriesWithOutcome` 排序，以运行身份调用 `authorizeMemoryRead`，打分前后各检查一次读取授权，再用 `markInjectedMemories` 把读到的个人内容记在运行上。
   - **内核。** `searchRetrieval` 把带 `ranked` 的成员行绕过内核的 BM25 和向量打分，按成员给的顺序和内核排序做 RRF 融合，再套用 topK 和预算。
   - **只对工作流开放。** memory 成员的工具范围只来自 `hostDeps.memoryRead`，只有工作流节点的选择会设它，所以对话里的 `retrieval_*` 和 External Bridge 看不到 memory 域。
   - **重排。** `@cognia/memory` 的 `llm-rerank.ts` 删除，`applyRerank` 留在 retriever 里，重排窗口不变。`lib/memory/runtime/build-deps.ts` 通过 `tryBuildRetrievalReranker` 读检索设置，用 `lib/retrieval/rerank.ts` 重排。Memory 的重排提示词没有迁移而是直接删除，因为检索模块已有 `retrieval.rerank` 提示词。
   - **重建。** profile 变化时，memory 成员把向量集合当作一个语料重建：删掉 `cognia_memory`，重新嵌入本人可读、没有 PII 的活动记忆。暂时嵌入不了的记忆清掉文本哈希，交给每日对账。
   - **节点。** `retrieval.search` 新增 `memoryCharacterId` 和 `memoryTypes` 参数。`action.memory.recall` 的执行器、表单和 i18n 删除，旧图由 `retired-kinds.ts` 报告应改用 `retrieval.search`。

## 6. 验收

| 阶段 | 场景                                                                                                                                                                                                                                                                  | 环境                                                                               |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| P1   | External Bridge MCP 的 `tools/list` 里没有 `wiki_*` 和 `rag_search`。设置页 External Bridge 页面能正常打开，没有 Wiki 面板。真实 CLI broker 启动 MCP 子进程后，`codegraph_*` 能在临时仓库建出 SQLite 索引并返回调用者。损坏 `.cognia/codegraph.db` 后能自动重建一次。 | 桌面开发环境、CLI                                                                  |
| P2   | 不配置 embedding、Twin worker 关闭：加入一个工作区文件后写出关键词行，并激活一个只有关键词的索引代；知识库导入成功。配置假 embedding 后，修改模型会触发重建并写出向量。检索设置页能保存配置，密钥只出现在 keyring 里，不在 Dexie 行里。                               | 桌面开发环境（按 `tauri-stub-browser-verify` 或 `dev-ui-seeding-recipe` 准备数据） |
| P3   | 一轮对话里只出现一个检索提示区，同时含 project 和 kb 的命中，并遵守共用预算。没有向量时，trace 里有 `vector_not_configured`。用假 embedding 时能看到融合分数。Twin 对话的 identity 区命中是脱敏文本。                                                                 | 桌面开发环境                                                                       |
| P4   | 在临时仓库里，`retrieval_search` 按 code 域能同时返回符号和 Markdown 小节。`tools/list` 里有 6 个 `codegraph_*` 和 5 个 `retrieval_*`。桌面端 Agent 一次调用能同时查 project、kb 和 code。在本仓库上实测首次建图耗时，结果写进 §7。                                   | CLI（真实 broker 加 MCP 子进程）、桌面开发环境                                     |
| P5   | 外部 MCP 客户端能列出 `retrieval_*`，默认只能查 code 和 project，授权后才能查 twin，twin 结果是脱敏文本。工作流 `retrieval.search` 节点能跑通。                                                                                                                       | External Bridge MCP、静态构建 e2e（见 `e2e-needs-static-build`）                   |
| P6   | Memory 检索评测（`packages/memory/src/eval/retrieval-eval.ts`）迁移前后结果一致。`action.memory.recall` 的已有用法能用 `retrieval.search` 加 memory 域替代。                                                                                                          | 本地 Jest 评测、桌面开发环境                                                       |

每个阶段都要跑的检查：`pnpm typecheck`、`pnpm lint`、`pnpm audit:modules`、`pnpm audit:colocated-tests`、`pnpm lint:i18n`、`pnpm i18n:build:check`。另外按改动范围加跑：

- 改了 sidecar：`pnpm sidecar:test`、`pnpm sidecar:typecheck`、`pnpm audit:sidecar-architecture`；
- 改了 schema：`pnpm db:governance:write` 之后不应再有差异；
- 改了文档：`pnpm docs:build`；
- 改了 Rust：对相关 crate 运行 `cargo check` 和 `cargo test`。

提交前运行 `preflight`。

## 7. 风险与待核实

- **真实 embedding 没有实测。** aiden 代理没有 embeddings 接口，本机也没有 Ollama。向量路径只用假 embedding 验证过，要等用户提供 key 后补测。
- **大仓库首次建图原先在本仓库上跑不完（P4 实测，2026-11-24/25；2026-11-25 已修复内存问题，见本条末尾）。** 代码域只走工具，不会拖慢发消息，但第一次调用 `retrieval_search(code)` 会触发整库建图：
  - 本仓库约 3.4 万个可索引文件。第一次运行约 5 分钟索引了 27,320 个文件（65 万个节点，库文件 1.27 GB），随后应用被退出，进程中断。
  - 续跑时跳过内容哈希未变的文件，又用了 323 s（user 224 s），索引到 34,333 个文件、81.9 万个节点、84.6 万条边（库文件 1.63 GB），然后 Node 报 `JavaScript heap out of memory`（堆约 4 GB，峰值 RSS 5.07 GB）退出。
  - 原因：`resolveAll`（`sidecar/src/services/code-graph/resolver-pass.ts`）在全部文件入库后一次性读出全库的未解析引用，在一个数组里逐条解析，堆占用随整库引用数增长。
  - 只索引 `lib/`（12,301 个文件）：HEAD 的代码 282 s，P4 的代码 287 s，峰值 RSS 都约 9 GB，GC 后存活堆不到 10 MB。Markdown 小节没有带来可测的额外开销，内存问题在 P4 之前就有。
  - 后果：在这种规模的仓库上，第一次代码检索超过工具的 300 s 超时，之后建图进程（桌面是 sidecar，CLI 是 CLI 进程本身）内存溢出退出。P4 把桌面默认也改成开启，因此这个问题默认可达。修复方向：分批解析引用、限制峰值内存，并在后台预建索引。
  - 第一轮修复（2026-11-25，f8ff8e582e）：`resolveAll` 按引用名分页（每页 256 个名字），每个名字的候选节点只取一次、只排一次序，每页的边写完再读下一页，整个解析仍在一个事务里。歧义边的 `metadata` 只记同名节点的数量（`{"alternatives": n}`），不再列出全部候选 id：`t` 这个名字有 45,445 条引用、7,567 个同名节点，旧写法要写 3 亿多个 id。非相对路径的 import 改用一次建好的尾路径索引，不再对每条 import 扫一遍全部文件。
  - 修复后续跑上面那个中断的库：第一次检索 102 s 返回，峰值 RSS 627 MB，解析了 3,407,609 条引用中的 2,570,986 条（47.2 万条唯一、209.9 万条歧义），库文件 2.58 GB。从零全量建图：386 s（第一次检索 374 s 返回），峰值 RSS 743 MB，34,333 个文件、339 万条边、库文件 2.58 GB，解析结果与续跑完全一致。单独跑一次解析 59.6 s、RSS 508 MB。
  - 第一轮修复之后还剩两个问题：①从零建图 386 s，超过 `retrieval_search` 当时的 300 s 超时；②解析是同步的，本仓库一次 60 s，期间建图进程的事件循环被阻塞，而且任何文件改动后的下一次同步都会重跑全量解析。第一轮另外修了一个相关缺陷："解析待做"原来只记在进程内存里，进程在解析阶段被杀掉（比如这次 OOM）后，如果没有文件变化，下次打开就不会再解析。
  - 第二轮修复（2026-11-25）：
    - 增量解析：每次写图都在同一个事务里记下哪些引用要重新链接（`dirty_names` 表，每行是一个名字加一个起始引用 id）。改动文件里符号的 name 和 qualified name 从 0 开始记，因为所有同名引用都可能改指别处；文件里新引用的名字从这批引用的最小 id 开始记，因为引用 id 只增不减，这样只会重链新引用；原来 import 到被删除或被替换的文件的引用，从它自己的 id 开始记。新增文件时另记一个 `imports` 标记，下次解析时把所有 import 引用都标脏。每条解析出来的边记下它链接的引用（`edges.ref_id`），重新链接时按引用 id 删边。解析改名为 `resolvePending`：每个脏名字的候选节点只取一次，它的引用按 id 顺序处理；每个事务最多 1 万条引用，常用名字会拆成几个事务，处理完最后一批才清掉这个名字。事务之间让出事件循环。从零建图就是"所有名字都脏"的情况；进程中断后，剩下的脏名字留给下一次。
    - 库版本升到 2。旧版本的索引文件在首次打开时直接删掉重建：删文件是瞬时的，而 `DROP TABLE` 一个 2.6 GB 的索引要读遍所有页，实测阻塞约 15 s。检索改用便宜的 `progress()`（只数文件），不再每次调 `status()`：后者的计数要扫描全部边和引用，本仓库每次要几秒。
    - 检索最多等索引 20 s（`INDEX_WAIT_MS`），没建完就让代码域报"还在构建，已索引 N 个文件"，其他域照常返回，建图在后台继续。建图中的索引不会被空闲关闭或打开数上限淘汰掉；后台建图失败会关掉这个索引，下次检索重新打开。`retrieval_search` 的超时降到 120 s。
    - 本仓库从零建图实测：第一次检索 20.0 s 返回"还在构建，已索引 3,923 个文件"；之后每 15 s 检索一次，430 s 时索引可用；进程总共 438 s，峰值 RSS 857 MB，库文件 2.64 GB。在 `lib/retrieval/search.ts` 末尾加一个函数后再检索：1.79 s 返回并命中新函数，事件循环最长阻塞 32 ms。作为对比，第二轮的第一版只按名字记脏、每页 256 个名字，同样的改动要 8.4 s：引用名 `map` 这类常用名字会被全库重链。
    - 单独跑一次全量重链：129–179 s（比第一轮单事务的 60 s 慢），RSS 201 MB，共 2,590 个事务，平均每个约 44 ms。但个别事务提交时有 2–4 s 的尖峰，即使只有约 2,000 条引用也会出现。关掉 WAL 自动 checkpoint 后尖峰仍在（115 个超过 250 ms），所以原因是在 2.6 GB 文件上随机读写页（本机磁盘 97% 已满，还有 EDR），不是 checkpoint。
  - 第二轮之后还剩两个问题：①首次建图时仍有秒级阻塞，来自上面那些 I/O 尖峰和同步的 tree-sitter 解析。改动前实测，主线程事件循环最长阻塞 5.3 s，p99 420 ms，建图 555 s。加大 SQLite 页缓存消不掉提交尖峰。②`retrieval_search` 的代码检索和 `codegraph_*` 工具在不同进程里各开一个索引服务（桌面是 sidecar 的检索和工具进程，CLI 是 CLI 进程和工具桥进程），第一次建图时两边会重复建图、争 SQLite 写锁。
  - 第三轮修复（2026-11-25）：
    - 写入挪到 worker 线程。遍历、哈希、tree-sitter 解析、写库和重链都在 `index-writer.ts`，由 `index-writer-worker.ts` 放到单独的线程上跑。主线程只留文件监听、待同步路径和一个只读连接，读连接的 busy 超时是 200 ms。线程起不来时退回主线程写入，`onWriter` 报 `fallback`。CLI 的 Bun 可执行文件里，`import.meta.url` 都指向可执行文件本身，所以 worker 模块要作为额外的 entrypoint 编进去（`CLI_WORKER_ENTRYPOINTS`），再按它在仓库里的路径启动。
    - 每个进程每个仓库只有一个索引服务（`index-registry.ts`，按 realpath 计数持有）。`retrieval_search` 的代码检索和各个会话的 `codegraph_*` 工具共用它。
    - 跨进程写租约：库里有一行 `write_lease`，60 s 过期，每 10 s 续一次。拿不到租约就每秒查一次。过期的租约说明写入者已经死了，可以接管。续租时发现被别的进程接管，就停止写入。写入者先读后写，没有活时不碰租约。
    - 并发打开新文件：两个进程同时打开一个新文件时，`PRAGMA journal_mode = WAL` 可能不经 busy handler、直接返回 SQLITE_BUSY，本机 60 次复现 1 次。现在建表和写 `user_version` 在同一个 `BEGIN IMMEDIATE` 事务里，另一个进程不会把建到一半的文件当成旧版本删掉。写入者打开时遇到 busy 就重试，读连接遇到 busy 就等下一次同步。
    - `codegraph_*` 工具也最多等 20 s，没建完就回答"还在构建，已索引 N 个文件"，和代码检索一样。
    - 第一次两进程实测在修并发打开之前：一个进程打开时报 `database is locked` 退出，另一个进程的主线程有一次 2.7 s 阻塞，原因没有单独定位。修复后重跑，两者都没有再出现。
    - 修复后实测：在本仓库副本上从零建图，两个进程相隔 0.3 s 打开同一个索引，分别代表 sidecar 和工具桥。磁盘空闲 7–9 GB，另一个会话的 cargo 同时在编译。只有先拿到租约的进程解析了文件（34,332 个）。另一个进程解析了 0 个，等租约释放后只做了一遍哈希比对。两个进程在 20 s 时都回答"还在构建"（约 3,100 个文件），分别在 526 s 和 535 s 可用，之后的同步不再写库。用 `monitorEventLoopDelay` 测主线程事件循环，最长阻塞 73 ms 和 78 ms，p99 11 ms。按 CPU profile 看，超过 50 ms 的任务只有启动时加载模块（111 ms）和建图期间 `progress()` 数文件（54–70 ms）。结束时整个进程的 RSS 约 205 MB，库文件 2.64 GB。
    - 没有实测：没有端到端构建 Bun 正式发布的 CLI 二进制，只用真实模块编了一个检查用的可执行文件，确认 worker 能在里面启动。桌面安装包也没有实测。
- **安装包里是否带了 SQLite 绑定没有实测。** 打包脚本显示桌面 sidecar、CLI（bun:sqlite）和 Host 都带了，但没有在安装包上验证过。D17 保证缺失时会明确报不可用。
- **External Bridge 的空窗期。** P1 到 P5 之间对外没有检索工具，已确认接受。
- **CLI 进程内调用 Code Graph（已核实）。** P4 起 CLI 主进程直接调用 Code Graph 服务（见 §4.6），真实 CLI broker 加 MCP 子进程的实测已通过。
- **范围外的观察，没有核实。** `ctx.vector.embed`、工作流执行器和连接器运行时有直接调用 `generateEmbedding` 的地方，可能绕过了 ADR-0115 §2 要求的 `SafeEmbeddingGateway`。不在这次范围内，需要单独核实。
- **共用工作树。** 其他会话可能同时在改 `lib/db/schema.ts`、i18n 聚合文件和 gate 基线。提交时只暂存自己的改动；schema 版本号冲突时按 `dexie-migration` skill 处理。

## 8. 附录

### A. P1：Code Wiki 删除清单

**A.1 整个删除的文件**

- `lib/wiki/**`（34 个文件，包括 agents、lint、schedule 和测试）
- `lib/db/wiki-{articles,build-jobs,corpora,corpus-manifest,lint-results,manifest,sections}.ts` 及其测试
- `types/wiki/index.ts`、`packages/plugin-contract/src/types/wiki/index.ts`：先按 P1.1 搬出共用类型
- `components/settings/external-bridge/{wiki-lint-card,wiki-rebuild-card}.tsx` 及其测试和 story，`components/settings/external-bridge/panels/wiki-panel.tsx`
- `lib/scheduler/executors/{wiki-lint,wiki-rebuild}-executor.ts` 及其测试
- `components/chat/message-parts/mcp-renderers/{wiki-read-card,wiki-search-card}.tsx` 及其测试和 story
- `lib/external-bridge/handlers/{wiki,rag}.ts` 及其测试

**A.2 需要修改的引用方**

- **改导入 `@/types/wiki` 的文件：**
  - `lib/db/schema.ts`、`lib/db/mcp-audit-log.ts`、`lib/mcp/operations.ts`
  - `lib/external-bridge/{audit-log,types,permission-gate,tauri-control}.ts`
  - `lib/external-bridge/workspace/{grants,plugin-alignment}.ts`
  - `lib/external-bridge/mcp-server/{workspace-tools,standalone-entry,server}.ts`、`lib/external-bridge/handlers/{workflow,resources}.ts`
  - `lib/storybook/fixtures/settings-mcp.ts`、`components/settings/mcp/mcp-health-tab.tsx`
  - `components/settings/external-bridge/{external-bridge-section,nav-config}.tsx`、`components/settings/external-bridge/panels/{scopes,server,setup,workspace}-panel.tsx`
  - `packages/plugin-contract/src/types/agent-config/index.ts`
- **数据：**
  - `lib/db/schema.ts` 里的 wiki 表和类型属性
  - `lib/data-governance/table-catalog.ts`、`lib/data-governance/content-protection-baseline.json`
- **调度器：**
  - `lib/scheduler/{executor-owners,host-support,catchup-policy}.ts`、`lib/scheduler/executors/index.ts`
  - `packages/plugin-contract/src/types/scheduler/index.ts`、`lib/placement/machine-bound.ts`
  - `lib/workflow/nodes/params-schemas.ts`、`lib/workflow/nodes/shared/executor-support.ts`
  - `components/workflow/editor/inspector/forms/form-support.tsx`、`components/scheduler/task-form.tsx`（注释）
- **重新生成的契约：**
  - `scripts/build/companion-request-schema-contracts.mjs`、`protocol/companion-response-schemas.json`
  - `crates/cognia-headless-contract/assets/device-plane-overrides.json`、`crates/cognia-cli/assets/host-command-catalog.json`
  - `cli/src/api/generated/command-index.ts`
- **External Bridge：**
  - `lib/external-bridge/mcp-server/server.ts`：工具注册、授权检查和说明文字
  - `lib/external-bridge/types.ts`：工具到授权的映射
  - `lib/external-bridge/permission-gate.ts`、`lib/external-bridge/handlers/{resources,orchestration}.ts`
  - `scripts/build/lib/mcp-host-bridge.mjs`
- **界面：**
  - `components/chat/message-parts/{mcp-tool-card,structured-tool-part}.tsx`
  - `components/settings/external-bridge/{external-bridge-section,panels/scopes-panel}.tsx`
  - `components/settings/settings-component-audit.test.ts`
- **其他：**
  - `lib/prompts/catalog.ts`：`WIKI_SYSTEM_VOICE_PROMPT`
  - `jest.config.ts`、`scripts/test/coverage-sources.json`
  - `lib/issues/github-sync-schedule.ts`、`lib/radar/radar-cron-bridge.ts`：只改注释
- **Rust：**
  - `crates/cognia-companion/src/external_bridge.rs`
  - `crates/cognia-mcp-server/src/{http_server,types}.rs`
- **i18n：** `en` 和 `zh-CN` 下的 `scheduler.json`、`settings/externalBridge.json`、`workflows/forms.json`、`chat.json` 和 `mcp.json` 里的 Wiki 键。其他文件里有 `wiki` 字样的（比如 Wikipedia）要逐个确认。
- **文档：**
  - `docs/content/docs/{en,zh}/subsystems/external-bridge/` 下的 `index`、`wiki-generator`、`knowledge-tools`、`mcp-server`、`permission-model`、`audit-and-settings` 和 `meta.json`
  - `subsystems/mcp/consumption-surfaces.mdx`、`subsystems/scheduler.mdx`
  - CLAUDE.md 的 External Bridge 行和 Wiki lint 行
  - `lib/support-agent/support-docs.generated.json` 重新生成

**A.3 Gate 基线**

`scripts/gates/` 下的这些文件：

- `host-parity-annotations.json`、`i18n-baseline.json`、`llm-ledger-boundary-baseline.json`
- `loading-states-baseline.json`、`modules-baseline.json`、`colocated-test-baseline.json`
- `module-ownership.json`：删除 `wiki` 行
- `convergence/inventories/{durable-queues,run-tables}.json`、`convergence/reconciliation.md`

基线只减不增。

### B. P1：`vector_*` 工具

- **删除：**
  - `lib/vector/agent-{tools,vector-service,collections,tool-audit,tool-permissions}.ts` 及其测试
  - `lib/vector/module.ts` 里的 tools 声明
- **修改：**
  - `lib/best-of-n/core.ts`、`lib/harness/runtime/probe-policy.ts`
  - `packages/plugin-contract/src/types/agent-config/index.ts`：`selfInvokeTools.vector`
  - `components/settings/tools/tool-settings-section.tsx`、`cli/src/config/to-build-context.ts`
  - `lib/claude/build-options.test.ts`、`lib/plugin/bridge/agent-tool-dispatch.test.ts`
  - `scripts/gates/baseline-exceptions/2026-11-07-vector-agent-tools-stores.json`
  - `scripts/gates/convergence/inventories/lib-store-imperative.json`
- **保留：** `stores/vector/vector-store.ts`（`ctx.vector` 和 Twin 设置同步在用）、`lib/vector/runtime-adapters.ts`、`crates/cognia-vector` 的全部命令。

### C. P1：`packages/rag` 死模块

这 14 个模块都没有外部调用方：

- `rag-pipeline`、`rag-runtime`、`rag-tools`、`tool-utils`
- `contextual-retrieval`、`adaptive-reranker`、`rag-evaluator`、`find-relevant`
- `embedding-batcher`、`cache`、`collection-manager`、`persistent-storage`
- `consumption-contract`、`bm25-segment`

它们彼此 import，但不被存活模块引用，存活模块的集合是从 `@cognia/rag` 顶层导出实际用到的符号，以及外部的子路径导入，按传递闭包算出来的。删除时：

- 同时删掉它们的测试和 `packages/rag/src/index.ts` 里的对应导出；
- `package.json` 的 `exports` 只有通配 `./*`，不用改；
- 同步 `lib/execution/personal-egress-network-sites.json`、`lib/execution/personal-visibility-guard.test.ts`、`scripts/gates/llm-ledger-boundary-baseline.json`、`scripts/gates/convergence/inventories/caps.json` 和 `reconciliation.md`。

### D. P1：Code Graph 内存存储

- **删除：** `sidecar/src/services/code-graph/store-memory.ts`、`store-memory.test.ts`、`store-parity.test.ts`。
- **类型改从新位置导入：** `context-builder.ts`、`extractor.ts`、`graph.ts`、`index-service.ts`、`resolver-pass.ts`、`store-sqlite.ts`、`store.ts` 和 `sidecar/src/tools/builtin/code-graph/tools.ts`。
- **去掉 `forceMemory`：** `index-service.ts` 及其测试、`extraction-pool.test.ts`。
- **测试改用 SQLite `:memory:`：** `context-builder.test.ts`、`graph.test.ts`、`resolver-pass.test.ts` 和 `extractor.test.ts`。
