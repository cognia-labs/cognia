---
title: ADR-0082 — 远程开发 / 连接远程 Cognia 主机
description: 桌面外向传输路由、远程主机注册表,以及会话级「当前主机」模型——让本地桌面 UI 驱动一台远程 Cognia 服务器上的终端、文件与 git。
---

# ADR-0082 — 远程开发 / 连接远程 Cognia 主机

**状态**: 已接受 (2026-07-17)

## 当前能力修订（2026-08-13）

当前能力矩阵已经包含 code-server relay、Cloudflared transport 与 remote external-Agent execution，超过原始缺口描述。后续 remote LSP 只能在测试过的能力矩阵证明缺失时扩展现有 remote-host adapter；不授权第二套 remote-development transport。

## 背景

`cognia-server serve` 已经能在远程机器上立起一台完整的无头 Cognia:它绑 `0.0.0.0`、强制 master key、pin 自签 TLS 指纹,并对外提供与 Capacitor 移动端同一套 companion 数据面(`/api/v1/_rpc/*`、`/ws/v1/terminal`、`/ws/v1/events`)。客户端传输契约(ADR-0012)只有两个方法——`call` 与 `subscribe`——而每一个工作区面(文件、git、一次性终端命令、chat、external-agent RPC)都经由单一进程级 `transport` 绑定、每次调用现读。

唯一的架构级缺口在桌面侧:`pickTransport()` 硬选本地 `TauriTransport`,没有任何路径能把 `transport` 指向远程主机。于是桌面能"托管"一台 Cognia,却永远无法 "驱动"一台。本 ADR 记录桌面如何在**不重复实现**已有的传输 / 终端 / 事件 / 配对 /WAN 机制的前提下,获得外向"连接远程 Cognia 主机"模式。

动工前必须先拍两个问题(来自实施计划的 OPEN 项):

- **OPEN-1** — 桌面只有一个全局 `transport`,如何同时驱动本机与远程主机?
- **OPEN-3** — 一个存远程凭据、pin 远程指纹的外向客户端是安全姿态的改变。v1 是否值得?

## 决策

1. **以 `RoutingTransport` 做外向路由(拍定 OPEN-1,选 a)。** 桌面上 `pickTransport()` 把本地 `TauriTransport` 包进 `RoutingTransport`。`Transport` 契约只有 `call` + `subscribe`,故该包装是忠实代理:装有"当前远程"transport 时委派到远程,否则直接透传本地。没有激活任何远程主机时,它与旧行为逐字节一致——这就是零回归基线。切换当前主机只是模块级持有者上的一次指针替换;约 480 个 `transport.call` 站点与 `subscribe` 事件流会自动跟随,因为它们都每次调用现读活绑定。被否的替代方案(全局保持本地、给每个远程感知功能塞第二个 transport 实例)不采用:它会把 per-target transport 重新穿引到 terminal/fs/git/agent 各调用点,丢掉"调用点零改动"这个让本方案廉价的性质。

2. **一张远程主机注册表,独立于单服务器 companion 配置。** `companion-storage` 只存一台已配对服务器(移动端模型)。要驱动**多台**远程 dev box 需要多条目注册表:每个 `RemoteHost` 是一个标签 + 一份完整 `CompanionConfig`(baseUrl、deviceJwt、指纹……)。主机**列表**落盘(localStorage,`cognia.remoteHosts.v1`); 注册表原样复用既有配对客户端(`redeemPairCode` / `redeemPairJwt` /`decodePairPayload`)、配置形状与指纹 pin——不新造配对、加密或 WAN 代码。

3. **当前主机是会话级的,默认本地。** 注册表持久化"存在哪些主机",从不持久化 "哪台被激活"。每次启动都从本地开始;用户显式激活某台主机才进入远程会话。这是安全默认——app 永不在启动时静默驱动一台远程机器——也省去了启动时重激活的接线。

4. **远程终端复用持久主机会话,以当前主机为门。** 无激活主机时 `selectTerminalTransport()` 返回 `tauri-channel`(本地 PTY),有激活主机时返回 `ws`(`RemoteTerminalSession`)——这是"桌面指向远程"唯一渗入终端栈的地方。此前生产从未接线的 companion 端点解析器被安装,用以解析当前主机的 `{ baseUrl, deviceJwt }`。无新 session 子类。规范端点为 `/ws/terminal`,同时保留 `/ws/v1/terminal` 兼容别名。device JWT 只用于换取短时、单次 socket ticket, 不进入 WebSocket URL;断线重连 / 回放由持久终端主机进程负责。

5. **文件与 git 免费即远程。** `workspace-fs` 与 `git/commands` 是纯 `transport.call` 包装,故零新代码即跟随 `RoutingTransport`。`fs_read`/`git_status`/`git_diff`/`git_log` 是读档级,持 device JWT 即可达远程; `fs_write`/`git_commit`/`git_push` 是 CONTROL 级,还需远程在其 control-allow-list 中授权本设备。该能力边界被诚实呈现,而非隐藏。

6. **安全姿态(拍定 OPEN-3)。** v1 的姿态变化极小且已有先例:桌面存一个远程 **device** JWT 并 pin 一个远程 TLS 指纹——正是移动端今天所做。它不引入外向 SSH、不改 sandbox env、不新增 keyring 条目。既有护栏——强制 master key、指纹 pin、单次 pair JWT,以及服务端强制的 READ_ONLY / CONTROL / SERVICE_ONLY 能力门——限住爆炸半径。更重的姿态改变(外向 SSH、对 `0.0.0.0` 做 provisioning) 属于 SSH 阶段,另立 ADR。

7. **范围与分期。** v1 交付远程**终端 + 文件 + git**(本 ADR)。以下各有具体原因被有意推迟,非疏漏:
   - **远程 external agent** —— `spawn/send/kill/get_external_agent_status` 臂是 SERVICE_ONLY,device JWT 永不可达。启用它需要一套 service-token 凭据模型**以及**无头 external-agent initializer 抽取(ADR-0059)。两者落地前推迟。
   - **远程 code-server / LSP** —— code-server 这一半已被推翻。本段写在 relay 之前:`codeserver_supported/ensure/status/stop/stop_all` 现在是 `target: "execution"`,可经 http、websocket、webrtc 抵达主机; `src-tauri/src/codeserver/remote.rs` 持有主机侧实例,`relay.rs` 与 `lib/codeserver/remote-relay.ts` 在它前面架起桌面自己的固定回环 relay。上方的头部修订已经这么写了。仍然推迟的是「应用驱动编辑器」的那一半: 所有 `codeserver_agent_*`、`codeserver_open_file` 以及 settings / argv 的读写仍是 `target: "client"`,所以接管远程主机时工作台可以照常手工使用, 而 Agent 驱动、主题同步与语言同步会主动停下 (`components/editor/project/code-server-pane.tsx` 关掉它们,引擎切换器在界面上说明原因)。`lsp_*` companion 臂同样仍不存在。推迟(v3)。
   - **SSH provisioning** —— 自动 provisioning 仍推迟(v3)。下述显式 SSH 终端 profile 不属于 provisioning。*隐式*建隧道同样仍推迟;§9 中逐条显式启用的端口转发恰恰是"隐式"的反面,不构成对本条的推翻。

8. **SSH 终端安全补充决策（2026-07-31 接受）。** 显式 SSH 终端 profile 仅在以下 fail-closed 边界内允许:
   - 原生终端主机拥有 `russh` 连接。renderer 与远程设备只能选择已同步的 profile id;密码与私钥口令由原生代码从 `cognia-ssh` OS keyring namespace 解析,绝不进入 profile JSON 或终端 wire protocol。
   - 服务端 key 使用专用、仅 owner 可读写的 `known_hosts`。首次连接记录指纹(TOFU); 后续必须匹配,变更即拒绝连接。UI 显示 key 是 learned 还是 verified 及其指纹。
   - 私钥路径是本地主机配置,不是远程调用参数。远程客户端只能启动主机已同步的 profile,不能提交任意 SSH host、username、credential ref、key path 或 shell command。
   - SSH 仅在用户创建并选择 profile 后产生外向连接;它不新增 inbound 监听端口、不 provisioning 服务器、不削弱 TLS/device pairing,也不绕过 terminal grant、controller lease、replay 限额与单设备 session 配额。

9. **SSH 端口转发与跳板机补充决策（2026-08-16 接受）。** 跳板机与显式端口转发仅在以下边界内允许。本节修正 §8 中"不新增 inbound 监听端口"一句——该句写于尚无转发能力之时:`-L` 规则会在本机绑定端口,启用的 `-R` 规则会让远端服务器绑定端口。二者不是被放行,而是被收窄:
   - **两端一律绑定回环。** `127.0.0.1` 是 `crates/cognia-terminal/src/ssh_forward.rs` 里的常量而非配置项,两个方向都如此。不存在任何一种 profile 形态能把它放宽——即便服务器开启了 `GatewayPorts` 也不行,而那恰恰是用户最难察觉差异的场景。
   - **`-R` 逐条默认关闭,须显式启用。** 远程转发会在别人的机器上开一个指回本机的监听套接字,因此新建的规则是惰性的,UI 陈述的是这一后果而非机制。`-L` 默认开启:它只在本机监听。
   - **转发配置永不随同步 profile 下发。** `buildSynchronizedSshProfiles` 不输出跳板链与任何转发规则,因此手机或局域网客户端凭 profile id 只能拿到 shell, 永远无法让桌面(或桌面可达的服务器)开监听端口。此不变量由测试钉死,而非依赖"恰好没有复制字段"。
   - **在运行中的会话上启停转发仅限本地身份**(`TerminalHost::set_forward_enabled`), 理由与 §8 中重新信任变更的主机密钥相同。
   - **每一跳都是独立的服务器。** 跳板机以自己的账号、自己的 keyring 条目认证, 并针对同一 `known_hosts` 做 TOFU 校验;任意一跳密钥变更都会让整条链 fail closed 并指明是哪一跳。链长上限 5 跳,成环在解析阶段即被拒绝,不会触及套接字。
   - **转发状态是拉取的,从不推送。** `SshForwardControl` / `SshForwardSnapshot` 是一对请求/响应;主机从不主动发送,从而保持 ADR-0033 的不变量:旧客户端永远不会收到它无法解码的 frame kind。
   - **入站转发通道按端口鉴权。** 客户端拒绝任何端口不属于本会话已启用规则的 `forwarded-tcpip`,并直接拒绝服务器发起的 `direct-tcpip`。

## 影响

- 无激活远程主机时桌面 transport 不变;远程路由在显式激活主机前是惰性的,故本地行为不会回归。
- 任何建立在 `transport.call` / `transport.subscribe` 上的功能,在有激活主机时自动获得远程能力——新面免费获得,且不得假设调用一定是本地。
- 会话中途激活主机不会重定向已打开的订阅(它们在订阅时绑定);应跟随当前主机的面在其变化时重新订阅。切换前后打开的终端各自指向 spawn 时激活的主机。
- CONTROL 级远程操作(写、commit、push)在远程授权本设备控制前会以清晰的能力错误失败——这是服务端 allow-list 决策,不是客户端 bug。
- 远程 agent、远程 LSP、SSH provisioning 各阶段继承本 ADR 的当前主机模型与注册表;它们增加的是能力,不是第二套连接机制。

## 2026-07 operation 级能力契约

上述粗粒度 placement capabilities 继续供 workflow 使用，但管理界面改用 `host_feature_manifest`。版本化 manifest 将 `hostBuildId`、具体 operations 与运行限制绑定在一起；激活/重连时刷新，主机构建变化时丢弃缓存。缺失、未知或陈旧的 manifest 对写操作一律表示拒绝，客户端不再用乐观写调用探测能力。

设置页明确分成“远程主机执行”“控制端代理”“当前不可用”三类。未完成的功能不得广告；当前会话 Skill 附加、Bridge 托管 relay 与 direct TLS 在完整传输和安全链路落地前保持缺席。

远程 Claude 响应命令携带服务端盖章的执行上下文（`hostId`、原设备、session、generation、request id、签发/过期时间）。传输层现在只把带上下文的事件交给来源设备，并拒绝错误设备、陈旧 generation、重放、重复和过期响应 ID。在所有响应都绑定真实 pending request、且具备 session 级工具授权前，`claude.controller-tool-proxy` 不会被广告。原子 Skill 写入和主机托管 Bridge 生命周期也会保持未广告，直到 owner、过期、健康检查和迁移要求全部完成。

## 2026-08 Source Control 安全修订

远程 Git 不再通过转发 renderer 路径来“免费远程化”。当前账户的项目根目录会注册为不透明工作区；设备客户端仅使用 `workspaceId` 加经过校验的相对路径寻址。只有主机解析绝对路径，并重新授权规范化后的 worktree 与 Git 目录，阻止嵌套仓库或向上发现造成越界。响应会清除主机路径，身份读写仅允许 repository-local。

`source-control.git` 在 `host_feature_manifest` 中逐一广告所有现有 Git 操作。交互式变更必须使用 `host_admin_lease_issue` 签发的设备绑定、精确命令 lease，TTL 为 120 秒；客户端不会自动续期，也不会重试已过期或送达不确定的变更。Source Control 在 Tauri 与已配对客户端显示，在独立 Web 隐藏；远程界面仅在可见时每五秒轮询。

**Headless 工作区来源（2026-08-16）。** 桌面端的不透明工作区来自 renderer 通过 `fs_set_allowed_roots` 注册的根目录；headless brain 从不运行 renderer，因此该注册表始终为空，`source-control.git` 也一直未向 headless 主机公开（ADR-0059 host-parity Class E）。现在 headless 主机改由策略所有的 workspaces 根目录派生 Git 工作区：其下每个直接子目录都是一个工作区，`workspaceId` 即目录名，经 `SpawnPolicy::validate_workspace_root` 解析——与 `authorize_workspace_root` 对 `workspace.files` 施加的信任边界完全相同。两种主机公开完全一致的 `source-control.git` 操作集；桌面注册表与 headless 策略根目录不能识别彼此的 ID。

## 2026-08 ADR-0131 修正 —— 收件箱跟随活跃宿主

激活远端宿主只改写了 RPC 路由，没有改写 Dexie，于是收件箱一直渲染着一个无人对话的宿主的本地镜像，其写入控件也作用在那个陈旧的数据库上。

在 ADR-0131 下，只要 `isRemoteHostActive()`，收件箱写路径就解析为 `"remote"`，且优先于本地运行时检查——桌面端在基线里仍声明 `connector-runtime`，但远端激活期间其本地运行时已被拆除，因此若路由为 `"local"`，这次写入会变成一个没有任何运行中 adapter 会投递的出站作业。

`lib/sync/host-invalidate.ts` 同样在本桌面作为薄客户端时跳过：它的行是远端宿主行的镜像而非权威，让它自己配对的手机从这里重新拉取只会拿到陈旧数据。

按远端宿主整体切换应用数据库——使读取像现在的写入一样完整地跟随活跃宿主——仍然待办。在它落地之前，驱动远端的桌面端的读取由 companion 同步提供，而非切库。

## 2026-10 修订：SSH 路由、链路保活与主机切换

依据对 SSH 与远程主机两条链路的端到端审计，对照代码逐条记录变更及其修复的缺陷。

**1. 同步到主机的 SSH 配置携带跳板链，但仍绝不携带端口转发。** §9 把两者都视为“隧道”一并剥离，但二者性质不同：转发规则会让某台机器开启监听端口，远程设备绝不能触发；跳板链不开启任何端口，只是到达配置所指机器的路由。剥离跳板链导致所有经由主机发起的连接、以及所有 SFTP 操作（在任何外壳上都从同一份映射解析配置）都直连目标，要么连不上，要么连到别的机器。现在 `buildSynchronizedConnectRequest`（`lib/terminal/ssh-forwarding.ts`）输出解析后的跳板链、不含任何转发规则；跳板链无法解析的配置不再同步，这类请求会得到“主机上没有该配置”的回答，而不是连到别处。每一跳仍使用主机上自己的钥匙串条目认证，并对同一份 `known_hosts` 做 TOFU 校验。

**2. 设备发起的连接在主机内被收窄，而不仅在同步边界。** 桌面端携带完整 `sshRequest` 的 Spawn 帧会把请求（含转发规则）存入主机的 `ssh_profiles`，随后设备按同一 id 发起连接时会拿到这份副本。现在 `TerminalHost::spawn_synchronized_profile` 对所有非本地身份的请求调用 `narrow_ssh_request_for`，清空 `local_forwards`、`remote_forwards` 与 `project_id` 并保留跳板链，并在 `host.rs` 测试中通过真实跳板机端到端固定。SFTP 对任何身份都不带转发。

**3. 桌面端始终从本机拨号自己的 SSH 配置。** 当远程 Cognia 主机处于激活状态时，首选终端传输是 `ws`，`connectSshFromDock` 以前会把配置 id 发给该主机；而该主机只持有它自己桌面端同步的配置（id 形如 `ssh-N`），于是请求要么失败，要么匹配到另一台机器的 `ssh-1`，用别人的凭据打开了 shell。配置、跳板链与钥匙串条目都在本桌面，`SshTerminalSession` 也直接连接本机终端主机，因此在桌面端无论激活哪个主机，SSH 都从本机发起，shell 选择器也会说明这一点。非桌面端则只有经由主机这一条路径。

**4. 链路保活。** `client_config()` 原先设置 30 秒空闲超时且没有保活，空闲 shell 30 秒即断开，重连阶梯会打开一个新 shell，远端 shell 状态随之丢失。没有采用 russh 自带的 `keepalive_interval`：它在认证完成前触发时不发送任何数据却不断重置空闲计时器，会把卡住的握手变成永久挂起。改为由 `spawn_heartbeat`（`crates/cognia-terminal/src/ssh.rs`）在认证完成后每 15 秒向每一跳及目标发送一次 `keepalive@openssh.com`，一次只发一个；回复计为收到的数据，因此存活的空闲会话不会触发 30 秒窗口，而失联的对端仍会在最后一个数据包后约 45 秒被断开。由于池化的 SFTP 连接不再自行过期，主机每秒一次的维护节拍现在会调用 `reap_idle_sftp`，`IDLE_TTL` 由此得到真正执行，而不是等到下一次 SFTP 调用时才生效。

**5. 连接只有一条路径，切换只有一条路径。** `useSshConnect`（`hooks/terminal/use-ssh-connect.tsx`）是唯一的连接流程，由设置编辑器、终端面板、设备控制台和手机端共同挂载：在拨号前拒绝未保存密码的目标**或跳板机**以及无法解析的跳板链，并附带打开对应配置进行修复的操作；主机密钥变更被重新信任后自动重试；所有标记都会被翻译。SSH 标签页的“重启”改为从已保存配置重新连接（`restartFromDock` 拒绝非本地 PTY 的行，而不再把 `ssh user@host` 当作本地命令重新启动）。对于远程主机，`useExecutionHostSwitch` 是唯一的切换路径，所有由用户发起的激活、重连、回到本地以及删除当前激活主机，都经过其运行中任务保护；GitHub runner 租约结束时自动回到本地被有意豁免，因为那台机器已经不存在。

**对上文记录的更正。** 主机注册表持久化在 `cognia-remote-hosts`（store 版本 3），而非 `cognia.remoteHosts.v1`；其中保存的是凭据保险库里的 ES256 设备密钥，而不是设备 JWT。`RoutingTransport.subscribe` 会在激活主机变化时重新绑定所有已打开的订阅（先绑定新目标再释放旧目标），取代“后果”一节中“已打开的订阅不会重新指向”的说法。

## 2026-11-29 修订 — SSH 双模式、混合引擎、显式 `hostScope` 与 `/devices` 收口

- **SSH 双模式（`D1.1` / `D1.2`）**：在完整 Cognia Host 部署之外，桌面端支持零远端部署的 **轻量 SSH 工作区**（`lib/terminal/lightweight-ssh-workspace.ts` + `crates/cognia-terminal/src/ssh_exec.rs` 连接池执行），提供终端、SFTP 文件、端口转发及受 Workspace Trust 门控的命令执行，并在 UI 中显式标明 **无沙箱 · 等价 Shell · 断开即停**，不宣称容器隔离或离机常驻。
- **混合 SSH 引擎（`D1.3`）**：默认保持纯 Rust `russh` 引擎并补齐 `keyboard-interactive`（2FA/PAM）、`-D` 仅回环 SOCKS5 动态转发、`ProxyCommand` stdio 管道、原子 `0o600` `known_hosts` 写入及认证前严格主机密钥 TOFU 确认；桌面端同时提供可选 **系统 OpenSSH 传输**（`crates/cognia-terminal/src/ssh_openssh.rs`、`ssh_openssh_probe`），在不启用存在安全隐患的 `russh/rsa` 特性的前提下兼容旧 RSA 服务器、主机证书与 FIDO2 硬件密钥。
- **显式 `hostScope` 与无头 Host SSH 配置（`D1.4`）**：SFTP、端口转发与 SSH 配置同步显式携带 `hostScope` 作用域（本机 vs 当前远端 Host），消除跨主机串台；无头 `cognia-server` 提供 owner 级 `ssh_host_profiles_{list,upsert,delete}`，原子 `0o600` 持久化至 `host-ssh-profiles.json` 并实时同步到 `terminal-host`。
- **桌面本地容器与 UI 收口（`D3.1`–`D3.4`）**：桌面端 `cognia-sandbox-pool` 启用本地 Docker Driver（`localDockerEnabled`）；内置 Agent `container` 档位通过桌面 `environment_local_call` 对齐容器执行面；Windows 支持可选 WSL2 `bwrap` 隔离且无后端时严格 fail-closed。远程主机 CRUD 统一收敛至 `/devices`，聊天顶栏通过 `SessionEnvironmentChip` 持续展示执行位置与隔离级别。

## 2026-12-14 修订 — 轻量 SSH 工作区已接入（`D1.2`）

上文的门面此前处于未接入状态。现在它并入终端模块（`lib/terminal/`，原 `lib/ssh-workspace/` 目录已删除），可从三处进入，三处都打开同一个流程（`components/terminal/ssh-workspace/ssh-workspace-open-host.tsx`，挂载在主窗口的终端 UI effect）：

- **入口。** `/devices` 的 SSH 主机卡片在“连接”旁提供“作为工作区打开…”，并附“无沙箱 · 等价 Shell · 断开即停”的说明与安装 Host 的引导；终端面板“+”菜单中的每个 SSH 主机提供“仅终端”与“作为工作区打开…”；命令面板通过终端模块清单的 `searchProviders` 列出最近的远程工作区（从绑定了远程工作区的对话推导，不新增存储）以及每个已保存主机的“打开 SSH 工作区…”。
- **流程。** 在 SFTP 浏览器中选择文件夹，用 `sftp_realpath` 解析，仅在首次打开时询问是否信任，然后以内置智能体新建一个绑定到该文件夹的对话；终端面板打开一个 SSH 标签页并进入该文件夹。
- **绑定。** `SessionSshWorkspaceBinding`（`{ kind: "ssh", profileId, remoteRoot }`）是现有执行上下文中 `workspaceBinding` 的第三种类型。它的 `projectId` / `projectRoot` 镜像保持为空，所有本地根目录解析器对它都返回“无”：`resolveExecutionRoot`、`resolveSessionWorkspace`、`resolveEffectiveCwd`（因此这类对话的回合没有本地 cwd、不做本地指令发现、不套用工作区能力覆盖）、`resolveSessionCwd`、对话文件空间以及容器 Shell 的放置。把对话移动到另一个工作区只会重新归档，绑定保持不变。聊天环境标签从绑定推导出 `lightweight-ssh`，面板为它显示远程文件树与编辑器。
- **信任。** 远程信任保存在现有的 Workspace Trust 文件中，作为 `folders` 旁的 `remotes` 列表，键由 SSH 配置 id、主机密钥指纹与规范化后的远程根目录组成（`ssh-remote://<profile>/<fingerprints>/<root>`），子目录继承信任。每次检查都会重新读取指纹，因此主机密钥变化后该文件夹重新变为不受信任。提示提供“信任并打开”与“以受限模式打开”。受限模式只能列出与读取：所有调用方都经过的门面会拒绝 SFTP 写入（上传、覆盖、删除、新建目录、重命名）与命令执行，并通过 `sftp_realpath` 把每个路径限制在根目录内，`..` 与符号链接逃逸都会被拦下。受限的文件树为只读并提供“信任此文件夹”操作，信任状态也可以在环境标签中更改。独立的 `/devices` SFTP 浏览器保持不变。
- **智能体工具。** 绑定的对话获得 `ssh_workspace_list`、`_read`、`_write` 与 `_exec`，`effect` 如实声明、consent 为 `default`，因此和其他工具一样遵循全局权限模式；文件夹未受信任时，无论处于哪种模式，写入与命令都会被拒绝。按回合的能力授权（ADR-0198）为这类对话移除本地文件系统与 Shell 工具，终端模块清单的 `context` 告诉模型它在哪台主机的哪个文件夹中工作以及该文件夹的信任状态。
- **子运行在同一文件夹中工作。** 绑定的对话发起的每个运行都在对话所在的位置工作，绝不在本机运行：委派的子智能体（前台或后台、其恢复与续跑、分叉技能、嵌套派发），插件、IDE 桥接或外部桥接为该对话派发的子智能体，编排计划的智能体步骤，旁聊，派生任务，分支，附属子会话与分叉，都会获得绑定到同一 `{ profileId, remoteRoot }` 的会话（`lib/workspace/remote-workspace-inheritance.ts`），因此上文的授权、`ssh_workspace_*` 工具、信任状态与模型上下文对它们的作用与对对话本身完全相同。房间成员与协作共享运行本就以房间或对话自身的行解析；工具从房间读取房间成员的绑定。绑定由宿主从运行所属的对话推导，绝不取自调用方参数。子运行失败即关闭：无法读取对话行时不启动子运行；复用或续跑的子会话必须指向同一文件夹；为其他文件夹（或没有文件夹）冻结的持久后台派发会在准入时被拒绝。
- **子运行无法跟随时直接拒绝。** Squad：每个成员都在由本地仓库准备的持久环境中工作（ADR-0169），因此 `startSquadRun` 以 `remote_workspace` 拒绝，重新进入的运行会被挂起；计划的 `teammate_dispatch` 步骤出于同样原因被拒绝。会在外部智能体上运行的子智能体也被拒绝，因为它是本机上的进程。Router + Fusion 的引擎角色（Claude Code、Codex）会读取本机文件，同样被拒绝。每种拒绝都会在对话、步骤或角色错误中说明原因，而不是在本机执行。
- **仅 Host 提供的能力。** 离线运行（线程交接对话框）、沙箱隔离（输入框的沙箱盾牌）、定时任务（输入框中的建议，调度器也会拒绝此类运行）与外部 CLI（运行时选择器，发送路径也会拒绝非内置通道）在各自真正的门控点显示“安装 Cognia Host”引导，复用 `SshHostInstallEntry`。机器人没有按对话的入口可供门控，模型上下文会说明它们需要 Host。
- **仅限桌面端。** 在 Web 与移动端，以及激活了远程 Host 时（回合会在那台 Host 上运行，而不是本机），入口处于禁用状态并说明原因。

## 2026-12-15 修订 — 轻量 SSH 工作区中的 `!`、停止与其余门控

- **`!` 在远程主机上运行。** 绑定对话中的 `!` 命令绝不在本机运行，而是通过门面的 `personStart`（`lib/shell-intelligence/ssh-shell-run.ts`）在 SSH 主机上、远程根目录中，以主机的登录 Shell 在 `cd -- <root> && (…)` 内执行。这是用户本人在输入，与 SSH 终端标签页相同，因此不受 Workspace Trust 门控，受限文件夹中也能运行；其工作目录仍被限制在根目录内。`personExec` 与 `personStart` 是门面中仅有的跳过信任检查的调用，只有输入框的 `!` 路径能到达它们。智能体的 `ssh_workspace_exec` 仍受信任门控。
- **远程 `!` 是一个作业。** `crates/cognia-terminal/src/ssh_exec_job.rs`（`ssh_exec_job_start`、`_list`、`_read`、`_wait` 与 `ssh_exec_cancel`，经 `lib/terminal/ssh-exec-jobs.ts` 读取）是 Host 作业的远程对应物。输出从按字节偏移读取的有界环形缓冲（最后 1 MiB；卡片显示最后 64 KiB，与 Host 作业相同）流入卡片。“移到后台”与本地作业一致，作业中心也会列出它。它没有超时，并沿用 Host 监管器的单对话与全局上限。作业登记在本应用内：重新加载的窗口会接回卡片，其他设备或应用重启后的本机则显示为已分离。
- **停止。** 命令在无终端的情况下运行。停止会发送 SSH `signal` 请求 `TERM`（RFC 4254 §6.9），等待 3 秒让主机报告结束，再发送 `KILL` 并多等 2 秒，然后关闭通道。主机确认了结束的停止报告为已停止；其余情况报告为未确认：关闭一个无终端命令的通道并不会向它发信号，sshd 会保留该进程，它会一直运行到下一次写输出或自行结束。可选的系统 OpenSSH 传输无法发送 `signal` 请求，因此它的停止总是未确认。`ssh_workspace_exec` 背后的一次性 `ssh_exec_command` 使用同一引擎，因此被取消的智能体调用也以同样方式停止其命令。
- **徽标。** 因此徽标不再写“断开即停止”，改为 **无沙箱 · 等同 Shell · 需本桌面保持连接**：工作区只能通过本桌面的连接工作，但不承诺远程命令会随连接断开而结束。
- **补全。** `!` 补全（`lib/shell-intelligence/ssh-completion.ts`）通过门面受限的 `list` 提供远程文件夹中的路径，以及 Shell 内建命令与仓库内的 CLI 规格；不提供任何来自本机的内容，也绝不为了查询 `$PATH` 在主机上执行命令。
- **网络围栏。** 模块工具声明可以写 `network: true`。四个 `ssh_workspace_*` 工具都带有它，因此受个人出网围栏限制的回合拿不到其中任何一个，读取也不例外：每次调用都会离开本机。
- **定时任务与 IM。** 任务调度器在创建、更新或导入时就拒绝以绑定对话为目标的任务（`SSH_WORKSPACE_UNSCHEDULABLE`，`lib/scheduler/ssh-workspace-schedule.ts`），智能体的 `schedule.*` 预检也会在请求确认之前拒绝；执行器仍会拒绝此类运行。IM 的 `/resume` 拒绝把绑定对话关联到频道。

## 2026-12-17 修订 — Squad 在轻量 SSH 工作区中工作

本修订取代 2026-12-14 修订中对绑定对话里的 Squad 及计划 `teammate_dispatch` 步骤的拒绝。从这类对话发起的 Squad 现在就在该文件夹中运行：每个成员在 SSH 主机上拥有自己的 Git 工作树，运行通过与本地运行相同的流水线在主机仓库中审查与集成。对外部智能体子智能体与 Router + Fusion 引擎角色的拒绝保持不变。

- **发起与授权。** `startSquadRun` 从对话的行读取文件夹（无法读取时以 `workspace_unreadable` 拒绝，而不是在本机运行），针对该文件夹评估就绪状态，并把绑定作为 `remoteWorkspace` 冻结在运行的执行约束旁。该字段属于应用侧：插件契约的 `AgentTeamExecutionConstraints` 不变，每次读取都会校验（`readFrozenRemoteWorkspace`），不是绑定的字段会以 `missing_execution_constraints` 挂起运行，而不会在本机续跑。重启或续跑沿用冻结的文件夹。IM 团队派发经过同一入口发起，不再拒绝。
- **就绪检查。** 文件夹取代 Squad 自身的仓库绑定与本地 Registry。信任优先：受限文件夹（或主机密钥尚未固定的文件夹）报告 `remote_workspace_untrusted` 并提供信任控件，此时不会为检查而在其中运行任何命令。随后依次检查主机（`remote_profile_unavailable`、`remote_host_unreachable`、附原因的 `remote_host_unverified`）、Git（`remote_git_missing`、低于 2.17 的 `remote_git_too_old`）与文件夹：`remote_not_git_repository` 与 `remote_repository_no_commit` 提供 `git init` 并创建首个提交（排除凭据类文件与被忽略的文件），需先确认一段写明主机与文件夹的说明，且仅在文件夹受信任后可用；`remote_not_repository_root` 提示打开仓库的顶层文件夹，绝不提供初始化，以免嵌套仓库；`remote_linked_checkout` 拒绝工作树或子模块。启动时（重新进入时不检查）检出必须干净（`remote_checkout_dirty`，仅计已跟踪文件），且在运行集成到该检出时必须位于分支上（`remote_checkout_detached`）。无法跟随的情形见下文“拒绝”一条。就绪卡片显示在 SSH 文件夹中 Squad 对话的底部，以及 Squad 自身的界面中。
- **成员。** `AgentTeamSshWorkspaceController`（`lib/squads/workspace/ssh-workspace-controller.ts`）为每个任务在 `<git-dir>/cognia-worktrees/<run>/<teammate>/<task>` 切出一个工作树，分支为 `cognia/squad/<run>/<teammate>/<task>`，基于运行的 `baseRef` 或检出的 `HEAD`。所有 Git 命令都经过受信任门控的智能体 `exec`（`lib/terminal/ssh-workspace-git.ts`），绝不经过 `personExec` 或 `personStart`；执行时清除登录环境中的 `GIT_DIR` 系列变量、关闭钩子（`core.hooksPath=/dev/null`，与 `crates/cognia-task-workspace/src/changeset.rs:164` 的 `git_command` 一致），并沿用 Host 的身份回退。成员是绑定到 `{ kind: "ssh", profileId, remoteRoot: <其工作树> }` 的子会话，文件夹的信任覆盖它，因此它拥有 `ssh_workspace_*` 工具而没有本地工具。环境的初始化脚本按主机操作系统（`uname -s`）在工作树中带变量运行，只保留输出的最后 64 KiB。以就绪状态结算的回合会在成员分支上提交（排除凭据类路径）并把变更作为证据上报；失败或取消的回合把改动留在工作树中不提交，供重试继续。主机上没有本桌面可强制执行的沙箱或网络策略，因此要求它们的环境配置在准入时失败。
- **审查与集成。** 负责人的审查读取成员工作树；`merge-all` 原样运行 `integrateTeamRun` 与 `createScmRuntime`，底层是远程 `ScmHost`（`lib/scm/remote/remote-git-host.ts`）与源码管理后端（`lib/scm/remote/remote-source-control.ts`）。记录保存在仓库中：`refs/cognia/records/changeset/<id>` 与 `refs/cognia/records/integration/<id>` 指向 JSON blob，通过比较并交换的 `update-ref` 事务写入；`refs/cognia/changesets/<id>` 与 Host 上一样固定变更集的头，变更集被放弃时移除（记录保留）；候选在 `<git-dir>/cognia-worktrees/integration/<id>` 中构建；发布以比较并交换方式移动目标。状态机、资格、检查缺口、依赖顺序与敏感路径都读取自 `protocol/scm-changeset-lifecycle.json`，crate 的一致性测试读取同一份文件。支持：捕获、就绪、审查、批准、资格、分析、准备、发布、重建、中止、放弃、列出以及恢复被中断的运行。以带类型且已翻译的 `unsupported_on_remote` 拒绝：`recordChangesetPullRequest` 与 `recordChangesetPullRequestMerge`（从本桌面的 GitHub 会话发布）、`recordIntegrationCheck` 与 `dropIntegrationItem`（候选检查经由无法到达主机的验收端口运行）以及 `rollbackIntegration`。与没有 AI 审查者的本地运行一样，由用户在“Agent 更改”中批准并集成，对话底部可在主机的 Git 上打开它。
- **断开与续跑。** 主机不再响应、无法验证（主机密钥变更或未知、要求一次性验证码）或文件夹变为受限时，运行以 `ssh_host_unreachable`、`ssh_host_unverified` 或 `ssh_workspace_untrusted` 挂起（`needs_input`），子运行回到队列而不是判为失败，并发起 `team_recovery` 审查，提供 `retry_same_host`、`restart_run` 与 `terminate`，绝不提供 `retry_host`。工作树保留在主机上。桌面运行时 `ssh-squad-host-watch` 每分钟以及每次信任变化时检查各挂起运行的主机（先查信任，再执行一个无害命令），主机响应后通过控制门以 `retry_same_host` 回答审查；对话底部的“立即重试”会立刻执行同样的操作。重新进入时会再次评估就绪状态（信任、主机密钥与仓库；不重新检查检出自身的状态），然后接回运行的工作树与已完成的任务。
- **清理。** 已结束的运行删除其工作树（`worktree remove --force`）与成员分支，再执行 `worktree prune`；提升分支、集成分支与变更集固定引用保留。每个运行在准入时清理该主机上那些未完成清理就结束的运行所留下的工作树与分支。
- **计划的 `teammate_dispatch`** 是其 Squad 的一次运行（ADR-0045，2026-12-27 修订），因此成员与其他成员一样在工作树中工作。
- **按名称拒绝。** 在主机上没有对应物的内容会在运行开始前被拒绝，并指明修改位置：多于一个仓库（`remote_additional_repositories`）、GitHub 堆叠交付或 PR 反馈（`remote_github_delivery`）、必需的验收检查（`remote_acceptance_checks`）、读取本桌面钥匙串或运行引导智能体的环境（`remote_environment_secrets`）、外部智能体成员（`remote_external_member`）以及 Router + Fusion 成员（`remote_member_fusion`）。若名单在运行中途变化，派发会再次拒绝后两者（`ssh_squad_member_unsupported`）。
