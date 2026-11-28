# Cognia E2E Playground 调研

日期 2026-11-26

## 结论

建议把 Playground 做成按**用户旅程**组织的开发工具。选中一个场景，能打开 Storybook 查看关键界面状态、运行应用 E2E，并查看两边的 CI 证据。Cognia 已有这些执行和采集能力，缺少的是按旅程连接证据的入口。

如果首版同时接 Storybook 和 E2E，优先选「Web 聊天发送、流式回复、刷新恢复」，两侧已有各自的 CI 入口，见[联合试点](#联合试点先选-web-聊天)。如果先验证纯 E2E 体验，「移动端配对」有现成的成功与过期邀请场景，能同时验证正常路径、异常态和持久化。见[配对用例](../../tests/e2e/mobile/pair-flow.spec.ts#L92)和[过期邀请断言](../../tests/e2e/mobile/pair-flow.spec.ts#L174)。

## 行业实践

| 工具                                    | 用户怎样看测试                                                                                                | Cognia 可直接借鉴                                                                                                                                                                                                                                                                         |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Playwright UI Mode / Trace Viewer       | 本地按项目、标签、名称或状态查找、单跑、watch。回看时选择动作、检查前后 DOM、断言、源代码、控制台和网络。     | 继续用真实 spec、HTML 报告和原生 Trace Viewer，保留完整 Playwright 诊断体验。[UI Mode](https://playwright.dev/docs/test-ui-mode) · [Trace Viewer](https://playwright.dev/docs/trace-viewer)                                                                                               |
| Cypress App / Cypress Cloud Test Replay | 本地命令列表与应用并排，CI 可以回看指定尝试并检查 DOM、网络和日志。Flake 诊断可切换同一用例的通过、失败尝试。 | 失败详情优先展示出错步骤，保留尝试选择器，附件可用时打开对应现场。[Open Mode](https://docs.cypress.io/app/core-concepts/open-mode) · [Test Replay](https://docs.cypress.io/cloud/features/test-replay) · [Flake Management](https://docs.cypress.io/cloud/features/flaky-test-management) |
| Storybook                               | 以明确初始状态组织场景，`play` 执行动作和断言，Interactions 面板逐步调试。                                    | 借用场景目录和可读步骤。组件状态继续由现有 Storybook workshop 承载，产品旅程由现有 E2E spec 承载。[Storybook 交互测试](https://storybook.js.org/docs/writing-tests/interaction-testing) · [Cognia Storybook 配置](../../playwright.storybook.config.ts)                                   |
| Allure Report                           | 区分一次 launch 内的重试与跨 launch 历史，以持久化历史追踪用例状态和趋势。                                    | 第一步保留尝试明细。确实需要跨周查询时，再评估 Allure 或轻量历史索引。[History and retries](https://allurereport.org/docs/history-and-retries/) · [Test stability analysis](https://allurereport.org/docs/test-stability/)                                                                |

本地「再跑一次」启动新执行，CI「打开现场」读取原来那次执行的记录。两者要保留各自的 commit、环境和结果，避免用今天本地跑绿覆盖 CI 当时失败的证据。Playwright 的 Trace Viewer 可以读取已下载的 ZIP，远程直链则取决于存储访问权限和 CORS。见 [Trace Viewer 的打开方式](https://playwright.dev/docs/trace-viewer#opening-the-trace)。

## Cognia 当前基线

| 当前能力                                                                                                                                                              | 对 Playground 的含义                                                                                                                                                                                                                                                                                                                                                                             |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 根 Playwright 配置覆盖 Chromium、移动视口，并按开关启用额外浏览器和 Windows Tauri WebView2。另有 Storybook、双 Host 和 Bot 等运行配置。                               | 每次运行应标记项目与证据边界。Pixel 7 用例验证浏览器内的 Capacitor 形态，Windows Tauri 有真实 Shell/CDP 但也可能使用 mock provider。另有进程和双 Host 测试，可以按其自身产物呈现。[根配置](../../playwright.config.ts#L145) · [E2E README](../../tests/e2e/README.md#projects-and-commands) · [双 Host 配置](../../playwright.dual-host.config.ts) · [Bot 配置](../../playwright.bots.config.ts) |
| 本地已有 HTML 报告。根配置失败时保留 trace、视频、截图。通用 fixture 额外附带筛选和脱敏后的浏览器诊断。                                                               | 回放和附件已经有来源。fixture 的脱敏作用域是它生成的 `browser-diagnostics.json`，原始 trace、视频和截图各自有独立采集路径。[根配置](../../playwright.config.ts#L98) · [诊断 fixture](../../tests/e2e/fixtures/test.ts#L25)                                                                                                                                                                       |
| GitHub Actions 的主 E2E job 对 Chromium 和 Pixel 7 分片运行静态导出。PR 按标签筛选，其他事件进该 job 时走完整 suite。blob 保存 7 天，合并的 HTML 和 JSON 保存 14 天。 | 先消费现有合并产物，关联 run、commit、项目和执行范围。标出未入选、未执行、报告缺失和附件过期的情况。[分片配置](../../.github/workflows/test.yml#L1076) · [运行与上传](../../.github/workflows/test.yml#L1147) · [合并报告](../../.github/workflows/test.yml#L1282)                                                                                                                               |
| 现有 CI 报告已计算首轮通过率、flaky 比率和 p95，并按当前与基线用例交集对比。基线优先取默认分支最新的非取消 Nightly，回退到最近成功的主 CI。                           | 复用现成的汇总逻辑及基线规则。当前扁平结构只保留首轮状态、总耗时和最后一次错误，详情需读取原始 `results[]`，否则 retry pass 会把首轮错误挤掉。当前 p95 输入是各用例所有尝试耗时之和，界面需要标明口径。[汇总逻辑](../../scripts/ci/report/playwright.mjs#L25) · [交集比较](../../scripts/ci/report/playwright.mjs#L122) · [基线选择](../../.github/workflows/report.yml#L101)                    |
| 已有模块覆盖台账，E2E 约定要求前置、操作、可观察结果与失败诊断有对应证据。                                                                                            | 从少量已核对的旅程开始，将覆盖台账用于发现候选。场景和断言核对后才建立映射，避免按路由名或 spec 文件数推导覆盖率。[覆盖台账](../plans/2026-07-18-e2e-module-coverage.md) · [行为合同](../../tests/e2e/README.md#test-contract)                                                                                                                                                                   |

## 首版界面

```text
移动端配对  ·  Pixel 7 浏览器仿真  ·  Companion mock
├─ 有效邀请  →  配对成功  →  保存设备配置
└─ 过期邀请  →  显示可恢复错误  →  配对目标未写入

选中场景
├─ 本地运行    →  Playwright UI Mode，观看步骤和页面
└─ 最近一次 CI →  本次结果与执行范围
                 ├─ 首次尝试  →  失败步骤、断言、Trace（如保留）
                 └─ 重试      →  独立结果与附件
```

这是纯 E2E 的界面草图。实际结果从选定的 CI report 得出。接入 Storybook 后，同一个旅程再增加「查看界面状态」入口。

1. **旅程目录**显示场景、前置条件、预期结果、项目和模拟边界。每个场景指向现有 spec 的具体测试。为配对这类复合路径补少量有意义的 `test.step`，例如「提交邀请」「确认配对状态」「检查持久化」。动作和断言继续在原 spec 执行。[Playwright test.step](https://playwright.dev/docs/api/class-test#test-step)
2. **本地运行**提供聚焦在同一个 spec 或 project 的 UI Mode 入口。首版可以从终端打开 UI Mode，在其中点运行，页面随步骤变化。若之后需要自由操作场景并切换服务状态，再考虑将单用例持有的 fixture 生命周期提炼为本地试用入口，例如配对 spec 的 `server.start/reset/stop` 和情景设置。[配对 fixture 生命周期](../../tests/e2e/mobile/pair-flow.spec.ts#L24) · [UI Mode](https://playwright.dev/docs/test-ui-mode)
3. **CI 详情**展示选定运行的项目、模式、commit、运行状态、测试状态、尝试与证据可用性。首轮失败时优先选首轮，保留切换到 retry 的入口。视频是快速预览，Trace Viewer 用于检查动作前后的 DOM、断言、控制台与网络。首版可链接 CI run 并打开下载后的 HTML 报告，具体附件交给原生 viewer。[GitHub 产物下载](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/download-workflow-artifacts) · [HTML report 与 trace](https://playwright.dev/docs/trace-viewer-intro#opening-the-trace)

本地入口可直接复用现有 CLI。在具备开发依赖和 Playwright 浏览器的工作区，用以下命令打开只包含配对 spec 的 UI Mode。

```bash
pnpm test:e2e --ui --project=mobile-pixel-7 tests/e2e/mobile/pair-flow.spec.ts
```

## 数据与实现顺序

建议将 Playground 放在开发工具侧，继续使用仓库的 Playwright CLI 和 CI。需要自定义界面时，可以生成本地静态索引并读取下载后的产物，避免为主应用的静态导出引入运行态依赖。

1. **先把体验跑通。** 用现有 UI Mode 查找并运行配对用例，用一个真实 CI 产物验证「场景 → 对应执行 → 第一次失败的 Trace」。在做自定义 UI 前，确认对开发者最费时的是找路径、找报告，还是查故障。
2. **做一个只读索引。** 输入是配对场景映射、CI 运行元数据和 `playwright-json/report.json`。输出是场景、执行、尝试、附件四层。用简单的场景 ID 显式关联用例，运行坐标保留 project、浏览器或 Shell、mock/真实边界、dev/static、commit、CI run id 和 run attempt。Playwright 的 `TestCase.id` 适合一次执行内关联，跨版本保留语义场景 ID 能避免文件和标题重命名切断历史。初版附件入口使用现有 HTML 报告，避免绑定到它的内部数据结构。确实需要更细的步骤事件时，通过公共 Reporter API 采集。[TestCase.id](https://playwright.dev/docs/api/class-testcase#test-case-id) · [Reporter](https://playwright.dev/docs/api/class-reporter) · [TestResult](https://playwright.dev/docs/api/class-testresult)
3. **按使用信号补历史。** 频繁重复查同一失败时，保存轻量运行摘要，区分当前运行内 flaky 和跨运行反复翻转，按同项目、执行模式、suite 口径比较，显示样本量和未运行项。若需求主要是多周历史，先验证 Allure 能否满足；若需求集中在按 Cognia 用户旅程和 native/Host 边界导航，则继续做薄索引。[Allure 历史配置](https://allurereport.org/docs/v3/configure/#historypath) · [Cognia 现有比较逻辑](../../scripts/ci/report/playwright.mjs#L137)

**状态设计。** 运行结论、用例结论、附件状态分别建模。例如 CI 门禁失败 → 用例 flaky → 首轮失败且 Trace 可用 → retry 通过且 Trace 未保留。CI 取消、服务启动失败或分片丢失时，显示未完成及已有证据。保留原生 CI 结论，报告合并成功只表示生成了报告。用例未入选、运行中跳过、未被任何规范覆盖也各有独立含义。成功用例无附件是当前保留策略的正常结果。[Playwright 重试语义](https://playwright.dev/docs/test-retries) · [Trace 保留模式](https://playwright.dev/docs/test-use-options#trace-modes)

**附件边界。** 用测试账号、合成数据和隔离 mock 录制。原始 Trace 可包含 DOM、请求与响应内容，继续沿用 GitHub 产物的访问控制。JSON 中的附件路径用于合并过程，独立下载 JSON 时应通过对应 HTML/artifact 找附件。若需要在本地运行区做通过与失败的并排对比，可对少量指定用例开启 `retain-on-failure-and-retries`，并实测产物体积与耗时。[Trace Viewer](https://playwright.dev/docs/trace-viewer) · [GitHub 产物权限](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/download-workflow-artifacts)

### 建议验收

- 从「移动端配对」进入现有两个测试，能辨认项目、mock 边界和各自的可观察结果。
- 能打开 CI 中对应尝试的 Trace，并看到失败断言及相邻页面状态。成功尝试无 Trace 时仍能阅读结果和步骤。
- 首跑失败且重试成功时显示 flaky，保留 CI 门禁结论。缺失报告或过期附件能回到原 CI run。
- 用同一条旅程对比本地和 CI 时带上环境、commit 与所选 suite，能区分开发服、静态导出、浏览器仿真和真实 native lane。

## 调研验证

在当前工作区发现 Playwright CLI 为 `1.65.0`。用根配置执行 `--list --project=mobile-pixel-7`，在配对和 standalone chat 两个 spec 中发现 11 个用例，命令退出码 0。这一步验证发现和匹配，未启动 Cognia 测试。现有 `scripts/ci/report/playwright.test.mjs` 的 16 项测试全部通过。

另外用系统 Chrome 和单独的临时 Playwright 配置运行一条合成用例。它有两段命名步骤，并被刻意安排为首轮断言失败、重试通过。两组都经 `blob → merge-reports --reporter html,json`，报告保留两个尝试及其命名步骤。

| Trace 策略                                  | 两次尝试                    | 合并后 HTML 内的 Trace | 测试 / 合并退出码 |
| ------------------------------------------- | --------------------------- | ---------------------- | ----------------- |
| `retain-on-failure`（Cognia 根配置）        | failed → passed，结论 flaky | 1 个，首轮失败         | 1 / 0             |
| `retain-on-failure-and-retries`（探针对照） | failed → passed，结论 flaky | 2 个，首轮与重试       | 1 / 0             |

本地临时报告在 `.cache/e2e-playground-probe-9znEqN/`。可以用 `pnpm exec playwright show-report .cache/e2e-playground-probe-9znEqN/retain-on-failure-and-retries/html` 打开对照样本。探针确认了当前 Playwright 版本的证据保留和合并行为。实际 Cognia UI Mode、真实 CI 产物回放、Windows Tauri 和真机均留待实施阶段验证。本次交付是调研与试验记录。

## 和 Storybook、Jest 及视觉回归衔接

### 割裂发生在哪

- **两套浏览器入口已经共用 Playwright。** Storybook 的 workshop 读取构建产物的 `index.json`，选出 quality stories，在 `iframe.html` 中验证 render、`play`、WCAG、键盘交互、隔离和少量像素基线。产品 E2E 通过应用入口启动完整运行时，根配置明确排除了 Storybook 测试目录。两个配置里的项目、环境和挂载目标各自有意义。[Workshop 发现与执行](../../tests/e2e/storybook/workshop.spec.ts#L7) · [Workshop 浏览器断言](../../tests/e2e/storybook/workshop.spec.ts#L81) · [产品 E2E 排除规则](../../playwright.config.ts#L47)
- **CI 汇总只接了一边。** Storybook 工作流单独上传 `storybook-quality` 和 `storybook-full-catalog`，路径是测试报告与诊断目录。已检查的工作流没有发布它构建的静态 Storybook。产品 CI Report 消费 `playwright-json`、Jest 分片、覆盖率与包体积数据，其触发器与产物选择均未接入 Storybook 工作流。历史 Storybook Canvas 预览还需要该版本的静态产物或已部署 URL。[Storybook 上传路径](../../.github/workflows/storybook.yml#L93) · [CI Report 触发器](../../.github/workflows/report.yml#L24) · [产物选择](../../scripts/ci/report/select-artifacts.mjs#L14)
- **视觉检查已经在两层存在。** Storybook 使用 `toHaveScreenshot` 比较 loading primitives，产品应用也用它比较分享链接不可用时的访客页面。统一展示截图差异即可，基线继续按渲染目标、项目、浏览器版本、系统、视口、主题和语言对应。Playwright 文档明确说明截图会随浏览器、平台、字体等因素变化。[Storybook 截图用例](../../tests/e2e/storybook/workshop.spec.ts#L385) · [产品截图用例](../../tests/e2e/quality/public-share-quality.spec.ts#L75) · [Playwright 视觉比较](https://playwright.dev/docs/test-snapshots)

### 联合试点先选 Web 聊天

```text
Web 聊天  /  发送 → 回复 → 刷新恢复
  查看界面状态   Storybook 的 EmptyState、Conversation、ErrorState
  本地跑流程     Chromium 产品 E2E，AI SDK → Anthropic mock → Dexie
  查看 CI 证据   Storybook 的交互与 WCAG  |  产品 E2E 的步骤与 Trace
  定位相关检查   ChatView 的 Jest 结果  |  截图差异（有采集时）
```

选择这一条，是因为 `chat-view.stories.tsx` 已进入 quality 清单，`Conversation`、`EmptyState` 和 `ErrorState` 各有明确的 `play` 断言。产品 spec 已走过实际发送、mock 回复、Dexie 持久化和刷新恢复。故障态 story 的重试只验证了 UI 回调，该产品 spec 目前只证明正常路径，页面应给故障态显示其自己的证据。配对的 `PairedStep/Connected` 也能打开预览，后续若想在同一页展示其 Storybook CI 状态，还需将它显式加入 quality 选择。现有配对 `HostRejected` story 使用已消费邀请，与 E2E 的过期邀请是两个场景。[聊天 stories](../../components/chat/chat-view.stories.tsx#L155) · [错误态](../../components/chat/chat-view.stories.tsx#L320) · [Storybook 选择清单](../../.storybook/quality-stories.json#L35) · [产品聊天用例](../../tests/e2e/web/standalone-chat.spec.ts#L69) · [配对完成预览](../../components/connectivity/pair/paired-step.stories.tsx#L33) · [HostRejected](../../components/connectivity/pair/pair-failure-panel.stories.tsx#L86)

### 推荐先连接入口和报告

1. **同一个旅程 ID，关联现成对象。** 从 Storybook 构建的 `index.json` 解析 story ID，从 Playwright 的 discovery/报告解析用例，从当前 JUnit 报告引用与旅程直接相关的少数 Jest 测试。登记每条证据验证哪个步骤或状态，允许一条旅程关联多个 story 和用例，也允许同一个预览用于多个旅程。首版可从 Storybook Overview 或本地静态页进入，通过官方 story permalink 跳到预览，通过原生 HTML report 打开失败附件。需要在同页预览时再用 iframe。[Storybook Index](https://storybook.js.org/docs/api/main-config/main-config-indexers) · [Story URL 规则](https://storybook.js.org/docs/configure/user-interface/sidebar-and-urls) · [Storybook Embed](https://storybook.js.org/docs/sharing/embed)
2. **两份 Playwright JSON 共用一个读取器。** 首版用显式映射绑定 story ID 与测试名称。若要稳定关联，给生成的 Storybook 检查加入结构化 story ID，给产品用例加可发现的场景 annotation，查不到的引用直接标成缺失。按实际被测 revision 汇合，保留两边各自的工作流、运行和重试 ID、构建范围、project 和证据来源。Storybook workflow 未触发、仍在跑、报告过期、场景未进入 quality 选择，都应有独立显示。CI 首轮可读取下载后的产物，稳定后再把索引链接放入同一个 PR 报告。
3. **确有重复时再抽共享场景数据。** 复用合成输入、稳定返回值和初始业务数据。Storybook adapter 将它转成 props 和 store seed，Playwright fixture 用它配置 mock，应用自行完成状态转移和写入。纯展示组件若需要在 Jest 复用完全相同的 story，可评估 Storybook 的 `composeStory`/`composeStories` 与 `.run()`。应用启动、鉴权、平台 mock、文件或数据库写入仍由对应 runner 建立与断言。[Portable Stories for Jest](https://storybook.js.org/docs/api/portable-stories/portable-stories-jest) · [Playwright fixtures](https://playwright.dev/docs/test-fixtures)

行业里已有两种接近的做法。Cypress Launchpad 用一个入口打开组件和 E2E 测试。Chromatic 把 Storybook 和应用 E2E 的视觉结果接进同一套 PR 反馈，同时为两类结果维护独立的视觉项目。Cognia 已有 Playwright 视觉和轨迹产物，先验证现有两份报告在同一页中的可读性即可。以跨运行历史为主要需求时可评估 Allure 的汇总能力。Storybook Composition 的 `refs` 适用于聚合多份 Storybook，应用 E2E 的外部报告仍需由旅程入口关联。[Cypress Launchpad](https://docs.cypress.io/app/get-started/open-the-app) · [Chromatic 联合实践](https://www.chromatic.com/docs/combine-stories-e2e/) · [Allure 报表机制](https://allurereport.org/docs/how-it-works/) · [Storybook Composition](https://storybook.js.org/docs/sharing/storybook-composition)

**补充验证。** `pnpm storybook:config:test` 通过 21 项配置与索引测试。现有 `flattenTests` 能同时读取本机历史 Storybook JSON 与上一轮的合成 Playwright JSON；历史报告含聊天的三个 story ID 及其 `en-light`、`zh-dark`、`narrow` 项目，其用途是验证报告形状。根配置对 `web/standalone-chat.spec.ts` 执行 `--list --project=chromium`，发现一个目标用例，退出码 0。当前没有 Storybook 的新构建索引，跨工作流聚合与实际页面联验尚未执行。
