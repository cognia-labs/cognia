# 后台无抢焦点窗口自动化、性能优化与语音/子系统联动完整计划

**状态**　2026-12-17 复核。Phase 1 已在 macOS 实测，Phase 2 和 Phase 3 已接入 Inspector、本机聊天、Host 和聊天画中画（PiP）。在预览、文本编辑、访达中，原生 worker 的只读查找分别得到 1、2、1 次匹配，真实模型聊天、逐次审批和 PiP 的查找结果与原生计数一致。先在原桌面绑定三窗，再分别在同桌面和切走后的另一桌面运行。两段各完成 5 项操作，均通过同页缩放、文稿全文和文件顺序读回验证。对应的 167 和 296 次采样均未发现前台应用或指针位置变化。2026-12-17 修复审批卡挂载时丢失绑定的问题，并将聊天读取、执行和验证统一为逐次审批。复测保留了三窗绑定，但第一项读取在聊天界面隐藏时中断。真实聊天的三项写操作、各自的验证和 PiP 成功结果、发行包及真实应用搜索按钮仍待验证。功能默认关闭。详见[实测记录与启用范围](../evidence/2026-12-15-background-window-automation.md)。

**核验基线**　2026-12-15（Asia/Shanghai），本地 `dev`、HEAD `d43249d25c` 及当时工作区源码。以下保留评审时的设计基线。后续实现以实测记录和当前源码为准，性能预算仍为待测目标。

**范围**　macOS 本机 Tauri、Rust 自动化、Inspector、聊天工具。后续扩展至 Workflow、External Bridge / MCP、录制与语音。

**当前实现与设计的差异**　下文各工作包保留设计目标。现有[原生会话](../../crates/cognia-automation/src/automation/background/sessions.rs)在 worker 线程保留 AX 对象，使用独立的[本机命令](../../crates/cognia-automation/src/automation/commands/window.rs)和[前端类型](../../lib/automation/background-window.ts)。模型按[本轮窗口编号与控件别名](../../lib/automation/window-tools.ts)调用工具。当前未提供截图，仅对显式启用的应用和可确认身份的控件提供动作。除了搜索框和搜索按钮，现已接入文本编辑插入、预览缩放、访达名称排序。具体参数和限制以实测记录为准。

**设计依据**　[Computer Use](../content/docs/en/adr/0020-computer-use-completeness.md)、[macOS 虚拟显示器](../content/docs/en/adr/0242-macos-screen-off-virtual-display.md)、[Rust 分层](../content/docs/en/adr/0196-a-library-crate-links-tauri-only-when-asked.md)、[模块与工具注册](../content/docs/en/adr/0250-the-runtime-is-a-headless-kernel-the-desktop-embeds.md)、[agent-desktop 集成计划](2026-11-12-agent-desktop-integration.md)。

## 一、V1 交付本机 Inspector 和聊天的多窗口后台操作与结果验证

目标应用有主窗口 **A** 和副窗口 **B**。用户在 Inspector 或本机聊天中选中 B，随后回到前台应用 **F**。从后台任务开始到结束，F 应保持前台。Cognia 只操作 B 的辅助功能树（AX）。搜索用例要求填入搜索词、按一次搜索按钮、读回与本次查询对应的结果。其他受支持的动作也要核验其实际效果。A 必须保持原样。

- **多应用按用户指定的顺序操作。** 用户可分别绑定 W1 至 W4，例如先在 W1 搜索并验证结果，再在 W3 搜索。两个窗口可来自不同应用。解绑 W2 不改变 W3 的编号。每个窗口独立审批，前一步结果未知或未经验证时不能自动推进下一步。
- **区分内容查找和操作验证。** 支持时通过 `desktop_window_read({slot, findText})` 在本机查找当前 PDF 页面文字、文档正文或访达列表文件名。只报告可读内容的匹配状态与次数，无法判定时返回 `inconclusive`。如用户指定操作搜索框或按键，仍须逐步执行并独立验证，不能用本机查找代替。
- **先验证支持范围。** Cognia 不主动激活、置顶、切换焦点、移动鼠标或注入全局输入。第三方应用收到 AX 请求后也可能自行激活或打开对话框。只有经过实测的应用、控件及动作组合才能声明支持，发生干扰就停止，保留派发状态，绝不强行恢复焦点。
- **AX 独立于截图。** 以用户选中的原生 AX 窗口为准。身份不确定就停止。仅在 AX 身份明确且能独立证明截图属于 B 时开放单窗预览。截图不可用时明确说明原因，纯 AX 路径仍可工作。
- **完成需要证据。** 原生调用返回、树发生变化和结果已出现是三件事。必须用同一绑定上动作后的新观察验证目标。无法判断是否已执行时只允许重新读取 B，不自动补发。
- **V1 范围固定。** Phase 1–3 交付 Inspector 与本机聊天，提前接入必要的宿主工具。Phase 4 负责 Workflow 新节点、Bridge/MCP 和录制联动。Phase 5 负责 Live Voice 与全局交互。各阶段单独验收。

### 边界与非目标

1. V1 仅面向已解锁、具备辅助功能权限的 macOS 本机 Native 引擎。可测试被遮挡的普通窗口。最小化、关闭、无法确认所属窗口、切入虚拟显示器或权限失效时停止。Windows UIA、Linux AT-SPI、Web、Capacitor、远端沙箱、无界面 Host 与 `agentDesktop` 维持原路径，不宣称支持严格模式。
2. 新模式默认关闭。用户显式切换回按 App 模式前，严禁回落主窗、重新打开应用、使用坐标或键盘输入、改走其他引擎。保持既有按 App 调用的参数与返回语义。
3. V1 不改 Dexie schema、`packages/plugin-contract/` 或 `plugins/` 镜像。不把临时窗口授权写进聊天附件、工作流、录制文件或持久化设置。后续阶段若引入持久结构，单独评估迁移。
4. 不依赖 Freefall、私有窗口映射符号或 Screen-Off Virtual Display。V1 不扩展只跟踪前台 PID 的 `AXObserver`，以有界的目标窗口探针验证结果。

## 二、现有实现能复用什么，哪些结论仍需实测

下面的 B1–B11 保留原编号。源码能确定控制流和失败条件，实际发生率、应用回调、焦点保持与耗时需要实机证据。Rust 相对路径以 [automation/](../../crates/cognia-automation/src/automation/) 为根。

| 编号 | 已核验的实现及限制                                                                                                                                                                                                                                                                                                                          | 处理                                     |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| B1   | [AxBackend::bound_window](../../crates/cognia-automation/src/automation/platform/ax/mod.rs) 先查窗口 ID 和 PID，再要求 AX 标题、矩形精确匹配并比较观察根。[raw.rs](../../crates/cognia-automation/src/automation/platform/ax/raw.rs) 会丢弃空字符串。无标题、重复或取样间变化可能造成误拒。                                                 | Phase 1 复现，Phase 2 保留原生根         |
| B2   | [perform_session_action_with_engine](../../crates/cognia-automation/src/automation/worker.rs) 按 App 重新取树，再沿用旧 `surface` 写入修订。若根已变成 A，就可能把 A 的树配给 B。                                                                                                                                                           | Phase 2 在写入前核对绑定                 |
| B3   | 读树、`application_window_binding`、焦点及部分定位路径会重新选主窗或焦点窗。[locator.rs](../../crates/cognia-automation/src/automation/platform/ax/locator.rs) 已有 `locator_for_element_in_window` 和 `window_locator`，可复用构造逻辑，解析时也必须固定根。                                                                               | Phase 2                                  |
| B4   | [screen_capture.m](../../crates/cognia-automation/native/macos/screen_capture.m) 的 `cognia_sc_stream_capture_latest` 要求更新的完整帧，单次等待上限 5 秒。[Rust 流缓存](../../crates/cognia-automation/src/automation/platform/ax/screen_capture.rs) 失败后可停流重建。存在静帧等待风险，尚无“每次卡 5–7 秒”的测量依据。                   | Phase 2 分开处理预览与新鲜帧             |
| B5   | [ElementInfo](../../crates/cognia-automation/src/automation/types.rs) 没有独立 `value`。`ax_element_to_info` 已屏蔽安全输入框，并在标题和描述缺失时用字符串值填 `name`。[实时校验](../../crates/cognia-automation/src/automation/backend.rs) 和 [指纹](../../crates/cognia-automation/src/automation/session.rs) 用到名称，编辑后可能失配。 | Phase 2 分离身份、显示名和值             |
| B6   | 原生 `click(native_only)` 已单独处理不支持的操作。`invoke_pattern` 仍把多种 AX 错误归入 `BackendError`，`semantic_delivery_error` 将它和 `Internal` 归为可能已发。                                                                                                                                                                          | Phase 2 保留错误和派发阶段，Phase 3 展示 |
| B7   | [硬拒策略](../../crates/cognia-automation/src/automation/policy.rs) 限制终端、Cognia 等目标。常规路径可能提示辅助功能授权、启用网页辅助功能、搬移并激活窗口。[审批管线](../../crates/cognia-automation/src/automation/dispatcher.rs) 还可能采集全屏缩略图。                                                                                 | Phase 1 独立夹具，Phase 2 隔离副作用     |
| B8   | 本机 `capture_app_state_with_engine` 当前会请求应用截图，从图像取 `window_id`。截图脱敏开关开启时检查全局凭证焦点。`record_state` 按应用、窗口 ID 和运行判断谱系。直接删截图会丢失身份，两个无 ID 窗口还可能被当成同一谱系。                                                                                                                | Phase 2 绑定代次和目标脱敏               |
| B9   | [ExecutionControl::admit](../../crates/cognia-automation/src/automation/execution.rs) 设置 60 秒截止时间，在检查点生效。`turnToken` 有效期 30 秒。`record_state` 清理旧令牌，`query_elements` 只查指定修订的内存树。                                                                                                                        | Phase 3 独立取消、原子探针               |
| B10  | [WorkflowNodeKind 与运行清单](../../packages/plugin-contract/src/types/workflow/visual.ts) 同属冻结契约。[构建脚本](../../scripts/build/plugin-artifact-contract.mjs) 对契约源码计算哈希。单改节点执行器无法注册新节点。                                                                                                                    | Phase 4 跨仓发布前置                     |
| B11  | [Live Voice](../../lib/voice/live/runtime-bindings.ts) 已可直接调插件，并可选择委派。现有清单未按文字聊天方式合并模块工具。[旧插件](../../plugins/computer-use/src/index.ts) 的 9 个工具中 8 个声明 `requiresApproval: true`。旧插件回退文字轮次、图块序列化和审批叠加是风险，尚无必然误借或超限的实测结论。                                | Phase 2–3 建宿主工具，Phase 5 接语音     |

## 三、外部参照与性能验证

[OpenAI Skydive 官方介绍](https://openai.com/index/meet-skydive/) 描述持续桌面视频、流式语音和可中断交互。其速度对照来自 ChatGPT 自身的任务与模型，且能操作实际指针。不能据此推算 Cognia 的后台 AX 延迟。

[Freefall 上游说明](https://github.com/walidboulanouar/freefall) 描述了后台模式和搜索夹具，也允许聚焦及向目标应用发送输入。借用其“应用回调、结果标签、前台不变”的验证思路。Cognia 的严格路径仅允许指定窗口的 AX 写值和按钮操作，不模拟键盘输入。

| 待验证假设                           | 对照方法                                                                                                                  | 判定依据                                                                          |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| 纯 AX 观察能减少截图、缩放与编码耗时 | 同一台 Mac、同一 B、相同树深和节点上限，比较按 App 带图、严格无图及已验证的单窗取图。分别测冷启动、静止、连续更新和大树。 | 将原估算 5–30 ms 仅作为小树热读探索目标。无图调用要求截图、缩放、编码次数均为 0。 |
| 静帧优化减少长尾等待                 | 记录流命中、等帧、单帧请求、超时、重建和图像年龄。对比窗口静止、移动、换屏、关闭再打开。                                  | 不允许用旧图把新鲜帧超时记成成功。                                                |
| 直连语音缩短闭环                     | 同一任务和提供方，从语音输入结束到目标验证，再到首段播报。分列模型、审批、派发和等待时间。                                | 1–2 秒仅作 Phase 5A 短任务目标。单独报告含人工审批的全程时间。                    |

建议每组预热后至少采集 30 次，列出样本量、p50、p95、最大值、超时率和成功率。记录系统版本、硬件、签名方式、应用版本、树规模和权限状态。单独报告冷启动与失败样本。未取得同机对照前不宣称提速倍数。

## 四、分阶段交付与依赖

| 阶段         | 负责人角色         | 入口条件                                   | 独立验收                                                              |
| ------------ | ------------------ | ------------------------------------------ | --------------------------------------------------------------------- |
| 1 原生验证   | macOS 自动化维护者 | 独立 AppKit / SwiftUI 夹具和已授权测试环境 | 有受控应用回调、无干扰轨迹、旧实现失败记录和支持矩阵                  |
| 2 选窗与派发 | 自动化 Host 维护者 | Phase 1 至少一个组合通过                   | Inspector 和本机聊天可选择 B，所有读写都限定在 B，按 App 模式回归通过 |
| 3 验证与等待 | 会话执行维护者     | Phase 2 身份与授权链通过                   | 两个入口通过同一套正负例，达到 V1 发布门槛                            |
| 4 跨系统联动 | 自动化集成维护者   | Phase 3 通过，各适配器再检查自己的契约依赖 | Workflow、Bridge/MCP、录制分别验收和开关，不阻塞 V1                   |
| 5 语音交互   | Speech 维护者      | Phase 3 的本机工具和取消可用               | 先验证独立租约，再测直连、打断、并发隔离和播报，最后开放全局唤起      |

两个 V1 入口共用宿主授权与同一原生执行器。下面以 W1 对应的 B 为例，操作 W2 至 W4 时分别执行同一流程。模型只获得已绑定的编号、本轮控件别名及最小化的能力描述。

```text
本机用户选定 B，Host 保存原生窗口
    ├─ Inspector → 本机命令
    └─ 本机聊天 → toolFamily → 已授权的本轮调用 → 本机命令
        ↓
Host 核验所有者、权限、审批和策略，记录审计
        ↓
worker 串行校验 B → AX 写值或按下按钮 → 重新读取 B
        ↓
判断结构化条件 → Inspector 详情或聊天最小摘要
```

## 五、Phase 1 先证明 AX 真能驱动后台应用

### WP 1.1 复用双窗口夹具，增加搜索和独立回调证据

扩展 [AppKit 夹具](../../scripts/smoke/fixtures/desktop-automation-macos.m) 和 [macOS 冒烟脚本](../../scripts/smoke/desktop-automation-macos.mjs)。当前夹具已有同进程双窗、字段、点击计数与状态文件，启动时会 `makeKeyAndOrderFront` 并激活应用。保留原用例，另增非激活启动分支和等价 SwiftUI 夹具。夹具使用独立进程与 Bundle，不放宽终端或 Cognia 的硬拒规则。

- A 与 B 都提供输入框、搜索按钮、结果标签，使用相同的局部控件标识。初始结果为 `No search yet`，每次生成不同的测试词。单独记录输入回调或绑定值、按钮调用次数、实际收到的查询、结果序号和所在窗口。另设延迟 500 ms、只读、禁用、安全输入、标题变化、同标题同矩形和关闭重建变体。
- 启动后让 F 保持前台。全程记录应用激活、关键窗口与焦点变化，采样指针轨迹，并断言没有合成输入调用。区分人工审批输入和自动化动作，另做无人工输入的原生对照。只对比前后 PID 和坐标会漏掉短暂抢焦点。
- AppKit 区分 `NSTextField` 值变化、代理回调和按钮实际读到的值。SwiftUI 比较控件显示值、绑定值与回调。单纯写值成功未驱动所需业务逻辑的组合标为不支持。

### WP 1.2 原生探针与生产链分别验证

1. 拟在 `crates/cognia-automation/tests/macos_background_ax_spike.rs` 增加 macOS 专用、显式启用的 `#[ignore]` 测试，沿用 `reads_and_replays_a_live_application` 的处理方式。直接调 `AxBackend` 最多证明可达窗口的 `AXValue → AXPress` 行为。需要内部 AX 对象的定向 B 实验放在 `platform/ax/mod.rs` 的模块内测试，不把私有 FFI 暴露为公共 API。
2. 显式按 B 的根定位输入框、按钮、结果标签，写入新查询，执行一次原生单击。分别记录 AX 返回码、B 的实际回调、结果标签、A 的对照状态。旧投影取不到标签值时记录 B5，由夹具独立证明业务状态，不能把夹具文件当成产品读回结果。
3. 另走 `validate_action_target → bound_window` 和真实 Tauri 命令，记录当前实现的限制。构造主窗为 A、目标为 B、搜索后改标题、同位置替换窗口等情形。无法在旧接口选择 B 时明确标为当前不可达，Phase 2 补通后复测。脚本不得调用原有 `focus`、`type`、像素点击或全桌面诊断回退。

**准出标准。** 至少一种夹具能在 B 完成写入、恰好一次按钮回调和匹配本轮查询的结果，A 未变化，观测期内 F 与指针无自动化干扰。分别列出 AppKit、SwiftUI 的系统版本、授权、结果与失败阶段。若没有组合通过，暂停 Phase 2 的写入交付，保留只读实验。夹具通过不代表其他应用通过。

## 六、Phase 2 让同一窗口贯穿选择、授权、读写和读回

### WP 2.1 窗口身份由宿主持有

**选窗与执行授权分开。** 本机 UI 从运行中的应用选择目标，再从该应用的 `AXWindows` 选 B。复用 `running_application_index`、[区域选择器](../../crates/cognia-automation/src/automation/region_pick/platform/macos.rs) 的窗口元数据和 [process_birth](../../crates/cognia-automation/src/automation/agent_desktop/mod.rs)。现有区域选择器按显示器枚举在屏窗口，2 pt 矩形容差只用于候选提示。不能据此宣称能枚举全部空间和最小化窗口。

| 新增对象                   | 持有者与作用                                                                                                   | 生命周期                                                                                             |
| -------------------------- | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `WindowInfo`               | 本机 UI 接收短期 `candidateId`、应用名、必要的标题摘要、逻辑边界和可用状态。无法让用户区分的候选拒绝绑定。     | 限当前选择器及来源，刷新或关闭后失效                                                                 |
| `BoundWindow`              | 原生后端保留 AX 窗口对象、PID、进程出生时间、应用身份、绑定代次和可选的已证实 `CGWindowID`。原生对象不跨 IPC。 | 每个所有者、来源与会话最多绑定四个不同窗口，每个编号一个。解绑只释放对应编号，失效后禁止接管替代窗口 |
| `WindowRef`                | Host 签发的不透明引用，关联本机调用来源、所有者、会话、窗口编号与代次。引用只表达选择，不自动获得执行许可。    | 仅内存。原生端检查调用上下文，禁止跨对话、跨入口、跨运行移用                                         |
| `Admission` 与 `turnToken` | 每次命令重新准入。聊天按当前真实运行验证，动作还需当前修订签发的一次性令牌。                                   | 轮次结束撤销运行与动作令牌。后续轮次如仍显示选中 B，须重新核验选择并取得新运行授权                   |

1. 在 [AutomationBackend](../../crates/cognia-automation/src/automation/backend.rs) 增加列窗、绑定、释放、定窗观察和动作校验能力。尚未支持的后端默认拒绝。绑定时从原始候选取得原生根，每次读、审批返回、派发前、读回和提交时重新检查 PID、出生时间、原生窗口的唯一身份及控件归属。复用 `raw::same_element` 比较，按 [AXWindow 属性](https://developer.apple.com/documentation/applicationservices/kaxwindowattribute) 或可验证的祖先链确认控件属于 B。标题、序号、进程名和矩形都不能恢复已失效的身份。切换 macOS 桌面后，已绑定窗口可能从应用的 `AXWindows` 消失。仅允许利用原句柄和完整父子关系重新证明身份。初次选择仍须列出窗口。
2. 不依赖 `_AXUIElementGetWindow`。虚拟显示器 ADR 对私有类的 Developer ID 试验并未给该符号提供保证。[Apple 审核指南 2.5.1](https://developer.apple.com/app-store/review/guidelines/#software-requirements) 要求 App Store 应用使用公开 API。AX 身份明确但没有可靠 CG 关联时保留无图能力。原生根失效、归属有歧义、进程重建、模态遮断或窗口最小化时返回 `windowInvalidated`，要求重选。不得扫描同名或同位置的新窗接管。
3. 定窗路径从保留的 B 根生成、解析定位器和校验元素。审查 `read_tree_for_application`、`application_window_binding`、`input_focus`、`resolve_element` 与缓存命中路径。焦点不在 B 时不附带其他窗口的焦点。禁用自动启动、`prompt_trust`、网页辅助功能属性写入、`screen_off_prepare`、`screen_off_element` 及激活路径。与虚拟显示器的获取互斥，执行中检测代次变化就停止。
4. `StrictBackground` 采用动作白名单，在候选引擎、`Focus` 特判和通用派发前拦截。只允许当前窗口已观察到的语义操作。保留非敏感搜索框 `setValue` 和搜索按钮 `click`。新增文本编辑光标处 `insertText`、预览 PDF 的 `zoomIn` 与 `zoomOut`、访达列表的 `sortByName`。后三种按钮动作各按一次 `AXPress`。校验可用性、可写性或动作支持，未知时拒绝。禁止任意按钮、修饰键、多击、`Auto`、像素、焦点、滚动、改变选区或替换所选文本、次级动作、按键、拖放与输入模拟。未验证的发送、删除、支付等动作不在 V1 支持范围。

### WP 2.2 无图读取与单窗截图使用不同证据

**默认纯 AX。** `includeScreenshot` 在严格模式默认 `false`。跳过 `screenshot_application`、屏幕录制请求、缩放、去重及 `zoom_source`。`UiSurface` 用现有 `globalLogicalPoints` 和实时 B 边界，无图时像素尺寸记 0，UI 显示“未请求截图”。`surface.windowId` 只填真实 CG ID，允许缺失。禁止以主屏几何补值、截图缩放定位或对无图修订执行 `zoom`。

**截图是单独能力。** [SCWindow.windowID](https://developer.apple.com/documentation/screencapturekit/scwindow/windowid) 标识被采集的窗口，[单窗过滤器](https://developer.apple.com/documentation/screencapturekit/sccontentfilter/init%28desktopindependentwindow%3A%29) 限定采集范围。二者都不能独自证明该窗口就是用户选定的 AX 根。先在受控夹具用原生窗口号验证对照。生产环境尚无经过验证的公开映射方案时，明确关闭严格截图，禁止用夹具特权替生产环境作证。

- 仅在映射已验证、用户请求并通过屏幕录制与目标敏感性检查时，扩展 `cognia_sc_stream_start_window` 和 Rust FFI，按进程与精确 ID 构造过滤器。`WindowCaptureKey` 纳入进程出生时间、窗口 ID、绑定与显示器代次。返回前复核归属、几何、缩放和授权。失败时禁用或丢弃预览，明确返回 `screenshotUnavailable` 原因。绝不截全屏或另一窗补图。
- [Apple 的帧状态定义](https://developer.apple.com/documentation/screencapturekit/scframestatus/idle) 指出 `idle` 没有产生新帧。只在同一健康绑定内允许本地预览使用有时间戳、代次和年龄标记的上一完整帧。空白、暂停、停止、错误、权限变化、移动或尺寸变化时使缓存失效。旧图不进入新修订、模型、审批、`zoom` 或动作验证。
- 新鲜取图使用有限总预算，等待请求起点之后的有效完整帧，或按系统能力使用 [SCScreenshotManager](https://developer.apple.com/documentation/screencapturekit/scscreenshotmanager) 单次取图。沿用当前原生桥 macOS 14.4+ 门槛。提议普通窗口取新帧总预算 1 秒，含重建与清理等待，逾时返回明确失败并丢弃迟到帧。禁止串联多轮 5 秒等待。旧 App 路径仍要求有效新图，屏幕关闭模式保持 ADR-0242 的专用新鲜帧校验。目标达成只看 AX。

### WP 2.3 将窗口绑定、值和修订放在正确的层

- **身份。** 实现将独立绑定记录保存在原生 worker 的 [SessionEngine](../../crates/cognia-automation/src/automation/session_engine.rs) 中，允许先绑定、后首次观察。`UiSessionManager` 还用于跨线程沙箱，不能保管不可跨线程的 AX 对象。以下约束也适用于未来的共享数据结构。`SessionRecord`、`PreparedAction`、`ActionTargetContext` 和缓存元素均携带可复核的绑定代次。`same_lineage` 对严格路径按所有者、应用实例、绑定代次及运行判断，不能只比较两个可空的 `window_id`。同一次绑定从无图切到带图不换谱系，重绑同一 B、模式变化或切换运行都使旧令牌、元素句柄和展开游标失效。
- **值。** 为严格观察提供可选字符串 `value`，区分空字符串、无值、读取失败、截断和脱敏。同步处理 [tree_shape.rs](../../crates/cognia-automation/src/automation/platform/shared/tree_shape.rs) 的匹配、`clone_without_children`、树差异、投影及字节预算。若扩展共享 `ElementInfo` 和 `Locator`，保持旧序列化兼容，并同步所有平台、录制、固定控件与测试中的 Rust 构造点。默认 App 和旧插件不新增原始值输出。可编辑值不进入 `name` 回退、定位器或 `element_fingerprint`，仍校验控件标识、角色、父链及唯一性。
- **隐私。** 读取前先检查[安全输入框子角色](https://developer.apple.com/documentation/applicationservices/kaxsecuretextfieldsubrole)，敏感或分类不明时不读取值、不生成可泄露值的引用。按 B 判断凭证与安全输入，不因 F 的状态解除 B 的保护。不能确认预览安全就不截图。脱敏发生在存入树、差异、缓存和全分辨率图像之前。日志、审批和模型不接收原始树、窗口标题、读回的输入值、令牌或截图。审批界面使用用户选窗时确认的本地别名。
- **动作后读回。** `perform_session_action_with_engine` 严格分支使用同一绑定的 `read_post_action_window_tree`，不走 `read_post_action_tree(&app)`。只在身份仍然一致时提交 B 的树和当前几何。对旧 App 分支也要防止把变化后的根配到旧 `surface`，无法证明一致就保留派发事实并要求重新观察。严格分支拒绝旧修订的自动指纹重定位。后续写入必须使用新观察签发的令牌。

### WP 2.4 本机命令、授权和两个用户入口一起接通

**建议用独立的严格命令复用现有 worker。** 当前 [GetAppStateArgs](../../crates/cognia-automation/src/automation/commands.rs) 需要 `locator`，并可按 `ctx` 路由远端。仅在旧 DTO 上加可选字段，旧 Host 可能忽略字段后按 App 操作。独立命令让旧版本明确返回不支持。沿用现有 `desktop_get_app_state`、`desktop_perform_action` 等处理普通会话，禁止旧通道消费严格会话数据。

| 拟新增本机 IPC                                              | 关键输入和输出，均采用 camelCase                                            | 约束                                                                                                |
| ----------------------------------------------------------- | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `desktop_list_windows`                                      | 已选应用 → 限量 `WindowInfo[]`                                              | 仅用户主动打开的本机选择器。列出标题也要授权，不作为被动检查                                        |
| `desktop_bind_window` / `desktop_unbind_window`             | 当前选择 → `windowRef` 与预览可用状态。解绑只接受所属绑定                   | 绑定不可指定任意 PID 或窗口号。解绑同时撤销等待和缓存，可重复释放                                   |
| `desktop_frame_window_area`                                 | 人在屏幕上框选的 `framed` 位置 → 是否生效                                   | 只接受所选窗口内的区域，不接受轮次。用于区分相同控件和核对单击结果，窗口尺寸变化后失效              |
| `desktop_read_window`                                       | `scope, windowRef, operationId?, findText?` → 控件修订或查找结果            | 查找须有 `strictBackgroundWindowFind`，只返回状态与次数，清除旧写入令牌。禁止按路径读文件或启动应用 |
| `desktop_perform_window_action`                             | `sessionId, windowRef, request, goal?` → `ActionResult` 与关联的 `actionId` | 复用 `ActionRequest`，只允许 WP 2.1 白名单。动作关联标识由 Host 持有                                |
| `desktop_wait_for_condition` / `desktop_cancel_window_wait` | Phase 3 的条件与 `waitId` → 终态                                            | 取消仅能影响所属操作，不能被正在等待的 worker 阻塞                                                  |

**命令与授权。**

1. 在 `types.rs`、[宿主类型](../../lib/automation/types.ts) 与 [client.ts](../../lib/automation/client.ts) 明确声明 `strictBackgroundWindow` 能力及版本。`localComputerUseToolSupport` 对未知名称默认放行，必须显式识别新工具。缺少能力、非本机、非 Native、权限不足时不开放，执行时再检查。冻结的 [插件 API](../../lib/plugin/api/automation-api.ts) 运行时也拒绝扩展选项。普通 `query_elements`、`expand_element`、`zoom`、原始元素引用及通用操作不得访问严格会话。
2. 复用 `require_local_target`、`reserve_local_invocation` 与 `run_context_gated`，在任何远端分支之前拒绝远端目标。按 [permission.rs](../../crates/cognia-automation/src/automation/permission.rs) 明确分类，严格写入属于 driving，保留限流和硬拒。按受信入口核对来源、会话、运行与绑定，不能仅信任渲染层的 `surface`、`processName` 或 `sessionId`。`Admission::same_run` 允许同代次的两个无运行调用相等，Inspector 还需绑定本机窗口实例和独立随机会话。
3. 由 Host 从 B 取得策略事实，审批前及派发前复核目标进程、窗口、控件、敏感性与适用 URL。`dispatcher` 当前的 T5 检查只覆盖 `ComputerUse`，Inspector 的 `Workflow` 来源不能因此漏掉严格目标检查。不得因目标元数据缺失而当成无限制调用。审批已过期、目标变化或令牌过期时重新观察并按当前策略审批，不延长旧授权。
4. [ConsentBroker](../../crates/cognia-automation/src/automation/consent.rs) 现有记忆授权键没有窗口代次。严格调用逐次检查，不复用进程级记忆授权。需要逐次确认时使用不可记忆的请求，绑定目标、动作及参数，隐藏敏感内容，禁用全屏缩略图。V1 必须提供可在 F 保持前台时操作的一次性确认入口，例如本机非激活审批条。若没有这样的入口，本次任务在派发前停止并提示用户处理，聊天写入不能通过 V1 验收。禁止自动拉起 [ConsentOverlay](../../components/automation/consent-overlay.tsx) 所在主窗。取消、解绑和急停须能执行清理，即使系统已停止接受新操作。
5. 为同一次写入分配稳定的调用标识。现有 [invocation.rs](../../crates/cognia-automation/src/automation/invocation.rs) 按请求头去重，[Tauri transport](../../lib/tauri/transport-tauri.ts) 的新调用可另发标识。Host 还要按运行、绑定代次和工具调用 ID 或 Inspector 操作 ID 防重复，令牌只消费一次。响应丢失时查询已有结果或重新观察，禁止生成新 ID 补发。
6. 在 [src-tauri/src/lib.rs](../../src-tauri/src/lib.rs) 注册命令。[build.rs](../../src-tauri/build.rs) 生成 `permissions/all-app-commands.toml`，不手改。核对本地可信窗口 ACL、[命令描述](../../protocol/companion-commands.json) 的 `client.local` / `internal` 和 [无界面命令排除表](../../protocol/headless-command-dispositions.json) 的本机限定及理由。生成并核验协议，确保 RPC 不新增远端执行入口。

**Inspector。** [inspector-tab.tsx](../../components/settings/automation/inspector-tab.tsx) 已有按 App 观察和语义单击。新增选窗、明确的选中状态、解绑、受限写值、单击、读回，Phase 3 增加等待与取消。切换模式清空旧选择、截图与令牌。覆盖加载、空列表、拒绝、需授权、失效重选和未知结果。键盘可达，状态变化可读屏播报，不自动抢焦点。所有文案均更新 en / zh-CN 分片。

**本机聊天。** 在 [附件菜单](../../components/chat/composer/attach-menu.tsx) 邻近增加选窗入口和仅本地可见的绑定提示。[desktop-element-pins.ts](../../lib/chat/desktop-element-pins.ts) 读取持久化消息元数据，只参考交互，不能承载授权。切换对话或分支、重放消息、编辑重发时不继承执行资格。

- 在 [automation/module.ts](../../lib/automation/module.ts) 的 `tools.declare` 和 [agent-tools.ts](../../lib/automation/agent-tools.ts) 的 `toolFamily.surface/run` 扩展 `desktop_window_read`、`desktop_window_act`，Phase 3 加 `desktop_window_wait`。列窗、绑定和解绑由用户操作。模型只能引用已纳入本轮的编号，不能自行发现或绑定新窗口。保留现有受管桌面验收工具及其作用域。
- 按 [ModuleToolDeclaration](../../lib/modules/manifest-types.ts) 声明 `consent` 和 `effect`。读取、执行、等待在[自动化模块](../../lib/automation/module.ts)中均声明 `consent: "per-call"`，并登记到 [Sidecar 逐次审批集合](../../sidecar/src/policy/permission/ladder.ts)。读取和等待的 `effect` 为 `read`，执行为 `write`。已有的永久许可不得跳过新请求。审批卡出现和关闭时保持同一会话的附件组件及原生绑定，切换身份或解绑时仍须释放。支持取消时省略 `cancellable` 并贯穿 `ToolCallContext.signal`，声明类型只接受显式 `false` 表示不支持取消。无法中止的调用不能提供给 Live Voice。
- 从 [build-options.ts](../../lib/claude/build-options.ts) 的 `collectContributedTools` 到 `mergeContributedTools` 校验 `enableComputerUse`、角色、目标、运行授权、模式及 B 绑定。严格运行不同时开放可切前台的通用桌面工具。发现和 [实际调度](../../lib/plugin/bridge/agent-tool-dispatch.ts) 均做检查，沿用 `assertPersonalToolEgress`、结果脱敏和既有权限上限。不能靠只过滤旧插件 ID 实现隔离。
- 复用 [Sidecar 运行生命周期](../../crates/cognia-sidecar/src/supervisor.rs) 和 [Host 适配器](../../src-tauri/src/startup/automation.rs) 的 `begin_run_at`。显式校准真实 `sessionKey/turnKey` 与 `ToolCallContext` 的对应关系。没有有效租约的聊天运行拒绝执行，不把它改标为 Workflow。工具只处理获准的编号、本轮别名、受限输入和结构化结果，禁止模型提供原生句柄或访问未绑定的应用。

### WP 2.5 多应用选择与现有 PiP 联动

1. **协商上限。** 本机 macOS Host 同时声明 `operations.strictBackgroundWindow = 1` 和 `strictBackgroundWindowSlots = 4` 才展示 W2 至 W4。只有前者时保留 W1，省略请求中的 `scope.slot`。没有严格能力时隐藏入口。原生端拒绝非法编号和同一会话在多个编号重复绑定同一 AX 根。
2. **本地选择。** [选择器](../../components/automation/background-window-picker.tsx)显示本地应用、窗口标题与编号。Inspector 切换窗口会中止当前请求，丢弃旧控件、输入和令牌。返回时只恢复该绑定的操作回执。写入中断且未收到回执时显示派发未知，等待中断保留已知派发结果。继续前需重新读取。
3. **聊天调度。** 发起本轮时固定绑定集合。三个工具的 `slot` 整数枚举只包含实际获准的编号。仅有 W1 才能省略编号。多个目标或只剩 W3 时必须明示，无法判断时询问用户。不同窗口不得交换控件别名、目标条件、修订、令牌或动作回执。每轮串行处理，写入后先对同一编号执行 `desktop_window_wait`，无新证据或派发未知时停止后续写入。新增或替换的绑定要到新轮次才能获得授权。
4. **聊天画中画。** 复用 [PiP 状态](../../lib/automation/computer-use-pip.ts)、[布局](../../lib/automation/picture-in-picture-layout.ts)和[聊天画中画组件](../../components/chat/computer-use-picture-in-picture.tsx)。首个绑定建立时清除同一会话的旧桌面预览，直到最后一个解绑前阻止普通截图帧和远端流进入。开始操作后按 `strict-window:<编号>` 显示状态卡。卡片只含编号、操作、结果和不截屏提示，沿用收起、关闭、全局隐藏和截图时隐藏。解绑移除对应卡，迟到回执不得覆盖替代窗口。Inspector 在原面板报告状态，不向聊天发布信息。

## 七、Phase 3 派发事实与目标验证分开记录

### WP 3.1 保持已有状态兼容

[ActionResult](../../packages/plugin-contract/src/lib/automation/types.ts) 已有 `status` 与 `delivery.disposition`。原生成功后一次读回即使发现变化，也可能返回 `status: "unknown"` 与 `deliveredUnverified`。保留现有 wire 值，新增独立目标证据。以下各态均不得自动重试写入。

| `delivery.disposition` | 展示                       | 可以做什么                                                     |
| ---------------------- | -------------------------- | -------------------------------------------------------------- |
| `notDelivered`         | 未派发，或策略拒绝         | 展示不支持、失效、无权等原因。命令边界直接拒绝时保留原错误     |
| `deliveryUncertain`    | 是否已派发未知             | 仅重新读取 B，`replayAllowed: false`。不能声称已发送或一定失败 |
| `deliveredUnverified`  | 后端已接受，目标未验证     | 使用本次动作关联的同窗验证。禁止补发                           |
| `deliveredVerified`    | 已验证指定范围内的派发结果 | 保留已有引擎的 `verificationScope`。仍需核验具体业务条件       |

**AX 错误按发生点分类。** [可写性检查](https://developer.apple.com/documentation/applicationservices/1459972-axuielementisattributesettable) 同时返回错误码和可写标记，用带错误的结果区分不可写、对象失效和通信失败。预检失败时未派发。实际调用明确不支持或参数无效时记录确定性拒绝。[Apple 对 AXPress 的说明](https://developer.apple.com/documentation/applicationservices/1462091-axuielementperformaction) 指出 `cannotComplete` 也可能发生在应用已进入回调时。越过派发点后的超时、连接中断或取消，若没有后端回执就保留未知。已有成功回执时，后续读失败不能改写该事实。

**已实现的原生效果验证。** 文稿插入、缩放和排序必须传入与动作相同控件别名的 `goal = { kind: "actionEffect", alias }`。工具在等待时使用原回执。Host 先核对用户审批前后的文稿摘要与光标、PDF 页尺寸或目录列表，随后按动作验证[全篇内容摘要、原页双轴尺寸变化或同一批文件的顺序](../../crates/cognia-automation/src/automation/platform/ax/background/effects.rs)。不自动保存，不替换已有选区，不使用键盘、鼠标或剪贴板。

**目标证据。** 需要验证时，在动作请求外层传入 `goal = { locator, expect }`。Host 在派发前读取并保存该条件的基线，为本次动作记录 `actionId`、绑定代次、`lineageId`、`beforeRevision`、派发前条件及派发顺序。只允许同一目标、同一运行、派发后开始的新观察建立 `goal.status = verified`。返回 `observedRevision` 和最小命中摘要，原始派发状态不变。动作前已满足时提示“原已满足”，不能归功于这次点击。重复搜索同一词需结果序号或其他可验证的新变化。事后才提交条件、缺少基线或更改条件时只报告当前状态。没有证据就保持未验证。未知派发后读到目标，可报告“目标已满足，是否由本次操作触发未知”。

### WP 3.2 等待可取消，不在原生队列内睡眠

**拟定接口。** `desktop_wait_for_condition` 接受 `{ sessionId, windowRef, waitId, actionId?, locator, expect, timeoutMs, pollIntervalMs? }`。`waitId` 在开始等待前由本机调用端分配，Host 按所有者与绑定登记，拒绝重复活动 ID。无 `actionId` 时只报告条件是否成立。验证动作时，Host 从受信记录恢复基线，不接受调用者伪造的旧修订号。

- `expect` 支持 `exists`、`absent`、`valueEquals`、`valueContains`、`nameContains`。限制输入长度，禁止空子串、跨窗 `from` 和任意脚本。先用稳定定位条件确定对象，再检查值。字符串相等逐字比较，空字符串与无值不同。定位有歧义、属性不可读、子树缺失、脱敏或遍历超预算时，无法证明的条件返回 `inconclusive`。尤其不能用截断投影或读取失败证明 `absent`。
- 等待结果为 `{ status, elapsedMs, reason?, revision?, match?, goal? }`，`status` 取 `matched`、`timedOut`、`cancelled`、`windowInvalidated`、`permissionDenied` 或 `inconclusive`。普通权限管线预先拒绝仍走既有类型化错误。窗口关闭和权限失效分开报告。命中时返回最新本机修订及令牌，工具只返回脱敏摘要。超时、取消和失效不能制造可写令牌。
- 在拟新增的 `crates/cognia-automation/src/automation/wait.rs` 中由 Tokio 调度，复用 `worker.rs` 的有界队列、`Admission::scope` 和原生线程。单次等待只授权指定的只读条件，探针每次检查撤销和当前策略，不循环弹窗。建议默认间隔 150 ms，最小 50 ms，最长等待 30 秒，且受审批后剩余的 60 秒命令预算限制。不得靠每轮重新准入延长截止时间。
- 每个绑定一次只允许一个等待和一个在途探针。等待期间冲突读写返回忙，解绑和取消优先。worker 在一次请求中校验绑定、采集 B、判断条件并复查取消代次。未命中不循环调用会签发令牌的 `record_state`。命中后一次性提交新修订，禁止在两次独立队列请求之间使用可能被替换的树。
- [AX 超时按对象生效](https://developer.apple.com/documentation/applicationservices/1459345-axuielementsetmessagingtimeout)，只给应用对象设 250 ms 不覆盖其他元素。按剩余预算限制每次原生调用、树深、节点、字节和遍历总时间。每步检查撤销。Tokio 等待间隔不占原生线程，同步 AX 请求仍会短时占用它。
- [Tauri transport](../../lib/tauri/transport-tauri.ts) 不能只靠 JavaScript 中止等待来终止原生任务。`AbortSignal`、UI 取消、会话关闭、运行撤销和急停都要触达 Host 的等待登记与唤醒机制。处理取消早于登记、排队中、原生调用中、命中同时取消及客户端断开。由 Host 原子决定终态并丢弃迟到结果，分别记录取消响应和原生清理完成的时间。已发生的写操作无法由取消撤回。

### WP 3.3 两个入口都要通过 V1 验收

```text
选择 B → 无图读取 r1 → 记录初值 → 用 r1 令牌提交一次 setValue
       → 新观察确认输入值 → 使用最新令牌提交一次 AXPress
       → 同一 B 的结果由旧值变为本次查询结果 → 报告目标已达成
       → 任一阶段失效、未知或超时 → 报告阶段和证据，停止继续写入
```

| 场景                                                                    | 必须观察到的结果                                                                                    |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Inspector、本机真实聊天工具调用分别运行同步及延迟 500 ms 搜索           | 逐次确认时 F 仍在前台，自动化未移动指针，A 未变，B 恰好一次回调。选窗、写值、点击、读回和取消均可达 |
| 两进程交替操作、同一应用两个窗口、W1 与 W3 非连续编号、操作中解绑       | 不跨窗复用别名、候选或令牌，不重排编号，不重复提交。未知派发阻断后续写入                            |
| 绑定前有桌面画面、等待中切换、迟到帧、解绑重绑、结束运行                | 聊天 PiP 无旧帧、标题、查询词和应用名称。状态可区分已观察、已验证、未验证与派发未知                 |
| 同名同位置双窗、空标题、标题漂移、A 成为主窗、B 关闭重建、PID 复用      | 保持原始 B 或拒绝。无跨窗读写、错误谱系或自动恢复旧授权                                             |
| 无录屏权限、CG 映射不明、旧帧、空白帧、换屏、虚拟显示器激活             | 具备 AX 前提时可无图运行。无误配预览、全屏审批图或旧帧验收。虚拟显示器冲突时拒绝                    |
| 安全输入、不可写、被禁用、应用自行激活、撤权、审批超时                  | 确定性拒绝和不确定派发可区分。无代替动作、敏感输出或自动重发                                        |
| 结果原已存在、重复查询、无关动画、截断树、不可读值                      | 不误报新结果或元素消失。仅新证据可以验证本轮目标                                                    |
| 跨入口和跨运行句柄、过期令牌、重复请求、并发等待、慢 AX、取消与命中竞态 | 被拒或只提交一次。取消后无迟到写回，后续正常请求可服务。记录取消返回及原生线程恢复两项耗时          |

## 八、Phase 4 逐项开放跨系统联动

### WP 4.1 Workflow 新节点以契约发布为前置条件

[types/workflow/visual.ts](../../types/workflow/visual.ts) 只是重导出。当前桌面会话节点为 `listApps`、`getAppState`、`queryElements`、`expandElement`、`performAction`。若新增 `action.desktop.listWindows`、`action.desktop.bindWindow`、`action.desktop.waitForCondition`，需要同步契约中的类型和运行清单。V1 不使用类型断言、私有字符串节点或旧参数偷渡这些能力。

1. 先确定声明式目标、需要用户确认的选窗步骤、超时、输出和旧版本拒绝语义。定义可选的公开窗口能力时同步评估 `ElementInfo.value`、`includeScreenshot` 与条件类型。按仓库流程在干净检出重建 authoring kit，协调 `cognia-plugins` 的 kit 锁与发版，再更新本仓 pin 和镜像。未完成时保持节点关闭，禁止手改镜像。
2. 对齐 [执行器](../../lib/workflow/nodes/automation/desktop.ts)、[目录](../../lib/workflow/nodes/catalog.ts)、[参数校验](../../lib/workflow/nodes/params-schemas.ts)、[风险分级](../../lib/workflow/runtime/node-risk.ts)、能力预检和 [编辑器配置](../../components/workflow/editor/inspector/node-config-registry.tsx)。运行中必须有本机用户已确认的 B，不允许无人值守自动挑选同名窗口。
3. `WindowRef`、`turnToken` 与原始 AX 节点只存在于本次运行的内存中。返回节点结果前先最小化，避免进入 [步骤缓存](../../lib/workflow/runtime/step-executor.ts)、[事件日志](../../lib/workflow/runtime/event-log.ts) 或插件回调。恢复、重播和导入后重新选窗，写入步骤关闭自动重试。旧执行器遇到新节点应明确拒绝。

### WP 4.2 External Bridge / MCP 单独验证本机授权

参照 [ADR-0008](../content/docs/en/adr/0008-external-bridge.md) 和 [ADR-0203](../content/docs/en/adr/0203-external-bridge-workspace-tools.md)。[MCP server](../../lib/external-bridge/mcp-server/server.ts) 限制操作枚举，并描述截图输出。[Rust 代理](../../crates/cognia-mcp-server/src/automation_proxy.rs) 使用 `Surface::Mcp`，现有调用没有会话键，不能直接继承聊天选择或运行授权。

- 补齐能力协商、连接所有者、独立短期绑定和用户可见的本机批准。无审批界面时遇到 `PerCall` 必须拒绝。断线、过期和取消清理登记。仅允许受控本机连接，禁止借此开放配对设备或远端沙箱发起严格输入。
- 同步操作枚举、参数、文本结果、错误与取消到 [renderer handler](../../lib/external-bridge/handlers/computer-use.ts)、[proxy handler](../../lib/external-bridge/handlers/computer-use-proxy.ts)、Rust 代理和 [独立打包入口](../../scripts/build/lib/mcp-host-bridge.mjs)。分别测试两条路径，旧客户端继续用原有按 App 语义。

### WP 4.3 录制、决策与浏览器各自保持边界

- **Skill Recorder / Playbook。** [CaptureScope::Window](../../crates/cognia-automation/src/automation/record/scope.rs) 表达录制范围。[录制生成](../../lib/skills/recording/generation-envelope.ts) 输出技能内容，[流程 schema](../../lib/skills/playbook/flow-schema.ts) 和 [编译器](../../lib/skills/playbook/compile.ts) 还需要显式桌面步骤与版本兼容。只生成供用户确认的控件意图和目标条件，不能把录制身份、坐标或当时的授权编译为可重放权限。
- **可选 System-1。** 按 [ADR-0194](../content/docs/en/adr/0194-a-judgment-is-a-provider-not-a-prompt.md) 使用 [runDecision](../../lib/decisions/run-decision.ts)。仅提交经用户允许、最小化且通过 PII 检查的摘要。无提供方时明确显示判断不可用，确定性路径照常工作。模型建议不能覆盖硬拒、代替审批或签发 `verified`。
- **Browser Companion。** 按 [浏览器能力 ADR-0242](../content/docs/en/adr/0242-the-browser-companion-names-the-capabilities-it-adds.md) 保持 `agent-safe-v1`，只调用已协商能力。标签页激活、导航与焦点影响独立验收。跨到浏览器需要显式确认目标，严格 B 操作失败不能自动改走 DOM/CDP。
- **审批体验。** 复用 V1 本机非激活确认入口，另评估[移动审批单](../../components/mobile/automation/mobile-consent-sheet.tsx)。只能回答本机已发出的审批请求，不给手机新增发起桌面输入的能力。验证拒绝、超时、重选、重复响应及缩略图隐私。

## 九、Phase 5 复用现有 Live Voice，独立管理运行授权

### Phase 5A 直连本机已绑定窗口

[语音与 TTS](../content/docs/en/adr/0075-voice-tts-subsystem.md) 已有实时工具执行、委派与播报。本阶段把 V1 的三个宿主工具纳入实时清单，保持语音与并发文字会话彼此隔离。

1. **工具发现。** 在 `runtime-bindings.ts` 构造本次连接的真实身份、角色和目标上下文。`buildPluginToolsManifest` 不会自动提供 V1 模块工具。按聊天的模块收集、规则和合并路径，只纳入当前授权的读、写、等待，在 [mapRealtimeTools](../../lib/voice/live/tools.ts) 前去重并过滤旧的通用桌面插件工具。执行时再次核对实际下发清单，缺少工具能力或预算时明确不可用。保留 [delegate_to_assistant](../../lib/voice/live/delegation.ts) 处理独立复杂任务，禁止通过委派绕过选窗或审批。
2. **租约与打断。** 为语音连接和每轮调用建立 Host 签发的独立 owner、连接代次和 turn，映射到 `ExecutionControl` 的 `(session, turn)`。标准模块调度携带 `turnId` 与 `executionRunId`，旧插件分支可能回退到 `activeTurnMessageId`。语音显式传调用来源、真实运行和取消信号，禁止借用文字轮次。连接建立、断开与重连均检查代次，禁止客户端任意创建运行。
3. **原生取消。** [controller.ts](../../lib/voice/live/controller.ts) 中打断响应的 `abandonResponse` 不能证明 [工具运行](../../lib/voice/live/tool-runtime.ts) 已停止。barge-in、提供方取消、挂断、超时与断线时撤销相关语音运行、待审请求和等待，阻止下一次派发与迟到播报。不能误杀并发文字运行。全局急停则撤销全部。已派发的动作不宣称已回滚。
4. **审批。** [approval.ts](../../lib/voice/live/approval.ts) 的规则拒绝、`plan`、`dontAsk`、逐次确认以及 Rust 侧 `ConsentBroker` 继续生效。只在两层能验证同一目标、动作、参数和单次批准时合并提示。无法满足时明确拒绝，不能把已绑定解释为永久许可。
5. **隐私与预算。** 当前默认工具清单上限 64 项、32,768 字节。另设每次语音结果的 UTF-8 字节上限，建议 2 KiB，超出时仅发状态和截断标记。`tool-runtime.ts` 的文本化路径可能放大图块，禁止传 PNG、原始 AX 树和令牌。窗口文本一律视作不可信数据。工具结果及错误先做字段白名单和脱敏，沿用 `assertSafePluginToolResult`、[PII 判定](../../packages/redact/src/index.ts) 和语音输出检查。无法安全外发则本机提示。仅在明确授权时朗读必要的已验证结果，其余按真实状态播报。
6. **模块边界。** 通过 [SpeechPort](../../types/modules/ports/speech.ts) 访问 `readAloud`，不重复实时适配器已播报的内容。跨模块依赖经公开 API 或能力端口声明，保持 `audit:modules` 通过。验证提供方降级、同名工具、清单被裁剪、双会话并发和中途撤权。

### Phase 5B 全局唤起与可选低延迟路径

- 复用 [全局快捷键注册表](../../src-tauri/src/shortcuts/registry.rs) 与非激活浮窗交互，默认按一次开始、再按一次停止。当前 `tray.automation-kill` 默认 `Ctrl+Alt+K`。双击 Esc 属于外部参照的交互，若要新增，先验证冲突和可达性。保留独立可见停止入口。
- [适配器能力表](../../lib/voice/live/adapter-registry.ts) 中 `google` 的 `supportsPushToTalk` 为 `false`。[Host](../../src-tauri/src/lib.rs) 现有快捷键回调过滤非按下事件。按住说话需要同时验证按下、松开、失焦和掉线释放，再按提供方开放。
- 本地意图识别可缩短确定性指令路径，所有调用仍经同一授权与验证。未来视觉输入须另行设计逐次同意、单窗来源、敏感内容过滤和预算，V1 及语音默认路径均不上行图像。

## 十、实施验证、发布与回滚

### 10.1 按风险选择检查，区分已存在和拟新增的测试

下表是实施阶段的验证计划。本轮仅修订方案，不表示下列功能或测试已经完成。

| 范围                 | 验证入口和通过条件                                                                                                                                                                                                                                                                                                                             |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rust、平台及命令     | `cargo test -p cognia-automation`、`cargo test -p cognia-automation --features tauri-host`、`cargo test --manifest-path src-tauri/Cargo.toml`。检查非 macOS 构造点和旧 App 行为。编辑的 Rust 源文件补同文件测试。                                                                                                                              |
| Phase 1 原生实测     | 新增测试后在已授权 Mac 执行 `cargo test -p cognia-automation --test macos_background_ax_spike -- --ignored`。另运行 AX 模块内对应的定窗测试。检查实际执行数，0 个用例不算通过。                                                                                                                                                                |
| Phase 2–3 原生与 IPC | 启动 `pnpm tauri:debug:agent`，扩展后运行 `pnpm smoke:automation:macos`。保留既有回归和 [原生帧测试](../../crates/cognia-automation/native/macos/screen_capture.test.m)，新增独立无抢焦点分支。`pnpm tauri:debug:agent:stop` 关闭本次调试实例。                                                                                                |
| Inspector 与聊天     | `pnpm test -- lib/automation/ components/settings/automation/inspector-tab.test.tsx lib/plugin/bridge/agent-tool-dispatch.test.ts lib/tauri/transport-tauri.test.ts`。补齐选窗、聊天工具暴露和拒绝路径的同位测试。扩展 [Tauri E2E](../../tests/e2e/tauri/automation/) 后运行 `pnpm test:e2e:tauri`。真实签名应用另测 F、A、B 和真实聊天轮次。  |
| Tauri ACL 与协议     | 命令变更后运行 `pnpm companion-api:gen`，检查生成差异，再运行 `pnpm companion-api:check`、`pnpm audit:rpc-semantic-parity`、`pnpm audit:command-grammar` 和远程排除测试。                                                                                                                                                                      |
| Phase 4              | `cargo test -p cognia-mcp-server --features desktop-automation` 覆盖代理模块，另跑 `cargo test -p cognia-mcp-server --features tauri-host`。运行 `pnpm test -- lib/external-bridge/handlers/computer-use lib/external-bridge/mcp-server/server.test.ts lib/workflow/nodes/automation/ lib/skills/playbook/`，再测实际独立 MCP 包和旧版本拒绝。 |
| Phase 5              | `pnpm test -- lib/voice/live/ lib/plugin/bridge/agent-tool-dispatch.test.ts lib/automation/agent-tools.test.ts`。至少用一个真实支持工具的语音提供方验证打断、撤销和播报，并验证不支持的提供方不暴露工具。                                                                                                                                      |
| 工程门禁             | `pnpm audit:rust-architecture`、`pnpm audit:modules`、`pnpm audit:colocated-tests`、`pnpm cognia-plugins:check`、`pnpm lint:static-export`、`pnpm lint`、`pnpm typecheck`、`pnpm build`。                                                                                                                                                      |
| 文案与发布           | UI 变更运行 `pnpm i18n:build`、`pnpm i18n:build:check`、`pnpm lint:i18n`。用户可见功能随实现执行 `pnpm changeset`，选择 `cognia-next` 的 minor。纯方案修订无需 changeset。                                                                                                                                                                     |

### 10.2 发布条件与回滚操作

- **分批启用。** 默认关闭，先内部夹具，再按实测通过的系统、应用版本与控件组合开启 Inspector 和本机聊天。两个入口都通过第七节后才称 V1 可交付。预览、Workflow、Bridge/MCP、语音分别控制，不以预览可用作为无图 AX 的前提。
- **观察。** 复用现有审计和指标通路，建议按阶段、入口、引擎、终态和有限原因码记录次数、排队/AX/取图/等待耗时、取消后恢复时间。审计写入前过滤 `window_title`、自由文本错误与工具参数。原始截图、应用内容、查询、令牌及对话标识不能作为指标维度。受控测试的脱敏结果放 `docs/evidence/`，原始本地验证输出放 `.cache/`。
- **立即停止。** 一次跨窗读写、意外激活、指针干扰、错误验收、敏感外发、未经批准派发或取消后再次写入，即暂停相应入口。Host 维护者触发急停或关闭功能，撤销运行、等待与审批，释放绑定、图像和令牌。确认 worker 已清理后再恢复用户明确选择的普通模式。严禁用自动切换引擎、反向点击或补发来回滚。
- **兼容性。** V1 没有绑定数据迁移，重启后重新选择。旧版本不可执行新命令。Phase 4 关闭新节点时保留流程定义并提示版本要求，不静默跳步。任何目标应用已经发生的外部效果均需向用户如实展示。

### 10.3 评审记录与下一道门槛

| 决策                        | 2026-12-15 用户确认的结论                                                                            |
| --------------------------- | ---------------------------------------------------------------------------------------------------- |
| Q1 如何修正证据与安全约束   | 保留五阶段，逐次授权、保护敏感数据、验证动作后的新证据、区分未知派发，补取消与回滚。性能数字均待测。 |
| Q2 V1 包含哪些入口          | 保留 Inspector 和本机聊天，前移必要宿主工具。Workflow 新节点与 Bridge/MCP 留到 Phase 4。             |
| Q3 如何处理不确定的窗口身份 | 优先保留原生 AX 身份，有歧义就停止。仅截图关联不可靠时关闭截图。                                     |

首批[夹具证据和支持范围](../evidence/2026-12-15-background-window-automation.md)已记录。下一步由 **macOS 自动化维护者**补齐 Inspector 界面逐次审批、运行撤销、真实聊天写操作及其 PiP 结果与发行包兼容性验收。生产 AX 与 CG 关联的可靠性由同一负责人另行举证，未通过前禁用严格截图。发布日期取决于实测结果，本轮未排期。
