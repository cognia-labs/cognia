# Cognia 用户旅程 Playground 技术方案

| 项目     | 内容                                                            |
| -------- | --------------------------------------------------------------- |
| 状态     | 提案，待评审（2026-12-05 已按代码核查修订）                     |
| 日期     | 2026-11-30（修订：2026-12-05）                                  |
| 范围     | 开发工具、Storybook、Playwright、Jest 与 CI 报告                |
| 试点     | Web 聊天的发送、流式回复与刷新恢复                              |
| 评审角色 | 前端工具、测试基础设施、CI 维护者                               |
| 调研依据 | [E2E Playground 调研](../research/2026-11-26-e2e-playground.md) |

## 建议先打通「本地运行 + 按 PR 一键拉证据 + 直开 Trace」的最小闭环

Playground 以用户旅程为入口，定位为**胶水索引与导航工具**，不替代现有 runner。打开「Web 聊天」，开发者可以在 Storybook 操作界面状态、在本地无头跑或用 Playwright UI Mode 调试完整流程，并用一条命令按 PR 拉取双边 CI 证据，直接定位首次失败步骤并拉起原生 Trace Viewer / HTML Report。

Cognia 已经具备 Storybook 浏览器检查、产品 E2E（含分片合并与 Trace）以及 Stage-2 `CI Report`。真正缺的是**按旅程关联证据**和**把「看失败 → 打开 Trace → 本地复现」压到 1–2 步**。本次修订重点调整了三点：

1. **P1 零 CI 改动跑通真实 PR 闭环**：把「通过本机 `gh` 按 PR 自动拉取双边报告 + 按需拉起原生 `playwright show-trace` / `show-report`」前移到 P1，替代高摩擦的手工下载导入主路径；手工 `--report` 导入退为离线兜底。
2. **P1 同步收口代码层契约差**：立即补齐 `workshop.spec.ts` 的 `storybook-id` annotation、`junit.mjs` 的 `<testsuite>` 文件路径解析、`playwright.config.ts` 的静态模式非复用与独立报告目录控制，以及 `run`（无头留档）与 `debug`（`--ui` 交互调试）的命令拆分。
3. **P2 复用现有 `report.yml` 而不是另起第二条 `workflow_run`**：先修复 `test.yml` 中分片重跑时的 artifact 覆写/命名契约，再扩展现有 [CI Report](../../.github/workflows/report.yml) 挂载同修订的 Storybook 状态与精简旅程索引，避免双聚合链分裂和 fork PR 并发隐患。

首版验收看三个结果：新人能从一个旅程找到对应 Storybook、产品 E2E 与相关 Jest 用例；针对真实 PR 失败能用两条以内命令定位到首次失败尝试并打开原生 Trace；界面准确区分测试环境、mock 边界、路径未触发、增量未入选与附件缺失。需要评审的是 Q1（工作台形态）、Q2（扩展 `report.yml` 还是独立 workflow）与 Q3（视觉和历史边界）。

## 当前证据分散在三个执行入口，且存在触发与契约差

以下均为基于当前仓库代码与配置**已确认**的基线事实：

| 已确认                                            | 现状与对设计的影响                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Storybook 浏览器检查独立运行，且与 E2E 触发错位   | PR 选择清单当前有 37 个 story 文件。Workshop 从构建后的 `index.json` 在 `en-light`、`zh-dark`、`narrow` 下执行挂载、`play`、WCAG 与视觉检查。`playwright.storybook.config.ts` 设置 `retries: 0`；CI 运行在 `macos-26`，单包上传 `storybook-quality`（含报告与诊断），保留 **7 天**。其 `pull_request.paths` 含 `.storybook/**`、`components/**`、`app/**/*.css` 等，**不含 `app/**/*.tsx`、`tests/e2e/web/**`、`types/**`**，且无目标分支过滤。[选择清单](../../.storybook/quality-stories.json) · [Workshop](../../tests/e2e/storybook/workshop.spec.ts) · [Storybook 配置](../../playwright.storybook.config.ts) · [Storybook CI](../../.github/workflows/storybook.yml)                                                                                                                                                                   |
| 产品 E2E 有原生 Trace，但本地静态配置与重跑有坑   | PR 主套件由 `jest-plan` 的 `impacts.frontend` 触发（含 `app/`、`tests/e2e/`、`types/`，**不含 `.storybook/**`**），在 `ubuntu-latest` 上跑 Chromium 与 Pixel 7 各 2 片（`--grep "@smoke\|@critical\|@a11y\|@visual"`），`retries: 1`、`failOnFlakyTests: true`。`e2e-report` 合并后分别上传 `playwright-report` 和 `playwright-json`，保留 **14 天**。两处现实约束：① `playwright.config.ts` 静态模式在本地默认 `reuseExistingServer: !process.env.CI`（即 `true`）且写死端口 `3000` 与 `outputFolder: "playwright-report"`；② `test.yml` 上传 `e2e-blob-*`、`playwright-report`、`playwright-json` 均未设 `overwrite: true` 或按 attempt 区分命名，同一 run 只重跑失败分片会触发 artifact 冲突。[产品配置](../../playwright.config.ts) · [影响面计算](../../scripts/test/coverage-changed.mjs) · [E2E CI](../../.github/workflows/test.yml) |
| CI Report 与 Jest JUnit 可复用，但缺文件级解析    | `.github/workflows/report.yml` 已经实现了基于 `workflow_run` 的 Stage-2 架构（默认分支 checkout、digest 校验下载、fork PR 编号反查、PR Comment 更新）。`playwright.mjs` 的 `flattenTests` 只保留首轮状态与最后一次错误，需补充原始 `results[]` 投影。`jest.config.ts` 配置了 `jest-junit` 的 `usePathForSuiteName: true`（文件路径写在 `<testsuite name="...">`，未开启 `addFileAttribute`），而现有 `junit.mjs` 仅正则匹配 `<testcase>` 并忽略 `<testsuite>`，无法直接产出 `file` 字段；且 PR 上 Jest 为增量执行、`jest-shard-*` 仅保留 **7 天**。[CI Report](../../.github/workflows/report.yml) · [Playwright reader](../../scripts/ci/report/playwright.mjs) · [JUnit reader](../../scripts/ci/report/junit.mjs) · [Jest 配置](../../jest.config.ts)                                                                                     |
| Web 聊天试点入口齐全，且 Playwright 1.65 行为明确 | `components/chat/chat-view.stories.tsx` 的 `EmptyState`、`Conversation`、`ErrorState` 已标 `quality` 并进清单；`tests/e2e/web/standalone-chat.spec.ts` 已带 `@smoke @critical` 并覆盖真实发送、Anthropic mock 流式回复、Dexie 落盘与刷新恢复；`workshop.spec.ts` 生成用例循环处仅需 3 行即可写入 `storybook-id` annotation（同文件另有一条手写的跨 story store 重置用例）。已核查本地 Playwright 1.65.0 源码：`JSONReporter` 会序列化 `category === "test.step"` 的 `steps`、`annotations` 与 `attachments`；但 `--ui`（`runUIMode`）**不会转发 `--test-list`**，只接受 `args`、`--project`、`--grep`。[聊天 Stories](../../components/chat/chat-view.stories.tsx) · [聊天 E2E](../../tests/e2e/web/standalone-chat.spec.ts) · [配对 Story](../../components/connectivity/pair/paired-step.stories.tsx)                                      |

**范围判断与非目标**：首期只覆盖 1 条旅程（Web 聊天）、3 个 Storybook 状态、1 个产品 E2E 用例和少量相关 Jest 用例，视觉 diff 沿用现有 Storybook 与产品截图用例各自基线。以下能力明确列为**非目标 / 延期项**：真机与真实 Provider 联调、浏览器内直接触发终端或远程 CI、跨周历史趋势、Chromatic / Allure 接入、共享 fixture 数据层抽象、Storybook Manager 插件面板，以及内部工具壳的英中双语词典（P1 工具壳先用英文，Storybook Canvas 继续覆盖组件双语）。

## 一个页面回答「怎么复现」，两条命令打通「拉证据」和「开 Trace」

```text
用户旅程 Playground（P1 核心闭环）
  Web 聊天 · 发送 → 回复 → 刷新恢复
    1. 看界面状态   Storybook：EmptyState / Conversation / ErrorState（permalink 直跳）
    2. 本地复现     无头留档：pnpm playground run web-chat.send-and-restore [--static]
                    交互调试：pnpm playground debug web-chat.send-and-restore [--static]
    3. 拉取 CI 现场 pnpm playground pull --pr <num>（本机 gh 自动拉双边 JSON/JUnit + 元数据）
                    ├── Storybook · en-light / zh-dark / narrow（触发状态 / 交互 / WCAG）
                    ├── 产品 E2E  · 首次尝试 / 重试（失败步骤、断言摘要、附件可用性）
                    └── 相关检查  · Jest（区分已运行 vs 增量未入选）/ 视觉差异
    4. 打开原生现场 pnpm playground trace <execution> <case> [--retry 0]（按需拉包 → 原生 Trace/HTML）
```

> 结论：浏览器只负责只读导航与证据对比，终端 CLI 负责拉取、执行与拉起原生 Playwright Viewer，避免在静态工具页内重造测试运行器或暴露本地文件系统。

1. **看状态。** 点卡片通过官方 permalink 打开本地运行中的 Storybook Canvas。未启动或构建缺少 story 时显示明确原因与启动命令。历史运行没有同版本 Canvas 时，只展示当时的 CI 报告状态，并单独标注当前预览版本与历史执行版本不同。[Storybook sidebar and URLs](https://storybook.js.org/docs/configure/user-interface/sidebar-and-urls)
2. **跑流程（拆清留档运行与交互调试）。**
   - `run`（无头留档）：通过临时 `--test-list` 精确选中 1 个用例，在独立目录记录报告、退出码、实际模式（`dev` 或 fresh `static`）与提交信息，跑完自动写入本地索引。静态模式先校验端口冲突或分配独立端口，再重建带 E2E bridge 的 `out/` 并禁用 `reuseExistingServer`，确保证据来自本次构建。
   - `debug`（交互调试）：使用已验证的 `spec + --project + --grep` 拉起 Playwright UI Mode（规避 1.65 `runUIMode` 忽略 `--test-list` 的限制）。UI Mode 属于交互式多次调试会话，不伪装成单次留档执行。[Playwright UI Mode](https://playwright.dev/docs/test-ui-mode) · [静态模式约定](../../tests/e2e/README.md)
3. **看现场（闭环到原生 Trace）。** 开发者无需手工到 GitHub Actions 点选解压：执行 `pnpm playground pull --pr <num>` 即可通过本机已登录的 `gh` CLI 自动拉取双边运行元数据与轻量报告（`playwright-json`、`storybook-quality` JSON、`jest-shard-*` XML）。页面默认聚焦首次失败尝试，展示 `test.step` 失败步骤与错误摘要，并给出可复制的 `pnpm playground trace <exec> <case> --retry 0` 命令；执行该命令时 CLI 按需下载 `playwright-report` 或复用缓存的 `storybook-quality`，直接拉起原生 `playwright show-trace`（能定位到具体 trace ZIP 时）或 `playwright show-report`（优先附带已验证的 `#?testId=...` 或精确查找提示）。[Playwright Trace Viewer](https://playwright.dev/docs/trace-viewer)
4. **看范围（显式呈现证据边界与未触发原因）。** UI 状态、端到端行为、单元测试与视觉基线分栏显示，并显式区分「因路径过滤未触发（如改 `app/` 未触发 Storybook，改 `.storybook/` 未触发 E2E）」「因 PR 增量/标签未入选（如 `jest-plan` 未选中 `chat-view.test.tsx`）」「运行中」「已过期」和「无已映射断言」。键盘可完成旅程选择、尝试切换与命令复制，URL 保留选中状态。

| 试点阶段       | Storybook 证据                                 | 产品 E2E 证据                                               | 相关 Jest 证据                                              |
| -------------- | ---------------------------------------------- | ----------------------------------------------------------- | ----------------------------------------------------------- |
| 打开或创建会话 | `EmptyState` 验证创建回调与空态                | 从首页进入新会话输入框                                      | `components/chat/chat-view.test.tsx`（若本次增量/全量运行） |
| 发送并收到回复 | `Conversation` 展示已载入的消息和输入框        | 发送指定文本，等待 mock 流式回复和发送按钮恢复              | 同上，标明文件/用例级关联与实际是否入选                     |
| 刷新恢复       | 对话预览作为相关界面                           | 通过应用测试桥确认 Dexie 持久行，重新导航验证消息恢复       | 无对应 Dexie 真浏览器持久化断言                             |
| 限流和重试     | `ErrorState` 验证 429 提示、重试回调和告警消失 | 当前所选产品用例无此断言，显示「此场景无已映射的 E2E 证据」 | 若有对应单测则标明 mock 边界，不顶替 E2E                    |

## 架构复用现有构建、报告与 `report.yml`，改动边界一次列清

```text
Storybook 构建 ──── index.json + permalink ─────┐
Storybook CI ────── storybook-quality (7d) ─────┤
产品 E2E CI ─────── playwright-json/report(14d) ┼─ P1: 本地 CLI (gh pull / import) ─→ .cache/playground/ ─→ 静态页 + 原生 Trace
Jest CI ─────────── jest-shard-*.xml (7d) ──────┤  P2: 扩展现有 report.yml ─────────→ PR 摘要 + 精简索引 artifact
受版本控制的旅程映射 journeys.json ──────────────┘

受版本控制的选择器 ─→ 本地 CLI ─→ run (--test-list 留档) / debug (--ui 调试) ─→ 现有 Playwright 配置与 fixture
```

> 结论：P1 全部在本地开发工具层完成归并、校验和原生 Viewer 拉起；P2 复用现有 `report.yml` 输出只读索引，不改变任何既有门禁的判定口径。

### 仓库改动归属与前置收口

| 边界                        | 改动范围与责任                                                                                                                                                                                                                                                                                                                                                                                                      | 落地阶段 |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| 旅程目录、CLI 与静态预览页  | 新增 `scripts/dev/playground/journeys.json`、schema 校验器、CLI（`open` / `run` / `debug` / `pull` / `trace` / `import` / `check`）、极简英文静态页及合成验收 fixture。不接入 `app/`、生产静态导出、Tauri 或 Capacitor 构建；所有生成物落 `.cache/playground/`。                                                                                                                                                    | P1-A / B |
| `playwright.config.ts`      | 增加环境变量开关支持：① `PLAYWRIGHT_REUSE_SERVER=0` 时在 `staticMode` 强制 `reuseExistingServer: false`；② 支持自定义静态服务端口（如 `PLAYWRIGHT_PORT` / `PLAYWRIGHT_BASE_URL` 联动 `serve-out.mjs --port`）与输出目录（配合 `--output`、`PLAYWRIGHT_HTML_OUTPUT_DIR`、`--add-reporter json`），确保本地 `run` 既不误连已有 `pnpm dev`，也不覆写默认 `playwright-report/`。                                        | P1-A     |
| `workshop.spec.ts`          | 在 [workshop.spec.ts](../../tests/e2e/storybook/workshop.spec.ts) 的 story 循环中增加 3 行 `annotation: { type: "storybook-id", description: story.id }`，从 P1 起即实现结构化匹配，淘汰脆弱的测试标题反推；复用 `scripts/storybook/quality-index.mjs` 校验清单。                                                                                                                                                   | P1-A     |
| `standalone-chat.spec.ts`   | 给 [standalone-chat.spec.ts](../../tests/e2e/web/standalone-chat.spec.ts) 的核心用例加稳定 `playground-case` annotation 和 3–4 个关键 `test.step`（进入新会话、发送并等待流式完成、验证 Dexie 持久行、刷新恢复），保持原有动作、等待与断言不变。                                                                                                                                                                    | P1-A     |
| `scripts/ci/report/` 读取层 | ① 在 `playwright.mjs` 新增原始用例与 `results[]`（含 `steps`、`annotations`、`attachments`）投影函数，保持现有 `flattenTests` / `summarizePlaywright` 签名与口径不变；② 升级 `junit.mjs` 解析外层 `<testsuite name="...">` 文件路径，并按 `jest.config.ts` 的 `ancestorSeparator`（`" › "`）切分 `ancestorTitles`，同时保持现有 `parseJUnit` / `summarizeJUnit` 向后兼容。                                          | P1-B     |
| 文档与入口                  | 在 [Storybook 开发指南](../development/STORYBOOK.md)、[Storybook Overview](../../.storybook/overview.mdx) 与 [E2E README](../../tests/e2e/README.md) 添加双向入口。                                                                                                                                                                                                                                                 | P1-A     |
| CI 契约修复与聚合           | ① 先修 [test.yml](../../.github/workflows/test.yml) 的 `e2e-blob-*`、`playwright-report`、`playwright-json` 上传策略（支持 failed-job 重跑不撞名、合并只取各分片最新 attempt），补充 `scripts/ci/workflow-contract.test.mjs`；② `test.yml` 与 `storybook.yml` 输出小型运行 manifest；③ 扩展现有 [report.yml](../../.github/workflows/report.yml) 生成精简旅程索引 artifact 并在 PR Comment/Job Summary 附只读入口。 | P2       |

### 旅程目录治理与单一真值（SSOT）约定

- **不阻塞普通业务 PR**：P1/P2 试点阶段，`pnpm playground check` 作为**本地预检和按路径触发的提示项**（仅当改动命中 `scripts/dev/playground/**` 或已登记试点 story/spec 时运行），不纳入全仓阻断式门禁，避免无关组件重构被单条试点目录卡死。待覆盖到多条核心旅程后再评审是否升级门禁。
- **与 CUJ / 用户路径体系对齐**：`journeys.json` 的 `journey.id` 采用稳定短 kebab-case（如 `web-chat.send-and-restore`），与仓库已有用户路径 / CUJ 体系（[ADR-0259](../content/docs/en/adr/0259-a-journey-is-judged-by-its-field-slo-and-capacity-by-an-open-arrival-rate.md) 及 `.agents/skills/cognia-user-path-mindmap/` 约定的 `tree.json`）保持 ID 可映射，不重新发明第二套业务分类树；若后续仓内落地 `tree.json`，`journeys.json` 仅保留其上的测试证据绑定层或直接由 `tree.json` 派生。

### 场景身份与运行身份的数据模型

| 对象          | 最小字段                                                                                                                                                                  | 约束与异常态                                                                                                                                                                                     |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Journey`     | `id`、title、顺序化 `checkpoints`                                                                                                                                         | `id` 跨标题和文件移动保持稳定；多个旅程可引用同一 Story。                                                                                                                                        |
| `Checkpoint`  | `id`、前置条件与可观察结果、`evidenceRefs[]`                                                                                                                              | 每条引用显式标注 `direct`（直接断言）或 `related`（相关界面/单测）；`related` 不得顶替缺失的 `direct` 断言。                                                                                     |
| `TargetRef`   | `storybook(storyId)`、`playwright(configId, project, caseId, file, title)`、`jest(file, ancestorTitles?, name?)`                                                          | Playwright 以 `playground-case` annotation 为主标识、`file + title` 兜底 discovery；Storybook 以 `storybook-id` annotation 匹配；Jest 支持文件级或用例级匹配（`file` 来自 `<testsuite name>`）。 |
| `Execution`   | `executionKey`、`source`、`triggerStatus`、`testedSha`、`buildSha`、`prNumber`、`prHeadSha`、`worktreeDirty`、`mode`、`runId`、`runAttempt`、`conclusion`、`completeness` | `source` 为 `product-e2e \| storybook \| jest`；`triggerStatus` 显式区分 `triggered \| path-filtered \| unknown`；CI 主键为 `source + runId + runAttempt`，本地另生成执行 ID。                   |
| `CaseResult`  | `executionKey`、`targetRef`、`selectionStatus`、`outcome`、有序 `attempts[]`                                                                                              | `selectionStatus` 区分 `ran \| path-filtered \| incremental-unselected \| tag-unselected \| shard-missing \| unknown`。缺分片时严禁推断已运行。                                                  |
| `Attempt`     | `retryIndex`、`status`、`durationMs`、`steps[]`、受控错误摘要、`attachments[]`                                                                                            | 保留首轮与每次 retry 的独立记录；`steps` 取自 Playwright JSON 的 `test.step` 树；`Storybook` 当前 `retries: 0` 如实展示单次尝试。                                                                |
| `ArtifactRef` | `kind`、`artifactId`、`name`、`localCachePath?`、`availability`、`expiresAt`                                                                                              | `kind` 为 `trace \| html-report \| screenshot \| video \| visual-diff`；仅当该 `Attempt` 的 `attachments[]` 确有对应项时才显示「有 Trace」，并按各源真实保留期（7d / 14d）标记过期状态。         |

输入适配器接受固定版本的 Playwright JSON、Storybook `index.json` 与 Jest JUnit，输出 `schemaVersion: 1` 的精简索引至 `.cache/playground/index.json`（临时文件写完后原子 `rename` 发布）。生成器校验字段白名单、枚举、嵌套深度与 JSON 体积；损坏或未知版本单源报错，不清空其他来源。

### 本地 CLI 契约

| 命令                                                                        | 合同                                                                                                                                                                                                                                                                                                                                                                      |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm playground open [--port <p>]`                                         | 汇总 `.cache/playground/` 中已拉取/已运行的执行并启动 loopback 只读预览页，输出完整 URL。                                                                                                                                                                                                                                                                                 |
| `pnpm playground run <scene> [--static] [--project <p>]`                    | 校验目录后生成临时 `--test-list` 精确选中恰好 1 个用例执行无头测试；写入独立目录 `.cache/playground/runs/<execId>/`（JSON + HTML + attachments），终止信号转发进程树并保留退出码与已有产物。`--static` 模式持带 PID 存活检查的轻量锁文件，先跑 `pnpm test:e2e:build`，以 `PLAYWRIGHT_REUSE_SERVER=0` + 独立端口（或端口占用预检）启动新静态服务，构建或端口失败立即停止。 |
| `pnpm playground debug <scene> [--static] [--project <p>]`                  | 使用已校验的 `spec + --project + --grep` 启动 Playwright `--ui` 交互调试（不使用会被 `runUIMode` 忽略的 `--test-list`）；明确标识为交互调试会话，不伪造单次留档执行记录。                                                                                                                                                                                                 |
| `pnpm playground pull --pr <num> [--sha <sha>] [--with-reports]`            | **P1 主路径**：调用本机已登录的 `gh`（只读权限）查询该 PR 对应的 `CI/CD Pipeline` 与 `Storybook` 运行记录，自动记录 `testedSha`、`prHeadSha`、`runAttempt`、`conclusion` 及路径触发状态，拉取轻量 JSON/JUnit 并按 `testedSha` 合并入本地索引；传入 `--with-reports` 时顺带缓存 HTML/Trace 包。                                                                            |
| `pnpm playground trace <executionKey> <caseId> [--retry <n>]`               | **Trace 最后一公里**：校验该尝试确有附件后，优先读取本地缓存（或通过 `gh` 按需下载对应 `playwright-report` / `storybook-quality` 至 `.cache/playground/artifacts/`），直接拉起原生 `playwright show-trace <zip>` 或 `playwright show-report <dir>`，并输出定位指引。                                                                                                      |
| `pnpm playground import --source <src> --report <file> [--metadata <file>]` | 离线/兜底导入命令，支持手工下载的 `product-e2e`、`storybook`、`jest` 报告；缺少可信 metadata 时单独展示该来源并标「版本未确认」，不与其他来源强行合并。                                                                                                                                                                                                                   |
| `pnpm playground check [--strict-cache]`                                    | 校验 `journeys.json` 结构、Playwright `--list` 精确命中、Jest 文件存在性及（构建存在时的）Storybook `index.json`；明确区分「本地缓存未构建（给出构建命令）」与「映射引用失效（非零退出）」。                                                                                                                                                                              |

### CI 汇合策略：P1 本地零侵入验证，P2 先修重跑契约再扩展 `report.yml`

1. **P1 不改任何 CI workflow。** 开发者直接用 `pnpm playground pull --pr <num>` 在本地读取当前已有的 `CI/CD Pipeline`（`playwright-json`、`jest-shard-*`、`playwright-report`）与 `Storybook`（`storybook-quality`）产物和 GitHub Actions API 元数据，先拿真实 PR 跑通体验并采集定位耗时基线。注意在 PR 上 `pull_request` 事件检出的 merge commit SHA 可能与 `prHeadSha` 不同：P1 无 manifest 时以 GitHub run 的 `head_sha` + PR 编号关联，并在 UI 标明「按 PR head 关联（merge SHA 未单独记录）」；P2 有 manifest 后精确校验 `testedSha` 与 `buildSha`。
2. **P2 前置：先修复 `test.yml` 的分片重跑产物契约。** 当前 `.github/workflows/test.yml` 的 `e2e-blob-*`、`playwright-report`、`playwright-json` 均未配置 `overwrite: true` 或 attempt 隔离，导致同一 run 仅重跑失败分片时产物上传撞名。P2 第一步必须先在 `test.yml` 补齐：分片 blob 按 `${{ matrix.project }}-${{ matrix.shard }}-attempt-${{ github.run_attempt }}` 上传（或在 `e2e-report` 按每个分片挑选最新 attempt 的 blob 合并），合并产物 `playwright-report` / `playwright-json` 显式设 `overwrite: true`（或携带 attempt 并在 manifest 中声明），并同步补 `scripts/ci/workflow-contract.test.mjs` 回归测试。
3. **P2 产线轻量 manifest（只增不破坏原产物）。** 在 `test.yml`（`build-e2e` / `e2e-report` / `jest-plan`）与 `storybook.yml`（`quality`）分别输出一个小型 JSON manifest（记录 `git rev-parse HEAD`、build stamp、`prHeadSha`、分片总数与实际 attempt、选集规则、工作流/job 结论）。原有 `playwright-json`、`playwright-report`、`storybook-quality`、`jest-shard-*` 名称与消费路径全部不变。
4. **P2 扩展现有 `report.yml`（不另建第二条 `workflow_run`）。**
   - 复用 [report.yml](../../.github/workflows/report.yml) 已有的默认分支 checkout、digest 校验下载与 fork PR 反查逻辑，使其同时响应 `CI/CD Pipeline` 与 `Storybook` 的 `workflow_run: completed`。
   - **解决 Fork PR 并发分组坑**：因为 fork PR 触发 `workflow_run` 时 `github.event.workflow_run.pull_requests` 在 YAML 求值期为空数组，**禁止**用 `pull_requests[0].number` 作为唯一并发键；改用 `report-${{ github.event.workflow_run.head_repository.id }}-${{ github.event.workflow_run.head_sha }}` 且 `cancel-in-progress: false`，确保同提交串行刷新、不同 fork PR 互不阻塞，且每次刷新均从 API 重读两侧最新 run 与 artifact 状态（天然幂等处理先后到达、重跑与路径未触发）。
   - **默认分支生效顺序**：GitHub Actions 的 `workflow_run` 变更仅在合入默认分支后生效，因此 P2 分两步合入——先合 `test.yml` 重跑修复 + manifest 输出，再合 `report.yml` 扩展，随后在至少 2 个真实 PR 上联验。
   - **产物保留与路径过滤显式表达**：针对 `storybook-quality`（7 天）、`jest-shard-*`（7 天）与 `playwright-json`（14 天）的过期差，以及路径过滤导致的单边未触发，摘要与索引按来源独立标注状态，任何单源失败、API 限流（最多重试 1 次）或缺失均降级为原 run 链接，绝不阻断原 CI 门禁。

### 显示状态不由单个红绿标记推断

| 层   | 可见状态与恢复                                                                                                                                  |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| 来源 | 已触发并完成、运行中、失败、取消、因路径过滤未触发、报告部分可用、元数据读取失败。展示原 workflow/job 结论与直链。                              |
| 用例 | 通过、失败、flaky、预期失败、跳过、中断、增量未入选（Jest `jest-plan`）、标签未入选（PR grep）、分片缺失、结果未知。缺分片时不推断已运行。      |
| 尝试 | 首轮、重试及各自结果。首轮失败重试通过时标为 `flaky` 并显示 `failOnFlakyTests` 门禁结论，默认聚焦首轮。不同 CI/本地执行独立保留。               |
| 证据 | 本地已缓存、可按需拉取（显示所属 artifact 与保留到期日）、策略未保留、已过期、无权限。点不动或离线时始终保留原 GitHub run 链接与 CLI 恢复命令。 |

## 权限、安全、可靠性和可观测性沿用现有工具边界

- **信任与访问边界。** 本地预览仅绑定 `127.0.0.1`，静态根只包含固定静态页资产和生成的 `.cache/playground/index.json`；仓库源码、环境变量、原始 HTML 报告与 Trace ZIP 均在静态根目录之外，浏览器无任何命令执行入口。`pnpm playground pull` 与 `trace` 仅使用本机 `gh` 的只读权限，严格校验参数白名单与目标路径（禁止路径穿越与 symlink 逃逸）。P2 `report.yml` 保持只从受信任的默认分支检出执行脚本，将来自 PR 的 JSON/XML/标题/报错全部视为不可信数据，校验后转义为纯文本展示，不把 PR 原始 HTML 挂到公共页面。
- **体积与敏感信息。** 精简索引仅保留结构化字段、步骤标题、受控错误摘要与 artifact 引用，不含 token、环境变量、完整请求体或原始 DOM；单次试点索引预算 `< 1 MiB`，超限时截断可选诊断明细并显式标出截断，保留结论与证据链接。
- **失败隔离与回退。** 按来源独立校验和渲染，单源损坏、过期、未触发或 API 失败不清空其他来源。删除 `.cache/playground/` 可完全重建本地状态；P1 撤回仅需移除 `scripts/dev/playground/` 与文档入口；P2 出现误报、错配或拖慢 `report.yml` 时通过开关关闭旅程索引步骤，原 PR 报告与既有门禁照常工作。
- **可观测性与基线指标。** CLI 与 `report.yml` 输出结构化耗时、解析产物数、映射命中/缺失/未触发数、partial 数及原因码（维度限定 `source` 与 `reasonCode`，无高基数文本）。P1 验收阶段在真实 PR 上记录至少 3 次「从发现 PR 红灯到打开对应 Trace / 首次失败断言」的耗时与跳转次数，作为是否启动 P2/P3 的决策依据。

## 验收跟着真实证据走

| 验收                         | 通过条件                                                                                                                                                                                                               | 验证方式                                                                                                                                                                                                  |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A1 场景与本地状态导航        | Web 聊天可打开 3 个 Storybook 状态及对应 Chromium 用例；键盘完成主流程，URL 保留所选旅程与尝试；未启动 Storybook 时有明确状态与启动命令。                                                                              | 构建 quality workshop 后启动 `pnpm playground open`；离线合成索引浏览器 E2E 验收导航、键盘与 URL 深链。                                                                                                   |
| A2 `run` 与 `debug` 行为准确 | `run` 通过 `--test-list` 精确命中 1 个用例并写入独立报告目录；`--static` 模式在 3000 端口已有服务时不误复用（报冲突或用独立端口）并确保重建 `out/`；`debug` 用 `spec + project + grep` 正常拉起 `--ui` 且能干净取消。  | 运行 `pnpm playground check`、`pnpm playground run web-chat.send-and-restore`、`--static` 端口冲突负向测试、`pnpm playground debug` 启动与中断测试。                                                      |
| A3 PR 自动拉取与 Trace 闭环  | 对至少 1 个真实 PR（含 1 次专用验证草稿 PR 的受控失败或合成失败）运行 `pnpm playground pull --pr <N>`，自动识别双边触发/结果并聚焦首次失败尝试；运行 `pnpm playground trace` 成功拉起原生 Trace Viewer / HTML Report。 | 离线双源 fixture 集成测试 + 1 个临时草稿 PR（验证后关闭不合入）实测 `pull` → 选首次失败/重试 → `trace` 全流程。                                                                                           |
| A4 证据边界与 Jest 匹配准确  | `junit.mjs` 升级后可按 `<testsuite name>` 精准匹配 `components/chat/chat-view.test.tsx`，并正确区分「增量未入选」与「失败」；限流 Storybook 绿灯时 E2E 栏仍显示无映射断言；视觉 diff 独立标注目标与基线。              | `junit.test.mjs` / `playwright.test.mjs` 扩充单测、`workshop.spec.ts` `storybook-id` annotation 验证、视觉报告对照。                                                                                      |
| A5 P2 重跑与异步归并准确     | `test.yml` 仅重跑失败分片时不撞名且合并正确；`report.yml` 覆盖先到/后到、单边路径未触发、fork PR 无 `pull_requests` 并发隔离、不同 `testedSha`、7d/14d 部分过期、损坏文件与权限不足。                                  | 双来源离线集成 fixture + `workflow-contract.test.mjs` + 合入默认分支后连续观察至少 2 个真实 PR（含 1 次路径仅触发单边的 PR）。                                                                            |
| A6 既有门禁零回归与安全防线  | 原 Playwright、Storybook、Jest、`report.yml` 与产品构建不受影响；恶意 HTML、URL、`..` 路径穿越与非法 JSON 均作为纯文本处理或被拒绝。                                                                                   | 运行 `scripts/dev/playground/*.test.mjs`、`node --test scripts/ci/report/*.test.mjs`、`pnpm storybook:config:test`、`pnpm audit:e2e-governance`、`pnpm lint`、`pnpm lint:static-export` 与相关聚焦 Jest。 |

本试点相关基础验证命令（均已确认与 `package.json` 现有脚本一致）：

```bash
pnpm storybook:config:test
node --test scripts/ci/report/playwright.test.mjs scripts/ci/report/junit.test.mjs
pnpm storybook:quality:build
pnpm storybook:test --project=en-light --grep 'chat-chatpane--(conversation|empty-state|error-state)'
pnpm test:e2e:build
pnpm test:e2e:static --project=chromium tests/e2e/web/standalone-chat.spec.ts --workers=1
```

## 分期按可交付闭环推进

| 阶段                 | 负责人角色         | 交付与验证                                                                                                                                                                                                                                                          | 准入依赖与回退                                                                                             |
| -------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| P1-A 本地运行台      | 前端工具维护者     | `journeys.json`、`workshop.spec.ts` 加 `storybook-id`、`standalone-chat.spec.ts` 加 `playground-case` 与 `test.step`、`playwright.config.ts` 非复用/独立输出开关、`run` / `debug` / `open` / `check`、极简英文静态页与合成 E2E。通过 A1、A2。                       | 现有 Storybook 与 Playwright。回退：移除 `scripts/dev/playground/` 与文档链接，恢复新增 env 开关默认行为。 |
| P1-B PR 拉取与 Trace | 测试基础设施维护者 | 扩展 `playwright.mjs`（原始 `results[]`）与 `junit.mjs`（`<testsuite>` 文件路径 + `ancestorTitles`）；实现 `pull --pr`（本机 `gh`）、`trace`（按需拉包 + 原生 Viewer）与离线 `import`；区分路径未触发与增量未入选。通过 A3、A4、A6。                                | P1-A 完成。回退：保留原报告与 `gh` 手动下载路径，零 CI 影响。                                              |
| P2 CI 汇合           | CI 维护者          | ① 先修 `test.yml` 分片重跑 artifact 契约 + 补 `workflow-contract.test.mjs`；② `test.yml` / `storybook.yml` 输出小型 manifest；③ 扩展现有 `report.yml`（含 fork PR 按 `head_repository.id + head_sha` 串行）产出精简索引与摘要入口。通过 A5，连续观察 ≥2 个真实 PR。 | P1 通过且真实 PR 基线证明定位耗时明显下降。回退：关闭 `report.yml` 中旅程索引步骤，原报告与门禁不受影响。  |
| P3 扩场景与历史      | E2E 维护者         | 接入移动端配对（完成态、过期邀请、将 `PairedStep/Connected` 纳入 quality 选择）及后续高频旅程；结合实际反馈再决定是否加跨次历史、双语工具壳或升级门禁。                                                                                                             | P2 连续使用反馈确认复用价值。新旅程逐条增补；历史按可独立删除的摘要 artifact 管理。                        |

## 待评审决定与行动项

| 决定                      | 推荐方案                                                                                                                         | 备选与代价权衡                                                                                                                                                                                                   |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q1 工作台形态与入口       | **推荐**：独立极简本地静态页（P1 先纯英文）+ CLI 负责 `pull`/`run`/`debug`/`trace`，在 Storybook Overview 与 E2E README 挂入口。 | 备选为 Storybook Manager 面板：本仓 Storybook 10 Webpack 内存开销大（`package.json` 已开 16 GiB 上限），做插件面板维护成本高且无法独立查看离线 CI 索引；等使用频次验证后再考虑。                                 |
| Q2 CI 汇合方式            | **推荐**：P1 仅用本地 `gh` 拉取验证需求（零 CI 改动）；P2 **扩展现有 `report.yml`** 并先修 `test.yml` 重跑契约。                 | 备选 1：另起第二条独立 `workflow_run`（会重复 fork PR 反查与下载校验逻辑，且 PR 反馈入口分裂）；备选 2：把 Storybook 并入 `ci.yml`（需重做 `macos-26` 触发、缓存与 required checks，改造成本过大，应另行评审）。 |
| Q3 视觉审批与跨周历史深度 | **推荐**：沿用现有 Playwright 视觉基线与 7d/14d 产物期限，P1/P2 不引入 Chromatic 或 Allure。                                     | 等试点扩至 3–5 条高频旅程并有真实定位耗时、历史查询频次和数据预算后，再评估 [Chromatic](https://www.chromatic.com/docs/combine-stories-e2e/) 或 [Allure](https://allurereport.org/docs/history-and-retries/)。   |

### 评审记录

| 日期       | 内容                                                                                                                                                                                                                                  | 状态   |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| 2026-11-30 | 初稿自检，对照 Storybook、产品 E2E 与 CI Report 接线并补齐失败、重试与权限边界。                                                                                                                                                      | 已归档 |
| 2026-12-05 | 深度代码复核修订：将 `gh` 按 PR 拉取与原生 `trace` 拉起前移至 P1；补齐 `junit.mjs`、`playwright.config.ts`、`workshop.spec.ts` 与 `test.yml` 重跑契约缺口；P2 收敛到扩展现有 `report.yml` 并修正 fork PR 并发键；裁减 P1 工具壳双语。 | 待评审 |

### 评审与实施前置 TODO

| 编号 | 事项                                                                                                                         | 负责人角色           | 截止日期   |
| ---- | ---------------------------------------------------------------------------------------------------------------------------- | -------------------- | ---------- |
| T1   | 评审拍板 Q1–Q3 及 `pnpm playground check` 试点期非阻塞策略                                                                   | 前端工具 / CI 维护者 | 2026-12-10 |
| T2   | 落地 P1-A：`journeys.json`、`playwright.config.ts` 开关、`workshop.spec.ts` `storybook-id`、CLI `run`/`debug`/`open`/`check` | 前端工具维护者       | 2026-12-17 |
| T3   | 落地 P1-B：`playwright.mjs` 与 `junit.mjs` 扩展、`pull --pr`、`trace` 与 3 次真实 PR 耗时基线采集                            | 测试基础设施维护者   | 2026-12-24 |
| T4   | 依据 P1 耗时基线决定是否启动 P2（先修 `test.yml` 重跑契约，再分两步扩展 `report.yml`）                                       | CI 维护者            | 2026-12-31 |

## 已做的验证与实施前置

- **2026-12-05 复测通过**：当前工作区 Playwright 为 `1.65.0`；`pnpm exec playwright test --list --project=chromium tests/e2e/web/standalone-chat.spec.ts` 精确发现 1 个目标用例；`pnpm storybook:config:test` 21/21 通过；`node --test scripts/ci/report/playwright.test.mjs scripts/ci/report/junit.test.mjs` 27/27 通过。
- **源码级行为已确认**：Playwright 1.65 `JSONReporter._serializeTestResult` 输出 `category === "test.step"` 的 `steps`、`annotations` 与 `attachments`；`runUIMode` 不传递 `opts.testList`；`jest.config.ts` 未开启 `addFileAttribute` 且 `junit.mjs` 当前忽略 `<testsuite>`；`test.yml` 的 E2E 产物上传尚未设 `overwrite: true`。
- **上轮合成试验记录**：见 [调研验证](../research/2026-11-26-e2e-playground.md#调研验证)。实际工作台、真实 PR `pull`/`trace` 联验、`test.yml` 分片重跑验证及扩展后的 `report.yml` 默认分支联验均在对应实施阶段完成。
