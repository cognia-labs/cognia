# Evidence ledger: Cognia 密钥生命周期、环境变量与浏览器资料导入审计

- Status: verifying
- Lane: deep
- Created: 2026-12-01
- Updated: 2026-12-06
- Baseline: local dev 91345118cc2620dc28adb17592d6587515083ff8 with existing working-tree changes
- Related: [Provider 配置审计](./2026-11-14-provider-configuration-mode-audit.md) · [运行环境审计](./2026-11-17-runtime-environment-management-gap-audit.md) · [远程环境与 SSH 审计](./2026-11-28-remote-local-env-and-ssh-gap-audit.md)

## 审计结论

Cognia 已有模型密钥分离存储、Host 密封凭据、项目环境变量引用、浏览器密码库和网站 Cookie 导入。当前缺口集中在从添加到实际使用的衔接，以及更换、删除和恢复时多份存储之间的一致性。**先处理 Web 密钥回退、搜索密钥的本地存储、项目 Secret 的授权与创建入口，再扩展浏览器导入能力。**

本次以 2026-12-01（Asia/Shanghai）本地 `dev` 工作树为准。涉及 `lib/db/settings.ts` 的既有增量是 WebDAV 时间戳，本文标注使用工作树行号。Provider 和运行环境的历史台账保留原范围，本台账覆盖跨凭据类型的生命周期。调查使用库单测和合成数据，未读取真实浏览器资料或凭据，未调用真实 Provider，未修改产品代码。

## 功能现状

| 用户想做的事                | 当前入口与边界                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 给模型填 API key            | 模型配置的凭据从设置行拆出，按账号数据库和运行目标存放。桌面用本机秘密存储，移动端用 Keychain/Keystore，Web 按锁定状态走账号 Vault 或设备包装的 IndexedDB，Headless Host 用服务存储。模型配置、订阅 OAuth、Host 密封密钥各有独立的所有权。参见 [ADR-0256](../content/docs/en/adr/0256-provider-credentials-leave-the-settings-row.md) 和 [存储实现](../../lib/settings/provider-secret-store.ts#L98)。                                                             |
| 给 Host 配凭据              | 设备详情的 Host Secrets 显示类型、归属及写入来源，受租约保护的手工添加支持 Provider key 与 Git token，Connector 凭据走所属连接流程。服务连接已有连接与消费授权分离的设计，可作为新增绑定的参考。参见 [Host Secrets 页面](../../components/devices/host-secrets/host-secrets-section.tsx#L78) 和 [ADR-0246](../content/docs/en/adr/0246-a-business-plugin-reaches-a-service-through-a-granted-connection.md)。                                                      |
| 把密钥作为环境变量用        | CLI 读取若干已知模型、搜索和订阅环境变量，并能提供来源元数据。项目环境编辑器保存普通变量与 Keyring 引用，setup/action 在实际执行 Host 上解析引用并注入脚本，返回的 stdout/stderr 对解析值做精确替换。Mise 安装阶段明确拒绝这些变量与引用。参见 [CLI 配置加载](../../cli/src/config/load.ts#L361)、[项目编辑器](../../components/settings/project-environment-manager.tsx#L979) 和 [Host 执行](../../crates/cognia-companion-rpc/src/project_environment.rs#L491)。 |
| 从浏览器迁移已保存密码      | 桌面密码库支持本机 Chromium 系及 Firefox Profile，另有 Chrome、Firefox、Safari、1Password、Bitwarden、LastPass 和通用 CSV。导入值在 Rust 路径写入本机库，UI 获取计数。查看、复制与导出另外验证 OS 用户在场。参见 [密码库命令](../../src-tauri/src/browser/passwords.rs#L305) 和 [CSV 格式](../../crates/cognia-browser-cookies/src/passwords/csv.rs)。                                                                                                             |
| 复用浏览器登录态            | 桌面可导入当前站点、选定站点或全量 Cookie，目的地为嵌入浏览器或 Cognia 本地 Chromium 会话。云端入口说明不可用。多站点、本地 Chromium 导入要求 OS 用户在场，Cookie 值由 Rust 及受限运行时通道处理。参见 [Cookie 导入命令](../../src-tauri/src/browser/cookie_import/mod.rs#L216) 和 [云浏览器操作](../../components/browser/remote-browser-preview.tsx#L1257)。                                                                                                     |
| 给 MCP、工作流或 SSH 配凭据 | MCP 保存时将识别出的敏感配置转换为 SecretRef，并可在备份中列出需要恢复的引用。工作流编辑器管理引用，由运行时解析。本机 SSH 密码与私钥口令走独立本机命名空间。参见 [MCP 持久化](../../lib/db/mcp-servers.ts#L129)、[MCP 导出](../../lib/mcp/credentials.ts#L94)、[工作流执行](../../lib/workflow/runtime/step-executor.ts#L357) 和 [SSH 凭据](../../lib/terminal/ssh-credentials.ts#L14)。                                                                          |

## 发现与优先级

### F1 · P1 · Web Vault 解锁后可能读回轮换前的密钥

**合成复现。** Vault 解锁时保存 V1，锁定期间保存 V2。V2 写入设备存储，Vault 仍保留 V1。重新解锁后，读取先返回 Vault 中的 V1，设备中较新的 V2 只有在 Vault 缺条目时才会被考虑。使用全新的 settings resolver 并传入 V2 的指针，仍得到 V1。锁定期间删除也只清设备副本，解锁后的底层存储仍能读到旧 Vault 副本。正常删除最后一个密钥还涉及设置行指针移除，底层残留的复现不能直接推导该场景会在 UI 重新显示密钥。 [Web 双存储](../../lib/settings/web-provider-secret-store.ts#L161) · [revision 解析](../../lib/settings/provider-secret-store.ts#L163)

建议以有效版本和删除标记裁决读取，覆盖锁定写入、解锁迁移、删除、第二个标签页和迁移中断。恢复逻辑应明确区分中断后的待提交版本与旧副本。

### F2 · P1 · 密钥分离存储未覆盖所有消费面

**合成复现与源码确认。** 同一设置对象的模型 key 被移出持久化行，搜索 Provider 的单 key 和 key pool 仍在 `publicRow.searchProviders`。搜索设置真实保存入口走 `saveSettings`，最终写入 Dexie 的 `settings`，而该表分类为 `metadata-only`。因此不能给予搜索 key 与模型 key 相同的应用层静态保护承诺。CLI 的手动凭据文件另走 JSON 与 0600 权限，在支持 Unix 模式的平台上限制文件访问，但文件内容仍是明文。ADR 提到的语音与代理属于后续逐字段盘点范围，此次未逐个验证。 [设置分离](../../lib/settings/provider-secret-split.ts#L52) · [搜索设置写入](../../stores/settings/settings-store.ts#L1328) · [持久化事务](../../lib/db/settings.ts#L719) · [保护类别](../../lib/data-governance/content-protection-baseline.json#L315) · [CLI 凭据文件](../../cli/src/config/credentials.ts#L57)

### F3 · P1 · 项目界面的「添加密钥」仅添加引用，缺少创建与验证

**源码确认。** Secrets 编辑器只收变量名和自由文本引用。仓库要求的 Secret 是否缺失，取决于是否配置同名变量引用。目标 Host 上的值是否存在、当前是否可读，要等脚本运行才知道。普通 Variables 会把文字值写进项目环境行，该表同样为 `metadata-only`。没有在该编辑器找到级联的密钥选择、创建、批量导入或无值预检。CLI 继承父进程中的已知环境变量属于另一条路径。 [编辑和添加](../../components/settings/project-environment-manager.tsx#L979) · [缺失判定](../../lib/project-environment/workspace-config.ts#L326) · [项目环境写入](../../lib/db/project-environments.ts#L34) · [运行时查询](../../crates/cognia-companion-rpc/src/project_environment.rs#L521)

建议补目标 Host 上的创建与选择流程，保存前返回「已绑定 / 引用不存在 / 无权限 / 存储锁定」等无值状态。后续支持显式选择的 `.env` 导入，预览变量名、作用域、覆盖策略和拒绝原因，密钥落库后才保存引用。普通变量入口可以对疑似凭据给出转换提示，仍允许合法的非秘密变量。

### F4 · P1 · 项目脚本执行权限与单条凭据的使用权限没有独立绑定

**源码确认，影响范围待运行验收。** Companion 命令元数据要求 `workspace.write` 和交互批准，RPC 验证工作区路径。执行器将引用交给同一个 Host 的 Connector keyring 查值。在这条调用链中，没有看到把某个引用授权给指定 workspace、脚本或调用者的独立校验。读取限制在 Connector 服务命名空间，现有工作区授权、交互批准与 stdout/stderr 脱敏仍生效。当前证据只确立缺少单条绑定，未验证任意设备、租户或 Host 可使用他人的凭据。 [命令能力与批准](../../crates/cognia-companion-contract/src/generated/known_commands.rs#L1247) · [RPC](../../crates/cognia-companion-rpc/src/rpc/filesystem.rs#L596) · [执行器](../../crates/cognia-companion-rpc/src/project_environment.rs#L521) · [Connector keyring](../../crates/cognia-connectors/src/keyring.rs#L75)

建议给项目 Secret 独立命名空间与绑定关系。在 Host 上以 workspace、环境、执行类型和授权主体为边界解析，在创建进程前失败。日志脱敏是补充控制。命令使用密钥后产生的文件、调用或后代进程应在该任务的授权模型内考虑。

### F5 · P1 · 「清除所有数据」的结果未覆盖所有凭据清理

**源码确认。** `clearAll()` 删除账号数据库并请求删除对应模型密钥，但没有读取 `forgetProviderSecretsForDatabases` 返回的失败列表。清理预览数据只清嵌入 WebView 的公开站点 Cookie 与少数首选项。桌面密码库独立于账号数据库，用本机秘密存储，当前清理路径没有调用它，也没有清理同一用户创建的本地 Chromium 会话 Cookie。待实机确认 UI 对本机或共享密码库的范围承诺。 [Clear all](../../lib/data/clear.ts#L244) · [删除结果](../../lib/settings/provider-secret-store.ts#L225) · [清理范围](../../lib/browser/preview-data.ts#L34) · [密码库存储](../../src-tauri/src/browser/passwords.rs#L67) · [本地 Chromium 清理接口](../../lib/browser/local-chromium-engine.ts#L425)

建议清理页面列出会清除的对象与影响范围，区分当前账号、当前浏览器会话和整个设备。记录每个后端清理结果，提供失败重试。设备级密码库若有共享设计，保留它也应作为可见选项。

### F6 · P2 · 密码导入直接覆盖冲突，无法区分部分写入失败

**源码确认，已有 Rust 测试覆盖更新语义。** 相同 origin、realm 与用户名时，导入会直接更新密码。界面在写入之后显示 imported/updated/skipped，没有写入前预览、逐项冲突选择或批次撤销。Vault 的写入异常和相同内容都被归到 `skipped`。CSV 导入页没有提示用户如何处理导入后仍留在磁盘上的明文文件。 [匹配与覆盖](../../crates/cognia-browser-cookies/src/passwords/vault.rs#L277) · [导入计数](../../crates/cognia-browser-cookies/src/passwords/vault.rs#L393) · [CSV 导入 UI](../../components/browser/vault/browser-password-import-dialog.tsx#L196)

建议默认保留已有密码，冲突由用户明确选择。显示新增、已存在、冲突、不可导入和写入失败计数。保留最少的无密钥批次元数据，用于诊断与安全撤销。CSV 入口提示不要共享原文件，并在导入后给出删除指引。

### F7 · P2 · 浏览器登录态导入的确认强度、兼容报告和资料范围不一致

**源码确认，平台矩阵待验收。** 一次性 consent 与设置开关由 UI 执行。嵌入浏览器单站点导入的 native 命令没有与当前页面绑定的目标校验，也不走 OS 在场验证。同模块的单站点清除已实现当前 host 一致性校验。直接导入浏览器密码的命令检查主窗口，Cognia 自己的 OS 在场验证用于查看、复制及导出。Cookie 导入会报告 App-Bound 跳过，但 Chromium 分区 Cookie、Firefox 非默认上下文，以及其他类型的站点存储不在完整迁移覆盖内。当前浏览器入口中找到了本机密码和 Cookie 导入、已有访问历史，以及对云浏览器的明确限制。未找到书签、历史、地址或完整 Profile 的迁移向导。 [UI 同意逻辑](../../components/browser/cookie-import/browser-cookie-import-dialog.tsx#L466) · [native 导入与确认](../../src-tauri/src/browser/cookie_import/mod.rs#L216) · [native 清除对照](../../src-tauri/src/browser/cookie_import/mod.rs#L350) · [密码 Profile 导入](../../src-tauri/src/browser/passwords.rs#L310) · [Chromium 范围](../../crates/cognia-browser-cookies/src/chromium.rs#L140) · [Firefox 范围](../../crates/cognia-browser-cookies/src/firefox.rs#L174)

建议将浏览资料、网站密码和浏览器会话作为用户可单独选择的能力。会话默认按站点，对批量迁移有明确额外确认，连接云端时引导在独立浏览器里重新登录。原生边界应复查目标和操作同意，让受保护内容走明确受支持的重新登录或导出路径。书签和历史导入的实施优先级取决于 Cognia 是否承担通用浏览器迁移。

### F8 · P2 · 密钥恢复、使用可见性和轮换流程各自独立

**源码确认及产品缺口。** Host Secrets 已有来源和移除，模型可用 key pool，服务连接有消费授权与撤销机制。查阅的跨域入口缺少「这个值由谁持有、哪个运行目标和功能在使用、验证时间、轮换状态、撤销影响」的统一只读视图。备份默认不勾选 API key 并默认加密，用户可以另选明文并通过确认。导入包含模型密钥的备份时，密钥 blob 在主数据库事务前写入。后续事务失败后的版本一致性尚无故障注入结果，单凭调用顺序不能判定用户会必然丢失密钥。 [Host 元数据](../../components/devices/host-secrets/host-secrets-section.tsx#L136) · [服务生命周期](../../lib/external-services/lifecycle.ts#L199) · [默认备份选项](../../components/settings/data/tabs/backup-restore-tab.tsx#L90) · [明文确认路径](../../components/settings/data/tabs/backup-restore-tab.tsx#L194) · [先写凭据再恢复](../../lib/data/apply-package.ts#L554)

建议用安全元数据统一列表，保留各类凭据现有保管位置。备份前说明可移植、需重新登录、需重新绑定的对象，含密钥包采用强制加密。先实现手动换新、验证、切换和旧值回收。仅在上游明确支持时做服务端撤销、短期令牌和自动轮换。对失败恢复补故障注入，验证恢复失败时旧凭据继续可用。

## 业内实践对照

| 实践                                                                                                                                                                                                                                                                                                                 | Cognia 可以采用的部分                                                                                               |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| 1Password `op run` 将引用解析到子进程，限定生命周期，默认遮蔽 stdout/stderr，可通过服务账号限制使用范围。 [1Password CLI](https://www.1password.dev/cli/reference/commands/run)                                                                                                                                      | 项目执行已有按需注入和输出遮蔽。补上在产品里安全创建/选择、绑定单条凭据、运行前检查，并明确命令与子进程的使用范围。 |
| GitHub Codespaces 将开发 Secret 授权到账号选定仓库、仓库或组织范围，并说明何时注入。 [GitHub Codespaces Secrets](https://docs.github.com/en/code-security/reference/secret-security/secret-types)                                                                                                                    | 以 workspace、环境和目标 Host 显式授权，添加时就展示生效位置和时机。                                                |
| Mozilla Firefox 迁移向导可按资料类型选择。1Password 的 Chrome 迁移说明列出会导入的数据和遗留明文 CSV 的处理。 [Mozilla 浏览资料导入](https://support.mozilla.org/en-US/kb/import-data-another-browser) · [1Password Chrome 迁移](https://support.1password.com/import-chrome/)                                       | 分开展示书签/历史、密码和登录会话。先预览范围、目标、冲突及跳过原因，后提供验收和清理。                             |
| Chrome 为受保护 Cookie 使用 App-Bound 模型。Playwright 将浏览器认证状态作为高敏感工作文件管理。 [Chrome App-Bound Encryption](https://security.googleblog.com/2024/07/improving-security-of-chrome-cookies-on.html) · [Playwright Authentication](https://playwright.dev/docs/auth)                                  | 延续本机受控导入、隔离自动化档案和按站点清除，优先支持用户重新登录。                                                |
| OWASP 关注最小权限、审计、轮换、撤销、恢复。AWS Secrets Manager 显式区分当前、待切换和前一版本。 [OWASP Secrets Management](https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html) · [AWS 版本标签](https://docs.aws.amazon.com/secretsmanager/latest/userguide/whats-in-a-secret.html) | 用清晰的版本与删除语义治理 Provider 密钥，记录无值的使用与变更事件。                                                |
| OAuth 安全 BCP 给出令牌最小权限、撤销和刷新令牌轮换或绑定的边界。 [RFC 9700](https://datatracker.ietf.org/doc/html/rfc9700)                                                                                                                                                                                          | 连接类优先用官方 OAuth，按上游支持映射消费授权和断开动作。API key 或 Cookie 仍按各自生命周期处理。                  |

## 处理顺序与验收

1. **存储与清理。** 先修 F1、F2、F5。验收条件是锁定保存、重复解锁、并行窗口和中断恢复都以预期 revision 为准。删除可追踪全部选中的后端，预期密钥从设置导出、日志和普通持久化行消失。
2. **项目 Secret。** F3 和 F4 一起做。验收条件是用户在同一入口能创建、选中、预检并绑定到目标 Host。无凭据授权的另一个 workspace 或调用者被 Host 拒绝。导入、分派、错误、日志和备份用合成标记验证。
3. **浏览器迁移与生命周期。** 补 F6–F8 的预览、冲突处理、结果报告、源文件清理和轮换状态。验收范围至少覆盖 macOS Chrome/Safari、Windows Chrome App-Bound、Firefox Primary Password、Linux 的 OS 在场，以及嵌入与本地 Chromium 的清理。

## 2026-12-01 对抗性复核

基线为本地 `dev` 的 `f344031660affcd36338d0a18a85b0c625287f08` 及同期工作树。备份和本地浏览器运行时存在其他任务的未提交改动，下列证据使用工作树行号。三个只读独立审查分别覆盖备份与迁移、Host/代理凭据、浏览器原生路径。用户选择本轮只做独立审查。每条结论以当前调用链或合成检查重新裁决。

### 备份、存储及运行时

| ID  | 级别与证据                  | 新发现和用户影响                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F9  | P1 · 故障注入               | **恢复失败仍切换现用 API key。** 勾选凭据后，恢复先替换 blob，随后执行 Dexie 事务。同库读取容忍 blob revision 与设置指针不匹配。用 fake IndexedDB 让后续角色表插入失败后，恢复返回错误，singleton 行回滚到旧数据，`getSettings()` 仍返回备份中的合成 key。未勾选凭据及已有设置下的 skip 路径有守卫。将密钥写入暂存 revision，并与恢复提交关联。 [恢复写入顺序](../../lib/data/apply-package.ts#L554) · [密钥合并](../../lib/db/settings.ts#L395) · [解析容错](../../lib/settings/provider-secret-store.ts#L163)                                                                         |
| F10 | P1 · 源码确认               | **恢复凭据写入目标可能随账号或运行目标切换。** 主恢复捕获旧 scope，提前合并密钥时没有传入该 scope，合并在异步队列中取届时的全局 `getDb()`。随后主事务读到切换并拒绝时，错误数据库上的副作用可能已经发生。应贯穿使用同一 scope，并在存储副作用前后复查有效性。 [捕获目标](../../lib/data/apply-package.ts#L443) · [未传 scope 的调用](../../lib/data/apply-package.ts#L562) · [合并选择数据库](../../lib/db/settings.ts#L395)                                                                                                                                                            |
| F11 | P1 · 合成复现               | **通用 Web Keyring 的内存值没有账号归属。** TTS 使用模块级实例与固定 provider 名。没有活动 Vault 时保存的合成值，之后通过同一实例读取时，被写入另一个账号的模拟 Vault。AES 加密本身仍绑定 Vault 账号，错误发生在选择要写入哪个账号之前。需在写入内存时绑定账号与作用域，仅允许同账号晋升，或在切换时丢弃。真实账号切换 UI 尚未验收。 [通用 Vault adapter](../../lib/credentials/keyring-store.ts#L169) · [TTS 实例](../../lib/tts/keyring.ts#L84) · [Web 保存](../../lib/tts/keyring.ts#L197)                                                                                           |
| F12 | P1 · 合成复现               | **Web MCP 保存检查通过，随后用相同引用无法连接。** 在 Vault 未解锁的 Web 存储路径，写入和回读验证复用同一个内存实例。真实服务器保存随后写入引用，解析默认新建实例，拿不到现存值。合成检查验证了“迁移成功、立即解析失败”。应在提交引用前验证可从独立实例读取，或明确要求先解锁相应 Vault。 [写入并验证](../../lib/mcp/credentials.ts#L72) · [保存 MCP 行](../../lib/db/mcp-servers.ts#L127) · [独立解析](../../lib/mcp/credentials.ts#L233)                                                                                                                                              |
| F13 | P1 · 源码确认               | **切换 Host 后，旧凭据草稿、确认和列表仍可能用于新 Host。** 两个可管理的 Host 共用按 section id 复用的组件。表单没有按 Host 重置，保存使用当前 hostId。列表刷新前仍保留前一 Host 的 entries，等待审批的旧回调也可能在新 Host 标签下触发。租约对本次请求的目标校验仍有效。UI 应按 Host 键控表单和异步结果，并作废旧确认。 [面板复用](../../components/devices/device-detail.tsx#L320) · [表单与租约](../../components/devices/host-secrets/host-secrets-section.tsx#L136) · [列表保留](../../hooks/remote-host/use-host-secrets.ts#L33)                                                  |
| F14 | P1 · 源码确认               | **Host 密封 Provider key 按 Provider ID 匹配，使用请求里的 endpoint。** 配对 owner 路径先生成 Host key 占位，保留 Provider 设置里的自定义地址。Host 仅按 Provider 名补 key，Sidecar 把补入的 key 与原 endpoint 一起使用。现有协议识别与成员权限检查仍生效，缺少对密封凭据的 endpoint 绑定。同一 Provider 自定义 endpoint 不应在未重绑定时自动接收该 key。 [Provider options](../../lib/ai/providers/provider-attempt-options.ts#L393) · [Host 填值](../../crates/cognia-companion-rpc/src/rpc/chat.rs#L853) · [Sidecar 保留 endpoint](../../crates/cognia-sidecar/src/commands.rs#L238) |
| F21 | P2 · 合成指纹检查与源码确认 | **同名引用的密钥换新或失效不会使 setup reuse 失效。** 签名只记变量名和引用名。没有变化的输入文件和仍存在的输出可使执行器直接报告复用成功，跳过 Host 取值与缺失检查。受影响的是依赖密钥生成输出的、启用了复用的 setup。建议用 Host 提供的无值 generation，或声明该类 setup 每次预检。 [setup 签名](../../lib/project-environment/setup-reuse.ts#L152) · [复用提前返回](../../lib/project-environment/executor.ts#L460)                                                                                                                                                                   |
| F27 | P2 · 源码确认               | **桌面热备份验证会忽略共享目录校验失败。** 验证 primary 成功后，额外 root 的 Err 被丢弃。Tauri 会把包含 scheduler 元数据的共享目录加入验证，UI 仍能显示所有数据库通过。应按 root 明细报告完整成功、部分成功或失败。 [组合验证](../../crates/cognia-companion/src/backup.rs#L1767) · [共享目录来源](../../src-tauri/src/lib.rs#L617) · [成功提示](../../components/settings/data/desktop-hot-backup-card.tsx#L90)                                                                                                                                                                        |

### 浏览器凭据

| ID  | 级别与证据                  | 新发现和用户影响                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --- | --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F15 | P1 · 源码与本地锁定依赖确认 | **自动填充失败的诊断可能携带密码。** 登录字段变得不可填写时，`ElementHandle.fill` 的调用日志可能附上原输入。当前 workspace-runtime 使用 Playwright Core 1.63.0，已核对该版本本地代码的 fill 日志和错误拼接。运行时将原始错误消息回传，浏览器工具的错误路径可以把它变成工具结果。未验证真实密码进入日志、客户端或模型调用。应在敏感操作边界只返回稳定错误码和脱敏上下文。 [填充调用](../../services/workspace-runtime/src/browser-service.mjs#L4133) · [错误序列化](../../services/workspace-runtime/src/runtime-server.mjs#L627) · [工具结果](../../plugins/browser-tools/src/index.ts#L385) |
| F16 | P2 · 源码与现有测试确认     | **User Chrome 被列为可导入，但运行时拒绝写入。** 前端将该模式映射到本地 sink，native 在目标拒绝之前完成用户在场和来源读取，runtime 只允许 Cognia 本地模式写入。应在任何在场提示或来源读取前拒绝该目的地。 [前端路由](../../components/browser/cookie-import/browser-cookie-import-dialog.tsx#L55) · [读取时机](../../src-tauri/src/browser/cookie_import/mod.rs#L248) · [运行时拒绝](../../services/workspace-runtime/src/browser-service.mjs#L3905)                                                                                                                                         |
| F17 | P2 · 源码与现有测试样例     | **部分 Cookie 导入的成功域名可能归错。** 本地运行时可在逐条重试时接收任意子集，只返回数量；Rust 取输入的同长度前缀汇总域名，也未传递运行时的 skipped 计数。现有测试含中间条目跳过、后续条目成功的序列。应返回不含 Cookie 值的接受标识或正确分域统计。 [逐条重试](../../services/workspace-runtime/src/browser-service.mjs#L3920) · [前缀截断](../../src-tauri/src/browser/cookie_import/mod.rs#L208)                                                                                                                                                                                         |
| F18 | P1 · 合成复现               | **在子域名导入的登录态，点「退出此网站」可能清不掉。** 单站点导入可包含适用的父域 Cookie。前端清除调用传当前子域名，本地 Chromium 按该子域及其后代匹配，留下父域项。独立 stdin 检查用合成 Cookie jar 运行真实 clear 方法确认了保留。嵌入浏览器使用另一套域范围。需用同一站点边界来定义导入和清除，并清楚说明范围。 [导入范围](../../crates/cognia-browser-cookies/src/scope.rs#L47) · [清除参数](../../components/browser/browser-cookie-import-action.tsx#L108) · [本地匹配](../../services/workspace-runtime/src/browser-service.mjs#L416)                                                 |
| F19 | P2 · 源码确认               | **一条过期或写入失败的保存密码提示可卡住队列。** Native 在解析时先取走待处理项。页面对失败只提示错误，队首只在成功时移除。native 已明确该项不存在时，重试或关闭仍会继续失败，后续提示无法显示。应区分已失效和可重试，终态自动出队。 [native 取走待处理项](../../src-tauri/src/browser/passwords.rs#L705) · [页面队列](../../components/browser/vault/browser-save-password-prompt.tsx#L129)                                                                                                                                                                                                  |
| F20 | P2 · 故障窗口的源码确认     | **更新已有密码分两步，失败后可能半提交。** Vault 先改密钥记录，再改元数据。后者写失败时返回错误，但密钥已更新。连同用户名更新时，可留下旧用户名配新密码。已有测试验证的是新增记录失败后的清理。应将更新做成同一事务，或明确回滚并验证。 [已存在导入更新](../../crates/cognia-browser-cookies/src/passwords/vault.rs#L287) · [手动编辑](../../crates/cognia-browser-cookies/src/passwords/vault.rs#L349)                                                                                                                                                                                      |

### CLI 与中继凭据

| ID  | 级别与证据    | 新发现和用户影响                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| --- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| F22 | P2 · 合成复现 | **两个 CLI 写操作均成功，仍能丢掉其中一个更新。** 模型与搜索凭据分别读取、编辑并整文件覆盖同一个 JSON。通过注入内存文件系统交错，两次写入均成功，先完成的搜索 credential 被较早读取的模型快照覆盖。真实文件写入也没有临时文件原子替换。建议加跨进程锁并原子替换，失败保留旧文件。 [模型写入](../../cli/src/config/credentials.ts#L96) · [搜索写入](../../cli/src/config/credentials.ts#L200) · [真实文件写入](../../cli/src/config/credentials.ts#L41)                                                                                     |
| F23 | P2 · 合成复现 | **CLI 凭据文件损坏时，错误可能包含密钥片段。** 在 Node 26.12.1 的模拟读入中，JSON 解析错误回带无害合成片段，生产入口把解析错误文本贴到诊断。应仅保留文件类别、位置和修复提示，排除原始字段、源片段和内部错误文本。 [错误构造](../../cli/src/config/credentials.ts#L59) · [CLI status 输出](../../cli/src/cli/auth-command.ts#L171)                                                                                                                                                                                                         |
| F24 | P1 · 源码确认 | **桌面推送会覆盖 CLI 独立账号，最后一把桌面密钥删除后又可能留下旧副本。** 推送从桌面默认 provider 条目重建整个文件，覆盖 CLI 自己的命名账号和搜索凭据；结果为空时直接跳过写入。native 写路径在写文件后才尝试收紧权限。应只更新由桌面管理的条目，并同步删除相应条目，采用 owner-only 创建和原子替换。 [构建与推送](../../lib/cli-bridge/push-credentials.ts#L44) · [空分支](../../lib/cli-bridge/push-credentials.ts#L124) · [CLI schema](../../cli/src/config/schema.ts#L1322) · [native 写入](../../src-tauri/src/cli_bridge/mod.rs#L521) |
| F25 | P1 · 源码确认 | **切换 TURN 供应商时，桌面可能继续使用上一家的 token。** 类型切换保留已有引用或输入。native 从保留快照中择取 token 字段，然后按当前 kind 路由到固定的 Cloudflare 或 Twilio endpoint。Web 实现已有按对应字段校验。切换供应商时应清空待填值并要求重新绑定，native 强制类型与引用一致。 [切换与输入](../../components/settings/companion/webrtc-card.tsx#L420) · [保存复用引用](../../components/settings/companion/webrtc-card.tsx#L784) · [native 解析](../../src-tauri/src/turn_provision.rs#L80)                                          |
| F26 | P2 · 源码确认 | **TURN 续签失效后，过期配置可能继续下发。** 续签失败保留 last-good。同步快照没有到期信息，客户端无法判断共享凭据已过期。影响需要 TURN 中继的连接，实际结果取决于供应商及客户端 ICE 重建。建议保存并下发到期时间，过期后标记中继不可用并提示续签。 [续签缓存](../../lib/credentials/turn-provisioning-cache.ts#L53) · [Host 同步状态](../../lib/signaling/provisioned-turn-state.ts#L10) · [同步投影](../../lib/sync/desktop-sync-source.ts#L1724)                                                                                          |

### 凭据撤销与同身份复用

| ID  | 级别与证据    | 新发现和用户影响                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| --- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F28 | P1 · 源码确认 | **保留的 AI SDK 会话可能继续使用上一轮凭据。** 同 Provider 和运行面复用时，Host 将新 turn 的身份与动态上下文传给现有循环，未更新凭据。AI SDK 从会话启动时的选项取值。更换同 Provider 账号或删除 Host 密钥后，新的请求可继续沿用旧身份，直至会话重新创建或上游撤销使旧值失效。每回合重建的运行模式避开该分支。建议以无值凭据身份或 generation 控制会话复用，换新与撤销时必须重新解析。 [复用检查](../../sidecar/src/host/sessions/lifecycle.ts#L234) · [转发回合](../../sidecar/src/host/sessions/lifecycle.ts#L342) · [凭据捕获](../../sidecar/src/runtimes/ai-sdk/index.ts#L1349) |
| F29 | P1 · 源码确认 | **撤销配对设备后，无人值守运行面可能继续使用缓存的密封 key。** 设备撤销删除符合规则的 Host 密钥，但此路径发布生命周期帧，密钥 overlay 只监听密钥变更帧。对应值可能残留到下一次刷新或重启。远端 RPC 直接查存储，影响集中于依赖缓存的本地执行。撤销应触发可验证的缓存失效并在用前检查。 [设备撤销](../../crates/cognia-companion/src/device_lifecycle.rs#L229) · [帧发布](../../crates/cognia-companion/src/device_lifecycle.rs#L272) · [缓存监听](../../lib/host-secrets/provider-key-overlay.ts#L120)                                                                              |
| F30 | P2 · 源码确认 | **切换到同 URL 的另一标签页时仍能点击上一页的自动填充提示。** 新检测依赖页 ID，旧状态仅根据 URL 渲染。新检测完成前，旧账号提示可能被发送到新的标签页。后端已有 origin 与凭据 ID 检查，风险主要是同站点选错标签页和审批上下文过期。提示应绑定 session、page 和导航版本，忽略旧请求结果。 [检测与点击](../../components/browser/vault/browser-autofill-prompt.tsx#L108) · [目前只覆盖不同 URL](../../components/browser/vault/browser-autofill-prompt.test.tsx#L170)                                                                                                                 |
| F31 | P1 · 源码确认 | **桌面保存在安全存储的静态 TURN 凭据，经配对同步后在手机普通设置行落地。** 发送端解析凭据引用，再将原值放进由 Host 授权的配对同步。接收端把列表写入 Dexie settings。配对通道有既有授权与传输保护，缺口在手机接收后的静态存储。接收时应先封存到目标端安全存储并写引用，明确哪些凭据允许同步。 [ADR 安全存储承诺](../content/docs/en/adr/0021-webrtc-datachannel-wan-transport.md#L114) · [同步发送](../../lib/sync/desktop-sync-source.ts#L1776) · [接收持久化](../../lib/sync/handlers/app-settings.ts#L98)                                                                        |
| F32 | P2 · 源码确认 | **编辑 TURN 时无效的行可能被当作删除。** 保存流程提示无效行并继续只写入有效行。曾经工作的一行若编辑后无法解析，会从新列表消失，随后可能清掉旧引用。真正的提交失败已有回滚保护，问题出在输入失败仍继续提交。应拒绝保存或要求用户明确确认删除无效行。 [保存](../../components/settings/companion/webrtc-card.tsx#L230) · [无效行过滤](../../components/settings/companion/webrtc-card.tsx#L915)                                                                                                                                                                                      |

### 复核后的优先顺序

1. **先守住账号、Host、endpoint 和日志边界。** F9、F10、F11、F13、F14、F15、F25、F28、F29、F31 优先于扩大导入范围。验收用可识别的合成标记覆盖失败、切换、延迟回调及多副本中的未授权目标。
2. **再补引用可用性与撤销的一致性。** 把 F1、F5、F12、F18、F24 放进保存、换新、删除、重启、另一个客户端读回的验收。环境 setup 使用无值版本校验或预检。
3. **最后修结果反馈和写入一致性。** 明确区分浏览器导入中的跳过、写入失败和成功项；密码库与 CLI 写入错误须保留可用旧状态；备份页按实际验证范围显示结果。

### 复核验证

- Node 26.12.1 直接加载工作树源码。注入内存 Vault、文件系统和 Hash I/O，确认 F11、F12、F21、F22、F23 对应的五个观察。F21 只覆盖指纹与复用判断，真实 Host setup 尚未执行。
- 独立 Jest 故障注入使用 fake IndexedDB、内存密钥存储和抛出合成错误的 Dexie `characters.creating` 钩子。通过的 1 个测试断言了 F9 的反例。数据库事务拒绝，持久化 settings 仍为原行，生产读取返回备份值。
- 独立浏览器审查使用内存 Cookie jar 检查真实 `RemoteChromiumService.clearCookies`，F18 的父域记录保留。另有 5 个现有 jsdom 套件 67 项通过，以及 3 项选定的本地运行时模拟测试通过。
- 主审分两条命令执行。聚焦 Jest 11 套件 308 项通过，覆盖 CLI、项目 setup、MCP、Web Keyring、恢复、Host Secrets 和浏览器提示。浏览器 Runtime Cookie 筛选 2 项通过。两组回归与独立套件有交集。Jest 出现已有的内存 Keyring 提醒和 jsdom 导航诊断，测试无失败。
- 真实模型与 TURN 服务、跨设备会话、浏览器 Profile 及原生端到端路径仍待验收。合成值未用于外部网络请求，审查没有调整实际存储或凭据。

## Original request

> [$evidence-driven-dev](/Users/bytedance/Project/cognia-next/.agents/skills/evidence-driven-dev/SKILL.md) 帮我分析一下现在的密钥管理等功能（包括浏览器资料导入，环境变量密钥添加之类的各种问题）的缺口，看看差什么功能，或者存在什么问题，并且对照业内的优秀实践

## Knowledge

| ID  | Statement                                                                       | State       | Basis                                                             | Depends on |
| --- | ------------------------------------------------------------------------------- | ----------- | ----------------------------------------------------------------- | ---------- |
| G1  | 建立当前凭据管理和浏览资料导入的能力图、缺陷、优先级及行业对照。                | Agreed      | 原始请求，2026-12-01。                                            | -          |
| C1  | 审计使用工作树、合成数据和公开文档。真实账户、浏览器 Profile 和生产配置不参与。 | Observed    | 本地工作树和工具调用范围，2026-12-01。                            | -          |
| H1  | 缺口主要是现有安全能力分散，部分还是实际的持久化、授权或恢复问题。              | Verified    | V1–V3 的合成对照及 F3–F8 的实际调用链。                           | O1, O2, O3 |
| H2  | 环境变量及浏览器导入从入口到执行均缺失。                                        | Invalidated | CLI 配置、ProjectEnvironment 的 Host 注入、桌面双导入路径均存在。 | O3, O4     |
| O1  | Web 双存储有跨锁状态版本回退与底层删除残留。                                    | Verified    | F1，合成 node 覆盖带 revision 的生产 resolver。                   | -          |
| O2  | 搜索 API key 和 key pool 仍进入普通设置行。                                     | Verified    | F2，生产 splitter 合成对照，持久化源码。                          | -          |
| O3  | 项目编辑器创建引用，Host 在执行时解析 Connector keyring。                       | Observed    | F3–F4，UI、工作区检查、命令和 Rust 路径，2026-12-01。             | -          |
| O4  | 浏览器已有分开的密码和登录会话导入入口，并有 OS 与运行目标限制。                | Verified    | F5–F7，UI 及 Rust 测试、native 命令，2026-12-01。                 | -          |
| Q1  | 真实浏览器、桌面包和跨设备授权边界的表现如何。                                  | Open        | V5–V7 保留为真实环境和故障注入验收。                              | -          |
| O5  | 备份事务失败后现用 Provider 凭据仍改变。                                        | Verified    | 独立故障注入 F9，2026-12-01。                                     | -          |
| O6  | 通用 Web Keyring 在账户归属和跨实例读取上存在反例。                             | Verified    | F11、F12 的生产函数合成检查，2026-12-01。                         | -          |

## Problem frame

用户需要确认能否安全导入、添加、使用、换新、迁移和删除凭据，并知道在哪些设备与运行环境中生效。优先验证新值是否生效、权限是否绑定到正确主体、删除是否可确认，再评价导入覆盖率和入口便利性。用户要求本轮给出审计与行业对照，后续产品改动需单独实施。

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                                                  |
| ------------ | ------ | ---------------------------------------------------------------------------- |
| scale        | high   | Provider、项目环境、CLI、Host、浏览器和数据备份跨多个业务面。                |
| technical    | high   | Vault 双后端、OS 受保护资料、不同凭据使用方式和事务一致性。                  |
| coupling     | high   | 浏览器、桌面、移动端及 Headless Host 使用不同存储与执行边界。                |
| requirement  | medium | 安全与可靠性缺陷有明确验收。通用浏览器迁移和共享设备级密码库需要产品取舍。   |
| verification | high   | 合成单测可检查逻辑，真实桌面 OS、浏览器 Profile、配对和恢复故障需独立验收。  |
| risk         | high   | 可能造成旧值仍被使用、密钥保留时间超预期、绑定到错误的 Host 或覆盖已有记录。 |

## Risks

| ID  | Risk (impact)                                                | Severity | Source                            | Claim                                              | Refuted by                                                        |
| --- | ------------------------------------------------------------ | -------- | --------------------------------- | -------------------------------------------------- | ----------------------------------------------------------------- |
| R1  | 旧密钥被重新取用，或删除后残留。                             | high     | ADR-0256、F1                      | 有效指针对应当前版本，删除按预期覆盖双存储。       | 锁定状态更新后解锁返回旧 revision，或此前的值仍可读。             |
| R2  | 非模型凭据被应用按普通设置存储。                             | high     | ADR-0256、F2                      | 所有已声明的高敏感字段在存储前分离。               | 拆分后的设置行含有已知的合成 key。                                |
| R3  | 项目环境中绑定错误的密钥，或执行器缺少单条密钥授权。         | high     | Catalog auth、F3–F4               | 只在正确 Host 注入授权给该 workspace 的绑定。      | 真实 Host 允许另一个 workspace 或主体使用未获相应授权的项目引用。 |
| R4  | 浏览器导入误覆盖、部分失败含混或清理不完整。                 | high     | F5–F7、Chrome、Mozilla            | 高敏感导入有清楚的来源、范围、冲突处理和清理反馈。 | 同名密码自动覆盖、清理结果漏报或 Scope 超出确认范围。             |
| R5  | 失败备份恢复改变有效凭据，或用户误判恢复覆盖。               | medium   | F8、OWASP                         | 失败恢复不能切换有效版本，备份明确覆盖和遗漏。     | 恢复失败后活动 key 变化，或恢复说明和实际覆盖不符。               |
| R6  | 凭据在错误账号、Host、endpoint、日志或接收端存储范围内可见。 | high     | F10、F11、F13–F15、F25、F31       | 密钥只保存在被授权目标，敏感操作失败可安全回传。   | 切换或失败后，合成密钥出现在未授权目标或诊断。                    |
| R7  | 删除、轮换和配置成功未传播到现有运行或客户端。               | high     | F12、F18、F21、F24、F26、F28、F29 | 活动运行和目标副本跟踪当前可用、已授权版本。       | 确认配置后引用读不到，或新请求继续使用旧值。                      |

## Verification obligations

| ID  | Risk               | Method                                                        | Independence | Evidence                                                                                        | Coverage                                                                                                           | Status  |
| --- | ------------------ | ------------------------------------------------------------- | ------------ | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------- |
| V1  | R1                 | 合成双存储，锁定更新、解锁读取和锁定删除。                    | tool         | `node` 执行生产 TS 模块，依次观测旧 Vault revision、带 V2 指针仍返回 V1、底层删除后旧副本可读。 | 本地 Node、内存 Vault 与设备后端、生产读写分派和 resolver。                                                        | failed  |
| V2  | R2                 | 同一设置行中对照模型和搜索密钥。                              | tool         | `node` 调用生产 `splitSettingsSecrets`，模型 key 离开 public row，搜索 key / pool 保留。        | 合成字段，实际写入链经源码核对。                                                                                   | failed  |
| V3  | R1, R2, R3, R4, R5 | 项目 Jest 聚焦回归。                                          | tool         | `pnpm test --runInBand --runTestsByPath` 执行两轮，分别通过 10 套件 205 测试、6 套件 180 测试。 | Settings secrets、项目环境、Cookie 与密码导入 UI、Host Secrets、CLI 凭据、备份构建与恢复、Profile 传输和预览清理。 | passed  |
| V4  | R4                 | 浏览器解析与本机密码库 Rust 单测。                            | tool         | `cargo test --offline -p cognia-browser-cookies --lib`，101 测试通过。                          | 合成资料、平台分支、密码冲突与计数、Cookie 分区和 App-Bound 跳过。                                                 | passed  |
| V5  | R1, R2, R4, R5     | 实际浏览器与桌面端的隔离 Profile 验收。                       | real-env     | 当前只有合成资料和单测。                                                                        | 原生在场、真实浏览器版本、安全存储锁定、清理重启、跨 OS。                                                          | blocked |
| V6  | R3                 | 使用两个授权不同的合成 workspace 在隔离 Host 检查拒绝与日志。 | real-env     | 当前已确认命令元数据、Host 路径校验及连接密钥读取路径。                                         | Companion 设备、Host 与 workspace 权限矩阵尚待运行。                                                               | planned |
| V7  | R5                 | 验证含模型密钥的恢复故障及重试。                              | tool         | 同库 late-write 行为已在 V8 复现。                                                              | 跨目标及故障后的重试路径待验收。                                                                                   | planned |

V1 的再现步骤是将 `createWebProviderSecretStore` 的两种存储替换为内存 Map，测试按解锁保存 V1、锁定保存 V2、解锁读取的顺序，随后用无缓存的 `resolveProviderSecrets` 读取 revision V2。锁定删除用另一个空白账号目标库 fixture，先写 Vault，再锁定删除并重新解锁读取。V2 直接向 `splitSettingsSecrets` 传入合成 `apiKey` 与 `searchProviders.fixture.apiKey/apiKeys`，检查返回的 public row。两者通过 TypeScript `transpileModule` 加载工作树源码并使用 `node:assert/strict` 检查观察结果。V1、V2 的 `failed` 表示目标不变量被确定性地推翻。V3 中 jsdom 报告未实现常规页面导航，该测试套件继续通过。
| V8 | R5 | 在合成备份恢复事务后半部分注入写入错误。 | tool | 独立 Jest 1 项通过，错误后 settings 行不变，生产读取返回备份合成密钥。 | 同库已有模型密钥且用户勾选随备份恢复。 | failed |
| V9 | R4, R6, R7 | 运行合成边界检查和聚焦回归。 | tool | F11、F12、F18、F21–F23 可复现，11 Jest 套件 308 项和运行时 2 项通过。 | 内存状态、mock Vault/文件系统/Cookie jar 与现有测试。 | failed |
| V10 | R6, R7 | 隔离账号、Host、旧会话与客户端端到端验收。 | real-env | 已完成当前调用链与独立源码核对。 | 跨账号恢复、已配对 Host、真实 browser、TURN 和 Provider 未运行。 | planned |

## Decisions

| ID  | Date       | Decision                                                                       | Action   | Based on       | Reversal trigger                                               |
| --- | ---------- | ------------------------------------------------------------------------------ | -------- | -------------- | -------------------------------------------------------------- |
| D1  | 2026-12-01 | 并行核对当前实现、合成测试和公开的一手资料，优先查找影响安全与保存成功的路径。 | diagnose | G1, C1         | 发现已在目标发行版本修订的证据，需要对该版本重新取证。         |
| D2  | 2026-12-01 | 建议优先修版本一致性、搜索凭据边界和清理，其次成对补项目 Secret 的 UX 和授权。 | diagnose | O1, O2, O3, O4 | 真实环境证据改变影响级别，或调用链被新的授权及持久化机制替换。 |
| D3  | 2026-12-01 | 吸收三个独立审查范围的反例，将失败恢复、目标错误和撤销传播加入优先级。         | diagnose | O5, O6         | 并行工作树更改相关逻辑，或隔离环境证据缩小影响范围。           |

## Residual risks

| ID  | Residual                                                            | From | Why still open                           | Next action                                                                | Status |
| --- | ------------------------------------------------------------------- | ---- | ---------------------------------------- | -------------------------------------------------------------------------- | ------ |
| X1  | Web 密钥在锁定切换时可能落回旧版本，旧 Vault 记录可能保留。         | V1   | 合成复现成立，产品行为尚未修复。         | 建立单一生效 revision 或可校验的三态协议，覆盖锁定写入、删除、竞争和重试。 | open   |
| X2  | 搜索/API 池和其他分散领域的持久化边界不一致。                       | V2   | 搜索已复现，语音、代理等仍需逐字段审计。 | 扩大类型化 inventory，并对原始持久化行和默认备份运行合成断言。             | open   |
| X3  | 原生 Profile、OS 在场、独立密码库和本地 Chromium 清理尚缺真机证据。 | V5   | 当前未打开真实用户浏览器资料和原生包。   | 用隔离测试账号及合成 Profile 做按平台和目标的验收。                        | open   |
| X4  | 缺少单条项目密钥绑定的实际权限影响。                                | V6   | 已完成源码取证，未运行隔离配对权限矩阵。 | 用两个不同权限的测试 workspace、设备与 Host 执行拒绝测试。                 | open   |
| X5  | 含 key 的恢复失败后的重试及隔离还未验证。                           | V7   | V8 已确认同库活动版本会改变。            | 修复后核对重试、切换与多目标回滚。                                         | open   |
| X6  | 失败恢复仍可写入现用模型密钥。                                      | V8   | 同库合成反例已确认。                     | 采用暂存版本，重新执行 late-write 注入及失败重试。                         | open   |
| X7  | Web Keyring 边界、父域清理、复用与 CLI 错误行为仍可重现。           | V9   | 本轮为审查，产品行为保持现状。           | 逐条转成回归并修复目标逻辑。                                               | open   |
| X8  | Host 和端点绑定、撤销传播、原生错误及 TURN 同步缺少真机验证。       | V10  | 证据为当前源码与独立审查。               | 用对方站点均为测试目标的实际配对与多轮会话验证。                           | open   |

## Outcome

| ID  | Signal                                                     | How / when measured                                | Result                                                 | Status  |
| --- | ---------------------------------------------------------- | -------------------------------------------------- | ------------------------------------------------------ | ------- |
| M1  | 交付当前功能范围、带证据分级的缺口清单、优先级和外部对照。 | 用工作树、合成探针、Jest/Rust 和公开文档交叉判断。 | F1–F32、现状表、业内实践、独立复核和验收顺序已记录。   | met     |
| M2  | 真实平台的持久化、授权、导入和清理得到确认。               | 按 V5–V7 的专门环境和故障注入完成。                | 隔离真实 Profile、跨 Host 权限矩阵和恢复中断尚未验收。 | pending |

## 2026-12-06 复查与修复收口

基于 2026-12-06 工作树（基线 `1507ec6d14` 及同期合入提交 `2cf9d3381c`、`cfc5e95fe9`、`4f789e08b1`、`b9b8694e8f`、`62fc2520ac`、`98911b1350`、`1a93bb6687`、`05a93acd32`、`c1d51a1871` 与本轮修复）逐条复核并补齐了 32 项问题：

- **此前已由合入提交闭环（23 项）**：F1、F9、F10、F11、F12、F13、F14、F15、F16、F18、F19、F20、F22、F23、F24、F25、F26、F27、F28、F29、F30、F31、F32。
- **本轮工作树补齐与加固**：
  - **F2**：将 `AppSettings.skillsShToken` 纳入 `lib/settings/provider-secret-split.ts` 拆分，并补充 `holdsSecret(rawRow) === false` 回归守卫（CLI 手动凭据仍按跨平台无头策略保留 0600 原子锁 JSON）。
  - **F3 / F4 / F21**：并行工作树将 `crates/cognia-secrets/src/project_secrets.rs` 接入 `project_environment.rs`、`rpc/filesystem.rs`、`device_lifecycle.rs`、`lib/project-environment/setup-reuse.ts`（指纹 v3 纳入无值 preflight `revision`）及 `project-environment-manager.tsx`。
  - **F5**：`crates/cognia-browser-cookies/src/passwords/vault.rs` 与 `src-tauri/src/browser/passwords.rs` 新增原子 `browser_password_clear_all`；`lib/settings/web-provider-secret-store.ts` + `lib/mcp/credentials.ts` 补齐 Web `mcp-account:*` 按账号清理；`lib/data/clear.ts` 与 `maintenance-tab.tsx` 补齐清除范围说明、本机密码库显式勾选项及部分清理失败重试入口（`retryClearAllFailures`）。
  - **F6**：`vault.rs` 与 `src-tauri/src/browser/passwords.rs` 新增无密码导入预览（`browser_password_preview_browser` / `browser_password_preview_csv`）、逐条冲突覆盖提交（`browser_password_import_commit`）及批次撤销（`browser_password_import_undo`），前端 `browser-password-import-dialog.tsx` 接入预览、逐条勾选覆盖与撤销按钮。
  - **F7 / F17**：`browser-cookie-import-dialog.tsx` 补齐展示 Rust 返回的 `skippedPartitioned`（CHIPS/容器 Cookie）与 `skippedSink`（目标浏览器拒绝计数）。书签/历史/完整 Profile 迁移向导与嵌入单站点 OS 在场策略留作产品范围决策。
  - **F8**：`backup-restore-tab.tsx` 与 `encryption-options.tsx` 强制含 API 密钥的备份启用加密（禁用并阻断 `plaintext`，修正并发分支的 `"auto-key"` 枚举值）并展示凭据迁移范围说明；新增只读无值凭据总览 `lib/credentials/inventory.ts` 与 `components/settings/data/credential-inventory-card.tsx` 并挂载至 Data Overview 标签页。
  - **边角加固（F26 / F28 / F29 / F30 / F31）**：`webrtc-card.tsx` 补齐 TURN 过期警告与续签入口（F26）；`sidecar/src/host/sessions/lifecycle.ts` 移除 `options &&` 前置以覆盖 `options === undefined`（F28）；`device_lifecycle.rs` 在 `forget_device` 失败时仍发布 `host://secrets-changed` 使缓存 fail-closed（F29）；`browser-preview-pane.tsx` 与 `local-chromium-preview.tsx` 透传递增 `navigationKey`（F30）；`lib/credentials/turn-credentials.ts` 的 `TauriKeyringStore` 改用 `localTransport ?? transport`（F31）。
- **复查问题二次加固**：
  - **锁定态 Browser Vault MCP 清理（P1）**：`lib/runtime/browser-vault.ts` 导出 `deleteBrowserVaultSecretsByPrefix`，`lib/settings/web-provider-secret-store.ts` 在 Vault 锁定或跨账号时直接按 `(accountId, name)` 前缀清理 IndexedDB 密文行，避免清除数据遗留锁定态 MCP 凭据。
  - **CSV 导入 OS 在场错误透传（P1）**：`components/browser/vault/browser-password-import-dialog.tsx` 复用 `presenceOrGenericErrorKey`，CSV 预览/直接导入不再吞掉 `user_presence_cancelled` / `user_presence_denied` / `user_presence_unavailable`。
  - **`clearTables(["mcpServers"])` 与桌面 `clearAll` MCP 凭据清理（P1）**：`lib/data/clear.ts` 在事务清除前快照 MCP 服务器配置，提交后逐项调用 `deleteMcpCredentials` 并执行 `purgeWebMcpCredentialsForAccount`，`clearAll` 失败纳入 `cleanupFailures: ["mcpSecrets"]` 且支持重试。
  - **连续导入撤销状态重置、定时器清理与 TURN 手动续签推 Hub（P2）**：`browser-password-import-dialog.tsx` 为 `ImportResultView` 绑定批次序列 `key`；`maintenance-tab.tsx` 在卸载与重调度时清理 `reloadTimerRef`；`lib/signaling/desktop-controller.ts` 导出 `notifyProvisionedTurnRenewed`，`webrtc-card.tsx` 手动续签后同时重新推送 Rust SignalingHub 并防止无关设置变更回退；`protocol/companion-commands.json` 恢复基于 `HEAD` 顺序的最小增量 diff（+187 行，0 处重排噪音）。
  - **低优先级打磨**：`lib/browser/passwords.ts` 优先走 `localTransport`；`credential-inventory-card.tsx` 展示 `expiresAt` / `updatedAt`；`backup-restore-tab.test.tsx` 补齐 `onPrepareShare` 含 API 密钥明文阻断测试；`project-environment-manager.tsx` 接入 Host 密钥删除按钮（`deleteProjectSecret`）。
- **仍待真实环境验收项（V5–V7 / V10）**：真实配对手机/桌面端到端、真实 AI/TURN 供应商、原生 macOS/Windows/Linux 浏览器 Profile（含 App-Bound、Safari FDA、Firefox Primary Password）及产品级书签/历史迁移向导。
