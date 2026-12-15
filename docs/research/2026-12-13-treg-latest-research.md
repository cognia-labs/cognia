# Treg（`superdesigndev/treg`）最新进展与架构调研

日期：2026-12-13  
调研范围：`superdesigndev/treg` 源码、设计文档片段（`docs/context/`）、`CHANGELOG.md`、GitHub Releases、`treg.to` 一手文档（`llms.txt`、`integrate.md`、`blog`、`compare`）及安全事件报告。未执行运行时实测或真实付费调用。

---

## 一、核心结论

**Treg 已经从早期（2026 年 7–9 月）的“团队 API Key 代理 + Python CLI”演进为一个完整的 Agent 工具基础设施平台（“OpenRouter for agent tools”）**。截至 2026-12-13，项目创建仅 5 个月即达到 **10,821 Stars / 1,250 Forks / 2,615+ PRs**，并在 **2026 年 11–12 月**集中落地了以下关键新能力：

1. **Go 单二进制 CLI 正式发布（`v1.0.0` → `v1.1.1`，12 月 8–10 日）**：静态编译、minisign 签名自更新、自动迁移清理旧 Python CLI，新增 GitHub Device Flow 登录、`--free` 过滤、`treg mark`、Copilot MCP 适配。
2. **Tool Hub 组合工具市场（`TREG_HUB_ENABLED`，已合入 `main`，默认关闭）**：允许团队将多个目录工具或自有工具编排为可发布、可收费的组合工具（JSON steps 或无网络 QuickJS 沙箱 `run.js` + `data.csv`），支持创作者分成与跨团队结算。
3. **无账号 Agent 加密支付（`TREG_AGENT_PAYMENTS_ENABLED`，已合入 `main`，默认关闭）**：通过 HTTP 402 支持 **MPP（Tempo）** 与 **x402 v2（Base / EIP-3009 + SIWX）** 钱包按次付费，余款自动转为该钱包的链上专属余额。
4. **能力路由层（`treg.<capability>`）大幅扩展**：从早期“无路由”演进为 **117 个标准化能力契约**（含抖音/小红书/B 站、AI 搜索、招聘、电商、社媒、Web 抓取、线索丰富），12 月新增多源交叉确认、严格域名匹配、实名/存活校验、动态 Redis 路由规则（`treg:route-rules:v1`）与 Shadow Provider 影子评测。
5. **产品内嵌与 Managed Auth（`@superdesign/treg-sdk` / `treg-sdk`）**：支持下游产品让终端用户通过 treg 已审核的 OAuth 应用（Instagram、Facebook Pages、GSC、GA4、Meta Ads 等）连接账号，并结合 `X-Treg-Meta` 账本归因、分级预算和 Pinned Agent Token 实现完整的多租户转售闭环。
6. **10 月 23 日安全事件后的系统性加固**：因服务端命令执行漏洞被窃取密钥，团队永久移除服务端 CLI 执行（`POST /run` 无条件 503），并陆续补齐 AWS KMS 信封加密、独立 `TREG_ADMIN_PORT`、DNS-pinned SSRF 防护、WorkOS 企业 SSO/Directory Sync、凭证回显脱敏与人员退出抑制名单（HTTP 451）。
7. **许可证红线**：Apache 2.0 + 附加条款——允许企业内部自托管，也明确允许在商业产品中**调用托管的 `treg.to` API 并转售计费**，但**禁止**将 treg 代码（含修改版）用于向第三方提供托管/嵌入式注册表服务（竞品 SaaS）。

---

## 二、调研基线与项目快照

| 维度          | 一手核验事实                                                                                                                                                 | 来源                                                                                                                                                                                               |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 仓库与官网    | `https://github.com/superdesigndev/treg` · `https://treg.to`（Superdesign Dev Pty Ltd）                                                                      | [GitHub API](https://api.github.com/repos/superdesigndev/treg)                                                                                                                                     |
| 核验基线      | `main` 最新提交 `8951c329`（`2026-12-13T10:20:45Z`，PR `#2584` / `#2615`）                                                                                   | [GitHub Commits API](https://api.github.com/repos/superdesigndev/treg/commits?per_page=15)                                                                                                         |
| 社区规模      | 创建于 `2026-07-15`；**10,821 Stars**、**1,250 Forks**、609 Open Issues                                                                                      | [GitHub API](https://api.github.com/repos/superdesigndev/treg)                                                                                                                                     |
| 最新 CLI 发布 | `v1.0.0`（2026-12-08）→ `v1.1.0`（12-09）→ **`v1.1.1`（12-10）**；Beta 周期 `v1.0.0-beta.1`–`beta.7`（11-07 至 12-07）                                       | [GitHub Releases](https://api.github.com/repos/superdesigndev/treg/releases?per_page=15)                                                                                                           |
| 目录规模      | **4,300+ Endpoints / 150+ Providers**（含 **117 个**一等路由能力 `treg.<capability>`）                                                                       | [`treg.to/llms.txt`](https://treg.to/llms.txt)、[`contracts.yaml`](https://raw.githubusercontent.com/superdesigndev/treg/main/src/treg/catalog/contracts.yaml)                                     |
| 定价模式      | 托管服务预付余额按次计费，**0% 加价（at cost）**，新验证账号赠 `$1.00` 额度；整数微美元（`1 micro = 1e-6 USD`）记账                                          | [`integrate.md`](https://treg.to/integrate.md)、[`money.md`](https://raw.githubusercontent.com/superdesigndev/treg/main/docs/context/architecture/money.md)                                        |
| 许可证        | Apache 2.0 + Additional Terms（禁止面向第三方提供托管/嵌入式竞品服务）                                                                                       | [`LICENSE`](https://raw.githubusercontent.com/superdesigndev/treg/main/LICENSE)                                                                                                                    |
| 后端技术栈    | Python（FastAPI + SQLModel + Alembic 148 个迁移版本 + Postgres/SQLite + Redis KV + Cloudflare R2 `obstore` + Iceberg）、Vue Dashboard、Go CLI、TS/Python SDK | [`README.md`](https://raw.githubusercontent.com/superdesigndev/treg/main/README.md)、[`docs/context/README.md`](https://raw.githubusercontent.com/superdesigndev/treg/main/docs/context/README.md) |

---

## 三、“新的 Treg”：2026 年 11–12 月核心新能力拆解

### 1. Go 单二进制 CLI（`v1.0.0`–`v1.1.1`）取代冻结的 Python CLI

- **背景与兼容策略**：原 Python CLI（`src/treg/cli.py`）已**冻结**作为行为基准；新的 Go 实现位于 `cli/`，通过 GoReleaser 构建 6 个平台单文件（~4.0–4.5 MB），共享同一份 `~/.treg/config.json` 与输出契约，并通过 `tests/cli_go` 跑双 CLI 全量行为一致性和伪终端（PTY）测试（[`cli-binary.md`](https://raw.githubusercontent.com/superdesigndev/treg/main/docs/context/interface/cli-binary.md)）。
- **供应链安全与自更新**：发布产物附 `SHA256SUMS` 与 **minisign** 签名（`SHA256SUMS.minisig`），公钥编译进二进制（`TREG_UPDATE_KEY`）；支持 S3 镜像回退（仍校验官方签名），并在后台通过 `treg __update` 每日自更新及自动卸载遗留 `uv`/`pipx` Python 包。
- **Go 二进制独占新特性**：
  - `treg login --github`：GitHub Device Flow 登录（`v1.1.0`/`v1.1.1` 刚刚发布，2026-12-09/10）。
  - `treg catalog search --free`：按每日免费工具过滤。
  - `treg mark` 与 `treg review --rows`：行级结果纠错/确认反馈闭环。
  - `--ref <code>`：面向 Dub Partners 联盟伙伴的归因码。
  - **GitHub Copilot 原生支持**：写入 `$COPILOT_HOME/mcp-config.json`，并识别 `copilot-cli` / `copilot-vscode` 运行时。
  - `treg skill install <name>`：当团队无同名技能时自动回退安装注册表公共技能。

### 2. Tool Hub：可组合、可定价的工具市场（`TREG_HUB_ENABLED`）

已合入 `main` 且标记为 `status: shipped`（受 `TREG_HUB_ENABLED` 控制，默认关闭，支持按团队/用户白名单灰度）（[`CHANGELOG.md`](https://raw.githubusercontent.com/superdesigndev/treg/main/CHANGELOG.md)、[`hub.md`](https://raw.githubusercontent.com/superdesigndev/treg/main/docs/context/architecture/hub.md)）：

- **打包规范**：一个目录 4+1 个文件：`recipe.json`（声明输入/输出/依赖 `uses`/定价）、声明式 JSON steps 或 `run.js` 脚本、`check.json`（发布时真实执行验收）、`README.md`，以及可选 `data.csv`（脚本通过 `ctx.data` 直接把表格变成免数据库 API）。
- **沙箱隔离**：`run.js` 在独立短生命周期子进程 `python -m treg.hub_sandbox` 中由 **QuickJS** 执行——清空环境变量、私有临时 HOME、独立进程组 + POSIX rlimits + 墙钟强杀；引擎内**无网络、无文件系统、无 `require`/`process`/定时器**。唯一出口是通过 stdin/stdout JSON 行协议调用宿主 `ctx.call`，由宿主强制校验 `uses` 域名/工具白名单、步骤上限和费用上限；禁止嵌套调用其他 Hub 工具（深度恒为 1）。
- **双团队安全与计费隔离**：一次运行中，调用公开目录工具按**调用方**扣费和用调用方自有 Key；调用作者自有工具按**作者**凭证免计量执行，且作者日志不暴露调用方身份（`hub-caller:<org>`），调用方也永不接触作者密钥。
- **创作者变现与审核**：
  - 支持固定价（`per_call`）、按结果条数（`per_result`）、按上游费用比例（`percent`）或脚本动态 `ctx.charge(usd, note)`，上游供应商费用另计。
  - 成功结算时通过 `money.settle_to_in_transaction` 原子划转为作者的 `earned` 余额（treg 唯一的跨团队资金流转，空结果自动免收作者费）。
  - 公开上架需超管审核（`HubListing.reviewed`）；已审核工具发新版必须再审（代码 diff + 校验输出字段是否退化 `_fields_lost`）。
  - 入口：CLI `treg hub init|run|publish|ls|earnings|price|list|unlist|log|retire`、MCP `hub_create|hub_update|hub_mine`、分享页 `/hub/<id>` 与 Agent 版 `/hub/<id>.md`。

### 3. Agent Payments：无账号钱包按次付费（MPP + x402）

已合入 `main`（受 `TREG_AGENT_PAYMENTS_ENABLED` 控制，默认关闭）（[`CHANGELOG.md`](https://raw.githubusercontent.com/superdesigndev/treg/main/CHANGELOG.md)、[`agent-payments.md`](https://raw.githubusercontent.com/superdesigndev/treg/main/docs/context/architecture/agent-payments.md)）：

- **零注册调用流**：请求 `/call/<id>` 不带 `X-Treg-Token` 且不带 cookie 时，treg 返回 HTTP `402` 支付挑战，支持两条加密支付轨道：
  - **MPP（Machine Payments Protocol）**：Tempo 链 `charge` 意图（TIP-20，6 位小数对应微美元）。
  - **x402 v2**：Base 链 `exact` 方案（USDC / EIP-3009）。
- **余款即余额 + 零转账签名复用**：每次支付至少满足最低门槛（默认 `$0.05`）或预留报价，调用按真实成本结算，未花完或失败释放的部分保留在该 `(network, wallet_address)` 专属的机器团队余额中（永不现金退款）。后续调用通过**零金额签名证明**消费余额——MPP 使用 EIP-712 `Proof`，x402 使用 **SIWX（`sign-in-with-x`，EIP-4361）**；轮询自有异步任务仅需 proof-only 402，免费。
- **反滥用与范围边界**：仅开放平台自有 Key 可直接定价的目录端点（拒绝 `treg.*` 路由端点、OAuth 端点、按实际用量事后计费端点和自有工具）；对未付费询价、带支付头请求及全局链上校验实施原子速率限制；不支持 EIP-1271 合约钱包 SIWX。

### 4. 能力路由（`treg.<capability>`）、智能校验与数据飞轮

`AGENTS.md` 明确提到早期 treg 曾“没有路由器”，如今已成长为平台最核心的差异化层（[`contracts.yaml`](https://raw.githubusercontent.com/superdesigndev/treg/main/src/treg/catalog/contracts.yaml)、[`CHANGELOG.md`](https://raw.githubusercontent.com/superdesigndev/treg/main/CHANGELOG.md)、[`route-rules.md`](https://raw.githubusercontent.com/superdesigndev/treg/main/docs/context/architecture/route-rules.md)、[`shadow.md`](https://raw.githubusercontent.com/superdesigndev/treg/main/docs/context/architecture/shadow.md)）：

- **117 个标准化能力契约**：覆盖 `people.*`、`companies.*`、`web.*`（`search`/`extract`/`crawl`/`map`/`answer`）、`google.serp.*`（含 `ai_mode`、`maps`、`scholar`）、`ai-search.{chatgpt,perplexity,gemini}`、`meta-ads.*`、`linkedin.*`、`x.*`、`tiktok.*`、`instagram.*`、`reddit.*`、`amazon.*`、`stocks.*`，以及国内平台 **`douyin.*`、`xiaohongshu.*`、`bilibili.*`、`weibo.*`**。所有路由端点在加载目录时由 `adapters.yaml` + fixture 往返校验自动生成，并保留完整 `raw` 原始响应。
- **12 月新增的细粒度质量与成本控制请求头**：
  - `X-Treg-Route-Max-Cost`：单次调用美元上限（若上游支持 `ceiling_param` 则透传至上游）。
  - `X-Treg-Route-Strict-Filters: 1`：跳过仅把筛选条件当“提示”的供应商，并对地域/域名/`site:` 明显违规的行做后置过滤。
  - `X-Treg-Route-Verify: true | strict | name`：查找邮箱/手机号后顺带校验；`strict` 会丢弃无效/空号并继续瀑布流尝试最多 2 家；`name` 借助 TrestleIQ 过滤美国 +1 号码挂在他人名下的误匹配。
  - `X-Treg-Route-Confirm`：双源共识——要求第二家供应商返回同一邮箱才确认命中。
  - `X-Treg-Route-Domain-Match: strict`：跳过返回前雇主域名的命中，继续追查目标域名邮箱。
  - `X-Treg-Route-Decisive`：邮箱验证返回 `unknown`/`catch-all`/`risky` 时自动追加最多 2 家供应商以拿到明确 `valid`/`invalid`。
  - `X-Treg-Route-Ad-Hashes: true`：免费附带 LinkedIn/Meta/Google 广告受众哈希。
- **免发布动态路由规则（`treg:route-rules:v1`）**：运维可在 Redis 发布按请求分段（`tld`、`input_type`、`title_class`、`country_iso2` 等）生效的供应商优先级，Worker 每 30s 异步热更新（200ms 限时、失败保留旧快照），但永远不覆盖团队自有 Key 优先规则和实时熔断健康检查。
- **Shadow Provider 影子评测与双 Arena**：
  - `treg-worker shadow collect` 从归档抽样真实流量，用私密配置异步回放给候选新供应商，只存储脱敏后的命中率、字段一致率、耗时与成本对比（`ShadowPair`）。
  - **Enrich Arena（`/enrich-arena`）** 与 **Web Arena（`/web-arena`）**：提供 Battle（并行对比）与 Waterfall（顺序瀑布流）界面，并把 30 天滚动线上成功率/延迟与人工投票/质检结果合成公开排行榜。

### 5. 产品内嵌、Managed Auth 与多租户计费（TS / Python SDK）

面向“把 treg 嵌入自家 SaaS / Agent 产品”的完整方案已成熟（[`integrate.md`](https://treg.to/integrate.md)、[`sdk-ts/README.md`](https://raw.githubusercontent.com/superdesigndev/treg/main/packages/sdk-ts/README.md)、[`end-user-connections.md`](https://raw.githubusercontent.com/superdesigndev/treg/main/docs/context/architecture/end-user-connections.md)）：

- **双语言轻量 SDK**：`@superdesign/treg-sdk`（Node 18+ / Deno / Bun / Edge）与 `treg-sdk`（Python 3.9+ sync/async），封装调用、`Idempotency-Key`、`maxCostUsd`、`meta` 和 Managed Auth。
- **Managed Auth（`X-Treg-End-User`）**：下游产品无需自行申请和过审 Meta/Google OAuth 应用，通过 `POST /end-users/{id}/connect` 生成一次性授权链接，让终端用户授权给 treg 的审核应用（支持按能力最小化申请 `read`/`post`/`write`/`manage`，Facebook Pages 与 Instagram 经由 Page 授权提供 `/oauth/pick` 实时选页流）。调用时仅使用该终端用户凭证，永不回落到团队凭证；追踪异步任务归属（`enduserjob`）；支持团队默认与单用户每日调用次数/美元上限；提供 `treg.forEndUser("cust_42").mcpConfig()` 直接喂给 MCP 运行时，模型无法切换账号。
- **账本级转售归因**：后端通过 `X-Treg-Meta` 打最多 5 个维度标签，使用 `PUT /orgs/{id}/budgets/{dim}/{val}` 设置可叠加的最多 3 个预算维度，月底通过 `GET /orgs/{id}/usage/by-tag` 直接从**不可变账本**（而非高负载下会丢弃的 audit log）对账，强制满足 `attributed + unattributed == total`。
- **客户级凭证隔离**：当凭证需下发到客户侧运行时，通过 `treg org agent-new bot --pin customer=cust_A` 铸造 Pinned Token，强制限定记账归属、调用/运行历史、归档读取与共享异步任务归属（跨租户一律返回 404）。

### 6. MCP 统一入口、上下文压缩与语义搜索（Find v2）/ 表格层（`/table/`）

- **统一 MCP 服务（`/mcp/`）与 OAuth 授权服务器**：`/mcp/v2/` 已废弃，所有新能力落在 `/mcp/`（支持 Claude.ai、ChatGPT、Claude Code、Cursor、Codex、OpenCode、DeepSeek Harness、MiniMax、Copilot、M365 Copilot）。
  - **刻意不按端点展开工具**：4,300+ 工具全部注册成 MCP Tool 会撑爆上下文；treg 仅暴露 ~12 个元工具（`catalog_search`、`catalog_get`、`call`、`call_media`、`call_result`、`resources_list`、`balance`、`my_tools`、`catalog_request`、`feedback`、`review`、`mark` + 灰度 `hub_*`）（[`mcp-oauth.md`](https://raw.githubusercontent.com/superdesigndev/treg/main/docs/context/architecture/mcp-oauth.md)）。
  - **大响应防撑爆机制**：通过 `call_result` 分页读取归档响应，首页自动生成 `jsonshape.build_outline`（按估算字节排序的前 40 个 JSON 路径、≤4 层、≤3 KiB），Agent 随后传入 `fields`（如 `items[].name`）和 `max_items` 做投影裁剪。
  - **12 月 12–13 日刚合并的底层重构（PR `#2588`–`#2596`）**：所有入口（HTTP、MCP、`/table/`、Hub、Fallback）收束到同一条强类型 `CallInput` 内部调用链，MCP 不再回环调自身 HTTP API。
- **Find v2（`/catalog/find`）**：按“工作/能力（job）”而非单个端点召回，结合词法 IDF 与 OpenRouter 向量余弦相似度（RRF 融合，向量持久化在 R2 `find-vectors/`），再经 **一次** TypeSafe System One（Jev）Noul 相关性裁判分桶（不直接按概率排序，保护真实可靠性证据排序；且永不向 Agent 暴露概率值）（[`find.md`](https://raw.githubusercontent.com/superdesigndev/treg/main/docs/context/architecture/find.md)）。
- **Table Layer（`/table/` + `/table-columns/`）**：`/call/` 的平行路由（不污染透传 query），把工具返回值统一转为 `{shape, columns, rows}` 表格结构，首批服务 Google Sheets Add-on（配套独立 PKCE OAuth 客户端 `treg-sheets` 与免费列预览）（[`table.md`](https://raw.githubusercontent.com/superdesigndev/treg/main/docs/context/architecture/table.md)）。

### 7. 垂类 API 与工作流 Skills（2026 年 9–12 月密集发布）

结合 `treg.to/blog` 与 `README.md`，treg 在 11–12 月重点以 **Jev × treg** 与可安装 Skills（`npx skills add superdesigndev/treg`）推动 GTM/增长/调研场景落地：

- **Local Business API（12-02）**：基于 `@typesafeai`，全球 2.8 亿+ 本地商家检索与深度调研（电话、网站、社媒、评论、Google/Meta 实时广告、Google Maps 排名），约 `$0.08/商家`。
- **Reviews API（12-02）**：16 个平台 25 亿+ 公开评论实时拉取、PII 脱敏、去重与 Jev 分类（实测 5,585 条 `$0.135`）。
- **REA for SEO（12-02）/ Marketing（11-19）/ Growth（10-29）**、**AI SEO / AI Ads Playbooks（11-27）**、**`/doomscroll`（11-19）**（6 大社媒热点筛选，272 条约 `$0.02`）、**Jobs API（11-16）**、**AI 视频生成（11-11）**（Seedance、Veo、Wan、Hailuo、Kling）、**Fish Audio S2.1 Pro** 语音合成与团队持久音色克隆、以及 **`jev-memory`**（Claude Code 偏好记忆 mod）。

---

## 四、架构设计与工程亮点

1. **严格的四层单向依赖**：`routers/ -> application/ -> domain/ -> infra/`，由 `import-linter` 在 CI 强制门禁；`identity` 和 `money` 为叶子域，域间仅允许 4 条白名单边（[`AGENTS.md`](https://raw.githubusercontent.com/superdesigndev/treg/main/AGENTS.md)）。
2. **绝不跨外部 I/O 持有数据库连接（Non-negotiable #3）**：在上游代理、R2 对象存储、AWS KMS、链上支付校验、Embedding/Judge 请求期间，必须先关闭 DB session；`reserve` 与 `settle` 拆分为独立事务。
3. **单表控制矩阵（`application/call/controls.py`）**：把所有租户/风控规则（暂停、限流、SSO、工具白名单、拒绝规则、额度、抑制名单、end-user、标签等）与所有调用入口（HTTP、MCP、`:free`、路由子调用、自有 Key 回退、Hub 步骤、Arena 等）收进一张显式矩阵表，并通过 `tests/test_call_controls.py` 对每个单元格做真实调用测试。
4. **凭证阶梯 + 忠实中继（Faithful Relay）**：优先级严格为 `团队自有 Tool → 团队 Secret → 已验证免费公开路由 → treg 平台 Key`；支持默认开启的 `own-key-fallback`（团队自有 Key 失效/欠费/限流时自动回退一次平台 Key 并标 `X-Treg-Served-Via: own-key-fallback`）。中继仅剥离 hop-by-hop、`x-treg-*` 与边缘转发头（如 `cf-*`）并注入凭证，其余字节原样转发（含保留 `Content-Length` 以避免 Meta Graph API 拒收 chunked body）。
5. **高并发微美元账本 + Allowance 批量折叠**：全部金额用整数微美元，仅 6 种账本分录（`grant`/`topup`/`reserve`/`settle`/`release`/`revoke`）；新增 `CallCharge` 队列与 Allowance Hold（迁移 `0109`–`0111`）批量折叠扣款，缓解高并发下的 Postgres 锁竞争；调用分析事件异步落到 Postgres 之外的 **Iceberg** 表，响应体归档经 Rust `obstore` 校验 SHA-256 存入私有 **Cloudflare R2**。

---

## 五、安全事件复盘与当前安全模型

### 10 月 23 日安全事件（一手披露）

根据官方[安全事件报告](https://treg.to/blog/security-incident-2026-10-23)（2026-10-25 发布）：

- **经过**：2026-10-23 ~01:30 UTC 确认攻击者利用**某服务端功能漏洞**在生产 Web 服务上实现了**未授权服务端命令执行**，目标直指平台与用户托管的 AI 推理/供应商 API Key。
- **处置**：02:24 前全局关闭该漏洞功能；02:24–02:35 轮换签名密钥与管理员 Token（全站用户 Token 失效）；03:20–10:30 逐一轮换数据库、支付、邮件、对象存储、OAuth 应用与全部平台供应商 Key；撤销可远程撤销的 Slack/LinkedIn/Facebook/Meta Ads 授权（Instagram 需用户自行在 IG 设置移除），并承诺赔付经核实的 10 月期间盗刷损失。数据库日志未发现攻击者直接查询。

### 事后架构加固与遗留边界

- **永久移除服务端 CLI 执行**：`POST /run` 在鉴权、数据库和解密之前**无条件返回 503**，服务端代码已删除运行逻辑（仅保留本地沙箱 `treg run`，以受限 `treg-run` 用户 + 出口白名单 + 文件系统 jail 运行）（[`SECURITY.md`](https://github.com/superdesigndev/treg/security)）。
- **静态加密升级**：新增 **AWS KMS 信封加密**（`TREG_KMS_KEY_ID` + `TREG_KMS_ENCRYPT_NEW`），每条凭证独立 DEK 且绑定所属团队，每次解密进 KMS 审计日志；同时支持 `TREG_AWS_SECRET_ID` 从 Secrets Manager 加载配置。
- **管理面与网络边界隔离**：支持 `TREG_ADMIN_PORT` 将 `/admin/*` 移至私网端口（公网 404）；DNS-pinned SSRF 防护在解析后直接拨号已校验的公网 IP，防 DNS Rebinding。
- **企业治理与隐私**：新增 **WorkOS Enterprise SSO + Directory Sync**、Cloudflare Turnstile 反注册薅羊毛、私密 **Policy Extensions** 插件点、以及 **People Opt-out Suppression（HTTP 451）** 隐私退出名单。
- **仍需注意的风险**：
  - `SECURITY.md` 仍明确标注“**This project is pre-1.0; security fixes land on `main`**”（尽管 CLI 二进制已发布 `v1.1.1`，服务端整体仍快速迭代，12 月仍在密集重做调用链）。
  - 托管版集中持有大量高价值第三方密钥，且 10 月刚发生过 RCE 级事故，外部渗透测试与完整根因复盘仍标记为“进行中”；**敏感自有 Key（如高额度 LLM Key、写权限生产 OAuth）接入托管版前需审慎评估风险**。
  - 若上游供应商在 2xx 响应体中回显凭证且目录行未标注 `echoes_credential`，可能原样返回甚至被归档，依赖人工标注防漏。

---

## 六、生态对比与对 Cognia 的参考价值

### 行业定位对比（[`treg.to/compare`](https://treg.to/compare)）

- **对比 RapidAPI / Apify**：RapidAPI 每个 API 单独订阅、格式割裂；Apify 偏重异步爬虫 Actor。Treg 主打“单一余额 + 0% 加价 + 实时数据 API + 自有 Key 优先不收费 + Agent 原生 CLI/MCP”。
- **对比同赛道 Agent 工具网关**（Agentik、Monid、Locus、FetchAPI、APIHub、AIsa、Firecrawl Alexandria）：Treg 的核心壁垒在于 **4,300+ 端点覆盖度 + 117 个实测路由契约 + Managed Auth + 刚刚成型的 Tool Hub / 钱包支付双引擎**，且服务端开源可自托管（限内部）。

### 对 Cognia 的具体启示（经 3 路独立只读 Reviewer Subagent 交叉核验）

#### 1. 核验纠偏：Cognia 已具备、但容易漏看或未跨层复用的能力

| 原先容易误判的领域                                 | 实际源码真相（`file:line`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **响应凭证回显脱敏**                               | Cognia **已在 `ctx.network` 实现全套多编码凭证回显脱敏**（`lib/plugin/api/network-credentials.ts:88-291`，支持 raw/JSON/unicode/URL/base64/binary/error，接在 `lib/plugin/core/context.ts:1939,1993-2018`），并非只有 `oauth_exchange.rs`；但 `ctx.integrations`（`lib/integrations/action-runner.ts`）与 `lib/mcp/transport.ts` **尚未复用**。                                                                                                                                                                                                                               |
| **响应体字节上限**                                 | `packages/web-search/src/bounded-response.ts` 已被 `lib/network/proxy-fetch.ts:14`、`lib/google-docs/http.ts:24`、`lib/web/reader/*` 复用；桌面端 `proxy_http_request` 已有原生流式上限（`src-tauri/src/proxy_config/commands.rs:336,519-535`），但默认上限高达 **64 MiB**，且 Web/Mobile `browserFetch` 与桌面插件 `network:fetch`/`network:download` 均无上限。                                                                                                                                                                                                             |
| **DNS-Rebinding SSRF 防护**                        | 底层原语已存在（`crates/cognia-net/src/guarded_http.rs:407-558`、`pinned_http.rs`、Node 侧 MCP `sidecar/src/platform/net/egress-guard.ts:104-200`），**但并非全路径开启**：`proxy_http_request` 的 `block_private` 默认关闭且默认跟随重定向，导致 `defaultAuthenticatedRequest` 与桌面插件 `network:fetch`/`network:download` 实际绕过了 DNS 校验与 IP 钉住。                                                                                                                                                                                                                 |
| **可组合工具 / Playbook / Eval 门禁 / 派生健康度** | Cognia **均已具备主体实现**：发布工作流为强类型 Agent 工具（`lib/workflow/publish/run-workflow-typed-tool.ts:39-160`）和 MCP 服务（`lib/workflow/apps/mcp-service.ts:45-120`）、Skill Playbook `references/flow.yaml`（`lib/skills/playbook/flow-schema.ts` + `compile.ts`，ADR-0254）、声明式 `evals.yaml`（`lib/plugin/eval/eval-runner.ts`）与工作流发布评测门禁（`lib/workflow/quality/deployment-gate.ts`）、3 次连续失败熔断器（`lib/ai/agent/execution/capability-health.ts:12-36`、`packages/plugin-contract/src/lib/plugin/resilience/breaker-registry.ts:17-66`）。 |
| **策略矩阵与门禁测试**                             | 并非完全零散：已有 sidecar 权限阶梯黄金矩阵（`sidecar/src/policy/permission/ladder.pins.test.ts:1-130`）、`action-review` 合约与 17 通道穷举校验（`lib/policy/action-review/contract-parity.test.ts`、`verdict.sidecar-parity.test.ts`、`registry.ts`），以及 `scripts/gates/check-all.mjs:158-281` 的多项专项静态门禁。                                                                                                                                                                                                                                                      |
| **费用预算 & CLI 签名验真**                        | LLM/Run/Workflow/Plugin Agent 级美元预算已有（`ledgered-generation-seam.ts`、`run-budget-rail.ts`、`run-budget-governor.ts`、`PluginBudget`）；Rust CLI 已有 `cognia release-verify`（SHA-256 + Ed25519，`crates/cognia-cli/src/commands/release_verify.rs`），但其公钥仍是全零占位符（`release_key.rs:30-33`）导致验签默认跳过。                                                                                                                                                                                                                                             |

#### 2. 复查后真正成立、高 ROI 的改进与借鉴清单（按实证优先级重排）

| 优先级   | 议题                                                                                      | 经核验的 Cognia 真实缺口（代码证据）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | 借鉴 Treg / 复用 Cognia 已有底座的落点                                                                                                                                                                                                                                                                                                 |
| -------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **P0-1** | **补齐宿主出站安全的 3 处真实缺口（SSRF / 凭证回显 / 响应上限）**                         | ① `lib/integrations/action-runner.ts:1029-1034` 调 `proxyFetch` 未传 `blockPrivateHosts: true` 与 `redirect: "manual"`，跨源重定向不剥离非 Bearer 认证头；② 桌面插件 `network:fetch`/`network:download`（`crates/cognia-plugin-runtime/src/api_bridge.rs:1650-1815` → `http_client.rs:250-337`）无 DNS 校验/IP 钉住，且 `read_response(resp, None)` 无响应体字节上限；③ `lib/network/proxy-fetch.ts:282-286`（Web/Mobile）丢弃 `maxResponseBytes` 与 `blockPrivateHosts`；④ `action-runner.ts:1049-1055` 与 `lib/mcp/transport.ts` 未做响应凭证回显掩码 | 直接复用 Cognia 已有原语（`guarded_http.rs` / `read_bounded_response` / `lib/plugin/api/network-credentials.ts`），对齐 Treg `proxy-model.md` 的「默认 DNS-pin SSRF + 硬上限 + 错误/回显凭证掩码」基线；同时在启用 `lib/external-services/openapi/runtime.ts`（目前无生产调用方）前补全 `securitySchemes` 头/cookie 与 hop-by-hop 拦截 |
| **P0-2** | **大 JSON 工具输出的「统一归档 + 路径大纲 + 按需字段投影」**                              | `wrapDefsWithResultCap`（`result-cap.ts`）仅覆盖 Anthropic 路径内置工具，**未接入外部 MCP 与 AI SDK 执行期**；`tool-result-cap.ts:68-73` 仅在 compaction 时把超长 JSON 硬截断降级为非法纯文本；`capStructuredToolText`（`recoverable-ref.ts:88,97`）只特判 `verification_batch`；`BashSpillStore` 仅限本地 FS 且只给 `bash` / `verification_batch` 用；`web_fetch` 只有纯文本 `snapshotId`/`offset` 分页（`lib/web/fetch-cache.ts`）                                                                                                                    | 借鉴 Treg `jsonshape.build_outline` + `call_result(fields, max_items)`：对 MCP/集成/大 JSON 结果做跨端会话级归档，首屏前置 ≤3 KiB 字节排序 JSON 路径大纲（≤40 路径、≤4 层），配套只读字段投影工具，兼顾桌面/Web/Mobile                                                                                                                 |
| **P1-3** | **外部服务路由升级：复用已有健康原语 + 2xx 业务空/软失败分类 + 外部 API 单次费用上限**    | `lib/external-services/routing.ts:26-79` 仅做静态 `priority` + `browserFallback`，未接入任何已有健康/熔断原语；`error-classify.ts:28-35` 仅分类抛出的异常，无 `2xx miss` / `2xx upstream_failed` 判定；无外部收费 API 单次 `maxCostUsd` 预检                                                                                                                                                                                                                                                                                                            | 复用 `packages/web-search/src/provider-health.ts` 或 `breaker-registry.ts` 接入 `lib/external-services/routing.ts`；借鉴 Treg `contracts.yaml` 引入最小标准契约 + `raw` 透传 + `empty`/`upstream_failed` 分类器                                                                                                                        |
| **P1-4** | **跨入口统一「门禁 × 调用入口」真相表**                                                   | 虽已有单维门禁与 sidecar 权限阶梯测试，但缺少覆盖 Chat / `call_deferred_tool` / `run_code` / Workflow / Plan / Connector / Companion / Plugin Raw HTTP 的单表真调用矩阵（`check-llm-ledger-boundary.mjs:81-83` 仍无法静态证明上游 `ledger` 盖章，`run_code` 仍缺 Stop 闭环与 kill-switch）                                                                                                                                                                                                                                                              | 借鉴 Treg `controls.py` + `test_call_controls.py`，把分散的专项检查收束为一张显式矩阵表 + 逐格合约测试                                                                                                                                                                                                                                 |
| **P2-5** | **`ToolSearch` 按能力分组 + 结构化错误恢复提示**                                          | `ai-sdk-tool-search.ts:222-268` 与 `semantic-tool-router.ts:103-216` 均为单工具平铺检索；`mcp_metrics` 只喂给 Health UI 未参与排序；`runtime-gateway.ts:509-515` 仅映射 `needs-auth`/`blocked`/`timeout`/`aborted`/`call-failed`（AI SDK 仅有窄范围 `createToolCallRepair` 静默修 5 组参数别名），无 `call_template` 或同能力替代建议                                                                                                                                                                                                                   | 借鉴 Treg `find.md` + `mcp-oauth.md`：按 Job/Capability 折叠多 MCP 同质工具，按实测成功率分桶排序，在参数错/429/5xx 时附精简调用模板或同能力替代建议                                                                                                                                                                                   |
| **P2-6** | **低成本顺手收益：OAuth MCP Preset 能力、CLI 真实签名密钥、以及 `_fields_lost` 回归检查** | ① `lib/mcp/presets.ts:11-28` 缺少声明式 OAuth preset 字段（目前无法一键配置 `https://treg.to/mcp/` 这类远程 OAuth MCP）；② `crates/cognia-cli` 的 `RELEASE_PUBLIC_KEY_BASE64` 仍是全零占位符且无 `update`/镜像回退；③ 现有 `evals.yaml` 未做实时上游输出字段退化（`_fields_lost`）比对                                                                                                                                                                                                                                                                  | 按需补齐 `McpPreset` OAuth 声明（并可收录 `treg` 预设）；为 `cognia-cli` 落地正式发布公钥；仅在 `run_code` 成熟后再考虑 `uses` 白名单 + `data.csv` 轻量脚本配方                                                                                                                                                                        |

#### 3. 明确不建议照搬的部分

- **加密钱包按次支付（MPP/x402）与多租户资金账本（`CreditBlock`/`CallCharge`）**：不符合 Cognia 本地优先、用户自有凭证的定位。
- **Managed Auth 代第三方 SaaS 持有终端用户 OAuth 应用**：合规与集中托管密钥风险过重。
- **用单进程 QuickJS 替代 OS 级沙箱**：Cognia 的 `sandbox-exec`/`bwrap` 隔离基线更强，应优先补齐 `run_code` 的 Host 能力打通、Stop 闭环与去掉同步 `ps` 轮询。
- **许可证红线**：**不可**将 `superdesigndev/treg` 服务端源码内嵌为面向第三方用户的托管/嵌入式注册表服务（仅可作为可选 MCP/API 外部服务接入）。

---

## 参考一手来源

- GitHub 仓库与提交记录：<https://github.com/superdesigndev/treg>（API 核验时间 `2026-12-13`）
- 发布记录与更新日志：<https://github.com/superdesigndev/treg/releases> · <https://github.com/superdesigndev/treg/blob/main/CHANGELOG.md>
- 官方 Agent 入口与集成文档：<https://treg.to/llms.txt> · <https://treg.to/integrate.md> · <https://treg.to/compare> · <https://treg.to/blog>
- 核心设计文档（`docs/context/`）：`README.md`、`AGENTS.md`、`architecture/hub.md`、`architecture/agent-payments.md`、`architecture/end-user-connections.md`、`architecture/mcp-oauth.md`、`architecture/proxy-model.md`、`architecture/money.md`、`architecture/find.md`、`architecture/table.md`、`architecture/route-rules.md`、`architecture/shadow.md`、`interface/cli-binary.md`
- 能力契约清单：<https://github.com/superdesigndev/treg/blob/main/src/treg/catalog/contracts.yaml>
- TypeScript SDK：<https://github.com/superdesigndev/treg/blob/main/packages/sdk-ts/README.md>
- 安全模型与事件报告：<https://github.com/superdesigndev/treg/security> · <https://treg.to/blog/security-incident-2026-10-23>
- 许可证：<https://github.com/superdesigndev/treg/blob/main/LICENSE>
