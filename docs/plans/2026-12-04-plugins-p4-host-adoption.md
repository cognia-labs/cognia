# 第一方插件拆仓 P4：Host 采用已发布的插件集合

本文是 [拆仓总方案](./2026-10-30-plugins-repository-extraction.md) §12 中 P4 的实施方案。总方案 §5、§8、§9、§10、§11 已定下合同（pin、校验顺序、入口顺序、测试归属、回滚），这里只把它们落到当前代码上，并列出实施前需要拍板的决定。状态：**D1–D3 已于 2026-12-04 确认（§6）；WP0–WP5 已完成（Host 固定 `v0.2.1`，默认构建与 CI 读取 pin，插件代码在插件仓库维护）；验收部分完成，记录与未完成项见总方案 §30**。

## 1. 起点与目标

P3 已完成：[cognia-labs/cognia-plugins](https://github.com/cognia-labs/cognia-plugins) 在 `main` 的 `24e8f94` 打出 `v0.1.0`，release workflow 在 Linux 与 macOS 各自产出集合，两份归档逐字节一致（1760 个文件）后发布不可变的 GitHub Release，附 `cognia-plugin-artifacts-v0.1.0.tar.gz`、`release.json`、`SHA256SUMS`。该集合与 Host 在同一插件源码、同一 Kit `882f28efdb56` 下产出的集合逐文件一致（总方案 §29）。

P4 的交付（总方案 §12）：pin 与获取、所有构建入口接线、source-proof lane、去掉正常构建中的本地 producer 兜底。停止条件：fresh Host 仍读取本地插件源码，或 warm cache 掩盖了失败，就不进入 P5。

P4 不删除 Host 的 `plugins/`（那是 P5），不改变插件 ID、版本、默认值、权限或运行时行为，不引入运行时下载。

## 2. 现状

### 2.1 集合的选择

`scripts/build/stage-plugin-artifacts.mjs` 的 `resolvePluginArtifactSet`（:56）按顺序：

1. `--from` 或 `COGNIA_PLUGIN_ARTIFACTS`：读取外部集合，不碰 `plugins/`；
2. 存在 `plugins/` 时，在 production lock 内调用 `producePluginArtifacts` 写入 `.cache/plugin-artifacts`（本地 producer 兜底）；
3. 否则报错。

准入（`plugin-artifact-contract.mjs` 的 `assertArtifactIdentity`）要求集合的 `authoring` 与 `readHostAuthoringIdentity(root)` 完全相等，其中 `lockfileSha256` 是 **整个 Host `pnpm-lock.yaml`** 的摘要（:124），`sdkSourceSha256` 覆盖 SDK、contract、`types/plugin` 的全部源码。

### 2.2 读取集合的入口

| 入口                                                                                                                         | 现在如何得到集合                                                                               |
| ---------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `predev` / `prebuild`，`dev*` / `build` 经 `with-plugin-artifacts.mjs`                                                       | 无 `--from`，本地产出                                                                          |
| `test:e2e:build`                                                                                                             | 经 `pnpm build`                                                                                |
| `mobile:prepare`（`prepare-mobile.mjs --mobile`）、`mobile:sync:ios`                                                         | 本地产出                                                                                       |
| `tauri dev/build`（`scripts/dev/tauri.mjs` 的 `runWithPluginArtifacts`，`tauri.conf.json` 的 beforeDev/BuildCommand）        | 本地产出                                                                                       |
| `cli:build`（`build-cli.mjs` 的 `prepareBuiltinPluginAssets`）、`cli:build:binary`、`build-cli-bun.mjs`、`build-profile.mjs` | 本地产出；`--js-only` 只用已有的 `.cache/plugin-artifacts` 或环境变量                          |
| `stageBuiltinPluginAssets`（`scripts/build/lib/stage-builtin-plugin-assets.mjs:39`）                                         | `public/_cognia/builtin-plugins` 缺失时启动生成脚本                                            |
| Docker：`Dockerfile.cognia-server`、`deploy/compose/Dockerfile.web`                                                          | named context `plugin-artifacts` + `COGNIA_PLUGIN_ARTIFACTS`；`.dockerignore` 已排除 `plugins` |
| Workflows：`images.yml`、`compose-e2e.yml`、`dual-host.yml`、`server-build-benchmark.yml`                                    | `.github/actions/plugin-artifact-set` 运行 `produce.mjs`（注释已写明拆仓后改为获取 pin）       |
| Workflows：`release.yml`（iOS 及三处 stage）、`test.yml`（web-only stage、`pnpm build`、`test:e2e:build`、`tauri build`）    | 无 `--from`，本地产出                                                                          |
| `scripts/test/cli-bundle.mjs:81`                                                                                             | 无 `--from`，本地产出                                                                          |

### 2.3 可复用的机制

- `integrations/cognia-services.json` + `scripts/gates/check-cognia-services.mjs`：固定仓库与 40 位 revision，`fetch` 用 `git fetch --depth=1` 检出到 `.cache/cognia-services`，`check` 校验各处引用同一 revision。
- `integrations/agent-desktop.json` + `scripts/build/stage-agent-desktop-runtime.mjs`：固定归档 sha256，下载后校验、解包到按目标命名的 cache。
- `scripts/build/prepare-plugin-node.mjs`、`package-host-archive.mjs`：Node `fetch` 下载并按固定 sha256 校验。
- cognia-plugins 的 `scripts/release.mjs` 定义归档格式：gzip 的 ustar，根目录 `plugin-artifacts/`，条目排序、mtime 0、uid/gid 0、mode 0644/0755；`release.json` 记录 tag、source、authoring、profile、toolchain、集合 manifest 摘要、文件数与归档摘要。

### 2.4 仍读取 `plugins/` 源码的代码

约 20 个测试与脚本直接读取 `plugins/` 下的真实文件（例如 `plugins/first-party-manifests.test.ts`、`lib/plugin/core/builtin-manifest-shape.test.ts`、`lib/plugin/dexie/builtin-manifests.test.ts`、`scripts/plugin/check-author-imports.mjs`、`scripts/plugin/check-selection-action-parity.mjs`、`scripts/plugin/test-authoring-kit.mjs`），另有十余个 gate 把 `plugins` 作为扫描根（`check-network-egress.mjs`、`check-pii-boundaries.mjs`、`check-identity-vocabulary.mjs` 等），以及 `jest.config.ts`、`eslint.config.mjs`、三个 tsconfig 的相关配置。P4 保留 `plugins/`，这些不受影响；它们的去向属于 P5，但 P4 要先保证 Host 的 `plugins/` 与 pin 指向的源码一致（§3.6）。

## 3. 设计

### 3.1 前置：收窄 authoring ABI（决定 D1）

P4 之后，任何改变 Host authoring ABI 的提交都会让已固定的集合被拒，Host 的 `pnpm dev` / `build` 在新 Kit → 插件仓库更新 lock → 发布 → Host 更新 pin 之前无法进行。2026-11-01 以来 Kit pin 已重建 23 次；其中 `lockfileSha256` 覆盖整个 Host lockfile，任何依赖变动（包括与插件无关的 sidecar、移动端、文档依赖）都会触发。

方向：保留“按 exact fingerprint 接受已测试组合”（总方案 §8.1），但让 fingerprint 只覆盖插件产物真正依赖的输入。

采用（D1）：`lockfileSha256` 改为 `dependenciesSha256`，即 Host lock 中对插件产物与运行时兼容性有影响的包的解析版本：运行时共享模块（`sharedModules` 清单）、Kit 包声明的依赖、样式与编译工具链（esbuild、tailwindcss、`@tailwindcss/postcss`）。与插件无关的依赖变动（sidecar、移动端、文档等）不再触发 Kit 重建。

未采用：把 `sdkSourceSha256` / `uiSourceSha256` 改为 Kit 内分发包内容的摘要。它能让注释、内部重构不再触发，但每次 predev/prebuild 都要先构建 SDK/UI 才能算出 ABI。SDK、contract、`types/plugin` 的源码改动仍需新 Kit。

该改动改变 Kit 的 ABI 定义，需要重建并发布一次 Kit、更新插件仓库 lock 并发布新版本（WP0）。它先于 P4 的其他改动完成，单独提交。

### 3.2 Pin：`integrations/cognia-plugins.json`

总方案 §8.1 指定的唯一新持久合同：

```json
{
  "repository": "cognia-labs/cognia-plugins",
  "tag": "v0.1.0",
  "revision": "<40 位 commit>",
  "release": { "sha256": "<release.json 摘要>" },
  "archive": {
    "name": "cognia-plugin-artifacts-v0.1.0.tar.gz",
    "sha256": "<归档摘要>",
    "bytes": 0,
    "unpackedBytes": 0,
    "files": 1760
  },
  "set": { "manifestSha256": "<plugin-artifacts.json 摘要>" },
  "authoring": { "kitSha256": "<…>" },
  "profile": { "sha256": "<…>" }
}
```

`unpackedBytes` 与 `files` 是审阅过的解包上限（总方案 §8.2 第 3 步）。`authoring.kitSha256` 必须等于 `lib/plugin/distribution/authoring-kit.json` 的 Kit，`profile.sha256` 必须等于 `product-profile.json` 的摘要；`pnpm cognia-plugins:check`（§3.7）校验这些一致性，与 `cognia-services:check` 并列。

### 3.3 获取与校验：`scripts/build/fetch-plugin-artifacts.mjs`

总方案 §5 允许的新入口，承担跨仓下载与身份校验：

1. cache 目录 `.cache/plugin-artifact-releases/<archive sha256>/`；其中已有完整且复核通过的集合即直接使用（离线可用），复核即重新校验 manifest 与每个文件摘要。
2. 否则下载归档（传输与超时见 §3.4），最多重试 2 次并续传，超过 `archive.bytes` 立即中止；校验归档 sha256。
3. 进程内解包：用与 `release.mjs` 写入端对应的 ustar 读取器，只接受普通文件、`plugin-artifacts/` 下的规范化相对路径、0644/0755；拒绝链接、`..`、重复路径与超出 `unpackedBytes` / `files` 的内容。先解到同级临时目录，校验 `plugin-artifacts.json` 摘要等于 `set.manifestSha256`、逐文件摘要通过后再原子改名。
4. 任一步失败：退出且保留原有效 cache，不回退到 latest、旧 tag 或本地源码。

校验通过的目录作为显式集合交给现有 `stagePluginArtifacts` 的准入（schema、authoring、profile、inventory、catalog 语义、receipt、lease），不另写一套。

### 3.4 传输（决定 D2）

GitHub Release 资产经 `github.com/<repo>/releases/download/<tag>/<name>` 重定向到 `release-assets.githubusercontent.com` 下载。2026-12-04 在一个访问 GitHub 较慢的开发网络中实测 `v0.1.0`：

| 方式                      | 结果                                 |
| ------------------------- | ------------------------------------ |
| `curl -L`，`release.json` | 1.5 秒完成，摘要正确                 |
| `curl -L`，25 MB 归档     | 两次均在 75–84 秒后超时，收到 0 字节 |
| `gh release download`     | 63 秒完成，摘要正确                  |
| Node `fetch`              | 90 秒完成（约 280 KB/s），摘要正确   |

可达但慢且不稳定：总方案 §8.2 的“单次 120 秒”对这样的网络过紧。因此按“空闲超时”而不是总时长中止（60 秒没有收到数据才算失败），单次总时长上限 600 秒；重试时用 HTTP Range 续传已收到的部分；只在 pin 变化时下载一次，之后用 cache。候选：

采用（D2）：默认从 Release 资产 URL 下载；`COGNIA_PLUGIN_ARTIFACTS_MIRROR` 可把 `https://github.com/<repository>/releases/download` 换成一个按 `<tag>/<asset>` 提供同样文件的基址。镜像不被信任：归档仍须匹配 pin 的 sha256，`release.json` 仍须匹配 pin 的摘要。未采用的方案：只用 Release URL（不可达的网络只能预置 cache）、另用 git 分支传输（插件仓库体积随每次发布增长）。

`COGNIA_PLUGIN_ARTIFACTS` 仍可指定本地集合，并走同一准入。

### 3.5 默认选择顺序

`resolvePluginArtifactSet` 改为：

1. `--from` / `COGNIA_PLUGIN_ARTIFACTS`（开发回路与 Docker named context，不变）；
2. **pin**（新默认）：`fetchPluginArtifacts` 返回的已校验目录；
3. **source lane**（只在显式 `--source` 或 `COGNIA_PLUGIN_ARTIFACTS_SOURCE=1` 时）：现在的本地 producer，用于 source-proof 与 P5 前的插件调试。

去掉“存在 `plugins/` 就本地产出”的隐式分支。`stageBuiltinPluginAssets` 不再自行启动生成脚本，只从已校验并 staged 的集合复制并核对 receipt。CLI `--js-only` 使用已校验的 pin cache；cache 不存在时给出“先运行 `pnpm plugin:artifacts:fetch`”的明确错误，不触发下载以外的构建。

### 3.6 Source-proof lane

- `pnpm plugin:artifacts:source-proof`：在 source lane 产出集合（P5 前取 Host `plugins/`；P5 后取 `pnpm cognia-plugins:fetch` 检出的固定 revision），与 pin 的集合逐文件比较（路径、字节、mode），只允许 `source` 字段不同。
- `pnpm cognia-plugins:check` 增加冻结检查：Host `plugins/` 存在时，其源码树摘要（与 producer 的 `sourceTreeSha256` 同一算法）必须等于 pin 指向集合的 `source.sourceTreeSha256`。这一检查不需要产出，可作为提交前 gate；P4 之后在 Host 修改 `plugins/` 而不更新 pin，会在这里失败。

### 3.7 修改插件的流程（决定 D3）

采用（D3）：**P4 起所有权转到插件仓库。** 插件代码只在 cognia-plugins 修改、测试、发布；Host 只更新 pin。Host `plugins/` 冻结为 pin 源码的副本（§3.6 检查），由 `pnpm cognia-plugins:sync-mirror` 从固定 revision 覆盖，直到 P5 删除；插件仓库的 `sync-from-host.sh` 与依赖跟随 Host 的规则停用，`check-host-dependencies.mjs` 改为反向的提醒（Host 共享依赖变化时由 Kit 的 `dependenciesSha256` 拒绝）。Host 集成测试在 P5 前仍读冻结副本。在 Host 直接修改 `plugins/` 的会话会被冻结检查拦下，需要改到插件仓库提交。

未采用：P5 前仍以 Host 为源（每次插件修改要跨两仓四步，Host 本地要看到效果须显式走 source lane）。

工具：`pnpm cognia-plugins:pin <tag>`：经 GitHub API 读取该 tag 的 `release.json` 与资产信息，核对 Kit/profile，写 pin，获取并 stage，重新生成两个已提交的 catalog（`browser-builtin-assets.generated.json`、`bundled-plugins.generated.json`），与 pin 一起提交。

### 3.8 入口接线

| 入口                                                         | 改动                                                                                                                                                                                                                                    |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| predev/prebuild、`with-plugin-artifacts`、Tauri、mobile、E2E | 命令不变，默认路径变为 pin                                                                                                                                                                                                              |
| CLI（`build-cli*`、`build-profile`、`cli-bundle.mjs`）       | 同上；`--js-only` 见 §3.5                                                                                                                                                                                                               |
| `.github/actions/plugin-artifact-set`                        | 不再构建 workspace 包或运行 producer，改为运行 `fetch-plugin-artifacts.mjs --print-dir` 并输出目录。仍安装依赖：准入用的集合读取器经插件合同加载 `jsonc-parser`，compose-e2e 与 dual-host 的后续步骤也复用这次安装                      |
| `release.yml`、`test.yml` 中的 stage                         | 默认即 pin；`test.yml` 增加 `cognia-plugins` job（`cognia-plugins:check`、`plugin:artifacts:test`、source-proof，P5 前用本仓库 `plugins/`），由 `cogniaPlugins` impact 触发                                                             |
| Docker / compose                                             | named context 指向获取到的 pin 目录；`docker-compose.yml` 默认 context 为 `.cache/plugin-artifact-releases/current`，即每次获取后指向该集合的相对链接（Windows 为 junction）。BuildKit 跟随该链接：2026-12-04 用 buildx 与 compose 实测 |

按开发阶段约定，workflow 文件随入口一起修改，但不在本轮跟进远端 CI 结果。

## 4. 验收矩阵

| 场景                                                                                    | 期望                                                                        |
| --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| fresh clone，无 cache，网络可达                                                         | 下载、校验、stage；`out/`、Tauri 资源、CLI 产物中的 catalog 摘要与 pin 一致 |
| 同一 pin，warm cache，离线                                                              | 复核 cache 后直接使用，不访问网络                                           |
| 无 cache，离线                                                                          | 明确失败，生成目录与 receipt 不变                                           |
| cache 中有文件被改、缺失或多出                                                          | 复核失败，重新下载；离线时失败，不使用该 cache                              |
| 归档摘要、`release.json` 或 manifest 摘要与 pin 不符                                    | 拒绝，原有效 cache 保留                                                     |
| 归档含链接、`..`、超出字节/文件上限                                                     | 解包前拒绝                                                                  |
| pin 的 Kit 与 Host Kit pin 不同、profile 摘要不同                                       | `cognia-plugins:check` 与 staging 均拒绝                                    |
| Host ABI 改变（D1 后仍覆盖的输入）                                                      | staging 以 ABI 不匹配拒绝，提示更新 Kit 与 pin                              |
| `COGNIA_PLUGIN_ARTIFACTS` 指定本地集合                                                  | 走同一准入；dirty 来源被标明                                                |
| 删除 `plugins/` 的检出中执行 `pnpm build`、`tauri build`、`mobile:prepare`、`cli:build` | 全部成功，未读取插件源码（P4 的停止条件）                                   |
| `cli:build --js-only`，无 cache                                                         | 明确错误，不产出缺少内置资源的包                                            |
| A→B 切换 pin（cold、warm、B 损坏、清空 cache 后回到 A）                                 | 总方案 §9 的四个回归：catalog、receipt、每个 chunk 与 B（或 A）一致         |
| source-proof                                                                            | 本地源码产出与 pin 集合逐文件一致；改动 `plugins/` 后冻结检查失败           |
| Docker 镜像构建（server、web）                                                          | 不安装插件依赖、不运行 producer，镜像内 catalog 与 pin 一致                 |

## 5. 实施顺序

每步独立提交、独立评审，可单独回退：

1. **WP0 ABI 收窄**（D1）：`readHostAuthoringAbi` 改字段与测试；重建发布 Kit；插件仓库更新 lock 并发布 `v0.2.0`。
2. **WP1 pin 与获取**：`integrations/cognia-plugins.json`、`fetch-plugin-artifacts.mjs`（含 ustar 读取器、上限、重试、离线 cache）及测试；`pnpm plugin:artifacts:fetch`。
3. **WP2 默认顺序**：`resolvePluginArtifactSet` 改为 pin 默认、source lane 显式；`stageBuiltinPluginAssets` 不再启动生成；CLI `--js-only` 行为；对应测试（含 §9 四个回归）。
4. **WP3 检查与工具**：`cognia-plugins:check`（pin 合同、Kit/profile 一致、冻结检查）、`cognia-plugins:pin`、source-proof 命令。
5. **WP4 CI 与镜像**：composite action、`release.yml`、`test.yml`、Docker/compose。
6. **WP5 所有权与文档**（D3）：插件仓库 README/AGENTS、Host `CLAUDE.md` 插件条目、`plugin-dev/packaging.mdx`、总方案 §30 记录。
7. **验收**：§4 全部场景，其中“删除 `plugins/` 的检出”在独立 worktree 中进行。

## 6. 已确认的决定（2026-12-04）

- **D1**：只收窄 lockfile 摘要（§3.1）。
- **D2**：Release 资产 URL，加镜像基址环境变量（§3.4）。
- **D3**：P4 起插件仓库为源，Host `plugins/` 冻结到 P5（§3.7）。

## 7. 回滚

- WP0–WP3 任一步回退后，`resolvePluginArtifactSet` 恢复本地产出，Host `plugins/` 仍在，构建不受影响。
- pin 更新后的产品回归：回退 pin 提交（连同重新生成的 catalog），cache 中的旧集合按摘要保留，可离线回到上一版本。
- 不涉及数据迁移；插件 ID、版本与权限不变。
