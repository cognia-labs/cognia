# Agent 会话导入导出复查

- Status: verifying
- Lane: deep
- Created: 2026-12-11
- Updated: 2026-12-11
- Related: [ADR-0062 会话导入](../content/docs/en/adr/0062-external-agent-session-import.md) · [ADR-0217 集成边界](../content/docs/en/adr/0217-agent-integrations-are-packages-behind-host-ports.md) · [ADR-0103 跨 Host 交接](../content/docs/en/adr/0103-cross-host-session-handoff.md) · [2026-12-01 普通对话迁移审计](2026-12-01-conversation-history-transfer-audit.md)

## Original request

> 帮我复查现在的Agent会话导入导出的缺口，看看差什么功能，性能是否存在卡点，或者存在什么问题，并且对照业内的优秀实践，充分学习，然后扫描第一次之后用subagent做一次对抗性审查，然后列出为完整的问题列表

## Knowledge

| ID  | Statement                                                               | State    | Basis                                              | Depends on |
| --- | ----------------------------------------------------------------------- | -------- | -------------------------------------------------- | ---------- |
| G1  | 核对 Agent 会话的迁移、恢复及导出行为，完成首轮、行业调研和独立对抗复核 | Agreed   | 用户请求，2026-12-11                               | -          |
| C1  | 基线为 dev c0e7adb259 加当时所见工作树，合成数据单独执行                | Verified | 2026-12-11 Git、源码和本地工具输出                 | -          |
| O1  | Web 多文件、Codex 同 ID 文件、watch 局部图和账号切换均存在复现          | Verified | A01、A02、A04、A05，各用实际导入器或持久层         | C1         |
| O2  | Codex 分页日志和 CLI canonical 往返均有实证缺失                         | Verified | A03、A09；当前解析器与会话库                       | C1         |
| O3  | 文件扫描、单次解析和 CLI 工具结果折叠有可量化开销                       | Verified | A21、A22、A25；macOS arm64，Node 26.12.1，合成样本 | C1         |
| O4  | 普通单条/批量配对导出已有 Host 权威读取，普通对话 JSON 有 Cognia 导入器 | Verified | 当前入口、目录与聚焦测试通过                       | C1         |
| Q1  | 真实 Tauri、配对 Web、Capacitor、各发行版及长历史的分位数仍未知         | Open     | 本轮没有运行实际 Host、原生 Agent 或真机迁移       | C1         |

## Problem frame

从文件、桌面发现或已有运行时选择一个明确的 Agent 会话版本，能够预判导入改动，在选定账号和项目写入或可靠重试。读者应能区分普通可读副本、可回导的 Agent 会话、同运行时原生恢复与跨 Host 交接。范围包含这些入口相交的记录、工具、子会话、附件、恢复指针和性能。全量备份、公共分享、模型上下文生成和各供应商私有运行状态只核对与此流程相交的部分。

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                                   |
| ------------ | ------ | ------------------------------------------------------------- |
| scale        | high   | Agent 选择器、监视器、普通会话导出、TUI、CLI RPC 和 Host 交接 |
| technical    | high   | 双向格式、上游演进、原生状态、关系图及大载荷                  |
| coupling     | high   | 文件与 IPC、Dexie、运行目标、权限和原生握手                   |
| requirement  | medium | 产品已有不同的保真与恢复能力，入口需要清楚揭示各自范围        |
| verification | high   | 逻辑可合成复现，真实用户体验需要 Native、Host 和设备          |
| risk         | high   | 错库、错误历史归档、静默丢失或绑定错误比普通失败更难发现      |

## Risks

| ID  | Risk (impact)                          | Severity | Source                                | Claim                                            | Refuted by                                     |
| --- | -------------------------------------- | -------- | ------------------------------------- | ------------------------------------------------ | ---------------------------------------------- |
| R1  | 导入选错文件、版本或目标               | high     | ADR-0062 与并发故障分析               | 选择、解析、写入共享稳定源和目标                 | 实际提交结果与用户选择不同                     |
| R2  | 镜像同步破坏已有图或无法体现删除       | high     | ADR-0062 ownership                    | 只有权威完整观察才能修改旧关系                   | 单文件追加归档仍存在的子会话                   |
| R3  | 记录迁移时丢消息、字段或回填错误运行时 | high     | ADR-0217、上游格式及 CLI 合同         | 格式精确识别，损失可核对，续接经验证             | 安静跳过有效消息，成功后数据不等价             |
| R4  | 大输入冻结或留下难以重试的部分进度     | high     | 有界 I/O、故障注入                    | 逐阶段有界，可重复并报告写入事实                 | 选 1 条却读完整库，取消后继续提交              |
| R5  | 导出复制超出预期的敏感字段或丢资源     | high     | ADR-0103、OpenCode 脱敏、ASR 缺失标记 | 输出范围可预览，资源缺失可发现，运行权限单独授权 | 无范围清单的成功产物带原生指针，或引用不可恢复 |

## Verification obligations

| ID  | Risk               | Method                                                       | Independence   | Evidence                                                                                                            | Coverage                                                       | Status  |
| --- | ------------------ | ------------------------------------------------------------ | -------------- | ------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | ------- |
| V1  | R1, R2, R3, R4, R5 | 追踪 UI、运行时、存储和官方资料，然后重新验证关键路径        | tool           | 发现表、基准和行业对照                                                                                              | 源码可达性和官方能力                                           | passed  |
| V2  | R1, R2, R3, R4     | 实际解析器、会话库与隔离数据库探针                           | tool           | 两个空 locator 取到相同会话；同 ID 选 A 得到 B；父追加归档真子；两库各 1 条；取消写入；CLI 丢字段；Codex 分页丢消息 | 合成文件、内存 FS、fake IndexedDB、进程内                      | passed  |
| V3  | R1, R2, R3, R4, R5 | 首轮完成后给全新上下文 subagent 合同及源码入口，独立寻找反例 | fresh-reviewer | 独立复现 A02、A04、A05、A09、A12 并确认 A07 路径；复核结果见下文                                                    | 主要调用链和关键反例                                           | passed  |
| V4  | R1, R2, R3, R4, R5 | 聚焦 Jest 回归                                               | tool           | 60/64 套通过，937/943 条通过，失败集中在 4 套；见 A26                                                               | 导入、转换、持久化、交接、导出、CLI RPC                        | failed  |
| V5  | R1, R2, R3, R4, R5 | 真实 Native 跨 Shell 端到端和分位数                          | real-env       | 本轮验证限合成输入和聚焦测试                                                                                        | Tauri、真实 Host、Capacitor、上游版本、真实文件/附件、设备时延 | planned |

## Decisions

| ID | Date | Decision | Action | Based on | Reversal trigger |
| --- | --- | --- | --- | --- |
| D1 | 2026-12-11 | 沿生产入口核对账号、来源版本、关系完整性和资源成本 | diagnose | G1, C1 | 发现调用路径或基线版本改变 |
| D2 | 2026-12-11 | 交付问题清单与复现结果，先按真实数据风险排序 | stop | O1, O2, O3, O4 | 新现场证据改变影响范围，或另行进入修复 |

## Residual risks

| ID  | Residual                             | From | Why still open                                     | Next action                                                        | Status |
| --- | ------------------------------------ | ---- | -------------------------------------------------- | ------------------------------------------------------------------ | ------ |
| X1  | 4 套聚焦测试的 6 条断言未过          | V4   | 当前文档、样本、运行时版本及目录断言失配           | 锁定背靠背的包版本和真实脱敏产物，核对 Codex/OpenCode 候选范围     | open   |
| X2  | 真机可达性、并发及资源压力缺现场证据 | V5   | 进程内基准没有 IPC、浏览器绘制、真实磁盘及移动存储 | 在隔离账号运行真实 Host、Tauri、浏览器与移动设备的同一合成迁移矩阵 | open   |

## Outcome

| ID  | Signal                           | How / when measured                | Result             | Status  |
| --- | -------------------------------- | ---------------------------------- | ------------------ | ------- |
| M1  | 完整问题清单可定位、定级和复现   | 当前源码、外部资料、测试与独立复核 | A01–A30            | met     |
| M2  | Agent 会话可可靠迁移、续接和回导 | 实现后的端到端验收                 | 本轮为只读代码审计 | pending |

## 当前生产入口

| 用户路径                     | 现有能力                                                                                                                                                                                                                                                                                                                                              |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 设置 → 数据迁移 → Agent 会话 | 桌面本地发现，Browser / Capacitor 可选文件。代码注册 13 个内置来源，支持图投影、导入后保真报告；普通对话导入有独立的 Cognia JSON/JSONL 导入器。 [UI](../../components/settings/data/tabs/domain-transfer-tab.tsx#L118) · [注册表](../../lib/session-import/registry.ts#L25) · [Cognia 普通导入](../../lib/data/importers/cognia-import.ts#L64)        |
| Agent 会话原生恢复           | 检查登记的 native ID、生态、共享状态、当前连接、能力与握手。隔离状态的 preset 不作为系统原生历史候选。 [恢复入口](../../lib/session-import/native-resume.ts#L60)                                                                                                                                                                                      |
| 对话导出与外部 Agent 管理器  | 普通单条/批量会话可读导出已按权威来源读取，支持多种格式。外部管理器把 HTML 导出交给支持该操作的引擎。 [权威读取](../../lib/export/resolve-session-messages.ts#L40) · [格式](../../lib/export/single/index.ts#L22) · [原生 HTML](../../components/agent/external-agent/session-operations.tsx#L697)                                                    |
| CLI 与跨 Host 交接           | TUI 有 transcript 导出，RPC 有 canonical 导入导出。跨 Host 另有经授权的交接票据、接收流程、附件校验和目标继续运行。 [TUI](../../cli/src/tui/runtime/export-controller.ts#L25) · [RPC](../../cli/src/agent/rpc/runtime-service.ts#L912) · [交接](../../lib/thread-handoff/orchestrator.ts#L352) · [附件](../../lib/thread-handoff/attachments.ts#L155) |

## 完整问题列表

证据标注为「复现」「源码」「产品缺口」或「测试失败」。P1 涉及数据完整性、边界或关键流程失效，P2 涉及可靠性、功能覆盖或容量，P3 涉及支持维护。可读导出、恢复档案及原生续跑的能力分别按所在入口判断。

| ID  | 级别 | 问题与当前证据                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --- | ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A01 | P1   | **浏览器同源多文件串档。** 文件桥给每个浏览器文件相同的空路径，选择、查找又以路径为身份。实际 Codex 两个不同 ID 的会话在列表分别出现，解析却两次得到第一个。Capacitor 走同一文件桥。复现。 [文件桥](../../lib/files/file-bridge.ts#L74) · [选择键](../../hooks/session-import/use-session-import.ts#L54) · [查找](../../lib/session-import/adapters/codex.ts#L99)                                                                                                                                                                                                                 |
| A02 | P1   | **同一个 native ID 的不同文件版本可选错。** 两个不同 locator、有同 native ID 的 Codex 文件分别显示 SELECTED 和 OTHER，选前者实际解析后者。OpenCode 同 ID 还会把第一个记录的正文和最后一个记录的任务/历史拼成混合会话，现有测试明确固定了这项行为。Codex 独立复现，OpenCode 有现有测试。 [Codex 索引](../../lib/session-import/adapters/codex.ts#L179) · [选择](../../lib/session-import/adapters/codex.ts#L305) · [OpenCode 测试](../../lib/session-import/adapters/opencode.test.ts#L562)                                                                                        |
| A03 | P1   | **Codex 分页格式漏导消息及子代理。** 只含完成 TurnItem 的合成根会话扫描为不可见，解析消息数为 0。含继承前缀的子代理样本只留下父会话消息，自己的完成 TurnItem 进入诊断。缺分支基线、ordinal 及继承边界的识别。结论覆盖这种分页格式，旧 response_item 路径能继续工作。复现。 [当前读取器](../../packages/agent-codex/src/history.ts#L606) · [摘要扫描](../../packages/agent-codex/src/history.ts#L992) · [上游历史投影](https://github.com/openai/codex/blob/main/codex-rs/thread-store/src/local/thread_history_materialization.rs)                                                |
| A04 | P1   | **父会话追加会误归档仍存在的子会话。** Codex 父文件单独 watch 解析时省略子文件，写入器按完整图处理，已导子会话变为已归档和 cancelled，原文件仍存在。Claude 单文件路径同样跳过团队/任务快照，可触发同类影响。Codex 复现，Claude 源码。 [watch](../../lib/session-import/watch-import.ts#L196) · [Codex](../../lib/session-import/adapters/codex.ts#L292) · [Claude](../../lib/session-import/adapters/claude-code.ts#L475) · [归档](../../lib/data/import-merge.ts#L469)                                                                                                           |
| A05 | P1   | **切换账号或运行目标会把同一导入写进两个库。** 每次 flush 获取当前全局 Dexie。两批各写入一个账号库，最终报告两条成功；独立探针也确认解析中换账号时，第一条可写入新库。普通对话导入已有 scope 固定可复用。复现。 [flush](../../lib/session-import/index.ts#L469) · [DB 默认值](../../lib/data/import-merge.ts#L305) · [普通导入](../../hooks/data/use-chat-import.ts#L231)                                                                                                                                                                                                         |
| A06 | P2   | **跨项目重导造成会话和消息归属不同。** 先导入项目 A，再从项目 B 重导，实际会话仍属 A，消息列属 B。当前项目清理按实际父会话分区，已有防护。复现。 [预填项目](../../lib/session-import/index.ts#L266) · [保留项目属性](../../lib/data/import-merge.ts#L148) · [清理归属](../../lib/db/project-scope.ts#L283)                                                                                                                                                                                                                                                                        |
| A07 | P1   | **桌面原生恢复用历史目录权限检查普通仓库。** binding.cwd 被送到只允许 Agent 历史根目录的 stat。常见项目目录会在原生握手之前拒绝，异常又落成通用握手失败。测试把 exists 替换为 true，覆盖不到真实接线。源码，待真 Tauri。 [恢复](../../lib/session-import/native-resume.ts#L141) · [文件桥](../../lib/session-import/fs.ts#L34) · [原生边界](../../src-tauri/src/session_import.rs#L149)                                                                                                                                                                                           |
| A08 | P1   | **原生恢复后的绑定提交缺少目标及版本校验。** 文件来源上的 ID/cwd 进入绑定候选，现有连接和握手检查之后直接按 ID 更新当前库。握手返回对象未与来源身份或版本交叉校验，写入也未固定 DB epoch 或核对 ownership 是否并发变化。先前已记录的实例选择保护仍有效。源码，未声称真实误绑定已发生。 [来源](../../lib/session-import/adapters/codex.ts#L79) · [握手](../../lib/session-import/native-resume.ts#L153) · [写入](../../lib/db/sessions.ts#L737)                                                                                                                                    |
| A09 | P1   | **CLI canonical 导入成功却静默退化。** 合法输入经真实 store 导入再导出，丢失 lineage、lifecycle、goals 和消息 metadata，仍报告 structured。独立样本还丢失 parts-only 回合、reasoning、source、task/history 和 checkpoint note。系统角色已被明确拒绝。复现。 [RPC](../../cli/src/agent/rpc/runtime-service.ts#L912) · [存储](../../cli/src/agent/session-store/store.ts#L652) · [重建](../../cli/src/agent/session-store/store.ts#L796)                                                                                                                                            |
| A10 | P2   | **源根记录删除后仍显示为活动镜像。** 单文件已消失时只会解析失败；全量回扫只带回存在的文件，合并仅检查本轮出现的根，旧根没有已删除或不可读状态。应区分源删除、被移动和暂时不可达。源码。 [路径刷新](../../lib/session-import/watch-import.ts#L181) · [全量回扫](../../lib/session-import/watch-import.ts#L236) · [合并范围](../../lib/data/import-merge.ts#L329)                                                                                                                                                                                                                   |
| A11 | P2   | **Live Sync 缺实时状态和停用边界。** 开关反映配置值，后台启动失败、拒绝根目录和逐项解析失败难以确认。停止释放监听，已排队导入仍可运行。启动会全量补扫，用户难分辨补扫进度和新触发。源码。 [界面](../../components/session-import/session-import-dialog.tsx#L181) · [生命周期](../../lib/session-import/watch-controller.ts#L145) · [队列](../../lib/session-import/watch-import.ts#L167)                                                                                                                                                                                          |
| A12 | P2   | **取消时在途解析可以产生新的写入。** 发出取消前尚未完成的解析成功返回后仍进入事务。探针验证取消后写 1 会话，独立反例在挂起的首次文件读取中取消，释放读取后仍写入。测试已有允许保留先前解析缓冲的约定；实际缺口是取消后新解析提交，以及清楚标记已写/未写。对话框 reset 也缺异步结果的代际校验。复现和源码。 [解析循环](../../lib/session-import/index.ts#L479) · [最后写入](../../lib/session-import/index.ts#L530) · [reset](../../hooks/session-import/use-session-import.ts#L90)                                                                                                |
| A13 | P2   | **缺完整的导入预检与冲突策略。** 当前列表显示来源、标题、数量、cwd，默认全选，缺搜索、来源/日期筛选、确认目标和按条目说明新增/覆盖/跳过。保真与依赖缺项在写完后显示。底层已有部分冲突策略，Agent UI 未接。产品缺口。 [选择](../../hooks/session-import/use-session-import.ts#L101) · [列表](../../components/session-import/session-import-dialog.tsx#L414) · [报告](../../components/session-import/session-import-dialog.tsx#L243) · [策略](../../lib/data/import-merge.ts#L305)                                                                                                |
| A14 | P2   | **部分失败的重试及收据不完整。** hook 能挑失败 ref 重试，设置里的完成态只给关闭，异常态的重试实际 reset。逐文件扫描错误可被丢掉，空转换可以走零条完成。写入层异常抛出后，之前已入库的分批结果没有持久操作收据可核查。源码。 [hook 重试](../../hooks/session-import/use-session-import.ts#L220) · [UI](../../components/session-import/session-import-dialog.tsx#L337) · [扫描错误](../../lib/session-import/scan.ts#L46)                                                                                                                                                          |
| A15 | P2   | **缺跨表面的可回导 Agent 会话格式。** 普通 Web/Tauri JSON 有自己的导入器，TUI 导出的 JSON/JSONL 是 transcript entries，RPC 接收 canonical session，厂商文件走外部 Agent 适配器。当前没有一条生产路径能把一整个 Agent 关系图及损失清单作为统一文件跨这些入口往返；反向 codec UI 明示仅显示能力。产品缺口。 [Cognia JSON](../../lib/data/importers/cognia-import.ts#L64) · [TUI 输出](../../cli/src/tui/format/export.ts#L41) · [RPC](../../cli/src/agent/rpc/runtime-service.ts#L912) · [反向能力](../../components/session-import/fidelity-report.tsx#L118)                       |
| A16 | P2   | **CLI RPC 的导入重送会新增副本。** 相同 canonical ID 若已存在，每次调用选择新 ID，未以导入操作或内容指纹找到既有收据。TUI 同一会话和格式导出到同目录时又直接覆盖同名文件。两侧需清楚写明新副本及覆盖语义。源码。 [RPC ID](../../cli/src/agent/rpc/runtime-service.ts#L914) · [TUI 保存](../../cli/src/tui/runtime/export-controller.ts#L36)                                                                                                                                                                                                                                       |
| A17 | P2   | **Agent 文件缺少独立的脱敏及引用策略。** CLI canonical 工具入参、结果、原生 ID 等可落到输出，RPC 没有导出字段选项。普通分享的披露规则不能自动转用于该入口。缺按用途选择字段，且缺便携包级资源 manifest、内容校验与缺件列表。跨 Host 交接已另有附件摘要校验，可作参照。产品缺口。 [canonical 导出](../../cli/src/agent/session-store/store.ts#L747) · [工具输出](../../cli/src/agent/session-store/log.ts#L197) · [交接校验](../../lib/thread-handoff/attachments.ts#L155)                                                                                                         |
| A18 | P2   | **文件选择覆盖不了目录和远端来源。** Browser/Capacitor 只读平铺文本，Claude 团队/子会话依赖磁盘目录关系。桌面扫描和 watch 实际读本机，目录发现却调用 execution 路由并在进程中缓存。若返回的是远端目录，本机受限读取会跳过该路径。配对端缺同一流程的 Host 分页发现，真实路由组合待确认。OpenCode 当前选择入口对应官方 JSON。产品缺口及源码。 [文件选择](../../lib/files/file-bridge.ts#L33) · [Claude 附属数据](../../lib/session-import/adapters/claude-code.ts#L406) · [目录发现](../../lib/agent-roots/index.ts#L222) · [路由契约](../../protocol/companion-commands.json#L804) |
| A19 | P2   | **Codex 自动发现漏归档和已压缩历史。** 当前扫描与 native roots 只有 sessions 路径，筛选 .jsonl。上游有独立归档目录和压缩 rollout 读取。已归档的纯 JSONL 仍可尝试手选，对压缩或分叉引用没有同等的完整性保证。源码和上游。 [当前扫描](../../lib/session-import/adapters/codex.ts#L263) · [Native roots](../../src-tauri/src/session_import.rs#L29) · [上游归档](https://github.com/openai/codex/blob/main/codex-rs/thread-store/src/local/archive_thread.rs) · [上游读取](https://github.com/openai/codex/blob/main/codex-rs/rollout/src/lib.rs)                                    |
| A20 | P2   | **导入后续聊对裁剪的可见性不足。** 原生恢复之外，续聊依赖 12,000 字符的 transcript seed。历史状态超子预算会整体省略，超长单条可能整条遗漏。已有 loss 和历史保留，当前流程缺在选择续聊方式时直接展示实际会进入模型的范围，并明确原生恢复、分叉和回放区别。产品缺口。 [导入 seed](../../lib/session-import/index.ts#L275) · [预算实现](../../lib/chat/handoff-context.ts#L90)                                                                                                                                                                                                       |
| A21 | P2   | **扫描传全文件且缺渐进结果。** Tauri 面向文本的 read_to_string 没有大小上限，Browser 也在解析前用 File.text 累积所选全文。来源串行完成后才统一显示，页数限制位于列表渲染层。120 文件样本扫描读取 8.31 MiB，读取数与总文件数相同。复现和源码。 [native 读取](../../crates/cognia-agent-state/src/session_import.rs#L161) · [来源串行](../../lib/session-import/index.ts#L156) · [文件读取](../../lib/files/file-bridge.ts#L74)                                                                                                                                                     |
| A22 | P2   | **选 1 条 Codex 会话仍重读并解析完整语料。** WeakMap 消除了每个选中 ref 重算全库，第一次图构建仍读 120/120 文件。单条约 17.39 MiB 合成文件的解析期间，本进程零延时回调等待约 179 ms。现有让步点位于文件/引用之间。复现。 [语料读取](../../lib/session-import/adapters/codex.ts#L119) · [缓存](../../lib/session-import/adapters/codex.ts#L190) · [选择阶段](../../lib/session-import/adapters/codex.ts#L292)                                                                                                                                                                      |
| A23 | P2   | **OpenCode 数据库和通用适配器在发现阶段装载正文。** SQLite 入口读取完整 session/message/part/job 表后才创建列表，watch 水位在全量读取后比较。通用适配器并发槽是有界的，载荷累计仍为全部文件原文加上已解析图。现象未在真实 SQLite/Tauri 测时。源码。 [SQLite](../../crates/cognia-agent-state/src/session_import.rs#L472) · [OpenCode 列表](../../lib/session-import/adapters/opencode.ts#L155) · [通用收集](../../lib/session-import/adapters/portable-agent-source.ts#L564) · [水位](../../lib/session-import/watch-import.ts#L207)                                              |
| A24 | P2   | **重导有全量写放大，分批限制按会话计数。** 同一会话重导重写消息、媒体引用、搜索投影并增加 revision。每个带根的应用还扫描全库会话判断缺失子结点。单个大图、单条海量消息或附件不会被 25 refs 的上限拆分为字节受限事务。源码。 [预处理](../../lib/data/import-merge.ts#L339) · [写入](../../lib/data/import-merge.ts#L409) · [全表扫](../../lib/data/import-merge.ts#L469) · [缓冲](../../lib/session-import/index.ts#L453)                                                                                                                                                          |
| A25 | P2   | **导出存在全量内存与同步工作。** 已修复的 Host 读取仍会组装全部消息再渲染，ZIP 将每份结果留到最后统一压缩。CLI 同步读整份事件日志，对同一回合的每个结果线性查找工具 ID。1k / 5k / 10k 同回合工具调用的折叠中位数约 3 / 83 / 189 ms。CLI 复现，Host/ZIP 为源码。 [Host 完整读取](../../lib/export/resolve-session-messages.ts#L64) · [ZIP](../../lib/export/batch/batch-export.ts#L114) · [同步读取](../../cli/src/agent/session-store/paths.ts#L63) · [工具查找](../../cli/src/agent/session-store/log.ts#L209)                                                                   |
| A26 | P3   | **版本能力矩阵及兼容证据失配。** 文档写 11 个来源，注册 13 个。当前 4 套测试失败，涵盖 Gemini 源版本 0.72.0 与 bundling/fixture 0.61.0 不一致，Codex 主 preset 调整，OpenCode 的运行候选及来源数量旧断言。测试失败本身不能证明这些运行时都坏了，A03 单独带实证。 [文档](../content/docs/en/subsystems/session-import.mdx#current-support-verified-2026-08-29) · [注册表](../../lib/session-import/registry.ts#L25) · [测试](../../lib/session-import/support-matrix.test.ts#L10) · [样本](../../lib/session-import/fixtures/upstream-generations.test.ts#L14)                     |
| A27 | P2   | **结构化状态变更可绕过来源版本和分叉提示。** 独立探针只改 Codex 的 goal 文本，实际新旧 canonical goal 不同，图版本及镜像 digest 却相同。Codex 在图散列之后补充结构化字段，持久层的散列也未覆盖这些字段，已续聊副本无法据此提示源端目标变更。复现。 [图散列](../../lib/session-import/graph.ts#L32) · [补充状态](../../lib/session-import/adapters/codex.ts#L322) · [冻结分支](../../lib/data/import-merge.ts#L364)                                                                                                                                                                |
| A28 | P2   | **跨同生态 preset 恢复的验证状态会被首轮清除。** 握手候选扩展到同生态，绑定保留输入的 preset，发送端却只接受与配置完全相同的 preset。在两个 ID 不同时会清除已验证标志，转入补发历史的逻辑。实际原生 session ID 可能继续使用，影响取决于后端和可见历史。源码。 [恢复候选](../../lib/session-import/native-resume.ts#L79) · [等值检查](../../hooks/chat/agent-chat-external-turn.ts#L1202) · [标志清除](../../hooks/chat/agent-chat-external-turn.ts#L1396) · [补发路径](../../hooks/chat/agent-chat-external-turn.ts#L1465)                                                        |
| A29 | P2   | **并发导入缺旧快照提交保护。** watcher 队列只串行 watcher 作业，设置里的手动导入走另一条调用链。事务虽重新读 ownership，却没有比较已提交的来源 revision，慢旧版本可以替换快新版本。旧子节点的归档清单也在事务外筛选，进入写入时未重新核对 ownership。源码，真实竞争窗口需联测。 [watch 队列](../../lib/session-import/watch-import.ts#L167) · [覆盖事务](../../lib/data/import-merge.ts#L401) · [归档事务](../../lib/data/import-merge.ts#L469)                                                                                                                                   |
| A30 | P2   | **CLI 可把存在损坏尾部的日志导成正常档案。** 日志解析已经统计无效行和未结束尾部，canonical 投影只读取 materialized 内容，再按幸存回合生成条数与摘要。导出结果没有携带缺口或损坏状态。源码。 [事件日志](../../cli/src/agent/session-store/log.ts#L84) · [损坏状态](../../cli/src/agent/session-store/store.ts#L244) · [导出投影](../../cli/src/agent/session-store/store.ts#L747)                                                                                                                                                                                                  |

## 性能证据

macOS 26.5.2 arm64，Node 26.12.1。合成 Codex 输入由内存 FS 返回，使用当前扫描和解析器。表中时间来自同一次完整通过的本机运行，只有 CLI 折叠一行使用 5 次测量的中位数。RSS 增量是解析返回时读数，进程还存在 GC 干扰，属于过程观测。

| 样本                                    | 实际观察                                                                                    |
| --------------------------------------- | ------------------------------------------------------------------------------------------- |
| 120 文件 × 200 条消息，8.31 MiB         | 列表 13.4 ms，读 120 次。选 1 条再读 120 次，解析 38.3 ms，零延时回调等待 34.1 ms。         |
| 1 文件 × 50,000 条消息，17.39 MiB       | 列表 24.3 ms。解析 178.5 ms，零延时回调等待 179.4 ms，返回时 RSS 增量 66.6 MiB。            |
| CLI 单回合 1k / 5k / 10k 工具调用及结果 | 事件折叠中位数 3.2 / 83.1 / 188.9 ms。工具结果按数组搜索 ID，扩容开销随单回合工具数量增加。 |

小文件和大文件均需验证真实 IPC、加密 Dexie、浏览器绘制、压缩和落盘的综合结果。现有证据足以定位重复读取和同步长任务。大历史交互的 p50/p95、峰值 RSS 和 Tauri/移动环境的可用阈值仍需要运行态测量。

## 行业对照

| 实践                                                                                                                                                                                   | Cognia 对应验收                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex 分离元数据、游标回合及项目明细，部分工具结果和图像支持延后读。Pi 的 exact-ID 路径先读有界文件头。                                                                                | 列表先读索引或有界头，选了哪个版本才读其所需的图，优先显示首屏，进度包含读字节及数量。 [Codex App Server](https://learn.chatgpt.com/docs/app-server#read-a-stored-thread-without-resuming) · [Pi 会话管理实现](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/session-manager.ts)                                                                                                                                                                                      |
| OpenCode 可选目标目录和脱敏，API 接受早期导出并显式处理父先于子及冲突。Goose JSON 导入创建新 ID，同时提供可读导出。                                                                    | 明确源版本、目标空间、ID 策略、关系依赖、脱敏范围、附件及逐条结果。OpenCode v1.17.0 导出一次性组装正文，性能参照主要来自 Codex/Pi 的读取设计。 [OpenCode CLI](https://opencode.ai/docs/cli/commands#session) · [OpenCode API](https://opencode.ai/docs/build/api) · [Goose](https://github.com/aaif-goose/goose/blob/main/documentation/docs/guides/sessions/session-management.md) · [OpenCode 导出实现](https://github.com/anomalyco/opencode/blob/v1.17.0/packages/opencode/src/cli/cmd/export.ts) |
| Pi 原生 JSONL 导入保留 ID/cwd；可选择继续或复制。Claude Code 同 ID 恢复与新 ID 分叉有独立概念，提醒同一会话并发写入风险。                                                              | 文件回放、原生恢复、复制/分叉各自显示结果。无原工作目录时可提供单独的经授权映射或创建副本，再验证相关依赖。 [Pi 会话](https://docs.pi.dev/latest/sessions) · [Pi 命令](https://docs.pi.dev/latest/slash-commands) · [Claude Code 会话](https://code.claude.com/docs/en/sessions)                                                                                                                                                                                                                      |
| Codex 官方支持特定来源迁移，CLI 有 50 条/30 天范围，桌面可选条目、看导入历史及待授权项，App Server 有 importId 和分项结果。Gemini CLI 提供项目内会话搜索、预览和独立 checkpoint 操作。 | 导入前显示范围和目标，结果可跨重启查询，对失效 cwd、缺附件、缺能力逐项报告并重试。 [OpenAI 迁移](https://learn.chatgpt.com/docs/import) · [App Server 导入](https://learn.chatgpt.com/docs/app-server#detect-and-import-external-agent-config) · [Gemini 会话](https://geminicli.com/docs/cli/session-management/)                                                                                                                                                                                    |
| ASR v0.1 交换格式有 source identity、gap、truncated、missing 和原始字段语义。开源 session-migrate 逐方向报告保真度，拒绝不能安全重建的分页分叉/子代理。                                | 便携档案显式标注缺失的阶段、图边、附件与可恢复范围。版本升级测试用真实脱敏样本和官方生产者生成的往返样本。 [ASR 格式](https://agentsessionrecord.org/spec/format) · [ASR 缺失数据](https://agentsessionrecord.org/spec/missing-data) · [session-migrate 兼容合同](https://github.com/xhluca/session-migrate/blob/main/docs/format-compatibility.md)                                                                                                                                                   |

## 对抗复核及取舍

- 首轮建立了文件选择、图解析、镜像 merge、CLI 路径和行业对照。随后另一个全新上下文 subagent 只收到生产入口和可证伪合同，独立跑出 A02、A04、A05、A09、A12，补出 A27 和 A28。A07 的错误权限检查经两次独立源码追踪确认。A03 来自独立的上游资料和实际解析器探针。
- 旧审计里的配对导出只使用缓存，以及 Cognia 普通 JSON 无法自导，均有当前实现和通过的聚焦测试反证。A15 指完整 Agent 图的统一往返。跨项目重导仅确认列不一致，现有父会话归属保护驳回了「删 B 必然删 A 消息」的推测。
- CLI system 回合已有显式错误，A09 指已经接受且报告成功的字段。隔离的外部 runtime 状态、私有云历史、凭据、旧权限和运行中的工具都需要独立授权或受供应商合同限制。可携带历史可以包含这些行为的记录。
- 修复顺序按数据影响为 A01–A05、A07–A09，随后处理 A10–A20 和 A27–A30 的恢复、一致性及可追踪性，再按 A21–A25 的瓶颈拆读取、写入和导出，同时用 A26 的版本夹具做回归覆盖。

## 核验记录

- 聚焦命令为 pnpm test -- --runInBand --silent lib/session-import hooks/session-import components/session-import lib/thread-handoff lib/data/import-merge lib/data/importers/cognia-import lib/export/resolve-session-messages hooks/data/use-single-export lib/chat/import-handoff-session cli/src/agent/session-store cli/src/agent/rpc/runtime-service cli/src/tui/runtime/export-controller。64 套中 60 套通过，943 条中 937 条通过，退出码 1。失败套件为 codex.test.ts、gemini-cli.test.ts、upstream-generations.test.ts、support-matrix.test.ts。
- 补充命令为 pnpm test -- --runInBand --silent lib/export/batch/batch-export lib/export/single hooks/data/use-chat-import lib/files/file-bridge lib/session-import/native-resume components/chat/imported-origin-chip lib/chat/export-handoff-to-cli。7 套 112 条全部通过，和上轮重复的 native-resume 套件单独列在这次结果。核对了当前导出、普通导入、文件桥和原生恢复界面的既有断言。
- 本机可重复的部分探针位于 .cache/agent-session-portability-audit/probe.ts，运行 NODE_ENV=test node --import tsx .cache/agent-session-portability-audit/probe.ts，最后一次退出码 0。该探针大小统计、计时、CLI 往返、跨库和取消使用合成样本。独立组额外用 stdin 执行同源多选、同 ID 冲突、分页日志和局部图复现。
- 代码审计没有修改产品实现。原生 Agent 连接、真实设备、生产用户文件与端到端大文件压力属于 X2。
