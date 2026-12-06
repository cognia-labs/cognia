# Cognia 容器、安装与更新缺口审计

- Status: verifying
- Lane: standard
- Created: 2026-12-02
- Updated: 2026-12-02
- Related: [ADR-0224](../content/docs/en/adr/0224-an-always-on-host-is-a-peer-the-user-brings.md), [ADR-0183](../content/docs/en/adr/0183-the-agent-is-brought-to-the-image.md), [Runner 镜像](2026-11-19-runner-image-readiness.md), [运行环境](2026-11-17-runtime-environment-management-gap-audit.md), [应用热更新](2026-11-08-update-hot-update-audit.md)

## Original request

> [$evidence-driven-dev](/Users/bytedance/Project/cognia-next/.agents/skills/evidence-driven-dev/SKILL.md) 帮我分析一下现在的容器管理和安装、更新之类的，更多的神秘的东西，的缺口，看看差什么功能，或者存在什么问题，并且对照业内的优秀实践

## 审计结论

Cognia 已经实现容器隔离、原生 Host 安装、Compose Host 自动更新，以及可独立部署的 Ops Controller。最紧急的问题在单机 Compose 的交付链路。生产模板能渲染可变标签，自更新配置只传给执行更新的一端，升级恢复和回滚各有一条路径会把未完成的动作标成成功。优先让一台干净的 Linux Host 能装、能跑任务、能升级、能恢复，并让状态页显示 Docker 实际运行的 digest。

审计以 `dev` 的 `ada34cfab67f220e0c2ab06729e7da4b3c670fbb` 为基线。覆盖自托管 Compose、K8s 部署模板、原生 Host、任务/浏览器容器，以及发布和恢复的交界。桌面应用、CLI 和插件更新只核对制品入口，由已有热更新审计承接各自合同。

## 现有能力

| 对象                | 已实现的入口与能力                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 原生 Always-on Host | Desktop 设备页通过已配置的 SSH 检查 Linux/macOS 环境，提供安装、修复、重新配对和卸载。安装验证签名目录和归档 SHA-256，远端再次校验。删除数据需要额外确认。原生服务支持并排暂存和试运行。 [安装入口](../../components/devices/host-install/host-install-sheet.tsx#L41) · [检查与计划](../../crates/cognia-host-installer/src/session.rs#L466) · [归档](../../crates/cognia-host-installer/src/release.rs#L134)                                                                       |
| 单机 Compose        | profiles 启用服务，T2 提供受限 Docker proxy 和容器执行，更新 overlay 提供独立 Deploy Agent。其按签名目录拉 digest，写回 pin，重建 Server，再观察 readiness。设备页能选通道、开关自动更新、查看等空闲的原因和最近结果。 [单机安装](../content/docs/en/companion/always-on-host.mdx#L32) · [Host 更新面板](../../components/devices/host-updates/host-updates-section.tsx#L155)                                                                                                       |
| 集群与运营管理      | Kustomize 为每个租户配置单写 Server 和持久卷。独立的 Ops Controller 路径已有升级、手动回滚、备份、恢复和日志。该路径要求不可变镜像，回滚后执行 strict smoke，失败有独立结果。 [K8s 约束](../../deploy/k8s/README.md#L58) · [服务器详情](../../app/servers/detail/page.tsx#L138) · [回滚执行器](../../crates/cognia-deploy-agent/src/executor.rs#L262)                                                                                                                               |
| 工作区与任务容器    | 镜像目录能解析 digest，项目可选择镜像、资源等级和 Bundle 版本。Docker 池已有按所有权清理和远程实例接管。CUA Docker 另有启动、停止、健康、删除和 GUI。 [镜像编辑器](../../components/settings/image-catalog/image-catalog-entry-editor.tsx#L5) · [项目运行环境](../../components/settings/project-environment-runtime.tsx#L354) · [回收](../../crates/cognia-sandbox-pool/src/docker.rs#L2277) · [CUA 生命周期](../content/docs/en/subsystems/sandbox/observability-and-ui.mdx#L114) |

## 发现

| ID  | 优先级与证据                         | 问题与影响                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | 可验收的改进                                                                                                                                         |
| --- | ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| F01 | P1 · 故障注入复现                    | Compose updater 在执行重建前写入 `activated=true`。若此时退出，恢复只读现有容器的 readiness。旧镜像健康时持久化 `Installed` 和新 digest，Docker 仍运行旧镜像。当前“重启后完成 swap”的单测只置位，不切镜像，掩盖了这一差异。 [激活与恢复](../../crates/cognia-deploy-agent/src/host_updates/agent.rs#L286) · [既有单测](../../crates/cognia-deploy-agent/src/host_updates/agent.rs#L916)                                                                                                                                            | 试运行每次核对容器 ID 和预期 digest。覆盖写 pin、写标记、重建和提交之间的中断。                                                                      |
| F02 | P1 · 故障注入复现                    | 回滚时即使重建旧版失败，结果仍为 `RolledBack`，清除 pending 并写入旧 digest。探针中实际仍在运行新版。Ops Controller 路径已区分回滚失败并执行回滚后验收。 [单机回滚](../../crates/cognia-deploy-agent/src/host_updates/agent.rs#L412) · [设备页结果](../../components/devices/host-updates/host-updates-section.tsx#L172) · [运营回滚](../../crates/cognia-deploy-agent/src/executor.rs#L262)                                                                                                                                       | 只有旧 digest 运行且通过验收才结束为已回滚。恢复失败保留记录和重试入口。                                                                             |
| F03 | P1 · 配置渲染复现                    | `COGNIA_UPDATE_TRUST_ROOT` 与 `COGNIA_UPDATE_URL` 只进入 Deploy Agent。Server 自己也要先用 trust root 和更新地址发现目标版本。即使操作者按 overlay 配置自建目录，Server 也收不到两项配置。所查镜像 Dockerfile 和 Images workflow 也未提供编译期 trust root 注入。 [overlay](../../deploy/compose/compose.host-updates.yaml#L32) · [Server 发现更新](../../crates/cognia-server/src/main.rs#L2678) · [信任根加载](../../crates/cognia-update-catalog/src/client.rs#L39)                                                             | 让同一部署的 Server 和 Agent 使用一致的更新源与信任配置，并提示缺失项。用真实签名 fixture 跑 Compose 更新全过程。                                    |
| F04 | P1 · 同 SHA 的 CI 失败，公开分发实测 | `46787857493` 与 `46704718350` 均为审计 SHA，Tier 1 成功，Tier 2 在准备插件制品时报 Host authoring kit ABI pin mismatch。工作流使用临时 CI 镜像，未跑自更新 overlay。当前凭据查询该公开仓库返回 0 个 release。文档所用 GHCR 引用无法匿名读取，token 请求收到 401/403。默认站点三个有效通道的 catalog 返回 204。 [定时 CI](https://github.com/cognia-labs/cognia/actions/runs/46787857493) · [push CI](https://github.com/cognia-labs/cognia/actions/runs/46704718350) · [Compose CI](../../.github/workflows/compose-e2e.yml#L187) | 先恢复 Host smoke。发布必须以终端用户权限从目标 registry 拉取已发布的 digest，安装、配对、提交任务，随后验收升级与恢复。                             |
| F05 | P1 · 配置渲染复现                    | 生产单机模板的 `:?` 只拒绝空字段，直接运行 Compose 接受 Server、Runner 与 Workspace Runtime 的 `:latest*`。K8s production overlay 则渲染 `ghcr.io/owner/...@sha256:000…` 占位值。Ops Controller 自己另有 digest 拦截。 [Compose 模板](../../deploy/compose/compose.production.yaml#L3) · [运营认证](../../lib/server-ops/deployment-target.ts#L202) · [K8s overlay](../../deploy/k8s/overlays/production/kustomization.yaml#L8)                                                                                                    | 官方生产入口在启动前拒绝 tag-only、空值和占位值，输出可用 digest、平台、角色与配置修订。                                                             |
| F06 | P1 · 配置渲染与源码                  | 单机安装要手动克隆、编辑环境、指定 Bundle、init、up、adopt、pair。T2 开启池但 Bundle 默认为空，通用 `/readyz` 无法证明目标任务运行链已验证。内建 Bash/Edit/Write 在缺少合适沙箱时被拒。原生安装已有预检、修复和保留数据的卸载，未覆盖 Compose 项目。 [安装步骤](../content/docs/en/companion/always-on-host.mdx#L32) · [T2 边界](../../deploy/compose/docker-compose.t2.yml#L64) · [现有 healthcheck](../../deploy/compose/docker-compose.yml#L323)                                                                                | Compose 预检验证架构、磁盘、Docker/Compose、端口、registry 权限和 Bundle。实际跑一个隔离任务后再标记执行能力就绪，提供幂等接管和默认保留数据的卸载。 |
| F07 | P2 · 源码确认，等待真实计时          | Server 在发送更新请求前暂停写入。Agent 签名检查和拉取发生在接受请求前，`compose pull` 的上限是 30 分钟，Host 等待上限是 35 分钟。慢 registry 扩大写入暂停窗口。 [Host 更新时序](../../crates/cognia-companion/src/host_update/updater.rs#L733) · [判定超时](../../crates/cognia-companion/src/host_update/updater.rs#L59) · [拉取](../../crates/cognia-deploy-agent/src/host_updates/docker.rs#L484)                                                                                                                               | 在线预拉并校验。变更之前重新检查空闲，短暂停写。分别显示下载进度和维护窗口。                                                                         |
| F08 | P2 · 源码确认                        | 自更新只重建 Server，Bundle、Runner、Docker proxy、Workspace Runtime 和更新器自己的版本分别配置，基础模板多处使用可变标签。这条路径的更新记录也不含数据快照或迁移可逆性。配套运营路径已有多组件发布和备份/恢复 driver。 [单机重建](../../crates/cognia-deploy-agent/src/host_updates/docker.rs#L490) · [T2 镜像](../../deploy/compose/docker-compose.t2.yml#L34) · [备份和恢复 driver](../../crates/cognia-deploy-agent/src/driver.rs#L477)                                                                                        | 把 Server、配套镜像、配置修订、兼容窗口作为一份可审计发布清单。涉及不可逆迁移时先获得可恢复的数据点，验证还原后再宣布恢复。                          |
| F09 | P2 · 交付覆盖缺口                    | Compose E2E 有服务和 Host smoke，但当前 Host 工作流还没有真实自更新 overlay 的拉取、故障中断、重启和恢复覆盖。Server 和 Runner 发布面向 amd64，Bundle 已有 amd64/arm64 原生 smoke。Linux arm64 NAS/VPS 的完整套件仍需可核验的支持矩阵。 [Server 发布](../../.github/workflows/images.yml#L654) · [Runner 平台](../../.github/workflows/images.yml#L273) · [Bundle 平台与验收](../../.github/workflows/images.yml#L400)                                                                                                             | 发布按镜像 digest 和平台列出已测能力，客户端据此给出可安装的平台。两种架构各验收承诺的安装路径。                                                     |
| F10 | P2 · 权限与供应链设计缺口            | Host 更新器默认用可变标签，直接挂载完整 Docker socket，并可写 Compose 目录。只读根文件系统、cap drop 和 Unix UID 检查已经存在，Docker daemon 依旧是高权限边界。CI 已生成 SBOM 和 provenance，单机更新链的校验聚焦签名目录与 digest，所查链路未见独立的镜像 provenance 或漏洞准入验证。 [更新器边界](../../deploy/compose/compose.host-updates.yaml#L27) · [CI 证明](../../.github/workflows/images.yml#L654) · [Docker daemon 权限](https://docs.docker.com/engine/security/)                                                      | 固定更新器 digest 和配置目录，限制可管理的单个实例，明确制品签名和漏洞准入。保留首启与轮换的审计记录。                                               |
| F11 | P2 · 产品能力增量                    | 配对设备、服务器运维、项目运行配置、镜像目录和 CUA 各自能操作一部分。当前入口中未找到能从失败任务追到归属 Host、运行实例、实际 digest、镜像拉取原因、日志、卷使用与清理候选的统一视图。已有所有权标签、清理逻辑和 CUA 生命周期可作入口。 [Server 运维](../../app/servers/detail/page.tsx#L138) · [运行时管理](../../components/settings/project-environment-runtime.tsx#L495) · [Docker 清理](../../crates/cognia-sandbox-pool/src/docker.rs#L2277)                                                                                | 在已有 Host 和工作区页面加 Cognia 自有实例清单，按租户、项目和任务追踪。给持久环境提供可控停止、重建、更新和可预览清理。                             |
| F12 | P2 · 相邻更新链交付状态              | Desktop Tauri 配置已有签名公钥和动态地址、GitHub fallback。公开 release 列表为空，从该仓库无法证明 fallback 有包。原生 Host Installer 也依赖签名目录提供目标归档。移动安装、私有制品、插件热更新走各自的发布合同，本轮未进行设备安装。 [Tauri 配置](../../src-tauri/tauri.conf.json#L106) · [Host 归档选择](../../crates/cognia-host-installer/src/release.rs#L85) · [既有应用热更新审计](2026-11-08-update-hot-update-audit.md)                                                                                                   | 产品下载和更新入口显示按通道可取的实际制品与最后成功时间，发布后依照各自平台做一次真实设备验证。                                                     |

F04 的匿名响应仅说明该次读取失败。权限配置、包是否存在、凭据 pull 能力和内部签名目录状态仍待核实。

## 2026-12-02 对抗性复核

同一 Git 基线。新增 19 项，其中七项用故障注入复现，两项通过配置渲染确认。三名独立审查者分别从 Compose 自更新、远端原生安装、Ops Controller 和集群驱动的源码及合同找反例，再由主审重查调用链、渲染配置和注入故障。沿用首轮 F01–F12，下面只给新增发现。本轮采用独立审查与故障注入，用户选择跳过跨模型复核。

### 单机与原生 Host 自更新

| ID  | 严重度与证据                                                       | 反例、影响和验收边界                                                                                                                                                                                                                                                                                                                                                                          |
| --- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F13 | P1 · Unix socket + FakeCompose 复现 Agent 一侧，源码确认 Host 一侧 | 旧 Host 在收到 update RPC 传输错误后释放写入暂停。Agent 即使写不出 `Accepted`，也会切换容器。开放新写入与重建可能并发。丢失准备应答时必须保持旧服务活动，让双方以 attempt ID 对账并显式确认切换。 [Agent socket](../../crates/cognia-deploy-agent/src/host_updates/socket.rs#L87) · [Host 写入 guard](../../crates/cognia-companion/src/host_update/updater.rs#L766)                          |
| F14 | P1 · Compose 渲染复现                                              | 自更新只恢复文件列表和目标镜像，原进程传入的 Compose 环境变量被清空。相同配置从 `127.0.0.1:28890` 变成 `0.0.0.0:27890`，容器内 readiness 仍能通过。可能改变服务可达性和监听范围。升级前比较实际端口、绑定、卷和关键配置，差异必须显式确认。 [Compose 命令构造](../../crates/cognia-deploy-agent/src/host_updates/docker.rs#L356) · [端口默认值](../../deploy/compose/docker-compose.yml#L316) |
| F15 | P1 · 队列故障注入复现                                              | 关闭自动更新只保存选项，已排队的自动安装还会在空闲时执行。关闭时撤销尚未切换的自动尝试，并保留操作者显式提交的手动尝试。 [设置](../../crates/cognia-companion/src/host_update/updater.rs#L551) · [消费队列](../../crates/cognia-companion/src/host_update/updater.rs#L676)                                                                                                                    |
| F16 | P2 · 暂停时钟复现                                                  | trial 在探测前采集时间，先判定稳定就绪，后判定截止时间。默认 600 秒窗口内，首次就绪出现在第 575 秒时，能在第 605 秒提交 Installed。按实际完成时刻执行硬截止。 [试运行循环](../../crates/cognia-deploy-agent/src/host_updates/agent.rs#L342)                                                                                                                                                   |
| F17 | P1 · 源码和既有测试合同                                            | 原生 Host 的 Brain 握手拒绝或无法连接时可满足空闲判断，最后仍因缺少 runtime baseline 无法自更新。配对客户端可能提供升级动作，但这条路径需要手动修复。应给故障 Host 明确的维护更新路径，使用单独的授权和新版本验收合同。 [状态推断](../../crates/cognia-companion/src/host_update/idle.rs#L43) · [实际 gate](../../crates/cognia-companion/src/host_update/updater.rs#L875)                    |

### SSH 安装、修复和卸载

| ID  | 严重度与证据                                  | 反例、影响和验收边界                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| F18 | P1 · 文件系统故障复现                         | 同版本 Repair 先删现有版本目录，再把另一个目录的归档内容复制到 staging。复制失败会留下悬空的 `install/current`，下次服务重启无法启动。新目录完整校验后才切换，保留旧版本直到新进程就绪。 [归档接管](../../crates/cognia-host-service/src/install_home.rs#L299) · [安装器调用](../../crates/cognia-host-installer/src/session.rs#L734)                                                                                                                                                      |
| F19 | P1 · 源码确认                                 | 发现阶段依赖默认数据目录中的可执行文件。已存在的用户级服务若使用自定义 `--data-dir`、二进制损坏或 `current` 悬空，会被当成 Fresh。随后安装可重写同名服务定义。即使探测到了旧安装，Repair 也未透传原来的端口、public URL 等选项。先从服务管理器还原安装事实，加上已有单元的覆盖检查。 [探测](../../crates/cognia-host-installer/src/session.rs#L475) · [安装参数](../../crates/cognia-host-installer/src/session.rs#L734) · [服务定义](../../crates/cognia-host-service/src/server.rs#L529) |
| F20 | P1 · FakeServiceIo 复现服务层，源码确认清理链 | systemd disable 或 launchd bootout 失败后，卸载仍可删除服务定义并返回成功。上层随后清理安装目录，或在用户已确认删除数据时清理数据。先验证目标服务停止且不会自动复活，失败保留定义、安装和数据。 [服务卸载](../../crates/cognia-host-service/src/lib.rs#L682) · [安装器清理](../../crates/cognia-host-installer/src/session.rs#L954)                                                                                                                                                        |
| F21 | P2 · 源码确认                                 | SSH 中断后，远端结果标为 unknown。重新检查沿用原会话并清空上次操作，探测失败后界面给 Retry，点下去直接返回。恢复操作应建立新连接，从只读检查继续，并保留避免重放的约束。 [重新检查](../../hooks/host-installer/use-host-install.ts#L246) · [故障到按钮](../../lib/host-installer/flow.ts#L65) · [Retry](../../hooks/host-installer/use-host-install.ts#L488)                                                                                                                               |
| F22 | P1 · 源码确认，真实无 Relay 配对待测          | 仅靠临时 SSH 转发配对时，注册地址是安装会话持有的临时回环端口。关闭 sheet 会关闭会话和转发。已配对的 Host 失去这条路，当前注册路径没有该转发的可重建配置。配对完成条件应包含关闭安装器后重新连接。 [转发持有者](../../crates/cognia-host-installer/src/desktop.rs#L576) · [配对登记地址](../../components/connectivity/pair/pair-api.ts#L83) · [关闭会话](../../hooks/host-installer/use-host-install.ts#L504)                                                                             |
| F23 | P1 · 源码与 ADR 合同                          | Repair 与 Fresh 共用发布选择，不带已安装版本，直接选客户端所跟通道的签名归档并接管为 current。更高版本的 Host 可能降级，也可能切到尚未对它开放的已签名版本。把同版本修复与显式版本切换分为两个操作，后者走试运行。 [归档选择](../../crates/cognia-host-installer/src/release.rs#L98) · [直接接管](../../crates/cognia-host-service/src/server.rs#L590) · [ADR-0235](../content/docs/en/adr/0235-a-vscode-tunnel-installs-a-host-and-is-one-more-route-to-it.md#L119)                       |
| F24 | P2 · 源码确认                                 | 安装只等默认端口的通用 `/readyz`，未把健康答复绑定服务状态、已安装版本和 Host 身份。该端口上恰好有另一健康 Host 时，目标 Host 的启动失败可被错判为安装成功。以指定端口和 service identity 验收，再继续配对。 [服务探测](../../crates/cognia-server/src/main.rs#L990) · [安装验收](../../crates/cognia-host-installer/src/session.rs#L814)                                                                                                                                                  |

### Ops Controller、Compose 与 Kubernetes 恢复

| ID  | 严重度与证据                              | 反例、影响和验收边界                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| F25 | P1 · staging/production manifest 渲染确认 | 随附 Deploy Agent Role 缺 ConfigMap、Ingress 和 `statefulsets/scale` 权限。只使用随附 RBAC 时，部署和回滚会在更新 ConfigMap 时失败，恢复切换会在缩容时失败。以命名空间、资源和动词逐项核对 driver，并执行权限负例和真实集群验收。 [Role 与绑定](../../deploy/k8s/components/deploy-agent/deployment.yaml#L7) · [部署操作](../../crates/cognia-deploy-agent/src/driver.rs#L762) · [恢复操作](../../crates/cognia-deploy-agent/src/driver.rs#L855) · [Kubernetes RBAC](https://kubernetes.io/docs/reference/access-authn-authz/rbac/)                                                                                                                          |
| F26 | P1 · 暂存故障复现，Compose 命令由源码确认 | 两套 driver 把目标卷挂在 `/restore`，恢复器却先要求在父目录 `/` 建暂存区，随附容器的根是只读。Compose 路径还有更早一层，镜像 ENTRYPOINT 已是 cognia-server，driver 又在 `compose run` 的服务名后重复给 cognia-server，官方镜像会先因子命令错误退出。容器测试需使用真实 entrypoint、只读根和可写目的卷。 [Compose 命令](../../crates/cognia-deploy-agent/src/driver.rs#L527) · [镜像入口](../../deploy/docker/Dockerfile.cognia-server#L416) · [Docker 命令语义](https://docs.docker.com/reference/cli/docker/compose/run/) · [K8s 维护容器](../../crates/cognia-deploy-agent/src/driver.rs#L1473) · [暂存](../../crates/cognia-companion/src/backup.rs#L519) |
| F27 | P1 · 源码确认，需真实 CSI 演练            | 恢复把工作负载的 `/data` 指向新 PVC，下一次 CSI 备份仍用 Agent 配置里的原 PVC。旧卷仍在时会生成陈旧快照，并继承另一份对象归档的哈希和 verified。以实际挂载查询快照源，数据验证证据绑定快照本身。 [挂载切换](../../crates/cognia-deploy-agent/src/driver.rs#L873) · [快照源](../../crates/cognia-deploy-agent/src/driver.rs#L1025) · [快照元数据](../../crates/cognia-deploy-agent/src/driver.rs#L1519)                                                                                                                                                                                                                                                       |
| F28 | P1 · 源码确认，真实适配器待测             | Compose 发布 B 只通过该次子进程传参数。如果底层 .env 仍是 A，恢复数据卷的切换和补偿重启未带 B，可启动旧版或因必填配置缺失无法重启。通用就绪探测能让旧版报告切换成功。恢复必须保留已核验的镜像与配置修订。 [激活时参数](../../crates/cognia-deploy-agent/src/driver.rs#L279) · [恢复后重启](../../crates/cognia-deploy-agent/src/driver.rs#L609)                                                                                                                                                                                                                                                                                                              |
| F29 | P1 · 源码确认，PostgreSQL 故障下一轮实测  | Agent 仅发送一次终态。如果进了 Verifying、写 Succeeded 时发生一次短暂 DB 错误，网关保留 active operation，继续续租并跳过领新任务。保持连接时整个目标队列可能一直卡住。终态应可重发、可确认，网关需能重新领取。 [Agent 上报](../../crates/cognia-deploy-agent/src/client.rs#L92) · [终态提交](../../crates/cognia-ops-controller/src/agent_gateway.rs#L247) · [续租](../../crates/cognia-ops-controller/src/agent_gateway.rs#L190)                                                                                                                                                                                                                            |
| F30 | P1 · 源码确认                             | 恢复创建 PVC 或已经切换后，若 Agent 在保存操作回执前退出，重排会用同一个目的卷名再次 create，遇到 AlreadyExists 即失败。可能把已经切换的恢复标成失败。用 operation ID、来源和阶段恢复，先查现状再继续。 [操作重排](../../crates/cognia-ops-controller/src/store.rs#L886) · [目的卷标识](../../crates/cognia-ops-controller/src/agent_gateway.rs#L456) · [创建 PVC](../../crates/cognia-deploy-agent/src/driver.rs#L1050)                                                                                                                                                                                                                                     |
| F31 | P1 · FakeDriver 复现                      | 两个已验证版本 A→B 后，失败的 C 即使自动回到 B，仍把 previous 改成 B。后续手动回滚返回成功却继续用 B，A 的恢复位置已丢失。失败的试运行应保留前一份已验证的回滚点。 [回滚点持久化](../../crates/cognia-deploy-agent/src/executor.rs#L226) · [手动回滚](../../crates/cognia-deploy-agent/src/executor.rs#L300)                                                                                                                                                                                                                                                                                                                                                 |

### 裁决与边界

- 首轮 F01/F02 获独立源码复核，与原有故障探针一致。它们仍列原编号。
- 首轮原生安装范围收窄为 SSH。Tauri 只注册 SSH open；Dev Tunnel helper 存在，安装会话的 Tunnel adapter 仍未接入。顺带在 Node 上确认了 helper 直接比较 `import.meta.url` 与 argv 的路径拼接，绝对真实路径正常，同一脚本的符号链接路径会安静退出。由于 helper 未接入安装入口，首轮安装覆盖矩阵需要修正，路径探针的结果单列。目录查询的 canary 样本属于通用 Worker，Host 跟随通道仍是 stable 和 beta。 [注册](../../src-tauri/src/lib.rs#L1023) · [helper 入口](../../services/devtunnel-helper/index.mjs#L336) · [Host 通道](../../crates/cognia-deploy-agent/src/host_updates/agent.rs#L41)
- 远程任务容器持有未交付工作时，Host 重启可回收 ephemeral 实例。既有 Rust 测试验证其最终记录为 Discarded。ADR-0221 明确允许这个取舍。它仍与自动更新有关：升级前应能看到这类未交付工作，避免在可重试发送时主动重启。 [ADR-0221](../content/docs/en/adr/0221-a-remote-sandbox-is-a-provider-behind-the-same-seam.md#L69) · [现有测试](../../crates/cognia-sandbox-pool/src/docker/remote_prep.rs#L2973)
- 本轮优先级顺序。先修单机状态误报与切换协议，同时把生产备份与恢复链标为待验收。优先完成原生安装保全与 K8s 恢复演练，再扩展容器管理页面。验证故障处理应覆盖进程中断、重放、数据恢复、版本回滚和下一次备份。

### 对抗性复核记录

- 在独立 Git 工作树注入临时 Rust 用例。Deploy Agent 49 个单元测试、8 个 executor contract 测试，Host Service 48 个单元测试通过。其中五个探针复现 F13、F16、F18、F20 和 F31。F13 在 FakeCompose 已收到请求且拉取挂起时关闭真实本地 Unix socket，观察发送应答失败后 FakeCompose 仍重建容器。F16 用暂停时钟。F18 用非 root 临时目录和不可读的额外文件注入复制失败。F20 让 FakeServiceIo 的 disable 失败。F31 用三次签名测试发布观察上一版被改写。测试绿色表示复现当前缺陷。
- Companion 的 `cargo test --locked --offline -p cognia-companion --lib audit_` 命中 4 项并通过，其中两项为新探针。F15 用现有 Host harness 排一个自动升级，等待空闲前先关闭选项，最后断言 current 已切换且触发重启。F26 在非 root 临时目录模拟只读根和可写目的卷，实际调用 `restore_decrypted_archive`，在读归档前得到 `create restore staging` 错误。真实 OCI/Kubernetes 命令和有效归档端到端留待演练。
- 使用 Compose v5.3.1 对相同文件和假输入渲染，原启动有 shell 变量，模拟重建时清除变量，端口从 127.0.0.1:28890 变为 0.0.0.0:27890。以 `kubectl kustomize` 渲染 staging 和 production，检查实际 Role 与 ServiceAccount 绑定。两项都未启动容器。
- 独立复核运行了 4 个现有 Host 安装相关 Jest suite，35 项通过。现有 reinspection 用例模拟的是重查成功。Runner 的现有重启清理用例通过，覆盖已知的 ephemeral hold 丢弃行为。
- Host Installer 在规范路径的隔离工作树重跑为 46 项通过。起初从工作树别名输入触发 helper 退出，对应路径探针已在裁决中记录。Docker、K8s、SSH、launchd/systemd、PostgreSQL 故障与 CSI 真卷未运行。本轮故障注入和渲染跨过了部分代码边界，真实数据盘与发布包仍需验收。

## 业内实践对照

| 实践                              | Cognia 可借用的部分                                                                                                                                              | 官方来源                                                                                                                                                                                                                                                                                                    |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Docker Compose 单机生产           | 用 production overlay 表达配置，依赖按服务健康启动，用 secrets 文件和固定 digest。把渲染、预检、业务 readiness 放在同一安装流程。                                | [生产配置](https://docs.docker.com/compose/how-tos/production/) · [启动顺序](https://docs.docker.com/compose/how-tos/startup-order/) · [Compose secrets](https://docs.docker.com/compose/how-tos/use-secrets/) · [镜像固定](https://docs.docker.com/build/building/best-practices/#pin-base-image-versions) |
| Docker/GitHub 供应链              | BuildKit 出 SBOM 和 provenance，部署端可以验证 OCI 制品证明和来源。Cognia 已有产生制品证明和校验内容 digest 两端，可把发行方与构建身份作为显式发布条件。         | [Build attestations](https://docs.docker.com/build/metadata/attestations/) · [GitHub 验证](https://docs.github.com/en/actions/how-tos/secure-your-work/use-artifact-attestations/use-artifact-attestations)                                                                                                 |
| Kubernetes 和 Argo CD             | 持久记录期望修订和实际状态，区分进度超时、失败与恢复。K8s 应明确 GitOps 和 Ops Controller 的配置所有权，避免两边同时修改镜像。Cognia Server 的单写约束需要保留。 | [Kubernetes Deployment](https://kubernetes.io/docs/concepts/workloads/controllers/deployment/) · [Argo CD 同步与 self-heal](https://argo-cd.readthedocs.io/en/stable/user-guide/auto_sync/)                                                                                                                 |
| Home Assistant 与 Docker 数据恢复 | 把备份及恢复放进更新操作路径，明确备份对象和恢复目标。Cognia 的镜像回滚与数据恢复应各自有可核验结果。                                                            | [Home Assistant 备份与恢复](https://www.home-assistant.io/common-tasks/general/) · [Docker 卷备份与恢复](https://docs.docker.com/engine/storage/volumes/#back-up-restore-or-migrate-data-volumes)                                                                                                           |
| Coder 工作区                      | 显示模板版本、运行工作区状态及开始、停止、升级、删除入口。Cognia 可沿用这一模式管理自己的持久环境，并展示镜像变动对现有任务和快照的影响。                        | [工作区管理](https://coder.com/docs/user-guides/workspace-management) · [模板升级](https://coder.com/docs/admin/templates/managing-templates)                                                                                                                                                               |
| Tauri 桌面更新                    | 持续校验安装包签名和发布元数据绑定，保留各平台的实际更新验收。                                                                                                   | [Tauri Updater](https://v2.tauri.app/plugin/updater/) · [签名版本绑定](https://tauri.app/release/tauri-cli/v2.12.0/)                                                                                                                                                                                        |

## 建议实施顺序

1. 先修 F01–F03。以实际镜像和 readiness 判定结果，记录失败原因，修通 Server 与更新器的配置。把两个故障检查转成回归测试并加入真实 Docker 的中断、重启和恢复验证。
2. 再修 F04–F06、F09。恢复该提交的 Host CI，做一次从实际发行制品起步的冷安装，交付可重复的预检、固定版本、任务验收和保留数据的卸载。对应上 NAS/VPS 的支持架构。
3. 接着做 F07–F08、F10。复用现有 Ops Controller 的发布、严格 smoke 和恢复能力，补足单机的发布清单、事前备份、私有仓库和窄权限执行。
4. 最后做 F11–F12。从 Host 和工作区页补齐镜像、日志、资源和生命周期的可见性，同时在各发布渠道验证产物实际可取。

单机验收应覆盖干净 Linux Host 安装、配对、执行隔离任务、带工作区数据升级、切换中断、回滚后核对旧 digest 与数据、恢复到新卷。集群另做准入、存储驱动恢复及配置漂移验收。

## Knowledge

| ID  | Statement                                                                                                  | State    | Basis                                                                   | Depends on |
| --- | ---------------------------------------------------------------------------------------------------------- | -------- | ----------------------------------------------------------------------- | ---------- |
| G1  | 交付当前能力、故障边界、业内对照和实施顺序。                                                               | Agreed   | 用户请求，2026-12-02。                                                  | -          |
| C1  | 审计基线为 ada34cfab6，采用只读产品源码和隔离故障探针。                                                    | Observed | Git HEAD、变更范围，2026-12-02。                                        | -          |
| O1  | 存在原生 Host Installer、Compose Host updater、运营 Deploy Agent 与运行环境池。                            | Observed | ADR-0224 和 ADR-0183，核对实际入口与调用链，2026-12-02。                | C1         |
| O2  | Compose 恢复可在实际旧镜像仍运行时记录 Installed。                                                         | Verified | 临时工作树中以 FakeCompose 注入中断后的持久状态，2026-12-02。           | O1         |
| O3  | Compose 回滚重建失败时仍报告 RolledBack 并清除 pending。                                                   | Verified | 临时工作树中用 FakeCompose 注入 recreate 错误，2026-12-02。             | O1         |
| O4  | 更新配置只进 Agent。生产 Compose 接受 tags，Kustomize 渲染占位 digest，T2 Bundle 可空。                    | Verified | Docker Compose v5.3.1、kubectl kustomize，2026-12-02。                  | O1         |
| O5  | 审计 SHA 的两个 Host CI 停在插件制品阶段，公开制品和目录抽查未发现可取的升级。                             | Observed | gh API、两次 CI jobs、GHCR inspect、目录 HTTP 状态，2026-12-02。        | C1         |
| O6  | Compose 写入暂停涵盖 registry 拉取。自更新只切换 Server，运营路径另有备份恢复。                            | Observed | updater.rs、docker.rs 与 driver.rs，2026-12-02。                        | O1         |
| O7  | 断开后仍切换、关闭后仍自动更新、试运行超时提交、修复丢当前版本、卸载误报、恢复暂存失败与回滚点丢失已复现。 | Verified | 2026-12-02 复核记录与七个临时 Rust 探针。                               | C1, O1     |
| O8  | Compose 按进程环境启动的监听配置会在重建时漂移，随附 Kubernetes Agent Role 缺少必需的 API 权限。           | Verified | 相同 Compose 文件的两种环境渲染、两份 Kustomize Role 渲染，2026-12-02。 | C1, O1     |
| O9  | 备份与切换之间存在恢复目标、回执和已验证版本等运行事实失配。                                               | Observed | F25–F31，核对备份、driver 和操作协议，2026-12-02。                      | O1         |
| Q1  | 真实 Linux Docker/K8s、私有 registry、签名目录和已发布制品能否通过生命周期验收？                           | Open     | Docker contexts 无 daemon，未接入真实集群或内部发布凭据，2026-12-02。   | O5         |

## Problem frame

用户需要判断当前容器和安装更新能满足哪些运维场景，以及从哪里开始补齐。审计以新装、日常运行、升级、失败和恢复为路径，核对实际入口、容器状态与发布证据。完成信号是可以用源码、行为探针或 CI 数据说明重要差距，并指出各缺口的验收条件。

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                                       |
| ------------ | ------ | ----------------------------------------------------------------- |
| scale        | high   | Native Host、Compose、K8s、任务容器和发行入口彼此关联。           |
| technical    | high   | 更新横跨状态持久化、Docker、catalog、健康试运行和数据恢复。       |
| coupling     | high   | Server 与 Brain、契约制品、运行镜像、卷、客户端更新通道共同影响。 |
| requirement  | medium | 首次安装、个人 Host 运维和租户运维的承诺不同。                    |
| verification | high   | 控制逻辑可注入故障，真实制品与数据恢复需要测试宿主。              |
| risk         | high   | 错报升级或回滚、长停写、数据无法恢复都影响常驻任务。              |

## Risks

| ID  | Risk (impact)                                | Severity | Source                                     | Claim                                                      | Refuted by                                              |
| --- | -------------------------------------------- | -------- | ------------------------------------------ | ---------------------------------------------------------- | ------------------------------------------------------- |
| R1  | 更新与回滚报告成功，运行镜像不符合预期。     | high     | ADR-0224 A10、故障注入                     | 报告成功前验证目标镜像与 readiness。                       | 旧镜像以 Installed 结束，或回滚失败后仍称 RolledBack。  |
| R2  | 正式入口在实际目标上装不上或无法发现更新。   | high     | Compose 生产说明、CI 历史、Docker 生产约定 | 生产入口验证可取制品、不可变引用、目标平台、两端更新设置。 | 配置接受 mutable/placeholder，或真实 Host CI 未达启动。 |
| R3  | 升级导致服务不可用或数据恢复不明。           | high     | ADR-0224、Docker volumes、现有恢复 driver  | 维护停写有边界，关键数据可恢复。                           | 停写含长时间拉取，镜像回滚记录无还原检验。              |
| R4  | 缺少实例归属和生命周期，故障定位和治理困难。 | medium   | 项目容器入口、Coder 工作区                 | 用户能把任务关联到真实实例和可执行维护动作。               | 入口只给出配置或局部状态，无法看实际资源和操作影响。    |

## Verification obligations

| ID  | Risk | Method                                         | Independence | Evidence                                                                                                                 | Coverage                                               | Status  |
| --- | ---- | ---------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------ | ------- |
| V1  | R1   | 模拟中断与回滚失败                             | tool         | 临时工作树运行 deploy agent 和 Host installer lib tests，49 + 46 passed，含两条复现探针。                                | 真实状态文件与更新逻辑，Docker 和目录 I/O 为测试替身。 | failed  |
| V2  | R2   | 渲染所交付的 Compose 与 K8s 配置               | tool         | v5.3.1 config 实测 trust root 和 URL 只进入 Agent，生产服务接受 tags，Bundle 空。kubectl kustomize 输出四个全零 digest。 | 本地渲染，未执行容器和 K8s 准入。                      | failed  |
| V3  | R2   | 核对基线 CI 与公开分发                         | tool         | CI 46787857493 和 46704718350，Tier 1 passed、Tier 2 Host authoring kit ABI mismatch。GHCR 401/403，三通道 catalog 204。 | 两个基线 run、指定公开对象和时间点。                   | failed  |
| V4  | R3   | 用发布制品验证冷安装、升级、故障恢复、数据还原 | real-env     | 默认和 Docker Desktop context 无法连接，本地 Colima 两个 profile 已停止。基线 CI Host tier 被制品准备拦截。              | 本轮未用真实 Docker/K8s 安装、升级、恢复或测停写。     | blocked |
| V5  | R4   | 对照运行时与管理入口                           | self         | 查阅 Server Ops、Devices、镜像目录、项目运行环境和 CUA 的现有入口，F11。                                                 | 静态调用链与入口，未做访谈或交互验收。                 | passed  |

| V6 | R1, R3 | 隔离测试的 socket、队列、时间、文件复制、卸载、恢复与回滚故障 | tool | 七个定向探针复现反例，测试命令与次数见对抗性复核记录。 | Deploy Agent、Companion、Host Service、Executor，容器和服务管理采用替身。 | failed |
| V7 | R2, R3 | 渲染 Compose 绑定与 K8s 权限 | tool | 端口绑定由 127.0.0.1:28890 变成 0.0.0.0:27890，两份 Role 缺 ConfigMap、Ingress、statefulsets/scale。 | daemonless 渲染，部署调用依据当前源码。 | failed |

## Decisions

| ID  | Date       | Decision                                                          | Action   | Based on           | Reversal trigger                                 |
| --- | ---------- | ----------------------------------------------------------------- | -------- | ------------------ | ------------------------------------------------ |
| D1  | 2026-12-02 | 以 Compose 和运营、运行容器的交界为主，记录可重放的生命周期问题。 | diagnose | C1, O1             | 用户指定仅看 Desktop 或仅看 K8s。                |
| D2  | 2026-12-02 | 建议先完成单机更新状态、制品输入和冷安装验收，再扩展管理视图。    | diagnose | O2, O3, O4, O5, O6 | 同一发布的真实故障注入和干净安装证据推翻优先级。 |

| D3 | 2026-12-02 | 提高备份恢复、部署错误状态与原生安装数据保全的优先级。 | diagnose | O7, O8, O9 | 真实环境可恢复数据、准确验收与重放后的新证据改变排序。 |

## Residual risks

| ID  | Residual                                 | From | Why still open                                              | Next action                                  | Status |
| --- | ---------------------------------------- | ---- | ----------------------------------------------------------- | -------------------------------------------- | ------ |
| X1  | 镜像与状态记录可能分叉。                 | V1   | 两种边界已复现，实际 Docker 中断窗口未验证。                | 覆盖重启、重建失败和 digest 验收的真实烟测。 | open   |
| X2  | 默认配置和生产入口可能接受错误制品。     | V2   | 配置层已复现，修复和私有仓库验收未做。                      | 核验不可变引用、信任设置和平台矩阵。         | open   |
| X3  | 真实用户的发布取包与冷安装可能不可用。   | V3   | Host CI 被 ABI pin 阻断，匿名 registry 结果不证明内部状态。 | 以实际发行身份验证制品与签名。               | open   |
| X4  | 真实容器、存储、停写窗口与设备体验待测。 | V4   | 本地无运行的 Docker daemon，未接入集群。                    | 以一次完整安装、升级、数据恢复演练验证。     | open   |

| X5 | 同版本修复、卸载、切换和回滚状态可能错误。 | V6 | 替身中已复现，生产修复和实际运行未做。 | 验收真实服务管理器与同一 Compose 实例的中断恢复。 | open |
| X6 | 发布和恢复可能改变监听、实际镜像与卷，或因权限无法切换。 | V7 | 已确认默认渲染，真实集群和容器未验。 | 以随附身份验证 API，演练只读根、实际制品和备份后的数据校验。 | open |

## Outcome

| ID  | Signal                                               | How / when measured                | Result                                                 | Status  |
| --- | ---------------------------------------------------- | ---------------------------------- | ------------------------------------------------------ | ------- |
| M1  | 输出有优先级、可追溯证据和行业对照的缺口清单。       | 按用户要求复核本文件及摘要。       | 12 项，含源码、两项故障复现、配置、CI 与公开发行采样。 | met     |
| M2  | 一台新宿主可以从真实发布制品完成装、跑、升级、恢复。 | Linux Docker 或 K8s 独立宿主验收。 | 后续产品验证待运行。                                   | pending |

| M3 | 对初审提出独立反例并完成源码、渲染和关键探针复核。 | 2026-12-02 对照 F13–F31。 | 19 项新增，首轮两项重新确认，原生安装入口范围已修正。 | met |

## 复核记录

- Compose v5.3.1 渲染 `docker-compose.yml`、`docker-compose.t2.yml`、`compose.host-updates.yaml` 的 server profile。使用 `--env-file /dev/null`、临时命令环境、假值 `SHARE_UPLOAD_SECRET` 与真实工作目录。Server 和 Agent 的环境键分别检查。用 Compose base 加 production overlay，补全模板必须的假配置并填入 `:latest*`，`config --format json` 成功输出标签。 `kubectl kustomize deploy/k8s/overlays/production` 成功生成模板和占位镜像。
- 在隔离工作树运行 `CARGO_PROFILE_TEST_DEBUG=0 CARGO_INCREMENTAL=0 cargo test --locked --offline --jobs 3 -p cognia-deploy-agent -p cognia-host-installer --lib`。Deploy Agent 49 项、Host Installer 46 项，全绿。两项审计用例断言复现结果，绿表示观察到问题。F01 在 `agent.rs` 的测试模块用 `harness()` 准备更新，先用 `pin` 写目标 digest，再持久化 `activated=true`，保持 FakeCompose 实际运行旧 digest，调用 `resume`，比较结果、实际 digest 和 agent status。F02 准备同一更新，模拟已激活且新版在运行，使下一次 `recreate` 返回错误，调用 `roll_back` 并检查结果、实际 digest、状态与 pending。探针只存在于临时工作树。
- `gh run view <id> --repo cognia-labs/cognia --json jobs` 核对两个基线 CI。定时运行失败日志原文为 `Error: Plugin artifact contract: Host authoring kit ABI; regenerate and validate the kit before updating its pin mismatch`。这两次任务均未运行 Host 安装或 runtime 验收。最近采样的独立 Images PR run 对应另一 SHA，故仅作背景。 [Images 采样](https://github.com/cognia-labs/cognia/actions/runs/46397702993)
- `docker buildx imagetools inspect` 匿名尝试 `cognia-server:latest-full`、`cognia-server:latest-slim`、`cognia-agent-bundle:latest`、`cognia-runner:latest`、`cognia-deploy-agent:latest`，在 registry token 阶段收到 401 或 403。默认 Worker 的 stable、beta、canary `/v1/catalog` 均返回 204，独立采样的 OCI amd64 rollout 请求均返回 404。已登录的 GitHub API 列出 0 个该仓库可见 release。结果限于 2026-12-02 的此次采样。
