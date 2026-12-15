# 火山方舟 / BytePlus 订阅套餐插件

[English](./README.md)

可独立安装、更新、停用的桌面订阅插件，覆盖火山方舟 Agent Plan（个人版与企业版）、Coding Plan 以及国际版 BytePlus ModelArk Coding Plan。复用宿主的凭据库、模型注册与 SigV4 额度适配器，不另建网络客户端、不读取密钥。图标由仓库已有的 Lobe 火山引擎品牌 SVG 渲染为 PNG。

## 构建与安装

在仓库根目录执行：

```sh
pnpm exec node plugins/volcengine-subscription/build.mjs
pnpm exec jest --runInBand --coverage=false --runTestsByPath plugins/volcengine-subscription/src/index.test.ts plugins/volcengine-subscription/build.test.mjs
```

在 Cognia 桌面插件设置中选择本地 ZIP 安装 `plugins/volcengine-subscription/dist/cognia-volcengine-subscription-0.1.0.zip` 并启用。浏览器与移动端禁止激活，因为订阅账户依赖桌面端系统凭据库。

## 账户与计费隔离

1. 打开 **设置 → 订阅 → 账户中心 → 添加账户**。
2. 选择与套餐、版本、区域和协议匹配的入口：
   - **火山方舟 Agent Plan（个人版）**：必须使用 Agent Plan 专属 API Key（与普通方舟 API Key 独立，不可混用）。
   - **火山方舟 Coding Plan（个人版）**：使用方舟 API Key。
   - **火山方舟 Agent Plan（企业版）**：使用管理员分配的席位专属 API Key。
   - **BytePlus ModelArk Coding Plan**：使用 BytePlus 东南亚区（`ap-southeast-1`）API Key。
3. 如需自动查询套餐额度，可在添加/更新账户时选填 IAM **AccessKey ID** 与 **SecretAccessKey**（企业版还可选填 **Seat ID**，留空将通过 `GetSeatInfo` 自动识别当前席位）；留空则仅用于模型对话，不自动查额度。
4. 保存并激活账户后，即可在对话或外部 Agent 中选择对应订阅提供商。

所有入口均声明 `billingMode: "subscription"`，将推理请求锁定在套餐专用端点（`/api/plan*` 或 `/api/coding*`），绝不落到按量 `/api/v3` 端点；账户不可用或额度耗尽时也不会自动切换到按量计费。

## 端点与模型

| 入口 ID                          | 协议            | Base URL                                                | 用量查询 SKU      |
| -------------------------------- | --------------- | ------------------------------------------------------- | ----------------- |
| `ark-agent-plan`                 | openai (`chat`) | `https://ark.cn-beijing.volces.com/api/plan/v3`         | `agent-plan`      |
| `ark-agent-plan-anthropic`       | anthropic       | `https://ark.cn-beijing.volces.com/api/plan`            | `agent-plan`      |
| `ark-coding-plan`                | openai (`chat`) | `https://ark.cn-beijing.volces.com/api/coding/v3`       | `coding-plan`     |
| `ark-coding-plan-anthropic`      | anthropic       | `https://ark.cn-beijing.volces.com/api/coding`          | `coding-plan`     |
| `ark-agent-plan-team`            | openai (`chat`) | `https://ark.cn-beijing.volces.com/api/plan/v3`         | `agent-plan-team` |
| `ark-agent-plan-team-anthropic`  | anthropic       | `https://ark.cn-beijing.volces.com/api/plan`            | `agent-plan-team` |
| `byteplus-coding-plan`           | openai (`chat`) | `https://ark.ap-southeast.bytepluses.com/api/coding/v3` | `coding-plan`     |
| `byteplus-coding-plan-anthropic` | anthropic       | `https://ark.ap-southeast.bytepluses.com/api/coding`    | `coding-plan`     |

- `ark-code-latest` 跟随火山方舟控制台中的模型选择（支持 Auto 模式）；请勿直接把 `auto` 作为模型名传入。
- 具体模型清单作为静态回退元数据提供，实际可用模型和权益以控制台与订阅档位为准。

## 额度查询（Volcengine SigV4）

火山方舟的套餐额度接口属于控制面 OpenAPI（`open.volcengineapi.com` / `open.byteplusapi.com`），必须使用火山 IAM AccessKey ID + SecretAccessKey 按 Volcengine SigV4 签名调用；直接使用推理 API Key 会被网关拒绝（`400 InvalidAuthorization`）。

在账号上选填 AK/SK 后，Cognia 桌面宿主会在 Rust 侧按所选入口对应的 SKU 发起签名查询（`GetAFPUsage`、`GetCodingPlanUsage` 或 `GetSeatInfo` → `GetSeatAFPUsage`），AK/SK 仅保存在系统加密钥匙串中，绝不会随推理请求发送，也不暴露给账号摘要或插件代码。
