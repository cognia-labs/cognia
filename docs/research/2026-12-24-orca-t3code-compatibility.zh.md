# Cognia 能识别哪些 Orca 和 T3 Code 设备与环境

2026-12-24 · 以 Cognia 共享工作树 `e69896f240` 及当时的本地改动为准。对照 [Orca IDE v1.4.321](https://github.com/stablyai/orca/tree/v1.4.321) 和 [T3 Code v0.1.17](https://github.com/pingdotgg/t3code/tree/v0.1.17)。本文区分远程开发主机、项目工作区、Agent 会话和移动测试设备。

> **2026-12-24 更正**
>
> - Orca 已安装在验证用的 Mac 上，只是不在 `PATH` 里。初稿据此写「未连接真实服务」，实际是没有找对位置。随后用四条读取命令实测，结果见[证据台账](../evidence/2026-12-24-device-environment-discovery.md)的 O15 和 V7。T3 Code 仍未实测。
> - 第 2、3 节建议用 `cliTools` 读取 Orca、把记录放在插件面板或只读列表里。`cliTools` 会把命令注册成 Agent 工具，不适合只做展示。已由[完整方案](../plans/2026-12-24-device-environment-discovery.md)取代。
> - 同一仓库里没有归属的工作树在工作区页默认被隐藏，要展开其他工作区才看得到。这是缺陷，方案的 WP0 单独修复。

**Cognia 能找到同一仓库的 Git worktree，也能独立连接同一台 SSH 主机。它不会自动导入 Orca 或 T3 Code 的设备列表、配对关系和在线会话。** 如果只想继续写代码，先打开已有仓库。如果想从 Cognia 查看其他客户端管理的机器，优先验证 T3 Code 的只读 MCP 和 Orca 的 CLI。只有需要把结果放进「设备」页时，才需要考虑修改 Cognia 核心。

## 现在能做什么

| 目标                     | 当前行为与限制                                                                                                                                                                                                                       | 实现依据                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 查看其他工具创建的工作树 | 指定仓库时，Cognia 合并 Git worktree 清单和自己的登记记录。未登记的附加工作树标为 `Manual`。可打开或显式接管符合条件的目录。未指定仓库时只查已知源目录，不会搜索整台机器。                                                           | [工作区列表](../../components/workspace/workspace-environment-list.tsx#L377-L410) · [Rust 清单与接管](../../crates/cognia-task-workspace/src/service.rs#L2305-L2474)                                                                                                                                                                                                                      |
| 使用相同远程机器         | 桌面端可预览并导入支持的 SSH 配置，选择远端目录，开启独立的内置会话。需单独具备 SSH 访问权。轻量 SSH 有本地桌面及执行目标限制，SSH 主机不参与自动任务分配。需要完整执行能力时，在受支持机器上单独安装、配对 Cognia Host。            | [配置导入](../../components/settings/terminal/ssh-config-import-dialog.tsx#L77-L108) · [访问条件](../../lib/terminal/lightweight-ssh-workspace.ts#L146-L161) · [新会话](../../lib/terminal/ssh-workspace-open.ts#L159-L182) · [调度约束](../../lib/devices/placement-directory.ts#L40-L50) · [安装入口](../../components/devices/host-install/host-install-sheet.tsx#L42-L62)             |
| 查找和配对开发主机       | 「设备」汇总本机、已配对设备、远端 Host、Worker 和 SSH 主机。局域网发现使用 Cognia 服务标识及响应特征，配对后按 Cognia Host ID 保存凭据和激活执行目标。Orca 的分享链接和 T3 的配对码没有对应转换路径。                               | [设备类型](../../lib/devices/types.ts#L40-L50) · [列表来源](../../hooks/devices/use-device-rows.ts#L435-L477) · [mDNS](../../lib/connectivity/mdns-discovery.ts#L79) · [配对流程](../../lib/companion/host-orchestration.ts#L221-L262) · [Orca Server](https://orca.dev/docs/remote-servers) · [T3 远程访问](https://github.com/pingdotgg/t3code/blob/v0.1.17/docs/user/remote-access.md) |
| 判断在哪个 IDE 中启动    | Fleet 能识别一部分终端，未知 `TERM_PROGRAM` 可保留原始标签。未发现针对两款 IDE 的识别分支。Orca 设置脚本的 `ORCA_WORKTREE_PATH`、T3 项目脚本的 `T3CODE_PROJECT_ROOT` 和可选 `T3CODE_WORKTREE_PATH` 仅在相应上下文中有意义。          | [Fleet 分类与采集项](../../crates/cognia-fleet/src/terminal.rs#L49-L80) · [采集白名单](../../crates/cognia-fleet/src/terminal.rs#L196-L209) · [Orca 变量](https://orca.dev/docs/model/orca-yaml) · [T3 项目脚本](https://github.com/pingdotgg/t3code/blob/v0.1.17/packages/shared/src/projectScripts.ts#L40-L52)                                                                          |
| 延续会话                 | 13 种内置来源包括 Codex、Claude Code、OpenCode 和 Gemini CLI。若同一执行环境留有可访问且格式兼容的底层记录，可按对应来源导入。原生续接还要校验会话 ID、目录和运行时。没有发现直接接管 Orca 终端、T3 线程、待审批操作或检查点的入口。 | [来源注册表](../../lib/session-import/registry.ts#L24-L39) · [Codex](../../lib/session-import/adapters/codex.ts#L291-L296) · [Claude Code](../../lib/session-import/adapters/claude-code.ts#L449-L453) · [续接校验](../../lib/session-import/native-resume.ts#L134-L193)                                                                                                                  |

在「设备」页，有权限的客户端可以读取已连接 Cognia Host 的[操作系统、CPU 和内存](../../lib/remote-host/host-system.ts#L1-L29)。本机还会列出[沙箱连接和可用的执行环境](../../lib/devices/device-runtime.ts#L56-L123)，这些信息不随远程 Host 切换。查询远端工作区时，客户端调用该 Host 的 [`task_workspace_environment_list`](../../hooks/devices/use-host-probe.ts#L71-L94)，后端返回上表的[工作区清单](../../crates/cognia-task-workspace-host/src/host_surface.rs#L660-L666)。它不能列出其他应用账号下的所有环境。Cognia 的 [ADR-0268](../content/docs/en/adr/0268-daily-coding-drives-official-harnesses-through-one-converged-loop.md#L35) 将 T3 Code 作为产品对照。

**同一目录仍有两处差异。** Cognia 读取 [`.cognia/workspace.json` 和支持的 devcontainer 声明](../../lib/project-environment/read-environment-declaration.ts#L3-L21)，未发现 `orca.yaml` 解析器。双方都能读取 `.worktreeinclude`，但 [Orca 的示例](https://orca.dev/docs/model/orca-yaml)包含 `.env.local`，Cognia [创建快照时拒绝这类敏感路径](../../crates/cognia-task-workspace/src/snapshot.rs#L2219-L2238)。仅打开已有目录和新建隔离快照的结果可能不同。工作树仍由原应用使用时，建议先只打开，避免两边同时清理或接管。

## 哪些插件已经存在

- Cognia [固定版本](../../integrations/cognia-plugins.json)为 `cognia-plugins v0.2.11`，提交 `c333398cb379`。本地 `plugin-artifacts.json` 的 SHA-256 与固定值一致，发布清单共 84 个插件。核对固定源码、[产品配置](../../lib/plugin/distribution/product-profile.json)、本地镜像及相邻仓库后，未发现 Orca 或 T3 Code 专用插件。84 是发布清单数量，各端安装范围由产品配置决定。[插件格式转换器](../../lib/plugin/convert/ecosystem.ts#L3135-L3152)也未列出这两个目标。
- [Orca 官方目录](https://github.com/stablyai/orca-plugins/blob/main/orca-catalog.json)当时有 48 项，未命中 Cognia。Cognia [默认市场](../../lib/plugin/package/marketplace.ts#L189-L194)查询失败，返回 `Could not resolve host: plugins.cognia.app`。无法排除外部市场、私有注册表和未收录插件。
- **若“设备”指开发调试用的手机或模拟器**，相邻仓库有 `../cognia-plugins/plugins/cognia-mobile-dev/`，含 `dist/cognia-mobile-dev-0.6.0.zip`。目录处于 Git 未跟踪状态，未进入上述固定发布。其 `src/runtime.ts:25–56,131–156,177–181,225–247` 通过 `simctl`、`adb` 查询并绑定本机虚拟设备。Android 仅接受在线的 `emulator-数字` 序列号，排除普通真机。它可以独立找到同一台本地模拟器，不读取第三方应用的绑定。预览另需相应工具，未做真机验收。对照 [T3 Devices](https://t3.codes/docs/devices) 与 [Orca CLI](https://orca.dev/docs/cli/reference)，不能推断支持 T3 的 Android 真机、远程设备或画面接管。

## 接入建议与验证顺序

### 1. T3 Code 先试现有 MCP 客户端

1. 在 T3 Code 的 Sharing & access 或指定环境菜单复制 MCP URL，或在该服务器执行 `t3 mcp url --json`。使用 [T3 官方提供的 HTTPS 或 localhost 端点](https://t3.codes/docs/outside-agents)，不要把配对链接填进 Cognia 的「添加 Host」。
2. 在 Cognia 桌面端添加 HTTP MCP 服务，设置 [`orchestration:read`](https://github.com/pingdotgg/t3code/blob/v0.1.17/packages/contracts/src/auth.ts#L279-L286)，在 T3 授权页选择 Read only。仅对已经确认的本机或内网服务启用该条目的私网访问。`localhost` 指运行 MCP 客户端的机器。普通内网 HTTP 地址无法完成 T3 OAuth。依据见 [编辑器](../../components/settings/mcp/mcp-server-editor.tsx#L364-L406)、[OAuth 地址校验](../../lib/mcp/oauth-security.ts#L21-L36)、[网络策略](../../lib/mcp/policy.ts#L147-L167)和 [Sidecar 认证](../../sidecar/src/mcp/oauth/flow.ts#L88-L169)。
3. 验证 `tools/list`，再调用 [`t3_environment_read`](https://github.com/pingdotgg/t3code/blob/v0.1.17/apps/server/src/mcp/toolkits/environment/tools.ts#L68-L84) 读取当前环境 ID、名称、平台、版本和可选负载。若服务器开启环境链接，再查 [`t3_environment_links`](https://github.com/pingdotgg/t3code/blob/v0.1.17/apps/server/src/mcp/toolkits/orchestrator/tools.ts#L357-L369)。结果限于该服务器已链接的环境。验收还应覆盖撤销授权、离线、权限不足和空列表。
4. 外部客户端能访问的工具受授权和服务器策略限制。[T3 对外接口](https://github.com/pingdotgg/t3code/blob/v0.1.17/docs/user/outside-agents.md#available-tools-and-limits)将 `device_*`、`t3_worktree_handoff` 等操作留给内部线程。验证通过后，可用 Cognia 的 [`mcpServerPresets`](../../lib/plugin/contracts/capability-bridge-map.ts#L261-L274) 简化配置。

### 2. Orca 用只读 CLI 扩展

按 [Orca CLI](https://orca.dev/docs/cli/reference) 先确认 `orca status --json` 响应，再读取 [`orca host list --json`](https://github.com/stablyai/orca/blob/v1.4.321/docs/site/content/docs/cli/reference.mdx#L65-L72)。该命令列出本机、SSH 目标和已配对服务器。已保存的服务器信息可能来自缓存，不能据此标记在线。Linux 使用 `orca-ide`，避免与 GNOME 读屏器同名。单个项目可进一步查 `orca worktree list`。

用 [`cliTools` 注册](../../lib/plugin/core/manager.ts#L8398-L8437)固定的只读子命令，复用 [二进制识别、授权、审计和 JSON 解析](../../lib/plugin/cli-tools/execute-cli-tool.ts#L1-L31)。建议仅展示来源、目标 ID、显示名称、平台和最近确认时间，区分已保存、在线、离线和未知。保留在原工具中打开的入口，无需读取配对密钥或复制账号。

### 3. 需要统一设备列表时再扩展核心

当前 [插件契约](../../packages/plugin-contract/contract/catalog.json) 与设备列表数据来源中未发现可注册第三方设备发现器的接口。[`sessionImporters` 和 `externalAgentAdapters`](../../lib/plugin/contracts/module-bridge-map.ts#L570-L603) 可以承接历史导入和 Agent 运行协议，[`workspaceBackends`](../../lib/plugin/api/workspace-api.ts#L1-L24) 面向工作区操作。它们不会自动生成已配对 Host。初版可在插件面板单独展示外部环境。若要合并进「设备」页，建议用来源和外部 ID 标识只读记录，保留独立的连接状态和授权。需要 Cognia 调度的机器再走正式 Host 配对。

现有插件中，[Figma Remote](../../plugins/figma-external-service/plugin.json#L30-L47) 展示了 HTTP MCP 预设的写法，[Ripgrep Tools](../../plugins/ripgrep-tools/plugin.json#L18-L34) 展示了如何声明二进制依赖和只读 CLI 工具。新增官方插件应在 `cognia-plugins` 仓库开发，遵循[发布和固定版本流程](../development/WORKFLOW.md#external-repositories-and-releases)。

反向调用另有路径。Orca 可以给内部 Agent [配置 MCP 服务](https://orca.dev/docs/agents/mcp-servers)，Cognia 的 [External Bridge](../../crates/cognia-mcp-server/src/http_server.rs#L251-L264) 可按授权提供工具。这一方向让外部 Agent 调用 Cognia，不能让 Cognia 获得 Orca 设备清单。

## 验证范围

本次执行 Cognia 19 个 Jest 套件共 353 项、Sidecar MCP 45 项、Rust 工作树和快照 2 项、Fleet 终端分类 10 项，均通过。相邻仓库 Mobile Dev 14 个 Jest 套件共 136 项通过。Rust [工作树用例](../../crates/cognia-task-workspace/src/service.rs#L16839-L16917)在临时仓库真实创建附加工作树并验证显式接管。移动插件测试使用模拟的 Host 和工具输出。

插件一致性检查另报 `Host authoring kit ABI mismatch (catalogSha256, sdkSourceSha256, sharedModulesSha256, uiSourceSha256)`。这限制了对插件安装和运行兼容性的判断。当前终端 PATH 未找到 `orca`、`orca-ide`、`t3` 或 `t3code`（Orca 以应用形式安装，见文首更正）。调研时未连接真实服务、完成跨产品 OAuth、安装插件或操作设备。上述 MCP 和 CLI 接入步骤是待验证方案。
