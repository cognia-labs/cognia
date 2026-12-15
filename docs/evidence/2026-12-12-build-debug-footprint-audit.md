# Cognia 构建、调试与资源占用复查

- Status: verifying
- Lane: deep
- Created: 2026-12-12
- Updated: 2026-12-12
- Related: [ADR-0067](../content/docs/en/adr/0067-src-tauri-crate-decomposition-and-build-speed.md) · [ADR-0068](../content/docs/en/adr/0068-frontend-package-extraction-and-compile-speed.md) · [ADR-0035](../content/docs/en/adr/0035-rust-performance-dashboard.md) · [前端加载历史审计](2026-12-01-frontend-loading-and-bundle-audit.md)

## 2026-12-12 修复复核

首轮结论和原始复现数据保留在下文。本节记录修复后的结果。用户确认 full 继续支持完整离线功能，第三方运行时和自有应用分项设限，保留整包大小报告。审查与修复之间工作树持续变动，测试末期 HEAD 为 `7c30ad1dd4`，以下隔离样本取自本机工作区，不能用于声明该提交的正式发布成绩。

### 交付和性能实测

| 指标                    | 结果                                                                                                                                    | 边界                                                                                                                                                    |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| macOS arm64 CLI full    | 271,598,562 B 压缩，713,376,872 B 展开                                                                                                  | Bun 1.4.0、真实编译的三个 release helpers、四种语法、Claude 0.3.336、ad hoc 签名。包含离线 Claude                                                       |
| macOS arm64 CLI slim    | 89,862,719 B 压缩，303,375,412 B 展开，减少 66.91%                                                                                      | 依赖外部 Claude，实际验证了外部可用及缺失两条路径                                                                                                       |
| 预算                    | 应用含内嵌 Bun 219,438,170 B，独立公共运行时 83,937,374 B，Claude 410,001,328 B。两种归档的首个完整样本分别 271,598,775 和 89,862,522 B | 各项延续 1% 余量，slim 必须没有 Claude，两包一起时还需至少节省 65%。分项按签后展开字节，归档按实际压缩字节，避免把独立压缩误算为整包                    |
| 原生桥依赖              | 2,901 → 19 个文件，113,222,724 → 26,562,677 B，减少 76.5%                                                                               | Darwin arm64，含本机 rg，保留依赖许可与摘要                                                                                                             |
| Hermes Probe 解析加许可 | 新旧实现同口径五轮预热中位 1,300.6 → 2.9 ms。Codebuff 新版 26.3 ms                                                                      | Bun 路径。Codebuff 离线夹具 174 ms 到 ready。Hermes 的两条路径验证了缺配置和缺输入时的预期退出，未接外部服务                                            |
| CLI 版本查询            | 单次配对 1,424 → 1,143 ms，采样峰值 RSS 649,641,984 → 552,108,032 B                                                                     | 每 100 ms 采样，各漏 1 次。仍有可执行文件加载成本，不能代表常规对话或桌面启动                                                                           |
| Webpack 清理            | 同机 3,000 文件，旧前台耗时 249.1 / 296.1 / 294.7 ms，新前台 15.1 / 1.56 / 1.39 ms                                                      | 三轮临时目录与真实 Next 递归删除函数。新后台清理计入后约 197 / 163 / 162 ms，未复现历史 93 秒设备现场                                                   |
| Cargo / dsh             | 三个 release helpers 隔离首次 92 s、复跑 Cargo 1.69 s。dsh 两个并行构建分别 23.7 / 23.2 s，再运行 504 ms，三个目标文件 mtime 均相同     | 单独 Cargo 目标和下载缓存副本。两次 dsh 冷请求共享一次编译。未跑完整桌面链接                                                                            |
| 资源盘点                | 扫描 160,881 个文件，按路径 50,101,623,905 B，硬链接去重 44,651,655,914 B，分配块 44,932,583,424 B                                      | 仅工具列出的范围。Cargo debug incremental 23,985,077,148 B，插件待人工核对 623,490,328 B。未删除用户缓存。仅清理本轮五个隔离目录，保留日志、计时与 JSON |

### 按编号验收

“已验”指下表列出的范围。“待实机”表示已改实现并有局部证据，完整环境验收待做。“部分”表示仍缺样本或能力。所有脚本入口和计量口径见 [CI_CD.md](../development/CI_CD.md#build-targets-and-local-measurements)。

| ID  | 结论   | 依据和处理                                                                                                                                 | 测试或剩余验证                                                                                         |
| --- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| F01 | 已验   | Host 和 Bun 在独立目录签内部 rg 后嵌入对应摘要。保持已锁定原始输入和运行时校验                                                             | 真实 ad hoc 签名、四桥解析、启动及篡改拒绝。Developer ID 和公证待验                                    |
| F02 | 已验   | 按用户选择重建分项和压缩总量基线，单包也独立执行。额外修复了 Bun 启动时加载 Node 专有 registerHooks 的崩溃，版本查询跳过数据库和宿主初始化 | 两种完整本地包均通过仓库 CLI smoke。原装二进制在修复前均无法打印版本。首次缺语法输入的样本已排除       |
| F03 | 待实机 | Intel 作业切到 macos-15-intel，ARM 保持原生 runner                                                                                         | 矩阵契约通过，待两种 CPU 发布                                                                          |
| F04 | 待实机 | VS Code 生产调试复用 Tauri 正式准备链，包含 sidecar 和 frontend-dist                                                                       | 编辑器命令夹具通过，待 LLDB 空目录及旧导出实测                                                         |
| F05 | 已验   | LLDB 走 --sign-only，普通启动仍保留 exec                                                                                                   | Shell 夹具验证签后不启动，未操作开发者身份                                                             |
| F06 | 已验   | Tauri 和 VS Code 占用即退出，不按端口终止进程。VS Code 保留可复用的 ui:dev 任务，结束时用任务面板关闭                                      | 本机监听者、失败退出及旧锁场景。headless 的强制结束只在用户显式指定 --force 时生效                     |
| F07 | 已验   | 终端 helper 同时处理 CARGO_TARGET_DIR 和显式 triple                                                                                        | 四种组合及新旧件冲突夹具                                                                               |
| F08 | 已验   | 清理移到 Next 包装器，使用安装版本实际锁，保留锁目录及占用中的输出                                                                         | 真实 Next 锁冲突和不同 bundler 测试。框架升级需要复验内部锁接口                                        |
| F09 | 已验   | Next 静态导出直接写 out-profile，去掉交换和删除 out 的窗口                                                                                 | 成功、失败、中断、并行写入夹具及真实 Next 16.4.5 最小 profile 构建。生产编译仍共享 Next 内部锁         |
| F10 | 已验   | 从实际 Web 输入选择生产构建。二审补齐两个跨目录 JSON、图标、WIT、插件 pin、SIWC 及文档语料，和移动端共享清单                               | 生产输入、普通文档、独立 Rust、选择策略变更回归                                                        |
| F11 | 已验   | CLI 只校验当前桥所需依赖，合并重复授权查询                                                                                                 | 热测和篡改回归，数值见上表                                                                             |
| F12 | 待实机 | Tauri IPC 改为 async，读取和摘要进入 spawn_blocking                                                                                        | Rust 核心桥测试通过。未测实际桌面 IPC 及掉帧                                                           |
| F13 | 部分   | Webpack 将旧 server/static 在锁内同卷移走，异步清理，保留缓存并能识别上次中断目录                                                          | 3,000 文件样本有效。仍需移动端原始规模冷暖启动及 HMR 对照                                              |
| F14 | 已验   | 开发 trace 分开输出启动、清理、各编译器、路由、当前缓存和当时元数据。缺测为 null                                                           | 真实历史 trace 得到 95,087.159 / 93,071.669 / 69,581.662 ms，未伪造 RSS                                |
| F15 | 已验   | 普通 Web 准备仅保留浏览器资产，桌面独立准备，Web Docker 不再安装无关 sidecar                                                               | 生命周期契约通过。另补 sidecar 直接运行依赖 @langfuse/core 与 @ai-sdk/provider，真实依赖图恢复通过     |
| F16 | 已验   | 只在原生准备触发 dsh，热态相同文件不再重写                                                                                                 | 隔离实编与 mtime 对照                                                                                  |
| F17 | 已验   | 复用有界 SQLite 写锁，退出后由系统释放，取消 mkdir 持久锁                                                                                  | 旧锁目录、两个真实并行构建及复跑                                                                       |
| F18 | 已验   | 普通 Web 移除显式预暂存，编译包装器负责一次准备和持有，Tauri 复用继承租约                                                                  | 子进程存续、继承、失败释放夹具                                                                         |
| F19 | 已验   | dev:webpack 委托 dev --webpack，共用准备入口                                                                                               | 脚本契约，未做全量页面导航                                                                             |
| F20 | 已验   | agent-debug 和基础 beforeDev 准备一致，仅 bundler 有差异                                                                                   | 调试脚本 32 项通过，含原失败项                                                                         |
| F21 | 待实机 | dev-full 对齐相邻 debug helper、CLI 搜索路径及开发优先级                                                                                   | Rust 纯函数提取夹具 3 项，未跑整套原生调试                                                             |
| F22 | 部分   | 按 Cargo profile、指纹相关增量文件、硬链接等盘点，支持独立命令复测                                                                         | 有磁盘和 helpers 冷暖数据，仍缺同一工作负载下 dev、dev-full、check、test 全组 A/B                      |
| F23 | 已验   | 单列 source maps、JS、static、server 和可复用缓存，保留调试信息                                                                            | 当前 Web maps 2,270,060,244 B、JS 1,553,499,256 B。分类有交集，不相加                                  |
| F24 | 已验   | 清理和只读报告纳入移动目录，逐个 Webpack 目录识别正式索引与临时包                                                                          | 6 个临时包共 803,821,234 B，server-development 缺索引，client-development 有索引。实际删除仅在夹具执行 |
| F25 | 待实机 | 发布校验 dSYM UUID、PDB GUID 或 Linux build ID。公开仓库用 DESKTOP_SYMBOLS_CERT_PEM 加密归档，未配仅校验并警告                             | 本机最小 dSYM 配对、加解密、还原到 main.rs:1:13。需配置公开证书并验收正式包                            |
| F26 | 已验   | 为需 hydration 的路由核对 JS 入口、字节及 Flight，保留纯静态路径                                                                           | CSS-only 反例失败，预算不代替实际交互                                                                  |
| F27 | 已验   | 全包 JS 纳入 cjs 并单列插件字节                                                                                                            | 71 个实际文件 6,490,067 B 对账                                                                         |
| F28 | 已验   | 分项及整包限额覆盖 full-only、slim-only，双包再比较比例                                                                                    | 单变体四类超限、缺测及比例测试                                                                         |
| F29 | 已验   | Web 相同文件硬链接保留旧 URL，移动端按已知内置插件、逐文件相等判定移除镜像                                                                 | 真实副本 1,334 个文件、12,393,134 B，第二次零改动。Web 宿主若重新复制可能展开硬链接，未测线上传输      |
| F30 | 已验   | 生成端按桥及目标收集运行文件，移除无用声明、map 及其他架构资源，更新 pins                                                                  | 当前目标、跨目标和执行夹具，依赖减少 76.5%                                                             |
| F31 | 待实机 | 排除移动开发树、profiling 和明确生成的桌面目录，保留真实输入                                                                               | Docker 规则测试，未量实际 BuildKit 传输                                                                |
| F32 | 待实机 | 用真实 server 入口、每次运行唯一且各组相同的编辑和当前编译计时快照，排除旧报告及 chef                                                      | 二审补正缓存误命中，最小 Cargo 计时验证。未跑三组远程比较                                              |
| F33 | 待实机 | 解除 Windows Rust test 对未消费 Web 导出的依赖，正式打包和 E2E 保留                                                                        | CI 契约通过，待干净 Windows runner                                                                     |
| F34 | 待实机 | Android、iOS 和 iOS release 共用准备、前后指纹、裁剪、打标及复制后核验。二审补齐插件选择及跨目录输入                                       | 成功、输入漂移、篡改、live reload 配置反例，未跑原生设备                                               |
| F35 | 已验   | profile 复用 Web 前置和后置策略，核验目标指向独立目录                                                                                      | 生命周期断言和 Next 最小构建，未跑 Cognia 全量导出                                                     |
| F36 | 待实机 | DSH 清单随目标 sidecar 暂存，Rust 解析对应目录，移除通配测试文件                                                                           | 暂存树及真实依赖图通过，未验正式安装包                                                                 |
| F37 | 已验   | 中英文入门文档更新端口、任务、工具链和清理说明                                                                                             | 逐项与入口对照                                                                                         |
| G01 | 部分   | build:measure + Cargo timings 建立可重复执行路径                                                                                           | 三个 helper 数据已取，缺完整桌面、首窗及多轮编辑基线                                                   |
| G02 | 部分   | 可选 --next-trace 合并阶段与进程树观测                                                                                                     | 有工具测试，缺正式 Web 和桌面同机单变量实验与 GC 轨迹                                                  |
| G03 | 部分   | 报告进程采样、采样缺口、生命期及 CPU/RSS，不记录 argv、环境和命令输出                                                                      | POSIX 实测，Windows 只有耗时和退出状态，独立系统 WebView 不在进程树内                                  |
| G04 | 部分   | footprint.yml 仅接纳同提交 Web 和 Compose 校准，生成候选                                                                                   | 未取远程同版产物，保持 warn                                                                            |
| G05 | 部分   | 有效加密分享冷暖四访，比较聊天打开、可输入、分享加载和堆等指标                                                                             | Playwright 已发现用例，报告夹具通过。真实浏览器、聊天切换、解析拆分、失败率及设备回归仍待补            |
| G06 | 部分   | 记录 release 归档、最大的文件和镜像层，按同目标比较                                                                                        | 工具夹具通过，缺真实增量下载、应用商店安装量和各平台批准的预算                                         |
| G07 | 已验   | 只读盘点发布缓存、插件集、租约和调试目录，候选与占用分开                                                                                   | 真实扫描和夹具。最近修改时间不能证明最后一次使用，未自动回收                                           |
| G08 | 已验   | 采用明确分 checkout 方案，移动端先确认插件可写，冲突时在其他共享生成步骤之前停止                                                           | 冲突回归通过。同一 checkout 同时运行不同集合仍会拒绝，操作方法见 CI_CD.md                              |

### 最终验证范围

- 去重后的六组 Node 复跑分别通过 249、32、69、107、37、67 项，共 561 项，另 7 项 Windows 专属跳过。涉及 loopback 和进程采样的测试在允许本机访问后复跑。
- 针对 CLI 入口及导入器的 Jest 18 项通过，原生桥相关 Jest 203 项通过、1 项跳过。Rust 核心桥 8 项，Python 归档测试 3 项通过。已执行定向 ESLint、actionlint、sidecar 隔离冻结锁文件校验、agent-config-types typecheck 与差异空白检查。未跑全仓覆盖率。
- 修复了复验发现的 CI 缓存和契约漂移，包括 report 的第二个 npm 缓存、稳定版标签、生成目录、纯类型转发和已迁移的类型路径。未放宽测试阈值。
- 隔离编译时使用已有依赖、工作区生成目录副本和本机 Rust 工具链。本机本轮报告在 `.cache/footprint-fixes/`，含 CLI JSON、smoke 日志、Cargo timing 及采样。共享工作区没有执行全量 Web、Tauri 和移动生产构建。未签 Developer ID、未公证、未上传、未操作远程 CI。

## 首轮结论和决策顺序

1. **先修发版和调试正确性。** macOS Host 签名改变已固定摘要的依赖，隔离副本上签后 Hermes 校验失败。macOS CLI 两个变体各自只压部分必带内容就超预算。VS Code 生产调试漏暂存步骤，签名脚本还会先执行应用。提高阈值、重试或多做一次检查都不能解决这些问题。
2. **开发机先看 Cargo 与文件数量。** 同一工作区的 `target` 从 28.48 增至 33.31 GiB。后一次增量目录中仅依赖图和查询缓存就占 16.17 GiB。Next 两个开发目录共 5.35 GiB，Web 的主要开销是编译结果和源映射。单纯关持久缓存解决不了这些占用。
3. **优先消除重复工作。** 本机 CLI 调用 `resolve + permits` 重扫同一棵依赖树，预热后 5 次中位 1.547 秒。移动开发的一次历史启动中，95.09 秒里 93.07 秒用在清理。前者可重复，后者需分解目录状态和 I/O 后复测。
4. **再做容量取舍。** 本轮可判断哪些路径在增长、哪些功能有错误、哪些门禁会漏报。当前源码对应的正式安装体积、启动时间和稳定态内存仍缺同一版本产物与真实设备样本。以下问题按根因合并，编号仅用于本轮。

### 测量范围

2026-12-12，Asia/Shanghai，macOS arm64，14 逻辑核、48 GiB 内存。工作区 `dev` 的基线为 `f0a800081ea9115f831c4cc4b4c936bb125fab05`，首扫 Git 状态有 1,293 项，含暂存、未暂存和未跟踪改动。引用行号按**当时工作树**计，尤其是 `next.config.ts`、`test.yml`、`scripts/ci/report/` 与 `agent-debug.mjs`。18:56 复查时 HEAD 前进至 `7c30ad1dd4`，新增提交涉及 16 个沙箱和界面相关路径，未改本报告引用的构建脚本。此快照包含尚未提交的修复，不能推断远端已部署。初扫后分别委派 Rust、Web/mobile、打包三位审查者反证，再复验高影响条目。

| 观测对象                    |                                      实测 | 如何解读                                                                                                                                                                  |
| --------------------------- | ----------------------------------------: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 卷可用空间                  |                           约 17 → 3.5 GiB | 同期有其他编译任务。卷级变化不能都算在本仓。未触发主工作区全量构建或清缓存                                                                                                |
| Cargo `target`              |                                 33.31 GiB | 18:50 同一次 `du -kd 2 target`。debug/incremental 20.58、deps 11.76、build 0.91 GiB。无根级 release 目录                                                                  |
| `.next/dev`                 |                                  3.58 GiB | 其中 2,920 个 .map 共 2,270,060,244 逻辑字节，3,301 个 JS 共 1,553,499,256 字节。cache 仅 4 KiB                                                                           |
| `.next-mobile-dev/dev`      |                                  1.77 GiB | Webpack cache 766.6 MiB，其他主要是 server、static。与根目录不同                                                                                                          |
| `.cache`、根 `node_modules` |                            3.98、3.10 GiB | 前者含历史实验和多代产物，后者受 pnpm 链接方式影响，不代表安装体积                                                                                                        |
| `src-tauri/resources`       |                                 791.2 MiB | 现存 sidecar 634.4、plugin-node 140.7、browser-runtime 13.6 MiB。sidecar 内包含 Claude 单文件约 391 MiB、native-agents 约 116 MiB。部分文件日期为 12-09，缺 frontend-dist |
| `public`、`mobile`          |                       118.1 MiB、1.32 GiB | public 含 Monaco、OCR、插件等，mobile 混合源码、原生工程、旧资源和 Gradle 输出                                                                                            |
| 旧 `out/`                   |                        481.0 MiB 逻辑大小 | 2026-11-08 的 `c58981fb0b`，7,840 文件。首页直接引用 255 个 JS，23,082,496 B 原始、5,913,091 B gzip。现行工具因缺新版身份而拒绝比较。**不能用作本轮生产结果**             |
| 进程占用                    | 仓库路径下 esbuild 瞬时 RSS 4,210,912 KiB | 单点约 4.02 GiB，无可靠阶段归属。其他 Node、Cargo、rustc 同时活动。未把它们相加，也未把 16 GiB V8 上限当实测                                                              |

磁盘按 KiB/MiB/GiB 计算。主表的目录用 `du` 分配块，单文件、压缩结果用字节。增量细分按 inode 去重。硬链接跨目录共享，单独扫 deps 得 16,230 MiB，不能再与单独扫的 incremental 相加。APFS 共享块也使可回收量不同于目录读数。构建时间、磁盘、下载、解压后目录、首次访问流量和进程 RSS 分别记账。

## 首轮完整问题清单

共 45 项。37 项具体问题及条件风险分为 10 项 P1、25 项 P2、2 项 P3。另列 8 项能力缺口，均为 P2。

**P1** 先处理可能阻断发布、调试错误版本、干扰并发工作或漏过关键检查的问题。**P2** 影响可复现性、等待时间、资源和回归识别。**P3** 为低影响维护问题。实测说明实际测了什么，夹具只证明受控分支，源码表示确认调用关系，条件表示仍需指定环境。优先级不代表已在生产发生。

### P1 · 构建及调试正确性

| 编号 | 证据与现象                                                                                                                                                                                                                                                                                                                                                                                                                                              | 影响、最小处理与验收                                                                                                                                                                   |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F01  | **隔离复现**。Host 把 native-agents 原样复制进 brain，再重签其所有 Mach-O。临时目录中 2 个 Darwin rg 文件属于内嵌 pins。重签前 6 轮 Hermes 解析与许可均成功，按 Host 的 ad hoc 参数重签后报 `native bridge integrity mismatch: node_modules/@codebuff/sdk/dist/vendor/ripgrep/arm64-darwin/rg`。见 `scripts/build/build-cli-binary.mjs:271,527`、`package-host-archive.mjs:246,385-403,531-544`、`cli/src/runtime/external/native-bridges.ts:215-264`。 | 固定最终分发字节的顺序有误，一个依赖会连带阻断其他桥。先确定目标依赖、签内层、生成与宿主一致的摘要，再封装外层。签后对四个桥做实际解析与启动，保留篡改拒绝。未用 Developer ID 或公证。 |
| F02  | **压缩实测**。Darwin arm64 用 Bun 1.4.0、TarArchive gzip 9。slim 仅 native-agents、builtin-plugins、grammars 已 45,591,169 B，限 39,845,888 B。full 仅 SDK 0.3.336 的 Claude 已 181,730,425 B，限 129,303,803 B。真实预算函数分别拒绝。见 `scripts/build/build-cli-bun.mjs:331-358,379-412,451-476`、`cli-artifact-size.mjs:1-24`、`.github/workflows/release.yml:353-377`。                                                                            | 在公证、上传前极可能被阻断。部分样本不是完整包，也未用独立压缩结果相加。应先按目标裁剪，看完整签名归档与分项贡献，再决定 full 的离线要求和基线。slim 与 full 的功能契约要分别验收。    |
| F03  | **条件复现**。桌面两种 macOS target 均用 macos-latest，但 sidecar 按目标取原生依赖。本机 ARM 安装可解析 arm64，解析 x64 报 `Missing Claude runtime @anthropic-ai/claude-agent-sdk-darwin-x64@0.3.336`。ast-grep x64 缺失时跳过复制。见 `.github/workflows/build-tauri.yml:118-130,191-192,258`、`sidecar/pnpm-workspace.yaml:1-24`、`scripts/build/stage-tauri-sidecar.mjs:270-288,476-484,535-541`。                                                   | Intel 发布有缺件风险。参考本仓 `release.yml:420-423` 的原生 runner，或确实安装并验证目标依赖。分别在两种 CPU 上运行打包后 smoke。未读取远程 CI 结果。                                  |
| F04  | **源码与目录实查**。VS Code 的 Tauri Production Debug 开启 custom-protocol，其 prepare-build 只检查 out，漏掉正式链的 agent-desktop:prepare、sidecar:tauri:stage、tauri:frontend:stage。实际 frontendDist 为本机缺失的 resources/frontend-dist。见 `.vscode/launch.json:159-185`、`.vscode/tasks.json:103-106`、`src-tauri/tauri.conf.json:7-10`。                                                                                                      | 干净环境存在嵌入失败风险，有旧目录时可能调试旧前端。生产调试与正式构建共用同一准备入口。用空目录和有旧导出的目录分别启动，校验嵌入身份与 sidecar。                                     |
| F05  | **源码**。macOS 两个 LLDB 配置把 `<binary> /usr/bin/true` 传给签名脚本。脚本签完调用 `exec "$@"`，会执行前一个应用，true 只是其参数。见 `.vscode/launch.json:120,151`、`src-tauri/scripts/dev-codesign.sh:18,56,79`。                                                                                                                                                                                                                                   | 调试器之外先启动应用，可能阻塞或双开。将签名与运行分开，验收 LLDB 只启动一个进程且可命中 main。未运行用户签名脚本。                                                                    |
| F06  | **夹具与源码**。Tauri wrapper 和 beforeDev 都调用 free-port。注入两个虚拟监听者后两个都被选中，底层失败也按 killed 返回。Unix VS Code stop 用空锁文件与未限定 LISTEN 的端口查询。见 `scripts/dev/tauri.mjs:185-203`、`scripts/dev/free-port.mjs:143-152,189-199`、`.vscode/tasks.json:40-54,205-219`。                                                                                                                                                  | 可能中断另一个工作区或客户端。采用 Android 现有的占用即明确返回、仅停止本会话所启进程的方式。验证同端口无关服务和锁过期场景。本轮没有向真实进程发信号。                                |
| F07  | **夹具复现**。终端 helper 显式传 target 且使用自定义 CARGO_TARGET_DIR 时，复制路径少一级 triple。模拟构建成功，同时放置新旧文件，实际复制了旧件。见 `scripts/build/build-terminal-host-sidecar.mjs:70-87`，对照 `build-external-agent-launcher.mjs:60-67`。                                                                                                                                                                                             | 可能 ENOENT 或混入不同架构、版本的 helper。统一 Cargo 输出定位，覆盖有无 target × 有无自定义目录四种组合，校验最终文件。                                                               |
| F08  | **夹具复现**。predev 发现 cache/webpack 就递归删除整个 .next/dev，早于 Next 自身争用锁。临时目录含 lock 和缓存时，lock 随目录消失。见 `scripts/build/clean-stale-turbopack-cache.mjs:97-103,151-160`、`package.json:472`。                                                                                                                                                                                                                              | 两个工作区进程共享目录或 `pnpm dev --webpack` 时可能破坏在用输出。区分 bundler 和输出所有者，非本会话输出不删。验证第二次启动不改变首个实例的文件。                                    |
| F09  | **夹具复现**。profiling 将正常 out 改名，finally 删除其间出现的 out 再恢复旧件。用真实脚本和受控失败子进程在窗口内写入独立输出，最后只剩旧件。见 `scripts/build/build-profile.mjs:37-51`。                                                                                                                                                                                                                                                              | 与普通构建并发时可能丢失结果。中断还可能留下 .out-normal-*。用隔离构建目录或共享同一输出所有权，验证并发、失败、终止三条路径。                                                         |
| F10  | **真实分类器**。增量模式下单改 app/sw.ts、components/runtime/app-runtime.tsx 得 frontend=true、productionBuild=false。单改 scripts/ci/report/budgets.json 或 bundle.mjs 两者均 false。单改 crates/cognia-core/src/lib.rs 却触发生产构建。见 `scripts/test/coverage-changed.mjs:204-234,279-284,493`、`scripts/ci/change-plan.mjs:150-158`、`.github/workflows/test.yml:931,981-1021`。                                                                  | 最需要生产包检查的改动可绕过报告和新增专项测试。按产物真实输入触发，分类器用上述路径做正反例。frontend 的 E2E 导出仍可能运行，full 模式也会覆盖。                                      |

### P2 · 卡点、调试行为与容量

| 编号 | 证据与现象                                                                                                                                                                                                                                                                                                                    | 影响、最小处理与验收                                                                                                                                                          |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F11  | **计时实测**。Bun 的 NativeAgentBridgeRegistry 对 Hermes 也遍历 2,907 个文件，散列 2,905 个。resolve 和 permits 各校验一次，registeredId 和 bundleRoot 又各调用 permits。见 `cli/src/runtime/external/native-bridges.ts:215-316`、`node-backend.ts:174,643`、`sandbox-launcher.ts:323-324`。                                  | 单次解析加许可热态中位 1.547 秒，阻塞当前 JS 执行线程。按桥拆分所需依赖，合并同一操作的重复查询，保持实际启动时的完整性保证。对照四种桥与篡改用例，计时至子进程 ready。       |
| F12  | **源码**。桌面通过 `lib/ai/agent/external/host/native-bridge.ts:23` 调用已注册的同步 Tauri 命令，Rust 也逐个读文件验摘要。见 `src-tauri/src/lib.rs:1333`、`src-tauri/src/claude/native_agent_bridge.rs:5-14`、`crates/cognia-external-agent/src/native_bridge.rs:139-155,208`。                                               | 有主线程停顿风险。应让阻塞工作脱离主线程，并缩小校验范围。用签后应用测 IPC 和掉帧。Bun 耗时不能外推给 Rust。                                                                  |
| F13  | **历史实测**。2026-12-11 的移动 Webpack trace 共 38,178 个事件，一次 start-dev-server 95.087 秒，内含 clean 93.072 秒。另有 server webpack-compilation 69.582 秒。见 `mobile/scripts/android.mjs:34-38,311-325,423`、Next 16.4.5 `dist/server/dev/hot-reloader-webpack.js:519-523,677`。                                      | 先区分清旧编译输出与真正模块编译。按旧输出有无、文件数、冷暖状态复跑。时间段可能嵌套或重叠，不能相加。clean 保留 cache/lock，不能把 93 秒归因于删除缓存，亦未测 HMR 延迟。    |
| F14  | **工具复现**。用 `node scripts/dev/analyze-next-trace.mjs .next-mobile-dev/dev/trace --json` 读取 F13，compileDurationMs、peakRssBytes、peakHeapBytes 均 null。只看根路由 compile-path 和 memory-usage，缓存只查 turbopack，启动模式取分析时环境。见该脚本 43-59、149-153 行。                                                | Webpack 慢路径不可见，0 B 仅代表对应的 Turbopack 子目录。记录发生时的 bundler、启动配置和目标，按实际事件提供阶段时长。无内存事件要标明缺测。                                 |
| F15  | **源码与计时**。普通 Web predev、prebuild 分别串行 15、18 步。前者也执行原生桥打包和暂存，4 次独立目录首次及重复调用为 3,937 / 2,459 / 2,383 / 2,079 ms。见 `package.json:472-473`、`scripts/build/lib/stage-native-agent-bridges.mjs:37-106`、`deploy/compose/Dockerfile.web:114-134`。                                      | 不消费原生文件的 Web 也承担编译、复制、清点。沿用 `scripts/build/prepare-mobile.mjs:8-33` 按实际消费者选择步骤。对比首次可访问时间和必需资源清单。                            |
| F16  | **源码**。支持的主机一旦装有 Rust，Web 准备也会走 dsh-ops 的归档校验、解档、补丁、cargo build --release、重新发布三个文件。optional 主要豁免缺 Rust。本机该独立缓存约 152 MiB。见 `scripts/build/build-native-agent-bridges.mjs:8`、`stage-dsh-ops-runtime.mjs:82-142`。                                                      | 冷启动有额外下载和编译，热态仍更新文件。只在消费它的目标准备，按输入和目标复用产物。验证纯 Web 及桌面分支。未实测完整编译耗时。                                               |
| F17  | **条件**。同一 dsh-ops 脚本 98-99、142 行以 mkdir building 排他，正常 finally 移除。并行者直接 EEXIST，非正常退出后目录可残留。                                                                                                                                                                                               | Web 与打包共享该路径。复用已有构建所有权机制或拆输出，验证双开以及准备进程异常退出后的下一次启动。不要用无界重试或盲删锁。                                                    |
| F18  | **源码与计时**。独立 Web dev/build 先 stage-plugin-artifacts，再经 with-plugin-artifacts 获取租约重新验证。直接读取 v0.2.7 并调用真实兼容验证 4 次均通过，83 项，1,609 / 1,212 / 1,148 / 1,171 ms。见 `package.json:11,37,472-473`、`scripts/build/with-plugin-artifacts.mjs:24-51`、`stage-plugin-artifacts.mjs:565-602`。   | 把准备与持有同一租约合并。测试租约存续、输入变动及失败释放。Tauri 父进程已提供继承路径，不能把两次耗时套到所有命令。                                                          |
| F19  | **源码**。`pnpm dev:webpack` 没有 predev:webpack，直接运行 Next 包装器。`pnpm dev --webpack` 会经 predev。见 `package.json:11-18,472`。                                                                                                                                                                                       | 两个看似相同的命令可能一边跳过 Monaco、OCR、工作流和其他资源准备，一边重做清理。共用准备流程，分别在干净环境打开依赖这些资源的页面。                                          |
| F20  | **真实测试失败**。`scripts/tauri/agent-debug.test.mjs:499-505` 断言原生调试与基础 beforeDev 一致，仅额外选择 Webpack。实际上 `src-tauri/tauri.agent-debug.conf.json:4` 少 agent-desktop:prepare。见 `src-tauri/tauri.conf.json:9`、`scripts/build/stage-agent-desktop-runtime.mjs:172-177`。                                  | 属于入口及测试契约漂移。预览默认关闭，不能据此断言所有调试失败。共用准备定义，验证预览开关两侧，不放宽原有语义断言。                                                          |
| F21  | **条件**。dev-full 仅作用于主程序，helpers 在 debug。外部 launcher 同级未找到时先选 release。CLI 自动注册偏向当前可执行目录。见 `package.json:72,84,93,98`、`crates/cognia-external-agent/src/sandbox.rs:584-603`、`src-tauri/src/cli_bridge/detect.rs:92-99,269-285`。                                                       | 旧 release 存在或 PATH 未配置时，调试可选错 launcher 或找不到刚编的 CLI。记录实际解析来源，按构建输出交接路径。terminal、bootstrap 已有 debug 回退，不属于普遍缺失。          |
| F22  | **磁盘实测**。Cargo incremental 约 21,070 MiB，其中 dep-graph.bin 11,085、query-cache.bin 5,474 MiB，合计 78.6%。同一 cognia-task-workspace 有相同 feature 和 profile、不同依赖指纹的多份产物。见 `Cargo.toml:275-313,340-341` 和 `target/debug/.fingerprint/`。                                                              | 增量收益和占用缺少同一工作负载对照。按 check、test、默认 dev、dev-full 分开测新增字节、热重编耗时与命中，再决定保留策略。不是所有目录都过期，禁用增量本身可能产生另一份构建。 |
| F23  | **磁盘实测**。Web dev 的 .map 约 2.11 GiB，JS 约 1.45 GiB。默认只清理持久 Turbopack 缓存，不覆盖这些产物。见 `next.config.ts:364-376`、`scripts/build/clean-stale-turbopack-cache.mjs:72-93`。                                                                                                                                | 占用面板需分静态输出、服务端块、源映射与可复用缓存。验证调试断点、源码定位和增量更新，避免按体积直接禁用 source map。没有证据表明这些开发 map 被发布。                        |
| F24  | **磁盘实测**。移动缓存的六个 `*.pack.gz_` 共 803,821,234 B，缺正式 index.pack.gz。根 `clean:cache --all` 的目标只在 .next 下。见 `package.json:464`、`scripts/build/clean-stale-turbopack-cache.mjs:106-118,151-160`、`mobile/scripts/android.mjs:423`。                                                                      | 移动目录不在清单内，未提交的临时包也不代表缓存命中。按目标列出可回收空间和活动状态。复测完整退出、异常退出和再次启动。不推断中断原因。                                        |
| F25  | **小型 Cargo 对照**。复制原 profiles，用 Rust 1.99 和仓库 LLD 脚本构建 macOS release，实际参数为 split-debuginfo=unpacked 和 strip=symbols。未生成独立 dSYM，二进制 .debug_line 无记录。仅将 split 改为 packed 后生成 dSYM、UUID 与二进制相同且含行表。见 `Cargo.toml:315-329`、`.github/workflows/build-tauri.yml:243-275`。 | 当前桌面发布链未见配对、归档、还原崩溃行号的验收。按平台保留私有符号并拿最终包回放。未证明所有平台都不能符号化，也不建议为了瘦身关闭 unwind。                                 |
| F26  | **真实函数反例**。七个预算路由均提供仅含有效样式表的 HTML，配合法定数值的预缓存输入。measureRoutes 与 checkBudgets 返回 23 行、0 个超限，scripts、jsGzipBytes、inlineFlightBytes 均为 0。见 `scripts/ci/report/bundle.mjs:187-219,359-399`。                                                                                  | 字节上界不能证明页面可启动。对要求 hydration 的路由验证入口和可交互行为，静态页面保留合法零 JS。该反例只针对预算函数。                                                        |
| F27  | **真实函数反例**。71 个插件 .cjs 共 6,490,067 B。summarizeFiles 的 totalBytes 正确，jsBytes 为 0，largestChunks 为空。见 `scripts/ci/report/bundle.mjs:75-88`。                                                                                                                                                               | 整包 JS 归因漏计插件。单列插件执行代码并与全包对账，避免把延迟加载资源都算到首屏。                                                                                            |
| F28  | **真实函数反例**。仅传入超过 38 MiB 的 slim 结果，预算函数直接返回。缺另一变体时连独立绝对上限也跳过。见 `scripts/build/cli-artifact-size.mjs:4-24`。                                                                                                                                                                         | 每个变体先检查自身上限，二者存在再算缩减比例。正式 release 使用 all，受 F02 影响。                                                                                            |

### P2 / P3 · 交付冗余与验证失真

| 编号     | 证据与现象                                                                                                                                                                                                                                                                                                                            | 影响、最小处理与验收                                                                                                                                                                          |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F29 · P2 | **逐文件比对**。public/plugins 下 1,334 个跟踪文件与 `public/_cognia/builtin-plugins/<id>/resources` 的对应文件字节相同，共 12,393,134 B。桌面在 `scripts/build/stage-tauri-frontend.mjs:40-57,93-97` 排除镜像；Web 导出和移动复制仍有两套路径。                                                                                      | 对照插件运行时 URL 和兼容路径归并源文件，验证离线加载、旧链接、移动插件功能。此数是当前输入的逻辑重合量，不能推断每次请求都下载两份。                                                         |
| F30 · P2 | **清单实测**。native-agents 锁定的 2,901 个依赖文件共 113,222,724 B，含 90 个 .map 共 20,297,035 B、388 个声明共 2,550,063 B、4 个非本机目标 rg 共 22,401,656 B。见 `scripts/build/lib/stage-native-agent-bridges.mjs:69-98`、`stage-tauri-sidecar.mjs:485-492`。                                                                     | 先在生成端按目标和真实运行依赖缩小清单，再验证四桥及重签。不可直接删已锁定文件。数字不等于 gzip 节省额。                                                                                      |
| F31 · P2 | **源码和本机输入**。根 .dockerignore 排除了 .next、target、node_modules 等，漏 .next-mobile-dev、out-profile 和部分桌面暂存目录。移动输出约 1.89 GB 逻辑大小，桌面资源剔除 node_modules 后仍约 226 MB。见 `.dockerignore:12-29,60-62`、`deploy/compose/Dockerfile.web:114-117`、`deploy/docker/Dockerfile.cognia-server:73,125,304`。 | 本地脏目录进入 COPY 的候选输入，可能增加传输并破坏缓存复用。按 Dockerfile 排除明确的生成目录，保留 managed-desktop 等真输入。以 BuildKit 实际传输字节及命中层验证，不能当最终镜像变大同样多。 |
| F32 · P2 | **源码与路径实查**。Server 热构建实验仍向 `src-tauri/src/bin/cognia-server.rs` 追加注释，该文件已不存在。真实二进制为 `crates/cognia-server/src/main.rs`。见 `.github/workflows/server-build-benchmark.yml:71-90`、`crates/cognia-server/Cargo.toml:26-27`、`src-tauri/Cargo.toml:26-27`。                                            | 追加会创建旧路径文件，不能代表对真实服务入口的编辑，还可能引入同名 bin。固定同一真实输入，验证 cargo timings 中重编的包及依赖集合。未跑流水线。                                               |
| F33 · P2 | **源码**。Windows Rust 测试强制等待 Linux build 并下载 out。当前桌面 frontendDist 指向 resources/frontend-dist，常规测试有 devUrl 且未启用 custom-protocol。见 `.github/workflows/test.yml:1644-1684`、`scripts/ci/workflow-contract.test.mjs:972-982`、`src-tauri/build.rs:68-111`。                                                 | 过时依赖让纯 Rust 改动串行等待 Web，且 Web 失败会连带阻塞。先在干净 Windows runner 无 out 跑同样测试，再解绑。正式打包和 Tauri E2E 仍须用真实前端。                                           |
| F34 · P2 | **源码**。Android 离线构建在构建前后比指纹，裁剪、打标、同步后再校验。iOS 脚本走 prepare、build、postbuild、cap sync，未见等价闭环。见 `mobile/scripts/android.mjs:569-586`、`package.json:109`、`mobile/package.json:7-11`。                                                                                                         | 移动两端对陈旧文件、混合输入与冗余资源的把关不同。共享清单并按平台验包。当前 public 只命中极小的可裁剪项，不能沿用旧 iOS 目录估算节省。                                                       |
| F35 · P2 | **源码**。profiling 直接运行 next build --webpack --profile，只单独包装插件准备，未执行标准 prebuild 和 postbuild。见 `scripts/build/build-profile.mjs:19-34`、`package.json:37-41,473`。                                                                                                                                             | 干净环境可能缺资源，旧目录又可能沿用残留。共用输入生产与产物核验，记录 profiling 差异。对比时不能把 React profiling 的开销算给普通用户。                                                      |
| F36 · P3 | **目录实查**。`src-tauri/tauri.conf.json` 的 `../packages/agent-dsh/runtime/*` 覆盖 5 个 test.mjs、mock-deepseek.mjs、README 和已生成的目标 worker。                                                                                                                                                                                  | 当前测试文件本身体积小。改成运行清单并确保安装包只含当前目标，保留许可证。未发现本机已混入其他架构 worker。                                                                                   |
| F37 · P3 | **文档错位**。`docs/content/docs/en/getting-started.mdx:188-207` 建议按端口强杀、设置 PORT 或在 src-tauri 下直接 cargo clean。dev 显式指定 3000，Rust 固定 1.99 且共享根 target。                                                                                                                                                     | 按占用进程、端口参数和具体 package/profile 定位，避免把全工作区冷重建作为通用排障第一步。                                                                                                     |

### 缺失的能力和基线

下列 G 项是能力缺口或待验证的取舍，优先级均为 P2。它们没有被计为已复现的线上故障。

| 编号 | 当前能力及缺口                                                                                                                                                                                                                                                                                                      | 建议验收                                                                                                                                                                                                  |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| G01  | ADR-0067 的 9.43 秒是旧工具链和旧 feature 集合的历史中位。现有 `dev-full`、LLD、只产 rlib、第三方 debug=0 和 dev 跳过 bundle 复制都已存在。缺当前桌面整链的可持续基线。                                                                                                                                             | 隔离同一快照，分别测冷装、第二次启动、无改动、叶 crate 编辑、app_lib 编辑、切换 profile。取 Cargo timings、链接/签名、首窗可用时刻、峰值 RSS、增量磁盘。优先复核历史三轮热构建中位 ≤15 秒目标是否仍适用。 |
| G02  | `next.config.ts:334-376,448-529` 已分开发和生产，mobile 特启 Webpack 内存优化和 worker，CI 限制并发。普通 Web、桌面缺同机同输入的内存/耗时曲线。16 GiB old-space 并非进程树上限。                                                                                                                                   | 记录准备、编译、生成、导出、暂存的进程树峰值和 GC。worker 与内存优化分别做单变量实验，同步验 SW、静态导出、首屏及独立 typecheck。不要先扩大堆。                                                           |
| G03  | `src-tauri/src/perf/process.rs:140-203` 以应用 PID 和后代为边界，`sampler.rs:16-25,683-721` 默认 1 秒且基于租约。它不会覆盖父级 Cargo、旁路 Next、已退出的短命编译任务或未归入进程树的系统 WebView 服务。                                                                                                           | 分开记录构建峰值、首窗、空闲、开重功能和关闭后回落。附采样间隔、漏采、WebView 归属、内存口径及进程寿命。不要把 RSS 和系统真实占用画等号。                                                                 |
| G04  | `scripts/ci/report/budgets.json` 已有七条路由和预缓存共 23 个数值，超限仅 warn。Compose 的 routes 为空，继承 Web 临时阈值。缺当前同 SHA 两类正式基线。                                                                                                                                                              | 用 `bundle.mjs --calibrate` 的同提交输入生成候选，人工复核目标后再执行约束。保留错变体、缺资源硬失败。补齐 F10 的触发覆盖后再判断门禁效果。                                                               |
| G05  | `.github/workflows/test.yml:1225-1255` 在计划或手动任务采集静态 E2E 访问数据。分享冷暖四访在 `tests/e2e/share/public-share-view.spec.ts:335-342` 验证无效链接。有效分享另有单次测试，`report.yml` 未按版本比较这些性能附件。                                                                                        | 同样内容跑有效分享冷暖、首页首次交互和聊天切换，记录请求、解析、主线程、堆、失败率。在真实 Tauri、Capacitor 上单独验收。                                                                                  |
| G06  | `.github/workflows/build-tauri.yml:243-273`、`images.yml` 已有发布和部分计时。缺按目标比较桌面安装、更新、移动下载与安装、Host 和容器层的分项预算。Server/Host 共享 layout-only，未复用桌面的原生依赖裁剪。runtime-slim 仍含 code-server 及专用 Node，见 `deploy/docker/Dockerfile.cognia-server:325,357,396-400`。 | 每个目标保存压缩、展开、增量下载或镜像层字节，并列 top 文件、功能和版本。先确认 slim 的功能边界和独立 Node 版本要求，再决定拆分，运行离线及原生模块 smoke。                                               |
| G07  | `.cache/plugin-artifact-releases` 6 代、sets 9 代共约 766 MiB。调试日志与 sandbox 按运行保留，当前调试目录约 1.1 MiB。见 `scripts/build/stage-plugin-artifacts.mjs:621-681`、`scripts/tauri/agent-debug.mjs:381-390,675-704`。                                                                                      | 缺跨缓存的只读盘点和可回收预览。明确当前 pin、活跃租约、保留目的及上次使用时间。按所有权由用户选择回收，不能把所有旧目录视为垃圾。                                                                        |
| G08  | Android dev 单独使用 .next-mobile-dev，但共享 public 和生成目录。mobile 会过滤 blocked 插件并清理旧 SW。活动 Web 租约与不同输入冲突时 staging 明确返回 artifact_in_use。见 `scripts/build/prepare-mobile.mjs:14-33`、`stage-plugin-artifacts.mjs:483-509,605-622`。                                                 | 当前拒绝写入是合理的一致性约束。同一 checkout 并行开发需要真正的按目标隔离，或明确使用不同 checkout。不能单靠改端口或忽略租约。                                                                           |

## 对抗性复核和排除项

- **撤销 Windows 必然编译失败的初判。** 直接给 MSVC rustc 传 unpacked 报平台不支持。复制根 Cargo.toml 275–341 行到最小包，Cargo 1.99 对已安装的 x86_64-pc-windows-msvc 运行 dev、test、dev-full、release 的 check 与 build --lib 均成功。详细调用中 Cargo 过滤了该参数。没有做 Windows 最终链接。
- **插件 pin 不同不等于默认编译阻塞。** 严格 `readHostAuthoringIdentity` 报 catalogSha256、sdkSourceSha256 不一致。实际 staging 在 `scripts/build/stage-plugin-artifacts.mjs:594-602` 读取 live ABI 并验证兼容性，本机 v0.2.7 四次均通过。无需绕过签名、改 pin 或关闭校验。
- **旧 Web 审计部分结论已过时。** `node scripts/gates/check-public-entry-closure.mjs` 检查 10 个公开入口通过。已有路由压缩统计、四项 SW 清单校验、Caddy 缺资源处理及移动产物过滤。本轮聚焦构建与调试，不把旧 35 项整体搬入，也未对旧业务旅程逐项重新上线验收。
- **没有把大目录一律判为缺陷。** `src-tauri/build.rs:68-111` 已跳过 dev 打包复制，`stage-tauri-sidecar.mjs:535-556` 已裁剪普通 node_modules，`run-tauri-system-node.mjs:13-30` 已有 system-node 变体。Claude、Node、OCR、调试符号各有运行时用途。
- **样本分布。** 主审用真实桥暂存到独立目录，首轮 resolve + permits 为 8,310 ms，其后为 1,589 / 1,502 / 1,547 / 1,618 / 1,528 ms，中位 1,547 ms，MAD 42 ms。复审者直接读源目录 5 次中位 1,342 ms。路径和缓存状态不同，不合并、不推断加速比。没有启动外部 Agent。

## 行业实践及适用边界

- [Cargo 构建缓存](https://doc.rust-lang.org/cargo/reference/build-cache.html)、[Profiles](https://doc.rust-lang.org/cargo/reference/profiles.html) 与 [编译计时](https://doc.rust-lang.org/cargo/reference/timings.html) 分别解释目标目录、调试信息和编译关键路径。F07、F22、G01 应先按目标和构建单元归因。不能仅凭目录大断言编译慢。
- [Tauri 应用体积](https://v2.tauri.app/concept/size/) 给出可实验的优化项。本项目已经使用 thin LTO、单 codegen unit 和 strip，保留 unwind 与故障诊断设计相符。优先测资源分项和热路径，再比较 opt-level，不照搬 abort。[rustc 拆分调试信息](https://doc.rust-lang.org/rustc/codegen-options/index.html#split-debuginfo) 解释了 F25 中对象文件与 dSYM 的差别。
- [Apple 签名顺序](https://developer.apple.com/library/archive/technotes/tn2206/_index.html) 建议从内到外完成签名。F01 中应用还会自行检查摘要，必须让摘要覆盖最终字节。[GitHub 托管 runner](https://docs.github.com/en/actions/reference/runners/github-hosted-runners) 列出的 macos-latest 是 arm64，F03 要分别声明构建机和目标架构。
- [Tauri 异步命令](https://v2.tauri.app/develop/calling-rust/#async-commands) 与 [Node 事件循环实践](https://nodejs.org/learn/asynchronous-work/dont-block-the-event-loop) 都要求耗时工作离开响应线程。F11、F12 应先消除重复扫描，再考虑调度，避免把同一批 I/O 无限制并发化。
- [Next.js 本地开发](https://nextjs.org/docs/app/guides/local-development)、[构建内存](https://nextjs.org/docs/app/guides/memory-usage) 与 [包分析](https://nextjs.org/docs/app/guides/package-bundling) 分别适用于 F13、G02 和 G04。核对了本地 16.4.5 的说明。开发、生产工具不同，内存选项也有编译时间代价。
- [Docker 构建上下文](https://docs.docker.com/build/concepts/context/) 与 [缓存优化](https://docs.docker.com/build/cache/optimize/) 支持 F31 的输入最小化。用 [APK Analyzer](https://developer.android.com/studio/debug/apk-analyzer) 区分文件贡献与预估下载体积，F34、G06 需同时看最终包和设备。

## 首轮复验方法

- 目录按同一次 `du -kd 2 target` 核算，另对 .next、.next-mobile-dev、.cache、src-tauri/resources 和 mobile 分层。18:55 复测 target 为 34.10 GiB，卷可用曾回升到 9.5 GiB 又降至 2.4 GiB。动态快照不适宜推断持续增长率。
- 生产数据用 `node scripts/ci/report/bundle.mjs out <临时报告路径>`，同时读取首页实际 buildCommit。移动历史事件用 `parseTraceText` 逐条按 traceId、事件名、父事件和 duration 核对。Next trace 时间单位按微秒换算。
- F01、F11、F15 使用 `stageNativeAgentBridges({root, sidecarOutDir})` 生成临时副本，pin 取仓库 sidecar/native-agents/pins.json。用真实注册表先 resolve('hermes-probe') 再 permits(command,args)，无网络请求。仅对独立临时副本里 `machOFilesUnder` 找到的两个文件使用 Host 相同的 ad hoc 签名参数，再调 resolve。没有签名原目录。临时桥副本已释放。
- F02 的两个样本各自单独流式压缩到计数器。slim 取 sidecar/native-agents、public/_cognia/builtin-plugins、sidecar/src/services/code-graph/grammars，映射为归档根下 sidecar/native-agents、_cognia/builtin-plugins、grammars。full 只取 `resolveClaudeRuntime` 返回的目标文件。使用 cliLayoutName 作为顶层路径。比较时分别触发两个绝对上限，另单传 slim 复验 F28。
- 测试使用 Node 自带 test runner，以下是已运行的文件集。第一次沙箱不允许监听 127.0.0.1，137/144；允许本地回环后重跑 143/144，0 跳过、0 取消，唯一失败见 F20。未运行全仓覆盖率、全量 typecheck、全量 pnpm build、真实 LLDB、安装或发布。

```sh
rtk proxy node --test --test-reporter=tap --test-concurrency=2 \
  scripts/dev/{tauri,analyze-next-trace,free-port}.test.mjs \
  scripts/build/{clean-stale-turbopack-cache,clean-stale-webpack-cache,stage-tauri-sidecar,stage-tauri-frontend,assert-tauri-frontend,build-terminal-host-sidecar,build-external-agent-launcher,cli-artifact-size,sw-precache-policy}.test.mjs \
  scripts/ci/report/{bundle,frontend-journeys}.test.mjs scripts/tauri/agent-debug.test.mjs
```

## Original request

> 帮我复查现在的构建和调试体积以及占用的缺口，看看差什么功能，性能是否存在卡点，或者存在什么问题，并且对照业内的优秀实践，充分学习，注意不要防御性编程，之前的实现可能都是有问题的，然后扫描第一次之后用subagent做一次对抗性审查，然后列出为完整的问题列

> 修复这些问题。保留完整离线功能，按实测将第三方运行时与自有代码分项设限，继续报告整包大小。

## Knowledge

| ID  | Statement                                          | State    | Basis                                   | Depends on |
| --- | -------------------------------------------------- | -------- | --------------------------------------- | ---------- |
| G1  | 给出按根因去重、带反证及优先级的清单               | Agreed   | 2026-12-12 用户请求                     | -          |
| G2  | 保留 full 离线能力并修复发现项，按实际分项限制体积 | Agreed   | 2026-12-12 用户选择                     | G1         |
| O1  | 并行工作区和旧 out 不能证明当前发布体积            | Verified | 2026-12-12 Git、df 和导出身份核查       | -          |
| O2  | 有本机可复现的性能及正确性问题                     | Verified | 2026-12-12 F01、F02、F07、F11、F20、F26 | -          |
| H1  | 当前安装包的实际总量和真实设备开销                 | Unknown  | 2026-12-12 无同版本安装产物及设备测量   | O1         |
| C1  | 保留并发编辑、所有原有缓存及构建产物               | Observed | 2026-12-12 工作区状态及本轮审查范围     | -          |

## Problem frame

本轮围绕 G1 追踪开发入口、暂存、编译、交付、运行时开销与反馈。按 O1 区分源码现状、历史测量与临时夹具。首轮只做审查，第二阶段按 G2 修改实现、交付策略并复验。

## Complexity profile

| Dimension    | Rating | Why / what would resolve it      |
| ------------ | ------ | -------------------------------- |
| scale        | high   | Web、桌面、移动、CLI 和 Server   |
| technical    | high   | 编译器、字节摘要和签名顺序       |
| coupling     | high   | 多目标共享预处理、缓存与生成目录 |
| requirement  | low    | 复查和问题清单                   |
| verification | high   | 部分结论需要原生硬件及签名产物   |
| risk         | high   | 误删占用中的输出、交付错误版本   |

## Risks

| ID  | Risk (impact)      | Severity | Source             | Claim                   | Refuted by                     |
| --- | ------------------ | -------- | ------------------ | ----------------------- | ------------------------------ |
| R1  | 跨版本误判性能     | high     | ADR-0067、既有导出 | 采样按来源分类          | 使用旧 out 作为当前体积        |
| R2  | 发版问题误报       | high     | 三位复审者及代码   | 区分夹具、当前运行及 CI | 复现结果与实际调用路径矛盾     |
| R3  | 调试链影响并行工作 | high     | 工作区和资源实查   | 只使用受控夹具          | 在共享输出上触发覆盖或停止服务 |

## Verification obligations

| ID  | Risk  | Method                   | Independence | Evidence                                              | Coverage                   | Status  |
| --- | ----- | ------------------------ | ------------ | ----------------------------------------------------- | -------------------------- | ------- |
| V1  | R1    | 目录、构建身份、trace    | tool         | 采样表及 F13、F14、F22                                | 当时主机                   | passed  |
| V2  | R2    | 第一轮后独立反证         | subagent     | Rust、前端、打包三组复查，已撤销 Windows 必然失败判断 | 代码与局部复现             | passed  |
| V3  | R2    | 输出、签名与预算反例     | tool         | F01、F02、F07、F25、F26                               | 隔离样本                   | passed  |
| V4  | R2,R3 | 构建与调试脚本测试       | tool         | 原始 143/144，复跑调试 32/32，四组 457 通过           | 本机，另 7 条 Windows 跳过 | passed  |
| V5  | R1,R2 | 同版本正式产物与真机复测 | real-env     | 共享目录、余量紧张，缺同版产物及完整目标矩阵          | 发布体积和交互性能         | blocked |
| V6  | R3    | 仅注入进程操作与独立输出 | tool         | F06、F08、F09 临时夹具                                | 未操作真实监听者           | passed  |

## Decisions

| ID  | Date       | Decision                            | Action     | Based on | Reversal trigger           |
| --- | ---------- | ----------------------------------- | ---------- | -------- | -------------------------- |
| D1  | 2026-12-12 | 不覆盖共享目录，保留实测和未知项    | diagnose   | O1,C1    | 同版隔离产物可用           |
| D2  | 2026-12-12 | 优先列签名、输入与调试生命周期问题  | experiment | O2       | 真实发行流水线给出不同证据 |
| D3  | 2026-12-12 | 分项和整包同时设限，保留离线 Claude | implement  | G2,O2    | 依赖更新或正式签名数据变化 |

## Residual risks

| ID  | Residual               | From  | Why still open           | Next action                     | Status |
| --- | ---------------------- | ----- | ------------------------ | ------------------------------- | ------ |
| X1  | 调试准备契约不一致     | V4    | F20 已通过复验           | 运行持续回归                    | closed |
| X2  | 正式体积与设备耗时未知 | V5,H1 | 无同版签名包和跨平台实测 | 同一快照跑 G01–G06 并验证签后桥 | open   |

## Outcome

| ID  | Signal                           | How / when measured | Result                                  | Status |
| --- | -------------------------------- | ------------------- | --------------------------------------- | ------ |
| M1  | 问题、缺口、反例和验证范围可追踪 | 2026-12-12 两轮复查 | F01–F37、G01–G08                        | met    |
| M2  | 当前构建的资源改善量             | 同口径本机复测      | 原生桥依赖减少 76.5%，正式平台验收见 X2 | met    |
