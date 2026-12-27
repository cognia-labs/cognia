# Evidence ledger: daemon lifecycle gap audit

- Status: verifying
- Lane: deep
- Created: 2026-12-23
- Updated: 2026-12-23
- Related: [ADR-0224](../content/docs/en/adr/0224-an-always-on-host-is-a-peer-the-user-brings.md), [ADR-0128](../content/docs/en/adr/0128-scheduler-host-neutral.md), [login](2026-10-26-autostart-reliability.md), [scheduling](2026-10-22-scheduled-task-implementation-audit.md), [service agent support](2026-12-11-system-service-agent-support-audit.md)

## Original request

> 帮我复查现在的Daemon相关的内容的缺口，看看差什么功能，性能是否存在卡点，或者存在什么问题，并且对照业内的优秀实践，充分学习，注意不要防御性编程，之前的实现可能都是有问题的，然后扫描第一次之后用subagent做一次对抗性审查，然后列出为完整的问题列表

## Knowledge

| ID  | Statement                                                                             | State       | Basis                                                                                                                | Depends on |
| --- | ------------------------------------------------------------------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------- | ---------- |
| G1  | 复查常驻进程、缺口与开销，首次扫描后独立反证并对标实践。                              | Agreed      | 2026-12-23 用户请求                                                                                                  | -          |
| C1  | 限定为检查和隔离验证，避免补丁式防御和真实账户操作。                                  | Observed    | 2026-12-23 用户要求问题列表，当前为共享工作树                                                                        | G1         |
| O1  | Worker、Host、桌面时钟及 Hermes 各有进程或定时器所有者。                              | Observed    | 2026-12-23 dev 12e5833fe8 工作树，cli/src/worker、crates/cognia-server、crates/cognia-scheduling、packages/agent-acp | -          |
| H1  | 父进程预写子 PID 导致后台子进程将自身判为已运行。                                     | Verified    | 2026-12-23 daemon.ts 164–188, 249–262，V1 三次独立 profile 对照                                                      | O1         |
| H2  | 三个后台实例因缺少设备配置而退出。                                                    | Invalidated | 2026-12-23 V1 只有前台到达配置读取，后台在检查自身 PID 时退出                                                        | O1         |
| O2  | 不响应 TERM 的测试进程仍在运行，CLI 约 1285 ms 返回 0 且无 JSON。                     | Verified    | 2026-12-23 V1 stop.log                                                                                               | O1         |
| O3  | 固定取 20 行，1 到 64 MiB 日志的峰值 RSS 中位差 138.62 MiB，耗时差 55 ms 未超噪声界。 | Verified    | 2026-12-23 V2 perf.log                                                                                               | O1         |
| O4  | UTC 分钟工作流按 skip 补算 1 和 1440 个时隙分别为 0.701 和 54.296 ms，后者报告 1000。 | Verified    | 2026-12-23 V2 cronperf.log，V6                                                                                       | O1         |
| O5  | 三位独立审查使用同模型。用户选择保留三位结果并跳过跨模型。                            | Observed    | 2026-12-23 用户回复与 V4                                                                                             | G1         |
| O6  | 审计时 HEAD 前移至 95028f0170，提交变动与清单 99 个引用文件无交集。                   | Verified    | 2026-12-23 git diff --name-only，cited-paths.txt                                                                     | O1         |

## Problem frame

G1 关注可运行性、可观测性、恢复和资源成本。按 C1 测试本机隔离样本。第三方 daemon 实现、部署变更及修复不在本轮范围内。

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                      |
| ------------ | ------ | ------------------------------------------------ |
| scale        | high   | Node CLI、Rust 服务、Tauri 时钟、前端与独立 Host |
| technical    | medium | 现有服务监督、事件桥与进程生命周期               |
| coupling     | high   | OS 注册、工作区、调度存储与进程信号              |
| requirement  | medium | 明确审计，平台扩展另作产品选择                   |
| verification | high   | 本地可跑 CLI 和单测，多系统重启需要隔离实例      |
| risk         | high   | 错停、漏跑或重复执行                             |

## Risks

| ID  | Risk (impact)    | Severity | Source                 | Claim                        | Refuted by                           |
| --- | ---------------- | -------- | ---------------------- | ---------------------------- | ------------------------------------ |
| R1  | 后台不可用或误停 | high     | lens:STPA, ADR-0224    | 有唯一所有者且启停结果可信   | 自拒、退出前未确认、PID 与所有权不符 |
| R2  | 积压或资源失控   | medium   | lens:FMEA              | 读取尾部与重连成本可控       | 成本随全量增长或持续高频重试         |
| R3  | 漏跑或停机未完成 | high     | ADR-0128, ADR-0224     | 状态、事件交付和接管语义一致 | 丢失时钟、虚假就绪或停机             |
| R4  | 误报与旧结论复用 | medium   | catalog, prior ledgers | 清单可复核且标出局限         | 反例、已修复、缺可达调用方           |

## Verification obligations

| ID  | Risk       | Method                                     | Independence   | Evidence                                                          | Coverage                                                                 | Status  |
| --- | ---------- | ------------------------------------------ | -------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------ | ------- |
| V1  | R1         | 前后台对照及隔离停机                       | tool           | smoke2.log、profile.log、stop.log，W01–W02、W07、W16              | 本机 Node JS-only，3 个 profile 与 1 个测试子进程，启动和停止断言失败    | failed  |
| V2  | R2         | 改变日志规模和补算时隙，预热后各 10 次交错 | tool           | plan.txt、perf.log、cronperf.log                                  | 本机 M4 Pro 热缓存，固定输出守卫，测量完成，不表示性能达标               | passed  |
| V3  | R1, R3     | 聚焦 Jest 与 Rust                          | tool           | fulljest、extrajest、termjest、rust、extrarust、terminal 六份日志 | Jest 39 套 773 条，Rust 395 条通过，真实 launchd 一条忽略                | passed  |
| V4  | R4         | 首扫后独立反证、主管语义与反例复核         | fresh-reviewer | 独立 worker、host、timing 复核，按下列编号重查源码和探针          | 复核完成，未把条件性结果提升为线上实证                                   | passed  |
| V5  | R1, R3     | 多平台登录、真实升级、休眠与对端派单       | real-env       | 无可复位的多平台环境与已配对测试端，未改动用户登录服务            | 测试替身不证明实机有效                                                   | blocked |
| V6  | R1, R2, R3 | RPC、重连、调度、Hermes 探针与原生 helper  | tool           | confirm.log、retry.log、reconnect.txt                             | 12 条行为预期失败，2 条现状断言命中，helper 验证新会话不可见与未交付隔离 | failed  |

## Decisions

| ID  | Date       | Decision                                                                                                                                         | Action    | Based on               | Reversal trigger                       |
| --- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | --------- | ---------------------- | -------------------------------------- |
| D1  | 2026-12-23 | 按运行所有者划分本次跨领域审计，关联先前局部台账，采用隔离进程和可重复实验。                                                                     | diagnose  | O1, G1, C1             | 出现其他主入口或不同运行所有者         |
| D2  | 2026-12-23 | 区分实测、隔离探针、静态差异与条件风险，建议单列。保留主管、时隙与租约等现有边界。                                                               | diagnose  | H1, O2, O3, O4, O5, O6 | 支持平台、真实发布包或现场证据推翻结论 |
| D3  | 2026-12-23 | 69 项全部修复，另做 F01–F04。命名 profile 是独立设备；工作流迟到超过两分钟的时隙按漏跑策略处理；macOS 停止时间与 Linux 一致为 360 秒。F05 不做。 | implement | V1, V6                 | 实机验证推翻结论                       |

## Residual risks

| ID  | Residual                                     | From       | Why still open         | Next action                                                                              | Status |
| --- | -------------------------------------------- | ---------- | ---------------------- | ---------------------------------------------------------------------------------------- | ------ |
| X1  | 后台自拒、停止误报及所有权交接仍有缺陷       | V1         | 本轮只审查             | 真实 CLI 包对接假 Host：并发启动只留一个，暂停、恢复、重启、停止均确认，停止后无残留进程 | closed |
| X2  | 实机启动、回滚和重连交付仍需端到端验证       | V5         | 多系统与真实接入未覆盖 | 在可复位环境中按 F05 验证                                                                | open   |
| X3  | 计时、恢复、资源增长与会话交接仍待修复与复测 | V6, R2, R3 | 探针仅覆盖局部边界     | 每项都有回归测试，提交 5d559a783e 至 cf82da8fe3                                          | closed |

## Outcome

| ID  | Signal                               | How / when measured                     | Result                                                                                                                    | Status |
| --- | ------------------------------------ | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------ |
| M1  | 可定位、可复核、区分实测和推断的清单 | 2026-12-23 二次复核                     | 69 项问题与风险，5 项独立建议，交付 Markdown、可筛选清单、CSV 和复现记录。仅表示审计交付。                                | met    |
| M2  | 修复后的行为由回归测试固定           | 2026-12-23，聚焦 Jest 与相关 crate 测试 | 66 个 Jest 套件中 64 个通过，另 2 个套件各有 1 条在修复前就失败；systemd、launchd、schtasks 与真实 Host 派单未实测，见 X2 | met    |

## 审查索引

本地验证目录为 `.cache/daemon-audit-01a2a0cb`。交付目录以本轮会话 `01a2a0cb-c232-7ca1-a8fd-8d373840c50d` 标识，含 `report.md`、`index.html`、`findings.csv` 和 `evidence/`。未修改产品逻辑。实测限于所述边界，探针使用隔离依赖，静态表示当前源码可判定，风险需附加条件。建议不计入问题数。

| 领域                                  | 数量 |  P0 |  P1 |  P2 | 实测 | 探针 | 静态 | 风险 |
| ------------------------------------- | ---: | --: | --: | --: | ---: | ---: | ---: | ---: |
| W · Worker 启停、服务、发行与运维     |   19 |   1 |  10 |   8 |    5 |    0 |    8 |    6 |
| R · 连接恢复、RPC 与工作区            |   11 |   0 |   7 |   4 |    2 |    4 |    1 |    4 |
| H · Host 进程、更新与安装             |   18 |   0 |   8 |  10 |    0 |    0 |    8 |   10 |
| T · 应用调度与工作流时钟              |   13 |   0 |   8 |   5 |    1 |    8 |    2 |    2 |
| D · 桌面托管、Hermes 与 Terminal Host |    8 |   0 |   1 |   7 |    0 |    1 |    3 |    4 |
| 合计                                  |   69 |   1 |  34 |  34 |    8 |   13 |   22 |   26 |

| 编号 | 级别 | 依据 | 现象                                               | 首个定位                                                                          |
| ---- | ---- | ---- | -------------------------------------------------- | --------------------------------------------------------------------------------- |
| W01  | P0   | 实测 | 后台启动把自己当成已有实例                         | `cli/src/worker/daemon.ts:164,236,251`                                            |
| W02  | P1   | 实测 | 停止命令提前成功                                   | `cli/src/worker/daemon.ts:94,295,306`                                             |
| W03  | P1   | 风险 | 进程身份无法由 PID 单独证明                        | `cli/src/worker/daemon-state.ts:87,105,148`                                       |
| W04  | P1   | 风险 | 并发启动和旧实例清理互相覆盖                       | `cli/src/worker/daemon-state.ts:105,127,140,148`                                  |
| W05  | P1   | 静态 | 后台与服务启动遗失连接参数                         | `cli/src/cli/worker-command.ts:166,201,258`                                       |
| W06  | P1   | 静态 | profile 隔离了进程文件，默认仍共用设备和绑定       | `cli/src/worker/daemon-state.ts:17,76`                                            |
| W07  | P1   | 实测 | 缺值的 --profile 指向 default                      | `cli/src/cli/args.ts:192,222,234`                                                 |
| W08  | P1   | 静态 | daemon stop 不能持续停止被托管的 Worker            | `cli/src/worker/daemon.ts:295`                                                    |
| W09  | P1   | 静态 | Windows 与 XDG 卸载未结束运行实例                  | `cli/src/worker/daemon-service.ts:211,296,343,366`                                |
| W10  | P2   | 风险 | 服务替换失败时会丢失旧启动路径                     | `cli/src/worker/daemon-service.ts:257,280,377,389`                                |
| W11  | P1   | 静态 | 版本变化可让手动 Worker 主动下线                   | `cli/src/worker/daemon.ts:193,202,212`                                            |
| W12  | P2   | 风险 | 版本比较可能读错安装包                             | `cli/src/worker/version-drift.ts:24,41,65`                                        |
| W13  | P1   | 风险 | npm 构建没有跨平台选择原生 helper                  | `.github/workflows/release.yml:792,826,833`                                       |
| W14  | P2   | 风险 | 独立可执行文件可能按脚本模式重启                   | `cli/src/worker/daemon.ts:102,236`                                                |
| W15  | P2   | 静态 | 一次性登记先消费，后确认能写本机                   | `cli/src/worker/worker-connect.ts:86,98`                                          |
| W16  | P2   | 实测 | 日志命令看不到启动失败                             | `cli/src/worker/daemon.ts:234,336`                                                |
| W17  | P2   | 实测 | 只取 20 行仍把整份日志读入内存                     | `cli/src/worker/daemon.ts:336,345`                                                |
| W18  | P2   | 静态 | 8 MiB 轮转仅在后台启动前触发                       | `cli/src/worker/daemon.ts:39,136,229,232`                                         |
| W19  | P2   | 静态 | GC 扫描位置与原生工作区脱节                        | `cli/src/cli/worker-command.ts:55,245`                                            |
| R01  | P1   | 实测 | 重连等待可能提前结束进程，已完成等待仍订阅取消     | `cli/src/runtime/reconnect-delay.ts:9,25`                                         |
| R02  | P1   | 探针 | 临时拒绝被判定为永久失败                           | `cli/src/worker/worker-connect.ts:287,302`                                        |
| R03  | P1   | 风险 | 取连接票据时缺少有效取消和截止时间                 | `cli/src/worker/worker-connect.ts:150,159,455`                                    |
| R04  | P2   | 探针 | 短连接连续正常关闭时退避反复归零                   | `cli/src/worker/worker-connect.ts:123,136`                                        |
| R05  | P2   | 探针 | 重连沿用最初的工作区清单                           | `cli/src/worker/worker-connect.ts:112,119,160,172,195`                            |
| R06  | P1   | 探针 | Brain 重启后 Worker 可能有心跳却接不了单           | `crates/cognia-companion/src/ws_bridge.rs:682,700`                                |
| R07  | P1   | 实测 | 同一任务换会话重试后找不到刚创建的工作区           | `lib/squads/teammate/dispatch-teammate.ts:2187,2250,2330,2453`                    |
| R08  | P1   | 风险 | 创建超时后远端仍可完成并占用工作区                 | `lib/squads/workers/worker-rpc-pool.ts:124,256`                                   |
| R09  | P2   | 静态 | 会话建立成本随历史存量增长                         | `cli/src/agent/rpc/runtime-service.ts:1944,2152`                                  |
| R10  | P2   | 风险 | 关闭会话后执行器订阅可能留到连接结束               | `cli/src/agent/rpc/runtime-service.ts:430,461,2287,2508,2541`                     |
| R11  | P1   | 风险 | 失败派单可能耗尽客户端会话配额                     | `lib/squads/workers/worker-rpc-pool.ts:262,480,498,515`                           |
| H01  | P1   | 风险 | 原生更新在启动早期失败时可能永远进不了回滚         | `crates/cognia-host-service/src/install_home.rs:590,609,635,647`                  |
| H02  | P1   | 静态 | Compose 把必需运行时异常解读成 Brain 离线          | `crates/cognia-server/src/brain.rs:471,682`                                       |
| H03  | P1   | 静态 | 基础 Compose 可能提前强制结束正在排空的服务        | `deploy/compose/docker-compose.yml:343`                                           |
| H04  | P2   | 静态 | 关闭自动更新后仍可能每秒唤醒                       | `crates/cognia-companion/src/host_update/updater.rs:60,474,594,1248,1283`         |
| H05  | P2   | 静态 | 待确认更新记录无法读取时被当成稳定版本             | `crates/cognia-host-service/src/install_home.rs:551,604,754`                      |
| H06  | P1   | 风险 | 排队等待空闲的原生候选可能在暂停发布后安装         | `docs/content/docs/en/adr/0224-an-always-on-host-is-a-peer-the-user-brings.md:81` |
| H07  | P1   | 风险 | 切换更新频道后旧检查结果仍能写回                   | `crates/cognia-companion/src/host_update/updater.rs:619,696,715,744,1257`         |
| H08  | P2   | 风险 | Compose 用户确认的制品和代理最终选择可能不同       | `hooks/remote-host/use-host-update.ts:171`                                        |
| H09  | P1   | 风险 | systemd 启动限流可能挡住刚回滚的旧版本             | `crates/cognia-host-service/src/lib.rs:73,545,592`                                |
| H10  | P2   | 静态 | 远端程序存在却不能报告状态时修复入口消失           | `crates/cognia-host-installer/src/session.rs:391,579,683`                         |
| H11  | P2   | 风险 | 采用新安装目录后部分早期错误未回滚                 | `crates/cognia-host-service/src/server.rs:600,614`                                |
| H12  | P2   | 风险 | 更新偏好读取失败可重置用户选择                     | `crates/cognia-companion/src/host_update/settings.rs:45,70,98,135`                |
| H13  | P1   | 风险 | 向 Brain 写入受阻时心跳与替换通知同时停摆          | `crates/cognia-companion/src/ws_bridge.rs:1279,1323`                              |
| H14  | P1   | 风险 | 个人 Brain 就绪后卡死可能持续被复用                | `crates/cognia-companion/src/ws_bridge.rs:1325`                                   |
| H15  | P2   | 风险 | Brain 的两秒退出窗口可能截断最后的持久化           | `crates/cognia-server/src/brain.rs:1283`                                          |
| H16  | P2   | 静态 | 已知的 Brain 停放原因在安装等待中丢失              | `crates/cognia-companion/src/healthz.rs:129`                                      |
| H17  | P2   | 静态 | 服务管理器查询失败被显示成未运行                   | `crates/cognia-host-service/src/lib.rs:898,1294,1244`                             |
| H18  | P2   | 静态 | 远端安装器可能早于主管结束等待                     | `crates/cognia-host-installer/src/session.rs:365,918,1154`                        |
| T01  | P1   | 探针 | 周期扫描可把抖动等待中的任务提前判为漏跑           | `lib/scheduler/trigger-normalizer.ts:125,162`                                     |
| T02  | P1   | 探针 | 仅排除一天就可能让分钟任务失去下一次触发           | `lib/scheduler/runtime-policy.ts:427`                                             |
| T03  | P1   | 探针 | 仅错过一个周期时开机仍执行已过期时隙               | `packages/plugin-contract/src/types/scheduler/index.ts:280,1105`                  |
| T04  | P1   | 探针 | 暂停后仍可通过待放行的补跑或旧实时事件派发         | `lib/workflow/runtime/trigger-pauses.ts:59`                                       |
| T05  | P1   | 探针 | 实时事件能提前释放被启动恢复策略暂扣的历史任务     | `lib/workflow/runtime/cron-catchup.ts:364,553,584`                                |
| T06  | P1   | 探针 | 上一轮尚未确认时下一次准点触发被当作漏跑跳过       | `lib/workflow/runtime/trigger-bridge.ts:107,153`                                  |
| T07  | P1   | 风险 | 新发布注册失败时旧时间可能触发新工作流             | `lib/workflow/publish/publish-workflow.ts:48,68`                                  |
| T08  | P1   | 静态 | 工作流事件监听安装失败也能返回成功形态             | `lib/workflow/runtime/tauri-bridge.ts:255,272`                                    |
| T09  | P2   | 静态 | 无原生执行端的纯 Web 路径可能显示已注册            | `lib/workflow/runtime/tauri-bridge.ts:59,78,133`                                  |
| T10  | P2   | 探针 | 六段 cron 能通过运行时校验却过不了参数模式         | `docs/content/docs/en/adr/0079-scheduler-extension-contract.md:34`                |
| T11  | P2   | 探针 | 工作流列表和实际调度给出不同的下次日期             | `lib/scheduler/sources/workflow-source.ts:424,447`                                |
| T12  | P2   | 实测 | 长间隔恢复逐个枚举，且漏跑计数静默封顶             | `crates/cognia-scheduling/src/workflow/triggers/cron_daemon.rs:214,245`           |
| T13  | P2   | 风险 | 启动补跑串行等待本地长工作流                       | `lib/workflow/runtime/cron-catchup.ts:421`                                        |
| D01  | P2   | 探针 | Hermes 启动超时不是完整截止时间                    | `packages/agent-acp/src/hermes-daemon.ts:122,164,182,207,243`                     |
| D02  | P2   | 风险 | 桌面状态可能在调度器未报告时先显示托管中           | `hooks/platform/use-hosting-state.ts:36,79,91`                                    |
| D03  | P2   | 风险 | 阻止休眠的实际状态变化不一定反映到界面             | `src-tauri/src/window_behavior.rs:315,363`                                        |
| D04  | P2   | 静态 | 远程终端登录启动开关只改了设置文件                 | `components/settings/terminal/terminal-card.tsx:355,1167,1172`                    |
| D05  | P1   | 风险 | macOS 调整普通终端设置可能打断存活的托管会话       | `components/settings/terminal/terminal-card.tsx:342,1173,1203`                    |
| D06  | P2   | 静态 | 终端状态查询未能准确表达是否在运行                 | `components/settings/terminal/terminal-card.tsx:294`                              |
| D07  | P2   | 风险 | 终端登录服务可能重复注册或错误报告已关闭           | `crates/cognia-terminal/src/terminal_host_service.rs:342,381,406,421`             |
| D08  | P2   | 静态 | 按需启动的 Terminal Host 日志只在下一次启动时轮转  | `crates/cognia-terminal/src/terminal_host_service.rs:176,187,193`                 |
| F01  | 建议 | 功能 | 让操作者判断 Worker 何时能接单                     | `cli/src/worker/daemon-state.ts:35`                                               |
| F02  | 建议 | 功能 | 提供保留自启动配置的暂停、排空和重启               | `cli/src/cli/worker-command.ts:258,266`                                           |
| F03  | 建议 | 功能 | 把断线、慢启动和失败升级串成一次可诊断的过程       | `cli/src/worker/worker-connect.ts:132`                                            |
| F04  | 建议 | 功能 | 让用户看清桌面托管、系统服务和远端 Host 的覆盖时间 | `lib/platform/hosting.ts:75,85`                                                   |
| F05  | 建议 | 验收 | 把实际发行物的生命周期验收纳入发布流程             | `cli/src/worker/daemon.test.ts:33,68`                                             |
