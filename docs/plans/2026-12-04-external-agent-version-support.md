# 外部 Agent 版本升级、认证与跨端可观测性计划

| 项目     | 内容                                                                                                                                                                                                                            |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 状态     | 待评审：只是计划，未改代码。Q1–Q7 待决定                                                                                                                                                                                        |
| 日期     | 2026-12-04                                                                                                                                                                                                                      |
| 范围     | 外部 Agent 的版本线（沙箱镜像、sidecar SDK、DeepSeek Harness 托管渠道、系统安装的支持区间）、运行目录的认证记录、版本漂移检查、配对客户端看到的运行时状态、跨端运行诊断与用量来源                                               |
| 来源     | [2026-12-01 外部 Agent SDK 支持审计](../evidence/2026-12-01-external-agent-sdk-support-audit.md) 第二节（各厂商版本矩阵）与第三节（行业实践对照）                                                                               |
| 前置提交 | `562e1d557c`（配对运行完整性 F1–F3、F9）、`8b2d0211dd`（OpenCode 2.4.3 目录，F5）、`1aaa933ddd` `a47bf0ca21`（A2A 跟随与持久恢复，F8）、`8af53b6aee`（Crush 适配器）、`b94e47dd14`（OpenClaude 区间）、`d452a557e1`（文档，F7） |
| 相关     | ADR-0217（Agent 包）、ADR-0183（沙箱 bundle 镜像）、ADR-0216（外部执行）、ADR-0090（统一执行）                                                                                                                                  |
| 评审角色 | 外部 Agent 维护、沙箱镜像与部署、Host/配对、可观测性                                                                                                                                                                            |
| 证据状态 | 本仓 pin、目录与 gate 已在当前 `dev` 复核（见 §2）。上游版本取自审计台账（2026-12-01 查询），执行前需重查                                                                                                                       |

> **执行摘要**
>
> - **改动**：分三条线推进。**A 升级线**：11 个工作包（A1–A11），逐家更新镜像、SDK 与支持区间，每家都按"候选锁定 → 契约比对 → 真实二进制冒烟 → 认证记录"走完才放行。**B 认证与漂移**：把"镜像已打包""在支持区间内""已认证"拆成三个独立状态，并加一个本地运行的漂移报告。**C 跨端与可观测性**：Host 把运行时状态按安装、登录、授权、握手、能力分项发给所有客户端；每次运行带上可关联的诊断记录和用量来源。
> - **原因**：目录里有 41 个运行时、44 个预设、14 种协议，但只有 12 个声明了支持区间、5 个有认证版本。主要版本线落后上游一到两个次版本，Codex、Kiro、Factory Droid 跨了主版本。漂移检查分散在三个脚本，覆盖不到 sidecar 与 bundle 的 npm 锁。配对客户端拿不到 Host 的版本判定。用量也不区分"原生报告"和"估算"。
> - **影响**：A 线每个包单独提交、单独回退（还原 pin 提交即可）。B、C 线改动 Host 的只读接口和 `agent-contracts` 类型，需要新的 Host 能力标记，旧 Host 降级为"Host 未提供"。不涉及 Dexie 结构变更。
> - **决策**：Q1 升级先后顺序，Q2 谁提供真实环境（账号、ARM64 musl、Windows/Linux 机器），Q3 认证证据放在哪里，Q4 漂移检查只做本地报告还是接入 CI，Q5 用量来源字段进 `agent-contracts`，Q6 厂商 SDK 深度接入是否推迟，Q7 Crush 区间维持跳过。

## 1. 版本落后本身不是问题，问题是"能不能用"和"验证过没有"在产品里分不开

### 背景

- **现状**：运行目录 [`protocol/external-agent-runtimes.json`](../../protocol/external-agent-runtimes.json) 由各 Agent 包的 manifest 生成，探测到的版本经 [`assessRuntimeVersion`](../../packages/agent-runtime-kit/src/lifecycle/runtime-version.ts) 判定：超出区间直接拒绝，区间内未认证的需用户确认一次，认证过的无需确认。沙箱镜像另有一份 bundle 锁 [`deploy/bundle/agent-versions.json`](../../deploy/bundle/agent-versions.json)，它不是认证。
- **问题**：
  1. 只有 12 个运行时声明了区间，5 个有认证版本，其余 29 个"无区间即未认证"，每次都要用户确认。
  2. 主要版本线全部落后，其中 Codex 镜像 `0.157.1` 低于按 turn 分叉所需的 `0.159.2`。
  3. 用户和配对客户端都看不出"镜像里有""区间允许""验证过"分别是什么状态。
- **要回答的问题**：怎样让每次升级都有可复查的验证证据、可以单独回退，并让所有客户端看到同一份 Host 判定。
- **答案**：升级逐家走固定流程（A 线）。认证记录与漂移报告放在同一份数据上（B 线）。Host 侧状态与运行诊断通过 Host 接口统一发出（C 线）。

### 目标

| 编号 | 目标                                                                                                                         | 验收（§7） |
| ---- | ---------------------------------------------------------------------------------------------------------------------------- | ---------- |
| G1   | §2.1 的 13 条版本线（覆盖审计第二节除 OpenClaude、Crush 外的全部行），每条都有"已升级并认证"或"维持现状并记录原因"之一的结论 | AC1        |
| G2   | 每次认证都有证据记录：版本、平台、冒烟命令、结果、日期、提交                                                                 | AC2        |
| G3   | 一条命令列出所有 pin 与上游最新版的差距，覆盖根 workspace、sidecar、bundle npm 锁、DSH 渠道和支持区间                        | AC3        |
| G4   | 桌面设置页和配对客户端对同一运行时显示相同的分项状态                                                                         | AC4        |
| G5   | 每次跨端运行能按运行 ID 关联 Host、适配器版本、恢复、缺帧、审批等待和终态；每条用量标明来源                                  | AC5        |

### 非目标

- **不接入厂商 SDK 替代 ACP**（Copilot SDK `2.0.4`、Qwen SDK `0.1.41`、Pi TS SDK、Codex 的 goal/queue 接口）。只在某个产品功能被证明 ACP 做不到时，另立计划（Q6）。
- **不试用 ACP wire v2**（上游仍为 Preview）。SDK 2.x 默认仍走 wire v1，只做这部分升级（A11）。
- **Crush 区间不动**：用户已决定跳过（Q7）。适配器缺陷已在 `8af53b6aee` 修复。
- **不改 Dexie 结构**，不新增 CI 阻断项（Q4 另议）。
- 其余系统安装型预设（Grok、Kimi、Qoder、Devin、Cursor 等 17 个）没有本仓 pin，不在 A 线；由 B1 的状态展示和 B3 的漂移报告覆盖。

## 2. 现状（已在当前代码复核）

### 2.1 版本线

"本仓"列在当前 `dev` 复核；"上游"列取自审计台账（2026-12-01），执行前重查。

| 工作包 | 版本线                       | 本仓 pin（来源）                                                                          | 上游（台账）                       | 升级必须验证的内容                                                                        | 现有真实冒烟                                                                |
| ------ | ---------------------------- | ----------------------------------------------------------------------------------------- | ---------------------------------- | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| A1     | Claude sidecar SDK           | `@anthropic-ai/claude-agent-sdk` `0.3.305`（`sidecar/package.json`）                      | `0.3.333`                          | `setPermissionMode` 回执、`PreSkillShellCommand`、受管策略下拒绝 rewind、会话存储生命周期 | sidecar 测试；`smoke:agent` 不覆盖 sidecar                                  |
| A1     | Claude ACP 桥与独立 CLI      | `claude-agent-acp` `0.81.2`（bundle 锁）                                                  | ACP `0.113.0`、CLI `2.1.333`       | ACP 启动契约、权限请求、会话恢复                                                          | `smoke:agent` 通用 ACP 通道                                                 |
| A2     | Codex app-server             | 镜像 `0.157.1`，认证 `0.150.1`                                                            | `0.172.0`                          | turn 分叉（≥ `0.159.2`）、审批、MCP、steer、恢复                                          | 无专用冒烟（Q2）                                                            |
| A2     | Codex ACP                    | `codex-acp` `1.13.1`（bundle 锁）                                                         | `2.12.1`（跨主版本）               | 启动参数、会话能力协商                                                                    | `smoke:agent` 通用 ACP 通道                                                 |
| A3     | OpenCode                     | V1 SDK 锁 `1.19.5`、镜像 CLI `1.18.32`；V2 client `2.2.7`                                 | V1 `1.19.6`、V2 `2.4.3`            | 目录就绪（F5 已修）、重连、版本能力协商、运行身份                                         | `scripts/smoke/opencode-v2-smoke.ts`（2.2.7 与 2.4.3 已于 2026-12-04 通过） |
| A4     | Pi / Oh My Pi                | Pi 镜像与认证 `1.0.2`，`pi-acp` `0.0.34`；OMP 认证 `18.22.2`、区间 `<20.0.0`              | Pi `1.7.0`、`0.0.35`；OMP `19.4.0` | Cognia extension 协议、模型切换、工具审批、恢复                                           | 无专用冒烟（Q2）                                                            |
| A5     | DeepSeek Harness 托管渠道    | 托管 `0.2.1-rc.2`、`dsh-ops 0.4.4`（[渠道定义](../../packages/agent-dsh/src/channel.ts)） | `0.2.2-rc.5`、`dsh-ops 0.5.7`      | 渠道状态迁移、SDK 与 ACP 两条路径的能力差                                                 | `deepseek-harness-adapter-smoke.ts`                                         |
| A6     | Copilot CLI                  | `1.0.84`，musl ARM64 兼容保留（bundle 锁注释）                                            | `1.0.117`                          | 先在 musl ARM64 上复验 launcher                                                           | `copilot-acp-smoke.ts`                                                      |
| A7     | Gemini CLI / Antigravity     | Gemini `0.61.0`；Antigravity 列独立 ACP server                                            | Gemini `0.71.1`；官方 `agy acp`    | 个人账号迁往 Antigravity 后两种登录路径的握手                                             | `gemini-history-smoke.ts`、`antigravity-acp-smoke.ts`                       |
| A8     | Qwen Code                    | `0.24.6`                                                                                  | `0.29.1`                           | ACP 启动、权限、会话                                                                      | `smoke:agent` 通用 ACP 通道                                                 |
| A9     | Goose                        | 认证 `1.52.0`，区间 `<2.0.0`                                                              | `1.61.1`（区间内）                 | 恢复、MCP、手动 compaction                                                                | `goose-acp-smoke.ts`、`goose-v156-smoke.ts`                                 |
| A10    | Kiro / Factory Droid / Cline | `2.21.4` / `0.219.0`（仅 glibc）/ `3.0.73`                                                | `3.8.0` / `1.24.0` / `3.0.76`      | Kiro 与 Droid 跨主版本：ACP 契约、组织登录、Linux 分发                                    | `cline-acp-smoke.ts`；Kiro、Droid 无（Q2）                                  |
| A11    | ACP TypeScript SDK           | `@agentclientprotocol/sdk` `1.5.0`（根、`agent-acp`、`agent-contracts`、`plugin-sdk`）    | `2.12.0`，schema `1.35.0`          | wire v1 行为不变；`plugin-sdk` 依赖变化触发作者工具包重新 pin                             | ACP fixture 与 `smoke:agent`                                                |

### 2.2 认证与漂移

- **认证覆盖**：41 个运行时中 12 个有 `supportedRange`，5 个有 `certifiedVersions`（Aider `0.86.2`、Goose `1.52.0`、Codex app-server `0.150.1`、Pi `1.0.2`、Oh My Pi `18.22.2`）。认证只是 manifest 里的一个版本列表，没有记录在哪个平台、用哪条冒烟验证过。DeepSeek Harness 是例外，有单独的 [`protocol/deepseek-harness-channel-certification.json`](../../protocol/deepseek-harness-channel-certification.json)。
- **现有一致性 gate**（都只比本仓内部，不查上游）：`pnpm audit:external-agent-runtimes`（目录与 manifest）、`pnpm check:runtime-versions`（pin 与来源）、`node scripts/build/bundle-agent-versions.mjs check`（bundle 锁、npm 锁、目录、Dockerfile 参数）。
- **Dependabot**（[`.github/dependabot.yml`](../../.github/dependabot.yml)）只覆盖根目录 npm、cargo 和 GitHub Actions。`sidecar/`（独立锁文件）和 `deploy/bundle/npm/` 不在其中。系统安装的支持区间没有任何上游比对。

### 2.3 跨端展示

- 桌面设置页的 [`runtime-governance-panel.tsx`](../../components/agent/external-agent/runtime-governance-panel.tsx) 展示本机的版本判定。
- 配对客户端通过 Host RPC 读写 Agent 配置（`external_agent_config_*`）。这些响应不含版本判定。运行时探测 `external_agent_detect_runtimes` 只在桌面 Host 上声明（[`host-feature-manifest.ts`](../../lib/platform/host-feature-manifest.ts) 中按 `platform === "tauri"` 加入），headless Host 不提供。
- 结论（推断）：配对客户端看不到 Host 的"区间内但未认证"等状态，只能在运行失败后看到错误。

### 2.4 运行诊断与用量

- 配对运行帧已带运行 ID 和序号；F1 之后，缺帧、Host 需要更新、回复不完整都有诊断码（`externalReplyIncomplete`、`hostUpdateRequired`）。
- [`ExternalAgentTokenUsage`](../../packages/agent-contracts/src/external-agent.ts) 没有来源字段。执行语义里的 `usageReport` 只有 `"turn" | "none"`，区分不了"原生报告""估算""未知"。
- `lib/agent-trace/` 已有 GenAI OTLP 导出，但外部运行的 Host、适配器版本、恢复次数、缺帧数、审批等待都没有作为属性挂上去。

## 3. 设计

### 3.1 三条线的依赖：B1 先行，A 线各包相互独立，C 线依赖 B1 的状态模型

```mermaid
flowchart LR
  B1["B1 三态状态模型<br/>bundled / inRange / certified"] --> B2["B2 认证证据记录"]
  B1 --> C1["C1 Host 运行时状态接口"]
  B2 --> A["A1–A11 逐家升级<br/>（每包独立提交与回退）"]
  B3["B3 本地漂移报告"] --> A
  C1 --> C2["C2 运行诊断记录"]
  C3["C3 用量来源字段"] --> C2
```

结论：A 线不阻塞 B、C 线，但 A 线每个包都要在 B2 的证据记录里留一条，所以 B2 先做。

### 3.2 A 线：每家升级都走同一套固定流程

| 步骤         | 内容                                                                                                                                                         | 产物                                |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------- |
| 1 候选锁定   | 选定上游版本，下载并核对 SHA-256 或 sigstore；系统安装型只改 manifest 区间                                                                                   | 候选版本号、校验记录                |
| 2 契约比对   | 比对适配器实际用到的接口在两个版本间是否变化：命令行参数、协议消息类型、HTTP 路由与字段、事件结构。做法同 `b94e47dd14`（OpenClaude）和 `8af53b6aee`（Crush） | 比对表，写进提交说明                |
| 3 真实冒烟   | 跑该运行时的现有冒烟或 `pnpm smoke:agent <runtime>`；需要账号的加 `--live`                                                                                   | `.cache/smoke-agent/<runtime>.json` |
| 4 记录与放行 | 更新 manifest 的 `supportedRange`、`certifiedVersions`，以及 bundle 锁和 npm 锁；重新生成目录；B2 证据记录加一条                                             | 一个提交，含 changeset              |
| 回退         | 还原该提交。旧版本仍在区间内的保持可用；认证列表随提交一起回退                                                                                               | —                                   |

**规则**：

- 没有真实冒烟结果，只能放宽区间（仍需用户确认），不能写进 `certifiedVersions`。
- 跨主版本的（Codex ACP 2.x、Kiro 3.x、Droid 1.x）必须先做步骤 2，再决定是否需要改适配器。
- Copilot 的 musl ARM64 保留规则不变：先复验 launcher，不通过就继续保留，并在 bundle 锁注释里更新复验日期。

各包的优先级沿用台账建议：**A1 Claude、A2 Codex、A3 OpenCode 优先**（产品主路径），其余按 Q1 排序。

### 3.3 B 线：认证与漂移

- **B1 三态状态模型**。每个运行时同时给出三个独立事实：`bundled`（bundle 锁里有没有、什么版本）、`inRange`（探测版本是否在 `supportedRange` 内）、`certified`（是否在 `certifiedVersions` 中，附证据）。数据都已存在，改动只是在 governance 面板和 C1 的接口里分开展示，不再只显示一个合并结论。i18n 新增文案中英文同步。
- **B2 认证证据记录**。推荐新增 `protocol/external-agent-certifications.json`，形状参照 DeepSeek Harness 渠道认证文件。每条记录包含运行时、版本、平台（os/arch/libc）、冒烟命令、结果、日期、提交。由生成脚本校验：`certifiedVersions` 里的每个版本至少有一条通过的证据。替代方案见 §4。
- **B3 本地漂移报告**。新增 `pnpm agents:drift`，只读，联网查询公开的 npm、PyPI、GitHub Releases，输出每条 pin 的本仓版本、上游 latest/stable、落后的主/次/补丁版本数，并标出超出区间的上游版本。覆盖 2.2 中所有来源。报告写入 `.cache/agents-drift/`，不进 gate（Q4）。另把 `sidecar/` 与 `deploy/bundle/npm/` 加入 Dependabot。

### 3.4 C 线：跨端状态与运行诊断

- **C1 Host 运行时状态接口**。Host 新增一个只读 RPC，所有 Host（桌面与 headless）都提供。它按运行时返回分项状态：安装（路径、探测版本）、版本判定（B1 三态）、登录或认证、设备授权、最近一次握手结果、协商出的能力。配对客户端的 Agent 管理页直接消费，不再在客户端推断。新增 Host 能力标记；旧 Host 上显示"Host 版本过旧，无法报告状态"。响应要加进封闭的响应 schema 目录 [`protocol/companion-response-schemas.json`](../../protocol/companion-response-schemas.json) 并更新契约哈希。
- **C2 运行诊断记录**。每次外部运行在 agent-trace span 上挂有限取值的属性：Host 类型（desktop/headless）、运行时 ID、适配器包版本、探测到的 CLI 版本、是否恢复会话、缺帧数、补发次数、审批等待总时长、终态。不放提示词或输出内容。
- **C3 用量来源**。`ExternalAgentTokenUsage` 加 `source: "reported" | "estimated"`；拿不到用量时不写这条记录，界面显示"未知"。各适配器按实际来源填写。台账里 DSH ACP 路径缺用量、A2A 无用量的情况会显式呈现为"未知"，而不是 0。

## 4. 方案选择

| 决策               | 选择                                 | 备选                         | 选择理由                                                                                      | 代价                                                   |
| ------------------ | ------------------------------------ | ---------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| 升级粒度           | 每家一个工作包、一个提交             | 一次性批量升级               | 出问题能单独回退；跨主版本的不拖累其他包                                                      | 提交多、评审次数多                                     |
| 放宽区间的证据门槛 | 契约比对即可放宽，认证必须有真实冒烟 | 必须真实冒烟才能放宽         | 放宽后仍需用户确认一次，风险可控；真实环境不足时不至于让用户完全用不了（OpenClaude 即此情况） | 区间内可能有未暴露的行为差异                           |
| 认证证据位置       | 新增证据文件，由生成脚本校验         | 只在 manifest 里保留版本列表 | 能回答"在哪个平台、用哪条冒烟验证"；已有 DSH 先例                                             | 多一份生成产物和校验                                   |
| 漂移检查形态       | 本地只读报告                         | CI 定时任务或阻断 gate       | gate 必须离线可复现；开发期不新增 CI 项                                                       | 需要有人定期运行                                       |
| 运行时状态由谁判定 | Host 判定，客户端只展示              | 客户端用配置自行推断         | 只有 Host 知道实际安装和握手结果；所有客户端一致                                              | 需新 RPC、能力标记和 schema 目录变更                   |
| 用量来源           | 用量记录上加 `source` 字段           | 只在执行语义上声明           | 同一适配器在不同轮次可能有不同来源（如最终帧补报）                                            | `agent-contracts` 类型变更，可能触发作者工具包重新 pin |

## 5. 兼容、失败与回退

| 场景                                  | 处理                                                                           |
| ------------------------------------- | ------------------------------------------------------------------------------ |
| 升级后某平台冒烟失败                  | 该包不放行；如已发布则还原提交。区间与认证随提交回退，用户侧回到原来的确认流程 |
| 配对客户端连旧 Host                   | 没有 C1 能力标记时显示"Host 版本过旧"，不发请求、不推断状态                    |
| 新客户端发来 Host 不认识的字段        | C1 是只读查询，Host 忽略未知字段；响应按封闭 schema 校验                       |
| 漂移报告查询上游失败                  | 该条标记"查询失败"，其余照常输出；不影响任何构建                               |
| 认证证据与 `certifiedVersions` 不一致 | 生成脚本报错，阻止提交（本仓内一致性检查，离线可复现）                         |
| 旧数据里的用量没有 `source`           | 读取时视为"未知"；不迁移旧数据                                                 |

## 6. 安全与隐私

- **真实冒烟**：使用隔离的 HOME/XDG 目录和本地模型桩，默认不读取用户凭据（与 `pnpm smoke:agent` 现有约定一致）。需要真实账号的 `--live` 运行，由提供账号的人在自己的机器上执行，结果只回传报告 JSON，不回传凭据（Q2）。
- **下载的二进制**：每个候选都核对厂商发布的 SHA-256 或 sigstore 签名，放在独立的空目录里，用参数传路径运行。
- **漂移报告**：只查询公开注册表的包名和版本，不发送任何用户数据。
- **C1/C2**：状态与诊断只含 ID、版本、计数、时长和枚举，不含提示词、输出、路径中的用户名。C1 沿用现有设备授权；查询其他设备的 Host 需要同样的配对授权。

## 7. 验收

| 编号 | Given / When / Then                                                                                                                             | 命令或方式                                                                                                              |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| AC1  | Given §2.1 的 13 条版本线，When 本计划完成，Then 每条都在评审记录里有"已升级并认证"或"维持并说明原因"                                           | 评审记录表；`pnpm audit:external-agent-runtimes`、`pnpm check:runtime-versions`、`bundle-agent-versions.mjs check` 通过 |
| AC2  | Given 某版本写进 `certifiedVersions`，When 运行生成检查，Then 必须存在一条该版本通过的证据（平台、命令、日期、提交），否则失败                  | 生成脚本的 `--check` 模式与其单元测试                                                                                   |
| AC3  | Given 根、sidecar、bundle npm、DSH 渠道和区间里的全部 pin，When 运行 `pnpm agents:drift`，Then 每条都列出本仓与上游版本；一条查询失败不影响其他 | 报告脚本单元测试（注入假的注册表响应）；人工跑一次真实查询                                                              |
| AC4  | Given 同一个 Host 上一个"区间内未认证"的运行时，When 桌面设置页与配对客户端分别打开，Then 两边显示相同的三态和分项状态；旧 Host 显示"版本过旧"  | 组件测试（中英文文案）、Host RPC 测试、配对 E2E 一条                                                                    |
| AC5  | Given 一次配对运行出现 1 次缺帧和 1 次审批等待，When 导出 trace，Then span 带运行时、适配器版本、缺帧数、等待时长与终态；用量记录带 `source`    | trace 导出测试、各适配器用量来源测试                                                                                    |

本地无法验证：Windows、Linux、musl ARM64、各厂商真实账号下的 `--live` 运行，以及真实配对设备。这些都依赖 Q2。

## 8. 工作包与阶段

| 阶段 | 工作包                                 | 依赖    | 负责角色                  | 需要的真实环境                                    | 回退条件                          |
| ---- | -------------------------------------- | ------- | ------------------------- | ------------------------------------------------- | --------------------------------- |
| P0   | B1 三态状态模型与展示                  | 无      | 外部 Agent 维护           | 无                                                | 还原提交                          |
| P0   | B2 认证证据记录与校验                  | B1      | 外部 Agent 维护           | 无（现有 5 个认证版本补登记，缺证据的列为待补）   | 还原提交                          |
| P0   | B3 漂移报告与 Dependabot               | 无      | 沙箱镜像与部署            | 无（需联网）                                      | 删除脚本与配置                    |
| P1   | A1 Claude                              | B2      | 外部 Agent 维护           | Anthropic 账号；macOS 与 Linux                    | 任一必验项失败即不放行或还原      |
| P1   | A2 Codex（app-server 与 ACP 分开提交） | B2      | 外部 Agent 维护           | OpenAI/ChatGPT 账号；musl 与 glibc 镜像           | 同上                              |
| P1   | A3 OpenCode                            | B2      | 外部 Agent 维护           | 已有 2.4.3 冒烟；登录路径需账号                   | 同上                              |
| P2   | A4–A10 其余厂商                        | B2      | 外部 Agent 维护、镜像维护 | 各厂商账号；musl ARM64（Copilot）；Linux（Droid） | 同上                              |
| P3   | A11 ACP SDK 2.x（wire v1）             | P1 完成 | 外部 Agent 维护           | 无账号需求；需全部 ACP 冒烟回归                   | 还原提交；作者工具包 pin 随之回退 |
| P3   | C3 用量来源                            | 无      | 可观测性                  | 无                                                | 还原提交                          |
| P4   | C1 Host 运行时状态接口                 | B1      | Host/配对                 | 配对设备一台                                      | 关闭能力标记；客户端回到旧展示    |
| P4   | C2 运行诊断记录                        | C1、C3  | 可观测性                  | 配对设备一台                                      | 还原提交                          |

## 9. 需要决定

| 编号 | 问题                             | 选项                                                                                | 建议                                                  |
| ---- | -------------------------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Q1   | A 线顺序                         | ① 按台账：Claude → Codex → OpenCode → 其余 ② 按用户使用量 ③ 按落后程度              | ①，主路径先行；P2 内部按使用量排                      |
| Q2   | 真实环境由谁提供                 | ① 维护者在自己机器上跑冒烟并回传报告 ② 允许自动化代理运行下载的二进制 ③ 专用测试机  | ①；需要的账号和平台见 §8，每包开始前确认              |
| Q3   | 认证证据放在哪里                 | ① 新增 `protocol/external-agent-certifications.json` ② 只保留 manifest 里的版本列表 | ①                                                     |
| Q4   | 漂移检查形态                     | ① 本地报告 ② CI 定时报告 ③ CI 阻断                                                  | ①；开发期结束后再议 ②                                 |
| Q5   | 用量来源字段进 `agent-contracts` | ① 加 `source` 字段 ② 只在执行语义声明                                               | ①；如触发作者工具包重新 pin，与 A11 合并一次          |
| Q6   | 厂商 SDK 深度接入                | ① 推迟，出现 ACP 做不到的具体需求再立项 ② 现在评估 Copilot/Qwen SDK                 | ①                                                     |
| Q7   | Crush 区间                       | ① 维持 `<0.99.0`（用户已于 2026-12-04 选择跳过） ② 跑实验脚本后放宽                 | ①；实验脚本 `.cache/f8-crush/crush-spike.ts` 留作备用 |

## 10. 待办

| 待办                         | 负责角色        | 截止        |
| ---------------------------- | --------------- | ----------- |
| 评审 Q1–Q7                   | 外部 Agent 维护 | 2026-12-11  |
| 确认 P1 所需账号与平台（Q2） | 外部 Agent 维护 | 2026-12-11  |
| 执行前重查第 2.1 节上游版本  | 外部 Agent 维护 | P1 开始当天 |

## 11. 评审记录

| 日期       | 评审人 | 结论   | 备注                     |
| ---------- | ------ | ------ | ------------------------ |
| 2026-12-04 | —      | 待评审 | 初稿，由审计修复轮次产出 |

## 12. 来源

- 审计台账：[`docs/evidence/2026-12-01-external-agent-sdk-support-audit.md`](../evidence/2026-12-01-external-agent-sdk-support-audit.md)
- 运行目录与生成：[`protocol/external-agent-runtimes.json`](../../protocol/external-agent-runtimes.json)、`pnpm gen:external-agent-runtimes`
- 版本判定：[`packages/agent-runtime-kit/src/lifecycle/runtime-version.ts`](../../packages/agent-runtime-kit/src/lifecycle/runtime-version.ts)
- 沙箱 bundle 锁：[`deploy/bundle/agent-versions.json`](../../deploy/bundle/agent-versions.json)、[`scripts/build/bundle-agent-versions.mjs`](../../scripts/build/bundle-agent-versions.mjs)
- 冒烟：[`scripts/smoke/agent.ts`](../../scripts/smoke/agent.ts)（`pnpm smoke:agent`）及 `scripts/smoke/*-smoke.ts`
- Host 能力标记：[`lib/platform/host-feature-manifest.ts`](../../lib/platform/host-feature-manifest.ts)
- 用量类型：[`packages/agent-contracts/src/external-agent.ts`](../../packages/agent-contracts/src/external-agent.ts)、[`packages/agent-contracts/src/semantics.ts`](../../packages/agent-contracts/src/semantics.ts)

## 13. 执行记录（A 线）

2026-12-05 执行。所有契约比对都基于上游发布的包、类型声明、文档和变更日志，没有运行任何下载的厂商代码（Q2 选项②未获允许），因此下表"已升级"的各行都不是认证：`certifiedVersions` 一律未改，真实冒烟仍待补。

| 工作包 | 结论                     | 版本                                                          | 提交                                                              | 仍需的真实验证                                                                              |
| ------ | ------------------------ | ------------------------------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| A1     | 已升级，未认证           | SDK `0.3.336`；镜像 claude-agent-acp `0.114.0`、CLI `2.1.332` | `34d9e3cecb`、`0836b3c32e`；作者工具包 `98ca209517`、`c2af7bc993` | sidecar 真实会话：权限模式回执、PreSkillShellCommand、Interrupt                             |
| A2     | 已升级，未认证           | app-server `0.172.0`；codex-acp `2.13.0`                      | `294321b858`、`5ea3e4eccc`                                        | `smoke:agent` Codex 两条通道                                                                |
| A3     | 已升级，未认证           | V1 SDK 与镜像 `1.19.6`；V2 client `2.4.3`                     | `c464d243af`                                                      | V1 ACP 冒烟；V2 已有 2026-12-04 的 2.4.3 冒烟                                               |
| A4     | 已升级，未认证；OMP 维持 | Pi `1.8.0`、pi-acp `0.0.35`；OMP 不变                         | `2404eed577`                                                      | Pi 真实会话（适配器认证仍为 `1.0.2`，镜像中的 Pi 显示"未认证"）；OMP `19.4.x` 冒烟          |
| A5     | 维持 `0.2.1-rc.2`        | —                                                             | —                                                                 | 见下                                                                                        |
| A6     | 维持 `1.0.84`            | —                                                             | —                                                                 | 见下                                                                                        |
| A7     | 进行中                   | 解析器支持 `0.72` 的 `$patch`；镜像待升 `0.72.0`              | `82b804b33c`                                                      | 维护者运行 `scripts/smoke/gemini-history-smoke.ts`（离线、无账号）后提交镜像与样本          |
| A8     | 已升级，未认证           | `0.29.3`，镜像剔除未使用的 Bun（约 107 MB/架构）              | `31a604f0cc`                                                      | `smoke:agent qwen-code`                                                                     |
| A9     | 维持                     | `1.61.1` 已在 `<2.0.0` 内                                     | —                                                                 | 认证新版本需 `goose-acp-smoke.ts`                                                           |
| A10    | 已升级，未认证           | Cline `3.0.76`；Droid `1.28.0`；Kiro `3.8.2`（默认 V3）       | `ecc35574d2`、`1c1dd2e335`、`94a8d0d520`                          | Cline 账号冒烟；Droid 与 Kiro 无冒烟（Q2），Kiro 的 musl 构建实际运行 V3 还是 V2 需运行确认 |
| A11    | 未开始                   | 目标 `2.12.x`                                                 | —                                                                 | 见下                                                                                        |

**A5 暂缓原因（用户 2026-12-05 决定）。** 托管渠道本身就是认证：安装器在激活前校验整份渠道认证，没有"镜像先行、认证在后"的余地。升到 `0.2.2-rc.5` 需要同时完成三件事：按新发布刷新全部 295 个包的覆盖表；`dsh-ops` 从 `0.4.4` 升到 `0.5.7` 时，`scripts/build/stage-dsh-ops-runtime.mjs` 按文本锚点打的路径限制补丁要基于新源码重写并重新编译；再跑渠道冒烟与一致性检查（运行厂商代码）。

**A6 暂缓原因（用户 2026-12-05 决定）。** 2026-12-05 静态复查：`1.0.121` 的 `@github/copilot-linuxmusl-arm64` 仍是单个动态链接 musl 的内嵌 Node 二进制，不含 `1.0.84` 那样完整的 JS 分发，上游变更日志也没有 musl ARM64 NAPI 的修复记录。是否修复只能在 musl ARM64 上实际启动确认；确认前维持保留规则。

**A11 范围（执行前复核）。** SDK `2.12.x` 的根入口只导出 v1 稳定类型，unstable 类型移到 `@agentclientprotocol/sdk/unstable`，NES 与 `Did*Document` 通知移到 `experimental/nes`。MCP-over-ACP RFD 已删除 `mcp/connect` 与 `mcp/disconnect`，`mcp/message` 改为按声明的 `serverId` 路由，可选携带 `sessionId`、`toolCallId`，因此 `packages/agent-acp` 的动态 MCP 宿主需要按新语义重写，而不只是改导入。新增 peer 依赖 `@modelcontextprotocol/server ^2.4.0`。`plugin-sdk` 的依赖变化会触发作者工具包重新 pin 和 cognia-plugins 发布。

**顺带发现（未在本轮修复）。** Qwen Code 的启动器会优先运行 `~/.qwen/updates/npm` 中已暂存的自更新版本，交互式运行可能借此绕过镜像固定的版本（`0.24.6` 已存在，非本轮引入）。会话导入的上游世代测试中 `goose` 没有登记世代样本。
