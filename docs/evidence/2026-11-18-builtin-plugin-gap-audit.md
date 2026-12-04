# Cognia 内置插件功能与缺陷审计

- Status: verifying
- Lane: standard
- Created: 2026-11-18
- Updated: 2026-12-02
- Related: ADR-0156、ADR-0246、ADR-0250、初审 `f6b7354c51`、复核 `d861ef61c4`

见下方 [2026-12-02 双仓对抗性审查](#2026-12-02-双仓对抗性审查) 的新增问题、[2026-12-02 双仓复核](#2026-12-02-双仓复核) 的当前基线和排期，以及 [2026-11-18 对抗复核](#对抗复核与修订版2026-11-18) 的逐项历史记录。

## Original request

> 帮我分析一下，看看现有的内置插件差什么功能，或者存在什么问题，并且对照业内的优秀实践
>
> 对这份内置插件审计做一次对抗性审查，逐项验证问题是否真实、影响范围有没有夸大，再查查有没有遗漏，最后给我一份修订后的完整问题清单和优先级。
>
> 帮我分析一下现在的内置插件，注意其实在是在上个目录的独立插件仓库中，但是和这边也有关系，看看差什么功能，或者存在什么问题，并且对照业内的优秀实践
>
> 做一次对抗性审查，发现更多的问题

## Knowledge

| ID  | Statement                                                                                                             | State        | Basis                                                                                              | Depends on             |
| --- | --------------------------------------------------------------------------------------------------------------------- | ------------ | -------------------------------------------------------------------------------------------------- | ---------------------- |
| G1  | 盘点内置插件、识别缺陷与功能缺口，并用同类产品的公开实践确定改进次序。                                                | Agreed       | 用户原始请求，2026-11-18。                                                                         | -                      |
| C1  | 本次诊断以 macOS 当前共享工作树为基线。调用使用合成数据与隔离测试。                                                   | Observed     | `dev` HEAD `f6b7354c51`，Node v26.12.1，生成目录及 SDK 含并行工作，2026-11-18。                    | -                      |
| O1  | 81 个源码插件，60 个交互端构建条目，常规注册 59 个。另有 2 个原生独立插件、1 个已计数的 Office 配套包。               | Verified     | 枚举 `plugins/*/plugin.json`、对比产品清单、两个生成目录与普通注册表过滤，2026-11-18。             | -                      |
| O2  | 剪贴板清空与新增交错时，清空前的合成条目重新出现。隐私状态下新增条目仅在内存，但列表同时返回旧条目与内存条目。        | Verified     | 实际插件激活和注册工具，模拟加密存储边界，正常顺序与空内存对照，2026-11-18。                       | -                      |
| O3  | Deep Research 报告的预算仅在并行章节之间调度时判断。当次合成报告配置 40,000，模拟模型累计报告 270,004。               | Verified     | 实际 `runDeepResearch`、合成模型和网页读取，低成本同型输入对照，2026-11-18。                       | -                      |
| O4  | 纯浏览器的 Sandboxed Tools 声明 supported，声明自述缺少 OS 后端时调用会拒绝。当前诊断函数返回空列表。                 | Verified     | 生成 manifest 与实际运行时诊断函数，对照 Browser Tools 的 degraded、移动端的 blocked，2026-11-18。 | O1                     |
| O5  | 当前三项 Host Kit ABI 指纹不匹配。Feishu 发布矩阵在准备产物时退出。SRE 原集成测试在伪造的 Dexie 就绪边界失败。        | Verified     | 实际 ABI 校验、现有 Jest 定向运行及 SRE 控制实验，2026-11-18。                                     | C1                     |
| O6  | SRE Agent 只有演示语料。Feishu Calendar 使用轮询。PagerDuty 配置无原生 EU 区域选项。Prompt Templates 插入原样字符串。 | Verified     | 各插件的 manifest、激活实现、操作表与 README，2026-11-18。                                         | -                      |
| H1  | 从现有场景中补齐环境预检和可恢复流程，预期比扩充内置目录更快改善任务完成率。                                          | Hypothesized | O1–O6 提供具体候选。真实用户使用量与完成率未测。                                                   | O1, O2, O3, O4, O5, O6 |
| Q1  | 哪些深层能力应优先进入稳定内置目录，哪些保留为用户按需安装的示例或提供商集成？                                        | Open         | 取决于真实设备与账号验收、使用数据和产品定位。                                                     | -                      |
| G2  | 逐项找反例、复核影响范围并形成可独立排期的修订问题清单。                                                              | Agreed       | 用户后续请求，2026-11-18。                                                                         | G1                     |
| O7  | secure storage 实际复现两次成功写入丢失一条、清空复活、捕获关闭后在途落盘，以及确认等待跨配置写入。                   | Verified     | 独立审查与实际实现的合成剪贴板/存储/确认探针，复核 HEAD d861ef61c4。                               | O2                     |
| O8  | Deep Research 的引用评审和汇总可分离复现错绑来源，另有取消、摘要 provenance 和默认预算问题。                          | Verified     | 引擎、Host 摘要整形、CLI runtime 及合成模型输入；低预算和正确映射对照。                            | O3                     |
| O9  | Headless gate 与 Host 启用拒绝之间有状态不一致，旧内置快照可在当前目录缺包时仍显示。                                  | Verified     | 真实 React gate、PluginManager、fake IndexedDB，共三个定向反证。                                   | O4                     |
| O10 | 干净 HEAD 的 ABI 校验仅 styleContract 漂移。正式 SRE 仍失败，隔离夹具恢复两个模块边界后通过。                         | Verified     | committed source archive、实际 ABI 守卫、原始与对照 Jest，2026-11-18。                             | O5                     |
| O11 | PagerDuty 四个已批准的写动作在真实 broker 检查身份头时拦截，由通用错误分支标为 retry_wait。读动作到达模拟 provider。  | Verified     | digest 校验的 staged chunk、真实 registry/broker、合成账号及注入 transport，2026-11-18。           | O6                     |
| G3 | 更新内置插件盘点，核对独立仓和 Host 的实际分工，验证重要问题，并给出对标与排期。 | Agreed | 用户 2026-12-02 的请求。 | G1 |
| O12 | 独立仓有 81 个 manifest，Host 有 82 个。两边共用 60 项 Web 构建清单、2 个原生包和 1 个 Office 配套包。 | Verified | Git tree、产品清单、两边 manifest 及新构建的浏览器索引，2026-12-02。 | - |
| O13 | 当前独立产物被 clean Host 的 authoring ABI 拒绝，旧 Kit 对应的提交可消费同一份产物。常规 Host 构建仍从本地插件源码产出。 | Verified | V9 的正反对照与 Host 本地构建、发布及镜像入口，2026-12-02。 | O12 |
| O14 | 独立仓插件树等于导入点，和当前 Host 插件树相差 106 个文件，其中 13 个浏览器清单目录及 RepoWiki 有改动。Agentic Delivery 仅在当前 Host 源码中。 | Verified | 对比 Git blob 和 mode，核对产品清单、独立产物索引和开发说明，2026-12-02。 | O12 |
| O15 | RepoWiki 的新旧源码都声明 0.1.1。已有 0.1.1 内置安装时，给 seed 提供 0.1.1 新版目录会被视为已是最新。 | Verified | 源码差异与实际 seed 入口的同版本和 0.1.2 对照，2026-12-02。 | O14 |
| O16 | 新产物中的剪贴板清空回写和并发写丢失可复现。研究引擎保留不存在的引用，合成高成本章节可越过整份报告的软预算。 | Verified | V11 的 staged chunk、实际研究引擎及离线对照，2026-12-02。 | O2, O3 |
| O17 | 纯 Web 的沙箱工具仍声明 supported 且诊断为空。Web Tools 在线 eval 仅验结构却以 0 退出。 | Verified | 实际诊断函数、浏览器工具对照与 eval CLI 退出状态，2026-12-02。 | - |
| O18 | Host 复跑出现 Feishu 共用 ABI 初始化失败、SRE 夹具失败、Agentic Delivery 的 extensions 声明警告。 | Verified | V10 的 8 个定向 Jest suite，2026-12-02。 | O13 |
| G4 | 对发布、运行时和插件用户路径寻找新的反例。 | Agreed | 用户 2026-12-02 的后续请求。 | G3 |
| O19 | 部分 stage 可留下混合产物，残缺 reader 记录使普通重试失败，移动编译恢复被剔除的 bundle。 | Verified | 实际 stager、编译包装器、临时产物及可控故障，2026-12-02。 | O13 |
| O20 | draft 续发失败，升级 Kit 后保留退役工具。 | Verified | 执行独立仓实际发布尾段与 installKitTooling，gh 替身和临时目录，2026-12-02。 | O13 |
| O21 | RepoWiki 重扫恢复原来过滤掉的文件。Scheduler Tools 在 UTC Host 错解不带偏移的上海一次性任务。 | Verified | Python 实际扫描和真实面板 hook、Scheduler CJS 及时区对照，2026-12-02。 | O12 |
| O22 | GitHub 分页可吞掉 HTTP 错误。Web Tools 已抓取列表不区分真正进入首轮模型输入的页面。 | Verified | 当前独立产物的真实 CJS，合成输入和对照，2026-12-02。 | O12 |
| O23 | Headless 重启复用已销毁 manager 的引导结果。账户锁定、禁用拒绝和重扫也有状态不一致路径。 | Observed | 实际 restart、ensure、intent 与 account 源码交叉核读，2026-12-02。 | - |
| O24 | Scheduler 持久化先于调度，Feishu 发现失败会跳过显式订阅，Office 和模板操作存在晚完成或无回执路径。 | Observed | 从插件入口到 Host 所有者交叉核读，2026-12-02。 | - |
| O25 | 实际 Headless 运行时重启在合成 Host 上报告 running，却没有 manager。初始化中 dispose 失败后，延迟初始化结束也没有清除标记。 | Verified | 真实 Headless registry、adapter、缓存及 manager 生命周期，初始化和 Host 依赖用测试替身，2026-12-02。 | O23 |

## Problem frame

用户需要确认现有插件能完成哪些任务，还缺哪些能力，以及独立仓的包经过哪些环节才能成为产品内置。以两仓提交、产品清单和生成产物确认覆盖面，再沿正常的发现、激活和操作入口抽查。发布链需验证同一产物是否能通过当前 Host，以及更新后已安装用户能否取得新内容。既有 [插件平台、API 与生命周期审计](./2026-11-08-plugin-support-audit.md) 提供历史边界。

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                                                           |
| ------------ | ------ | ------------------------------------------------------------------------------------- |
| scale        | high   | 独立仓 81 个源码包，Host 82 个。按清单盘点，深入抽查剪贴板、研究、沙箱、值班、日历与双仓发布链。 |
| technical    | medium | Catalog、Host 诊断、Dexie 激活、并行预算可在本地验证。                                |
| coupling     | high   | Host ABI、独立仓 Kit pin、源码同步点、产品清单以及安装版本共同决定交付。                    |
| requirement  | medium | 用户要求审计与行业对照。新增能力的优先级属于带依据的产品判断。                        |
| verification | high   | Tauri、Capacitor、Headless、配对 Host 与真实账号仍需验收。                            |
| risk         | high   | 剪贴板删除和隐私语义、模型开销、第三方写入以及安装包失败均直接影响使用。              |

## Risks

| ID  | Risk (impact)                                                  | Severity | Source                                                    | Claim                                                    | Refuted by                                                               |
| --- | -------------------------------------------------------------- | -------- | --------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------ |
| R1  | 清空成功后旧剪贴板记录重新可见，或读者误解隐私模式。           | high     | FMEA、Raycast Clipboard History                           | 确认清空后旧内容保持删除。隐私说明与列表、聊天行为一致。 | 并发新增将已清空项写回，或列表与卡片提示冲突。                           |
| R2  | 报告并行执行时显著超过用户的软预算。                           | medium   | 并发故障注入、现有预算测试                                | 调度按整份报告的剩余预算控制，并行超出量可解释且受限。   | 多个章节各自按固定额度运行，累计超出整份报告可用额度。                   |
| R3  | 内置插件可以发现，但交互端无法运行当前任务或缺少恢复提示。     | high     | ADR-0156、VS Code virtual workspaces、历史 curation guard | 发布目录与宿主能力、权限和连接状态相符。                 | 纯 Web 中核心动作全部会拒绝，但发现信息隐去限制。                        |
| R4  | 版本号和清单检查通过，插件产物新构建或功能入口仍不可交付。     | high     | 产品 artifact 合同、现有发布矩阵                          | 当前 ABI 能生产插件产物，关键流程有可跑的集成测试。      | 新产物准备退出，或用例在宿主测试边界失败。                               |
| R5  | 集成看起来覆盖目标工作流，实质只覆盖演示数据、部分地区或轮询。 | medium   | ADR-0246、Datadog、PagerDuty、Feishu 官方文档             | 在同一目录能看出真实数据来源、地区、鉴权和触发方式。     | 首次配置真实环境时才发现数据或操作有硬边界。                             |
| R6  | 引用编号错位、汇总输出破坏引用或求证失败时仍展示已检查。       | high     | 独立反例、合成引用映射及失败输出                          | 同一个数字在评审、正文和来源列表指向同一证据。           | 模型只引用第 2 个来源却被迫按第 1 个来源验；汇总能错绑、丢正文却仍完成。 |
| R7  | 已授权的集成写入因服务必须的 From 字段与 PII gate 冲突而重试。 | high     | ADR-0246、PagerDuty 官方 Schema、实际 action runner       | 含必要身份元数据的授权动作可走合规的 Host 路径。         | 批准后的四种写操作零传输，读操作对照正常。                               |
| R8 | 独立仓绿灯无法暴露当前 Host 的 ABI 与源码同步差异。 | high | 拆仓计划、Kit 守卫、JetBrains Plugin Verifier | 当前 Host 从指定的独立产物构建，发布记录能追到双方提交和摘要。 | 独立构建通过，当前 Host 拒绝同一份产物。 |
| R9 | 已安装的内置插件用户错过随应用发布的新内容。 | high | ADR-0258、桌面 seed 实现、VS Code 安装指定版本 | 包内容变更具有能触发更新的版本身份，升级后版本与内容一致。 | 旧安装因版本号相同被保留，但新安装得到的是不同字节。 |
| R10 | 构建被中断或关联步骤失败后无法恢复可用产物。 | high | 双仓 stage／release 实现、拆仓计划 | 每次失败保持上一代可用或有自动恢复状态。 | 混合代、无效 reader 或已存在 draft 阻止正常续发。 |
| R11 | Host 报已恢复或拒绝后仍持久改变插件状态。 | high | ADR-0258、运行时重启与 account 生命周期 | 状态、启用意图和运行时在成功或失败后保持一致。 | 无 manager 时报告 running，或拒绝禁用后丢失已启用意图。 |
| R12 | 异步任务失败、取消或重扫后，用户获得意外副作用。 | high | 故障时序和插件实际回执 | 任务范围可追溯，操作已提交或未提交能被区分。 | 保存失败后重复创建、重扫扩大范围，或已取消任务晚提交。 |

## Verification obligations

| ID  | Risk                       | Method                                                                             | Independence   | Evidence                                                                                                                       | Coverage                                                       | Status  |
| --- | -------------------------- | ---------------------------------------------------------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------- | ------- |
| V1  | R3, R4                     | 枚举源码、产品清单与生成资产，运行 registry、manifest、preboot 和 runtime checks。 | tool           | 81/60/59 与 2 个独立原生包。前后两组 Jest 共 12 个通过的 suite、1,042 个通过的 test。                                          | 当前工作树，运行时声明与有限行为。                             | passed  |
| V2  | R1, R2, R3                 | 用实际插件 owner 和隔离依赖，跑 interleaving、预算和诊断的对照。                   | tool           | 4 项探针均得到预期观察。合成剪贴板复现写回，报告超出软预算，沙箱诊断为空。                                                     | 纯本地探针，存储、模型和网络是合成边界。                       | passed  |
| V3  | R4                         | 运行 Feishu 发布矩阵、新的 ABI 检查和 SRE 默认激活链。                             | tool           | 原 7 suite 运行中 2 suite、10 tests 失败。Feishu ABI 指纹分歧。SRE 原夹具出现 `Plugin "sre-agent" has no Dexie registration`。 | Feishu 未到达产物加载，另有独立 SRE 对照。                     | failed  |
| V4  | R3, R4, R5                 | 从干净账号在发布形态完成双端/配对/原生流程，至少跑一次有授权的真实集成。           | real-env       | 本轮未运行，Feishu 新产物准备受 V3 阻塞。                                                                                      | Web/Tauri/Capacitor/Headless、授权与撤权、提供商读写、安装包。 | planned |
| V5  | R1, R2, R3, R5             | 追踪重点插件的实际入口及边界，对照同类产品的官方资料。                             | tool           | 条目 B01–B05、G01–G07，引用 Raycast、OpenAI、VS Code、Claude Code、Datadog、Feishu、PagerDuty、n8n。                           | 重点功能抽查及文档比较。                                       | passed  |
| V6  | R1, R2, R3, R4, R5, R6, R7 | 按剪贴板、研究、发布与集成进行独立反证，并逐项回查 owner。                         | fresh-reviewer | 三条独立审查证据，收敛到 A01–A22 与 G01–G07。                                                                                  | 代码、分支、产物边界，未借用实时厂商数据。                     | passed  |
| V7  | R1, R2, R3, R6, R7         | 用真实 owner、故障输入、正常分支和边界对照验证新问题。                             | tool           | 全量剪贴板与研究离线探针。目录/Headless 3 tests。PagerDuty broker 1 test。Chrome 147 JS 边界。                                 | 使用合成内容与 transport，Chrome 只测底层编码和计时器。        | passed  |
| V8  | R4                         | 重新检查已提交输入的 ABI，并运行原 14 套件及 SRE 独立对照。                        | tool           | clean HEAD style 指纹不匹配。1,042 tests 通过、10 失败。SRE 隔离对照通过。                                                     | 未更新 pin 或重跑实际发布 CI。                                 | failed  |
| V9 | R4, R8 | 从独立仓重产集合，分别由当前及 Kit 对应的 Host 快照 stage。 | tool | 1,744 文件，当前 clean Host 五项 ABI 不同并拒绝，`65ba82634e` 对照 stage 六个分区成功。 | 临时目录、真实 producer 与 stager。 | failed |
| V10 | R4, R8 | 复跑 Host 既有定向测试和产物测试，检查独立仓 CI 与发布状态。 | tool | Host 定向 901 通过、11 失败，产物 48 通过、1 文件加载失败。独立仓 3,194 通过，远端 CI 成功。 | 实际测试套件，远端 release 查询和 CI 元数据。详见双仓复核。 | failed |
| V11 | R1, R2, R3, R6, R9 | 重跑确定性反例，带正常顺序或正常能力的对照。 | tool | 剪贴板旧项回写并丢写，报告引用不存在的 [999] 且高成本探针到 180,004 token，沙箱诊断为空，RepoWiki 同版本 0 次安装、升版 1 次。 | 实际插件包、引擎、诊断与 seed。模型、存储及安装边界使用合成依赖。 | passed |
| V12 | R3, R4, R5, R8, R9 | 核对一手资料、当前入口和现有 eval。 | tool | Web Tools offline 7/7，online 只确认结构即退出 0。对照链接见双仓复核。 | 目录、关键任务及发布机制。 | passed |
| V13 | R3, R4, R5, R8, R9 | 用同一发布归档做纯 Web、真实桌面升级、配对设备和已授权 provider 的关键任务验收。 | real-env | 当前基线在 V9 卡住，需取得兼容发行产物。 | 安装、升级、权限与连接变化、研判任务完成。 | planned |
| V14 | R8, R10 | 运行实际 stager、mobile wrapper、独立仓 publish 尾段和 bootstrap tooling。 | tool | 三个 staging、两个独立仓探针观察到 N01–N05。 | 临时目录、合成有效产物、固定写入故障、模拟 gh。 | passed |
| V15 | R3, R5, R12 | 用独立产物跑用户路径，给失败、格式及数据范围设对照。 | tool | RepoWiki、GitHub 分页、Scheduler 时区、Web Tools 共四类探针，另有 157 项既有测试通过。 | 合成文件、时间、模型和提供商。 | passed |
| V16 | R10, R11, R12 | 让审查线分别寻找反例并核对所有新增触发路径。 | fresh-reviewer | 独立复核发布、Host、应用能力，主审回查实际所有者并缩小影响范围。 | 三个代码范围及主审控制组。 | passed |
| V17 | R10, R11, R12 | 真实发行与设备上验证失败重试、Host 生命周期、提供商同步及最终副作用。 | real-env | 待在兼容发行产物上执行。 | 模拟测试未覆盖系统原生文件对话框、真实 Provider 与完整安装升级。 | planned |
| V18 | R11 | 用真实 Host restart 和 manager 生命周期运行两个定向探针。 | tool | restart 报 running 但 manager 缺失。初始化结束后仍拒绝重试，补做 dispose 后通过。 | 使用合成 Host、空插件库和延迟 initialize。 | passed |

## Decisions

| ID  | Date       | Decision                                                                                                                | Action   | Based on                 | Reversal trigger                                     |
| --- | ---------- | ----------------------------------------------------------------------------------------------------------------------- | -------- | ------------------------ | ---------------------------------------------------- |
| D1  | 2026-11-18 | 用同一快照盘点源码、构建、常规注册与调用条件。保持分析范围。                                                            | diagnose | G1, C1, O1               | 产品清单或注册逻辑变化，或用户授权实施。             |
| D2  | 2026-11-18 | 优先修复清空原子性和发布验收，再改进环境提示与研究预算，按业务需求选择真实数据闭环。                                    | diagnose | G1, O2, O3, O4, O5, O6   | 可复现证据失效，或真实用户路径显示其他缺口影响更大。 |
| D3  | 2026-11-18 | 以 A01–A22 为现行问题清单。下调软预算与浏览器提示，提升清空、隐私设置生效、引文、PagerDuty 写入与 clean HEAD 发布问题。 | diagnose | G2, O7, O8, O9, O10, O11 | 稳定产物或合成/真实路径的新证据推翻问题条件。        |
| D4 | 2026-12-02 | 先恢复双仓交付并防止同版本跳过，再处理已复现的数据与引用缺陷。以有效能力和任务级验证约束扩充内置目录。 | diagnose | G3, O12, O13, O14, O15, O16, O17, O18 | 新 Host 产物通过 V9、V10 或真实用户任务数据改变影响次序。 |
| D5 | 2026-12-02 | 将构建失败后可恢复、Headless 实际可用、定时创建和 RepoWiki 原范围保留加入发布前核查。 | diagnose | G4, O19, O20, O21, O22, O23, O24, O25 | 从真实发布、Host 和账号运行取得反证或上游实现改变。 |

## Residual risks

| ID  | Residual                                   | From | Why still open                                         | Next action                                                                 | Status |
| --- | ------------------------------------------ | ---- | ------------------------------------------------------ | --------------------------------------------------------------------------- | ------ |
| X1  | 刷新 Host Kit 和验证 Feishu 发布产物。     | V3   | 工作树 ABI 不同步。SRE 原测试 fixture 也需要独立修复。 | 在同步的独立检出中更新合法 Kit pin 和产物，补真实存储边界的测试，重跑同组。 | open   |
| X2  | 真实设备、Host、账号与发布包表现仍待验收。 | V4   | 当前日志来自本地 Node、Jest、合成依赖。                | 通过产物验收后用临时账号跑许可、可用、撤权、故障和回退场景。                | open   |
| X3  | 重点能力对任务完成率的真实影响未知。       | H1   | 缺当前用户任务样本、使用量和成本分布。                 | 对同一任务比较完成率、失败原因和成本，再决定扩充目录。                      | open   |
| X4  | clean HEAD ABI 与正式 SRE 测试仍红。       | V8   | 本轮是诊断，当前产物与 fixture 需要分别更新。          | 用匹配 Kit 构建，在正式测试中恢复真实边界并复跑。                           | open   |
| X5 | 双仓当前无法直接交付同一已验证产物。 | V9 | Host 五项 ABI 漂移，独立仓源码落后，发版资产尚未出现。 | 重建 Kit、同步源码并用实际发行归档跑当前 Host 和最低声明支持的 Host。 | open |
| X6 | Feishu 发布矩阵、SRE fixture、Agentic Delivery manifest 待复核修正。 | V10 | 三类失败分别归因到 ABI、测试边界和贡献声明。 | 分别修正后复跑，用发布资产验证真实激活。 | open |
| X7 | 平台、旧装升级及提供商真实效果待验收。 | V13 | 本轮为本地 macOS 的离线探针与定向测试。 | 用有代表性的旧安装、已授权测试账号及配对设备验收。 | open |
| X8 | 新路径尚无真实发行、设备、外部提供商验收。 | V17 | 发布探针使用替身，设备与账号操作未执行。 | 用兼容构建重跑发布与任务失败恢复场景。 | open |

## Outcome

| ID  | Signal                                                         | How / when measured                                        | Result                                               | Status  |
| --- | -------------------------------------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------- | ------- |
| M1  | 内置范围、可复现问题与选做能力可据此排期。                     | 复核产品目录、实际 owner、现有用例和官方对标，2026-11-18。 | 交付逐包分组、问题证据、建议优先级及验收条件。       | met     |
| M2  | 已选中的产品路径在发布形态上完成。                             | 后续运行 V4，记录正常、降级和拒绝的结果。                  | 等待新产物和设备、账号。                             | pending |
| M3  | 每个旧问题都有保留、缩小或拆分依据，遗漏有明确证据和排期等级。 | 2026-11-18 独立反证、复现及审阅修订清单。                  | 初审 B01–B05 与 G01–G07 逐项覆盖，现行列表 A01–A22。 | met     |
| M4 | 区分独立仓、当前 Host 与真实发版，并据证据给出当前排期。 | V9–V12，2026-12-02。 | 完成双仓盘点、产物正反对照、重点问题复验与业内对照。 | met |
| M5 | 当前发行产物通过代表性真实任务。 | V13。 | 等待更新后的产物与实机／真实账号验证。 | pending |
| M6 | 提供与上轮结论可区分的新反例及修复验收条件。 | V14–V16、V18，2026-12-02。 | 18 项新的问题和影响边界可据此排期。 | met |

## 目录和可用范围

源码为 **76 frontend、4 Python、1 WASM**。`product-profile.json` 和生成的 browser assets 都有 **60 项**。普通交互端排除 `ui-surface-reference` 测试夹具后有 **59 个静态发现候选**。Tauri 另有 **RepoWiki、Laya Guard** 两个独立原生内置包。**Office** 原生配套包已计入这 59 个。16 个前端包明确排除，其中 9 个是作者参考或测试夹具，7 个是按需安装的订阅、技能或 LaTeX 包。其余 3 个原生包是两个 Python 参考包和一个 WASM 参考包。60 个有构建记录的包，其源码与生成 manifest 的 version 一致。该对比只检查版本字段。 [产品清单](../../lib/plugin/distribution/product-profile.json) · [普通注册表过滤](../../lib/plugin/core/browser-builtin-registry.ts#L89) · [例外清单](../../plugins/builtin-registry-coverage.test.ts#L53)

| 59 个交互端候选按用途分组   | 仓库目录名                                                                                                                                                                                                                                                                        |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 外观和界面，10              | `cognia-anime-effort`、`cognia-appearance-demo`、`cognia-arknights-theme`、`cognia-azur-lane-theme`、`cognia-game-worlds-theme`、`cognia-genshin-theme`、`cognia-glance-example`、`cognia-honkai-star-rail-theme`、`cognia-material-icon-theme`、`cognia-zenless-zone-zero-theme` |
| Agent、配置与内容复用，12   | `agent-team-examples`、`anthropic-skills`、`cognia-backend-refactor`、`cognia-builtin-characters`、`cognia-goal-insights`、`cognia-share-watch`、`cognia-work-mode`、`config-governance`、`context-inspector`、`eval`、`prompt-templates`、`skill-recorder`                       |
| 文档和视觉，7               | `cognia-documents`、`cognia-office`、`cognia-pdf`、`cognia-presentations`、`cognia-visualize`、`ocr`、`screenshot`                                                                                                                                                                |
| 浏览器、桌面和远程操作，8   | `browser-tools`、`computer-use`、`playwright-mcp`、`stagehand-mcp`、`web-clone`、`remote-desktop-rustdesk`、`remote-desktop-vnc`、`remote-desktop-web-console`                                                                                                                    |
| 剪贴板、工作区与隔离执行，6 | `clipboard-history`、`clipboard-tools`、`workspace-tools`、`ripgrep-tools`、`cognia-sandboxed-tools`、`e2b-sandbox`                                                                                                                                                               |
| 服务集成，7                 | `feishu-auth`、`feishu-calendar`、`figma-external-service`、`github-delivery`、`github-comment-bot`、`github-devin-bot`、`pagerduty`                                                                                                                                              |
| 研究、调度与垂直工作流，9   | `deep-research`、`web-tools`、`cognia-scheduler-tools`、`cognia-scheduling-demo`、`workflow-ai`、`pet-daily-quests`、`sre-agent`、`strix-security`、`zhihu-content-pipeline`                                                                                                      |

| Shell     | supported | degraded | blocked | 未显式声明 |
| --------- | --------: | -------: | ------: | ---------: |
| Browser   |        35 |       12 |      12 |          0 |
| Tauri     |        59 |        0 |       0 |          0 |
| Capacitor |        31 |       14 |      14 |          0 |
| Headless  |         5 |        7 |      16 |         31 |

数字来自 59 个候选的 **manifest 声明**。Headless 会根据类型及 Node 要求继承 Browser 或 Tauri 声明，另有 Headless Host 的发现和载入条件。35 个候选声明了启动激活条件，实际激活仍由用户意图、运行时、权限和依赖决定。Browser 中的典型限制包括 OAuth 机密交换、工作区路径、原生桌面和本地 CLI。已配对的用户可经授权 Host 使用其中部分能力。 [诊断与继承规则](../../lib/plugin/core/runtime-compatibility.ts#L79) · [发现入口](../../lib/plugin/core/manager.ts#L2923)

## 已定位的问题

| ID  | 优先级      | 发现与影响                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | 验收条件                                                                                                           |
| --- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| B01 | P1          | **剪贴板清空会复活旧条目。** add 的 getSecure 与 setSecure 分开。清空发生在二者之间时，后续写入带回清空前的快照。存储 API 为单次操作加锁，插件的读改写跨两次操作。合成探针里清空已返回成功，随后旧项重新出现。 [插件实现](../../plugins/clipboard-history/src/index.ts#L110) · [存储边界](../../lib/plugin/api/storage-api.ts#L289)                                                                                                                                                               | 并发 add、轮询和 clear 下，任何清空前的条目均无法重新出现。                                                        |
| B02 | P1          | **剪贴板隐私提示范围不一致。** 设置说明保留开启前的记录，卡片提示“仅在内存中保留最近一条记录”。代理的 list 工具会返回先前保存的历史及当前内存条目。探针确认新条目未写入插件历史。工具输出的模型和聊天路径需独立决定数据边界。 [配置](../../plugins/clipboard-history/plugin.json#L45) · [列表](../../plugins/clipboard-history/src/index.ts#L115) · [卡片](../../plugins/clipboard-history/src/clipboard-history-card.tsx#L99)                                                                    | 明确区分暂停持久化、隐藏历史及清除历史。隐私状态的存储、结果卡片与发送给模型的内容分别验证。                       |
| B03 | P1          | **Deep Research 并行章节可大幅超软预算。** 报告引擎允许最多 3 个章节并行，每章使用独立的 60,000 token 缺省预算。用量在章节完成后才加到报告，固定额度也不会按剩余预算分配，汇总阶段另外计量。合成 5 章节场景，40,000 配置下 3 章启动，累计 270,004。低用量对照 5 章跑完，累计 82。这个数值来自模拟模型用量。 [报告调度](../../plugins/deep-research/src/engine/deepresearch.ts#L32) · [软预算文案](../../plugins/deep-research/plugin.json#L80)                                                    | 共享预算，启动前预留份额，计入大纲和汇总，明确展示软预算余量以及不可避免的单次超出。并行、慢流和取消场景均有断言。 |
| B04 | P1          | **Sandboxed Tools 的纯 Web 能力说明失真。** 声明标为 supported，`hint` 自述纯 Web 缺少 OS 后端时调用会拒绝。现有诊断见 supported 就返回，`hint` 未进入降级诊断。Discover 的内置卡片投影也只携带身份、能力、权限等字段。探针对照得到 Browser Tools 的 degraded 诊断和移动端的 unsupported 诊断。 [沙箱声明](../../plugins/cognia-sandboxed-tools/plugin.json#L20) · [诊断](../../lib/plugin/core/runtime-compatibility.ts#L99) · [目录投影](../../hooks/plugins/use-builtin-plugin-entries.ts#L50) | 进入插件页及任务之前，纯 Web、配对可用和配对离线给出相应状态。宿主不可用时工具仍拒绝执行。                         |
| B05 | P1 发布阻塞 | **当前工作树的 Feishu 发布验证起不来。** Host Kit 真实 ABI 中 `styleContractSha256`、`sdkSourceSha256`、`lockfileSha256` 与 pin 不同，导致 Release Matrix 初始化失败。SRE 的原始激活测试另有过期 mock，见下节。这些是当前检出与测试的问题证据。 [ABI 守卫](../../scripts/build/plugin-artifact-contract.mjs#L129) · [Feishu 发布矩阵](../../plugins/feishu-release-matrix.test.ts#L108)                                                                                                           | 一致的 Kit/Host 构建新产物，跑通安装并从产物激活。SRE 用实际 Dexie 注册及有效权限模块通过集成验收。                |

## 功能缺口与业内实践

| ID  | 现状与缺口                                                                                                                                                                                                                                                                                                                                                             | 可以借鉴的实践                                                                                                                                                                                                                                                                                                                                                                                       | 可交付的验收场景                                                                                                 |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| G01 | **按任务显示有效能力。** 平台已有 supported/degraded/blocked、连接恢复信息与权限模型。对照 B04，目录还需把 Host、运行位置、依赖和可用功能带到启用前。内置目录同时容纳 SRE、Scheduling Demo、Glance 等示例或参考。SRE 已明确标注 Demo，Scheduling Demo 为 opt-in。                                                                                                      | VS Code 在受限工作区向用户解释部分支持并关闭不可用贡献。微软独立维护扩展示例目录。可在 Cognia 内置目录显式展示稳定功能、演示与参考，以及能力缺失原因和恢复动作。 [VS Code Virtual Workspaces](https://code.visualstudio.com/api/extension-guides/virtual-workspaces) · [Microsoft Extension Samples](https://github.com/microsoft/vscode-extension-samples)                                          | 同一插件在纯 Web、配对 Web、Tauri、Mobile 和 Headless 的状态有可解释差异。用户能看到本次可执行的能力和所需依赖。 |
| G02 | **剪贴板可控捕获与复用。** Clipboard History 当前为文本加条目数，自动捕获默认关闭，逐条复制与整体清空已存在。图像读写已由另一个 Clipboard Tools 插件覆盖，历史尚未统一呈现多格式、按时间保留、来源应用排除和单条删除。                                                                                                                                                 | Raycast 提供来源应用排除、按时间保留及删除、格式筛选、逐条操作和快捷入口。Cognia 可先做来源排除、时间过期与清除，再考虑图像历史。 [Raycast Clipboard History](https://manual.raycast.com/clipboard-history)                                                                                                                                                                                          | 桌面使用两个合成来源验证排除、过期、删除和手动加入，Web/mobile 明确只有可用的捕获方式。                          |
| G03 | **研究计划、来源范围和可追踪运行。** Deep Research 已有阶段进度、取消信号、引用及文档 Artifact。工具入参是 query、mode、depth。报告大纲编完直接执行，插件当前入口欠缺运行前确认、每次运行的明确来源范围和可重开的活动记录。 [工具契约](../../plugins/deep-research/src/tool.ts#L23) · [报告分阶段](../../plugins/deep-research/src/engine/deepresearch.ts#L42)         | ChatGPT Deep Research 支持选择来源、审改计划、中途调整及报告活动记录。优先做来源选择和大纲确认，其后验证恢复价值。 [OpenAI Deep Research](https://help.openai.com/en/articles/10500283-deep-research-in-chatgpt)                                                                                                                                                                                     | 用户可预览、编辑大纲与限制来源。取消或达到上限时仍可辨认部分结果、引用和原因。                                   |
| G04 | **值班诊断缺真实只读通路。** SRE Agent 面板和工具使用内置录制语料。PagerDuty 自带事件、操作、健康检查和分流 Bot。两段之间缺一条通过已授权的遥测连接驱动的“事件 → 真实遥测 → 可引用结论”工作流。 [SRE 激活](../../plugins/sre-agent/src/index.ts#L16) · [PagerDuty Bot](../../plugins/pagerduty/src/index.ts#L667)                                                      | Datadog Bits Investigation 用告警触发调查，结合真实遥测、假设和知识源。Cognia 先接一个经授权的只读数据源，保留演示作为单独入口。 [Datadog Bits Investigation](https://docs.datadoghq.com/bits_ai/bits_investigation.md)                                                                                                                                                                              | 对合成告警使用受限测试账号查到真实日志或指标，结论逐条带来源、时间窗和覆盖面。连接失效时明确提示。               |
| G05 | **日历推送和 PagerDuty 区域。** Feishu Calendar 已有增量轮询、读写分权、重复日程和 RSVP。重复例外编辑、原生推送和本地提醒调度未接。PagerDuty 客户不能选择专属 EU API 地址。PagerDuty 官方支持某些密钥走 US 转发，实际 EU 兼容性仍待实测。 [Feishu 功能矩阵](../../plugins/feishu-calendar/README.md#L57) · [PagerDuty 配置](../../plugins/pagerduty/src/index.ts#L478) | Feishu 提供用户级日程变更事件。可用推送唤醒增量同步并保留轮询补偿。PagerDuty 官方推荐按区域直连。n8n 将运行与失败历史作为独立入口。 [Feishu Calendar API](https://open.feishu.cn/document/server-docs/calendar-v4/overview) · [PagerDuty Service Regions](https://docs.pagerduty.com/get-started/service-regions) · [n8n 错误流程](https://docs.n8n.io/build/flow-logic/handle-errors-gracefully.md) | 重送、乱序和断网回补都不会重复产生变更。US/EU 各自通过连接探针及一条只读操作。                                   |
| G06 | **模板插件仍是原样插入。** Prompt Templates 的本地存储和 composer 插入已可用，插件入口没有变量填写和预览。Cognia 已有统一模板平台，适合评估共用存储、版本和导入导出，避免分裂。 [存储模型](../../plugins/prompt-templates/src/template-store.ts#L17) · [插入](../../plugins/prompt-templates/src/index.ts#L98) · [统一模板模块](../../lib/templates)                   | Raycast 通过显式输入与动态占位符复用片段。建议先支持用户填写的变量、替换预览和迁移旧模板，再评估共享。 [Raycast Dynamic Placeholders](https://manual.raycast.com/dynamic-placeholders)                                                                                                                                                                                                               | 旧文本原样迁移。变量缺失可补填，预览可核对，选择文字或剪贴板内容由用户显式触发。                                 |
| G07 | **缺常态化的内置插件任务级门槛。** 已有 manifest/curation、真实 manager 集成用例，Cognia Eval 提供数据集与评分，Web Tools 也已有 eval 配置。当前选测的发布矩阵和 SRE 夹具说明仅凭目录和单测不能证明交付。 [Eval 插件](../../plugins/eval/src/index.ts) · [Web Tools eval](../../plugins/web-tools/evals.yaml)                                                          | VS Code 在实际扩展宿主中运行扩展测试。Claude Code 的插件 eval 用真实任务和无插件对照衡量增益。可沿用现有 Cognia Eval，对首批重点插件加任务完成率、成本、失败诊断和审批后副作用断言。 [VS Code Testing Extensions](https://code.visualstudio.com/api/working-with-extensions/testing-extension) · [Claude Code Plugin Evals](https://code.claude.com/docs/en/plugin-evals)                            | 发版资产从真实界面启用，能够完成代表性任务并对照禁用插件后的基线。                                               |

文档群（Documents、Office、PDF、Presentations、Visualize）、代码群（RepoWiki、Ripgrep、Workspace Tools）已有实际内容和处理路径。优先补代表性文件的保真验收与 Host 限制提示。RepoWiki 已有持久索引和离线导出，HTML 导出中的 Mermaid 图保留为源文本。文档群的格式、降级与文档导出问题在专项报告中有更细的证据。 [RepoWiki 功能与导出](../../plugins/repowiki/README.md) · [文档解析与导出审计](./2026-11-18-document-parsing-export-gap-audit.md)

## 验证记录与建议次序

- 第一组运行 `pnpm test --runInBand --runTestsByPath`，测试路径包括 `plugins/builtin-registry-coverage.test.ts`、`plugins/first-party-manifests.test.ts`、`plugins/feishu-release-matrix.test.ts`、`plugins/clipboard-history/src/index.test.ts`、`plugins/deep-research/src/engine/deepresearch.test.ts`、`lib/plugin/core/browser-builtin-registry.test.ts`、`lib/plugin/core/sre-agent-browser-activation.test.ts`。结果为 **5 suite 通过、2 suite 失败，874 tests 通过、10 tests 失败**。Feishu 的 9 项失败共享同一个 beforeAll ABI 异常。
- 第二组同一命令选择 Feishu Calendar 的 `api.test.ts` / `index.test.ts`、PagerDuty `index.test.ts`、SRE `runtime.test.ts`、`lib/plugin/core/{builtin-preboot-manifests,runtime-compatibility}.test.ts` 与 `lib/plugin/dexie/bridge.test.ts`。**7 suite、168 tests 通过**。Dexie bridge 运行于 fake-indexeddb。
- SRE 原用例将 `applyPluginTables` mock 成空操作，后续真实迁移读不到 metadata。隔离副本启用真实 Dexie bridge 后跨过该错误，又暴露 permission-guard mock 遗漏 `expandLegacyPermissions`。在隔离副本补全实际模块导出后，原面板断言通过（1 suite、1 test）。保留模拟的 browser 环境、签名和权限边界。对照命令为 `pnpm test --config .cache/builtin-plugin-gap-audit-2026-11-18/jest.config.ts --runInBand --runTestsByPath .cache/builtin-plugin-gap-audit-2026-11-18/sre-activation-control.test.ts`。 [SRE 测试夹具](../../lib/plugin/core/sre-agent-browser-activation.test.ts#L40) · [真实激活迁移](../../lib/plugin/core/manager.ts#L4341)
- 诊断脚本位于 `.cache/builtin-plugin-gap-audit-2026-11-18/probe.mjs`，用 `node` 从根目录运行。剪贴板用延迟读模拟加密存储的独立快照，Deep Research 注入五章节 outline 与模型用量，诊断调用实际的 `collectPluginRuntimeProfileDiagnostics`。这些断言复现当前行为。
- 第一批处理 B01–B05，保护清空与隐私、恢复可信构建、把平台降级提示提前，并为并行报告确立共享预算。第二批选一个任务闭环验收 G03 或 G04，再按真实需求推进日历事件、区域支持与模板升级。发布验收优先选择处理敏感数据、有外部副作用或对多个 Host 状态敏感的路径。

## 对抗复核与修订版（2026-11-18）

复核基线为 `dev` 的 `d861ef61c4`、当前生成目录及本地 staged chunks。剪贴板、研究引擎、发布与集成由三个独立审查分别寻找反例，主审重跑关键探针、测试及产物对照。此节的问题编号与优先级适用于后续排期。

| 原问题                 | 核对结果                                                                                                                                                                                           |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| B01 剪贴板清空         | 保留 P1。实际 secure storage 和 WebCrypto 重现清空后旧内容回写，并发现两个并发写入都报成功但只留一条。顺序操作对照正常。                                                                           |
| B02 剪贴板隐私         | 原结论缩小为文案与结果展示差异。旧条目留存是设置明确约定，新隐私捕获在正常调用下确实不写插件历史。另证实批准等待期间修改设置会用旧配置写入，独立排为 P1。                                          |
| B03 研究预算           | 复现，降为 P2。配置为软预算，单次完成和并行请求可以产生有限超出。现有实现缺的是跨章节预算分配，且标准报告可能跳过配置中展示的 120,000 默认值。270,004/270,005 是两套合成模型的读数，未测真实账单。 |
| B04 沙箱可用性         | 复现，降为 P2。纯 Web 的受支持声明没有携带 OS 后端条件，两个对照环境会产生诊断。库详情已有兼容提示机制，调用本身保持拒绝。                                                                         |
| B05 发布与 SRE         | 拆成两项。ABI 不匹配也出现在 clean HEAD，属于重新构建发布包的 P1。SRE 的用例失败可独立归因于过期测试夹具，排 P2 测试维护。                                                                         |
| G01 有效能力可见性     | 保留 UX 缺口。Library 已有启用门槛、诊断及运行位置提示，缺口主要在 Discover、支持状态的粒度与 Headless 判断。演示插件已明确标注，整理目录是 P3。                                                   |
| G02 剪贴板功能         | 保留能力缺口。定时捕获默认关闭，现有历史采用文本和条目数，图像读写由独立插件支持。按来源排除、时间保留、多格式与单项删除属于需求。                                                                 |
| G03 研究计划与活动记录 | 保留用户可审改大纲、限定来源、独立活动记录的缺口。Slash 已能接进度，agent 工具的阶段进度缺少普通 Host 接线。现有 trace、引用和 Artifact 仍可用。                                                   |
| G04 SRE 真实数据       | 保留为生产能力缺口。SRE Agent 明确为演示。PagerDuty 现有告警和 triage Bot 具备部分入口，具体缺口是接通授权的真实遥测及引用。                                                                       |
| G05 日历与地区         | Feishu 有轮询增量、读写、原生提醒字段和内部分发事件。缺专用重复例外集合编辑、原生推送和本机提醒调度。PagerDuty 缺 EU 直连选择，官方支持从 US 转发部分 EU 凭证，实际兼容范围仍待账号实测。          |
| G06 Prompt Templates   | 保留为插件内的复用缺口。此插件按原样插入，应用的统一 Templates 模块另有变量绑定与预览。                                                                                                            |
| G07 任务级验收         | 保留为覆盖不足。CI 已 staging 插件并有发布矩阵、E2E 和本地 eval。Web Tools 离线 eval 实测 7/7。其 `--online` 只验结构并返回 0，需要可区分的实跑状态。                                              |

### 修订后的完整问题清单

优先级依据为用户影响与证据强度。P1 优先修复有明确后果的删除、隐私、引用、核心集成和发布问题。P2 排入近期迭代。P3 属于边缘数据、文案或工具质量。

| ID  | 优先级  | 问题与影响范围                                                                                                                                                                                                               | 证据与修复验收                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A01 | P1      | **剪贴板历史读改写并发。** 并发新增都返回成功，最后只保留一条。新增与 Clear 交错时，旧历史可复活。影响有并发调用的同一插件存储。                                                                                             | 本地实际插件、secure storage 与 WebCrypto，合成 localStorage。顺序对照通过。验收并发增加与清空按确定的次序结算。 [插件写入](../../plugins/clipboard-history/src/index.ts#L124) · [secure storage 单次边界](../../lib/plugin/api/storage-api.ts#L289)                                                                                                                                                                                        |
| A02 | P1      | **工具调用跨过确认时沿用旧隐私设置。** 调用进入确认时隐私关闭，确认前打开，执行仍将新内容写入插件历史。                                                                                                                      | 实际 `invokePluginTool`、插件及加密存储，确认依赖合成。调用在执行前重新读取或拒绝已变化的隐私配置。 [调用过程](../../lib/plugin/core/invoke-plugin-tool.ts#L334) · [调用配置](../../lib/plugin/core/invoke-plugin-tool.ts#L410)                                                                                                                                                                                                             |
| A03 | P2      | **隐私文案掩盖展示与留存差异。** 列表仍含旧持久历史和新内存条目。主动运行 slash 可把截断预览放入会话。已有会话下次正常提交的持久化路径会携带系统消息，首页只走 toast。模型工具结果存在 PII gate，合成普通文本仍可通过。      | 正常隐私写入经复核不会进入插件历史。会话持久化属路径取证，未发给真实模型。验收插件历史、聊天留存及工具可见性分别说明。 [配置](../../plugins/clipboard-history/plugin.json#L45) · [卡片](../../plugins/clipboard-history/src/clipboard-history-card.tsx#L99) · [聊天入口](../../components/chat/composer.tsx#L1531)                                                                                                                          |
| A04 | P2      | **关闭自动捕获后，已开始的读取仍能写入。** 清空后，启用的轮询也可把系统剪贴板中尚未变化的一项重新捕获，该行为需要明确约定。异常大的间隔可发生计时器溢出。                                                                    | 合成延迟读取在关闭后写入，原定时器已清除。Node 与 Chrome 的计时器对照均观测到 2³¹ ms 快速执行。验收禁用与退役时 fence 在途读取，配置限制区间，评估将历史清空与系统剪贴板清空分开标示。 [轮询](../../plugins/clipboard-history/src/index.ts#L143)                                                                                                                                                                                            |
| A05 | P3      | **剪贴板计数上限和排序延迟纠正。** 下调 maxEntries 后，旧条目等到下一次非重复新增才修剪。隐私模式关闭后，工具接口可以把较早的内存项放在较新的持久项后面，slash 以此顺序截断预览。富卡片单独按时间排序。                      | 同一剪贴板探针验证两组行为。验收配置变化后可预期地应用上限，列表与预览共享时间语义。 [缓冲读取](../../plugins/clipboard-history/src/index.ts#L115) · [卡片排序](../../plugins/clipboard-history/src/clipboard-history-card.tsx#L87)                                                                                                                                                                                                         |
| A06 | P2      | **secure storage 的真实编码边界远早于配额。** 两个 80,000 和 100,000 字符的合成条目累计保存时抛 RangeError，自动轮询会记录错误并跳过。                                                                                       | 实际加密与写入复现。Chrome 147 原生编码对照 80,000 字节成功、180,000 失败，确切上限因引擎而异。验收大缓冲在配额内写入，并返回可行动的超限提示。 [编码](../../lib/plugin/api/crypto-helpers.ts#L71) · [配额](../../lib/plugin/api/storage-api.ts#L48)                                                                                                                                                                                        |
| A07 | P3      | **旧版本浏览器剪贴板密文未被当前账号清理覆盖。** 旧非账号范围键保留字节，当前账号清空和账号级 purge 后，活动历史已空。                                                                                                       | 合成旧密文和旧 owner 标记复现。提交 `ab9b551fcd` 有意移除旧读/迁移路径，范围限定于有残留旧键的升级环境。验收明确残留保留策略与共用浏览器数据清理范围。 [账号存储范围](../../lib/plugin/api/storage-api.ts#L90) · [purge](../../lib/plugin/api/storage-api.ts#L349)                                                                                                                                                                          |
| A08 | P2      | **Deep Research 报告软预算在并行章节生效过晚。** 章节独立消费并结算，标准报告无显式覆盖时使用每章 60,000 推导全局值。设置值等于 schema 默认值时也被视为未配置。                                                              | 合成 40,000 报告累计 270,005，3 个章节先启动。低用量对照正常。验收默认与显式配置一致，报告调度在启动与运行中共享预算并计入收尾。 [配置](../../plugins/deep-research/src/config.ts#L67) · [预算](../../plugins/deep-research/src/engine/deepresearch.ts#L69)                                                                                                                                                                                 |
| A09 | P1      | **研究评审读取到错位引文。** 草稿引用原始来源 2，压缩后写成 [1]，评审证据仍是原编号，使正确草稿被拒。错位也破坏评审防线。                                                                                                    | 正确引用原始 1 的对照通过。使用真实引擎和确定性评审，原始 2 的草稿被按第 1 个来源拒绝。验收评审输入与草稿输出顺序使用同一引用表。 [重编号](../../plugins/deep-research/src/engine/answer.ts#L69) · [评审调用](../../plugins/deep-research/src/engine/deepsearch.ts#L83)                                                                                                                                                                     |
| A10 | P1      | **报告汇总可带错引文或无正文。** 汇总模型改正文编号后未校验。空汇总也可生成仅 Sources 的正常结果。章节正文的全局编号与返回的局部引用数组可彼此不匹配。                                                                       | 合成两来源正常对照，以及改成两个 [2] 和空汇总，用实际引擎复现。验收来源映射、非空正文、失败回退与可持久化条件。 [正文与引用](../../plugins/deep-research/src/engine/deepresearch.ts#L124) · [汇总](../../plugins/deep-research/src/engine/deepresearch.ts#L241)                                                                                                                                                                             |
| A11 | P2      | **评审失败被标为证据已检查。** 解析失败默认接受，返回中丢失该次评审已报告的 token。                                                                                                                                          | 实际引擎上不合法评审结果变成 accepted，显示 4 个 token，合成 provider 报告累计 13。验收明确“评审不可用”，保留已知计量。 [容错](../../plugins/deep-research/src/engine/evaluate.ts#L39) · [渲染](../../plugins/deep-research/src/render.ts#L57)                                                                                                                                                                                              |
| A12 | P2      | **URL 规范化合并可区分的来源。** 路径或查询值仅大小写不同就被合并，影响候选、已访问集合和报告引用。                                                                                                                          | 合成 URL 复现，主机名大小写可正常合并。验收保留路径和非跟踪查询的语义。 [规范化](../../plugins/deep-research/src/lib/url.ts#L10) · [RFC 3986 §6.2.2.1](https://www.rfc-editor.org/rfc/rfc3986.html#section-6.2.2.1)                                                                                                                                                                                                                         |
| A13 | P2      | **研究取消的结果语义不一致。** 报告入口取消后可返回 `ok:true`、`gaveUp:true` ，且没有顶层 `aborted`。取消过程中也可继续发 weaving/done 事件。Renderer 的内置 embedding 丢失 signal，CLI 的 chat 和 embedding 也丢失 signal。 | 引擎、工具、CLI runtime 合成探针确认取消后仍可调底层传输。Composer 会丢弃取消后的响应，未观察到 UI 显示假成功。验收取消一致，单测覆盖活跃请求、结果和存储。 [报告工具](../../plugins/deep-research/src/tool.ts#L109) · [Renderer embedding](../../lib/plugin/runtime/renderer-host-runtime.ts#L246)                                                                                                                                         |
| A14 | P2      | **Agent 入口的阶段进度未接线。** Slash 路径传入 `reportProgress`，普通 renderer agent dispatch 只传上下文和 signal，仍可显示通用运行指示。                                                                                   | 源码路径。验收同一任务从 agent 调用能看到研究阶段，并可取消。 [研究工具](../../plugins/deep-research/src/tool.ts#L97) · [通用调用上下文](../../lib/plugin/core/invoke-plugin-tool.ts#L410) · [agent 分发](../../lib/plugin/bridge/agent-tool-dispatch.ts#L505)                                                                                                                                                                              |
| A15 | P2      | **打不开的网页可被计作已读。** Host 抓取失败后回退到搜索摘要；摘要进入证据列表并计作 read，用户无法判断来源覆盖。                                                                                                            | 用实际 Host 摘要整形和合成 fetch 对照。官方 Host 搜索摘要在该路径最多约 301 字符，400 字符快捷分支无法由正常 Host 命中。验收分别标记全文、摘要回退和失败。 [抓取回退](../../plugins/deep-research/src/host-tools.ts#L126) · [read 计数](../../plugins/deep-research/src/engine/read-step.ts#L47)                                                                                                                                            |
| A16 | P2      | **纯 Web 沙箱工具缺少可用性前置提示。** Registry 标 supported，诊断为空，Discover 投影没有这个 Host 条件。缺后端时工具保持拒绝。                                                                                             | 真实诊断及两个控制 manifest。验收纯 Web、配对可用和离线 Host 给出相应状态。 [沙箱声明](../../plugins/cognia-sandboxed-tools/plugin.json#L20) · [诊断](../../lib/plugin/core/runtime-compatibility.ts#L99)                                                                                                                                                                                                                                   |
| A17 | P2      | **配对客户端按 Tauri 判断 Headless 插件可用性，拒绝后仍可留下 enabled 标志。** 用 PDF 复现客户端 gate 放行，而真实 Headless manager 拒绝。持久 intent 和 Dexie enabled 已写入，运行态仍非 enabled。                          | 真实 hook 加模拟配对状态，另跑真实 manager 和 fake IndexedDB。真实配对请求的 UI 回显仍待确认。验收用目标 Host profile 判定，并将失败结果与标志、意图统一。 [客户端 gate](../../hooks/plugins/use-plugin-enable-gate.ts#L44) · [Host intent](../../lib/plugin/core/manager.ts#L1863)                                                                                                                                                         |
| A18 | P2      | **移出当前目录的内置插件记录仍会出现在 Discover。** 已有旧 `builtin://` 条目未被扫描协调，实际注册表缺包，目录仍呈现内置卡。                                                                                                 | 通过实际 manager、store、Dexie 和卡片投影构造旧包与当前包对照。未发现当前查验的 59 个候选存在相同退役记录。验收升级后退休条目不可运行且有明确状态，保留必要用户数据。 [扫描](../../lib/plugin/core/manager.ts#L3130) · [目录数据](../../hooks/plugins/use-builtin-plugin-entries.ts#L79)                                                                                                                                                    |
| A19 | P1      | **PagerDuty Broker 写入与必需的身份头冲突。** Note、Ack、Resolve、Escalate 使用 PagerDuty 账号邮箱作为 `From`，Host 通用 PII 检查在送达前拦截该头。授权成功的 Bot 写 note 也走这条调用链。                                   | staged 插件和真实 action broker 的离线对照，GET 到达模拟传输，四个写动作在批准后均为 retry_wait，写传输计数为零。验收保留 PII gate 与审批，正确分类确定性策略失败，校验写请求实际到达支持的 endpoint。 [插件头构造](../../plugins/pagerduty/src/index.ts#L218) · [Host 请求门](../../lib/integrations/action-runner.ts#L746) · [PagerDuty 官方 API schema](https://github.com/PagerDuty/api-schema/blob/main/reference/REST/openapiv3.json) |
| A20 | P1 发布 | **当前提交无法按 Host Kit pin 准备新插件产物。** 从 `git archive d861ef61c4` 的已提交输入运行守卫，单独在 styleContract 指纹不同处失败。工作树另有 SDK 和 lockfile 指纹差异。                                                | Feishu 发布矩阵 9 项共享同一个初始化失败，两个平台 release job 也调用该准备入口。局部 staged bytes 与各自 catalog 匹配。验收从干净提交构建并运行发布矩阵。 [ABI 校验](../../scripts/build/plugin-artifact-contract.mjs#L129) · [Release 入口](../../.github/workflows/release.yml#L306)                                                                                                                                                     |
| A21 | P2 验证 | **SRE 的激活测试夹具过期。** Dexie 注册被 stub 后真实 migration 拒绝，完整替换 permission-guard 又漏掉新导出。                                                                                                               | 保留其他 fixture 的隔离控制恢复这两处后面板断言通过。生产 SRE 故障尚无证据。恢复正式测试并用真实宿主验收。 [原夹具](../../lib/plugin/core/sre-agent-browser-activation.test.ts#L40)                                                                                                                                                                                                                                                         |
| A22 | P3 验证 | **`plugin:eval --online` 在只验证 schema 时退出成功。** 命令已有提示，但脚本退出码无法区分在线通过和未实际执行。                                                                                                             | Web Tools offline 7/7。相同套件的 online 命令返回 0 并提示仅结构校验。验收给 CI 明确的运行状态，并沿用现有离线验证。 [CLI](../../scripts/eval/plugin-eval.ts#L94)                                                                                                                                                                                                                                                                           |

### 功能缺口与实施顺序

| 优先级                  | 能力                                           | 本轮确认的边界                                                                                                                                                                                                                                                                                                                  |
| ----------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P2                      | **能力发现与前置恢复**（G01）                  | 沿用已有启用 gate，补到 Discover 和调用前。结合 A16–A18 处理目标 Host、权限、依赖、退役包。示例与正式能力可在目录上单独标识。 [VS Code Virtual Workspaces](https://code.visualstudio.com/api/extension-guides/virtual-workspaces)                                                                                               |
| P2                      | **剪贴板可控捕获**（G02）                      | 先做来源应用排除、按时间保留和单条删除。多格式历史依赖系统采集能力，应有桌面与纯 Web 的不同预期。 [Raycast Clipboard History](https://manual.raycast.com/clipboard-history)                                                                                                                                                     |
| P2                      | **可审阅的研究大纲和来源范围**（G03）          | 依赖 A09–A15 的可信引文与状态。围绕一条研究任务串起计划、大纲确认、范围和可回看活动。 [OpenAI Deep Research](https://help.openai.com/en/articles/10500283-deep-research-in-chatgpt)                                                                                                                                             |
| P2                      | **SRE 真实只读遥测**（G04）                    | 先验收告警到可引用遥测，再扩数据源。保留演示状态。PagerDuty 写入要先解决 A19。 [Datadog Bits Investigation](https://docs.datadoghq.com/bits_ai/bits_investigation.md)                                                                                                                                                           |
| P2（有实时/区域需求时） | **Feishu 原生推送与 PagerDuty EU 直连**（G05） | 飞书五分钟轮询与原生写入都有已验证的协议形状，仍需真实账号回读与客户端效果验收。推送用于唤醒轮询及断网补偿。PagerDuty EU 直连优先于对转发的假设。 [Feishu Calendar API](https://open.feishu.cn/document/server-docs/calendar-v4/overview) · [PagerDuty Service Regions](https://docs.pagerduty.com/get-started/service-regions) |
| P3                      | **应用模板变量与预览**（G06）                  | 用共享 Templates 模块补 Prompt Templates 的同一实际入口，并验证旧插件模板迁移。 [统一模板模块](../../lib/templates) · [Raycast Dynamic Placeholders](https://manual.raycast.com/dynamic-placeholders)                                                                                                                           |
| P2                      | **关键内置任务的发布验收**（G07）              | 沿用现有 CI、E2E、staged chunk smoke 与评估覆盖，增加权限冲突、真实 Host 兼容、模型输出质量和任务效果基线。 [VS Code 扩展测试](https://code.visualstudio.com/api/working-with-extensions/testing-extension) · [Claude Code Plugin Evals](https://code.claude.com/docs/en/plugin-evals)                                          |

排期先处理 A01、A02、A09、A10、A19、A20。剪贴板设置和数据语义、研究预算与阶段状态、Host 可用性分别形成可独立验收的后续批次。原生日历例外编辑和当地提醒调度作为独立功能需求，需要用户路径确认。

### 反例与复核记录

- 59 个常规发现候选、12 个纯 Web 声明 blocked 和 14 个移动声明 blocked 均重新枚举一致。静态声明与真实调用依赖两者均适用于审计范围。
- 排除“隐私模式会自动删除所有旧数据”“所有浏览器沙箱请求绕过隔离”“Feishu 插件所有功能在已安装包中失效”“SRE 生产面板已坏”等扩大解释。飞书 Calendar 的 HTTP 写入与 provider ACK 已有本地映射测试，未覆盖真实接收端。当前 Feishu 官方 SDK 的 freebusy endpoint 接受两种 token 类型。 [Feishu SDK](https://github.com/larksuite/oapi-sdk-go/blob/v3_main/service/calendar/v4/resource.go#L1227-L1235)
- 排除主路径里的“长摘要绕过全文抓取”，因为 Host 分发限制了摘要长度。保留真实网页失败回退的来源标识问题。RepoWiki 的 Python 环境、图表和文档保真问题仍见专项证据，例如 DOCX 表格注释锚点、XLSX 无视图时保真补全、PPTX 混合样式丢失。 [文档专项](./2026-11-18-document-parsing-export-gap-audit.md)
- 重新运行原 14 个 Jest suite，12 个 suite、1,042 个 test 通过，2 个 suite、10 个 test 失败。Feishu 为同一个 ABI 初始化错误，SRE 为夹具。SRE 独立控制复现只调整了隔离夹具。
- 新增诊断仅写入 `.cache/builtin-plugin-adversarial/`。其中 `clipboard/probe.cjs` 跑真实加密存储与插件 Host 调用，`research/probe.ts` 运行实际引擎和合成模型，`owner/jest.config.ts` 配合 `--runTestsByPath` 运行两个 owner suite，3 个 test 通过。`release/head-abi` 为已提交 ABI 输入副本。`release/pagerduty-host-boundary.test.ts` 用本地 staged 插件、真实 broker 及模拟 provider 复核，1 test 通过。
- 真实 Tauri、Capacitor、配对 Host、账户、Provider 和发布安装包验收仍待完成。本轮评估优先级按可证影响，真实发生频率暂未测量。

## 2026-12-02 双仓复核

**先恢复两个仓库之间的交付链，再扩充内置目录。** 独立仓已经可以自主测试、打 ZIP 和生产产物集合；当前 Host 的正式构建主要仍使用主仓源码。Kit 两边都写着 `8857508c28af`，但当前 Host 从已提交代码重算出的 ABI 与该 pin 有五项差异。独立仓的 CI 成功能证明生产端对旧契约可建，当前消费端的拒绝可用同一份新产物复现。 [Host 构建入口](../../scripts/build/stage-plugin-artifacts.mjs#L53) · [镜像 CI 生产入口](../../.github/actions/plugin-artifact-set/action.yml) · [独立仓 CI](https://github.com/cognia-labs/cognia-plugins/actions/runs/46104307777)

### 源码、内置和运行范围

| 口径 | 2026-12-02 核对结果 |
| --- | --- |
| 独立仓 | `cognia-labs/cognia-plugins` 本地与远端 `main` 均为 `54847f8526fa`。其 81 个源码包为 76 frontend、4 Python、1 WASM。其源码树与记录的导入点 `a1f113309df2` 逐路径一致。 |
| 当前 Host | 边界检查使用 `c9157b4f8e3c`。随后共享分支推进到 `00c8f601c9`，本轮核对的插件源码、构建、Kit 相关路径在这两个提交之间无差异。当前 Host 有 82 个源码包，多了 Agentic Delivery。独立仓和 Host 的插件树相差 106 个文件，覆盖 13 个 Web 清单目录及 RepoWiki，含测试改动。 |
| 随应用交付 | 60 个 Web 构建项和 59 个常规静态发现候选，其中多出的一项是 UI 参考夹具。桌面另带 RepoWiki 与 Laya Guard。Office Node 配套与同一 Office 插件共用 ID；其归档是另一种运行资产。 |
| 能力声明 | 60 项中 Web 为 36 supported、12 degraded、12 blocked。移动端按现有回退规则为 31 supported、14 degraded、15 blocked。Headless 只有 28 项显式声明，其余 32 项靠 Host 推导。这些数字衡量声明，配对、权限、依赖与连接还会决定具体操作能否执行。35 项声明了 `startup`，实际启动受启用意图、兼容性和运行时门控影响。 |

文件差异覆盖 Office、Documents、Presentations 的保真修复，RepoWiki 缓存、引用定位及 Prompt Center 接入，以及 Browser Tools、OCR、配置治理等。三种 Office 文档插件和 RepoWiki 能提供相当深的任务能力。目录还涵盖研究、工作流、日程、远程桌面、连接器、诊断及外观，详见上方的历史 59 项分组。Agentic Delivery 与已列入清单的 GitHub Delivery 是两个包。前者有独立打包入口，这次在独立源码与新生成内置 catalog 中均未出现。 [同步状态](https://github.com/cognia-labs/cognia-plugins/blob/54847f8526fac94d796aebb6b6d23bce42e0d268/host-sync.json) · [产品清单](../../lib/plugin/distribution/product-profile.json) · [Agentic Delivery](../../plugins/agentic-delivery/README.md) · [独立分发说明](../../docs/plans/2026-10-30-plugins-repository-extraction.md#27-p2-独立仓库建立2026-11-04)

### 当前问题与优先级

| 优先级 | 问题及影响 | 验收 |
| --- | --- | --- |
| P1 | **当前 Host 无法接入新产物。** clean Host 重算后偏离 `catalogSha256`、`sharedModulesSha256`、`styleContractSha256`、`sdkSourceSha256`、`lockfileSha256`。同一份 1,744 文件的独立产物在 Kit 对应的 `65ba82634e` 成功 stage 六个分区。Feishu Release Matrix 的 9 个 case 共享该初始化错误，运行停在准备端。 | 同一份独立发行归档、固定双仓提交和 Kit，在当前 Host 通过 stage，真实加载产物并跑 Feishu 发布矩阵。 [ABI 守卫](../../scripts/build/plugin-artifact-contract.mjs#L145) · [Feishu 矩阵](../../plugins/feishu-release-matrix.test.ts) |
| P1 | **RepoWiki 同版本挡住内置旧安装更新。** 两边 `main.py` 等内容有差异，版本同为 0.1.1。已有 0.1.1 内置包的真实 seeder 对同版本返回 `upToDate`，安装函数调用 0 次。对照升到 0.1.2，调用 1 次。Office 等同版本变更提示需要检查各自更新语义。 | 构建时检查内置安装资产的内容变更与升级版本，验证旧包升级、单独安装优先、用户退役后不重装。 [Seed 入口](../../lib/plugin/distribution/seed-bundled-plugins.ts#L137) |
| P1 | **Clipboard History 清空后旧内容可以回写，并发新增会丢条目。** 从独立仓新产出的 CJS 注册实际工具，隔离存储先捕获读取快照，再让 clear 完成，恢复新增后旧内容重现。顺序操作正常。并发两次新增都成功时最终只存一条。 | 先修串行写入与清空顺序，再覆盖捕获关闭和隐私配置切换，包括等待确认的调用。 [插件 owner](../../plugins/clipboard-history/src/index.ts#L124) |
| P1 | **Deep Research 可交付失效引用。** 实际引擎的合成汇总返回 `[999]`，最终报告保留它，来源列表没有此项。章节已经有本地到全局的编号重排。另一个合成对照中软预算为 40,000，三个在途章节推到 180,004，后续章节未启动。预算列为 P2，数字只描述合成用量。 | 评审、各章节、汇总与 Artifact 共享来源身份，对未知编号拒绝或回退到已校验章节。为并行章节分配全局剩余额度，并在取消时给出可追踪的部分结果。 [报告引擎](../../plugins/deep-research/src/engine/deepresearch.ts#L89) · [汇总入口](../../plugins/deep-research/src/engine/deepresearch.ts#L232) |
| P2 | **独立仓的绿色构建与正式发布之间还差一关。** 当前 Actions CI 上传两类 commit 命名的临时 artifact。查询 release 和远端 tags 都为空。历史唯一可见 Release workflow 里 Linux 生产成功、macOS job 被取消，对比与 Publish skipped，无法从该记录推断可复现比较结果。独立仓还登记了 40 项 Host 拥有的测试路径。 | 建立双仓兼容矩阵和外置发行包 CI。用 repo、revision、Kit、产品清单、archive digest 固定一次消费，保留上一份验证过的版本；消费端另验证发布身份。 [CI 产物](https://github.com/cognia-labs/cognia-plugins/actions/runs/46104307777) · [Release 记录](https://github.com/cognia-labs/cognia-plugins/actions/runs/41885538827) |
| P2 | **缺按任务和当前 Host 显示的有效能力。** 纯浏览器的 Sandboxed Tools 声明 supported，运行时诊断返回空数组，但 manifest 明示无 OS backend 时拒绝执行。Browser Tools 的 degraded 和沙箱的 mobile blocked 对照均产生诊断。 | Discover 和功能入口显示实际运行位置、缺失能力、可连接的 Host 与恢复动作。纯 Web、配对前后及配对掉线需要行为对照。 [沙箱声明](../../plugins/cognia-sandboxed-tools/plugin.json#L20) · [Host 诊断](../../lib/plugin/core/runtime-compatibility.ts#L14) |
| P2 | **重点任务的验证有缺口。** SRE 原浏览器测试仍因替身未创建 Dexie 注册而失败。Agentic Delivery 单测通过，manifest sweep 报 `field_undeclared:extensions`。在各插件根目录查到一份 eval 配置。Web Tools offline eval 7/7，`--online` 仅验结构并以 0 结束。 | 分别恢复 SRE 真实存储夹具、校验 Agentic Delivery 贡献与权限声明、区分 schema-only 与模型实跑结果。重点验收跑在最终归档。 [SRE fixture](../../lib/plugin/core/sre-agent-browser-activation.test.ts) · [Agentic Delivery manifest](../../plugins/agentic-delivery/plugin.json#L67) · [Eval CLI](../../scripts/eval/plugin-eval.ts#L93) |

历史 A02、A03、A04、A19 等额外现象仍在上方记录。本轮重新验证了清空与并发新增、引用与软预算、沙箱声明、ABI、SRE fixture 和 eval 退出语义。PagerDuty 的批准后写入拦截曾经由真实 broker 加离线 transport 复现，本轮只复跑插件层通过的单测。当前 Host broker 与真实 PagerDuty 读写仍待验收。

### 功能缺口与对标

| 用户任务 | 当前已有 | 适合补齐的能力与对照 |
| --- | --- | --- |
| 启用前了解哪里能跑、升级后能恢复 | 多种运行时、按事件激活、manifest 贡献点、安装来源及 ADR-0258 的替换与恢复合同 | 借鉴 VS Code 的运行位置与受限工作区提示，展示可用操作和明确原因。用冷启动测量判断哪些 `startup` 项可改为命令或视图触发。借鉴 JetBrains 的跨宿主版本验证及稳定／预览 channel，区分正式内置、实验、示例与按需安装。沿现有生命周期合同提供问题版本定位、回退和状态恢复。 [VS Code Extension Host](https://code.visualstudio.com/api/advanced-topics/extension-host) · [Virtual Workspaces](https://code.visualstudio.com/api/extension-guides/virtual-workspaces) · [JetBrains Plugin Verifier](https://plugins.jetbrains.com/docs/intellij/verifying-plugin-compatibility.html) · [JetBrains 发布渠道](https://plugins.jetbrains.com/docs/marketplace/plugin-updates.html) |
| 信任更新并按需授权 | Kit、包及资源摘要，宿主权限与经过批准的服务连接 | 发布记录补签发身份或构建证明，外置归档消费绑定预期的发布身份和摘要。参考 Chrome 对新增提示类权限重新征求同意的做法，验证权限变化在桌面、配对和旧装更新中的行为。 [GitHub Artifact Attestations](https://docs.github.com/en/actions/how-tos/secure-your-work/use-artifact-attestations/use-artifact-attestations) · [Chrome 权限变更](https://developer.chrome.com/docs/extensions/develop/concepts/permission-warnings) |
| 安全地复用剪贴板 | 文本历史、手动捕获、隐私模式、逐条复制、整体清空；另有 Clipboard Tools | 串行化和清空语义通过后，优先补来源应用排除、按时间保留和逐条删除。多格式历史依赖平台。 [Raycast Clipboard History](https://manual.raycast.com/clipboard-history) |
| 完成一份可以追溯的研究 | 搜索和分节报告、引用、导出与部分入口的进度 | 引用正确后增加可审阅和编辑的大纲、每次运行的来源允许范围、可回看活动，并记录取消和部分完成。 [ChatGPT Deep Research](https://help.openai.com/en/articles/10500283-deep-research-in-chatgpt) |
| 用告警定位真实事故 | PagerDuty 有事件与分流动作，SRE Agent 明确使用录制的演示数据 | 选一个已授权的只读遥测源接通事件、日志／指标／trace 与引用。先验收真实只读调查，再单独验收有外部副作用的流程。 [Datadog Bits Investigation](https://docs.datadoghq.com/bits_ai/bits_investigation/) |
| 日程及时同步和模板复用 | Feishu Calendar 有增量轮询、读写分权和日程操作；Prompt Templates 可以管理文本及原样插入 | 有实时需求时接飞书变更事件，并保留回补轮询。模板沿现有统一 Templates 的变量和预览能力接回常用入口，验证旧文本可迁移。 [Feishu Calendar API](https://open.feishu.cn/document/server-docs/calendar-v4/overview) · [Raycast 动态占位符](https://manual.raycast.com/dynamic-placeholders) |
| 验证插件实际改善任务 | 已有独立仓单测、Host 测试、部分产物集成与离线 eval | 用真实宿主装同一份归档，先验证文档保真、剪贴板清空和研究引用。再做插件启用／禁用成对 eval，报告结果质量、失败原因、用量和实际触发。 [VS Code Testing Extensions](https://code.visualstudio.com/api/working-with-extensions/testing-extension) · [Claude Code Plugin Evals](https://code.claude.com/docs/en/plugin-evals) |

### 验证记录

- 独立仓执行 `pnpm test --maxWorkers=4`，323 suite、3,194 test 全通过。已有 `packages-out` 使 Jest 扫描时报告重复包名，退出码为 0。独立 producer 从当前源码和既有已校验 Kit 生成 1,744 文件，其 60 项目录经 Host 的 digest 校验读取。已有的两边 warm artifact 分别来自较旧提交，排除作为本轮新产物证据。
- 对从两个 Host 提交分别归档的必要输入调用实际 `stagePluginArtifacts`，传入同一个新集合。现基线在写入回调前拒绝，六个目标分区的快照均未变。匹配 Kit 的基线成功，staging 摘要为 `8b247b04626b35b411d2d856f12ba158bc20df08f911923159fc5253f4255648`。
- Host 定向 8 suite 共 901 tests 通过、11 失败。失败是 9 个 Feishu 初始化、1 个 SRE fixture 和 1 个 Agentic Delivery manifest warning。另跑 Agentic Delivery、PagerDuty、Feishu Calendar 和 SRE runtime 5 suite，共 112 tests 通过。RepoWiki manifest 和 seed 2 suite，36 tests 通过。 `pnpm plugin:artifacts:test` 48 项通过，1 个测试文件因 ABI 守卫加载失败。
- 验证范围为 macOS、Node 26.12.1、pnpm 11.18.0、已提交输入和隔离夹具。真实 Tauri／Capacitor、配对设备、账号和实际发布安装包仍待验收。没有修改产品实现或发布资产。

## 2026-12-02 双仓对抗性审查

审查基线为 Host `5b8abe129c` 与独立仓 `54847f8526fa`。分三条只读审查线检查发布与播种、运行时生命周期、内置插件任务。主审回到实际入口核对每条链路，使用故障前后的控制组区分触发条件。表内“复现”表示运行了现有实现并观察到失败状态，“源码”表示调用链已核实，触发未经真实环境验证。

### 新增问题

| ID | 优先级与证据 | 触发、影响与边界 | 修复验收 |
| --- | --- | --- | --- |
| N01 | P1 · 复现 | **插件产物写到一半会留下混合版本。** A 已 stage，替换成 B 时在写入桌面 manifest 后注入 ENOSPC。新图标已经可见，旧桌面目录已被删，新的 main.py 缺失，桌面 catalog 和 receipt 仍属 A。同一命令报告失败。下一次正常 stage B 恢复一致。影响是共享检出中的产物可用性，实际发行包未受该探针影响。 [分区写入](../../scripts/build/stage-plugin-artifacts.mjs#L320) · [目录替换](../../scripts/build/stage-plugin-artifacts.mjs#L179) | 验证复制、换代及 receipt 写入各阶段失败后能读取完整旧版本或有明确的自动恢复状态。 |
| N02 | P1 · 复现 | **一次中断的 reader 记录能阻塞后续所有 build。** reader 直接以最终文件名写入，扫描会先无条件 JSON parse。临时目录放入空的中断记录形态后，同一产物连跑两次均以 SyntaxError 失败，清理该记录后通过。释放时不拿 writer lock，枚举到读取之间还有可预见的 ENOENT 竞态。 [读取](../../scripts/build/plugin-artifact-lease.mjs#L160) · [写入与释放](../../scripts/build/plugin-artifact-lease.mjs#L188) | 原子发布完整记录，明确识别未提交记录。验证正常活跃 reader 受保护，已终止或已释放 reader 不会让构建永久卡住。 |
| N03 | P1 · 复现 | **Release 发布失败后，同一 tag 的正常重跑无法续发。** 执行独立仓实际发布尾段，模拟创建 draft 成功、将其转正时失败。重试因已有 release 拒绝；干净状态的对照能发布。这个复现独立于上轮查到的 macOS job 被取消。 [独立仓发布步骤](https://github.com/cognia-labs/cognia-plugins/blob/54847f8526fac94d796aebb6b6d23bce42e0d268/.github/workflows/release.yml#L128) | 校验 draft 的 tag、提交和资产摘要后续发，已正式发布的 release 继续保持不可变。 |
| N04 | P2 · 复现 | **Kit 升级后保留退役工具。** 调用独立仓真实 `installKitTooling` 从双文件版本更新到单文件版本，新工具变更成功，已从新 Kit 移除的旧工具仍留在工作目录。工具逐文件复制，也存在更新中断后新旧混用的源码风险。 [独立仓 bootstrap](https://github.com/cognia-labs/cognia-plugins/blob/54847f8526fac94d796aebb6b6d23bce42e0d268/scripts/bootstrap.mjs#L23) | 依据旧、新 Kit 清单同步受管目录，禁止残留工具和部分更新通过一致性检查。 |
| N05 | P2 · 复现 | **移动编译恢复已剔除的插件块。** `mobile:prepare` 带 `--mobile`，实际编译包装器只传 `WEB_SECTIONS`，丢失过滤参数。同一份受控产物先把 mobile blocked 的 bundle 剔除，再经包装器恢复。影响移动归档大小与构建一致性，运行资格仍由 Host 诊断。 [移动准备](../../scripts/build/prepare-mobile.mjs#L16) · [编译包装器](../../scripts/build/with-plugin-artifacts.mjs#L22) | 真实 Android／iOS 构建维护相同变体，抽样验证最终产品的 Web 资源清单。 |
| N06 | P1 · 源码 | **Scheduler Tools 返回创建失败时，任务可能已持久化。** Host 写入活动任务并发创建事件，然后才 arm。驱动拒绝只清内存登记并抛错，插件对任意异常贴 `policy`，且重试没有稳定 ID。在配额允许时重试可能留下两个任务，后续启动可重新装载第一条。 [插件创建](../../plugins/cognia-scheduler-tools/src/index.ts#L299) · [保存及 arm](../../lib/scheduler/task-scheduler.ts#L2244) · [驱动失败](../../lib/scheduler/task-scheduler.ts#L3472) | 注入一次 arm 失败并重试，重启后最多有一条任务能执行，结果能区分已保存待调度、策略拒绝和完全失败。 |
| N07 | P1 · 复现 | **RepoWiki 面板重扫扩大范围并覆盖当前项目。** 初次带 `includedDirs=["core"]` 写入两文件快照，模拟重启仍是两文件；点击真实 Rescan 后，同一项目的 repo map 多了原先未包含的 README。模型和本地工作区枚举为合成，真实文件限定在临时目录。 [扫描入口](../../plugins/repowiki/main.py#L299) · [重扫入口](../../plugins/repowiki/main.py#L1491) · [覆盖项目](../../plugins/repowiki/main.py#L326) | 重启前后保留四类 include/exclude 参数，受保护范围之外的文件继续排除。 |
| N08 | P2 · 源码 | **依赖仍在用时禁用失败，却先把禁用意图写入。** 例如 GitHub Devin Bot 活跃时尝试禁用 GitHub Delivery。写入 intent 和 Dexie 标志后，才检查依赖并拒绝 teardown。界面可能报错但保留禁用意图，下一次启动对 provider 的恢复判断已变。 [依赖](../../plugins/github-devin-bot/plugin.json#L17) · [意图写入](../../lib/plugin/core/manager.ts#L1928) · [拒绝路径](../../lib/plugin/core/manager.ts#L5290) | 依赖拒绝后 runtime、intent 与 Dexie 一致，重启仍恢复拒绝前的状态。 |
| N09 | P2 · 源码及已有单测 | **无关插件重扫可以把运行中的 GitHub Delivery 标为未启用。** CLI 桥接包事件会全量 scan，GitHub Delivery 专用归一化无旧版本标记。内存发现状态成 `installed`、Dexie 写 `enabled=false`，扫描没有对应卸载。已有测试明确断言 enabled 记录被改为 installed，业务入口的活跃实例仍待实机验收。 [包事件](../../hooks/plugins/use-cli-bridge-events.ts#L83) · [内存归一化](../../lib/plugin/core/manager.ts#L3367) · [持久投影](../../lib/plugin/core/manager.ts#L3279) | 仅迁移有旧版本证明的记录。启用插件后安装无关包，运行状态与界面保持一致。 |
| N10 | P2 · 部分复现 | **在插件初始化期间锁定，解锁后可能卡在待清理状态。** dispose 先置 `teardownRequested` 再因初始化未完抛错。初始化结束只清 promise。账户仍完成锁定并清掉当前解锁 ID，同账户再解锁绕过切换账户的清理分支。隔离探针验证初始化结束后重复启动仍被拒，显式 dispose 后恢复。真实账户流程仍待验证。 [dispose](../../lib/plugin/core/manager.ts#L953) · [锁定](../../stores/account/account-store.ts#L2084) · [解锁](../../stores/account/account-store.ts#L518) | 调慢插件初始化并执行锁定、同账户解锁。在保持隔离的前提下自动清理旧 manager，再正常恢复插件。 |
| N11 | P2 · 复现 | **GitHub Delivery 将仓库分页故障吞成空列表，PAT 旁路可变成 TypeError。** App 第 2 页先返回 503，随后不带分页参数的请求成功，最终却从旧 503 结果读出空列表。PAT 路径在 `/user/repos` 失败时请求 `/user` 成功，然后对旧错误对象调用 filter。直接成功的第 2 页对照返回正常仓库。 [分页请求](../../plugins/github-delivery/src/index.ts#L172) · [列表组装](../../plugins/github-delivery/src/index.ts#L251) | 保留失败的具体 HTTP 原因；若有重试，使用同一分页请求和成功响应。 |
| N12 | P2 · 复现 | **Scheduler Tools 一次性任务接受时区，却按 Host 本地时间解读不带 offset 的 runAt。** UTC Host 上，上海 `2026-12-03T09:00:00` 被存成 09:00Z。加 +08:00 的对照为 01:00Z，相差 8 小时。下游使用已解析的 Date。 [工具解析](../../plugins/cognia-scheduler-tools/src/index.ts#L191) · [Host 排期](../../lib/scheduler/task-scheduler.ts#L5502) | 要求明确偏移或按给定 IANA 时区解析，覆盖不同 Host 时区及夏令时重复、缺失时间。 |
| N13 | P2 · 源码 | **Feishu 的通配日历发现失败会跳过同账户的显式订阅。** 例如同时订阅全账户和已知日历，listCalendars 暂时失败后 continue 直接越过该账户的事件同步。合并同一日历的手动同步和轮询时，后到调用还复用第一个调用的取消语义。 [并发合并](../../plugins/feishu-calendar/src/sync.ts#L357) · [发现与同步](../../plugins/feishu-calendar/src/sync.ts#L379) | 发现失败时显式日历仍能同步并报告部分失败。共享一次传输，每个调用可以独立退出，生命周期停用仍取消传输。 |
| N14 | P2 · 源码 | **Office 的 XLSX 导入、导出在超时或取消后仍可能产生后续动作。** Host 提供的 signal 未传给导入、导出。工作超时返回后，晚完成的导入可创建 Artifact，晚完成的导出可触发保存。已经弹出的系统对话框是否可撤回未验证。 [工具包装](../../plugins/cognia-office/src/tools.ts#L88) · [导入](../../plugins/cognia-office/src/runtime.ts#L113) · [导出](../../plugins/cognia-office/src/runtime.ts#L255) · [超时边界](../../lib/plugin/resilience/run-resilient.ts#L112) | 在读取／生成完成与创建／保存之间取消，旧工作无后续提交，重试只产生一个结果。 |
| N15 | P2 · 源码 | **Prompt Templates 可在目标输入框卸载后报告成功。** slash 和面板在 append 返回后立即提示成功。Host 异步 dispatch 后忽略 claimed 结果；目标会话没有挂载 composer 时返回 false，文本也没有排队。 [Slash 入口](../../plugins/prompt-templates/src/index.ts#L108) · [面板](../../plugins/prompt-templates/src/templates-panel.tsx#L67) · [Host append](../../lib/plugin/api/chat-api.ts#L156) · [是否已接收](../../lib/chat/composer-append.ts#L69) | 切换会话或卸载 composer 后，原会话草稿确实收到一次模板，或明确告诉用户插入失败。 |
| N16 | P2 · 复现 | **Web Tools 无法说明哪些已抓取网页真正进入研究输入。** 四个成功页面各返回 20,000 字符时，`fetched` 列四项，60,000 字符截断后的模型输入只有前三个标题，第三个正文已部分截断，第四个完全省略。后续模型仍可自行请求该网址，当前结果没有报告首轮证据覆盖。 [研究语料截断](../../plugins/web-tools/src/index.ts#L351) · [结果字段](../../plugins/web-tools/src/index.ts#L429) | 分别说明已抓取、已供应、正文截断与未进入模型的页面，并给出最终引用来源。 |
| N17 | P2 · 源码 | **正常并行的源码构建仍有可变产物窗口。** production lock 只覆盖 producer 写共享目录，消费者在释放该锁后才读取集合。下一轮 producer 会先移除同一目录的 manifest，因而前一轮可能因缺少 manifest 或数据变化拒绝。已有 writer lease 串行化的是后续 staging。 [选择和读取](../../scripts/build/stage-plugin-artifacts.mjs#L53) · [producer manifest](../../scripts/plugin/artifacts/produce.mjs#L115) · [消费](../../scripts/build/stage-plugin-artifacts.mjs#L273) | 交接时选择不可变产物，在两个并行 build 的受控阶段切换中各自消费完整集合。 |
| N18 | P1 · 复现 | **单独重启 Headless 插件运行时可报告 running，但没有可用 manager。** stop 清除 manager，start 仍从 `ensurePluginRuntime` 取上一轮成功的进程级缓存。实际 headless bootstrap 和 adapter 的空库对照中，首次启动有 manager，重启返回 running，初始化总计只运行一次且此时 manager 已不存在。有原生插件的逐项协调错误会被捕获。整进程重启会重新初始化模块缓存。 [适配器](../../cli/src/serve/plugin-runtime-adapter.ts#L146) · [成功缓存](../../cli/src/plugin/plugin-runtime.ts#L437) · [重启状态](../../lib/headless/bootstrap.ts#L177) | 普通启动和仅重启 plugin-runtime 都能取得新的 manager，已启用插件和已注册工具恢复后才进入 running。 |

### 排期与边界

1. 先补发布和异常恢复。设备验收前修复部分 stage、卡死 reader 与 draft 续发，同时修复 Headless 单运行时重启。ABI 修复仍是当前发行入口的前置条件。
2. 再处理会改变持久状态或处理范围的问题。优先去重 Scheduler 创建，保留 RepoWiki 扫描范围，确保禁用拒绝不改变下次启动，并补上 Office 的最终提交取消检查。
3. 将剩余问题放进相应任务的验收场景。包括分页错误、移动产物过滤、插件重扫、显式日历同步和引用输入覆盖。

独立代码核对覆盖同一 Host 提交下的关键路径。三个 staging 故障探针、三个插件 CJS 探针、两个独立仓本地探针及一个 RepoWiki 探针使用临时目录或模拟依赖。六个定向 Jest suite 共 157 项通过。两个额外的 Host 生命周期 Jest 探针也通过。18 项新增问题中，10 项复现、1 项复现底层状态、7 项为源码或既有测试证据。本轮未在真实 Tauri、Capacitor、配对 Host、发行安装包或外部服务上执行。
