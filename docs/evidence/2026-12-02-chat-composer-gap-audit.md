# Cognia 聊天输入框缺口与行业实践

- Status: verifying
- Lane: standard
- Created: 2026-12-02
- Updated: 2026-12-02
- Related: [模型选择与切换审计](2026-12-01-model-selection-switching-audit.md) · [外部 Agent 与 SDK 审计](2026-12-01-external-agent-sdk-support-audit.md)

## Original request

> 帮我分析一下现在输入框的缺口，看看差什么功能，或者存在什么问题，并且对照业内的优秀实践
>
> 做一次对抗性审查，发现更多的问题

## Knowledge

| ID  | Statement                                                                                                        | State    | Basis                                                                                                                                                           | Depends on |
| --- | ---------------------------------------------------------------------------------------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| G1  | 给出聊天输入框的现状、可追溯缺陷、功能缺口、业内对照及优先级。                                                   | Agreed   | 用户请求，2026-12-02。                                                                                                                                          | -          |
| C1  | 当前任务为审计。范围为主聊天 Composer 与移动端配对远程详情 Composer；原生、Host 和真实模型的结论随验证范围标明。 | Observed | 用户请求、运行入口、2026-12-02。                                                                                                                                | -          |
| O1  | 主聊天欢迎页和会话使用同一个 Composer，移动远程会话详情有专用入口。                                              | Verified | [主入口](../../components/chat/chat-view.tsx#L998) · [移动远程入口](../../components/mobile/remote-sessions/remote-session-detail.tsx#L343)，2026-12-02。       | -          |
| H1  | 草稿的可见文本和其余内容分开保存，在长粘贴恢复后确实丢失正文。                                                   | Verified | 2026-12-02，Jest/jsdom 两次挂载、fake-indexeddb 写入和发送回调捕获，见 F01。                                                                                    | O1         |
| H2  | 主聊天在活跃回合自动选择实时 steer 或队列，单条发送前缺少对应选项。                                              | Verified | 2026-12-02，源码查证了 [输入框跟进按钮](../../components/chat/composer/composer-box.tsx#L857) 和 [跟进路由](../../hooks/chat/agent-chat-send.ts#L849)，见 F05。 | O1         |
| O2  | 主输入框拒发碰上新稿时会失去旧稿，移动远程详情可覆盖新输入并静默丢弃缺字节附件。                                 | Verified | 2026-12-02，隔离探针 F02–F04。                                                                                                                                  | O1         |
| O3  | 远程活跃回合的 Enter 可发送但无发送按钮，分屏的历史上下文用量读取活跃会话，屏幕阅读器缺少补全活动项的 DOM 关系。 | Verified | 2026-12-02，隔离探针 F06、F07、F09。                                                                                                                            | O1         |
| O4  | 旧操作能在新会话、新分区或新草稿实例生效，且同名文件在 Host 投影和引用重绑中会误配。                             | Verified | 2026-12-02，17 项隔离断言与独立 reviewer 对抗探针，见 F12–F24。                                                                                                 | O1         |
| O5  | 批量提交缺少逐项结果，局部动作失败可能清空草稿，重试也可重复早前成功的动作。                                     | Verified | 2026-12-02，受控拒绝和重试，见 F26–F27。                                                                                                                        | O1         |

## Problem frame

沿着「编辑 → 暂存 → 恢复 → 提交 → 运行中跟进」检查三件事：草稿和附件能否保全，按钮是否能表达用户真正的发送意图，用户能否在发送前理解本轮会带什么。以保存、发送、辅助操作的可观察结果为证据，并用官方产品资料对照。固定起点为 `ada34cfab67f220e0c2ab06729e7da4b3c670fbb`，共享工作树有并发改动。

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                                            |
| ------------ | ------ | ---------------------------------------------------------------------- |
| scale        | medium | 主 Composer、移动远程输入框、草稿库、发送和跟进链路。                  |
| technical    | medium | 输入文本和结构化引用分开保存，发送可能乐观清空，跟进由运行时分流。     |
| coupling     | high   | 本地草稿、Host 镜像、队列、附件额度和模型能力交叉。                    |
| requirement  | low    | 用户要求发现与比较，审计层级按影响与证据安排。                         |
| verification | high   | jsdom 可以模拟草稿和发送结果，原生输入法、读屏和配对 Host 需真实环境。 |
| risk         | high   | 缺陷可造成原稿丢失、当前任务被意外改写或发送内容与用户预期不符。       |

## Risks

| ID  | Risk (impact)                                                            | Severity | Source                                                                                                                                                | Claim                                                  | Refuted by                                                       |
| --- | ------------------------------------------------------------------------ | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | ---------------------------------------------------------------- |
| R1  | 切换、重载或发送被拒时丢草稿。                                           | high     | 仓库风险目录的并发与恢复；已有草稿测试。                                                                                                              | 用户能恢复草稿正文和构成正文的引用，拒发后同样可恢复。 | 已保存草稿缺原始正文，或拒发与新输入并发时旧稿无法恢复。         |
| R2  | 用户只想在当前轮后追加，却改写正在运行的任务，或在触摸界面缺少发信入口。 | high     | [ADR-0188](../content/docs/en/adr/0188-a-routed-turn-spends-only-what-its-ledger-reserved.md) · VS Code 官方聊天文档。                                | 发送前可知并选择意图，运行中有可发现的跟进入口。       | 同一个动作自动选择不同语义，或没有对应的按钮。                   |
| R3  | 草稿跨设备或进入模型后与界面表达不同，分屏可能读到另一个会话的状态。     | high     | 草稿投影和附件、模型选择既有审计。                                                                                                                    | 用户知道当前草稿所带的本轮材料和缺失项。               | 投影丢失语义，或非活跃面板显示了活跃会话的历史用量。             |
| R4  | 当前选项未通过键盘和辅助技术一致传达。                                   | medium   | W3C APG 的焦点与选中项模式；仓库跨壳风险目录。                                                                                                        | 移动视觉高亮时，辅助技术能感知当前项。                 | DOM 焦点留在输入框且无活动项关系或等效通知。                     |
| R5  | 上一次动作的迟到结果污染当前发送、草稿或会话。                           | high     | 仓库风险目录的并发失序；[主发送](../../components/chat/composer/composer-submit.ts#L376) 与 [Host 快照](../../lib/sync/host-state-service.ts#L1453)。 | 草稿恢复、附件放入与提交都按原始会话及操作版本结算。   | 异步结果被写进另一会话、覆盖较新编辑，或让旧文件重现。           |
| R6  | 已执行操作因部分失败而重做，或被拒绝的操作清掉输入。                     | high     | [命令运行契约](../../lib/slash-commands/run-segments.ts#L31) 与 [主发送](../../components/chat/composer/composer-submit.ts#L633)。                    | 提交结果能区分已执行、已投递和仍可重试的输入。         | 普通失败恢复后重试触发成功过的动作，或返回成功同时吞掉失败动作。 |

## Verification obligations

| ID  | Risk           | Method                                                         | Independence   | Evidence                                                            | Coverage                                                                                   | Status  |
| --- | -------------- | -------------------------------------------------------------- | -------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------- |
| V1  | R1, R2, R3, R4 | 用 Jest/jsdom 验证核心异常。                                   | tool           | 7 项隔离探针复现观察，见核验记录。                                  | Composer、真实草稿模块与合成 IndexedDB、受控远程读取或发送回调、DOM、分屏 store 及 scope。 | passed  |
| V2  | R2, R3, R4     | 沿正常入口核对 JSX、状态和发送链路，逐条核对官方同行资料。     | self           | F05、F08–F11 与行业实践对照有代码和官方链接。                       | 源码可达性与官方文档承诺。                                                                 | passed  |
| V3  | R2, R4         | 启动仓库 Playwright 的 Chromium Composer 相关用例。            | tool           | 列出 3 用例，标准启动因 Host authoring kit ABI pin mismatch 退出。  | 当前工作树的标准浏览器入口。                                                               | blocked |
| V4  | R2, R3, R4     | 真机输入法、读屏以及真 Host 交付检查。                         | real-env       | 当前审计没有真实配对 Host、原生设备或读屏结果。                     | Tauri、Capacitor、系统读屏与配对 Host。                                                    | blocked |
| V5  | R1, R2, R4     | 运行现有 Composer 范围的单测。                                 | tool           | 现有套件 298 通过、2 失败，命令和失败摘要见核验记录。               | 主、远程 Composer，补全，附件，输入行为与草稿。                                            | failed  |
| V6  | R2, R4         | 直接在 Chromium 验证桌面和窄窗口能打开主 Composer 的能力菜单。 | tool           | 独立 smoke 在 1280 px 与 480 px 均通过。                            | 本地 Next.js 开发实例，验证菜单可达和 Plan mode / Web search 行。                          | passed  |
| V7  | R1, R3, R5, R6 | 用隔离探针注入慢读取、会话切换、投递失败和同元数据附件。       | tool           | 9 个临时 Jest 套件，17 项观察断言通过。                             | jsdom、合成 IndexedDB、注入的 Host 快照和受控回调。                                        | passed  |
| V8  | R2, R5, R6     | 两个独立新上下文 reviewer 对抗检查，并沿实际入口交叉核对。     | fresh-reviewer | 草稿及附件 reviewer 各提供源码与控制实验，关联原有套件 160 项通过。 | 本地和受控运行边界，详见对抗审查。                                                         | passed  |

## Decisions

| ID  | Date       | Decision                                                         | Action   | Based on           | Reversal trigger                           |
| --- | ---------- | ---------------------------------------------------------------- | -------- | ------------------ | ------------------------------------------ |
| D1  | 2026-12-02 | 追踪主聊天及移动远程会话的用户路径，并验证会改变修复顺序的缺陷。 | diagnose | G1, C1, O1         | 用户指明其他输入面，或证据显示入口已替换。 |
| D2  | 2026-12-02 | 将草稿保全和发送意图放在首批，将本轮上下文预览放在后续。         | diagnose | G1, H1, H2, O2, O3 | 用户实际任务统计或真机结果改变影响排序。   |
| D3  | 2026-12-02 | 按用户追加请求重开验证，先挑战草稿、提交和会话三者的所有权边界。 | diagnose | G1, O1, O2         | 更广运行点或不同能力面需要单独审计。       |

## Residual risks

| ID  | Residual                                         | From   | Why still open                                                                      | Next action                                                          | Status |
| --- | ------------------------------------------------ | ------ | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------- | ------ |
| X1  | 现有 Composer 套件的两条 memory toast 断言失败。 | V5     | 用例期待 i18n key，当前回调发出英文错误文案。                                       | 对照测试的翻译 mock 与实际边界，恢复绿灯后将关键缺陷追加为回归用例。 | open   |
| X2  | 标准 Chromium 用例未进入 Composer。              | V3     | predev 的 Host authoring kit ABI pin 校验失败，开发实例的原 spec 停在本地账户启动。 | 用匹配当前 Host 的 authoring kit 重跑，并验证账户引导。              | open   |
| X3  | 原生键盘、系统读屏与 Host 尚待验证。             | V4     | jsdom 和本地 Chromium 只能测 DOM 和 Web 交互。                                      | 在真实 iOS 和 Android 软键盘、VoiceOver/NVDA 及配对 Host 上验收。    | open   |
| X4  | 新发现的真实窗口和 Host 设备行为仍待验证。       | V7, V8 | 当前在受控输入和本地投影复现。                                                      | 在 Windows/macOS 分屏、Capacitor 和配对 Host 用合成附件验收。        | open   |

## Outcome

| ID  | Signal                                             | How / when measured                              | Result                                                                          | Status |
| --- | -------------------------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------- | ------ |
| M1  | 用户获得足以排序修复的审计和同行对照。             | 检查缺陷复现、源码证据、官方对照和后续验收覆盖。 | 本文记录 11 项发现、7 项隔离复现、三个产品及 W3C 对照与分阶段验收。             | met    |
| M2  | 对抗审查能给出此前未列的实际反例，并调整修复顺序。 | 对照第一轮 11 项，检查独立发现、源码及复现。     | 追加 23 项，其中 16 项 P1；分区写入、移动发送、同名附件和批次重试改变首批范围。 | met    |

## 现有能力

- 主聊天已经有会话草稿、发送失败恢复、发送键设置、历史召回、附件及模型视图、OCR、图片与视频能力提示、`@` 引用、`/` 命令、模板参数、智能补全和跟进建议。输入框上还可看到运行状态及队列，排队项支持编辑、移除和拖动或键盘排序。 [输入设置](../../components/chat/composer.tsx#L455) · [引用预览](../../components/chat/composer.tsx#L1262) · [附件模型视图](../../components/chat/composer/attachment-preview.tsx#L355) · [提示](../../components/chat/composer.tsx#L1128) · [队列管理](../../components/chat/run-panel.tsx#L232)
- 原生主聊天使用同一 Composer，移动端的 `+` 菜单有专用采集入口。配对远程详情有另一个输入框，支持 Host 能力协商、按文件上传进度和上传标识恢复。恢复与发送行为应在两个入口各自验收。 [原生分支](../../components/chat/composer.tsx#L419) · [移动菜单](../../components/mobile/chat/composer-plus-menu.tsx) · [远程附件协商](../../components/mobile/remote-sessions/remote-session-composer.tsx#L142) · [远程提交](../../components/mobile/remote-sessions/remote-session-composer.tsx#L369)
- 主 Composer 已提供上下文使用量、用量细分及压缩入口，也已提供单个附件的提取状态和 token 数。新增价值在于把发送前可判断的信息补到这些现有入口。 [会话用量](../../components/chat/context-usage-indicator.tsx#L201) · [附件提取状态](../../components/chat/composer/attachment-preview.tsx#L704)

## 问题与缺口

P1 用于可能丢失输入、改变运行中任务意图或阻断主要操作的问题。P2 用于信息不足、跨设备语义差异及后续编辑体验。优先级基于影响与代码路径，缺少用户发生频率的数据。

| ID  | 优先级 | 发现及影响                                                                                                                                                                                                                                                                                                                           | 证据                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| --- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F01 | P1     | **大段粘贴恢复后只剩占位符，仍可发出。** 主输入框在 5 行及以上或至少 800 字符时默认折叠。完整正文仅存于组件状态，草稿只写可见占位符。切换会话时正文状态被清掉。恢复会提示重贴，但发送只展开仍有映射的项，缺失的占位符保留为字面文本。                                                                                                | 隔离探针从 UI 粘贴并等 Dexie 写入，重载后回调收到占位符。 [折叠阈值与展开](../../lib/paste-collapse/index.ts#L43) · [回收正文](../../components/chat/composer/hooks/use-composer-draft-lifecycle.ts#L151) · [草稿写入](../../components/chat/composer/hooks/use-composer-draft-lifecycle.ts#L425) · [提示](../../components/chat/composer/composer-pasted-chips.tsx#L67) · [发送](../../components/chat/composer/composer-submit.ts#L707) |
| F02 | P1     | **旧请求被拒、新稿已经输入时，旧稿失去恢复入口。** 主 Composer 先清空文本，再等发信结果。普通拒发且已有新文本时，恢复分支提前返回。受控回调尚未入 transcript 即拒绝，重载后只剩新稿。附件在此阶段仍可能留在暂存区。                                                                                                                  | 隔离探针。 [乐观清空](../../components/chat/composer/composer-submit.ts#L402) · [恢复条件](../../components/chat/composer/composer-submit.ts#L450)                                                                                                                                                                                                                                                                                        |
| F03 | P1     | **移动远程详情的旧稿覆盖正在输入的新内容。** 打开有草稿的会话，读取尚未结束时可以输入，新文本会在异步结果到达时被 `setDraft(row.text)` 替换。主 Composer 已有保护当下输入的对应逻辑。                                                                                                                                                | 隔离探针。 [远程恢复](../../components/mobile/remote-sessions/remote-session-composer.tsx#L173) · [远程输入](../../components/mobile/remote-sessions/remote-session-composer.tsx#L488) · [主输入保护](../../components/chat/composer/hooks/use-composer-draft-lifecycle.ts#L165)                                                                                                                                                          |
| F04 | P1     | **移动远程恢复会静默略过缺字节的附件。** 模拟已剥离二进制的草稿行，文件名没有提示，文字可以带着空附件列表发出。主 Composer 已能保留重选提示。                                                                                                                                                                                        | 隔离探针。 [筛除附件](../../components/mobile/remote-sessions/remote-session-composer.tsx#L179) · [主 Composer 的恢复提示](../../components/chat/composer/hooks/use-composer-draft-lifecycle.ts#L238) · [草稿额度](../../lib/db/chat-drafts.ts#L343)                                                                                                                                                                                      |
| F05 | P1     | **主聊天运行中缺少逐条选择 Queue 或 Steer 的入口。** 同一「作为补充发送」动作会视运行时、权限、负载类型而发往当前回合或进入队列。排队后的「中断并发送」属于后续操作。部分带附件的外部 Agent 跟进只能排队。当前个人队列在边界合并为一条提示，适合追加同一个任务的说明。希望“下一轮处理”的用户还缺一个能保留回合与独立回复目标的意图。 | 源码。 [按钮](../../components/chat/composer/composer-box.tsx#L857) · [路由](../../hooks/chat/agent-chat-send.ts#L849) · [外部适配器](../../hooks/chat/agent-chat-send.ts#L1021) · [队列合并](../../lib/chat/steer-runtime.ts#L603)                                                                                                                                                                                                       |
| F06 | P1     | **移动远程详情在运行中缺少可点击的跟进按钮。** 文本框可写，Enter 能调用发送，按钮区只显示停止。输入控件是单行 `Input`，因此也缺少多行编辑。软键盘是否显示可用的发送键依赖原生 WebView 和系统键盘。                                                                                                                                   | 组件探针与源码。 [远程输入和控制按钮](../../components/mobile/remote-sessions/remote-session-composer.tsx#L488)                                                                                                                                                                                                                                                                                                                           |
| F07 | P1     | **分屏的上下文用量可以串到活跃会话。** toolbar 给指示器传了本 pane 的模型与 SDK 快照，历史用量和 compaction 操作的会话 ID 读自全局。用两个会话分别注入 111 和 222 input tokens，非活跃会话的 scope 显示 111。顺着代码能找到使用全局 ID 的压缩分支，真实分屏点击后的命令目标待验证。                                                  | 隔离探针与源码。 [工具栏参数](../../components/chat/composer/bottom-toolbar.tsx#L534) · [全局数据](../../components/chat/context-usage-indicator.tsx#L129) · [压缩目标](../../components/chat/context-usage-indicator.tsx#L627) · [分屏会话 scope](../../components/chat/chat-view.tsx#L1381)                                                                                                                                             |
| F08 | P2     | **跨设备草稿保留文字和附件元数据，部分语义仍留在原设备。** `draft.replace` 没有发送折叠链接映射、引用快照、模板参数值和附件二进制。链接标签可能当成普通文字，引用可能消失，模板值缺失时现有逻辑会拒绝所需参数未填的发送。跨设备需要显式说明缺失项，哪些数据适合传输须按信任边界决定。                                                | 源码。 [本地字段契约](../../lib/db/chat-drafts.ts#L92) · [投影负载](../../lib/db/chat-drafts.ts#L184) · [Host 写入](../../lib/sync/host-state-store.ts#L1756)                                                                                                                                                                                                                                                                             |
| F09 | P2     | **辅助技术缺少补全高亮所对应的活动项。** `@` 中方向键改变视觉高亮，焦点留在 textarea，DOM 无 `aria-activedescendant` 和 `aria-controls`，高亮项也没有 `aria-selected`。`/` 使用同一行渲染机制。原生读屏的实际朗读待测。                                                                                                              | `@` DOM 探针与源码。 [输入框](../../components/chat/composer/composer-box.tsx#L716) · [保持焦点](../../components/chat/composer-popover.tsx#L975) · [高亮行](../../components/chat/composer-popover.tsx#L1408)                                                                                                                                                                                                                            |
| F10 | P2     | **现有上下文表盘主要量历史与运行时，缺少本轮增量。** 表盘使用最新已知 usage、运行时快照和对话历史。单个附件可以预览，但无法在同处核对本轮待发送内容、预计上下文增量及会降级或缺失的材料。Auto 路由下能力判断需表示为估算或未知。                                                                                                     | 源码。 [用量来源](../../components/chat/context-usage-indicator.tsx#L129) · [上下文 chips](../../components/chat/composer.tsx#L1262) · [单件预览](../../components/chat/composer/attachment-preview.tsx#L355)                                                                                                                                                                                                                             |
| F11 | P2     | **无会话欢迎页的首条草稿缺少草稿落点。** 欢迎页传 `session={null}`，当前保存钩子要求有效 session ID。首条问题尚未创建会话时，刷新恢复无法走现有会话草稿路径。已经有会话的草稿保存还会吞掉异步写入错误，用户无法用当前输入框判断保存状态。                                                                                            | 源码。 [欢迎页入口](../../components/chat/chat-view.tsx#L998) · [保存前置条件](../../components/chat/composer/hooks/use-composer-draft-lifecycle.ts#L410) · [写入错误处理](../../lib/db/chat-drafts.ts#L397)                                                                                                                                                                                                                              |

另两项已有模型选路证据应沿用原审计的优先级。已发现图片没有进入普通 Auto 路由的硬能力约束，以及配对 Host 选模入队与确认之间的竞争。它们与 F10 的验收相关。 [模型选择与切换审计](2026-12-01-model-selection-switching-audit.md#缺口与优先级)

## 行业实践对照

| 对照         | 已公开的行为                                                                                                                                                               | 对 Cognia 的启发                                                                                                                                                                                                                                                                                                                                                     |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ChatGPT      | Web 和 Windows 客户端发布了未提交消息草稿。长粘贴可转换成附件，用户还可以恢复成输入框中的正文。                                                                            | 将粘贴内容作为草稿的组成部分保存，始终能查看或展开。缺失时要求用户重新提供或确认移除。阈值应按用户任务和移动端表现决定。 [OpenAI 发布记录](https://help.openai.com/en/articles/6825453-chatgpt-release-notes)                                                                                                                                                        |
| Codex Remote | 运行中可选下一轮 Queue 或当前轮 Steer，可更改默认行为。远程输入也可带文件、照片、拍摄和行内 skills / plugins。                                                             | 把发送意图做成触摸与键盘均可达的选择。运行时不支持某项时就地说明，并保持文本和附件等发送材料。 [OpenAI Codex Remote](https://developers.openai.com/blog/mastering-codex-remote-for-engineering)                                                                                                                                                                      |
| VS Code      | 运行时发送菜单列出 Queue、Steer、Stop & Send。可把文件、选择和其他实体显式附在输入中，草稿保留这些附件，部分上下文可直接通过行内 pill 预览。输入区也能查看会话用量和细分。 | 延用可编辑队列、附件预览和用量条，补上「这个动作何时执行」和「这次到底带上了什么」。Cognia 的待发增量面板是基于现有用量模式提出的扩展。 [发送与消息](https://code.visualstudio.com/docs/chat/chat-overview) · [添加上下文](https://code.visualstudio.com/docs/chat/copilot-chat-context) · [使用量](https://code.visualstudio.com/docs/agents/guides/optimize-usage) |
| W3C APG      | 补全保持输入焦点时，活动项通过辅助技术可读的焦点关系传达，并定义方向键、Enter 和 Escape 的一致行为。                                                                       | 给 `@` 和 `/` 补全选择建立可访问的活动项关系，虚拟滚动时只指向 DOM 中实际存在的项，在 VoiceOver 和 NVDA 验收。 [Combobox Pattern](https://www.w3.org/WAI/ARIA/apg/patterns/combobox/)                                                                                                                                                                                |

## 推荐顺序与验收

1. **草稿完整性与可恢复性（F01–F04）。** 验收长粘贴在 A→B→A、重载和发送被拒时可从草稿找回。旧请求拒绝与新稿并发时，两份内容都有可操作的恢复入口。远程详情应保护新输入并列出缺失附件。保留现有配额与设备边界，落库失败要有可见状态。
2. **发送意图、会话边界和触屏入口（F05–F07）。** 以持久记录断言用户选择 Queue 时当前轮没有收到 steer，选择 Steer 时界面显示接受或降级结果，停止后发送是一项独立操作。远程详情在运行中可触摸发送并可编辑多行。非活跃分屏用量、压缩及错误提示应归属于各自会话。
3. **将引用及上下文做成可核对的发送预览（F08–F11）。** 展示实际待发内容、缺失材料和可计算的预算增量，先解决折叠链接与引用的跨设备可见差异。补全键盘用例覆盖 IME、提示弹出与消失，以及虚拟列表的活动项。首稿需要一个与权限和用户设置一致的本地存储落点。

## 核验记录

### Jest 现有套件

从仓库根目录执行下列命令。8 个套件中 7 个通过，1 个失败。共 298 项通过、2 项失败，进程退出码 1。失败均来自 `components/chat/composer.test.tsx` 的 `# file memory` 测试。断言预期 `fileError.instructions-off` 与 `remoteHost`，回调实际收到英文翻译。审计路径中的其他现有套件通过。 [失败断言](../../components/chat/composer.test.tsx#L1166)

```bash
pnpm test --runInBand --silent --runTestsByPath \
  components/chat/composer.behavior.test.tsx \
  components/chat/composer.draft-and-mention.test.tsx \
  components/chat/composer/composer-pasted-chips.test.tsx \
  components/chat/composer/hooks/use-composer-draft-lifecycle.test.ts \
  components/chat/composer/hooks/use-attachment-intake.test.ts \
  components/mobile/remote-sessions/remote-session-composer.test.tsx \
  components/chat/composer.test.tsx \
  components/chat/composer-popover.test.tsx
```

### 隔离复现

探针位于 gitignored 的 `.cache/chat-composer-audit/`。断言刻画当前行为，7 项均通过。主输入框使用真实草稿模块、合成 IndexedDB 及受控的发送回调。远程详情使用受控的草稿输入和发送回调。分屏测试使用真实 Zustand 状态与 React scope。覆盖 F01–F04、F06、F07 和 F09。

```bash
pnpm test --selectProjects jsdom --runInBand --silent --testTimeout=15000 \
  '--testMatch=**/.cache/chat-composer-audit/*.probe.test.tsx' \
  --testPathIgnorePatterns=/node_modules/ --runTestsByPath \
  .cache/chat-composer-audit/main-composer.probe.test.tsx \
  .cache/chat-composer-audit/remote-composer.probe.test.tsx \
  .cache/chat-composer-audit/context-composer.probe.test.tsx
```

### 浏览器与原生范围

标准 Web 用例通过 `pnpm test:e2e --list --project=chromium tests/e2e/web/composer-attach-menu.spec.ts` 发现 3 项。实际执行 `pnpm test:e2e --project=chromium tests/e2e/web/composer-attach-menu.spec.ts --workers=1` 时，标准 `pnpm dev` 预备流程因 `Host authoring kit ABI; regenerate and validate the kit before updating its pin mismatch` 退出，未启动浏览器。

以现有分发材料单独启动当前源码的本地 Next.js 开发实例后，Chromium 能打开页面。原 spec 的 3 个用例均在等待 `composer-attach-menu` 时超时，首份页面快照停在 `Create local account`。该证据说明该次运行的原 spec 未进入功能断言。另用同一开发实例和独立 Chromium context 直接验证，1280 px 与 480 px 下均可找到输入框、打开 `+` 菜单并看见 Plan mode 和 Web search 两行。独立 smoke 的命令为 `node .cache/chat-composer-audit/browser-smoke.cjs`。它验证入口可达性，现有 spec 的切换、提示与行宽断言仍待跑通。Tauri、Capacitor 真机、软键盘、读屏、配对 Host 和真实模型没有运行。 [现有 spec](../../tests/e2e/web/composer-attach-menu.spec.ts)

## 对抗审查

第二轮审查围绕三个可证伪的约束。发出的内容应始终归于按下发送时的会话，旧操作结束时应只结算自己的内容，失败重试应只重做尚未成功的部分。两个新上下文 reviewer 分别追查草稿及附件输入，以下发现与实际调用入口交叉核对。复现使用合成文本和本地假数据。

### 会话、数据库与附件来源

| ID  | 优先级 | 新发现与触发条件                                                                                                                                                                                                                                            | 证据                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| --- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F12 | P1     | **移动主聊天的延迟发送可能发往后打开的聊天。** 在 A 提交，附件、引用或其他发送准备尚在等待时切到 B。A 的移动 shell 回调调用 direct 或 team `send` 时未传会话 ID，控制器此刻读取当前活跃会话 B。即使回调仍归旧视图，也无法把目的地固定在 A。                 | 组件探针观察旧回调省略 ID，reviewer 的组合探针用实际控制器入口和模拟 Host admission 观察到目的地 B。 [移动回调](../../components/app-shell-mobile.tsx#L466) · [Direct 目的地](../../hooks/chat/use-agent-chat-controller.ts#L763) · [Team 目的地](../../hooks/chat/use-team-chat.ts#L207)                                                                                                                                              |
| F13 | P1     | **移动主聊天吞掉明确的预投递拒绝。** Direct 返回 `false` 时，移动 shell 返回 `undefined` 并触发成功振动。Composer 只把 `false` 视为拒发，因此会按成功消费草稿状态。Team 的配对封装也丢弃 `sendViaHost` 的返回值，该分支已有乐观消息，回执和恢复语义需单测。 | 移动 shell 探针确认 Direct 的返回与振动。 [移动回调](../../components/app-shell-mobile.tsx#L473) · [Host 拒绝](../../hooks/chat/use-agent-chat-controller.ts#L799) · [Composer 结算](../../components/chat/composer/composer-turn-handlers.ts#L831) · [Team 包装](../../hooks/chat/use-team-chat.ts#L235)                                                                                                                              |
| F14 | P1     | **关闭草稿持久化会关闭会话切换时的内存清理。** 同一个 Composer 从 A 切到 B 后，B 的框里仍可保留 A 的文字和暂存文件。再发送已经走 B 的正常发信入口。                                                                                                         | 完整 Composer 探针验证 B 显示 A 的文字，reviewer 的 hook 探针还验证了文件。 [设置入口](../../components/settings/conversation/composer-behavior-card.tsx#L158) · [提前返回](../../components/chat/composer/hooks/use-composer-draft-lifecycle.ts#L141)                                                                                                                                                                                 |
| F15 | P1     | **延迟草稿写入会跟着数据库分区切换。** 在目标 A 编辑，500 ms 默认保存延迟结束前切到目标 B，定时器回调按届时的作用域取 DB 和 Host 选路。没有同 ID 会话的 B 仍可能写入一条孤立草稿，若有同 ID 则可能覆盖既有行。                                              | 合成数据库分区探针确认 B 收到 A 的文本。reviewer 还用隔离 Dexie 验证了文件字节和模拟 Host 路由。未实测账号切换 UI 或真实 Host。 [调度](../../lib/db/chat-drafts.ts#L397) · [写入作用域](../../lib/db/chat-drafts.ts#L184) · [现有分区快照机制](../../lib/db/schema.ts#L2609)                                                                                                                                                           |
| F16 | P1     | **快速 A→B→A 有两条独立的丢稿路径。** B 的读取未完成时返回 A，旧的 `draftHydratedFor` 仍指 A，重新读取被跳过，空框覆盖或删除 A。若 B 已完成读取，A 的新编辑仍在防抖时，切回会读到磁盘旧值并取消原本待写的新值。                                             | 第一条由完整 Composer 加 fake-indexeddb 复现，第二条由 reviewer 的 Dexie 受控定时器验证。 [恢复与清理](../../components/chat/composer/hooks/use-composer-draft-lifecycle.ts#L140) · [只读磁盘](../../lib/db/chat-drafts.ts#L179) · [防抖覆盖](../../lib/db/chat-drafts.ts#L397)                                                                                                                                                        |
| F17 | P1     | **慢引用刷新会把已保存的引用删掉。** 恢复调起异步 freshness 检查并立即标记 hydrated。标记的变化清理了启动检查的 effect。随后保存使用空引用列表，只有引用的草稿整行被删。                                                                                    | 完整 Composer 探针保持 freshness pending，观测空列表保存并删除后才释放结果。 [刷新与取消](../../components/chat/composer/hooks/use-composer-draft-lifecycle.ts#L250) · [保存](../../components/chat/composer/hooks/use-composer-draft-lifecycle.ts#L410)                                                                                                                                                                               |
| F18 | P1     | **先发起的草稿保存可以在清除后复活。** 保存先等待 Host enqueue，清除先提交完成，随后慢保存进入 Dexie 事务并写回旧稿。另一个顺序是较早的空保存迟到后取消新输入的定时器。                                                                                     | 使用真实草稿模块、合成 IndexedDB 与受控 Host enqueue 复现清除后复活。后一分支由 reviewer 独立探针验证。 [异步等待与取消定时器](../../lib/db/chat-drafts.ts#L184) · [清除](../../lib/db/chat-drafts.ts#L280)                                                                                                                                                                                                                            |
| F19 | P1     | **远程详情的旧发送能删除重新打开后的新稿。** A 发送等待期间返回列表，再进 A 写入并保存新稿。旧实例发送成功后仍按 A 的 session ID 无条件清稿。新框表面正常，重开后新稿已空。                                                                                 | 使用真实 remote Composer、合成 IndexedDB、受控发送回执复现。 [返回并重挂](../../app/remote-sessions/page.tsx#L45) · [旧发送结算](../../components/mobile/remote-sessions/remote-session-composer.tsx#L393)                                                                                                                                                                                                                             |
| F20 | P1     | **配对快照可把两个同名、同类型、同大小的文件还原成第一个文件的两份。** 投影逐条用 `find`，匹配项可重复使用，也不比较内容哈希。受控快照将 `[65], [66]` 写成 `[65], [65]`，第二份的哈希和上传 ID 也一起被替换。                                               | Host 状态投影集成探针，传输为确定性快照，Dexie 行真实落库。 [匹配与写入](../../lib/sync/host-state-service.ts#L1453) · [移动附件暂存](../../components/mobile/remote-sessions/remote-session-composer.tsx#L250)                                                                                                                                                                                                                        |
| F21 | P1     | **Host 投影会删除同一台设备已保存的引用和折叠链接映射。** 快照重写整行时保留部分本地字段。即便快照的文字没有变化，已有 `foldedLinks` 和 `contextSelections` 仍会消失。这会影响同设备上的后续恢复。                                                          | 同一 Host 投影探针使用已有本地映射和引用，重写后两字段均为空。 [整行 put](../../lib/sync/host-state-service.ts#L1471)                                                                                                                                                                                                                                                                                                                  |
| F22 | P1     | **慢附件与听写可进入另一会话。** 浏览器下载在 A 认领后等待读取，再取当前回调，可能放进 B。拖放等待遍历时未占用准备门闩，可漏进本次发送或落到 B。普通异步准备和移动采集的部分路径也缺少目的地检查。浏览器听写的最终结果可追加到同一输入框实例的新会话。      | 下载通过仓库 Jest 探针。拖放和听写由 reviewer 使用实际 hook、React/jsdom 和受控 I/O 复现。普通准备保留为源码查证。 [下载](../../hooks/browser/use-browser-download-attach-intake.ts#L55) · [拖放](../../components/chat/composer/hooks/use-attachment-intake.ts#L438) · [移动采集](../../components/chat/composer/hooks/use-attachment-intake.ts#L337) · [听写回填](../../components/chat/composer/voice-transcription-bridge.tsx#L24) |
| F23 | P1     | **正文、附件、回复目标和引用可以来自不同的编辑时刻。** 按发送时固定了正文和文件，后续准备结束才读取回复等元数据。此时更换回复目标，旧正文可带上新目标。已经交给 `onSend` 后再新增引用或回复，旧消息成功结算还能清掉新选择。                                 | 两项探针分别暂停附件组装和 `onSend`，观测到新回复目标进入旧发信及新增引用被清除。 [文件快照](../../components/chat/composer/composer-submit.ts#L376) · [读取元数据](../../components/chat/composer/composer-turn-handlers.ts#L791) · [成功清理](../../components/chat/composer/composer-turn-handlers.ts#L845)                                                                                                                         |
| F24 | P1     | **恢复同名附件时，云文档引用能绑定到本地文件。** 本地文件和云文档同名同类型，草稿恢复时只登记有引用的文件，再一起放回附件列表。匹配器把引用交给第一个匹配的 ID。移除真正的云文件后，本地文件仍会带上它的引用。                                              | 引用绑定模块探针使用两个不同内容和对象身份的同名文件，复现错配。 [恢复批次](../../components/chat/composer/hooks/use-composer-draft-lifecycle.ts#L227) · [绑定规则](../../lib/chat/mentions/attachment-citations.ts#L118)                                                                                                                                                                                                              |

### 部分失败、重试与编辑

| ID  | 优先级 | 新发现与触发条件                                                                                                                                                                                                               | 证据                                                                                                                                                                                                                                                                                               |
| --- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F25 | P1     | **后台分屏的斜杠模板设置可写进前台会话。** 模板批处理把模型和工具覆写写入 store 时省略 session ID，后续发信只从目标会话读取。本轮漏用覆盖，活跃窗格可能继承这次命令；运行时能力校验仍独立生效。                                | 使用真实提交函数和 Zustand，验证后台 `s1` 没有覆写，活跃会话拿到指定模型。 [写入](../../components/chat/composer/composer-submit.ts#L633) · [消费](../../hooks/chat/agent-chat-send.ts#L1683)                                                                                                      |
| F26 | P1     | **`!命令` 或 `#记忆` 明确失败仍可清空。** 首行模式先设为已运行，忽略回调的 `false`。只有首行时返回成功并清空原稿；有尾随正文时仍可继续普通发信。                                                                               | 受控回调返回 `false`，两种模式均复现成功返回、清空及未调用 LLM 发送。 [首行模式](../../components/chat/composer/composer-submit.ts#L557) · [完成分支](../../components/chat/composer/composer-submit.ts#L700)                                                                                      |
| F27 | P1     | **命令已成功、普通发信被拒，重试会执行该命令第二次。** 组合提交先跑带副作用的动作再发剩余正文。普通发送返回拒绝后，整个原稿连同已完成动作被恢复，无逐项完成状态。                                                              | 使用无副作用的 marker 替身，首次普通发信拒绝、第二次接受，动作被调用两次。 [执行与恢复](../../components/chat/composer/composer-submit.ts#L633) · [动作契约](../../lib/slash-commands/run-segments.ts#L81)                                                                                         |
| F28 | P2     | **↑ 召回可以重新插入已失效的折叠占位符。** 第一次成功发送会完整展开粘贴，历史条目保存的是折叠串。即使在同一挂载中立即召回，也只能看到占位符。链接的历史还原依赖同类映射。                                                      | 完整 Composer 探针验证第一次发原文、第二次召回重发缺正文。链接部分为源码。 [历史写入](../../components/chat/composer/composer-submit.ts#L520) · [召回](../../components/chat/composer/hooks/use-input-history.ts#L95)                                                                              |
| F29 | P2     | **拖入纯文字被拦，混合剪贴板又可能丢文字。** 只带文本的拖放有 `items`，Composer 取消浏览器默认插入，文件收集器忽略字符串项。剪贴板带文件和文字时，文件分支直接返回，独立文字和文件最终被拒时的文字都无法从这次粘贴进入输入框。 | Reviewer 用实际拖放和粘贴处理器及合成 `DataTransfer` 复现。 [粘贴](../../components/chat/composer/hooks/use-attachment-intake.ts#L356) · [拖放](../../components/chat/composer/hooks/use-attachment-intake.ts#L438) · [文件过滤](../../lib/chat/drop-entries.ts#L102)                              |
| F30 | P2     | **缺文件的恢复提醒只出现一次。** 主 Composer 首次恢复会显示缺字节附件，但自动保存只看已经重新暂存的文件。未处理的提醒会从草稿存储中消失。与 F04 的移动端首次就无提醒是不同的路径。                                             | Reviewer 的 hook 探针观察提醒显示后触发空附件保存，持久化结果由草稿源码佐证。 [提醒](../../components/chat/composer/hooks/use-composer-draft-lifecycle.ts#L238) · [保存源](../../components/chat/composer/hooks/use-composer-draft-lifecycle.ts#L410)                                              |
| F31 | P2     | **手动调整的附件顺序无法跨草稿恢复。** 发送按 `staged.order`，草稿序列化只用原始 `attachments.files`，纯重排也不会触发该保存 effect。                                                                                          | 源码查证。 [发送顺序](../../components/chat/composer/composer-submit.ts#L376) · [草稿序列化](../../components/chat/composer/hooks/use-composer-draft-lifecycle.ts#L420)                                                                                                                            |
| F32 | P2     | **桌面「截图」入口绕过普通附件数量和大小判断。** 异步截屏回调直接调用 provider 的 `attachments.add`，该入口没有共用普通摄取管线的限额与目的地守卫。                                                                            | 源码查证，桌面截图尚未实测。 [截图入口](../../components/chat/composer/attach-menu.tsx#L222) · [普通限额](../../components/chat/composer/hooks/use-attachment-intake.ts#L165)                                                                                                                      |
| F33 | P2     | **视频刚出现时点击发送，等处理完也可能被拒。** 发送等待 `whenSettled`，随后从点击前的 React context 快照读 `precomputed`。如果快照无视频结果，发送走仍为 blob 的视频输入，提取器将其判为 `video-unprocessed`，整轮拒绝。       | Reviewer 用受控的采样完成顺序和实际提交、提取入口复现拒绝。真实视频解码尚待验证。 [等待与缓存读取](../../components/chat/composer/composer-submit.ts#L493) · [缓存快照](../../components/chat/composer/staged-attachment-store.tsx#L705) · [视频回退](../../lib/chat/attachments/dispatch.ts#L625) |
| F34 | P2     | **长附件的「模型视图」可以显示全文，首轮仅提供节选。** 预览取暂存的提取内容，发送超过单文件文本预算时另选片段，并按节选计入总量。完整内容可通过工具继续读取，用户看不出首轮实际获得了哪一部分。                                | 源码查证。 [模型视图](../../components/chat/composer/attachment-preview-dialog.tsx#L187) · [发送节选](../../lib/chat/attachments/dispatch.ts#L743)                                                                                                                                                 |

### 修复排序调整

1. **先固定提交的会话和成功条件。** F12–F15、F22 和 F25 的验收要同时检查会话 ID、数据库分区和拒绝状态。输入框显示的会话和回执消费方必须一致。用同一个操作标识关联当次正文、文件、引用和回复目标，并按提交快照清理（F23）。
2. **草稿采用按分区和版本结算的读写。** 将 F16–F21 合并验收。覆盖从 A 快速返回、读取晚到、已清草稿与旧写改序、远程重开后旧回执到达、同名不同内容、同设备接到快照等时序。
3. **重试只重做失败的部分。** F26–F27 需要让动作执行结果与普通消息的接收结果各自可见。F24、F28–F34 分别按附件身份、可恢复历史、编辑入口和发送预览验证，无需为了这些问题把输入框换成富文本编辑器。

### 第二轮验证记录

- 主会话、移动 shell、远程详情、草稿库、附件引用、下载和 Host 投影共 9 个临时 Jest 套件，17 项隔离断言通过。它们使用当前实现和受控的完成顺序，结果记录在 `.cache/chat-composer-audit/adversarial-final.log`。
- 独立 reviewer 另外用实际 hook 或服务源码、React/jsdom、合成 IndexedDB、模拟听写事件和受控 I/O 检查了拖放、混合剪贴板、听写、草稿定时器和视频缓存。移动错投在组合探针中使用实际发送回调与控制器入口，Host admission 为合成实现，观察到目的地选择 B。
- 关联的原有 Jest 套件由 reviewer 分两批运行，合计 11 个套件、160 项通过。覆盖 Composer 附件、平台绑定、上传入口、草稿 hook、发送及字面命令、听写桥、下载摄取、拖放与引用。两轮中涉及不同的套件范围，第一轮的两项 i18n 断言失败记录在上方。
- 整理复现时修正了记忆目标 key 和临时分区密钥的测试配置，再跑本节全部 17 项。没有修改产品代码或仓库测试。真实发送、原生设备和跨 Host 传输验收保留为待验证项。

```bash
pnpm test --selectProjects jsdom --runInBand --silent --testTimeout=20000 \
  '--testMatch=**/.cache/chat-composer-audit/adversarial-*.probe.test.*' \
  --testPathIgnorePatterns=/node_modules/ --runTestsByPath \
  .cache/chat-composer-audit/adversarial-*.probe.test.*
```
