# Cognia 用户旅程 Playground 技术方案

| 项目     | 内容                                                            |
| -------- | --------------------------------------------------------------- |
| 状态     | 提案，待评审                                                    |
| 日期     | 2026-11-30                                                      |
| 范围     | 开发工具、Storybook、Playwright、Jest 与 CI 报告                |
| 试点     | Web 聊天的发送、流式回复与刷新恢复                              |
| 评审角色 | 前端工具、测试基础设施、CI 维护者                               |
| 调研依据 | [E2E Playground 调研](../research/2026-11-26-e2e-playground.md) |

## 建议先接通一个旅程的预览、运行和证据

Playground 以用户旅程为入口。打开「Web 聊天」，就能在 Storybook 中操作界面状态，在 Playwright UI Mode 跑完整流程，并在同一页查到 CI 的首次失败、重试、Trace 和相关截图差异。

Cognia 已经用 Playwright 执行 Storybook 浏览器检查和产品 E2E。主要投入在**旅程映射、证据归并和导航**。首版是一套本地开发工具，使用现有 runner 和报告。第二期把同一份索引生成到 CI，第三期再扩到移动端配对与跨次历史。

首版验收看三个结果。新人能从一个旅程找到相关 Storybook 和应用用例；失败时能定位到指定执行的第一次失败；界面能准确表达用了哪种环境和 mock、验证了什么，以及哪些证据没有产生。需要评审的是首版入口、CI 聚合发布方式和历史保留范围。

## 当前证据分散在三个执行入口

| 已确认                                       | 现状与影响                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Storybook 有自己的浏览器检查                 | PR 选择清单当前有 37 个 story 文件。Workshop 从构建后的 `index.json` 发现选中的 story，在 `en-light`、`zh-dark`、`narrow` 下检查挂载、`play`、WCAG 等。截图基线已有 loading primitives 示例。CI 单独上传 `storybook-quality` 报告，保留 7 天。该工作流的上传路径是报告和诊断目录，历史 Canvas 需要对应版本的 Storybook 静态构建另行提供。[选择清单](../../.storybook/quality-stories.json) · [Workshop](../../tests/e2e/storybook/workshop.spec.ts) · [CI](../../.github/workflows/storybook.yml) |
| 产品 E2E 有原生 Trace 和分片合并             | PR 的主套件是 Chromium 和 Pixel 7 各两片，按标签入选并运行静态导出。合并后上传 HTML、JSON，保留 14 天。根配置的 `retain-on-failure` 保留失败尝试的 Trace。失败后 retry 通过时，仍保留原来的失败证据，且 CI 门禁记录 flaky。[产品配置](../../playwright.config.ts#L98) · [CI 运行与上传](../../.github/workflows/test.yml#L1076) · [合并](../../.github/workflows/test.yml#L1282)                                                                                                                  |
| CI Report 已读 Playwright JSON 与 Jest JUnit | 现有解析器可复用，产品汇总已计算 flaky、首轮通过率和 p95。它的扁平结果只保留首轮状态和最后一次错误，旅程详情需要保留原始 `results[]`。现有选择器只消费主 CI 产物，Storybook 结果从另一工作流到达。[CI Report](../../.github/workflows/report.yml) · [Playwright reader](../../scripts/ci/report/playwright.mjs) · [JUnit reader](../../scripts/ci/report/junit.mjs)                                                                                                                               |
| Web 聊天的两侧入口已具备                     | Storybook 的空会话、对话和错误态已进入 quality selection，产品 E2E 有真实应用入口、Anthropic mock 和持久化验证。移动端配对的完成态 Story 尚未进入 quality 清单，适合接在第二条旅程。[聊天 Stories](../../components/chat/chat-view.stories.tsx#L155) · [聊天 E2E](../../tests/e2e/web/standalone-chat.spec.ts#L69) · [配对 Story](../../components/connectivity/pair/paired-step.stories.tsx#L33)                                                                                                 |

判断是先将已有结果连接，再根据使用中出现的重复维护量提炼场景数据。首期范围为一个旅程、三个 Storybook 状态、一个产品 E2E 用例，以及少量相关 Jest 结果。视觉 diff 沿用已有 Storybook 和产品截图用例验证接入，两处证据保留自己的基线。真机、真实 Provider、自动触发远程 CI 和跨周历史属于后续能力。

## 一个页面同时回答「怎样复现」和「上次在哪一步失败」

```text
用户旅程 Playground
  Web 聊天 · 发送 → 回复 → 刷新恢复
    界面状态      空会话  /  对话  /  限流错误
    本地运行      Chromium · dev 或 static · Anthropic mock
    CI 证据       选择 PR / commit / 执行
                  Storybook · 选择语言、主题、视口 → 交互与 WCAG
                  产品 E2E · 首次尝试 / 重试 → 步骤、断言、Trace
                  相关检查 · Jest / 视觉差异
    证据详情      具体断言、项目、构建版本、原始报告链接
```

1. **看状态。** 点卡片打开对应 Storybook Canvas。首版复用运行中的本地 Storybook 和官方 permalink。未启动或该构建缺少 story 时显示具体原因和开启命令。历史运行若没有同版本 Canvas，显示 CI 当时的报告，并独立标记当前预览版本。[Storybook sidebar and URLs](https://storybook.js.org/docs/configure/user-interface/sidebar-and-urls)
2. **跑流程。** 工作台提供可复制的场景命令，CLI 校验该用例后打开 Playwright UI Mode。开发服用于交互调试。选择静态导出验证时，先重建带 E2E bridge 的导出，再运行场景。显示实际执行的模式，失败或取消时保留产物和退出结论。[Playwright UI Mode](https://playwright.dev/docs/test-ui-mode) · [静态模式约定](../../tests/e2e/README.md#verification-ladder)
3. **看现场。** 选择明确的 CI 执行，详情默认选中首次失败的尝试。显示能从报告确认的失败步骤、错误类型及证据入口，支持切换重试。完整断言、页面状态和网络信息在原生 HTML report 与 Trace Viewer 查看。首版可用项目、用例标题和 retry 序号在报告定位。只有稳定的官方直链可用时才直跳对应锚点。[Playwright Trace Viewer](https://playwright.dev/docs/trace-viewer)
4. **看范围。** UI 状态、端到端行为、视觉结果各自显示。Storybook 的限流态验证错误提示与 retry 回调；当前 Chromium 用例验证 mock 回复和持久化；合并视图分别表明这些断言。Native、设备仿真和真实服务显示实际运行面与替身边界。键盘能完成旅程选择、尝试切换与打开报告，状态有文本，深链可用浏览器前进后退。

| 试点阶段       | Storybook 证据                                 | 产品 E2E 证据                                               |
| -------------- | ---------------------------------------------- | ----------------------------------------------------------- |
| 打开或创建会话 | `EmptyState` 验证创建回调与空态                | 从首页进入新会话输入框                                      |
| 发送并收到回复 | `Conversation` 展示已载入的消息和输入框        | 发送指定文本，等待 mock 流式回复和发送按钮恢复              |
| 刷新恢复       | 对话预览作为相关界面                           | 通过应用测试桥确认 Dexie 持久行，重新导航验证消息恢复       |
| 限流和重试     | `ErrorState` 验证 429 提示、重试回调和告警消失 | 当前所选产品用例无此断言，显示「此场景无已映射的 E2E 证据」 |

## 现有构建和报告提供输入，Playground 只生成旅程索引

```text
Storybook 构建 ── index.json + permalink ─┐
Storybook CI ──── Playwright JSON + HTML ─┤
产品 E2E ──────── Playwright JSON + HTML ─┼─ 归并与校验 ── 静态旅程页
Jest CI ───────── JUnit ──────────────────┤       │            │
受版本控制的旅程映射 ──────────────────────┘       │            └─ 原始报告 / CI run
                                                   └─ 各次尝试及证据状态

受版本控制的选择器 ── 本地 CLI ── Playwright 现有配置与应用 fixture
```

浏览器节点读取生成的静态页面和索引。执行只在终端进入现有 Playwright runner。Storybook 与 Trace Viewer 保留各自的访问地址及生命周期。生成器复用源报告，Git 中的旅程映射只存业务语义和对已存在对象的引用。

| 边界               | 建议改动与责任                                                                                                                                                                                                                                        |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 旅程目录及本地入口 | 新增 `scripts/playground/journeys.json`、校验器、CLI、静态页资产及合成验收 fixture。现有 Storybook 选择清单是构建策略，现有 CI Report 是运行汇总，这两处均缺少跨 runner 的旅程归属与本地入口。                                                        |
| Playwright 投影    | 扩展 `scripts/ci/report/playwright.mjs` 的读取层提供原始用例和尝试投影，现有汇总继续使用当前字段与计算口径。以同一适配器读 Storybook 和 App 的 JSON，按来源标识分开两套项目。Jest 复用已有 JUnit reader，首版只展示文件或用例级关联，明细不足时提示。 |
| Storybook 关联     | 复用 `scripts/storybook/quality-index.mjs` 的选择校验。初版可从显式映射和 workshop 生成用例的标题还原对应关系；同一例与索引缺失时显式错误。第二期由生成用例写 `storybook-id` annotation 并将所用 Storybook index 随摘要保留。                         |
| 产品 E2E 关联      | 给一个现有 Web 聊天用例加稳定 `playground-case` annotation 和少量 `test.step`，保留原动作、等待和断言。当前分片机制及 `failOnFlakyTests` 的含义用于显示原始门禁。                                                                                     |
| 文档与 CI          | 现有 [Storybook 开发指南](../development/STORYBOOK.md) 和 [E2E README](../../tests/e2e/README.md) 添加双向入口。第二期让工作流输出小型 manifest，用独立只读聚合 workflow 发布摘要，保留报告原有产物链接。                                             |

对外提供的仍是仓库内开发命令。静态页走开发工具目录，主应用 `app/`、生产静态导出、Tauri 和 Capacitor 的产品构建无需接入它。工具壳文本和无障碍名称随英文、简体中文词典一起交付，Storybook Canvas 继续使用自己的 locale。

### 场景身份与运行身份各有来源

| 对象          | 最小字段                                                                                                                      | 约束                                                                                                                                                               |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Journey`     | `id`、本地化标题、顺序化 checkpoints                                                                                          | ID 跨标题和文件移动保持稳定。多个旅程可以关联同一组件状态。                                                                                                        |
| `Checkpoint`  | `id`、前置条件与可观察结果、引用列表                                                                                          | 引用声明直接证据或相关证据。相关 story 或 Jest 结果不足以填上缺失的产品断言。                                                                                      |
| `TargetRef`   | `storybook(storyId)`、`playwright(configId,project,caseId)`、`jest(file,ancestorTitles,name)`                                 | Playwright 初版同时留文件和完整标题供 discovery。Storybook 按当前 index 校验。重复匹配、迁移后缺失、目标未入选分别报告。                                           |
| `Execution`   | `source`、`testedSha`、`buildSha`、`worktreeDirty`、`environment`、`suite`、`runId`、`runAttempt`、`conclusion`、`artifactId` | CI 来源同时保留 repository ID、workflow ID、PR number 和 PR head SHA。运行主键用来源加 run ID 和 run attempt；本地另生成执行 ID。Storybook 与 App 的项目分别命名。 |
| `CaseResult`  | `executionKey`、`targetRef`、`outcome`、有序 `attempts[]`                                                                     | Playwright 保留 expected outcome 与实际尝试状态。Jest 无对应重试数据时只呈现输入可支持的结论。                                                                     |
| `Attempt`     | `retryIndex`、`status`、`durationMs`、步骤与错误摘要、证据引用                                                                | 保留首轮与 retry 的独立记录。证据链接通过 run/artifact 生成。成功、失败、超时、跳过、中断依据 runner。                                                             |
| `ArtifactRef` | `kind`、可信来源编号、可用性、过期时间                                                                                        | Trace、HTML、截图、视频和视觉 diff 回到原始 artifact。只有能证明该尝试持有附件才显示「有 Trace」。                                                                 |

输入适配器接受当前固定的 Playwright JSON、Storybook index 和 Jest JUnit。输出 `schemaVersion: 1` 的精简索引至 `.cache/playground/`。生成器校验枚举、标识、嵌套深度与 JSON 大小。未知版本或损坏文件记成来源错误。旧报告缺 revision 元数据时允许单份查看，显示「版本未确认」。通过临时文件加 rename 发布完整快照；多次导入相同来源 ID、尝试与内容摘要得到同一记录。[Playwright Reporter API](https://playwright.dev/docs/api/class-reporter) · [Storybook Index](https://storybook.js.org/docs/api/main-config/main-config-indexers)

### 本地命令选中现有用例，并记录实际执行条件

以下是拟新增接口。

| 命令                                                                              | 合同                                                                                                                                                                                                   |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pnpm playground open`                                                            | 生成目录与已导入结果，启动回环只读预览。展示完整 URL。传统报告可通过已有 `playwright show-report` 独立打开。                                                                                           |
| `pnpm playground run web-chat.send-and-restore --ui`                              | 从映射解析固定的 config、项目与文件，发现恰好一个用例后打开 UI Mode。CI 等价检查通过 `--static` 明确指定并先重建 E2E 导出。                                                                            |
| `pnpm playground import --source product-e2e --report <file> [--metadata <file>]` | 导入用户已下载的报告与可选 manifest。支持 `storybook` 和 `jest`。缺少可靠 manifest 时单独显示该来源，并标为版本未确认。原始附件继续由用户通过授权的 CI 入口读取。P2 再提供按 PR 获取已聚合索引的入口。 |
| `pnpm playground check`                                                           | 验证静态映射、当前可用 Storybook index 和 Playwright discovery。结构或引用不合法时退出非零。必需生成物缺失时列出构建命令，区分缓存未生成和引用错误。                                                   |

CLI 用参数数组启动固定的 Playwright 命令，调用前只接受目录声明的场景、项目和模式。常规运行用精确 `--test-list` 选择，UI Mode 的初次可见范围在实现时实测，必要时用已验证的 spec 和 project 打开。测试列表只用于发现，有零次尝试时显示「已发现」。本地每次 run 使用独立报告路径，日志跟随子进程，终止信号转交进程树，保留最终退出状态和已产生报告。静态模式持有本工作区的构建与运行锁，要求 Playwright 自己启动对应静态服务。端口已有监听时报告冲突，构建失败直接停止。这样每条静态证据都来自本次构建和服务。本地读页时无需运行浏览器测试。[Playwright CLI](https://playwright.dev/docs/test-cli)

### CI 归并以实际被测提交为准

1. P1 从两份已下载的报告与 run metadata 导入。有版本记录的产物可按修订查阅，只有证据属于同一仓库、PR 和 `testedSha` 时才合并。入选但缺报告的来源单独显示。PR head SHA 用于检索和展示。在 PR 上，checkout 的 merge SHA 可能和 PR head 不同。构建完成时记录实际 source SHA，测试 job 读构建 stamp。分片合并只认同一构建和已确认的分片来源。[GitHub Actions contexts](https://docs.github.com/en/actions/reference/workflows-and-actions/contexts#github-context)
2. P2 在现有 workflow 中增加小型证据 manifest，记录实际 `git rev-parse HEAD`、build stamp、job 结论、集合选择范围、可用报告和分片完整性。保持现有 `playwright-json`、`storybook-quality` 及 HTML 的名称和消费路径。取消、构建失败或产物缺失时允许收集已有证据，并保留 workflow/job 的真实结论。
3. P2 的聚合 workflow 监听这两个 workflow 的完成事件。同一个 PR 的刷新任务按仓库与 PR 串行，刷新时从 API 重新读取当前两侧的运行和 artifact 元数据，处理先后到达、重复通知、过期和重跑。先按 PR 和事件过滤候选，再验 `testedSha`。同一来源默认用最新适用的 attempt，之前的执行可以显式选中。无可靠 PR 关联时生成单来源链接。发布只读 job summary 和可下载精简索引，保留两个原始 checks 链接。本地入口可按 PR 及修订下载适用的索引，使用现有 GitHub CLI 的读权限。
4. 同一 run 只重跑失败 job 时，按各分片证据记录实际 attempt。manifest 证明来自同一构建、相同选集，并覆盖所有应执行分片时，索引才标为完整；其余显示部分结果。PR 又有新提交时，旧运行继续挂在旧修订视图。缺少一侧、SHA 不匹配、未入选、运行中和附件过期均有可操作提示。读 API 遇到暂时失败可重试一次，仍失败则展示当前证据与原 run 链接，不阻塞原测试门禁。[GitHub workflow_run](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_run)

### 显示状态不由单个红绿标记推断

| 层   | 可见状态与恢复                                                                                                                                                                 |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 执行 | 执行中、成功、失败、取消、报告部分可用。显示原工作流或 runner 结论，提供完整性说明。                                                                                           |
| 用例 | 通过、失败、flaky、预期失败、跳过、中断、当前选集未入选、结果未知。按 runner 的 expected status 和结果判定。用例是否入选只在可验证的情况下判断。缺少分片时不推断该用例已运行。 |
| 尝试 | 首轮、重试及各自结果。首轮失败并重试通过时显示 flaky 与门禁结论，默认展示首轮。相同用例的另一次 CI 或本地执行保留独立记录。                                                    |
| 证据 | 已保留、策略未保留、报告缺失、过期、无权限。必要时回原 run，仍可读取可用的本地索引。                                                                                           |

视觉检查在同一渲染配置下比较预期、实际和 diff。Storybook 和 App 结果可关联到同一个 checkpoint，图像基线继续按浏览器、系统、项目、viewport、locale、theme 和渲染目标维护。独立的对比图和 Trace 各自标注来源。[Playwright visual comparisons](https://playwright.dev/docs/test-snapshots)

## 权限、保留和回退沿用现有工具边界

- **访问。** 本地预览只监听 loopback，入口提供固定的静态页和生成的索引。仓库源码、环境变量、原始报告 HTML 和任意缓存路径均在静态站点根目录之外。输入路径只通过 CLI 选择，浏览器没有执行命令的入口。原生 viewer 独立打开。CI 聚合 job 仅需读元数据和本仓库产物，执行代码从受信任的默认分支读取。来自 PR 的索引声明、JSON、XML、标题和错误都是数据，校验后作为文本展示。原始 HTML 通过原 CI 链接和原工具访问。[GitHub 产物权限](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/download-workflow-artifacts) · [workflow_run 安全边界](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_run)
- **体积与内容。** 静态索引只带固定字段、断言步骤、受控的错误码或标题和 artifact 引用。原始错误文本、请求、DOM、日志和截图由原报告保管；依赖合成账号和 mock 数据，保持现有 Trace 保留配置。CI 摘要与相应报告在同一权限范围下载，建议索引随源报告保留周期；每个附件按其实际期限显示。既有 Storybook 和产品报告自然到期。本地索引可通过删除 `.cache/playground/` 重建。
- **可靠性。** 加载时分来源校验和展示，任何一个损坏、超时或没运行的来源都不会把其他证据清空。聚合失败回原 GitHub run 或本地报告。使用现有工具保留证据的存取入口，关闭聚合 workflow 或撤下 Playground 文档链接即可回退。版本 1 的生成物可重新构建，无产品库迁移和历史回填。
- **观察与成本。** 生成器在命令和 job summary 输出耗时、解析产物数、映射命中/缺失数、partial 数和错误原因。维度限定来源及原因码。首版验收记录三次从旅程到失败断言的耗时与跳转次数、生成耗时和摘要体积。CI 聚合新增面只读小型结果，Storybook 和产品构建成本沿用原流程。提议首期以小于 1 MiB 的试点索引作为发布预算，超出时截断可选步骤/诊断摘要并标出截断，保留结论和证据链接。实际中位耗时、CI 查询成本和失败定位基线在试运行采集。

## 验收跟着真实证据走

| 验收                     | 通过条件                                                                                                                                                    | 验证方式                                                                                                                                                                                                 |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A1 场景能导航            | Web 聊天可打开三个正确的 Storybook 状态及一个 Chromium 用例。键盘完成主流程，URL 能保留所选旅程和尝试。未启动 Storybook 时有状态与恢复入口。                | 构建当前 quality workshop 后接本地页；浏览器验收 Storybook permalink、键盘和直接访问链接。                                                                                                               |
| A2 执行可复现            | 当前映射只发现一个目标。开发服与 fresh static 两种模式可辨，产品断言仍证明发送、回复、持久行和刷新恢复。                                                    | `pnpm exec playwright test --list --project=chromium tests/e2e/web/standalone-chat.spec.ts`，聚焦运行及 `pnpm test:e2e:build` 后用 `PLAYWRIGHT_STATIC=1` 复跑。Playwright UI Mode 验证启动和取消。       |
| A3 失败现场可回看        | 至少一份实际 CI 失败产物能从场景定位到首次失败和对应 Trace，打开报告后直接定位或通过项目、标题找到该用例。重试独立可切换，两次结果俱在。                    | 用合成失败和一次专用验证 CI 执行验证。复核探针对应的预期模式，成功重试缺 Trace 时继续可读步骤。                                                                                                          |
| A4 证据范围清楚          | Storybook mock、App mock、移动 viewport 与 native 的选择各自保留。限流 Storybook 通过时，E2E 栏正确显示没有映射的断言。视觉 diff 显示目标、版本和对应基线。 | Storybook quality 验收、引用校验、两类已有视觉用例的报告对照。                                                                                                                                           |
| A5 CI 异步情况下保持准确 | 两种到达顺序、重跑失败分片、旧 PR head、不同 tested SHA、部分产物、格式错误、过期和权限不足均呈现可解释结果。                                               | 双来源离线集成 fixture，P2 在真实 PR 验证至少一次正常合并和一次部分到达。access 动作使用原 GitHub 项目权限。                                                                                             |
| A6 现有门禁可独立运行    | 原 Playwright 和 Storybook checks、Jest 聚合与产品打包行为通过既有验证；恶意 HTML/URL/path 只作为文本或被拒绝。                                             | 运行报告适配器与 CLI 的单测及集成测试。执行 `pnpm storybook:config:test`、`pnpm audit:e2e-governance`、相关聚焦 Jest、`pnpm lint` 和 `pnpm lint:static-export`。改动范围涉及产品构建时再跑相关构建门禁。 |

需要新增 Playground 自身的浏览器 E2E，目标是「选择旅程 → 选择失败尝试 → 查看断言 → 打开对应报告入口」。使用静态合成索引，保持稳定、可离线。产品聊天用例更新 metadata 和步骤，继续由原应用项目执行。截图或 native 平台扩展使用各自现有的目标环境验收。

```bash
pnpm storybook:quality:build
pnpm storybook:test --project=en-light --grep 'chat-chatpane--(conversation|empty-state|error-state)'
pnpm test:e2e:build
pnpm test:e2e:static --project=chromium tests/e2e/web/standalone-chat.spec.ts --workers=1
```

## 分期按可交付行为推进

| 阶段            | 负责人角色         | 交付与验证                                                                                                             | 依赖及回退                                                                                    |
| --------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| P1-A 本地旅程   | 前端工具维护者     | 目录、三个 story 链接、场景 CLI、键盘导航与合成浏览器验收。通过 A1、A2。                                               | 现有 Storybook 与 Playwright。入口可从 docs 撤回。                                            |
| P1-B 导入证据   | 测试基础设施维护者 | 两种 Playwright JSON、Jest 适配、尝试详情、来源与视觉链接、离线缺失路径。用真实报告与合成 fixture 通过 A3、A4、A6。    | P1-A 的映射。移除导入入口后原报告仍可使用。                                                   |
| P2 CI 汇合      | CI 维护者          | 两侧运行 manifest、只读聚合 workflow、可下载索引、来源状态与分片校验。通过 A5；连续观察至少两个使用该旅程的 PR。       | P1 通过并记录定位耗时。数据错配、归并误报或明显拖慢原门禁时停用聚合 job，原测试照常给出结论。 |
| P3 扩场景与历史 | E2E 维护者         | 先接配对的完成态、过期邀请、对应 mock 和平台边界；若反复定位同一故障确有需求，再留精简历史，按同项目、选集和环境对比。 | P2 使用反馈。新旅程逐条加映射，历史按可独立删除的摘要目录或 artifact 管理。                   |

## 待评审决定

| 决定                      | 方案与建议                                                                                                                                      | 代价或依赖                                                                                                                                                                                                                      |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q1 工作台放在哪里         | 建议用独立本地静态页，Storybook Overview 加入口。若团队日常主要从 Storybook 导航，可再加 Storybook manager 面板。                               | 静态页可继续查看 CI 结果且启动轻。面板需要随 Storybook 构建与插件接口维护。                                                                                                                                                     |
| Q2 怎样连接 CI            | 建议 P1 导入现有报告，P2 用只读工作流生成汇合结果。将两个 CI 任务迁入同一工作流可简化 join，代价是重做触发、缓存和既有 check 交付，应另行评审。 | 需要验证不同到达顺序和 PR checkout SHA。                                                                                                                                                                                        |
| Q3 要多深的视觉和历史能力 | 建议保留现有 Playwright 视觉对比和产物期限。团队若需要集中审批视觉基线，可评估 Chromatic；若主要需要跨周运行趋势，可评估 Allure。               | 两者要额外接入构建、访问权限和存储。应先有定位耗时、历史查询频次和数据预算。[Chromatic 集成实践](https://www.chromatic.com/docs/combine-stories-e2e/) · [Allure 历史与重试](https://allurereport.org/docs/history-and-retries/) |

| 评审记录            | 状态                                                                                         |
| ------------------- | -------------------------------------------------------------------------------------------- |
| 2026-11-30 方案自检 | 已对照 Storybook、产品 E2E 与 CI Report 当前接线。草案已补齐失败、重跑、部分结果和权限边界。 |
| Q1–Q3               | 由相应维护角色评审，当前表中为建议。                                                         |

## 已做的验证与实施前置

- 当前工作区 Playwright 为 1.65.0。用根配置对 Web 聊天执行 `--list`，发现一个目标。再用临时 `--test-list` 与 JSON reporter 验证精确筛选，仍匹配一个目标，有零次执行尝试。
- 现有 Storybook 配置与索引测试通过 21 项。现有 Playwright 与 JUnit reader 测试通过 27 项。上轮合成试验验证首次失败后重试通过时的两种 Trace 保留方式，见[实验记录](../research/2026-11-26-e2e-playground.md#调研验证)。
- 首条实际验收线需要重新构建 Storybook 和应用静态导出，并导入同一修订的两份真实 CI 报告。跨工作流归并、历史 Canvas 可用性、真机与双 Host 均需相应环境验证。
