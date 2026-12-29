# 版本治理收敛：先修会判错的检查，再合并重复来源

| 项目     | 内容                                                                                                                                                                                                                         |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 状态     | **第一批已完成** · 2026-12-30；第二至四批待批准                                                                                                                                                                              |
| 深度     | Heavy：涉及数据升级、同步协议、发布流程和四个仓库                                                                                                                                                                            |
| 影响     | `lib/db`、`stores`、`lib/account-sync`、`lib/templates`、`lib/data`、`scripts/{gates,build,sync,ci,test}`、`packages/agent*`、`crates/cognia-{companion,headless-contract,deploy-agent,core}`、`deploy`、`.github/workflows` |
| 兄弟仓库 | `cognia-docs`、`cognia-services`、`cognia-browser-extension`                                                                                                                                                                 |
| 决策     | [ADR-0284](../content/docs/zh/adr/0284-a-version-check-names-the-failure-it-prevents.md)                                                                                                                                     |
| 代码基线 | `dev` 的 `edc9189eaa` 加工作区未提交的改动                                                                                                                                                                                   |

> **摘要**
>
> - **做什么**：修正会误拦或漏检的版本检查，让已存设置不再因升版丢失，再把重复的版本来源合并成一个。
> - **不做什么**：不清查全仓几百处版本字段，不为没发布过的旧版本做配对测试，不新增统计版本检查的门禁。
> - **顺序**：先做与其他会话不重叠的部分，再做重叠文件，最后做需要大量磁盘或需要推送的部分。
> - **待你决定**：是否批准第二至四批，见第 6 节。

## 1. 已经定下的事

| 问题       | 决定                                                             |
| ---------- | ---------------------------------------------------------------- |
| 兼容前提   | 首个 GitHub 正式版之前只保护真实数据：数据库、已存设置、同步数据 |
| 范围       | 审查的 33 项中仍成立的，加上 16 个会丢设置的 store               |
| 规则落地   | ADR 加 `AGENTS.md` 一条规则，不加新门禁                          |
| 数据库门禁 | 比对真实表结构，不升版连重写基线都拒绝，重复的下限断言全部删除   |
| 已存设置   | 默认保留，补默认值，类型不对的字段退回默认；清空要明确声明       |
| 账户同步   | 现在就改为按内容标最低版本                                       |
| 浏览器扩展 | 只查共用代码和扩展实际调用的接口                                 |
| 模板升版   | 系统给下限，作者可往高选                                         |
| 回滚下限   | 第一个带租户隔离的正式版，只在部署 Agent 定义                    |
| RPC 摘要   | 握手只比对执行内容，完整摘要留给安装包核对                       |
| Agent SDK  | 现在拆开发版，有了已发布的 Host 后自动启用验证                   |
| 状态页     | 产物放应用仓库专用分支，按 SHA-256 锁定                          |
| 重叠文件   | 排到最后，只提交自己改的片段                                     |
| 提交       | 只提交到各仓库的本地分支，不推送、不发布、不部署                 |

## 2. 33 项的去向

审查之后代码又有变化，下表是重新核对的结果。

| 编号   | 主题                        | 现状                                                      | 去向     |
| ------ | --------------------------- | --------------------------------------------------------- | -------- |
| D1     | 文档包跟随应用版本          | 已移出同步目标                                            | 已完成   |
| D2     | 重复的版本下限断言          | 从 29 条涨到 37 条                                        | WP2 后半 |
| D3     | 文档仓库的失效命令          | 已删除                                                    | 已完成   |
| R1     | CLI 误报版本                | 已改用 CLI 自己的 `VERSION`                               | 已完成   |
| R2     | 备份写死 0.1.0              | 已改用 `APP_VERSION`                                      | 已完成   |
| R3     | 模板的 Host 版本与排序      | 仍在                                                      | WP4      |
| R4     | Codebuff 重复常量           | 已改读包清单                                              | 已完成   |
| R5     | Pi 两套判断矛盾             | 已共用一套版本与解析                                      | 已完成   |
| R6     | 运行时认证靠正则读源码      | 已改为导入实际值                                          | 已完成   |
| R7     | Runner 镜像写两次 Node 版本 | 已从 `NODE_VERSION` 派生                                  | 已完成   |
| R8     | 服务提交号手工同步          | `pnpm cognia-services:pin` 一次改完并核对                 | 已完成   |
| R9     | 回滚下限重复定义            | 共四处，其中两处没有业务代码使用                          | WP10     |
| S1、S2 | 扩展检查与 CI 触发          | 已只查共用文件和扩展用到的接口                            | 已完成   |
| S3     | RPC 摘要包含文案            | 仍在                                                      | WP9      |
| S4     | 数据库门禁判错              | 已改为比对表结构                                          | 已完成   |
| S5     | 同步的全局版本号            | 已改为按行标最低版本                                      | 已完成   |
| S6     | 聊天导入误判                | 已改为按内容识别                                          | 已完成   |
| S7     | 已存设置丢失                | 14 个 store 已修好，剩 `artifact-store` 和 `plugin-store` | WP3 后半 |
| S8     | 内置数据漏更新              | 已按内容判断是否更新                                      | 已完成   |
| S9     | 模板升版判断                | 仍在                                                      | WP4      |
| S10    | 历史版本归档导入            | 导入时会读取归档里的定义                                  | 已完成   |
| S11    | SDK 与 Host 同版            | 仍在                                                      | WP11     |
| S12    | 插件 WIT 约束               | 同一小版本内的补丁差异已放行                              | 已完成   |
| S13    | 状态页依赖应用构建          | 仍在                                                      | WP12     |
| K1–K8  | 必须保留的约束              | —                                                         | 不动     |

S12 剩下的情况是 WIT 次版本变化时，纯 JS 插件也会被拒。按 ADR-0284 第 3 条，正式版之前两边一起换，不单独处理。

## 3. 完成标准

| 目标                      | 完成标准                                                                                           |
| ------------------------- | -------------------------------------------------------------------------------------------------- |
| G1 门禁不判错             | 改引用常量里的索引会报错；加注释、改排版不报错；结构变了没升版时 `pnpm db:governance:write` 也拒绝 |
| G2 设置不丢               | 16 个 store 各有一条测试：旧版本号的快照打开后，内容还在                                           |
| G3 聊天不被拖住           | 停在旧版本的接收方能应用普通聊天操作，只暂存含新字段的操作；升级后补齐，结果与直接用新版本一致     |
| G4 无关改动不触发扩展构建 | 改 OCR、LaTeX 等 crate 时扩展任务不运行；改扩展用到的命令入参时检查失败                            |
| G5 改文案不拒连           | 只改命令说明时，旧 Brain 仍能连上新 Host；改权限或入参时拒绝                                       |
| G6 版本只有一个来源       | 把应用版本改成下一个号后，备份、模板、CLI、镜像报告的都是新号，不用再改别处                        |
| G7 作者能选更高升版       | 三个发布入口都能选更高，选更低被拒绝；两处误判各有回归测试                                         |

## 4. 工作包

### 第一批：不与其他会话重叠（已完成）

| 工作包      | 提交                                         |
| ----------- | -------------------------------------------- |
| WP1         | `1b1ca620ae`                                 |
| WP2（前半） | `4d20b2532e`                                 |
| WP3（前半） | `4f02c267e2`                                 |
| WP5         | `4e4b3da3fc`、`62da867980`；docs `c926b0b71` |
| WP6         | `2f34f32e34`                                 |
| WP7         | `bab3894424`；services `384692e`             |
| WP8         | `384b1d350d`；extension `9beee19`            |

提交都在各仓库的本地分支。`integrations/browser-companion.json` 仍锁定旧的扩展提交，所以扩展任务在 CI 里会失败，改动前也是如此。推送扩展后把锁定版本改到 `9beee19` 或更新的提交即可。

**WP1 写下规则**

- `AGENTS.md` 的 “Architecture and safety” 加一条，原文：

  > **Version checks.** Add or keep one only if you can name what a reader would misread, corrupt or wrongly do without it. Otherwise derive the value or drop the check. Before the first stable release only databases, saved settings and synced data must upgrade ([ADR-0284](docs/content/docs/en/adr/0284-a-version-check-names-the-failure-it-prevents.md)).

- `docs/development/SUBSYSTEMS.md` 的 “Cross-cutting hooks” 指向 ADR-0284 和 WP3 的共用函数。
- ADR 状态改为已接受。被修订的五份 ADR 各加一段 Amendment，中英两份都改，随实现它的工作包一起提交：0215 在 WP7，0242 在 WP8，0175 在 WP9，0272 在 WP10，0211 在 WP12。这样 ADR 不会写着还没实现的行为。

**WP2（前半）数据库门禁** · `scripts/gates/check-data-governance.mjs`

- 读取真实的 `CURRENT_SCHEMA`（展开、引用和模板字符串都已求值），由 Dexie 解析成主键和索引，按表名排序写进基线。先测耗时，明显拖慢门禁就改为只解析常量表达式。
- 与 `HEAD` 里的基线比较，不与工作区文件比较。这样连续重写两次也绕不过升版要求。
- 新脚本和新格式的 `docs/data-governance.generated.json` 放在同一个提交，否则门禁会失败。基线按已提交的 `schema.ts` 生成，不带入别人未提交的表。
- 版本号低于 `HEAD`，或结构变了而版本号没升高，检查和重写都拒绝，并列出是哪张表。
- 测试：引用常量里改索引、加注释、换行尾、删表、只升版本号、降版本号、连续重写两次。

**WP3（前半）已存设置** · 14 个不重叠的 store

- 在 `stores/persist-storage.ts` 加共用函数：版本不同时返回已存内容，再按默认值补齐缺的字段，类型不对的字段退回默认值。需要清空的 store 传入明确的声明。
- 目前没有自己的合并逻辑、要一起补的有 7 个：`inbox-layout`、`a2ui`、`terminal`、`external-agent`、`files-library`、`vector`、`log-workspace`。
- 其余 7 个已有合并逻辑，只需保证旧版本的内容能进到那里：`ui-store`、`agent-runtime`、`canvas-layout`、`context-workbench`、`dock-tabs`、`artifact-dock-layout`、`plugin-marketplace`。
- 测试：旧版本快照、缺字段、类型错误、内容损坏、明确清空、按账户存储的 store 切换账户。

**WP5 合并版本来源**

| 项  | 改法                                                                                                         | 要拦住的情况                                |
| --- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------- |
| D1  | 从 `version-sync.mjs` 的目标表移除 `docs/package.json`                                                       | Tauri 版本不一致仍失败                      |
| D3  | 删 `cognia-docs` README 里的 `docs:sync`、`docs:check`，写明现有的生成方式                                   | —                                           |
| R2  | 三个写入点改用 `lib/app-version.ts` 的 `APP_VERSION`                                                         | 读取旧备份时不能用当前版本覆盖原版本        |
| R4  | 期望版本取自 `packages/agent-codebuff/package.json`                                                          | 声明与实际安装不一致仍失败                  |
| R5  | 目录和 RPC 共用一个解析函数；预发布低于同号正式版，`0.85.1-beta.1` 不受支持，`pi 1.10.0` 为已认证            | 低于 0.85.1、空输出                         |
| R6  | 直接导入常量模块，并读取实际安装的 SDK 版本                                                                  | 安装的 SDK 与声明不一致时失败，改引号不失败 |
| R7  | `RUNTIME_IMAGE` 默认值由 `NODE_VERSION` 拼出                                                                 | 自定义镜像不受影响                          |
| R8  | 新增 `pnpm cognia-services:pin <提交>`，一次写入清单和四处引用，再由包管理器刷新锁文件；检查改为读取解析结果 | 任何一处残留旧提交仍失败                    |

**WP6 导入与内置数据**

- S6：`detectFormat` 先让各导入器识别，只有符合旧备份结构时才判为 `cognia-v1`。测试：带 `schemaVersion: 1` 的聊天、真正的 v1 备份、v3、加密信封、两种特征都有的文件。
- S8：工作流、技能、预设、目标模板和团队的 `revision` 改为内容摘要，并从跳过条件里去掉数据库版本号。测试：只升数据库版本不重写、只改模板文案会重写、节点数不变但逻辑变了会重写、写入中断后重试。
- 摘要在每次启动时计算，先测耗时。影响启动就改在构建时生成。

**WP7 账户同步** · `lib/account-sync/data/`

- `tables.ts` 记录每个字段从哪个版本开始同步。现有字段按版本 1–5 的历史填写，新字段不写就编译不过。按属性合并的设置键不低于 3。
- `pusher.ts` 取这一行所有带时钟字段的最高值，`snapshot-producer.ts` 取全部行的最高值。只看单个操作带的字段不够：旧设备暂存了创建操作后，会用下一个操作拼出残缺的行。删除操作取所在表的最低值。`applier.ts` 和 `snapshot-restore.ts` 的判断不变。
- 原样转发的未知字段按当前版本标注。
- 测试固定为 5 的断言，改为各类操作应有的版本。双向重放覆盖：普通聊天、`providerId`、删除、设置合并、快照恢复。
- 在 `cognia-services` 的 `docs/protocols/account-sync-protocol.md` 第 9 节写明发送方规则。服务端不用改。

**WP8 浏览器扩展**

- `check-browser-companion-contract.mjs` 保留客户端和浮层的逐字节比对，删掉整片 Host 源码和 `Cargo.lock` 的摘要。
- 错误码集中写在扩展的 `src/lib/host-error-codes.ts`，每一个都必须仍出现在 Host 源码里。登录相关的类型直接取自 Rust 处理函数，因为生成的接口文档没有写全。
- 新增扩展用到的接口清单：`/api/auth/device/challenge`、`/api/auth/browser/register`、`/api/auth/token`、`/api/auth/socket-ticket`、`/ws/browser-companion`，以及它调用的 `browser_*` 命令。比对入参、返回、错误码、权限和能力声明。清单从扩展源码提取，扩展多用了一个命令时要能发现。
- 用已有的 Rust 契约测试代替在源码里查找 `AGENT_PROFILE` 字符串。只改扩展锁定版本或协议 JSON 时，也要触发这个测试。
- `coverage-changed.mjs`：`browserExtension` 不再等于 `rust`，改为具体路径。
- `cognia-browser-extension` 保留 `provenance/host-contract.json` 作采纳记录，用新检查刷新一次。

### 第二批：与其他会话重叠

这些文件目前有别人未提交的改动。动手前重新查看差异，只提交自己的片段。

- **WP2（后半）** `lib/db/schema.test.ts`：删除 37 条下限断言。
- **WP3（后半）** `stores/artifact/artifact-store.ts`、`stores/plugin-runtime/plugin-store.ts`。
- **WP4 模板** `lib/templates/service.ts` 及测试，另有不重叠的 `packages/plugin-contract/src/lib/templates/contracts.ts` 和三个发布入口。
  - 新增必填且没有默认值的参数、依赖由可选变必需，都算重大变更。
  - `publish` 改为拒绝低于建议的幅度。发布对话框加选择，团队模板设置页改用同一个对话框，不再自动确认。
  - 默认 Host 版本取 `APP_VERSION`，比较改用仓库已有的 `semver`，预发布不再等同于正式版。
  - 更新插件 API 里“必须与建议一致”的说明，补中英文案。

### 第三批：需要编译 Rust

磁盘可用空间到 10 GB 以上再编译。

**WP9 RPC 握手摘要**

- `gen-companion-api.mjs` 生成第二个摘要，去掉分类与资源标题、命令摘要与说明，以及 JSON Schema 里的 `title`、`description`、`examples`。其余字段全部计入。
- `hello`、`hello_ack`、`hello_refused` 改带执行摘要。更新目录、安装包核对、`/healthz` 和 `ETag` 仍用完整摘要。
- 测试：逐个字段改动，确认文案不影响、执行字段必影响。TypeScript 与 Rust 共用 `bridge-frames.json`。

**WP10 回滚下限**

- 删除 `crates/cognia-core/src/deployment.rs` 和 `lib/collab/multi-user-isolation.ts` 里的副本及只有测试在用的比较函数。
- Compose 不再写默认值，由部署 Agent 提供。首个正式版的版本号确定前，下限取 `0.1.0`。
- 部署 Agent 按 SemVer 排序：下限为 `0.1.0` 时，`0.1.0-beta.1` 低于下限。
- 测试：允许回滚、拒绝回滚、无法识别的版本、环境变量调高。

### 第四批：发布流程

**WP11 Agent SDK 分开发版**

- `.changeset/config.json` 的固定组只留三个 Host 包。`@cognia/agent` 的 `optionalDependencies` 仍精确指定一个版本，三个包必须相同。
- 发布前检查：RPC 契约与该 Host 版本记录的不同，而 Host 没有升版，拒绝发布。
- `pack-test.mjs` 增加一步：npm 上有这个 Host 版本时，下载它来跑握手和冒烟测试；没有时明确写出“已跳过”，不能显示为通过。
- 更新 `platform-packages.test.ts` 和 `agent-sdk-release.test.mjs` 里要求同版的断言。

**WP12 状态页产物**

- 应用仓库新增手动触发的流程：构建、运行 `build-status-site.mjs`、打包、按 SHA-256 写入专用分支。
- `cognia-services` 新增锁定文件，写明来源提交、下载地址和摘要。部署时下载、核对摘要、解包，再跑现有的 Worker 测试。独立镜像用同一份产物。
- 摘要不符、文件缺失、包里有多余路径时拒绝部署。回滚就是改回上一个摘要。
- 切换前需要先推送并运行一次流程。这一步要你单独同意，在那之前服务仓库保留现有做法。

## 5. 验证与风险

每个工作包只跑相关测试，不跑全量。提交前跑对应门禁，用户可见的改动附 changeset（WP3、WP4、WP6、WP7）。

| 风险                                   | 应对                                                                 |
| -------------------------------------- | -------------------------------------------------------------------- |
| 换基线格式时，别的会话正在改表         | 基线只按已提交的内容生成；提交前重新核对 `HEAD` 的版本号             |
| 保留了旧设置，但其中的值已经没有意义   | 类型检查之外，由各 store 已有的校验兜底；做不到的 store 明确声明清空 |
| 字段的起始版本填错，旧设备会误用新操作 | 双向重放测试；拿不准的字段按最高版本填                               |
| 收窄后扩展检查漏掉真正的破坏           | 接口清单从扩展源码提取，不靠手写                                     |
| 拆开发版后，SDK 指向不兼容的 Host      | RPC 契约变化必须升 Host；握手时仍会拒绝                              |

**这次不会验证的**：真实手机与桌面的跨版本同步、真实浏览器配对、npm 发布、多租户环境的真实回滚。

## 6. 需要你决定

1. 是否批准第二至四批，或者只先批准其中一批。
2. WP12 切换时，是否同意推送专用分支并运行一次流程。可以到那时再答。
3. 首个正式版的版本号。它决定 WP10 的最终下限，不影响其他工作包。
