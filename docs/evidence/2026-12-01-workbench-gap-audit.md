# Cognia 工作台功能与体验审计

- Status: verifying
- Lane: standard
- Created: 2026-12-01
- Updated: 2026-12-01
- Related: [工作台用户指南](../content/docs/zh/ui/context-workbench.mdx)、[ADR-0083](../content/docs/en/adr/0083-context-workbench.md)、[ADR-0123](../content/docs/en/adr/0123-context-workbench-vertical-split.md)、[ADR-0214](../content/docs/en/adr/0214-the-chat-dock-is-a-tabbed-browser-that-remembers-each-task.md)

## Original request

> 帮我分析一下工作台，看看差什么功能，或者存在什么问题，并且对照业内的优秀实践

## Problem frame

按本地工作树审计，基线提交为 `459a8563fe49`，部分工作台与 Chat 路径包含并行编辑。以「在会话中发现工具、查看成果、切到其他任务、返回并继续」为主线，覆盖 Chat Dock 与 Project、Canvas、Artifact、Workflow 的共享 Context Workbench。Issue、Project 管理与 Git/交付服务的内部逻辑已有专门审计，本轮关注工作台如何呈现并导向这些流程。优先级按任务中断、误判结果和恢复成本评定，真实使用频率待验证。

## Knowledge

| ID  | Statement                                                                                                                                              | State    | Basis                                                                              | Depends on |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | -------- | ---------------------------------------------------------------------------------- | ---------- |
| G1  | 盘点工作台当前能力，找出缺口并用业内实践给出可验证的优先顺序。                                                                                         | Agreed   | 用户请求，2026-12-01。                                                             | -          |
| O1  | Chat 桌面侧栏已有统一标签、会话级顺序和开关状态，Project 等资源使用自己的共享工作台布局。                                                              | Verified | 2026-12-01 源码、ADR-0083/0214 与现有组件测试。                                    | -          |
| O2  | 面板集合先缩小再恢复后，当前选中、分屏及固定状态丢失，历史打开记录仍在。                                                                               | Verified | 2026-12-01 Node 探针调用实际 Zustand store。                                       | -          |
| O3  | 无页面标签时，桌面会话的 Browser 可选为副窗格，渲染器却返回空 DOM。                                                                                    | Verified | 2026-12-01 源码跟踪分屏菜单，Jest 用真实面板定义和渲染器、模拟布局与浏览器适配层。 | -          |
| O4  | Chat Dock 的选中标签没有关联 panel 的 `aria-controls`，改序只有拖放路径。                                                                              | Verified | 2026-12-01 Jest DOM 探针和 DockTabStrip 键盘、菜单分支。                           | -          |
| O5  | 任务概览的文件条目只列出前五项且为纯文本，统一按钮跳到 workspace。消息内的 Turn Changes 已能直达对应快照。                                             | Observed | 2026-12-01 `SessionResultsSection`、`TurnChangesCard`、`SnapshotReview`。          | -          |
| O6  | Web 正常预启动遇到 Host authoring kit ABI pin mismatch。用既有资产直接启动 Next 后，Chrome 加载 `/` 时出现 `gatewayLinkParts` 缺失 export 的编译错误。 | Verified | 2026-12-01 Playwright 日志、Chrome 错误页和 HTTP 500，均为同一本地工作树。         | -          |
| O7  | 历史 root、文件的明示请求可在消费、恢复或 Git 刷新后改到其他目标，详情异常态也可失去返回。                                                             | Verified | 2026-12-01，三套审阅定位探针共六项。                                               | -          |
| O8  | 评论草稿、分屏、固定与命令目录在资源或宿主变化时可出现异常。                                                                                           | Verified | 2026-12-01，七项布局与导航探针。                                                   | -          |
| O9  | 延迟创建的 Chromium 页面可留在旧任务并停在空白，等待关闭确认的 Live 文档可失去确认入口。                                                               | Verified | 2026-12-01，三个生命周期探针，合成运行时事件与 RPC。                               | -          |
| O10 | 成果聚合会抹掉部分成功，摘要计数按记录数，待处理入口从最新助手消息猜测目标。                                                                           | Verified | 2026-12-01，四项资源和待处理 Hook 探针。                                           | -          |
| Q1  | 用户在真实任务中最常因恢复、导航还是审阅入口中断，原生端与移动端影响有多大？                                                                           | Open     | 当前有组件和状态证据。真实设备、Host 转换及用户旅程尚待验证。                      | -          |

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                                                        |
| ------------ | ------ | ---------------------------------------------------------------------------------- |
| scale        | medium | Chat Dock 和四类资源宿主共享布局内核，有各自入口及能力。                           |
| technical    | medium | 标签、内容生命周期及持久化分别有状态所有者。                                       |
| coupling     | high   | 临时不可用、插件许可、浏览器页、Host 路由和审阅目标都经过共享工作台。              |
| requirement  | medium | Workspace 首要用途按任务恢复与审阅假设推进，使用频率未知。                         |
| verification | high   | 本地可测状态和组件行为，真正的 Host 变化、嵌入 Chromium 与手机仍需实测。           |
| risk         | medium | 状态丢失主要造成重找。审阅入口若在多仓或版本变化时定位错误，可能让人核验错误对象。 |

## Risks

| ID  | Risk (impact)                                                | Severity | Source                                          | Claim                                                                | Refuted by                                                  |
| --- | ------------------------------------------------------------ | -------- | ----------------------------------------------- | -------------------------------------------------------------------- | ----------------------------------------------------------- |
| R1  | 临时能力变化使用户放弃已安排的视图。                         | medium   | ADR-0083、ADR-0123、VS Code 布局                | 原意图与当前可用的投影能区分。                                       | 可用集合恢复后分屏、固定或主视图仍无法恢复。                |
| R2  | 允许选择的副窗格为空，用户无从继续。                         | medium   | ADR-0123、面板可用性与错误边界                  | 可选项能渲染内容、初始化入口或原因。                                 | 首次分屏 Browser 只见空内容。                               |
| R3  | 键盘和辅助技术无法完整操作或理解标签。                       | medium   | W3C Tabs Pattern、VS Code 键盘布局              | 标签与内容对应，主要标签动作可以从键盘执行。                         | 选中标签没有对应关系，移动必须用鼠标拖。                    |
| R4  | 审阅入口没有绑定任务成果的具体版本或文件。                   | medium   | OpenAI 的会话内审阅路径、Cognia 交付与 SCM 审计 | 从结果进入时能确定 run、Host、仓库、文件及快照，并回到任务继续审阅。 | 同名文件或不同轮次无法可靠定位，结果条目没有直接入口。      |
| R5  | 组件证据被误用为浏览器或原生端的完整验收。                   | medium   | 证据风险目录中的三端差异、正常 Web 启动实测     | 同一基线的兼容性结论有真实 shell 证据。                              | 浏览器未能启动 app，或 Host/移动轨迹缺失。                  |
| R6  | 审阅显示错误对象，或者工作区操作让评论草稿丢失。             | high     | ADR-0083、ADR-0214、反例评审                    | 明示目标在读取和界面恢复间一致，同文件操作保留草稿。                 | 打开次要 root 或 a.ts，却显示主 root/b.ts，或换选区丢草稿。 |
| R7  | 用户遇到无法完成的关闭确认、空白页、二级面板或无返回的详情。 | medium   | ADR-0123、ADR-0214、异常和并发反例              | 视图切换与运行时状态协同，加载失败有可用入口。                       | 隐藏待处理确认，异步时序留下无导航页，或状态切换丢导航。    |
| R8  | 主动导航和状态提示发生误导。                                 | medium   | 工作台用户指南、结果与目录状态反例              | 进行中请求、工具可用性与结果范围如实显示并可操作。                   | 导航返回成功但没切换，或读取一个失败结果使已知成果不可见。  |

## Verification obligations

| ID  | Risk           | Method                                                                            | Independence   | Evidence                                                                                                                                                                                 | Coverage                                                           | Status  |
| --- | -------------- | --------------------------------------------------------------------------------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | ------- |
| V1  | R1             | 调用真实 store，缩减并恢复 panel id 集合。                                        | tool           | `.cache/workbench-audit/layout-probe.ts` 确认 `plugin.panel / comments / true` 变成 `outline / null / false`，恢复集合后仍为后者。                                                       | 状态机；宿主何时实际发布临时集合待实测。                           | passed  |
| V2  | R2, R3         | 隔离组件探针记录空副窗、选中标签的 DOM。                                          | tool           | `.cache/workbench-audit/{split-browser,tab-semantics}.probe.test.tsx` 两项通过，分别断言空 DOM、缺少 `aria-controls`。                                                                   | 真实渲染器和标签组件，模拟后端；结果表记录的是现有缺陷。           | passed  |
| V3  | R1, R2, R3, R4 | 运行现有专项 Jest。                                                               | tool           | 两批共 15 套件 537 项通过。                                                                                                                                                              | 布局、标签、任务摘要、资源宿主目录、结果跳转与审阅。               | passed  |
| V4  | R4             | 跟踪任务结果、逐轮快照、工作区 Review 和交付引用。                                | self           | `SessionResultsSection` 的文件列表仅输出文本，`TurnChangesCard.view()` 会带 session、workspaceRoot、run、origin 与 relPath。                                                             | 当前源码路径，不包含真实 Host 的引用变更与移动审阅。               | passed  |
| V5  | R5             | Chromium 运行 `dock-tabs`、`dock-narrow-window`、`task-overview` 三个浏览器规格。 | real-env       | 正常 Playwright `webServer` 因 Host authoring kit ABI pin mismatch 退出。前端备用启动使用系统 Chrome，`/` 为 HTTP 500，错误为 `Export gatewayLinkParts doesn't exist in target module`。 | Chrome 加载到错误页，工作台操作用例未完成。                        | blocked |
| V6  | R5             | Tauri 与 Capacitor 验证 Host 重连、任务切换和审阅定位。                           | real-env       | 本轮未运行这两类原生环境。                                                                                                                                                               | 待可构建快照、配对 Host 与真实设备。                               | planned |
| V7  | R6, R7, R8     | 运行合成事件、状态与 UI 反例，重跑关联回归。                                      | tool           | 七套隔离 Jest 的 20 条探针通过。另有 11 套现有测试共 328 项通过。                                                                                                                        | A01–A13 的组件、Hook、模拟运行时与状态边界。                       | passed  |
| V8  | R7, R8         | 追踪宽窄投影、跨任务地址与布局回调。                                              | fresh-reviewer | 审查者与主会话分别核对 A14、A15 的生效路径和阈值。                                                                                                                                       | 源码及尺寸上界。真实设备和原生布局效果未测。                       | passed  |
| V9  | R7             | 在前端备用启动的 Chrome 用合成 Task overview 将 Sidechat 放到下方。               | real-env       | Wide 分隔条可见，Sidechat 显示 Preparing the resource conversation…。                                                                                                                    | Web 当前工作树，单个本地合成会话。等待分支的持续性由组件探针确认。 | passed  |

## Decisions

| ID  | Date       | Decision                                                                 | Action   | Based on        | Reversal trigger                                                 |
| --- | ---------- | ------------------------------------------------------------------------ | -------- | --------------- | ---------------------------------------------------------------- |
| D1  | 2026-12-01 | 以工作台可发现性、恢复和任务审阅为审计主线。                             | diagnose | G1, O1          | 用户指定了另一个命名为工作台的业务入口。                         |
| D2  | 2026-12-01 | 优先修复丢状态、空分屏和标签语义，再利用既有逐轮快照打通概览审阅。       | diagnose | O2, O3, O4, O5  | 可运行构建的工作流证据显示状态已保留，或审阅入口已绑定具体对象。 |
| D3  | 2026-12-01 | 优先处理审阅目标和评论草稿，再处理异步确认与导航。用户选择继续仓内复核。 | diagnose | O7, O8, O9, O10 | 可运行快照的回归反例证明目标与草稿已稳定保留。                   |

## Residual risks

| ID  | Residual                                                       | From       | Why still open                                  | Next action                                                       | Status |
| --- | -------------------------------------------------------------- | ---------- | ----------------------------------------------- | ----------------------------------------------------------------- | ------ |
| X1  | Web 的视觉、键盘和会话切换轨迹未完整验证。                     | V5         | 当前工作树的 ABI pin 及 Chat 缺失 export 阻断。 | 在可构建快照重跑三个浏览器规格，并加副窗和可访问性反例。          | open   |
| X2  | Tauri/Capacitor 的能力回归、原生 Chromium 和真实配对差异未知。 | V6         | 本轮未执行真实 shell 验收。                     | 在两个真实环境走 Host 断开/重连、切回原任务和审阅目标恢复。       | open   |
| X3  | 各缺口的使用频率与主流程的实际步骤成本未知。                   | M2         | 当前检查主要依赖源码、组件及隔离状态探针。      | 用同一真实任务测返回后重开的标签数、找回目标的步骤数、打断次数。  | open   |
| X4  | Live 文档确认、Chromium 慢启动与窄屏投影仍需原生验收。         | R7, V6, V8 | 当前探针使用合成 RPC 和事件，布局上界来自源码。 | 在原生受控临时账号中用合成文档及两个任务重走 A04、A05、A14、A15。 | open   |

## Outcome

| ID  | Signal                                                                 | How / when measured                                             | Result                                                           | Status  |
| --- | ---------------------------------------------------------------------- | --------------------------------------------------------------- | ---------------------------------------------------------------- | ------- |
| M1  | 每条优先问题可以追到代码或实验，每项建议有可辨别的验收条件。           | 本轮核对代码、探针和外部第一方出处。                            | 得到三个独立可复查的缺陷以及按任务审阅、恢复与发现性排序的建议。 | met     |
| M2  | 用户能从任务概览继续审阅指定变更，切换任务或 Host 恢复后能回到原视图。 | 后续用同一带多仓同名文件的任务，在 Web、Tauri、配对移动端走查。 | 待可运行版本和真实任务。                                         | pending |
| M3  | 对抗轮为目标一致性、草稿和故障时序补充独立可复查的反例。               | 分工只读审查、组件探针、现有回归与可运行的 Web 核对。           | 15 项发现，13 项有隔离复现，2 项源码确认。                       | met     |

## 当前能力

| 场景             | 已有能力                                                                                                                        |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Chat             | 任务摘要、待处理条目、来源与上下文、侧边对话、工作区、Git、产物、网页及云文档。桌面宽屏侧栏使用统一标签条，移动投影使用 Sheet。 |
| Project          | 文件树和搜索、资源聊天、评论、属性、outline、problems、Git 与 proposal review。                                                 |
| Canvas、Artifact | 文档/产物预览、AI、评论、版本历史与提案审阅，按宿主提供编辑、运行或导出。                                                       |
| Workflow         | 聊天、节点检查、问题、运行记录、模板、设置及变更记录。                                                                          |
| 共享底座         | 宽窄模式、专注模式、纵向双窗、分隔条键盘控制、面板状态保留策略、插件能力和权限过滤。                                            |

当前能力可从[会话面板定义](../../components/artifacts/chat-dock-panels.tsx#L835)、[Project](../../components/editor/project/project-context-workbench.tsx#L265)、[Canvas](../../components/canvas/canvas-side-panels.tsx#L149)、[Artifact](../../components/artifacts/artifact-dock.tsx#L501)及[Workflow](../../components/workflow/editor/right-sidebar/index.tsx#L386)追到运行时装配。

## 已复现的问题

| ID  | 优先级 | 用户影响及证据                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F1  | P1     | **能力恢复后回不到原工作台。** 实际 store 中，从已固定的插件面板加评论副窗开始，模拟面板暂时撤下再回来，最终仍停留在 fallback，固定和副窗消失。布局回退是合理的当下投影，风险来自把它写成原布局。在真实环境触发该变化的频率待测。[状态协调](../../stores/context-workbench/context-workbench-store.ts#L438)                                                                                                                                     |
| F2  | P2     | **初次把 Browser 放入下方分屏会看到空窗。** Split 候选包含 Browser；空页面只在 Browser 是主面板时初始化。组件探针证实副窗没有内容，也没有新页面条目。[候选条件](../../components/context-workbench/context-workbench.tsx#L1179) · [浏览器渲染](../../components/artifacts/chat-dock-panels.tsx#L263)                                                                                                                                            |
| F3  | P2     | **桌面会话标签无法表达内容对应关系，也无法键盘改序。** Arrow、Home、End、Delete 的代码和测试已存在，选中 tab 缺 `aria-controls`，普通 `tabpanel` 无对应标签命名。可见的改序逻辑在拖放回调，键盘和菜单没有位置移动动作。实际读屏器效果待验。[标签](../../components/artifacts/dock-tab-strip.tsx#L587) · [键盘](../../components/artifacts/dock-tab-strip.tsx#L458) · [内容容器](../../components/context-workbench/context-workbench.tsx#L2554) |

## 功能缺口与业内对照

| 优先级 | 任务与当前边界                                                                                                                                                                                                        | 同行做法及 Cognia 可落地范围                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| P1     | **从任务结果继续审阅。** 概览已聚合产物、文件和链接，文件仅列名和通用工作区入口。对话内逐轮变更已能打开指定 diff，快照详情当前提供只读浏览。                                                                          | Codex Remote 从完成轮次进入逐文件 diff，可选行评论并把反馈送回该会话。Cognia 可复用已有逐轮审阅跳转，从结果条目携带会话、run、Host、仓库、路径和可用版本引用。测试或审批凭据可链接已有记录，并提供从指定 diff 发回当前任务的入口。验收用不同轮次或不同仓库的同名文件，要求定位始终准确。[概览文件列表](../../components/context-workbench/session-results-section.tsx#L70) · [逐轮跳转](../../components/chat/turn-changes-card.tsx#L184) · [Codex Remote](https://developers.openai.com/blog/mastering-codex-remote-for-engineering#5-review-code-without-leaving-the-conversation) |
| P2     | **恢复误关标签。** 标签按任务记忆，网页也能从最近访问按 URL 重新打开。关闭网页时移除页描述和顺序，Chat Dock 没有任务级撤销关闭入口。                                                                                  | Chrome 可按关闭顺序恢复最近关闭页。先在当前任务恢复标签类型、位置、文档/网页引用和引擎偏好，恢复时重新检查可用性。验收包括误关任意一种标签、最后一个标签和连续关闭；恢复的页面不依赖保留原运行进程。[关闭路径](../../stores/artifact/dock-tabs-store.ts#L387) · [Chrome 快捷键](https://support.google.com/chrome/answer/157179?hl=en)                                                                                                                                                                                                                                               |
| P2     | **在点击前看出工具能否使用。** 新标签页突出工作区、Sidechat、任务概览，其余从 More Tools 和搜索进入。部分工具按运行环境消失，工作区则会打开说明文字，缺直接恢复动作。桌面会话外置标签条也没有资源面板自带的固定入口。 | VS Code 让 View 命令统一可查，并支持键盘移动、恢复位置。Cognia 可在现有命令面板呈现常用工具的可用性、理由及连接 Host/配置项目等适用动作，保留插件既有权限过滤。把“固定当前视图”放回外置标签头。验收覆盖无项目、Host 离线、正常可用三态。[新标签工具](../../components/artifacts/dock-new-tab-page.tsx#L277) · [不可用提示](../../components/context-workbench/context-capability-unavailable.tsx#L5) · [外置标签头](../../components/context-workbench/context-workbench.tsx#L1782) · [VS Code 自定义布局](https://code.visualstudio.com/docs/configure/custom-layout)               |
| P3     | **保存并复用一组工作布局。** 现有布局个性化可隐藏、排序、重置，按任务保留布局。基础记忆设有 30 天与 200 项截断。                                                                                                      | IntelliJ IDEA 可保存、命名、切换并重置工具窗布局。Cognia 可先给频繁任务试验命名布局，如审阅、研究、调试。保存工具与位置，打开资源时再按当前任务和端能力解析。验收看应用模板能否保留现有打开内容及恢复默认是否明确。[布局策略](../../stores/context-workbench/context-workbench-store.ts#L138) · [IntelliJ IDEA 布局](https://www.jetbrains.com/help/idea/tool-window-layouts.html)                                                                                                                                                                                                   |

标签的键盘顺序和与内容的双向命名可直接按 [W3C Tabs Pattern](https://www.w3.org/WAI/ARIA/apg/patterns/tabs/) 验收。分屏同时显示两块内容时沿用项目已采用的 `group` / `region` 语义原则，使外置标签与实际显示状态一致。对身份、PR 版本和结算一致性的已有结论可参见 [Issue / Project 审计](2026-12-01-issue-project-product-gap-audit.md) 和 [Source Control 审计](2026-11-16-source-control-gap-audit.md)。

## 建议验收顺序

1. **先稳住布局与入口。** 模拟面板暂时离线后回来、撤销权限时无法激活、未打开网页时选择分屏，以及键盘改序、关闭和合理的焦点交接。区分可恢复的用户布局意图与当前允许的渲染投影。
2. **再缩短审阅路径。** 用一个产生多轮、多仓改动的任务，从概览点目标文件，核对会话、仓库、路径、run 及快照，在 diff 中添加反馈，回到相同任务继续审阅。刷新与重连时能恢复明确目标，找不到快照时给出理由和下一步。
3. **最后扩展工作台定制。** 上线任务内标签恢复后，观察恢复耗时与重开次数。根据真实使用频率决定是否加入命名布局和更灵活的窗格摆放。

## 执行记录

- 现有回归以 `pnpm test --runInBand --runTestsByPath` 运行。首批 8 套件、403 项通过，覆盖 Dock 标签和容器、会话概览和摘要、两套布局 store。补充 7 套件、134 项通过，覆盖 Project、Canvas、Workflow、工作区和快照 Review、Turn Changes、新标签页。首批部分测试输出 React `act(...)` 警告。
- `.cache/workbench-audit/layout-probe.ts` 用 `pnpm exec esbuild` 打包后运行。`.cache/workbench-audit/` 中两项 Jest 探针以独立配置运行，输出均通过。三个探针检测当前缺陷，验收修复时应把断言翻转成预期行为。
- 常规 Playwright 在预启动退出。前端备用运行最先遇到当前 Playwright 的 bundled Chromium 不存在，改用已安装的系统 Chrome。随后的六项用例在挂载或账户 fixture 初始化阶段报错，停止时一项进行中，其余四项未运行。HTTP 探针返回 500，agent-browser 查看了错误页。Tauri、Capacitor、读屏器和真实已配对 Host 没有本轮运行证据。

## 对抗性审查

第二轮请求「做一次对抗性审查，发现更多的问题」。本轮基线从 `688c0bdb478e` 到 `5dca542a4e4d`，期间两个提交未改动下列专项受审路径。仍有并行的未提交改动，结论以读取并运行的本地源码为准。三位只读审查者分别追踪审阅目标、网页与文档生命周期、布局与导航。复核的问题是明示的导航是否指向同一对象，临时不可用是否可恢复，以及已有内容和草稿是否安全渡过状态切换。

### 新增问题

| ID  | 优先级 | 现象与反例                                                                                                                                                                                                                                                                               | 证据                                                                                                                                                                                                                                                                                                                                              |
| --- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A01 | P1     | **历史 diff 切回了当前工作区。** 点击多仓任务中次要 root 的历史改动，Dock 正确接到并消费原 root、run、文件。随后恢复逻辑要求原 root 等于当前执行 root，直接把界面切回主 root 的文件编辑器。即使 Git 已正确绑定次要 root，仍能复现。                                                      | 组件探针。[目标核对](../../components/artifacts/workspace-mode/dock-workspace.tsx#L107) · [消费请求](../../components/artifacts/workspace-mode/dock-workspace.tsx#L478)                                                                                                                                                                           |
| A02 | P1     | **指向指定文件的审阅会悄悄显示别的文件。** 窄屏恢复已保存的 `a.ts` 审阅时，若全局 Git 选中了 `b.ts`，详情直接显示 `b.ts`。已定位的工作树文件因外部状态变化消失时，界面会按原索引选择邻项。历史快照缺少请求文件、但含其他文件时，桌面显示第一项，窄屏返回普通列表。                       | 三组条件均有组件探针。外部状态变化用合成 Git 列表触发。[恢复选择](../../components/artifacts/workspace-mode/dock-workspace.tsx#L425) · [工作树选中项](../../components/artifacts/workspace-mode/workspace-review.tsx#L196) · [快照选中项](../../components/artifacts/workspace-mode/snapshot-review.tsx#L127)                                     |
| A03 | P1     | **同一文件重新选中文本会清空未提交评论。** Project 的 Comments 中输入草稿，再在同文件选另一段。选区变化重建面板 renderer，React 卸载旧评论器，草稿随组件状态消失。Canvas 有相似的 renderer 依赖，实际草稿行为待另测。                                                                    | 实际 Project 面板与评论输入组件探针。[选区与 renderer](../../components/editor/project/project-context-workbench.tsx#L424) · [草稿状态](../../components/context-workbench/context-comments-panel.tsx#L156)                                                                                                                                       |
| A04 | P2     | **云文档关闭时，未保存确认可能被隐藏。** Live 文档存在 `beforeunload` 时点标签上的关闭。关闭文档逻辑尝试激活原页显示确认，标签条却先换到邻页，或在最后一个标签时收起 Dock。文档仍在，用户没看到确认。                                                                                    | 组件加文档运行时的合成确认事件，分别验证唯一标签和有邻标签两种场景。[标签关闭](../../components/artifacts/dock-tab-strip.tsx#L419) · [云文档关闭](../../lib/artifacts/dock-documents.ts#L399)                                                                                                                                                     |
| A05 | P2     | **Chromium 慢启动时，切走再返回会复用空白页。** 会话 A 的页创建未完成时切到 B，清理只能看到已出现的页面。旧创建随后把 `about:blank` 关联到 A，原挂载已结束，重新挂载又判定已有页。地址保留，打开时显示已就绪但无导航或关闭请求。                                                         | 真实 Hook、页管理及任务生命周期，用延迟 RPC stub 复现。[页初始化](../../hooks/browser/use-shared-local-browser.ts#L130) · [创建](../../lib/browser/shared-local-browser.ts#L342) · [任务切换](../../lib/artifacts/dock-pages.ts#L349)                                                                                                             |
| A06 | P2     | **手机快照详情报错时缺少返回。** 在堆叠布局点开不可预览的二进制文件后，列表与审阅范围控件隐藏。返回按钮只由正常 diff 渲染，失败态无法在面板内回到文件列表。                                                                                                                              | 二进制分支有组件探针。读取失败分支经源码核对有相同缺口。[返回按钮](../../components/artifacts/workspace-mode/snapshot-review.tsx#L194) · [详情分支](../../components/artifacts/workspace-mode/snapshot-review.tsx#L341)                                                                                                                           |
| A07 | P2     | **首次把 AI 放下方会一直转圈。** 同一资源从未初始化过内嵌会话时，以普通面板为主窗、AI 或 Sidechat 为副窗。渲染要求会话存在，但初始化只检查主窗的需求。把下方 AI 提到主窗后才开始准备。                                                                                                   | 共享组件探针与本机 Chrome 合成任务。与上一轮 Browser 副窗问题使用不同初始化条件。[会话入口](../../components/context-workbench/context-workbench.tsx#L1196) · [渲染门槛](../../components/context-workbench/context-workbench.tsx#L2512)                                                                                                          |
| A08 | P2     | **专注模式的退出方式改变了布局。** 已分屏时进入 Focus，按 Escape 会强制回窄模式并清除副窗，显式退出 Focus 会保留副窗。桌面 Chat Dock 在 Focus 下重选当前标签也会退出，单标签时按方向键即可触发。                                                                                         | 分屏退出与外置标签重选均有组件探针。[Escape](../../components/context-workbench/context-workbench.tsx#L996) · [显式退出](../../components/context-workbench/context-workbench.tsx#L1677) · [外置标签](../../components/artifacts/dock-tab-strip.tsx#L390)                                                                                         |
| A09 | P2     | **编辑后，命令面板可能找不到仍可见的工具。** 同一个 scope 的资源对象在版本或选区变化时被替换，Host 注册先被清掉再建立。面板 ID 没变时发布 effect 不重跑，快捷切换和命令面板读到空目录。                                                                                                  | 同 scope 变更组件探针，核对 Project、Canvas 的资源构造方式。[Host 注册](../../components/context-workbench/context-workbench.tsx#L904) · [发布目录](../../components/context-workbench/context-workbench.tsx#L1208)                                                                                                                               |
| A10 | P2     | **固定面板会吞掉用户主动的快捷导航。** 固定 Comments 后，用 Quick Switch 或 activity 快捷键切 AI。共享入口调用自动 reveal 逻辑并报告成功，AI 只进入 pending，用户仍在 Comments。直接点标签则会切换。                                                                                     | 实际入口与 store 探针。[快捷导航路由](../../lib/context-workbench/active-context.ts#L220) · [固定交互约定](../content/docs/zh/ui/context-workbench.mdx#导航与布局)                                                                                                                                                                                |
| A11 | P2     | **一个工作区读取失败会遮住已经读到的成果，文件数也容易误读。** 两个工作区只有一个读取失败，`Promise.all` 使已成功的 `result.ts` 消失，摘要计数可能归零。另一个反例中，同一文件由两轮修改被计为两个文件，行数是逐轮相加。结果区可以保留历史记录，摘要应明确显示的是文件数还是变更记录数。 | 两个 Hook 探针。后端确以 task、run、path 保存不同轮次。[结果聚合](../../hooks/chat/use-session-resource-changes.ts#L114) · [计数](../../hooks/chat/use-session-resource-changes.ts#L56) · [后端主键](../../crates/cognia-task-workspace/src/store.rs#L91)                                                                                         |
| A12 | P2     | **“等你处理”可跳到无关消息，或收起后没有动作。** 待处理项保留 request ID，跳转却取最后一条助手消息。只有用户消息的首轮请求没有跳转目标，另有更新时可定位到无关消息。摘要在没有目标或跳转返回 false 时仍执行收起。                                                                        | 两个 Hook 反例，卡片点击分支源码确认。已有独立审批和提问 UI，问题在摘要快捷入口。[跳转目标](../../hooks/chat/use-session-needs-you.ts#L74) · [卡片动作](../../components/context-workbench/session-summary-card/session-summary-card.tsx#L125)                                                                                                    |
| A13 | P2     | **Workflow 节点的 Last Run 入口会消耗请求却不打开对应运行。** 折叠右栏时点击已执行节点的 Last Run，右栏仍关闭。手动展开后 Runs 只收到工作流 ID，没有请求中的 step ID。                                                                                                                   | 实际 RightSidebar、模拟 Runs 内容，验证未请求展开及 props 中没有 step。[节点入口](../../components/workflow/editor/nodes/workflow-node.tsx#L712) · [消费请求](../../components/workflow/editor/right-sidebar/index.tsx#L340) · [Runs props](../../components/workflow/editor/right-sidebar/index.tsx#L212)                                        |
| A14 | P2     | **窄窗浏览器无法接续同任务的网页。** 宽屏标签存储与窄屏单页各走不同导航。窄屏消费暂存地址后仅在组件中保存，切走任务时全局请求被清理。由宽变窄也不读取宽屏任务页描述，重新变宽后仍可从原标签打开。                                                                                        | 源码确认路线，真实移动端和跨断点行为待跑。[宽窄分流](../../components/artifacts/artifact-dock.tsx#L604) · [地址队列](../../components/artifacts/artifact-workspace-dock.tsx#L453) · [切任务清理](../../components/providers/initializers/session-focus-initializer.tsx#L50)                                                                       |
| A15 | P2     | **Canvas 与 Workflow 的 Wide 没有调用宿主扩宽。** 共享 Workbench 关闭自管宽度，两个宿主没传宽度回调。Canvas 桌面侧栏最多 28%，在 1440px 窗口上界约 403px，低于分屏要求的 480px。可用 Focus 绕过，Workflow 可以手动拖宽。                                                                 | 源码与宽度上界计算。未用原生 shell 测实际窗口布局。[Canvas 接线](../../components/canvas/canvas-side-panels.tsx#L393) · [Canvas 上限](../../components/canvas/canvas-shell.tsx#L45) · [Workflow 接线](../../components/workflow/editor/right-sidebar/index.tsx#L530) · [分屏阈值](../../stores/context-workbench/context-workbench-store.ts#L153) |

### 修复顺序与验收

1. **先修审阅目标和草稿。** 让请求以任务、Host、仓库、run、文件和版本定位，并贯穿消费与恢复。目标消失时明确提示用户，保留返回和重新选择。给评论 renderer 稳定身份，用同文件换选区、切分屏、切回原面板验证正文和锚点。可先验证 A01–A03。
2. **再修异步生命周期与异常返回。** Live 文档确认结束后才切邻标签或收起。延迟创建的 Chromium 页要么导航完成，要么释放并可重新打开。用两个任务、慢创建、最后一个标签、取消关闭及不可预览文件复核 A04–A07 和 A14。
3. **最后收敛导航和摘要。** Escape、显式退出和重选应走相容的视图状态。区分用户主动导航与自动 reveal，资源更新时保留搜索目录和当前目标。任务摘要保留部分结果，区分变更记录和文件，待处理入口绑定请求或显示可操作的回退。验证 A08–A13 和 A15。

### 本轮验证记录

- 七套运行在 `.cache/workbench-audit/jest.config.ts` 下，共 **20 项**探针记录当前缺陷。`dock-review-target`、`snapshot-review-target` 和 `workspace-review-target` 共 6 项，`dock-lifecycle` 3 项，`layout-interactions` 7 项，`needs-you-adversarial` 和 `resource-results-adversarial` 各 2 项。探针使用合成任务、Git 状态、资源列表与 Chromium 事件。
- `pnpm test --runInBand --silent --runTestsByPath` 运行 11 套现有专项回归，共 **328 项通过**。范围覆盖 Workbench、Project、Workflow、Dock 标签、工作区和快照审阅、文档浏览器、任务成果及待处理摘要。
- 常规 Playwright 仍在 Host authoring-kit ABI pin 处退出。前端备用服务已能通过 HTTP 200 打开界面。11 个既有 Web 用例的备用批次在首项经 reload 落回本地账户创建页，未进入相应断言。另用隔离 Chrome 页面和合成任务直接打开宽工作台，将 Sidechat 放到 Task overview 下方，观察到下方仍停在「Preparing the resource conversation…」。该 Web 结果和组件探针共同支持 A07。脚本在再次打开布局菜单时超时，A08 的 Escape 行为按组件证据记录。真实桌面、配对 Host、移动设备与文档服务仍待验收。
