# 小米 MiMo Token Plan 订阅插件

[English](./README.md)

可独立安装、更新、停用的桌面插件。独立目录对应独立安装包；覆盖中国、新加坡、欧洲三个区域集群与 OpenAI / Anthropic 两套协议，复用宿主的账户面板、凭据库、模型注册和额度查询，不另建网络客户端、不读取密钥。图标由仓库已有的 Lobe 厂商品牌 SVG 渲染为 PNG。

## 构建与安装

仓库根目录安装依赖后执行：

```sh
pnpm exec node plugins/mimo-subscription/build.mjs
pnpm exec jest --runInBand --coverage=false --runTestsByPath plugins/mimo-subscription/src/index.test.ts plugins/mimo-subscription/build.test.mjs
```

在 Cognia 桌面插件页选择本地 ZIP 安装，使用 `plugins/mimo-subscription/dist/cognia-mimo-subscription-0.1.0.zip`，然后启用插件。需要支持订阅计费元数据和声明式额度请求的宿主版本；仅凭应用版本号 0.1.0 不能判断能力。浏览器与移动端禁止激活，因为凭据保存在桌面凭据库。

## 账户与 AI 提供商联动

1. 打开 设置 → 订阅 → 账户中心 → 添加账户。
2. 选择与 Token Plan 控制台展示 Base URL 一致的集群（中国 / 新加坡 / 欧洲）及协议（OpenAI Chat / Anthropic Messages）；不同集群与协议使用独立账户命名空间。
3. 填写 Token Plan 专属 API Key（个人版为 `tp-xxxxx`，团队版为 `ttp-xxxxx`）。按量付费 API Key（`sk-xxxxx`）相互独立，不可混用。
4. 保存并明确激活账户；在 AI 提供商页面管理该插件的模型、测试连接，也可从关联入口返回账户管理。
5. 在聊天或支持“使用 Cognia 模型”的外部 Agent 中选择该订阅提供商。

所有入口均声明 `billingMode: "subscription"`、`xiaomi-mimo` 品牌和关联按量提供商 ID（`xiaomi-mimo`、`xiaomi-mimo-anthropic`）。关联仅用于导航；不会复制按量 API Key、账户选择或开关状态。订阅账户缺失、过期或额度耗尽时，不会自动切换到按量 API。停用插件会移除可用入口与模型；已保存账户仍在宿主凭据库，供主动删除或重装同 ID 插件后使用。

小米 MiMo Desktop 会员仅限小米桌面端内使用，不提供第三方 API Key，不在本插件支持范围内。

## 端点与模型

| 入口 ID                         | 协议      | Base URL                                          |
| ------------------------------- | --------- | ------------------------------------------------- |
| `mimo-token-plan-cn`            | openai    | `https://token-plan-cn.xiaomimimo.com/v1`         |
| `mimo-token-plan-cn-anthropic`  | anthropic | `https://token-plan-cn.xiaomimimo.com/anthropic`  |
| `mimo-token-plan-sgp`           | openai    | `https://token-plan-sgp.xiaomimimo.com/v1`        |
| `mimo-token-plan-sgp-anthropic` | anthropic | `https://token-plan-sgp.xiaomimimo.com/anthropic` |
| `mimo-token-plan-ams`           | openai    | `https://token-plan-ams.xiaomimimo.com/v1`        |
| `mimo-token-plan-ams-anthropic` | anthropic | `https://token-plan-ams.xiaomimimo.com/anthropic` |

声明的回退模型为 `mimo-v2.6-pro`、`mimo-v2.6-flash` 与 `mimo-v2.6-pro-ultraspeed`，上下文 1M、输出上限 128K，支持工具调用、视觉、思考与流式输出。Cognia 标准聊天适配器不承诺原始音频/视频附件，ASR/TTS 模型（`mimo-v2.5-asr`、`mimo-v2.5-tts*`）不纳入聊天模型清单。

`mimo-v2.6-pro-ultraspeed` 需要 Pro 或 Max 档位套餐权限。静态模型为已公布模型的回退元数据，不代表当前账号权益。官方 Token Plan 文档未确认双协议下的 `/models` 列表接口覆盖，因此本插件不声明模型发现 API、不虚构 URL、不伪装客户端。实际使用需遵守厂商条款与编程工具许可范围。

## 额度与错误

宿主向推理 host 的 origin 请求 `GET /v1/platform/token_plan`（Bearer 鉴权），提取 `quota.used_credits`、`quota.remaining_credits`、`quota.total_credits` 与 UTC 重置时间 `period.end_at`。官方文档目前标注该接口用于个人版 `tp-` 密钥；若团队版 `ttp-` 密钥查询返回错误，可前往官方控制台核对席位用量。

Key 不进入清单、源码、插件设置、ZIP 或返回的额度快照。请求由宿主使用选定账户发起。401/403 可能对应密钥类型错误（`sk-` 与 `tp-`/`ttp-` 混用）、集群不匹配、模型档位权限不足或订阅过期；连接与额度错误会保留显示。

## 资料与验证

依据小米 MiMo 官方文档核对：

- [Token Plan 定价与额度](https://mimo.mi.com/docs/zh-CN/price/token-plan)
- [Token Plan 快速接入与集群地址](https://mimo.mi.com/docs/zh-CN/tokenplan/Token%20Plan/quick-access)
- [Token Plan 个人版](https://mimo.mi.com/docs/zh-CN/tokenplan/Token%20Plan/subscription)
- [Token Plan 团队版](https://mimo.mi.com/docs/zh-CN/tokenplan/Token%20Plan/team)
- [查询套餐余量接口](https://mimo.mi.com/docs/zh-CN/api/asset/credits-get)
- [Token Plan 与 Desktop 会员说明](https://mimo.mi.com/docs/zh-CN/quick-start/faq/token-plan/desktop-guide)

测试覆盖安装器校验、清单与模块一致性、计费隔离元数据、三集群双协议地址、额度提取及可重复构建、独立 ZIP 执行。测试不代表厂商真实账户已经验收。

订阅插件的推理和额度请求始终使用清单声明的地址；旧账户中保存的转发预设和自定义地址会被忽略，账户记录本身不会被修改。
