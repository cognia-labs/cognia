# Volcengine Ark / BytePlus Plan Plugin

[中文](./README.zh-CN.md)

Installable desktop subscription plugin for Volcengine Ark Agent Plan (Personal & Enterprise), Volcengine Ark Coding Plan, and BytePlus ModelArk Coding Plan. It reuses Cognia's host-owned account vault, model registry, and SigV4 usage adapter without creating a custom network client or touching secrets. The icon is rendered from the repository's existing Lobe Volcengine brand SVG.

## Build & Install

From the repository root:

```sh
pnpm exec node plugins/volcengine-subscription/build.mjs
pnpm exec jest --runInBand --coverage=false --runTestsByPath plugins/volcengine-subscription/src/index.test.ts plugins/volcengine-subscription/build.test.mjs
```

Install `plugins/volcengine-subscription/dist/cognia-volcengine-subscription-0.1.0.zip` as a local ZIP in Cognia Desktop plugin settings and enable it. Browser and mobile shells block activation because subscription accounts require Cognia's desktop credential vault.

## Account & Billing Isolation

1. Open **Settings → Subscription → Accounts → Add account**.
2. Pick the entry matching your plan, edition, region, and protocol:
   - **Volcengine Ark Agent Plan**: use the dedicated personal Agent Plan API Key (`https://ark.volcengine.com/region:cn-beijing/subscription/agent-plan`). Do not reuse a standard Ark API Key.
   - **Volcengine Ark Coding Plan**: use your Ark API Key (`https://ark.volcengine.com/region:cn-beijing/apikey`).
   - **Volcengine Ark Agent Plan Enterprise**: use the seat API Key assigned by your enterprise administrator.
   - **BytePlus ModelArk Coding Plan**: use your BytePlus Ark API Key (`ap-southeast-1`).
3. Optionally enter a Volcengine/BytePlus IAM **AccessKey ID** and **SecretAccessKey** (and optional **Seat ID** for enterprise plans) to enable automatic quota queries. Leave them blank to use inference only.
4. Save and activate the account, then select the subscription provider in chat or external agents that use Cognia models.

All entries declare `billingMode: "subscription"`, locking inference requests to the declared plan endpoint (`/api/plan*` or `/api/coding*`) instead of pay-as-you-go `/api/v3`. Credentials are never copied from pay-as-you-go providers and exhausted plans never fall back to pay-as-you-go billing automatically.

## Endpoints & Models

| Entry ID                         | Protocol        | Base URL                                                | Usage Product     |
| -------------------------------- | --------------- | ------------------------------------------------------- | ----------------- |
| `ark-agent-plan`                 | openai (`chat`) | `https://ark.cn-beijing.volces.com/api/plan/v3`         | `agent-plan`      |
| `ark-agent-plan-anthropic`       | anthropic       | `https://ark.cn-beijing.volces.com/api/plan`            | `agent-plan`      |
| `ark-coding-plan`                | openai (`chat`) | `https://ark.cn-beijing.volces.com/api/coding/v3`       | `coding-plan`     |
| `ark-coding-plan-anthropic`      | anthropic       | `https://ark.cn-beijing.volces.com/api/coding`          | `coding-plan`     |
| `ark-agent-plan-team`            | openai (`chat`) | `https://ark.cn-beijing.volces.com/api/plan/v3`         | `agent-plan-team` |
| `ark-agent-plan-team-anthropic`  | anthropic       | `https://ark.cn-beijing.volces.com/api/plan`            | `agent-plan-team` |
| `byteplus-coding-plan`           | openai (`chat`) | `https://ark.ap-southeast.bytepluses.com/api/coding/v3` | `coding-plan`     |
| `byteplus-coding-plan-anthropic` | anthropic       | `https://ark.ap-southeast.bytepluses.com/api/coding`    | `coding-plan`     |

- `ark-code-latest` follows the console model selector (including Auto mode). Never pass `auto` directly as a model name.
- Concrete model names (`doubao-seed-evolving`, `doubao-seed-2.1-pro`, `doubao-seed-2.1-lite`, `doubao-seed-2.0-mini`, `glm-5.4`, `glm-5.3`, `glm-5.3-flash`, `deepseek-v4.1-flash`, `deepseek-v4.1-flash-economy`, `deepseek-v4-pro`, `deepseek-v4-flash`, `kimi-k3.1-pro`, `kimi-k2.8-preview`, plus `minimax-m4` on Agent Plan, and `dola-seed-2.0-*` on BytePlus) are declared as fallback metadata. Model availability depends on your subscription tier and region.

## Quota Queries (Volcengine SigV4)

Volcengine plan quota APIs are control-plane OpenAPI endpoints (`open.volcengineapi.com` / `open.byteplusapi.com`) that require Volcengine Signature V4 over an IAM AccessKey ID and SecretAccessKey—reusing the inference Bearer API Key returns `400 InvalidAuthorization`.

When optional usage credentials are saved on the account, Cognia's desktop host signs requests in Rust and queries only the entry's declared SKU (`GetAFPUsage`, `GetCodingPlanUsage`, or `GetSeatInfo` → `GetSeatAFPUsage`), keeping the AK/SK strictly out of inference headers, account summaries, and plugin code.
