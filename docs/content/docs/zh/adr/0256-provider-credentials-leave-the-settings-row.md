---
title: "0256 — 供应商凭据移出设置行"
description: "供应商行携带的每一项凭据都在设置的持久化边界被拆出，存进平台机密存储中按数据库划分的机密 blob（桌面端是 OS keyring 存储，手机上是 Keychain/Keystore，Web 上是 Browser Vault 或用设备密钥包裹的 IndexedDB 存储，无头 Host 上是服务存储）。持久化的设置行只保留一个指针和一个修订号。读取时把 blob 合并回去，所以每个同步使用方在内存里看到的仍是完整的供应商行。"
---

# ADR 0256 — 供应商凭据移出设置行

**状态：** 已接受
**日期：** 2026-11-15

**相关：**
- [ADR-0215](./0215-one-person-one-encrypted-sync-space-many-writable-hosts) §7：“BYOK 密钥先移出明文的 `settings` 行”。本 ADR 就是这一步。跨设备同步机密仍不在范围内。
- [ADR-0067](./0067-src-tauri-crate-decomposition-and-build-speed)：桌面端 `secret_store_*` 命令背后的 `cognia-secrets` crate，本 ADR 通过这些命令写入。
- [ADR-0224](./0224-an-always-on-host-is-a-peer-the-user-brings)：Host 密封的供应商密钥（`lib/host-secrets/`）。它们是另一个来源，不变。

**证据：** 审计 `docs/evidence/2026-11-14-provider-configuration-mode-audit.md`，发现 F2。提交 45b57790de 让验证指纹不再含凭据（契约 v3），并加入了感知 schema 的投影 `packages/provider-types/src/provider-secrets.ts`。

## 背景

`saveSettings`（`lib/db/settings.ts`）把整个 `AppSettings` 单例写进 Dexie 的 `settings` 表。这一行以明文保存每一项供应商凭据：

- `providerSettings[*]` 和 `customProviders[*]`：`apiKey`、`apiKeys` 密钥池、`apiKeyUsageStats`（以原始密钥为键）、`oauthRefreshToken`、带凭据的 `customHeaders`、Bedrock 的 `apiKey` / `accessKeyId` / `secretAccessKey` / `sessionToken`、OpenRouter 的 `provisioningApiKey` 和 `byokKeys`、CLIProxyAPI 的 `managementKey`，以及 `providerSpecificParams` / `advancedParams` 中看起来像凭据的键；
- 旧版的顶层 `apiKey`。

该表被归类为 `metadata-only`，所以账户内容加密中间件从不加密它。许多使用方从内存中的设置同步读取密钥（`createProviderSettingsSnapshot`、`resolveFeatureProvider`、`getActiveCredential`），所以不重写每个调用方，就无法把密钥挪到每次使用时的异步查询之后。

塑造这一决定的约束：

- **三个运行壳加一个无头 Host。** Web 没有 OS keyring，并且可能在 Browser Vault 未解锁的情况下运行。现有的 `BrowserVaultStore` 会回退到进程内存，每次重新加载都会丢掉密钥。
- **设置数据库按账户、按运行目标划分。** 两个数据库绝不能意外共享密钥，而迁移会把一个数据库的行复制到新的数据库名下，然后删除源数据库。
- **浮层窗口**（桌宠、划词工具栏、托盘面板、聊天 copilot 等）不能调用 `secret_store_*`。它们都不读取供应商凭据。
- **几个原始写入方**读取这一行，只改一个字段后写回（桌宠资源包、分身脱敏密钥、订阅生命周期、账户同步应用器、备份恢复）。

## 决定

### 1. 在持久化边界拆分，读取时合并

只有 `getSettings` 和 `saveSettings` 知道凭据是分开存放的。`getSettings` 返回的内存中 `AppSettings` 和以前一样完整，所以设置 store 和每个同步使用方都不变。

- `splitProviderSecrets` / `joinProviderSecrets`（`packages/provider-types/src/provider-secrets.ts`）把一个供应商行拆成一个公开行和一份稀疏的机密记录，所用的字段清单与 `stripProviderSecrets` 相同。`stripProviderSecrets` 改为基于这次拆分重建，所以新增一个凭据字段只需在一处添加，导出和持久化都会用到。先拆分再合并，得到的就是原来的行。
- `lib/settings/provider-secret-split.ts` 把它逐行应用到设置单例上（内置映射、自定义列表、顶层 `apiKey`）。它先升级 v2 验证指纹，因为 v2 指纹嵌入了原始密钥，只能在密钥还在时改写。
- 验证状态、v3 指纹和 `currentKeyIndex` 不是机密，留在行里。

### 2. 每个设置数据库一个机密 blob

`lib/settings/provider-secret-store.ts` 为每个 Dexie 数据库名保存一个 JSON blob，命名空间为 `cognia-provider-secrets`，条目键为数据库名。blob 的内容是 `{ v: 1, db, rev, apiKey?, providerSettings, customProviders }`。

| 运行壳 | 后端 |
| ----- | ------- |
| Tauri 桌面端（主窗口） | `createLocalKeyringStore`：本进程的 `secret_store_*` 命令，绝不走远程路由的传输 |
| 无头 Host | `createKeyringStore`：经 companion RPC 访问、按服务划分作用域的机密存储 |
| Capacitor 手机 | `createKeyringStore`：iOS Keychain / Android Keystore |
| Web | `lib/settings/web-provider-secret-store.ts`：账户 Browser Vault 处于解锁状态时使用它；否则把 AES-GCM 密文存进 `cognia-provider-secrets` IndexedDB 数据库，由一个不可导出的设备密钥保护（即快速解锁的 device-pepper 模式）。锁定期间写入的值，会在 Vault 解锁后的下一次读取中提升进 Vault。 |

Web 上用设备密钥包裹的存储，防护的是被导出或被复制的静态数据。它防不住在页面里以用户身份运行的代码，那些代码可以就地使用这把密钥。这与快速解锁作出的承诺相同，并且比现在的明文行更强。

### 3. 行里保留指针和修订号

持久化的行带有 `providerSecretsRef: { db, rev }`。它不属于 `AppSettings`：`getSettings` 会移除它，任何导出都不带它，账户同步永远看不到它（它不是 `shared` 键），companion 投影则是白名单。

- **修订号。** 每次写 blob 都生成一个新的随机 `rev`，行里记下它。进程按数据库缓存 blob，只在行的 `rev` 与之匹配时才信任缓存，所以另一个标签页或窗口改了密钥，下一次读取就能发现，过期的缓存也绝不会把旧密钥写回去。
- **没有指针，就没有 blob。** 没有指针的行在存储中没有凭据，所以一个被删除后又以同名重建的数据库，永远看不到遗留下来的 blob。
- **副本。** 数据库迁移会把行（连同指针）复制到新名字下。首次读取时，目标端解析指针：当它自己名下的 blob 与修订号不匹配、而 `ref.db` 名下的 blob 匹配时，它使用后者，并在下一次持久化时把它收进自己的条目；等源数据库不复存在后，删除源条目。修订号检查让从另一台设备到来的行不会选中一个不相关的 blob。

### 4. 写入采用预写，宁可拒绝也不丢失

`saveSettings` 计算合并后的行，将其拆分，然后：

1. 机密记录有变化时先写 blob（没有变化就不写，所以普通保存不产生任何机密存储调用），然后
2. 写入带新指针的公开行。

如果机密存储无法读取或写入，改变凭据的保存会以 `ProviderSecretStoreUnavailableError` 失败，什么都不写。不改变凭据的保存仍然成功，包括存储拒绝了本应迁走旧版明文的那次写入的情况；此时行保持原样（那些明文和已有的指针）。浮层窗口只会在不涉及凭据的保存中走到这条路径。

### 5. 迁移已有的行

仍带明文凭据的行，会在任一运行壳上的下一次持久化时被迁移。`getSettings` 发现行里有明文，就通过同一个保存队列为每个数据库、每个进程排一次迁移；迁移会重新读取原始行，如果另一个写入方已经清理过，就什么也不做。对行里带有的字段，行中的明文优先于 blob，因为只有旧版本或原始写入方会把明文放进去。机密存储不可用时，明文保留，直到之后某次尝试成功。

### 6. 导出、备份与恢复

- 两个备份构建器都通过 `getSettings` 读取，所以“包含 API 密钥”仍然导出密钥，默认导出仍然剥离它们。
- 恢复（`lib/data/apply-package.ts`）在其事务内只写公开行。勾选“包含 API 密钥”时，备份的机密记录会在事务开始前合并进本数据库的 blob，逐个供应商以备份为准。不勾选时，本设备的密钥保留在仍然存在的供应商上。
- 供应商导入/导出对话框和配置档转移读取内存中的设置，不变。

### 7. 删除

删除一个账户的数据库、它的运行目标、已移除 Host 的目标数据库，清空设置表，以及“清除所有数据”，也都会删除这些数据库的 blob。

## 后果

- 机密存储可用后，任何运行壳都不会再把供应商凭据写进持久化的 `settings` 行；测试中的门禁是一次原始 IndexedDB 读取。
- 记录用量（`apiKeyUsageStats`）的密钥轮换，现在会在每个使用池中密钥的 turn 上写一次机密 blob。把统计改为以摘要为键可以避免这一点，但目前否决了：它会为一个默认关闭的功能再增加一份持久化的密钥派生物。
- 非安全源（没有 WebCrypto）上的 Web 无法保存供应商凭据；保存凭据时会报告存储不可用，而不是以明文保留它。
- 设置行中的其他机密（搜索供应商密钥、TTS 与实时语音密钥、Web 上的网络代理密码）不在本 ADR 范围内。它们可以用各自的字段清单，复用同一套拆分加 blob 的机制。

## 术语

- **机密 blob**：每个数据库一份、记录全部供应商凭据的记录，存放在平台机密存储中。
- **机密记录**：由 `splitProviderSecrets` 产生的、一个供应商行中稀疏且只含凭据的那一半。
- **指针**（`providerSecretsRef`）：持久化行中的 `{ db, rev }` 对，指明由哪个数据库的 blob 保存它的凭据，以及它期望的修订号。
