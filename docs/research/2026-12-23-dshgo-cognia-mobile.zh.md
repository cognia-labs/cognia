# 两个 DSH Go 项目给 Cognia 移动端的启发与复用复查

2026-12-23 · Cognia 共享工作树，复核从 `abcf983e44` 开始，期间分支前进至 `9511e98fe9`，相关结论按当前文件核对。本次重新检查入口、数据来源、权限、现有组件和测试。下文区分已复现的问题、未覆盖的边界和待验证的产品需求。未安装两款上游客户端，未连接真实手机或配对 Host。

## 先做什么

**先修两个已复现的问题。** 收到审批提醒时，手机可能丢掉“用户点的是哪一项”。查看运行结果时，手机可能把“有变更但看不到明细”说成“没有文件被修改”。修复都可以落在现有页面和数据通路上。Glance 还有一处点击后丢失筛选条件的体验问题，排在这两项之后。

首版给「我的 → 远程会话」这条路径的权重过高，低估了主聊天、会话抽屉、运行详情和离线队列。撤回首版的默认任务首页草图，缩小恢复、队列和语音相关建议的范围。没有用户频率或流失数据支持这些大改，也没有证据把路由问题定为所有用户都遇到的 P0 故障。

| 原建议             | 复查后的决定                                       | 已有入口或底层能力                                                                                                                                                                                                                                 |
| ------------------ | -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 通知直达任务       | **修正点击路由**，保留发送方 Host 和目标标识       | [通知中心记录](../../lib/notifications/inbound-push.ts#L78-L94)、[Host 选择](../../lib/companion/push-host.ts#L195-L215)、[会话链接消费](../../app/%28app%29/page.session-links.tsx#L45-L70)                                                       |
| 移动任务概览       | **不新增默认首页**，优先让现有卡片跳到对应内容     | [会话抽屉实时区](../../components/mobile/shell/mobile-channel-list.tsx#L380-L384)、[Glance 布局预设](../../lib/glance/mobile-layout.ts#L45-L73)、[Fleet](../../components/mobile/fleet/mobile-fleet-screen.tsx#L20-L58)                            |
| 运行中干预         | **主聊天已有**，只评估独立远程输入框的未发项编辑   | [RunPanel](../../components/chat/run-panel.tsx#L257-L328)、[SteerStatusBadge](../../components/chat/message-parts/steer-status-badge.tsx#L175-L202)、[远程发送菜单](../../components/mobile/remote-sessions/remote-session-composer.tsx#L917-L944) |
| 断线恢复           | **沿用现有机制**，补真机验证                       | [离线提示](../../components/mobile/offline-banner.tsx#L103-L176)、[远端执行恢复](../../lib/ai/agent/external/runtimes/remote/remote-run-client.ts#L1005-L1124)、[结果核对](../../components/chat/message-parts/turn-admission-badge.tsx#L110-L201) |
| 进度和结果         | **沿用现有运行详情**，修正变更空状态               | [按执行 ID 打开](../../app/%28app%29/agent-runs/page.tsx#L41-L66)、[紧凑详情](../../components/agent-runs/agent-runs-panel.tsx#L373-L382)、[会话成果](../../components/context-workbench/session-results-section.tsx#L60-L131)                     |
| 语音接管           | **暂缓单独立项**，若独立输入框有实际需求，只补听写 | [主聊天语音](../../components/chat/composer.tsx#L1497-L1506)、[听写接入样例](../../components/chat/composer/dictation-panel.tsx#L29-L65)                                                                                                           |
| 系统实时状态和桌宠 | **仅保留为探索**，先验证普通通知链路               | [手机桌宠设置](../../components/mobile/me/me-entries.ts#L454-L466)控制配对桌面。[Glance 摘要](../../lib/glance/build-fleet.ts#L68-L80)可以复用，原生实时活动需要另做平台接入。                                                                     |

## 一、分清两个上游

| 项目与证据范围                                                                                                                                                                                                                                                                    | 最有价值的做法                                                                                                                 | 借鉴时的边界                                                                                                                                                                                                                         |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **[ccch1mneyyy/dsh-Go](https://github.com/ccch1mneyyy/dsh-Go)**，下称 **DSH Go**。查阅 `main` 的指南和源码。[2.3.2](https://github.com/ccch1mneyyy/dsh-Go/releases/tag/v2.3.2) 是 Android 热修，其他平台沿用 [2.3.0](https://github.com/ccch1mneyyy/dsh-Go/releases/tag/v2.3.0)。 | 手机可以运行引擎，也能连接远端。用户在对话里看进度、插话、排队、更改计划和回答问题。Agent Hive 把多 Agent 的待批请求放在一起。 | [主机指南](https://github.com/ccch1mneyyy/dsh-Go/blob/main/docs/guide/zh/03-engine-hosts.md)说明 DSH Remote 一次只连一台主机。切换主机不能推导出任务随之迁移。具体操作取决于引擎、版本和连接方式。未核实 `main` 与各安装包逐项一致。 |
| **[just-a-FA-for-name/DSHgo](https://github.com/just-a-FA-for-name/DSHgo/tree/v1.3)**，下称 **DSHgo**。查阅 [v1.3](https://github.com/just-a-FA-for-name/DSHgo/releases/tag/v1.3) 和[作者验收记录](https://github.com/just-a-FA-for-name/DSHgo/blob/v1.3/docs/V1.2验收记录.md)。  | Android 客户端通过内置 Tailscale 和 PC 插件接入正在使用的工作台。配置后能自动寻找电脑，在网络变化时保留当前页面和草稿。        | [首次使用](https://github.com/just-a-FA-for-name/DSHgo/blob/v1.3/README.md#L13-L44)仍需电脑端安装和登录。自动进入工作台不保证定位到某个 Run 或审批。作者的弱网测试有明确机型和网络条件。                                             |

## 二、先修通知里丢掉的目标

DSH Go 的[提问与授权卡](https://github.com/ccch1mneyyy/dsh-Go/blob/main/docs/guide/zh/01-chat.md)让人就地处理决定，DSHgo 的[自动连接](https://github.com/just-a-FA-for-name/DSHgo/blob/v1.3/phone-app/src/com/dsh/remote/MainActivity.java#L1281-L1369)让人少找一次电脑。把两者结合到 Cognia，第一步是让通知携带的定位信息完整到达正确的界面。这是对 Cognia 的建议，两款上游均未在本次调研中验证相同的端到端链路。

### 已复现的路由差异

Host [构造待处理链接](../../lib/companion/needs-input-notifier.ts#L55-L110)，[推送层保留会话、请求和链接](../../crates/cognia-companion-bus/src/push_triggers.rs#L115-L126)。[原生推送点击处理](../../components/providers/companion-boot-provider.tsx#L965-L996)会先看 `sessionId`，命中就走[普通聊天路由](../../lib/capacitor/deeplink-router.ts#L175-L179)。用现有组件测试环境模拟后台点击，观察到以下结果。

| 场景                                      | 通知自带的目标                              | 实际交给路由的目标 |
| ----------------------------------------- | ------------------------------------------- | ------------------ |
| 当前 Host 上的内置工具审批                | `/remote-sessions?session=s-1&decision=d-2` | `/?session=s-1`    |
| 切换到另一台已配对 Host 的外部 Agent 请求 | `/?session=s-1&decision=d-2&run=r-7`        | `/?session=s-1`    |

此处能证明的是**点击时丢了定位参数**。[聊天恢复逻辑](../../components/chat/chat-session-gates.tsx#L62-L116)仍有机会通过本机记录和 [Host 运行查询](../../lib/ai/agent/external/runtimes/remote/remote-run-client.ts#L1036-L1085)找回待处理项。未证明一定丢单、审批失败或误批。

即使把原链接送到页面，[远程会话页](../../app/%28app%29/remote-sessions/page.tsx#L33-L63)也只取 `session`。[会话流](../../hooks/data/use-remote-session-stream.ts#L689-L718)默认显示最早仍可回答的一项，[已有测试](../../hooks/data/use-remote-session-stream.test.ts#L781-L795)覆盖了第二项排队。如果用户点的是第二条通知，必须区分“点中的请求”和“队首请求”。

### 能复用到哪一步

- **已有替代入口。** [手机通知中心](../../components/mobile/notifications/notification-feed-mobile.tsx#L132)通过 `openNotificationRecord` 保留原链接和 Host。新增对照检查中，通知记录保留了完整链接。只有 `href` 或只有 `sessionId` 时原生点击也能正确跳转，两个字段同时存在时才触发上表差异。通知中心记录点击和原生点击应共用目标解析，各走一次 `openOnPushHost`。通知中心还承担标记已读的职责，不宜原样搬到原生回调。
- **按请求类型分流。** 外部 Agent 可复用 [SessionLinkConsumer](../../app/%28app%29/page.session-links.tsx#L53-L71) 转交 `decision/run` 和已有的运行查询。内置会话需确认请求仍有效。群聊的[通知目标是房间，答复目标是成员子会话](../../lib/chat/room/store-sinks.ts#L84-L103)，应沿用[群聊审批分发](../../lib/chat/approval-routing.ts#L45-L69)。不能统一改为优先打开任意 `href`，也不宜拿仅处理 `interruptId` 的 [runApprovalTapHref](../../lib/execution/run-approval-tap.ts#L12-L26) 代替这些分支。
- **到达会话还不等于选中请求。** [普通聊天决策栏](../../components/chat/decisions/session-decision-dock.tsx#L148-L162)也优先显示排在前面的有效请求。[远程附加响应](../../lib/companion/desktop-write-source.ts#L1305-L1317)没有返回所有待批项。若只能顺序处理，明确提示前面还有待办。点中的请求已结束或暂时无法核实时，不把另一项伪装成当前目标，更不能替用户自动提交。
- **验收。** 覆盖同一会话两个请求时点第二条、电脑先处理、跨 Host 切换、群聊成员请求及只读模式。分别验证通知中心与系统通知。真实投递还受[事件流已就绪时的推送抑制](../../crates/cognia-companion-bus/src/push.rs#L318-L346)影响，组件测试不能证明锁屏或进程退出时一定收到。

## 三、复用运行详情前，先修复“没有文件被修改”的误报

[运行详情](../../components/agent-runs/run-detail-pane.tsx#L498-L506)已经有变更、测试等视图，可直接从 `/agent-runs?run=…` 打开。复查发现一个具体的显示问题。

1. [工作区事件生产者](../../lib/task-workspace/projection.ts#L36-L68)将文件路径写入私有事件，将数量写入摘要。[配对读取入口](../../lib/companion/desktop-write-source.ts#L829-L831)调用[默认读取方式](../../lib/execution/run-detail-source.ts#L38-L48)，会[过滤私有事件](../../lib/db/execution-runs.ts#L685-L690)。
2. [详情投影](../../lib/execution/run-detail-model.ts#L125-L154)保留摘要。[远端读取成功](../../hooks/agent-runs/use-execution-run-detail.ts#L142-L150)时日志被视为可用。展示组件用[可见路径数和 Bot 快照](../../components/agent-runs/run-detail-pane.tsx#L280-L285)判断[是否为空](../../components/agent-runs/run-detail-pane.tsx#L648-L667)。
3. 临时组件测试使用真实投影和展示组件，模拟三种输入。有一条路径时展示文件，空摘要时展示空状态，两项符合预期。**只有摘要且 `modified = 1`，没有可见路径时，仍显示 `detail.noChanges`**，中文为“没有文件被修改。” 该复现覆盖视图逻辑，未运行真实配对传输。

**最小改动**是区分“已记录变更，当前设备看不到明细”“记录不完整”“暂无可用数据”和“确认没有变更”。不要开放私有日志，不把事件数当作去重后的文件数。验证同一输入在桌面和手机上的文案是否各自准确。

另一个边界在远程会话页。[变更](../../components/mobile/remote-sessions/use-session-changes.ts#L69-L78)使用任务工作区 Run，[测试](../../components/mobile/remote-sessions/use-session-verifications.ts#L26-L70)按会话读取最近的执行记录并筛出有验证结果的条目。若要从一次变更跳到同轮测试，优先复用 [TaskRun.executionRunId](../../lib/task-workspace/types.ts#L486-L505)。该字段可空，缺失时保持按会话浏览，不能把两边最新记录拼成同一轮。当前分开展示本身不构成功能缺陷。

## 四、任务概览的增量只在跳转

[ADR-0270 §12](../content/docs/zh/adr/0270-the-home-starts-a-new-task-and-every-entry-has-one-place.md#L169-L184)规定默认精简首页用于发起新任务，抽屉已有实时区，Glance 放在丰富模式。可从[速览抽屉底部的预设菜单](../../components/mobile/glance/mobile-glance-drawer.tsx#L252-L258)选择[「Agent 运维」](../../i18n/messages/zh-CN/glance.json#L213)（`agent-ops`）。希望同时放在首页时，可将[欢迎页布局](../../i18n/messages/zh-CN/settings/appearance.json#L792-L795)设为「丰富」。

手机的[「需要我」](../../hooks/inbox/use-personal-responsibilities.ts#L692-L736)还包括草稿、阻塞和建议，[Fleet 等待数](../../lib/fleet/format.ts#L151-L159)按会话状态计算。不能将这两个数相加当成审批数。[运行页的待办数据](../../lib/attention/attention-store.ts#L95-L116)与[手机 Fleet 远程数据](../../hooks/fleet/use-fleet-snapshot.ts#L26-L45)来源也有差异，不能只看本地为空就断定远程没有请求。

- [Glance 展开版](../../components/glance/modules/glance-fleet-module.tsx#L124-L174)的状态按钮会传 `filter`，具体条目传 `rowId`。[手机处理器](../../hooks/glance/use-mobile-glance.ts#L225-L227)统一跳到 `/fleet`，现有[点击测试](../../components/glance/modules/glance-fleet-module.test.tsx#L133-L151)和[导航测试](../../hooks/glance/use-mobile-glance.test.ts#L509-L514)分别确认这两端。紧凑版只有整卡入口，打开全量列表是合理的。
- 建议先让“等待处理”保留可匹配的状态筛选。只有能确定归属时才定位具体行。[摘要行 ID](../../lib/glance/build-fleet.ts#L68-L80)不能直接充当会话 ID。若缺少映射，保持打开列表并明确按钮文案。继续在 [Fleet 原有权限控制](../../components/mobile/fleet/mobile-fleet-row.tsx#L134-L152)下执行操作。

## 五、哪些能力可以直接沿用

### 普通聊天与独立远程输入框分开看

[DSH Go 的插话、排队、中断和撤回](https://github.com/ccch1mneyyy/dsh-Go/blob/main/docs/guide/zh/01-chat.md)很适合移动操作。Cognia 的[手机主聊天](../../components/app-shell-mobile.tsx#L1281-L1307)已接通运行中操作，[队列测试](../../components/chat/run-status-bar.test.tsx#L122-L169)覆盖定位和修改并同步消息气泡。无需重做主输入框。

| 项目处于哪一步                     | 现成实现                                                                                                                                                             | 建议边界                                                                                                                                                                                                                                                                                             |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 主聊天本地等待队列                 | [RunPanel 排序、编辑和删除](../../components/chat/run-panel.tsx#L257-L328)，[消息气泡编辑](../../components/chat/message-parts/steer-status-badge.tsx#L175-L202)     | 继续使用现有状态与动作。                                                                                                                                                                                                                                                                             |
| 独立远程输入框，消息还在手机内存中 | [useHeldFollowUps](../../components/mobile/remote-sessions/use-held-follow-ups.ts#L119-L136)能逐条删除，停止时批量回填草稿。                                         | 如用户经常需要纠正排队指令，可加单条取回并保留附件。传输中的条目应按同一可操作条件隐藏或禁用删除按钮，避免[按钮仍显示](../../components/mobile/remote-sessions/remote-session-composer.tsx#L774-L784)但[删除被忽略](../../components/mobile/remote-sessions/use-held-follow-ups.test.ts#L267-L278)。 |
| 已写入本机持久队列                 | [发送路径](../../hooks/data/use-remote-session-stream.ts#L522-L540)可以在本地入队后返回。[结果观察](../../lib/db/mobile-outbound-queue.ts#L325-L345)能区分处理状态。 | `sent` 不足以证明 Host 已确认。若需要单条撤回，可扩展[未投递消息事务](../../lib/db/mobile-outbound-queue.ts#L1607-L1648)并限定目标项，保留“从未投递”的限制。通用[离线队列面板](../../components/mobile/outbound-queue-sheet.tsx#L163-L183)刻意排除有序会话项，不能直接套用。                         |
| 已交给 Host 或结果未知             | [HostState 动作集合](../../packages/plugin-contract/src/types/agent-config/host-state.ts#L435-L486)中未见已接收排队消息的单条修改或撤回动作。                        | 暂不承诺撤回。不能用删除手机记录代表远端已取消。                                                                                                                                                                                                                                                     |

[远程会话详情](../../components/mobile/remote-sessions/remote-session-detail.tsx#L366-L389)仅为可控制的内置会话挂载该独立输入框。外部 Agent 可以转回主聊天，部分 Agent 只能在来源设备继续。只有确认用户高频停留在这个受限入口，才考虑用 `VoiceTranscriptionBridge` 的 `dictationOnly` 与当前会话标识补听写。系统分享已能[把附件写入草稿](../../app/%28app%29/share-target/page.tsx#L404-L484)，同样无需再建附件通道。

### 断线、恢复和诊断

借鉴 [DSHgo 的故障分类](https://github.com/just-a-FA-for-name/DSHgo/releases/tag/v1.3)和[保留草稿的弱网验收](https://github.com/just-a-FA-for-name/DSHgo/blob/v1.3/docs/V1.2验收记录.md#L34-L53)，可以直接改进验收方法。现有能力已经覆盖多种状态。

- 界面已有[手机离线、Host 失联与重连提示](../../components/mobile/offline-banner.tsx#L106-L174)。[主聊天状态条](../../components/mobile/shell/mobile-chat-runtime-notice.tsx#L88-L168)接管提示并可打开队列，避免叠加多个横幅。[连接诊断](../../components/mobile/connection-state-sheets/connection-diagnostics-sheet.tsx#L186-L249)已有链路、重连和逐表同步入口。
- 外部运行已有[前台恢复](../../components/chat/chat-session-gates.tsx#L105-L157)和[按原 Run 核对未知结果](../../components/chat/message-parts/turn-admission-badge.test.tsx#L197)。[输入框恢复](../../components/chat/composer/hooks/use-unified-composer-resume.ts#L65-L95)区分中断续接和普通聊天继续。[HostState 回执](../../lib/queue/outbound-queue.ts#L445-L449)和[重复提交处理](../../lib/sync/host-state-store.ts#L835-L845)已有实现。它们覆盖的路径不同，不能据此保证每一种旧 Host 和审批请求都能找回。
- 下一步只建议用真实设备验收 Wi-Fi 切蜂窝、提交后回执丢失、进程被回收及 Host 重启。观察草稿与[附件续传](../../lib/companion/attachment-upload-client.ts#L136-L169)、原 Run 是否仍在、审批是否重复，记录可操作前的等待时间。若后台流量确有问题，再参考 DSH Go 的[后台降频](https://github.com/ccch1mneyyy/dsh-Go/blob/main/app/lib/state/chat_state.dart#L603-L658)和[历史精简](https://github.com/ccch1mneyyy/dsh-Go/blob/main/docs/guide/zh/03-engine-hosts.md)，用实测选阈值。

### 暂不立项的能力

[DSH Go 桌宠](https://github.com/ccch1mneyyy/dsh-Go/blob/main/docs/guide/zh/06-pets.md)与[实时活动](https://github.com/ccch1mneyyy/dsh-Go/blob/main/docs/guide/zh/10-settings.md)可作设计参考。[Cognia 的手机桌宠入口](../content/docs/zh/adr/0273-the-desktop-pet-is-an-agent-you-talk-to-in-one-conversation.md)当前服务于配对桌面。没有证据证明额外常驻入口能比修好普通通知更有效。完整 Linux、内置 VPN、另建审批中心同样暂缓。先用[独立模式](../../lib/runtime/standalone-mode.ts#L1-L18)、[已有配对和连接回退](../../lib/connectivity/connection-strategy.ts#L4-L23)、[常开 Host](../content/docs/zh/companion/always-on-host.mdx)验证用户究竟缺哪一步。

## 六、复查证据与限制

本轮主验证用 `pnpm test --` 分四组运行现有测试。第一组 508 通过、2 失败，第二组 715 通过，第三组 300 通过，第四组 32 通过、1 失败。合计 **65 个套件，1,555 项通过、3 项失败**。不叠加首轮的 581 项或其他复跑。个别组件测试有 React `act(...)` 警告。

两项失败在 [MobileShellWrapper 测试](../../components/mobile/shell/mobile-shell-wrapper.test.tsx#L666-L715)，单独复跑仍失败。用例假设 `/me` 走文档滚动并获得 260px 底部留白，实际是空留白且滚动锁定为 true。[现行路由表](../../lib/shell/full-viewport-routes.ts#L95-L101)和[通过的路由测试](../../lib/shell/full-viewport-routes.test.ts#L94-L109)明确将 `/me` 定为全视口页面。这是已有测试预期冲突，无真机证据表明键盘遮挡。

另一项在 [JobCenterPanel 测试](../../components/shell/job-center-panel.test.tsx#L770-L796)，模拟隐藏后期望停在 30 秒，实际前进到 2 分钟。测试修改了 `visibilityState`，而[计时器](../../hooks/ui/use-visibility-aware-interval.ts#L36-L42)读取 `document.hidden`。在临时副本中，前两项改用文档滚动路由 `/memory`，计时用例同步模拟这两个属性，保留原断言，四个对照用例通过。未改动原测试，不能从这三次失败推断真机故障。

另对两项产品问题执行 7 项临时对照检查，4 项对照通过，3 项复现上述两类问题。推送组使用真实链接构造器和通知记录转换，模拟原生投递、设备与路由出口。变更组使用真实投影和 `RunDetailPane`，模拟数据源。没有修改产品或常设测试，没有执行真实 APNs、FCM、HMS、模型调用及配对网络验证。
