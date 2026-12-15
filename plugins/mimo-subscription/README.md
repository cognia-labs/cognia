# Xiaomi MiMo Token Plan

[中文说明](./README.zh-CN.md)

An explicitly installable desktop plugin. The separate directory is intentional: Xiaomi MiMo Token Plan can be installed, updated, or disabled independently. It contributes declarative subscription accounts across China, Singapore, and Europe clusters, fallback models, and host-executed usage requests. It has no network client, credential reader, runtime dependency bundle, or provider-specific account panel.

## Build and install

Run from the repository root with dependencies installed:

```sh
pnpm exec node plugins/mimo-subscription/build.mjs
pnpm exec jest --runInBand --coverage=false --runTestsByPath plugins/mimo-subscription/src/index.test.ts plugins/mimo-subscription/build.test.mjs
```

Install `plugins/mimo-subscription/dist/cognia-mimo-subscription-0.1.0.zip` using Cognia desktop's Plugins local ZIP installer, then enable it. This requires a Cognia version supporting subscription billing metadata and declarative usage requests; the app's 0.1.0 version alone does not prove support. Browser and mobile activation are blocked because accounts require the desktop credential vault. The PNG icon is rendered from Cognia's existing Lobe vendor asset.

## Accounts and AI Providers

1. Open Settings → Subscriptions → Account Center → Add account.
2. Select the China, Singapore, or Europe cluster and the OpenAI Chat or Anthropic Messages protocol matching the Base URL shown in your Token Plan console. Clusters and protocols have separate account namespaces.
3. Paste the Token Plan API key (`tp-xxxxx` for Personal, `ttp-xxxxx` for Team). Standard pay-as-you-go API keys (`sk-xxxxx`) are separate and cannot be mixed with Token Plan endpoints.
4. Save and explicitly activate the account. In AI Providers, the plugin's subscription entry links back to account management and exposes connection testing and models.
5. Choose its subscription model in chat or a supported external agent using Cognia models.

Each entry declares `billingMode: "subscription"`, the `xiaomi-mimo` vendor brand, and related pay-as-you-go provider IDs (`xiaomi-mimo`, `xiaomi-mimo-anthropic`). Related entries are navigation links only: keys, active accounts and enable states are not copied into standard API providers. Missing, expired or exhausted subscription credentials never trigger an automatic pay-as-you-go fallback. Disabling the plugin removes its available provider entries/models; saved host-vault accounts remain for explicit deletion or reinstalling the same plugin/provider IDs.

Xiaomi MiMo Desktop Membership is a separate desktop-app-only subscription without third-party API keys and is not covered by this plugin.

## Endpoints and models

| Entry ID                        | Protocol  | Base URL                                          |
| ------------------------------- | --------- | ------------------------------------------------- |
| `mimo-token-plan-cn`            | openai    | `https://token-plan-cn.xiaomimimo.com/v1`         |
| `mimo-token-plan-cn-anthropic`  | anthropic | `https://token-plan-cn.xiaomimimo.com/anthropic`  |
| `mimo-token-plan-sgp`           | openai    | `https://token-plan-sgp.xiaomimimo.com/v1`        |
| `mimo-token-plan-sgp-anthropic` | anthropic | `https://token-plan-sgp.xiaomimimo.com/anthropic` |
| `mimo-token-plan-ams`           | openai    | `https://token-plan-ams.xiaomimimo.com/v1`        |
| `mimo-token-plan-ams-anthropic` | anthropic | `https://token-plan-ams.xiaomimimo.com/anthropic` |

The declared fallback models are `mimo-v2.6-pro`, `mimo-v2.6-flash`, and `mimo-v2.6-pro-ultraspeed`, each with 1M context and 128K output, supporting tools, vision, reasoning, and streaming. Raw audio/video chat attachments are not advertised through Cognia's standard two-protocol adapters, and ASR/TTS models (`mimo-v2.5-asr`, `mimo-v2.5-tts*`) are not listed as chat models.

`mimo-v2.6-pro-ultraspeed` requires an eligible Pro or Max tier. These are documented fallback model IDs and capabilities, not verified account entitlements. No model-list/detail API is declared for the Token Plan endpoints because official Token Plan documentation does not establish `/models` coverage across both protocols. Vendor plan restrictions and coding-tool terms of use still apply.

## Usage and errors

The host sends `GET /v1/platform/token_plan` at the inference host origin with Bearer authentication, extracting `quota.used_credits`, `quota.remaining_credits`, `quota.total_credits`, and UTC `period.end_at`. Official documentation currently specifies this endpoint for personal `tp-` keys; team seat (`ttp-`) accounts may check usage in the official console if the endpoint rejects team keys.

No API key is embedded in the manifest, source, plugin settings, archive, or returned usage snapshot. Host-owned requests use the selected account. A 401/403 can indicate the wrong key type (`sk-` vs `tp-`/`ttp-`), cluster mismatch, missing tier entitlement, or expired subscription. Quota and connection errors remain visible; verify the account in the official console.

## Sources

Verified against official Xiaomi MiMo documentation:

- [Token Plan overview & pricing](https://mimo.mi.com/docs/zh-CN/price/token-plan)
- [Token Plan quick access & cluster endpoints](https://mimo.mi.com/docs/zh-CN/tokenplan/Token%20Plan/quick-access)
- [Token Plan Personal edition](https://mimo.mi.com/docs/zh-CN/tokenplan/Token%20Plan/subscription)
- [Token Plan Team edition](https://mimo.mi.com/docs/zh-CN/tokenplan/Token%20Plan/team)
- [Query Token Plan credits API](https://mimo.mi.com/docs/zh-CN/api/asset/credits-get)
- [Token Plan vs Desktop membership](https://mimo.mi.com/docs/zh-CN/quick-start/faq/token-plan/desktop-guide)

Tests validate installer schema, manifest/module parity, billing isolation metadata, cluster/protocol endpoints, quota extraction, and deterministic self-contained ZIP execution. They do not establish authenticated vendor acceptance.

Subscription plugin inference and quota requests always use the declared endpoints; relay presets and URL overrides saved on older accounts are ignored without modifying the stored accounts.
