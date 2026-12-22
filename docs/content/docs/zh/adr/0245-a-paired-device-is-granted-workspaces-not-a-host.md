---
title: "0245 — 配对设备获得的是工作区授权，而不是整台 Host"
description: "除了用于本人设备的 Owner 邀请，Host 还可以发出从零权限起步的受限邀请。受限设备按工作区获得授权：读文件、写文件、读会话历史。Host 根据自己可信的根目录解析每个工作区，因此请求方提供的路径或 allowedRoots 不能扩大授权。运行 Agent、终端或浏览器仍是 Host 级授权，除非 Host 能在该工作区强制执行沙箱。Host 管理权限保留原名，不会被重新包装成工作区授权。"
---

# ADR 0245 — 配对设备获得的是工作区授权，而不是整台 Host

**状态：** 已接受（2026-11-29 已实现）
**日期：** 2026-10-31
**相关：** [ADR-0143](./0143-device-console)（设备控制台，未知不等于离线）、[ADR-0149](./0149-a-person-is-not-a-device)（人、设备与成员关系）、[ADR-0172](./0172-remote-access-is-verified-not-assumed)（经过验证的可达性）、[ADR-0182](./0182-a-project-names-the-image-it-runs-in) 与 [ADR-0183](./0183-the-agent-is-brought-to-the-image)（沙箱执行）、[ADR-0222](./0222-a-conversations-files-are-a-view-and-sharing-them-is-a-grant)（文件共享授权）、[ADR-0244](./0244-a-remote-run-has-stopped-only-when-its-worker-says-so)（撤销不等于停止）

## 背景

配对与设备生命周期已经可靠：邀请是一次性的哈希秘密，TTL 为 300 秒或 600 秒；撤销不可逆；已撤销的设备 id 或密钥不能重新注册（`crates/cognia-companion-security/src/security_store.rs`）。授权却不够细：

- **每个邀请都会创建 Owner。** `register_owner_device` 插入 `role = 'owner'`，默认授权包括 `host.admin`、`terminal.open`、`process.spawn` 和 `secret.manage`。配对即获得全部权限。
- **授权按设备划分。** `capability_grants` 的键是 `(tenant, device, capability)`，没有根目录维度。`Control` 打包了 `agent.run`、`workspace.read`、`workspace.write`、`git.write` 和 `workflow.run`。
- **按根目录授权的机制在别处。** External Bridge 按 `WorkspaceRoot.id` 给每个 MCP 调用方授予根目录（`lib/external-bridge/workspace/grants.ts`）；文件共享授权（ADR-0222）覆盖 WebDAV、SFTP 和协作成员。两者都不适用于配对设备。
- **路径约束曾信任请求方。** 远端 `write_text_file_confined` 和 `ensure_dir_confined` 直接使用 RPC 参数里的 `allowedRoots`；在尚不存在的路径段之后出现的 `..` 能通过祖先目录检查，并在写入时越出根目录。两处都随本 ADR 一并修复（由 Host 根目录约束请求；未解析的遍历在创建任何目录之前就被拒绝）。
- **直连路径的身份验证弱于中继。** 中继路径用二维码里的 Host 签名密钥验证。直连路径只在 Capacitor 原生端固定 TLS；在其他客户端上 `serverFingerprint` 被丢弃，而配对后的指纹检查比较的是邀请自带的 `fp`，不是连接上实际看到的证书。

主要场景是同一个人的多台设备（笔记本把任务委派给台式机或常驻 Box）。多人共用的 Host 复用组织成员模型（ADR-0149），不由本 ADR 处理。

## 决策

1. **两种邀请。** Owner 邀请继续用于本人设备，保持现有授权，并且仍是默认配对方式（2026-12-05 再次确认）。受限邀请注册的设备没有任何工作区授权，也没有 Host 管理权限。"配对不自动获得全部权限"指的就是受限邀请，控制台标明设备持有哪一种。

   **设备类别是持续约束，且只能在一处变更。** 任何修改设备能力的写入都不能给受限设备授予 Host 级能力（存储层拒绝，并在打开时再次收紧）。受限设备变为 Host 级设备的唯一途径是类别变更 `companion_device_promote`（存储层 `promote_restricted_device`）：控制台中的明确操作，需通过生物识别确认，并先列出后果；由桌面端自身 IPC 与 host-admin RPC 处理（`approval: interactive`，配对的 Owner 设备需为这次点击签发管理员租约）。设备无需重新配对，即获得 Owner 邀请会给的权限——`owner` 角色与 Owner 默认授权集；其工作区授权随之结束；该变更以 `device.class_changed` 记入审计（含变更前后的类别），推进设备授权版本并关闭其连接流，使其以新权限重新连接。不提供降级：需要再次受限的设备应被撤销，再用受限邀请重新配对。

2. **工作区授权。** 一条授权是 `(device, workspaceId, capabilities)`，能力取自 `files.read`、`files.write` 和 `sessions.read`。`workspaceId` 指 Host 上的工作区（桌面端注册的项目根目录，或 headless Host 的 spawn policy 工作区根下的目录）。授权在设备控制台中列出、授予、撤销和审计。没有授权即没有访问。

3. **由 Host 解析路径。** 每个文件、会话或执行请求都写明 `workspaceId`，Host 从自己的可信来源把它解析为规范根目录：桌面端注册表或 headless spawn policy。请求方的路径和 `allowedRoots` 只能收窄，不能扩大。路径约束对最深的已存在祖先做规范化，在创建任何目录之前拒绝未解析的 `..`/`.` 遍历，创建目录后再次检查，并拒绝最后一段是符号链接的目标。Windows 路径前缀只在规范形式上比较。

4. **执行不靠文件工具来限定范围。** `agent.run`、终端和浏览器访问仍是 Host 级授权。只有当 Host 声明能对该工作区强制执行沙箱（ADR-0182/0183）时，才存在工作区级的 `agent.run`，而且这类运行从不回退到无沙箱启动。授权界面会写明：拥有 shell 权限时，文件工具的限制约束不了目录访问。（2026-12-22 修订：也可以让设备在限定时间内接入单个终端会话，见 [ADR-0274](./0274-a-terminal-is-shared-one-session-at-a-time-and-the-share-ends)。）

5. **Host 管理保留原名。** Owner 和 admin 能力（`host.admin`、`secret.manage`、生命周期操作）显示为 Host 管理。它们从不被呈现为、也不会被迁移成工作区授权，现有 Owner 设备保留这些能力。

6. **变更后重新校验。** 授权变更或撤销对下一个操作生效，并关闭设备的实时连接流。工作区授权可以设为临时：可选的到期时间（最长一年），过期后校验立即拒绝；Host 的安全存储维护任务（每分钟一次，桌面与 headless Host 均运行）在到期时撤销该授权、记录 `workspace_grant.expired` 审计并关闭设备的连接流。控制台在授予时选择期限，显示剩余时间，并可按原期限续期。排队任务和待处理中断在派发或决定时重新校验（ADR-0244 决策 7）；运行中的任务走 ADR-0244 的停止流程。

7. **每条路径都验证身份。** 直连配对在所有能固定的客户端上固定 Host 的 SPKI（桌面端用自己的 TLS 栈，Capacitor 用原生能力），在邀请被消耗之前，把固定值与连接上的证书比较，不一致即拒绝。配对房间在邀请被兑换时关闭，而不只是到期时关闭。

## 影响

- 受限设备可以读写某个工作区的文件和历史。要在那里运行 Agent，需要 Host 级信任或带沙箱的工作区。这是有意为之：任何更弱的方案都会宣称一条 shell 能越过的边界。
- 新增记录和协议字段：邀请类型、Host 上的 `workspace_grants` 表，以及文件和会话请求上的 `workspaceId`。仍发送原始路径的旧客户端，对受限设备一律被拒绝。
- Composer 中的远端 `@file` 引用使用已授权工作区上的 `files.read`。

## 未完成

- 组织范围或跨人员的委派（由 ADR-0149 的成员关系负责）。
- 按工作区区分的浏览器 profile。
- 在 `files.write` 和 Host 级 `agent.run` 已覆盖范围之外，对 git 或工作流操作的单独授权。

## 考虑过的方案

- **所有配对都从零权限起步。** 符合"配对不授予任何权限"的字面要求，但会给最常见的场景——本人自己的设备——多加一步。受限邀请覆盖另一种场景。
- **对 Agent 做"软"工作区限制并加警告。** 否决：它宣称了一种 shell 能突破的约束。

## 实现记录（2026-12-13）

- **存储与登记**：`SecurityStore` 迁移 `workspace-grants-adr0245-v1` 新增 `workspace_grants` 表、`owner_invitations.invitation_kind`（`owner` | `restricted`）与 `devices.restricted` 字段。兑换受限邀请仅注册 `role = 'member'`、`restricted = 1` 且零 `capability_grants` 的设备。
- **鉴权执行**：`crates/cognia-companion/src/remote_execution.rs` 对受限设备强制校验 `has_workspace_capability`（`files.read`、`files.write`、`sessions.read`），并拒绝缺失 `workspaceId` 的原始路径请求（返回 `403 missing_workspace_grant`）。
- **RPC 与界面**：新增 `host.admin` 命令 `companion_create_restricted_invitation`、`companion_workspace_grants_list`、`companion_workspace_grant_set` 与 `companion_workspace_grant_revoke`，已接入配对界面的受限零权限开关（`PairInvitationBlock`）和设备控制台的工作区授权面板（`WorkspaceGrantsSection`，显式提示主机级 Shell/Agent 授权除非在容器沙箱中运行否则会绕过文件工具限制）。
- **受限设备自身的访问**：受限设备无需授权即可调用两个命令（`RESTRICTED_DEVICE_OPEN_COMMANDS`）：用于发现的 `fs_workspace_roots`，以及报告该设备自身授权（空列表）的 `host_feature_manifest`。对受限设备，Host 的发现结果不含任何根目录，只返回 `grantedWorkspaces`（id、名称、生效的授权），从不返回路径。设备目录只收录这两个命令以及设备在某个工作区上持有授权的工作区文件与历史读取命令，因此目录仍与分发实际执行的范围一致。事件流仍不对它开放：其 socket ticket 需要 `host.observe`。`files.write` 授权即所有者对这些写入的长期批准：设备无法签发交互式管理员租约（`host_admin_lease_issue` 需要 `host.admin`），因此 `authorize_approval` 接受授权覆盖的写入，并每次重新读取授权。客户端以 `cognia-workspace:<id>` 作为已授权工作区的根（`lib/files/granted-workspace.ts`），`workspace-fs` 将其作为 `workspaceId` 发送。`/devices/granted-workspaces` 列出授权并逐个浏览工作区：带版本校验的读取与编辑，以及按授权允许的新建文件或文件夹、重命名、移到废纸篓（可撤销）。`/devices` 提供入口。
- **启动**：受限设备仅凭清单启动。清单中该设备的 Host 授权为空列表时，客户端即认定它不持有任何 Host 能力（`lib/runtime/operation-availability.ts` 中的 `hostGrantsNothing`）。此时 Web 与手机端启动会跳过 host-state、事件流、下行同步及其后的所有安装步骤（能力上报、远程步骤服务、推送），连接状态只取自 RPC 平面（`grantScopedConnectionState`），设备无需重试循环即可上线。所有依赖 Host 的界面都报告 `requires-grant`（原因 `no-host-grants`）并从导航中隐藏；在客户端本地运行的界面和 `/devices` 保留，不可用页面链接到 `/devices/granted-workspaces`。
- **工作区历史对话**。受限设备获授 `sessions.read` 后，只能在带有 `workspaceId` 的 `session_list` 和 `message_get_by_session` 中读取历史。每次翻页，Host 在读取前后都重新核对目录授权。专用的内部桥接命令 `workspace_history_read` 绑定主机当前账号和注册的根目录，由已连接的桌面端或无界面主机的 Brain 核对项目、主根目录或显式本地执行根目录，以及会话的当前归属。无界面主机的受管路径必须能唯一定位一个项目。旧版或离线 Brain 不会回退到全局历史或本地 SQLite 副本。
- **可见范围**。标题和消息正文遵循成员可见范围，分页沿用 `pageSize` 和 `pageToken`。列表不含已归档、协作、外部连接器、交接、内嵌及绑定其他执行根目录的对话。正文只含用户和助手的可见文本，不包含工具调用、媒体、附件和消息元数据。授权不包含文件读写、修改会话或订阅主机事件流。
- **升级与撤销**。提供此能力的 Host 在历史授权记录中返回 `historyScope: "workspace-text-v1"`。此前未生效的历史授权需重新确认。受限设备在 `/devices/granted-workspaces` 查看历史，内容不落入本地会话数据库。页面回到前台时和在前台查看历史期间每隔 30 秒会重新查询授权，检测到撤销后关闭历史视图。
