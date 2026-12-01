# 外观自定义缺口审计

- Status: verifying
- Lane: standard
- Created: 2026-12-01
- Updated: 2026-12-01
- Related: [ADR-0007](../content/docs/en/adr/0007-theme-and-background-fix.md)、[ADR-0148](../content/docs/en/adr/0148-style-packs-and-surface-tiers.md)

## Original request

> 帮我分析一下现在的外观自定义的缺口，看看差什么功能，或者存在什么问题，并且对照业内的优秀实践

## Knowledge

| ID  | Statement                                                                          | State    | Basis                                                                  | Depends on |
| --- | ---------------------------------------------------------------------------------- | -------- | ---------------------------------------------------------------------- | ---------- |
| G1  | 盘点 Cognia 外观自定义，验证缺口并给出有业界出处的优先级。                         | Agreed   | 用户请求，2026-12-01。                                                 | -          |
| O1  | 桌面/Web 外观设置与移动外观页共用面板，运行时使用多个独立 applier。                | Verified | dev 工作树，HEAD `5df92af7e9`，源码及两个 Web 入口，2026-12-01。       | -          |
| O2  | 合法配置导出漏字段，错误结构通过导入，分区重置保留强调色。                         | Verified | Node 往返探测、Chromium 设置，2026-12-01。                             | O1         |
| O3  | 关闭 WCAG 对比目标后仍报 AA 警告，直启插件主题时 DOM 跳过辅助配色。                | Verified | Chromium 复现前者，源码与现有测试确认后者，2026-12-01。                | O1         |
| O4  | 离开自定义主题面板会丢弃未保存改动。                                               | Verified | Chromium 在空白草稿和已有主题各重现一次，2026-12-01。                  | O1         |
| O5  | 自动模式写入共享 `theme`，自定义 CSS 的内容、启用状态与作用域的配对策略不同。      | Verified | 自动模式、设置持久化与配对注册表，2026-12-01。                         | O1         |
| O6  | 色觉补偿关闭后，Chromium 恢复了已保存主题的图表颜色。Jest 夹具重投影丢掉活动主题。 | Verified | Chromium `--chart-1` 往返、隔离 Jest 重跑与 store 调用链，2026-12-01。 | O1         |
| O7  | 畸形主题列表可造成界面崩溃并跨刷新持续。                                           | Verified | 本地 Chromium、已有活动主题的独立测试账号，2026-12-01。                | O1,O2      |
| O8  | 自动浅深误把自己的写入记为人工暂停，日出日落相位也受设备时区错误影响。             | Verified | Chromium 实际开关及模拟系统变化，tsx 双时区同一绝对时刻，2026-12-01。  | O1,O5      |
| O9  | 主题删除及重导入、插件冷启动、壁纸和跨界面消费者均发现新的边界问题。               | Observed | 三个独立审查范围及下方复核，2026-12-01。                               | O1         |

## Problem frame

以本地 dev 工作树为准，覆盖全局外观、阅读与布局、壁纸、辅助功能、主题扩展及配置迁移。终端、编辑器、宠物和原生壳只看与全局外观的接口。结果应能指明已有能力、证据支持的问题和相应的业内实践。

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                      |
| ------------ | ------ | ------------------------------------------------ |
| scale        | medium | 覆盖设置、持久化、应用渲染、插件和系统壳。       |
| technical    | low    | 审计复用现有代码、测试及浏览器，无需新依赖。     |
| coupling     | high   | 主题、辅助功能、导入导出和配对同步共享状态。     |
| requirement  | low    | 用户要缺口审计与对标，改动范围由后续取舍决定。   |
| verification | high   | 单测可验证数据和解析，跨原生壳和设备需真实环境。 |
| risk         | low    | 使用隔离的浏览器会话和临时数据，交付审计文档。   |

## Risks

| ID  | Risk (impact)                        | Severity | Source                       | Claim                                                | Refuted by                                               |
| --- | ------------------------------------ | -------- | ---------------------------- | ---------------------------------------------------- | -------------------------------------------------------- |
| R1  | 配置恢复不完整或接受不可用值。       | high     | ADR-0007、设置传输契约       | 导入保持受支持的外观偏好，拒绝无法应用的值。         | 常用值导出后丢失，或错误类型通过导入。                   |
| R2  | 可读性保护在主题叠加时被跳过。       | high     | ADR-0148、WCAG 2.2           | 辅助功能在支持的主题来源下仍生效。                   | 启用高对比后，生效的插件主题仍保持原色。                 |
| R3  | 共享策略跨设备写入不相同的有效外观。 | medium   | Skill 风险目录、设置同步契约 | 同步范围可解释，设备环境信号不会覆盖用户的其他设备。 | 本地自动策略写入共享有效相位，或不同分类使相关设置分离。 |
| R4  | 将文档和设置入口误当作运行时功能。   | medium   | ADR-0007、ADR-0148           | 结论有实际调用链，标明环境和证据强度。               | 控件没有消费者，或只在另一个壳可用。                     |

## Verification obligations

| ID  | Risk        | Method                                             | Independence | Evidence                                                                                                                                                                       | Coverage                                      | Status  |
| --- | ----------- | -------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------- | ------- |
| V1  | R1,R2       | 运行相关 Jest 测试与导入/外观状态探测。            | tool         | 首轮 167/168 用例通过，图表颜色恢复用例隔离重跑仍失败。补充 8 个套件 161/161 通过。Node 确认 JSON 字段与值类型问题。                                                           | 当前工作树，隔离数据。                        | failed  |
| V2  | R1,R2,R4    | 浏览器走真实设置入口，确认可重现现象。             | real-env     | 重置保留 `#e54185`，无效密度显示导入成功，WCAG Off 仍见 AA 警告，跨面板丢草稿。图表颜色成功恢复。390 px 移动路由显示导入与导出。                                               | macOS Chromium，开发服务器，隔离会话。        | passed  |
| V3  | R1,R2,R3,R4 | 核对持久化、渲染、移动入口及同步契约。             | self         | 见下方发现及文件链接。                                                                                                                                                         | 源码和契约。设备表现待实测。                  | passed  |
| V4  | R2,R3,R4    | 核对官方产品文档和 W3C 标准。                      | self         | 核对 ChatGPT、VS Code、Obsidian、Slack 与 WCAG 2.2。                                                                                                                           | 官方公开资料。                                | passed  |
| V5  | R2,R3,R4    | 原生壳、Windows 强制颜色以及真实 Host/移动端验证。 | real-env     | 本轮环境为 Web 开发服务器与浏览器隔离会话。                                                                                                                                    | 已打包 Tauri、Capacitor 和真实配对。          | blocked |
| V6  | R1,R2,R3    | 以有效状态为对照验证损坏配置与自动切换。           | real-env     | 错误配置导入后与刷新后均报 customThemes.find is not a function，导出入口数均为 0。自动开关未经手动选择却写入 lastManualAt，后续暗色系统信号未改变页面。                        | localhost，Chrome，隔离测试账号和存储。       | passed  |
| V7  | R1,R2,R3,R4 | 对未涉及的调用链进行独立复核与边界探针。           | tool         | 相同日期与坐标在 UTC/Asia/Shanghai 得到不同相位。现有 6 个套件 95/95 通过。Chromium 加真实 VS Code 文件、锁屏动作和样式探针，备份用隔离 IndexedDB 往返。其他探针见对抗性审查。 | 本地 TypeScript、Jest、浏览器及独立模块替身。 | passed  |
| V8  | R3,R4       | 实机确认插件启动、账户锁定和整机备份恢复。         | real-env     | 本轮使用浏览器、源码和隔离 IndexedDB。已在 Web 复现按需插件冷启动。打包壳加载时序、两个账户切换与跨机恢复仍待实测。                                                            | Tauri、Capacitor、两台设备。                  | blocked |

## Decisions

| ID  | Date       | Decision                                                                  | Action   | Based on          | Reversal trigger                                       |
| --- | ---------- | ------------------------------------------------------------------------- | -------- | ----------------- | ------------------------------------------------------ |
| D1  | 2026-12-01 | 读取实际设置和运行时，优先验证恢复、主题叠加及同步契约。                  | diagnose | O1,G1             | 验证发现另一处会影响核心外观交互的共享路径。           |
| D2  | 2026-12-01 | 交付现状审计，优先处理导入/重置、可读性和同步。图表颜色失败归入测试夹具。 | stop     | G1,O2,O3,O4,O5,O6 | 原生或配对验证改变影响范围，或使用数据改变功能优先级。 |
| D3  | 2026-12-01 | 追加对抗性审查，将持续崩溃和自动模式误暂停纳入优先修复范围。              | diagnose | O7,O8,O9          | 不同运行壳验证出恢复入口可用，或重新验证改变影响条件。 |

## Residual risks

| ID  | Residual                                               | From  | Why still open                                                                                       | Next action                                    | Status |
| --- | ------------------------------------------------------ | ----- | ---------------------------------------------------------------------------------------------------- | ---------------------------------------------- | ------ |
| X1  | 测试夹具和异步清理需要修复。                           | V1,O6 | 测试向平铺字段写入主题，更新嵌套 `settings` 时覆盖平铺值。集成套件另有 teardown 后的异步持久化日志。 | 从嵌套 settings 播种并等待持久化结束。         | open   |
| X2  | 原生壳、真实配对和强制颜色待实机确认。                 | V5,O5 | 浏览器与注册表覆盖不到原生状态栏、插件冷启动或真实设备来回写入。                                     | 在各端做主题切换、重启和配对矩阵。             | open   |
| X3  | 原生插件冷启动、账户交切和跨设备备份恢复未全流程实测。 | V8,O9 | 启用插件、账户边界和素材存储依赖运行壳。                                                             | 用干净安装和合成账户跑冷启动、锁屏及备份往返。 | open   |

## Outcome

| ID  | Signal                                                     | How / when measured                | Result                                         | Status |
| --- | ---------------------------------------------------------- | ---------------------------------- | ---------------------------------------------- | ------ |
| M1  | 有一份可复核的现状、问题和优先级清单。                     | 对照当前代码、验证结果和官方实践。 | 已记录实测、源码及对标。                       | met    |
| M2  | 对抗性审查能提升原发现的影响判断，并识别此前未覆盖的故障。 | 独立审查与复现，2026-12-01。       | 记录持久崩溃、误暂停和其他失败，列明证据强度。 | met    |

## 现有功能

| 范围           | 已有能力                                                                                                                                                     |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 主题与颜色     | 浅色、深色、跟随系统，内置调色板、强调色，自定义主题的浅色和深色两套令牌，VS Code JSON/VSIX 导入，插件主题和主题包。自动切换支持系统、定时、日出日落和壁纸。 |
| 样式与阅读     | Soft、Studio、Sharp 风格包，圆角、组件表面样式、全局和分区密度，界面与代码字体、字号、行距，消息呈现，欢迎页和设置图标样式。                                 |
| 壁纸与个性化   | 图片、纯色和渐变，作用范围、焦点、透明度、模糊、可读性保护、轮换、每日壁纸、壁纸生成主题、独立锁屏背景、指针样式和特效。                                     |
| 辅助功能与扩展 | 高对比浅色和深色、三类色觉调色、减少动效、WCAG 检查控件、Monaco 联动、自定义 CSS、单主题及整套外观导入导出、桌面/Web 设置分区重置。                          |

入口见 [外观导航](../../components/settings/appearance/nav-config.ts#L57)、[外观设置](../../components/settings/appearance/appearance-section.tsx#L76)、[移动入口](../../app/me/appearance/page.tsx#L33)、[运行时](../../components/runtime/app-runtime.tsx#L338) 和 [ADR-0148](../content/docs/en/adr/0148-style-packs-and-surface-tiers.md)。

## 当前问题

### P1 配置导入、恢复和重置

1. **导出漏掉可移植偏好。** Node 用项目导出和导入函数往返，`accentColor`、`stylePack`、`settingsIconStyle` 和 `languageMode` 均丢失。只导入 `language` 会将语言设置为手动。壁纸文件和引用已有刻意排除的理由。导出整块 `autoMode` 则会带上已配置的日落经纬度和上次手动切换时间，界面缺少分享范围选择。见 [导出字段](../../lib/appearance/appearance-config-io.ts#L27)、[语言落盘](../../lib/db/settings.ts#L701) 和 [自动模式位置获取](../../components/settings/appearance/tabs/auto-mode-tab.tsx#L106)。
2. **无效字段可以通过导入并显示成功。** 解析器检查格式版本和键名，将值直接传给 `save`。Chromium 用 `density: "compact"` 代替密度对象，确认后仍提示应用 1 项。Node 也确认 `customThemes: {}` 通过解析。确认页显示总数，缺少字段预览、错误定位和撤销。导入文件里的 CSS 启用状态会一并应用。见 [导入校验](../../lib/appearance/appearance-config-io.ts#L101) 和 [导入确认](../../components/settings/appearance/components/appearance-config-toolbar.tsx#L76)。
3. **分区重置遗漏已改的强调色与活动插件主题指针。** 两个字段都未进入外观重置清单。Chromium 将强调色设为 `#e54185` 后执行 Reset section，输入、标签和根节点 `--primary` 仍保留该颜色。插件指针的遗漏已从源码确认。移动 Web 的 390 px 布局显示导入和导出，专用路由未挂载分区重置。见 [分区字段](../../lib/settings/section-keys.ts#L121)、[重置入口](../../components/settings/common/section-reset-button.tsx#L46) 和 [移动入口](../../app/me/appearance/page.tsx#L33)。

### P1 可读性和编辑可靠性

4. **WCAG 设置与编辑器行为脱节。** 设置允许 Off、AA、AAA，以及仅警告、警告并自动修复。编辑器固定按 AA 检查两种模式，保存时按失败数警告，运行时前景加固同样使用默认 AA。Chromium 把 WCAG 目标切到 Off 后，将主题前景和背景都设为黑色，按 Update 仍弹出 AA 警告。当前令牌审计主要检查文字配色，必要控件边界、焦点、图表状态、壁纸混色和放大后重排需要各自验证。见 [WCAG 设置](../../components/settings/appearance/tabs/a11y-tab.tsx#L88)、[编辑器审计](../../components/settings/appearance/tabs/custom-theme-tab.tsx#L275)、[保存判断](../../components/settings/appearance/tabs/custom-theme-tab.tsx#L409) 和 [运行时阈值](../../lib/appearance/ensure-contrast.ts#L52)。
5. **直启插件主题时跳过高对比和色觉配色。** DOM 在插件指针有效时退出自定义主题应用器，清掉辅助配色并关闭文件图标高对比标记。插件应用器写其原始变量，独立调色板解析器却让高对比和色觉层优先。现有测试明确期待直启插件主题时图标高对比标记变为 false。原生壳的实际视觉差异待实机。见 [DOM 提前退出](../../lib/appearance/custom-theme-applier.tsx#L52)、[插件应用](../../lib/appearance/plugin-theme-applier.tsx#L75)、[独立解析](../../lib/appearance/resolve-app-palette.ts#L134) 和 [现有测试](../../lib/appearance/custom-theme-applier.test.tsx#L411)。
6. **切换面板丢未保存草稿。** 编辑器的新建、选择和复制流程有脏状态提示。Chromium 修改已有主题名、前景和背景，切到「主题与预设」后返回，看到已保存值，且切换没有确认。用新主题重试，回到空白草稿。见 [编辑器守卫](../../components/settings/appearance/tabs/custom-theme-tab.tsx#L360) 和 [外观导航切换](../../components/settings/appearance/appearance-section.tsx#L208)。

### P1 配对同步和自动模式

7. **自动切换写入共享主题结果。** 本机系统、时间或壁纸算出 `light/dark` 后，结果存入共享的 `theme`。共享的 `autoMode` 还包含 `lastManualAt`，壁纸和背景输入则留在本机。两个设备依据不同输入时可能相互覆盖。自定义 CSS 内容和启用状态也会共享，作用域属于桌面专用，相关偏好会在传输中拆开。已确认读写路径，真实设备间的表现待实测。见 [自动模式](../../lib/appearance/use-auto-mode.ts#L69)、[共享主题字段](../../packages/agent-config-types/src/settings-sync.ts#L162)、[外观字段分类](../../packages/agent-config-types/src/settings-sync.ts#L385) 和 [配对镜像](../../lib/settings/mirror-to-host.ts#L75)。

### P2 主题包应用反馈

8. **部分应用没有反馈。** 底层返回哪些字段应用或跳过，页面丢弃返回值。多个字段独立写入，未知主题和密度可跳过，`monacoTheme` 在这里明确跳过，命名密度预设在这条路径直接写 DOM。配置包含的 `activeThemePackId` 未由主题包应用入口写入。主题包应用后的重启复现和故障注入仍可补做。见 [应用入口](../../components/settings/appearance/tabs/theme-pack-tab.tsx#L48) 和 [主题包执行](../../lib/theme/theme-pack-applier.ts#L115)。

## 功能缺口与业内对照

| 优先级 | Cognia 可补的能力                                                                                                              | 可借鉴的做法                                                                                                                                                                                                                                                                                                    |
| ------ | ------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1     | 显示当前生效的主题、触发规则和同步范围。区分设备计算出的相位、暂停状态、本机壁纸和可同步偏好，关联设置遵循同一同步策略。       | ChatGPT 区分浅深模式、对比度和强调色，浅深模式按设备设置，预设强调色可随账号。VS Code 支持机器级设置和手动排除项。 [ChatGPT 外观](https://help.openai.com/en/articles/11958281-updating-your-visual-experience-on-chatgpt)、[VS Code Settings Sync](https://code.visualstudio.com/docs/configure/settings-sync) |
| P1     | 增加跟随系统对比度，为默认、自定义、导入和插件主题建立共同的辅助配色规则。用渲染后的文字、必要控件、焦点、图表和放大布局验收。 | VS Code 支持检测系统高对比，分别配置浅色、深色的高对比首选主题。WCAG 2.2 分别规定文字对比、非文字对比、200% 字号缩放与 Reflow。 [VS Code Themes](https://code.visualstudio.com/docs/configure/themes)、[WCAG 2.2](https://www.w3.org/TR/WCAG22/)                                                                |
| P2     | 让浅色和深色分别选择首选主题。增加键盘可操作的试用与确认，在真实聊天、侧栏、弹层、代码块和壁纸上预览。                         | VS Code 允许各系统模式使用独立主题，在选择器里用方向键试用并回车应用。 [VS Code Themes](https://code.visualstudio.com/docs/configure/themes)                                                                                                                                                                    |
| P2     | 把主题包、风格包和文件迁移做成可命名、可切回的外观方案。导入时展示字段差异、缺失字体和素材、依赖的插件，允许勾选与回退。       | VS Code Profiles 支持导入时挑选内容、保存及同步。Slack 用不同主题区分工作区，工作区主题跨设备显示。 [VS Code Profiles](https://code.visualstudio.com/docs/configure/profiles)、[Slack 主题](https://slack.com/help/articles/205166337-Change-your-Slack-theme)                                                  |
| P2     | 将字号、行距、消息密度和代码块主题放进同一聊天阅读设置流程。现有根字号是 14–18 px，浏览器缩放和桌面 WebView 缩放另有路径。     | Slack 把消息紧凑度放在消息显示设置，并说明移动端受系统文字大小控制。 [Cognia 字号映射](../../components/providers/settings-sync-provider.tsx#L12)、[Slack 消息显示](https://slack.com/help/articles/213893898-Change-how-messages-are-displayed)                                                                |
| P3     | 将自定义 CSS 拆成可独立启停与复位的片段。让用户从主题库直接发现已兼容的主题，展示平台支持和依赖。                              | Obsidian 把社区主题和 CSS snippets 放在外观设置，可独立开关，也可选择是否同步外观、主题和 snippets。 [Obsidian Themes](https://obsidian.md/help/themes)、[CSS snippets](https://obsidian.md/help/snippets)、[选择性同步](https://obsidian.md/help/sync/settings)                                                |

## 验收建议

- **配置往返。** 用全新浏览器配置验证全部可移植字段、错误值和兼容性。检查导入差异、CSS 预览、生效范围和一次撤销。壁纸二进制和本机引用遵守明确的传输范围。
- **实际渲染。** 覆盖默认、自定义、导入、插件四种主题来源，配合浅色、深色、系统高对比和色觉模式，在聊天、编辑器、图表与原生状态栏取证。另测 200% 文本放大、键盘焦点、壁纸和弹层。
- **配对设备。** 使用同一 Host 和手机，让两端系统浅深模式相反，分别用系统、定时和壁纸规则，核对实际外观、持久化 `theme`、本机暂停和重连结果。
- **测试夹具。** 从 `settings.customThemes` 和 `settings.activeCustomThemeId` 播种。真实浏览器保存主题后，`--chart-1` 在色觉模式开关时实测为 `#ff0000 → oklch(0.6 0.18 220) → #ff0000`。首轮 Jest 及隔离重跑的失败保留为测试质量证据。见 [测试夹具](../../lib/appearance/custom-theme-applier.test.tsx#L367) 和 [store 重投影](../../stores/settings/settings-store.ts#L889)。

## 对抗性审查

本轮从配置损坏、异步回写、启动顺序、锁屏前后的数据边界、主题消费者五个方向找反例。三个独立审查分别覆盖壁纸与锁屏、主题与插件、排版动效与颜色消费者。基线为 dev 工作树 HEAD `5df92af7e9`。以下优先级按恢复难度、设置丢失和辅助功能影响给出。

### 配置、启动和自动切换

| ID  | 优先级 | 问题与实际影响                                                                                                                                                                                                            | 证据                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A01 | P1     | **畸形导入会造成持久崩溃。** 活动自定义主题存在时，格式错误的主题列表能写入设置。界面报 `customThemes.find is not a function`，刷新后仍报错，设置页导出入口前后都不可用。第一轮的「无效值提示成功」需要按可用性故障处理。 | **Chromium 实测。** 在隔离账户通过外观导入正常主题并激活，随后导入字段类型错误的配置，记录异常和刷新后的异常。导入直接保存，根级消费者在多个入口都会解析活动主题。 [确认导入](../../components/settings/appearance/components/appearance-config-toolbar.tsx#L85)、[主题查找](../../lib/themes/index.ts#L199)、[启动镜像消费](../../components/providers/settings-hydrator.tsx#L114)                                                                                           |
| A02 | P1     | **自动浅深切换会自己触发 30 分钟的暂停。** 浅色系统下，从「跟随系统」启用自动模式，外观由自动逻辑切成浅色，却同时写入 `lastManualAt`。随后系统切深色，界面仍然浅色。                                                      | **Chromium 实测。** 从设置页导出启用前、启用后及系统变暗后的设置验明状态。已装 `next-themes` 的 setter 会随主题变化更换引用，自动 effect 因此重跑。异步保存尚未完成时，旧 store 值会被当作人工选择。现有单测使用恒定引用和立即写入。 [判定及写入](../../lib/appearance/use-auto-mode.ts#L74)、[effect 依赖](../../lib/appearance/use-auto-mode.ts#L112)、[测试夹具](../../lib/appearance/use-auto-mode.test.ts#L15)                                                           |
| A03 | P2     | **手动日出日落坐标跨设备时区后可能全天深色。** 以 2026-03-20 12:00 UTC、纬度 0、经度 0 为合成输入。设备时区 UTC 计算为浅色，Asia/Shanghai 把同一对日出日落转换成 14:04 和次日 02:10，比较区间恒为空。                     | **真实函数探针。** 用 `TZ=UTC` 和 `TZ=Asia/Shanghai` 执行同一份 tsx 输入。定时模式有跨午夜分支，日出日落模式直接比较同一天的分钟。 [时刻转换](../../lib/appearance/auto-mode.ts#L51)、[相位判定](../../lib/appearance/auto-mode.ts#L97)                                                                                                                                                                                                                                       |
| A04 | P1     | **冷启动可能清掉仍然有效的插件主题。** 首次读取到活动插件主题 ID 时，进程内主题注册表可以仍为空。应用器把查找失败当成插件已经卸载，并持久化清空选择。之后插件注册完成也无法恢复。                                         | **Chromium 实测按需启动。** 启用内置 Appearance Demo，选 Neon Noir 并确认样式和活动 ID。直接刷新外观路由后两者均为空。进入插件页再返回，卡片恢复但活动 ID 仍为空。打包与 eager 启动的时间窗口待实测。 [清空分支](../../lib/appearance/plugin-theme-applier.tsx#L75)、[插件初始化](../../components/providers/initializers/plugin-runtime-initializer.tsx#L115)、[路由能力](../../lib/boot/route-capabilities.ts#L64)、[持久化](../../stores/settings/settings-store.ts#L1574) |
| A05 | P1     | **从自定义主题列表删除 VS Code 主题会留下幽灵导入记录。** 导入历史还指向已删主题，同文件再次导入沿用旧 ID。底层更新找不到旧行后返回，界面走成功分支，主题依然不存在。                                                     | **Chromium 实测。** 导入普通主题 JSON 后主题和历史各 1 条。通过自定义主题列表删除后变为 0 条主题、1 条历史。再次导入显示 Imported 1 theme，活动 ID 仍指向旧值，主题表依然 0 条，界面维持回退调色板。 [删除入口](../../components/settings/appearance/tabs/custom-theme-tab.tsx#L425)、[删除与更新](../../stores/settings/settings-store.ts#L1530)、[重导入](../../components/settings/appearance/vscode-import-form.tsx#L84)                                                  |
| A06 | P1     | **重新导入会静默覆盖用户在已导入主题上的编辑。** JSON 以文件名和主题名匹配来源，VSIX 以文件名和内部路径匹配。同名的不同文件也可能被当成同一来源，直接覆写两套令牌。                                                       | **源码确认。** 改动后的主题和导入元数据继续关联同一个 ID。 [来源键](../../packages/plugin-contract/src/types/appearance/index.ts#L177)、[覆写分支](../../components/settings/appearance/vscode-import-form.tsx#L84)                                                                                                                                                                                                                                                           |
| A07 | P2     | **单主题导入也接受未知版本和空配色。** 不支持的单主题版本及非对象颜色分支进入解析后，可得到空调色板。VS Code 导入还可接受不含任何可映射颜色的普通设置 JSON。                                                              | **Node 真实解析器探针。** 单主题格式版本不受拒绝，两个颜色分支解析后为空。VS Code 解析也在没有可映射令牌时返回结果。 [单主题 I/O](../../lib/appearance/theme-export.ts#L72)、[VS Code 解析](../../lib/appearance/vscode-theme/parse-json.ts#L185)                                                                                                                                                                                                                             |

### 锁屏、壁纸和备份

| ID  | 优先级 | 问题与实际影响                                                                                                                                                                                                                                                   | 证据                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A08 | P1     | **锁屏可选中的自定义壁纸在真实解锁页无法解析。** 设置预览传入合并后的图库，解锁页只传设置和活动 ID。固定到上传图、自建渐变，或跟随当前自定义壁纸时，解锁页找不到条目并回到主题背景，即使重启也一样。                                                             | **Chromium 实测。** 新建渐变并从锁屏图库固定，确认 ID 已保存后刷新，再从账户菜单锁定。解锁页处于 pinned 模式并显示时钟，背景图片元素仍未出现。上传图片走同一缺失图库的解析路径。 [设置图库](../../components/settings/appearance/panels/personalization-panel.tsx#L18)、[解锁页](../../components/account/account-lock-screen.tsx#L445)、[壁纸解析](../../components/account/lock-screen-backdrop.tsx#L53)                                              |
| A09 | P1     | **锁屏偏好会过期，缓存也没有按账户隔离。** 已打开会话修改锁屏后再锁定，外层 AccountGate 仍使用初次挂载时的镜像。镜像只有一个同源键，切账户没有按目标账户重新取值，自定义问候语等可能落到其他账户的解锁画面。                                                     | **Chromium 实测同会话。** 设置为同时显示时间和日期，界面及镜像保存该值。通过账户菜单锁定后，解锁页无时钟，镜像仍是新值。另从源码确认同源键范围，两账户切换待实测。 [初始读取](../../components/account/account-gate.tsx#L81)、[锁屏渲染](../../components/account/account-gate.tsx#L432)、[镜像写入](../../lib/appearance/background-applier.tsx#L165)、[存储键](../../lib/appearance/lock-screen-preferences.ts#L36)                                   |
| A10 | P1     | **每日壁纸请求结束后会撤销用户后续操作。** 请求未完成时关闭每日壁纸、更换提供商或关闭自动应用，旧请求仍用启动时的整块配置回写，成功时还能重新打开背景。失败及无新图分支也回写旧配置。                                                                            | **真实函数注入探针。** 使用可延迟的本地假提供商，等待中关闭、换源、取消自动应用及关闭背景，完成后观察到旧设置被恢复且图片被应用。 [发起与提交](../../hooks/appearance/use-daily-wallpaper.ts#L176)、[应用结果](../../hooks/appearance/use-daily-wallpaper.ts#L208)                                                                                                                                                                                      |
| A11 | P1     | **可移植完整备份会留下没有图片的壁纸引用。** Web/移动上传的 blobKey 及桌面文件路径随设置进入备份，图片字节由独立存储管理。按可移植备份路径带到干净设备后，原本的引用没有对应文件。内联渐变、纯色或原设备保留的素材可能掩盖问题。桌面原生热备使用另一条归档路径。 | **实际备份函数往返。** 用隔离 fake IndexedDB 先写入并成功解析合成图片，再运行真实导出、解析和恢复函数。归档含 94 个 section 和图片引用，清空合成库并导入后，设置显示已恢复，壁纸解析实际报 `wallpaper blob missing`。跨实体设备留作验收。 [导出设置](../../lib/data/build-stream.ts#L107)、[导出媒体](../../lib/data/build-stream.ts#L203)、[恢复设置](../../lib/data/apply-package.ts#L523)、[图片存储](../../lib/appearance/wallpaper-storage.ts#L45) |
| A12 | P2     | **壁纸「主内容」会画到侧栏。** 两种范围对侧栏使用相同的目标、透明度和双层壁纸选择器，实际范围与设置说明不一致。                                                                                                                                                  | **Chromium 样式探针。** 用项目 CSS 和代表性 chat/sidebar 元素，`global`、`all` 下侧栏的 `::before` 同样显示壁纸，`chat` 作为对照时侧栏伪元素不显示。 [范围选择器](../../app/globals.css#L1168)、[范围文案](../../i18n/messages/en/settings/appearance.json#L1192)                                                                                                                                                                                       |
| A13 | P1     | **插件壁纸能选中，主界面却从图库里查不到。** 设置将插件注册表并入展示列表，点击会保存插件 ID。真实背景只在内置和已保存的用户壁纸中查找，因找不到而关闭背景。自动壁纸配色和可读性分析同样读不到插件条目。                                                         | **源码确认调用链。** 插件贡献驻留在独立内存注册表。普通图库与主题包入口复用相同 ID，未把条目写入用户壁纸。 [壁纸图库](../../components/settings/appearance/tabs/wallpaper-tab.tsx#L244)、[选择入口](../../components/settings/appearance/tabs/wallpaper-tab.tsx#L478)、[背景解析](../../lib/appearance/background-applier.tsx#L233)、[插件贡献](../../packages/plugin-contract/src/lib/plugin/bridge/wallpaper-bridge.ts#L4)                            |
| A14 | P1     | **换图时会把旧图片的分析结果缓存到新壁纸 ID。** 选择 ID 已经换成新图，异步加载期间传给分析器的仍是旧的已绘制地址。结果缓存到新 ID，以后真正的新地址到达时命中缓存，不再重测。错误摘要还会被壁纸自动浅深模式读取。                                                | **真实 React hook、分析缓存与求解器探针，图片解码为确定性替身。** 白图切黑图，下一次实际传入的还是白图 URL。黑图的缓存主色是白色，透明度上限保持 1。相同浅色主题下，直接用正确黑图数据求解，上限是 0.51。 [两份状态的来源](../../lib/appearance/background-applier.tsx#L79)、[分析及写缓存](../../hooks/appearance/use-wallpaper-legibility.ts#L87)、[持久缓存](../../lib/appearance/wallpaper-analysis-cache.ts#L96)                                   |

### 密度、动效与颜色消费者

| ID  | 优先级 | 问题与实际影响                                                                                                                                                                                                                                        | 证据                                                                                                                                                                                                                                                                                                                                                                                                       |
| --- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A15 | P2     | **Sharp 风格包吞掉区域的「舒适」覆盖。** Sharp 将实际全局密度设为紧凑。区域辅助函数仍与原始全局值比较，聊天、表格、侧栏显式选舒适时不会拿到浏览器 CSS 读取的 `data-density-surface`。                                                                 | **真实函数探针。** `resolveDensityAttrs` 得到全局 compact，三种区域均输出 comfortable 根标记。真实区域 JSX 的 props 缺少 `data-density-surface`。 [有效密度](../../lib/appearance/density-applier.tsx#L71)、[区域属性](../../lib/appearance/density-applier.tsx#L140)、[最终 CSS 消费](../../app/globals.css#L540)                                                                                         |
| A16 | P1     | **手机上的两个减少动效入口行为可相反。** 「我的 → 偏好」更新旧 `reduceMotion` 字段，外观页写新旧两处。主应用器和部分 JS 动画优先新字段，另有 CSS 读旧字段。外观保存过显式值后，手机偏好开关可能与真实动效分离，同一个界面也可能只有部分动画遵守选择。 | **真实函数探针加 store/DOM 替身。** 固定 OS 减少动效为关，验证两字段相反时的开关、CSS 类及 JS 流动画状态。 [移动写入](../../app/me/preferences/page.tsx#L207)、[外观写入](../../components/settings/appearance/tabs/a11y-tab.tsx#L154)、[动效优先级](../../lib/appearance/motion-applier.tsx#L78)                                                                                                          |
| A17 | P2     | **终端 Auto 无法跟随部分主题，也漏掉同模式换色。** CSS 取色只接受 `rgb` 形式。Chromium 对现代 `oklch(...)` 颜色会直接返回同样格式，终端因而回退。现存终端主要监听根节点 class，换强调色或同为深色的主题时，更新 CSS 变量可能不触发重算。              | **函数提取与 Chromium 样式探针。** 验证现代色值的 computed style 和读取分支。原生 PTY 视觉未验收。 [取色](../../components/terminal/terminal-instance.tsx#L336)、[监听](../../components/terminal/terminal-instance.tsx#L1421)                                                                                                                                                                             |
| A18 | P1     | **Canvas 与 Pro IDE 对同一编辑器外观设置会给出不同结果。** 界面说明高对比优先于锁定主题，Pro IDE 读取全局辅助偏好和插件调色，Canvas 只以单独的 Canvas 高对比开关抢占锁定，跟随模式也漏取插件及强调色。桌面窗口和手机系统栏另漏传活动插件调色板。      | **源码确认消费差异。** 设备状态栏和多编辑器同屏仍需实测。 [界面承诺](../../i18n/messages/en/settings/appearance.json#L68)、[Canvas](../../hooks/canvas/use-canvas-monaco-setup.ts#L196)、[Pro IDE](../../hooks/codeserver/use-code-server-settings-sync.ts#L145)、[桌面窗口](../../components/providers/tauri-provider.tsx#L88)、[手机系统栏](../../components/providers/companion-boot-provider.tsx#L183) |
| A19 | P2     | **结构化插件主题的图表和工作流颜色被写进无人读取的变量。** 简单驼峰转换产出 `--chart1`、`--workflow-trigger`，实际消费者读 `--chart-1`、`--wf-trigger`。直接应用和复制为自定义主题可能呈现不同颜色。                                                  | **源码确认映射差异。** 明确声明正确 CSS 变量名的插件不走该转换。 [插件桥接](../../lib/plugin/bridge/themes-bridge.ts#L66)、[图表令牌](../../lib/appearance/theme-token-catalog.ts#L470)、[工作流令牌](../../lib/appearance/theme-token-catalog.ts#L512)                                                                                                                                                    |
| A20 | P3     | **部分内置 VS Code 主题把算法派生的配色标成原作者配色。** 内置主题生成时已有 derivedVariant，选择器构造卡片时丢掉该字段，写入活动主题时把已包含两套令牌等同于两套均为原版。                                                                           | **Chromium 实测。** 浅色模式使用 Dracula，CSS 变量匹配生成的浅色值，界面状态显示原版配色。 [内置生成](../../lib/appearance/built-in-vscode-themes.ts#L27)、[卡片](../../components/settings/appearance/tabs/theme-tab.tsx#L165)、[写入](../../components/settings/appearance/tabs/theme-tab.tsx#L343)、[状态判定](../../lib/appearance/active-theme-variant.ts#L85)                                        |
| A21 | P2     | **组件通透度绕过了壁纸的作用范围。** 在只对聊天启用壁纸时，显式设置组件通透度能让侧栏卡片和全局浮层也进入模糊。覆盖选择器只检测壁纸是否打开，没有匹配具体范围。                                                                                       | **Chromium 样式探针。** 加载真实生成的规则，聊天、侧栏卡片和浮层均为 `blur(12px)`，关闭壁纸时均恢复 `none`。 [选择器](../../lib/appearance/component-style-applier.tsx#L47)、[标准浮层规则](../../app/globals.css#L1935)                                                                                                                                                                                   |

### 修复次序与回归验收

1. **先恢复启动和设置入口。** 为导入和既存设置复用同一字段及引用校验。旧数据破损时先绘制安全的默认外观，并保留正常设置入口。测试要覆盖用户已有主题、输入拒绝、异常落盘后的重启和可恢复性。
2. **再修异步写入。** 自动切换用实际交互事件记录暂停。每日壁纸结果回写前核对当前账户、提供商和启用状态。测试使用真实 setter 依赖或在写入前切换状态，验证旧请求无权复活已关闭功能。
3. **把主题选择和资源生命周期对齐。** 区分插件加载中、确认删除与本端不支持。主题和导入记录一并变更。备份在清洁存储上校验壁纸字节与引用成对恢复。
4. **用渲染矩阵核对不同消费者。** 对设置、锁屏、聊天、Canvas、Pro IDE、终端和原生壳分别检查正常主题、插件主题、高对比、现代色值及设置重载。减少动效同时测 CSS 和 JS。覆盖两个合成账号以及按需和 eager 启动。

第二轮的针对性 Jest 命令运行了自动模式、主题配置 I/O、锁屏镜像、背景应用与插件应用的 6 个套件，95 项通过。Chromium 和时区探针暴露了现有用例未覆盖的输入及时序。前一轮的图表夹具失败保留在 V1。以当前源码及隔离探针为准，原生和真实配对涉及的剩余验证见 V8。
