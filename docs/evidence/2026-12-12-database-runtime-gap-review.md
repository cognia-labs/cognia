# Evidence ledger — Database runtime gap review

- Status: verifying
- Lane: deep
- Created: 2026-12-12
- Updated: 2026-12-12
- Related: ADR-0001, ADR-0215, ADR-0258, ADR-0099. Working checkout from 160908d7fa, including concurrent edits. Distinct from the 2026-11-09 Settings storage audit.

## Original request

> 帮我复查现在的数据库的缺口，看看差什么功能，性能是否存在卡点，或者存在什么问题，并且对照业内的优秀实践，充分学习，注意不要防御性编程，之前的实现可能都是有问题的，然后扫描第一次之后用subagent做一次对抗性审查，然后列出为完整的问题列表

> 用subagent复查一下，如果问题属实就修复

> 继续扫描

## Knowledge

| ID  | Statement                                                                             | State       | Basis                                             | Depends on |
| --- | ------------------------------------------------------------------------------------- | ----------- | ------------------------------------------------- | ---------- |
| G1  | Inventory current defects, missing behavior and scaling costs with independent review | Agreed      | User request 2026-12-12                           | -          |
| G2  | Recheck independently and fix confirmed paths                                         | Agreed      | User follow-up 2026-12-12                         | G1         |
| G3  | Continue the adversarial scan and repair reproduced gaps                              | Agreed      | User follow-up 2026-12-12                         | G2         |
| C1  | Use only disposable data and keep parallel work                                       | Observed    | Current checkout 2026-12-12                       | -          |
| O1  | Schema 275, 398 tables and 64 sync tables                                             | Verified    | pnpm audit:data-governance 2026-12-12             | -          |
| O2  | Final static schema v277, 398 tables, 64 sync tables                                  | Verified    | pnpm audit:data-governance 2026-12-12             | G2         |
| O3  | DB41–56 reproduced on temporary fixtures, including a read and cursor hang            | Verified    | Node, Chromium and SQLite scan 2026-12-12         | G3         |
| H1  | Indexed previews cap the work to open a chat                                          | Invalidated | hooks/chat/use-sessions.ts 2026-12-12             | O1         |
| H2  | Full read and decoding cost still scales with history                                 | Verified    | DB25, Chromium 151, lib/db/messages.ts 2026-12-12 | O1         |

## Problem frame

Trace locally owned database behavior from writers to restart, consumers and restore. Distinguish real counterexamples from migration conditions, scaling and acceptance debt. The first pass was read-only. The follow-up authorizes implementation and isolated verification.

The first pass found full history reads beside the preview, two sync cursor formats and a separate Host replay layer. A fresh review and independent probes identified 40 items including 15 P1, 22 P2 and 3 P3. See the numbered inventory below.

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                       |
| ------------ | ------ | ------------------------------------------------- |
| scale        | high   | IndexedDB, SQLite and multiple projections        |
| technical    | high   | Native versions, asynchronous commits and cursors |
| coupling     | high   | Local, Host and paired readers                    |
| requirement  | medium | No production latency target provided             |
| verification | high   | Independent stores, devices and restart           |
| risk         | high   | Irreversible cleanup and restore                  |

## Risks

| ID  | Risk (impact)      | Severity | Source            | Claim                                  | Refuted by                                      |
| --- | ------------------ | -------- | ----------------- | -------------------------------------- | ----------------------------------------------- |
| R1  | History stalls     | medium   | Hot paths         | Work is bounded                        | More data increases reads at fixed display size |
| R2  | State drift        | high     | Failure injection | Reload, restore and sync converge      | Divergent rows after completion                 |
| R3  | Schema drift       | high     | ADR-0258          | Physical layout serves current queries | Missing index or backfill                       |
| R4  | Unrelated deletion | high     | Cleanup           | Independent owners survive             | Live reference loses content                    |

## Verification obligations

| ID  | Risk           | Method                                               | Independence   | Evidence                                                                                               | Coverage                                           | Status  |
| --- | -------------- | ---------------------------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------ | -------------------------------------------------- | ------- |
| V1  | R1             | Scaling probe                                        | tool           | Chromium 151 tail won 0/15, SQLite 10k reopen median 433 ms                                            | Isolated rows                                      | failed  |
| V2  | R2, R4         | Disprove persistence, restore and cleanup contracts  | fresh-reviewer | Three fresh reviewers, independent replay and cleanup controls in DB01–24                              | Current source and temporary DBs                   | failed  |
| V3  | R3             | Gate and migration review                            | tool           | v276 gate stale, schema-shape failed, higher native version retained retired stores                    | Core and plugin bridge                             | failed  |
| V4  | R1, R2, R3, R4 | Real user flow                                       | real-env       | Chromium database harness only, no paired lab or installed shell acceptance                            | Native, mobile, paired and browser                 | blocked |
| V5  | R1             | Budget, cardinality and timing                       | tool           | Chromium 151, Jest preview budget, Host heap and maintenance, KNN and tie fallback 2026-12-12          | Isolated workloads in remediation section          | passed  |
| V6  | R2, R4         | Independent failure injection and regression tests   | subagent       | Commit ordering, exact page ties, duplicate IDs, rolled-back deletes and restore checks 2026-12-12     | 47 app suites, 13 Host suites and 101 vector tests | passed  |
| V7  | R3             | Schema, native stores, upgrade and plugin retention  | real-env       | Chromium v280 to 2810, no physical retired stores on two boots and governance v277 2026-12-12          | Browser harness and isolated boot tests            | passed  |
| V8  | R1, R2, R3, R4 | Repository gates                                     | tool           | Full lint, typecheck and colocated tests have out-of-scope failures. Tauri build interrupted for space | Shared checkout 2026-12-12                         | failed  |
| V9  | R1, R2, R4     | Challenge each new failure and repeat with a control | subagent       | DB41–56, 29 application suites, two benchmarks and 11 Host suites 2026-12-12                           | Temporary databases only                           | passed  |

## Decisions

| ID  | Date       | Decision                                                                                                        | Action     | Based on   | Reversal trigger                                   |
| --- | ---------- | --------------------------------------------------------------------------------------------------------------- | ---------- | ---------- | -------------------------------------------------- |
| D1  | 2026-12-12 | Trace live source, test bounded synthetic cases and request three independent challenges after first pass       | diagnose   | C1, G1     | Scope or baseline changes                          |
| D2  | 2026-12-12 | Repeat SQLite and migration checks after live changes to iterate and schema 276. Split Jest after a heap abort  | experiment | C1, G1     | Source changes again                               |
| D3  | 2026-12-12 | Publish counterexamples and scoped evidence, leave remediation for a separate change                            | stop       | G1, C1     | Fix or new workload arrives                        |
| D4  | 2026-12-12 | Reproduce then fix confirmed contracts, preserve device-local boundaries, gate behavior with scoped regressions | implement  | G2, C1, O2 | Failing replay, migration or paging counterexample |
| D5  | 2026-12-12 | Order writes and holds within each transaction, use its enrollment snapshot, preserve successful import batches | implement  | G3, O3, C1 | Reordering or measured lock contention             |

## Residual risks

| ID  | Residual                                                       | From | Why still open                                           | Next action                                                                   | Status |
| --- | -------------------------------------------------------------- | ---- | -------------------------------------------------------- | ----------------------------------------------------------------------------- | ------ |
| X1  | Unbounded work in specific paths                               | V1   | Production sizes and UI timing unknown                   | Re-run representative encrypted and mobile profiles                           | open   |
| X2  | Previously lost bytes and untagged legacy mirrors              | V2   | Cannot infer missing data or ownership from current rows | Validate against source backups and paired snapshots before any repair        | open   |
| X3  | Browser upgrade and governance drift                           | V3   | Browser regression and v277 summary passed in V7         | Recheck on release candidate                                                  | closed |
| X4  | Device, paired, native shutdown and complete backup acceptance | V4   | Only isolated local fixtures                             | Run cross-device restore and restart with disposable accounts                 | open   |
| X5  | Full checkout acceptance                                       | V8   | Parallel diagnostics and low free space                  | Repeat native and whole-repo gates with sufficient space and a clean baseline | open   |

## Outcome

| ID  | Signal                                          | How / when measured                                                       | Result                                                          | Status  |
| --- | ----------------------------------------------- | ------------------------------------------------------------------------- | --------------------------------------------------------------- | ------- |
| M1  | Review inventory                                | Check claims after independent review                                     | DB01–DB40 with conditions, counterevidence and acceptance tests | met     |
| M2  | Regression evidence                             | Rerun affected suites after adversarial review                            | Isolated tests pass for reproduced cases                        | met     |
| M3  | Installed app, paired and whole-repo acceptance | Verify release candidate                                                  | Open X1, X2, X4 and X5                                          | pending |
| M4  | Follow-up scan                                  | Repeat ordering, sync, Host and restore failures after independent review | DB41–56 local regression checks pass                            | met     |

## 2026-12-12 继续扫描与对抗复查

起点为工作区 `25dbee1db2` 上的在途改动。保留首轮 DB01–40 的历史结论。下面按新的失败条件和测试编号，部分属于首轮同一功能的遗漏分支。16 项已在隔离数据中复现、修改并回归。优先级按潜在影响分为 11 项 P1、5 项 P2。事务 API 组合的反例只能证明调用可触发，实际用户频率未知。

| 编号 | 级别 | 修改前的反例                                                                                                                                                                      | 修改和验证位置                                                                                                                                                                                                                                   |
| ---- | ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| DB41 | P1   | 同一事务不逐项 await，先 put 再 delete 或 clear，源行和列表仍存在，发件箱仍是更新。后发 get 读空，切换到 tx.table 也能越过写入。直接删除 capture 还可能被更早操作的时钟写回覆盖。 | `lib/db/schema.ts` 在 DBCore 共享事务写入顺序，覆盖不同表句柄和派生表。schema、capture-middleware 测试核对列表、删除时钟和发件箱。                                                                                                               |
| DB42 | P2   | 加密且启用同步时并发写 sessions 和 messages 超时。单事务 get、bulkGet、toArray 混读，甚至一行数据的 get 与过滤游标也能挂起。                                                      | `lib/db/encrypted-content-middleware.ts` 在同一原生事务内顺序取得保活，保留并行加解密和游标失败通知。Node 子进程同时测 r、rw。改用 tsx 运行真实模块以按工作区归属解析依赖，原打包夹具无法解析 valibot。                                          |
| DB43 | P1   | 两个连接分别写行和启用同步，旧连接连续 3 次漏掉随后写入。跨事务缓存的未启用状态会盖过另一连接的提交。                                                                             | `lib/account-sync/data/capture-middleware.ts` 只在本事务共享状态。首次尝试延至删除时再读，两个清理用例出现提前提交，原生请求轨迹显示只写首批删除标记。现于开事务时读取，`lib/storage/cleanup.test.ts` 验证同步开关两种情况及 sessionState 标记。 |
| DB44 | P1   | 替换账号时重新登记失败，原会话、时钟和待发更新先被清除。                                                                                                                          | `lib/account-sync/data/join.ts` 清理、重设游标及登记同事务提交。对 bulkPut 及收件箱清理注入失败后原记录仍在。                                                                                                                                    |
| DB45 | P1   | 替换后复用旧会话 ID，消息数 0，仍可搜出一条原文。                                                                                                                                 | 同一替换事务清除全文、结果及提及索引和进度。成功后使当前库驻留语料失效。预热后复用 ID 返回 0 条，索引待重建。失败回滚保留搜索行。                                                                                                                |
| DB46 | P1   | 旧数字游标 100 升级时，时间 50 和 100 的删除可被跳过。                                                                                                                            | `lib/sync/desktop-sync-source.ts` 迁移期间分页重放尚存的删除基线，覆盖带或不带修订号的旧记录。已投递的删除可能再次出现，已过保留期的记录无法补回。                                                                                               |
| DB47 | P1   | 恢复出来的记录 updatedAt 为 50，since 为 100，旧删除时间 150。现存记录仍会被发作删除。                                                                                            | 同一快照中分批查缺失主键，沿用原投影，覆盖 goals、plans、projects 和 sessions。                                                                                                                                                                  |
| DB48 | P1   | 分页读删除标记失败，仍可被标为同步完成。                                                                                                                                          | 保留已读行进度、要求续拉，不能推进时抛出原错误。没有证据表明失败会更新 lastSyncAt。                                                                                                                                                              |
| DB49 | P1   | 同进程两个 Host 写实例共享租约，三个持久行的序号能从 2 倒退到 1。                                                                                                                 | `cli/src/serve/persistence/sqlite.ts` 同一路径只允许一个写实例，独立只读快照仍可用。关闭首个写者后可从原序号续写。                                                                                                                               |
| DB50 | P2   | 非法版本、非数组、混合类型、重复表名、正序号却无 schema 等五组坏元数据通过部分入口。                                                                                              | 共用元数据解析，快照、加载、流式启动与 verify 对五种夹具均拒绝。未对用户文件自动修复。                                                                                                                                                           |
| DB51 | P1   | 旧包缺 Site 父记录，或 skip 时主键相同而业务键不同，子项可能孤立或挂到另一个站点。                                                                                                | `lib/data/apply-package.ts` 只为已确认映射的父项恢复版本和资源，保留业务键匹配路径。                                                                                                                                                             |
| DB52 | P1   | 显式 Eval case ID 可覆盖另一个数据集中的用例。                                                                                                                                    | `lib/db/eval-datasets.ts` 批写校验归属，旧快照恢复用新增约束阻止抢占。                                                                                                                                                                           |
| DB53 | P2   | 一批中重复用例 ID 导致附件持有数高于实际行数。                                                                                                                                    | 按最终落库的用例合并引用差量，覆盖重复来源和显式 ID。                                                                                                                                                                                            |
| DB54 | P2   | 分批导入第二批失败，已提交第一批的数据集版本未推进。                                                                                                                              | 第一批成功时同事务推进一次版本。保留已提交批次，后续失败仍向调用方报告。                                                                                                                                                                         |
| DB55 | P2   | 相同版本并发建快照产生重复记录。                                                                                                                                                  | `lib/db/eval-dataset-versions.ts` 在写事务内确认版本并创建，两个调用得到一个快照。                                                                                                                                                               |
| DB56 | P1   | 恢复时父版本落盘失败，用例已被替换。                                                                                                                                              | 用例、版本和附件引用共同回滚，包含旧快照主键冲突及版本写失败。                                                                                                                                                                                   |

### 复跑与成本

- 独立复查覆盖 Host、备份、Companion、事务顺序及同目录测试。最后一位复核者找出的混合游标反例已加入原生子进程测试。业界对照采用 [IndexedDB 事务请求顺序](https://www.w3.org/TR/IndexedDB-3/#transaction-lifetime) 和 [Dexie.waitFor](<https://dexie.org/docs/Dexie/Dexie.waitFor()>)。原生请求按发出顺序执行，重点复查异步中间件何时真正发出请求。
- 主应用按路径分六批执行 `pnpm test --runInBand --runTestsByPath`，29 套 1,280 项通过，两个默认跳过的性能实验单独补跑均通过，共 1,282 项。Host 子审独立执行 11 套 243 项通过。与上次复核有大量重叠，未跨轮累加。
- `DB_QUERY_BENCHMARK=1` 下，2,000 行夹具，11 次预览 p95 为 5.74 ms（30 行、34,351 字节），全读 p95 为 31.88 ms（2,287,781 字节）。`ACCOUNT_SYNC_BENCHMARK` 使用临时库和模拟传输，2,048 条待发，预热一次后 3 次为 1,046、1,011、1,071 ms，每次读取最多 512 行，累计物化 3,840 行。三次内容摘要相同。仍有重复读取，未测公网。
- Chromium 151 隔离文件页使用提取的 v277 表声明、生产中间件和顺序处理函数，模块 manifest 与设置默认值留空。两连接并发登记后，每轮并发写会话和消息、跨句柄读、两种事务混读、再删除并查投影及发件箱。预热一次后普通与加密各 10 轮全部通过，每轮中位数分别为 4.55 和 6.35 ms。无改前同负载基线，无法据此推断提速。未做安装版、双设备、跨 WebView 驻留索引刷新或断电验收。
- 同步表写事务会纳入 3 张辅助表，未启用同步也会读登记行。8 次普通写同一事务读 1 次，拆 8 个事务读 8 次。受管表同事务的写入按顺序执行，批量 API 保持批量。后续大规模并发导入应复测锁等待。
- 19 个路径 ESLint 零警告、Prettier 与 diff 检查通过。治理仍为 v277、398 表、64 张同步表，无物理 schema 变动。局部 TypeScript 依赖 12 个诊断集中于 remote-run-service、host-support、task-scheduler、ai-prompt，所选应用文件无诊断。全仓同目录检查仍报 `src-tauri/src/pi_sessions.rs`。本轮未重跑全仓构建或原生套件。

## 2026-12-12 修复复核

以下记录用户追加“用 subagent 复查一下，如果问题属实就修复”后的改动。后面的 DB01–40 表保留原始触发条件和行号，当前状态以本节为准。修复阶段从 `c3f8f046fa` 的共享工作区开始，保留已有 v276 连接器索引与 SQLite 迭代读取。工作期间 HEAD 前移，其他并行提交也包含搜索和会话的部分测试，未对并行工作做 Git 操作。所有复现使用临时库和合成记录。

| 编号     | 已实现与复验                                                                                                                                                                                                                                                           | 仍需注意                                                                                                                              |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| DB01–02  | `lib/storage/cleanup.ts` 按消息、引用、媒体的依赖顺序处理。事务内检查存活消息、所有引用，删除搜索投影、回算摘要和修订号，提交后失效缓存。加密库热搜先命中，清理后及重开后均为空，Files 媒体与引用保留。独立复查追加删除标记写失败的反例，修复后三者均保留。            | 涉及本次删除的派生数据。没有全库删除历史孤儿或自动复原此前已丢失的文件。                                                              |
| DB03–05  | `lib/data/apply-package.ts` 在整个恢复周期重映射 Site、数据集、用例和版本。Site 自然键冲突时，复制跳过该图，覆盖沿用本地 ID。缺少设备本地 Eval 附件时跳过依赖记录并计数。已验证 AES-GCM 读回、复制后引用数 2、删除后 0、501 条跨批映射、旧快照恢复和历史悬空用例删除。 | 遵循 `evalAssets` 的 device-local 策略。跨设备自动搬运附件需要另行定义备份合同。                                                      |
| DB06–08  | `build-stream.ts` 按实际导出的 Site 和 Eval 父 ID 筛选子项。恢复事务提交后合并计数，浏览器快照在导出前刷新、恢复前失效待写。首批和后续批失败、并发新增及生产包装器测试已过。                                                                                           | 关系闭合限于已处理的关系，流式导出不提供跨全库同一时点快照。                                                                          |
| DB09、35 | `crates/cognia-vector/src/db.rs` 校验行类型、维度、坐标、重复 ID 和声明数量，创建、清空与写入同一事务。无过滤浅页用 vec0 KNN，多取一点判断并列边界。等距跨界、过滤、深页沿用精确排序。独立审查复现四页均为 d 及重复 ID 被合并，新增回归通过。                          | 64 维 top-5 各 9 次，5k 同向量原中位 33.442 ms，重编后 18.491 ms。分散向量 0.624 ms，属于不同负载。过滤查询和并列边界仍可能扫描全集。 |
| DB10–13  | `cli/src/serve` 按请求次序登记成功项，固化写入值，按持久键恢复自增行。serve 统一接收停止请求，先停止运行时再释放持久层。并发 put/delete、clear/put、对象变更、自增键两轮重启及启动期模拟 SIGTERM 均通过。                                                              | 用模拟进程事件验证关停顺序，未对已安装程序发送系统信号。                                                                              |
| DB14–17  | SQLite 打开与校验拒绝孤儿行、序号异常和已有库缺表，预编译失败释放租约。只读 verify 在复制前后对照主库、WAL、journal 的文件标识、长度和高精度时间。变化则重拍，持续变化报 writer-busy。checkpoint 反例拿到序号 2，原文件哈希保持不变。                                  | 稳定性判定依赖文件系统能反映变更。未将多文件复制等同于 SQLite 在线备份。                                                              |
| DB18–20  | Account Sync 重新播种与删除串行化。Companion 同一快照读行、时钟和删除。墓碑读写错误不再静默确认，关联删除一并回滚，补齐工作流、角色、模板、项目、Twin 草稿和团队投影。删除竞争实发 1 条，队列归零。                                                                    | 双库和传输替身验证，未使用在线账号。                                                                                                  |
| DB21–24  | 超过 90 天的 goals、plans 从头拉取，完整快照仅回收有来源标记且未被本地编辑的镜像。旧数字游标重读基线，executionRuns 采用单调修订号。旧共享库切 Host 按实表清理，失败保留旧游标，设备 MCP 配置保留。                                                                    | 旧数据无来源标记时无法安全推断归属，继续保留。未把权威替换扩展到所有表。                                                              |
| DB25–29  | 先读 count 和 30 条预览再启动全量读取，时间戳相同按完整索引序列反转。工作区完整归属时跳过全库主键枚举。未读消费者使用正数索引。全局搜索使用列表投影，侧栏与全局搜索取消后停止下一页。2,001 条旧投影取消读 1 页，尾页命中和无命中均完整读 3 页。                        | 可编辑会话仍需完整历史。全局会话、旧归属回退和未取消的精确无命中仍可能线性增长。取消未扩展到远端协议。                                |
| DB30–31  | Host 启动用 SQLite 迭代器每 512 行恢复，长期只保留 schema。10k × 1 KiB，单测额外快照保留堆由约 11.4 MiB 降至 0.01–0.02 MiB。附件回收使用部分索引 `durability_binary_candidates`，30k 行热测中位由 27.13 ms 降到 1.17、1.60 ms。                                        | 额外快照数据不等于进程 RSS。Dexie 最终仍容纳全量，重开 517、526、468 ms，未证实启动加速。                                             |
| DB32–34  | 修订游标将删除独立分页，2,200 条同毫秒和 1 条晚到删除各收到一次，每页至多 500，稳态再读 0。inbox 按版本和顺序取键，3 轮阻塞操作解码从 4,800 到 0，505 个可处理项每批至多 250。清理按目录页预算，每批复查并计数，501 项注入第 2 批失败后重试只处理 1 项。               | 旧数字协议不能拆开时间戳并列组。清理仍会保留部分键集合和会话级联关系，未测进程峰值。                                                  |
| DB36     | 媒体从 byteSize 和 originalByteSize 索引累计声明值，64 行偏斜及中间大原件测试通过。其他表最多抽取首尾各 16 行，无法读取时在桌面和移动面板标明不可统计，隐藏不完整占比。                                                                                                | 声明字节和抽样估值不能代表物理磁盘。媒体精确累计需遍历大小索引。                                                                      |
| DB37–40  | v277 增量索引、退役表断言及治理摘要已更新。启动仅移除当前 schema 显式退役的表，保留未知及停用插件表。新增开关 `DB_QUERY_BENCHMARK=1` 的消息查询验收。治理检查返回 398 张表、64 张同步表。                                                                              | 实测覆盖一个热查询和清理分页，未给全部表建立延时门禁。                                                                                |

### 复核记录

- Chromium 151 临时文件页，取自 v277 的 stores、生产中间件和消息读取函数，沿用下文第一轮的 1 KiB 数据。每组预热 1 次再取 5 次中位。100、1,000、4,000 条时，count 加尾部和会话读取为 1.0、1.1、1.3 ms，起点至完整读取为 3.0、20.2、79.1 ms。每组尾部均等于完整末 30 条。这里测数据库就绪，未测 React 绘制。
- 同一 Chromium 探针提取 `restorePluginTables`，使用空 manifest、一个未注册插件表和 v280 夹具。第一次和第二次启动得到原生版本 2810、退役表 0、unreadCount 索引存在、插件行仍在。完整启动函数还在隔离 IndexedDB 做了安装及停用插件测试。
- `rtk proxy env DB_QUERY_BENCHMARK=1 pnpm test --runInBand --runTestsByPath lib/db/messages.test.ts` 单独运行 148 项通过。11 次预览的 p95 为 6.15 ms、30 行、34,351 字节，完整 2,000 行为 33.96 ms、2,287,781 字节。该环境为 Jest 和 fake-indexeddb。
- 向量测试在本机允许绑定临时 mock 服务后用 `rtk proxy cargo test --offline --locked -p cognia-vector --lib` 跑完 101 项。Host 子审使用隔离 Home 和临时 Node SQLite，13 套 263 项通过。i18n、同目录测试与 Rust 三项独立预检均执行，已处理不可读统计误导、失败后孤立附件、向量等距翻页和重复 ID。
- 最终主应用复跑按路径拆成 12 批，`rtk proxy env DB_QUERY_BENCHMARK=1 pnpm test --runInBand --runTestsByPath …` 共 47 套 2,030 项通过。与 Host、Rust 分开统计，未重复累加子审的同一套件。104 个所选 TS/TSX 文件的 ESLint、Prettier 和 Rust 文件 rustfmt 检查通过。治理摘要按最终 schema 文本重建后 `pnpm audit:data-governance` 通过，i18n 生成、检查、lint、排序通过。
- 全仓 `pnpm typecheck` 有范围外诊断，包括 `cli/src/runtime/external/dsh-installer.ts`、`remote-run-service.ts`、`host-support.ts` 和生成的 pi-extension。局部 TypeScript 依赖仍报错，所选源文件未见诊断。`pnpm lint` 报 6 errors、5 warnings，涉及 meetings、toolbar 等范围外文件。`pnpm audit:colocated-tests` 指向 `src-tauri/src/pi_sessions.rs`，没有更新基线。完整 `cargo test --offline --locked --manifest-path src-tauri/Cargo.toml` 在编译依赖时因共享盘可用空间不足 2 GiB 主动停止，未到运行测试阶段。没有清理其他任务的文件或修改这些无关模块。

## 首轮审查结论与边界

2026-12-12，主工作区包含并行改动。起点 `160908d7fa`，复核到 `ff76d26fb3` 及未提交内容。第一轮沿代码入口、ADR、旧性能报告查证，随后三个无父上下文的 reviewer 分别反查 Host、备份与清理、两套同步。主审重复了关键实验。仅增加本台账，没有改产品、测试、治理摘要或用户数据。

范围是 Cognia 应用的 Dexie / IndexedDB、Host Brain 的 SQLite 持久化、Companion 和 Account Sync、备份、清理、会话搜索及本地向量库。未逐一验证 398 张表的所有业务约束、其他 Rust 专库、独立 Router + Fusion、外部服务仓库和云端部署。没有使用生产样本。P1 表示能造成数据丢失、复活或持久分歧，P2 表示有条件的错读、性能或可恢复性问题，P3 表示维护和验证缺口。优先级为建议，和线上发生率无关。

证据分为 **实测**（真实函数或原生实现，数据为合成）、**局部**（提取原分支、替代外层环境或注入失败）、**源码**（已核实调用链，未执行触发场景）、**条件**（需要特定旧库、异常时序或 API 调用）。位置以复查时的仓库相对路径计。下表末列给出修复验收要求。

### A. 清理、备份与恢复

| ID   | 优先级和证据 | 触发和结果                                                                                                                                                              | 入口及验收                                                                                                                                                                                                                            |
| ---- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DB01 | P1 实测      | 自定义清理只选 Messages，独立 Files、Twin、会话附件的引用可以保留而底层媒体被删。三所有者实验剩 3 引用、0 媒体。另用真实加密库复核 Files，预览与执行均无错误。          | `components/data/storage/storage-cleanup-dialog.tsx:142` → `lib/data-governance/table-catalog.ts:1507-1509` → `lib/storage/cleanup.ts:110-113,280-335`。同事务按 hash 核对所有剩余所有者，可复用 `lib/storage/retention.ts:431-457`。 |
| DB02 | P1 实测      | 同一清理直接批删 messages，绕过会话预览和搜索投影更新。消息 0、删除标记 1，但 `lastMessagePreview` 仍有原文，`searchChatHistory` 仍命中旧 ID，`indexIncomplete=false`。 | `lib/storage/cleanup.ts:335,456-458`、`lib/db/messages.ts:143-164`、`lib/chat/search/engine.ts:501-509,702-720`。清理后重开、冷搜索、热搜索、侧栏均不得再显示旧内容。                                                                 |
| DB03 | P1 局部      | 恢复选择 duplicate，Site 的项目、源目录、子路径、执行目标相同而主键不同，旧项目被删除，旧版本仍引用旧 ID，摘要显示覆盖 1 项。                                           | `lib/data/apply-package.ts:1726-1746,2275-2290`，`lib/db/sites.ts:425,1229`。明确无法并存的自然键冲突，选择副本时保留原图并显式解决命名冲突。                                                                                         |
| DB04 | P1 局部      | 含附件 Eval 用例的 v4 包通过 footer 校验，恢复到空库得到 case 1、asset 0。调用 deleteCase 报 `Evaluation asset asset is unavailable`，用例仍在。v3 也未见附件导出。     | `lib/data/build-stream.ts:241-243`、`build-package.ts:244-246`、`apply-package.ts:1756-1782`、`lib/db/eval-datasets.ts:42-48,337-344`。验收附件内容、引用计数、执行与删除。                                                           |
| DB05 | P2 局部      | Eval dataset、case、version 各自复制，未重写 datasetId。主键均冲突时原数据集有 2 个 case，副本有 0 个。                                                                 | `lib/data/apply-package.ts:1756-1782,2225-2233`。以一次导入为范围统一分配和重映射父子 ID。                                                                                                                                            |
| DB06 | P2 局部      | v4 分表导出，读完 A 后原子写入 B 和子记录 C。包里仅有 A 和 C→B，校验通过。字节完整性不能证明关系一致。                                                                  | `lib/data/build-stream.ts:241-243`。给关联表一个一致的导出边界，复用已有会话父集合过滤思路，验证跨页新增和删除。                                                                                                                      |
| DB07 | P2 局部      | v4 恢复首批 sessions 写前已累加共享计数。注入 bulkPut 失败后，部分恢复错误报告新增 1 条，实际提交 0 条。                                                                | `lib/data/read-stream-package.ts:1040-1087,1462-1465`、`lib/data/apply-package.ts:2211-2240,2386-2395`。事务成功后合并本批计数，覆盖首批失败和前批已成功两种情况。                                                                    |
| DB08 | P2 局部      | 浏览器快照用包装对象，严格相等判断无法识别 localStorage，合并写队列没有在备份前刷新或在恢复时失效。备份读到旧值，恢复成功后又被待写值覆盖。                             | `lib/data/snapshots/registry.ts:60-72`、`helpers.ts:16-19,37,77-88`，入口 `build-stream.ts:415`、`apply-package.ts:581`。用生产包装器跑先改设置、立即导出、恢复、再 flush。                                                           |
| DB09 | P1 条件实测  | 本地向量导入 overwrite 先清空再验证点。原集合 1 点，输入维度应为 2 实为 1，merge 报错后仍 1，overwrite 报错后为 0。仅有声明 1 点的头部也成功导入 0 点。                 | `packages/vector/src/store.ts:669-700` → `crates/cognia-vector/src/commands.rs:427-448` → `db.rs:852-968`。走已注册 API，未找到常规 UI 直接调用。校验声明和实际行，临时集合完成后原子替换，失败保留旧集合。                           |

### B. Host 的提交、重启和校验

下表未写前缀的路径均相对于 `cli/src/serve/persistence/`。写入反例是持久化层合同测试，没有断言所有业务表都会使用相同的并发写法。

| ID   | 优先级和证据 | 触发和结果                                                                                                                                                  | 入口及验收                                                                                                                                                                                          |
| ---- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DB10 | P1 实测      | 同一事务并发发出 put(x)、delete(x)，删除立即登记，put 成功回调稍后登记。提交时内存无 x，重启后 x 复活。                                                     | `capture.ts:233-242,314-336`。按请求顺序留位置，成功后确认，失败请求不得进入提交。并发与顺序写都要比对重启前后。                                                                                    |
| DB11 | P1 实测      | 在同一事务 await put(obj) 后修改原对象，内存值为 1，重启值为 2。捕获保留引用，提交才编码。                                                                  | `capture.ts:314-318`、`store.ts:343-353`。按写入时语义固定值，连同已有二进制预取和失败写入用例回归。                                                                                                |
| DB12 | P1 条件实测  | 自增内联键只落到持久键位，恢复时只传 values，删掉低 ID 后可能重新编号。按 providerLimits 表结构、容量缩到 2，第二次重启前后 fetchedAt 从 [3,4] 变为 [2,4]。 | `capture.ts:331-336`、`store.ts:239-245`、`lib/subscription/limits/store.ts:18-26`。独立 add、bulkAdd 复现，显式事务回填 ID 的 add 未复现。检查两轮重启的键和值。                                   |
| DB13 | P1 条件      | 信号先触发持久层 dispose，serve 后注册的监听器才开始停止运行时。关停后写 Dexie 仍可成功，重启缺写。启动间隙收到信号、退出时释放工作流租约尤其敏感。         | `../durability.ts:125-138`、`../serve-command.ts:503-526`、`store.ts:335-336,507-515`、`lib/workflow/runtime/exit-lease-release.ts:27-51`。单一停机顺序，停止接单、排空、关闭。未做整进程信号测试。 |
| DB14 | P1 条件实测  | 注入缺数据库 schema 父记录的行，verify 返回序号 7、faults 空，load 跳过该行得到空库。将 sequence 改成非数字，验证返回 NaN 仍无 fault。                      | `sqlite.ts:123-130,217-222,415-445,475-491`。物理校验外核验父记录与序号，区分容错读取和完整备份判定。现有 orphan 测试明确允许跳过。                                                                 |
| DB15 | P1 条件实测  | 当元数据仍在、当前数据表缺失且没有旧表数据时，verify 拒绝，但正常 open 创建空表后沿用 seq=7，表现为空库。                                                   | `sqlite.ts:178-183,480-490`。区分首次建库与既有库缺表，故障夹具上 open 和 verify 给出一致诊断。                                                                                                     |
| DB16 | P2 条件实测  | 列结构损坏导致 prepare 抛错时，初始清理区间已经结束，hasLiveWriter 仍为 true，阻挡后续修复或维护。                                                          | `sqlite.ts:174-224`。将资源所有权覆盖到预编译及初次读序号完成，失败后直接再开验证。                                                                                                                 |
| DB17 | P2 实测      | 在线 verify 分开复制主文件和 WAL。在两次复制间触发 checkpoint，活库前后均 seq=2，verify 成功报告 seq=1。                                                    | `operations.ts:61-75`。复用一致快照机制。Rust Host 备份已使用 online backup 和附件回收锁，本项限 CLI verify。                                                                                       |

### C. Account Sync 与 Companion

| ID   | 优先级和证据 | 触发和结果                                                                                                                                                                      | 入口及验收                                                                                                                                                                          |
| ---- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DB18 | P1 实测      | 重新开启同步类，seed 读完一页后、写队列前本地删除。已捕获的 deleted=true 被重发项覆盖。实体已消失，pusher 返回 pushed=0、dropped=1，实际推送 0 次，队列空。                     | `lib/account-sync/data/engine.ts:687-706`、`join.ts:253-316`、`pusher.ts:188-193,450-453`。在同一事务内核对实体、时钟和排队版本，保留并发删除。                                     |
| DB19 | P1 实测      | Companion 先读 rows 再读删除标记，期间原子删除同一 ID。旧活行压掉删除但水位推进。goals 连续 3 次成功后 Host=0、Client=1，sessions 首拉也复现。                                  | `lib/sync/desktop-sync-source.ts:417-421,1656-1657`、`delta.ts:36-55`。复用已有 preReadTombstones 同快照路径，或先读删除并独立推进。其他 HostState 路径可能修正 sessions。          |
| DB20 | P1 局部      | 非分页删除链两端把失败变为成功。注入不导致底层事务终止的墓碑写失败，消息已删、标记 0、errors 空。读失败时 since=10，删除在 20，另一行更新在 30，结果推进到 30，恢复读取仍漏删。 | `lib/db/tombstones.ts:42-86`、`lib/sync/delta.ts:40-55`。写端保证删除可交付，读端未读取成功的区间不可确认。分页独立游标的失败路径不同。                                             |
| DB21 | P1 实测      | 离线 91 天，Host 已清理 90 天前的 goals 删除标记。沿用旧游标、手工从 0 拉取均成功但客户端旧行仍在。                                                                             | `lib/storage/retention.ts:152`、`lib/db/tombstones.ts:30,251-255`、`lib/sync/cursor-store.ts:27-34`、`handlers/base.ts:215-228`。缺历史低水位和过期镜像重建，须保留本地未提交数据。 |
| DB22 | P2 条件实测  | 旧数字 since=100、无 cursor，Host 某行 updatedAt=50、revision=2。旧筛选漏掉此行后直接返回 v2 时钟，两轮后 Host=1、Client=0。                                                    | `lib/sync/types.ts:20-27`、`handlers/base.ts:103,139`、`desktop-sync-source.ts:347-360,417-421,692-712`。旧数字水位切换到 revision 前确认基线，区别于显式 v1 token 已有重扫。       |
| DB23 | P2 实测      | executionRuns 在一次拉取后，同毫秒晚到一个更小的 ID，将排在已确认位置之前，被 after 永久排除，除非以后再更新。                                                                  | `lib/sync/desktop-sync-source.ts:613-615,653-661`。稳定翻页之外还要支持晚到写，可用单调提交序号。                                                                                   |
| DB24 | P2 条件源码  | 旧共享库切 Host，清理用协议名直接查 db，goals、goalEvents、plans 对应的实表分别是 chatGoals、chatGoalEvents、agentPlans。可跳过清理却删除原游标。                               | `lib/sync/companion-sync.ts:682-735`、`handlers/goals.ts:22-23,75-76`、`handlers/plans.ts:25-26`。复用协议与实表映射做切换回归。现代分库不套用此结论。                              |

### D. 性能、查询和运维

| ID   | 优先级和证据 | 触发和结果                                                                                                                                          | 入口及验收                                                                                                                                                                                                                        |
| ---- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DB25 | P2 局部实测  | 长会话先 count 再取尾部，完整历史读在 count 等待期间启动。模拟 hook 顺序 15 次，尾部先完成 0 次。完整历史也在部分发送准备中重新读取。               | `hooks/chat/use-sessions.ts:523-579`、`agent-chat-send-options.ts:216`、`lib/db/messages.ts:460-495`。让可见首屏独立完成、按需向前分页，编辑和发送继续服从完整历史合同。测首屏和可发送两个时间点。                                |
| DB26 | P2 实测      | 同 createdAt 三条消息 a、b、c，倒序索引再按时间稳定排序使尾部为 c,b,a，完整历史为 a,b,c。                                                           | `lib/db/messages.ts:460-465,485-493`。同时间戳和分页边界统一排序，断言 tail(n) 等于全量最后 n 条。                                                                                                                                |
| DB27 | P2 实测      | 工作区只返回 20 条仍枚举全库主键和有项目的键，再补无项目行。全局列表读取全部 ID、IV、见证行和投影，作用域查询还读取范围内源值。                     | `lib/db/session-list.ts:391-490`、`hooks/chat/use-sessions.ts:183-200`。用可索引的无工作区归属和窗口查询，保留配对旧记录、密文一致性验证与排序。                                                                                  |
| DB28 | P2 实测      | 未读汇总已走索引，桌面频道列表和会话管理仍按全表 liveQuery 后仅取正数。10,000 个状态仅 3 个未读，全量 API 返回 10,000，索引 API 返回 3。            | `components/desktop/channel-list.tsx:1185-1202`、`hooks/conversations/use-conversation-manager.ts:109,189-196`、`lib/db/session-state.ts:15-27`。只需要未读的消费者复用已存在的查询。                                             |
| DB29 | P2 源码      | 打开全局搜索会读跨工作区完整会话。正文常驻上限桌面 30,000、Capacitor 3,000，罕见词或无命中仍可按每页 1,000 扫完更早投影。                           | `components/global-search/global-search-dialog-content.tsx:169`、`lib/chat/search/corpus.ts:44-57`、`engine.ts:652-690`、`lib/db/chat-search-text.ts:493-514`。区分首批与继续搜索、支持取消，验收无命中遍历量。未测实际交互耗时。 |
| DB30 | P2 实测      | Host 使用 iterate 后，仍先组装全库 state，再逐表解码和 bulkPut 重建内存库。pinned 保留含 rows 的对象用于后续 schema 比对。10k 消息重开中位 433 ms。 | `cli/src/serve/persistence/sqlite.ts:415-470`、`store.ts:213-245,418-441,481-500`。缩小长期保留对象和启动装载集合，分别测 RSS、可服务时间和首个读写，未测 RSS 增量。                                                              |
| DB31 | P2 实测      | 默认每 2,000 次提交触发维护。只要有一个达到回收年龄的有效附件，就同步读取并解析所有持久行搜引用。30k 行中位 27.13 ms，回收 0 个。                   | `cli/src/serve/persistence/store.ts:266,364-365,496-500`、`sqlite.ts:351-375,405-408`。比较增量引用维护和分批回收，保证并发发布仍安全。                                                                                           |
| DB32 | P2 实测      | 分页限制未覆盖删除数组。2,200 个同时间删除标记一次全发，has_more=false，随后两次空拉每轮仍生成两次长度 17,599 的摘要输入。                          | `lib/db/tombstones.ts:132-140`、`lib/sync/desktop-sync-source.ts:568-593`。给删除流独立页界、大小预算和可恢复位置。                                                                                                               |
| DB33 | P2 实测      | 新版本操作暂存在 accountSyncInbox。旧客户端每次 replay 都读取整个队列，连续三轮各读 1,600、应用 0，单轮还可能重复触发。                             | `lib/account-sync/data/sync-round.ts:133,155,201`、`applier.ts:709-722`。按可处理版本唤醒并分页，版本不变时避免重复解码。                                                                                                         |
| DB34 | P2 源码      | 自定义清理预览和执行各自对每个候选表 toArray，执行还按全部主键 bulkGet。大消息表和媒体表内存峰值与表大小一起增长。                                  | `lib/storage/cleanup.ts:280-335`。按键分批、逐批复核所有权与提交统计。测峰值和中断恢复，不能牺牲删除闭包。                                                                                                                        |
| DB35 | P2 实测      | 本地向量查询在单连接锁内对候选行计算 L2、排序、再做 COUNT JOIN。固定 top-5，100 至 5,000 点中位从 0.402 到 33.442 ms。                              | `crates/cognia-vector/src/db.rs:1042-1174`。对无过滤与有过滤分别比较 vec0 KNN 和现有精确查询，校验过滤后召回、阈值、翻页及并发，不直接换引擎。                                                                                    |
| DB36 | P2 实测      | 容量按主键顺序前 32 条平均数外推。32 条 1 KiB 后跟 32 条 1 MiB，声明合计 33,587,200 B，面板分类估算仅 65,536 B。读取异常也按 0 累计。               | `lib/storage/storage-manager.ts:100-151,170-188`。媒体优先维护已知大小总量，估算显示误差和不可读状态。这里比较声明字节，未测物理盘占用。                                                                                          |
| DB37 | P2 条件实测  | 插件将物理版本推进至 280 后，v276 代码可补入缺失索引，但已声明删除的 opticalArchives、agentCanonicalSessions 实表仍在，正常从 272 升级则清掉。      | `lib/db/schema.ts:1212-1218,1805-1808`、`lib/plugin/dexie/bridge.ts:275-278,338-355`、`lib/db/boot.ts:140-163`。验证原生 objectStoreNames、索引和迁移结果，限定已退役核心表，保留动态插件表。未模拟完整插件启动。                 |
| DB38 | P3 实测      | schema-shape 的 dropped 清单漏了 opticalArchives、agentCanonicalSessions、collabWorkspaces、bestOfNRuns。当前 24 套中唯一失败项。                   | `lib/db/schema-shape.test.ts:70`。按 ADR 核实删除清单，并增加 DB37 的物理升级断言。                                                                                                                                               |
| DB39 | P3 源码      | 表目录的 queryBudget 声明热读 50 或 100 ms、pageSize 500。检索字段只见声明与正值测试，未见直接消费的负载验收。                                      | `lib/data-governance/table-catalog.ts:2564`、`table-catalog.test.ts`。在已有性能工具中区分全量语义、首屏和后台，报告读行数、字节和分位数。现有性能测试不能因本项而一概否定。                                                      |
| DB40 | P3 工作区    | 审查中 schema 275 → 276，摘要保留 275，门禁报 `Generated governance summary is stale; run pnpm db:governance:write`。                               | `lib/db/schema.ts:432,1093`、`docs/data-governance.generated.json:2`、`scripts/gates/check-data-governance.mjs:173-183`。并行编辑中的状态，待迁移变更连同摘要一致后关闭。                                                         |

### 测量方法与复核

- 2026-12-12 macOS，Node 26.12.1、Dexie 4.4.7、fake-indexeddb 6.2.7。没有打开用户的实际数据目录。计时属于本机合成样本，未校准机器负载。不同工作区时刻的数字不能计算变更收益。
- Chromium 151 独立文件页使用当时 v275 的完整 stores 声明、生产加密、revision、sessionList 与 witness 中间件、源文件提取的消息读取函数。测试密钥、空模块归属表，未挂 Account Sync 采集、React、种子、插件和性能上报。每行一段 1,024 个 ASCII 字符，分批写入，单读预热 1 次再取 5 次中位，单位 ms。模拟竞速在同一轮先发 count，满足阈值后并发读 tail 和 session，发出 count 后立即启动全量读，比较实际完成顺序。首屏绘制和生产 p95 未测。v276 另用完整 CogniaDB + fake-indexeddb 重验并列排序和未读 API。
- Host 用 `openDurabilityStore`、内存 IndexedDB、真实临时 Node SQLite。一个使用 v276 消息索引的表和一个普通 id 表，未挂账户加密和业务初始化器。写入后关闭并丢弃内存库，重建 3 次，核对条数和 DB10、DB11。1k 耗时 49/48/47，5k 为 225/221/229，10k 为 435/433/433 ms。维护测试单独使用 240 字符行和一个 17,000 字节有效附件，5 次中位。向量使用工作区已编译的 cognia_vector rlib（47204405746cde3c），对照当前源码，未重编 Rust 应用。64 维相同向量、无过滤、top-5，9 次中位。
- 清理用生产 `cleanupCategories`、加密 CogniaDB、Headless 本地所有权标记、真实 `searchChatHistory`。预放一条消息、同 ID 索引和一个仅由 library 持有的 hash，清理只选 chat。DB03–08 由 reviewer 运行流构建器、恢复原分支或 helper，依赖按需替换。DB18–23 使用本地队列或双库，传输和部分投影为替身，未连线上服务。
- 早期一次 Rust 探针链接因磁盘满失败，空间恢复后重试成功。未清理用户文件。早期 SQLite 的四项 `eager row scan` 失败源于同一 `.all()`，工作区并行改为 `.iterate()` 后复跑通过，已排除。一次 24 套合跑在 Jest 进程堆上限中止，以下为拆成四组、各自独立进程的最后一次完整结果，合计 23 套通过、1 套失败，1,055 项通过、1 项失败、1 项跳过。跳过的是 `lib/account-sync/data/pusher.test.ts:354` 的环境变量选启实验。
- `pnpm audit:data-governance` 在 v275 通过，v276 摘要过期。直接只读调用 `collectGovernanceSummary()` 得 v276、398、64。没有替并行开发写生成文件。

| 指标                     | 100 行 | 1,000 行 | 4,000 行 |
| ------------------------ | -----: | -------: | -------: |
| 最新 30 条消息           |    0.9 |      0.8 |      0.8 |
| 整个会话                 |    2.3 |     21.0 |     80.8 |
| 仅 20 条匹配的工作区列表 |    1.7 |      2.8 |      6.6 |
| 全局会话投影             |    2.1 |     13.9 |     66.6 |

本地向量 100 / 1,000 / 5,000 点分别为 0.402 / 6.713 / 33.442 ms。Host 维护 1k / 10k / 30k 行，年轻附件分别为 0.05 / 0.05 / 0.04 ms，老附件为 2.67 / 11.53 / 27.13 ms，均无附件被清理。

测试命令按顺序执行，使用 zsh 的括号展开。

```sh
rtk proxy pnpm test --runInBand --runTestsByPath lib/db/{schema,schema-shape,boot,session-list,storage-layout,message-sync-revision}.test.ts
rtk proxy pnpm test --runInBand --runTestsByPath cli/src/serve/persistence/{sqlite,store,operations,capture}.test.ts lib/plugin/dexie/bridge.test.ts lib/db/messages.test.ts
rtk proxy pnpm test --runInBand --runTestsByPath lib/data/{apply-package,build-stream,read-stream-package,snapshots/helpers,snapshots/registry}.test.ts lib/storage/cleanup.test.ts
rtk proxy pnpm test --runInBand --runTestsByPath lib/account-sync/data/{join,pusher,applier,capture-middleware}.test.ts lib/sync/{desktop-sync-source,companion-sync}.test.ts
rtk proxy pnpm audit:data-governance
```

### 反证与不计入清单的结论

1. `lib/chat/unread-sessions.ts:165` 已读 unreadCount 索引，DB28 只涉及仍全读的消费者。v276 连接器查询也有旧记录回退，不能只因历史记录缺复合索引字段就判定漏读。
2. 普通升级能删除旧表。缺失的 unreadCount 索引在 Chromium 的高版本夹具被 Dexie 自动补上。DB37 只主张残留旧实表，未宣称数据仍在 UI 可见。
3. Companion 分页达到 100 页有可恢复进度，单批 revision 逐行分配。部分分支已经先读删除再读数据。Account Sync 快照生成 helper 未证明是在线热点。
4. 当前 Host 拒绝含数据的旧格式，Rust 备份也有专门的快照机制。历史报告的旧库直接消失和所有备份都裸拷贝两项不沿用。向量 API 路径可调用，未将它计作日常 UI 事故。
5. v4 有预校验和部分失败反馈，部分会话关系已有保护。DB06、DB07 分别针对 Eval 关系及已提交计数。完整备份未覆盖的动态插件私有数据有明确策略，不把每个未导出表都算缺陷。

### Sources 与优先顺序

1. 先修 DB01–04、DB09–12、DB18–21。把媒体所有权、事务提交的值与次序、已确认的同步区间落实在各自的写入点。对照 [IndexedDB 3.0](https://www.w3.org/TR/IndexedDB-3/)、[Dexie 事务](https://dexie.org/docs/Dexie/Dexie.transaction%28%29)、[CouchDB 复制协议](https://docs.couchdb.org/en/stable/replication/protocol.html) 和 [Changes Feed](https://docs.couchdb.org/en/stable/api/database/changes.html)。复用已有墓碑、revision、引用回收和投影刷新逻辑，避免再加全局重试或整库巡检。
2. 再核 DB13–17、DB37–40。把首次创建、已损坏、旧格式区分开，备份验证应读一致快照，并校验应用结构。[SQLite Online Backup](https://www.sqlite.org/backup.html)、[SQLite isolation](https://www.sqlite.org/isolation.html) 和 [PRAGMA integrity_check](https://www.sqlite.org/pragma.html#pragma_integrity_check) 解释了快照与外键检查的边界。数据库校验不能替代端到端恢复演练。
3. 性能先测 DB25–31，再改 DB32–36。按真实消费者限制返回量，保留精确结果和恢复语义。[Dexie 索引分页](https://dexie.org/docs/Collection/Collection.offset%28%29)、[web.dev 的 IndexedDB 实践](https://web.dev/articles/indexeddb-best-practices-app-state)、[sqlite-vec KNN](https://alexgarcia.xyz/sqlite-vec/features/knn.html) 提供对照。历史基线见 `docs/reports/database-performance-2026-10-07/README.md`，负载不同，不用于本次速度比较。
