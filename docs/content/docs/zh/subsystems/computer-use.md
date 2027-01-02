---
title: Computer Use
description: 让 Agent 操作宿主桌面。模型驱动的 revision-bound app session、检查每个动作的五层防御、仅在内存中保留限时授权的 HITL 同意代理，以及底层的 sandbox crate。
---

# Computer Use

<Status variant="beta">Beta · ADR-0020 · 策略层来自 ADR-0028 Phase 5</Status>

<TLDR>
  `computer_use` 工具**无法**被进程沙箱化，因为它必须驱动宿主 UI。
  因此，系统采用分层防御。模型的意图在转成真实点击之前，必须通过**五道检查**：
  按接口面取键的三级权限（`Off` / `Whitelist` / `PerCall`）、HITL 同意代理、只追加的审计日志、
  按角色的工具 id 过滤，以及按动作的策略。用户发出的同意授权**仅存于内存** ——
  应用退出与触发 kill switch 时即失效，且永不落盘。这是刻意为之：
  限时授权允许远程操作者在指定时段内操作，不会留下长期有效的授权。
</TLDR>

<StatGrid>
  <Stat label="防御层数" value="5" hint="权限 · 同意 · 审计 · 角色过滤 · 策略" />
  <Stat label="模型工具" value="9" hint="plugins/computer-use · app session + zoom + wait + OCR 兜底" />
  <Stat label="Rust 模块" value="160" hint="crates/cognia-automation/src · automation + sandbox + cua_sandbox" />
  <Stat label="前端模块" value="37" hint="lib/automation · 非测试 .ts" />
  <Stat label="授权时长" value="15 / 30 / 60" hint="分钟；默认 30，上限 60" />
  <Stat label="同意超时" value="90s" hint="默认值；夹在 5s–115s" />
  <Stat label="审计上限" value="5000" hint="AUTOMATION_AUDIT_CAP" />
</StatGrid>

设计动机见 [ADR-0020](../adr/0020-computer-use-completeness)。按动作的策略层是后来随 ADR-0028 Phase 5 加入的。

## 五道关卡

| # | 层 | 位置 | 决定什么 |
| --- | --- | --- | --- |
| 1 | **权限层级** | `automation/permission.rs` | `Off` / `Whitelist` / `PerCall`，按 `Surface` 取键 |
| 2 | **同意代理** | `automation/consent.rs` | `PerCall` 层级下的人在环审批 |
| 3 | **审计日志** | `automation/audit.rs` | 只追加地记录实际执行了什么 |
| 4 | **角色过滤** | `Character.computerUseSettings.allowedToolIds` | 该角色究竟能用哪些工具：未设置表示全部，空列表表示一个都不给 |
| 5 | **按动作策略** | `automation/policy.rs` | 对动作本身的约束 |

第 5 层在同意解析完成后**紧接着**运行，返回 Allow / Deny。一条策略是一组约束 ——「只能操作 Chrome」「永不点击密码管理器所在的屏幕区域」「目标 URL 必须匹配 `^https://`」——存放在 `AppSettings.automationPolicy`，因此高级用户可从「设置 → 沙箱 → 按动作策略」卡片编辑。空策略即表示不附加额外约束。

## 同意是限时的，不是被记住的

`PerCall` 流程是 Rust 与渲染端之间的一次 oneshot 往返：

1. 某个 Tauri 命令解析出 `Decision::RequireConsent { prompt }`。
2. `ConsentBroker::request` 先在 `session_grants` 中查找匹配 `(session_key, surface, command, plugin_id, process_name)` 元组且未过期的「始终允许」——命中则立即解析为 `Allow`。
3. 否则生成一个 UUID、注册 oneshot sender、发出携带 `{ id, prompt, timeoutMs, action }` 的 `automation:consent-request` 事件，并等待响应直至超时。`action` 说明这次桌面操作要做什么、作用在哪个控件上；其中要输入的文字只会以长度出现。
4. `components/automation/consent-overlay.tsx`（桌面）与 `components/mobile/automation/mobile-consent-sheet.tsx`（移动端）渲染**允许一次 / N 分钟内不再询问 / 拒绝**，随后调用 `automation_consent_respond(id, allow, persist, grantDurationMs)`。主机收到答复之前，提示会一直保留。接替上一条出现的提示，要等用户转向它之后才接受答复（`useDecisionHold`），因此双击的后半下不会批准一条没人看过的请求。
5. `ConsentBroker::resolve` 兑现该 oneshot。若 `persist === true`，还会在 `session_grants` 写入一条带过期时间的记录，使后续匹配的调用在其失效前跳过 UI。
6. 无论请求如何结束（已答复、已过期，或因停止而撤回），`automation:consent-settled` 都会在每台设备上关闭对应的提示。

时长是一个封闭集合 —— 15、30 或 60 分钟（`CONSENT_GRANT_DURATIONS_MS`），默认 30、上限 60。每次都必须单独批准的调用（`oneShot`）不提供这些时长。请求超时默认 90 秒，限制在 5–115 秒之间。依赖精确屏幕坐标的请求会更早结束，赶在它所依据的画面过期之前。授权永不写入文件 —— 持久授权是 `Whitelist` 层级的职责。

## 设置按补丁保存，开关不是设置

`automation_settings_set` 接收一个合并补丁（RFC 7396），只包含要修改的字段，因此两个面板或两台设备同时保存时，双方的修改都会保留。它拒绝 `enabled`。开启自动化是操作者在紧急停止之后主动恢复，要走 `automation_set_enabled`；如果期间又发生了一次停止，自动化会保持关闭。已经生效但没能写入磁盘的修改会带着 `saveError` 返回。`automation_halt_status` 说明一次停止还有什么没有放开：正在进行的输入、熄屏模式或录制。

## 模型真正驱动的：revision-bound app session

这里没有 `computer(action, coordinate)` 这样的工具。模型一次读一个应用，并针对它的一个编号 revision 行动，这正是让「点在过期画面上」变得可检测而不是静默发生的原因。`get_app_state` 返回的 revision 携带可访问性树投影、与上一版的 diff、一帧画面，以及一个一次性 `turnToken`。`perform_action` 花掉这个 token，作用于**元素句柄**（经可访问性 API 下发，扛得住布局变化）或**像素目标**（它同时携带自己被测量时的画面尺寸，因此针对一张 session 已经翻过去的画面所做的点击会被拒绝，而不是落在意料之外的位置）。`strategy` 在 `semantic` / `pixel` / `auto` 之间选择。

| 工具 | 作用 |
| --- | --- |
| `get_app_state` | 某个应用的一个 revision：树投影、diff、画面、`turnToken` |
| `list_apps` | 有哪些目标可选：正在运行的应用，以及每个应用的窗口 |
| `query_elements` | 在当前 revision 内按 locator 搜索 |
| `expand_element` | 对被截断的子树继续翻页 |
| `perform_action` | 八种动作词汇，作用于句柄或像素 |
| `zoom` | 裁剪当前 revision 那一帧的一个区域 |
| `wait` | 等 UI 稳定后再读 |
| `find_text` / `click_text` | 对所观察窗口的 OCR 兜底，用于树看不见的东西 |

`find_text` 和 `click_text` 读取某个 revision 的画面，因此没有 app session 的电脑即使能截图，也不会提供它们。

### 选哪个实例、哪个窗口

定位方式只写应用，无法区分同时运行的两个实例。匹配到多个时，`get_app_state` 会拒绝，并列出它们的进程号。`options.processId` 指定实例，再加 `options.windowId` 可以指定它的一个窗口，窗口号来自 `list_apps` 或之前 revision 的 `surface`。指定的对象已经不在时，调用失败，绝不会改读另一个。

`options.allowLaunch` 会启动没有运行的应用。启动慢、窗口还没出现时，调用返回错误；再次请求会继续等它，应用只启动一次（`automation/platform/shared/launch.rs`）。在启动之前就被停止的调用不会启动任何东西。

### 一次动作如何说明自己的结果

`perform_action` 只回答已知的事实，读取它的唯一位置是 `lib/automation/action-outcome.ts` 的 `actionOutcome`：

- **已验证**：看到了效果。
- **已发送**：系统接受了动作，但没有人看到效果。这是点击的正常结果，下一个 revision 会显示之后的状态。
- **不确定**：可能到达了应用，也可能没有，例如中途被停止。
- **未发送**：没有任何内容到达应用，并说明原因。

对「不确定」和「未发送」，工作流步骤会失败，由它的错误分支决定怎么做，且绝不自动重复。较早的元素句柄，只有在给出之后的每个完整 revision 里都恰好对应一个控件时才会被接受，否则调用方必须重新观察。


动作契约只写一次，以 zod 形式落在 `lib/automation/action-schemas.ts`，同时服务于工具发布的 JSON Schema、TypeScript 类型，以及一个从 `session.rs` 读取 Rust `UiAction` 枚举的 parity 测试，两侧因此不会各走各的。

画面经 `lib/automation/model-frame.ts` 以 MCP `image` 块离开，而不是 stringify 后的 base64。JSON 那一半保留截图尺寸、丢掉 bytes，因为像素目标要靠这些尺寸校验。同一份投影同时服务应用内工具与 External Bridge 的 `computer_use`。

### 后台窗口里的相同控件

由人选定的后台窗口（`desktop_window_read`、`_act`、`_wait`，仅 macOS）只向模型提供不含内容的别名、角色和可用动作，从不提供窗口里的文字。因此两个搜索按钮，或几处都可能显示结果的文字，在模型看来完全一样。系统不会去猜：

- 相同的控件会标上 `unclear`，并且没有可用动作。
- 如果结果可能出现在几处文字中的任意一处，单击不会发出（`result_area_needed`）。

这时由人在窗口上框出一块区域，入口是附件菜单或检查器里的「框选区域」。相同控件中，落在区域内的那一个恢复动作。这块区域也用来核对单击结果：区域内的任何文字都算，包括应用重新生成的文字。单击之前就已存在的文字不能证明任何事。

框选沿用「框选屏幕区域」，所以需要先打开它的开关。框选只留下位置，不保存画面。区域跟随窗口移动，窗口大小改变后失效。设置区域和对该窗口的其他操作一样，需要单独确认。

## 降采样不花代价，因为 zoom 读的是原生帧

截图降采样（设置 → 自动化 → 行为，默认 1280x800）约束的是交给调用方的那一帧。采集会分成两份：展示帧按该预算缩放，`UiSurface.pixelWidth` / `pixelHeight` 描述的就是**它**，从而让穿过 session 的每个像素坐标都说同一种语言；原生分辨率的那份则作为 session 的 zoom 取材保留。

这正是降采样不花代价的原因。`zoom` 裁的是原生帧而非展示帧，于是基础帧保持便宜，细节仍然可以一区一区拿回来。`ZoomedRegion` 用展示帧的坐标汇报 `region`，并以 `scale` 表示每个 region 像素对应多少裁剪像素，因此在 zoom 里量出的点按 `region.origin + cropPoint / scale` 映射回去。没有发生缩放时 `scale` 为 1，映射退化为「加上原点」。

凭据窗口遮蔽（ADR-0020 W1）作用在采集处而非返回途中，因此 session 存下的那一帧本身就是遮蔽后的。只遮蔽即将返回的那个 revision，会导致密码框在 `get_app_state` 里被涂黑，却在针对同一 revision 的下一次 `zoom` 中被原样交回。

## 限流

`PermissionGate::check_rate` 把驱动类调用限制在每分钟 150 次，并拒绝同一调用方连续 20 次同签名（命令、进程、窗口、点击坐标）的调用，期间一旦有进展就重新计数。读永不限流：饿死 `get_app_state` 恰好会拿走 agent 发现自己卡住所需的那份反馈。kill switch 会重置这个窗口，新一轮运行不会被上一轮的预算拒掉。

## 熄屏角色

`Character.computerUseSettings.screenOffMode` 把角色在本机上的操作移到虚拟显示器上（[ADR-0242](../adr/0242-macos-screen-off-virtual-display)）。`automation-api.ts` 在该会话自己的本机调用上写入这个标记。每次调用时，`virtual_display/screen_use.rs` 负责启用显示器，确认截图和输入都在它上面，并且不让任何使用主屏的调用同时执行。显示器无法使用时，调用会失败并说明原因，绝不退回主屏。显示器会为同一次运行的下一个调用保留，并在别人使用主屏之前撤除。目标在沙箱或托管桌面时不受影响。

## 一个会话只用一个窗口

可以让一个会话只使用这台电脑上的一个窗口（[ADR-0290](../adr/0290-a-call-talks-and-tasks-do-the-work) 第 7 条）。用户在实时语音通话里交办的桌面任务就是这样运行的。

- 窗口记在会话上（`desktopWindow`，`lib/automation/desktop-window.ts`）。值为 `null` 表示没有选窗口，不能使用桌面；没有这个字段时一切照旧。它只留在这台设备上。
- 应用在每次桌面调用上附上 `onlyWindow`。`automation/execution.rs` 的 `OnlyWindow` 拒绝超出这个窗口的调用，包括别的窗口、别的应用、整个屏幕和切换应用的快捷键。窗口不在了，也不会自动换成别的窗口。
- 在窗口里动手的每一步都由桌面询问，聊天不再重复询问（`leaveAskingToDesktop`，`lib/claude/computer-use-tools.ts`）。读取窗口不需要询问。
- 会话启动的帮手 Agent 和工作流都不能使用桌面。
- 这样的运行工作时，`automation/takeover.rs` 读取用户的输入。移动鼠标或者按两次 Esc 只结束这一次运行，不影响同一对话的其他运行，并发出 `automation:takeover`。渲染端随后暂停看板任务，并告诉用户结果；如果任务当前的尝试在那次运行之后才开始，则不暂停（`lib/agent-tasks/takeover.ts`）。任务自己发送的输入不算。
- 正在询问用户时，用户的手是去回答的，不算接管。主机知道自己的提示，其他提问由应用通过 `automation_ask_person` 告诉它（`lib/automation/ask-person.ts`）。
- `lib/agent-tasks/desktop.ts` 保证同一时间只有一个看板任务使用桌面。`lib/agent-tasks/task-window.ts` 检查任务的窗口是否还开着；不在时，用户在 `WindowChoiceDialog`（`lib/automation/window-choice.ts`）里另选一个。

## 代码位置

```
crates/cognia-automation/src/
  automation/
    permission.rs  consent.rs  policy.rs  audit.rs     # 关卡
    backend.rs  dispatcher.rs  worker.rs  execution.rs # 执行
    takeover.rs                                        # 用户拿回桌面
    cua_route.rs  model_view.rs  events.rs  persist.rs
    platform/  record/  virtual_display/
  sandbox.rs                # crates/cognia-exec-sandbox 的命令外壳
  cua_sandbox/
    lifecycle.rs  protocol.rs  registry.rs  remote_client.rs  desktop_session.rs
    managed/                # 托管云桌面

lib/automation/
  types.ts                  # Platform, Capabilities, ElementRef, Screenshot, UiStateRevision
  action-schemas.ts         # 动作词汇的 zod 契约，渲染成 JSON Schema
  model-frame.ts            # revision 到 MCP image + JSON 块（与 External Bridge 共用）
  client.ts                 # desktop_* 命令面
  action-outcome.ts         # 已验证 / 已发送 / 不确定 / 未发送
  policy.ts
  ocr-screen.ts  ocr-click.ts        # 按屏幕文字点击
  audit.ts  audit-retention.ts       # 镜像 + 保留策略
  consent-durations.ts  consent-stream.ts
  desktop-window.ts  ask-person.ts  window-choice.ts   # 一个会话只用一个窗口
  sandbox-client.ts  sandbox-target.ts
  computer-use-pip.ts  picture-in-picture-layout.ts

components/automation/consent-overlay.tsx
plugins/computer-use/src/index.ts     # 九个模型工具
lib/external-bridge/mcp-server/server.ts   # 同一个 session，面向外部 MCP 客户端
```

## 相关文档

<Cards>
  <Card title="ADR-0020" href="../adr/0020-computer-use-completeness" description="Computer Use 的决策记录" />
  <Card title="沙箱" href="./sandbox" description="本 crate 共享的限制原语" />
  <Card title="OCR" href="./ocr" description="ocr-click 借以按屏幕文字点击的能力" />
  <Card title="插件系统" href="./plugin-system" description="computer-use 工具如何注册" />
</Cards>
