# 同组织多人使用常驻 Host 和云电脑的隔离与修复方案

| 项目       | 内容                                                                                                                                                                                                                                                                                                                  |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 状态       | 技术评审稿，尚未实施或获准上线                                                                                                                                                                                                                                                                                        |
| 作者及日期 | Codex · 2026-12-18                                                                                                                                                                                                                                                                                                    |
| 依据       | 用户要求全量整改及两项策略选择，2026-12-18 容器权限、资源隔离及多人 Host 审查                                                                                                                                                                                                                                         |
| 基线       | cognia-next · dev · `d011ac0a147467901ee7f0b43a8a608ae6772a26` 加审查时的工作树。并行修改可能改变行号和清单数量                                                                                                                                                                                                       |
| 范围       | Compose、Kubernetes、collab、Companion、person brain、Agent、sandbox pool、workspace-runtime、托管与远程桌面、客户端、运维                                                                                                                                                                                            |
| 里程碑     | 先封堵不安全组合，首批交付组织内独立私人任务和专属桌面，再开放按需协助                                                                                                                                                                                                                                                |
| 关联       | [验证台账](../evidence/2026-12-18-multi-user-host-and-cloud-desktop-isolation.md) · [组织权限](2026-10-20-multi-user-organizations-permissions-and-rollout.md) · [常驻 Host](2026-10-10-always-on-host.md) · [桌面闭环](2026-10-29-managed-desktop-completion.md) · [容量租约](2026-12-12-sandbox-capacity-leases.md) |

> **评审结论**
>
> - 用户已确定同组织成员各有私人任务和独立桌面，按需共享。组织管理员默认只管额度、暂停、回收。要看私人内容，必须另获授权。
> - 推荐每个组织一套独立 Host 信任域，组织内共用调度和策略，按成员隔离数据及常驻进程，按运行隔离执行，按桌面分配独立 guest。第一版只复用干净模板。
> - 现有成员分区、设备权限、任务票据、容量租约和桌面日志均保留。新增跨 Host 的授权、分配与额度记录，补齐撤权、真实资源强制、清理凭证和旧数据迁移。
> - 在相应门槛通过前，关闭组织自助执行、成员桌面及协助入口。紧急可用方案是每人独立 Host 和桌面，通过受控交付协作。第 11 节列出需评审的时限、保留期和容量参数。

## 1. 先确定谁可以看到什么

同一人配对多个设备、同组织不同成员、临时协助和外部租户必须分开建模。成员可提交不受信代码。组织管理员也可能误操作或尝试越权。Host 基础设施运维、内核、可信镜像、密钥系统和供应商控制面属于受信边界。不得给组织管理员宿主机登录、部署凭据、供应商控制台、备份读取或任意工作负载创建权。如果同一个人兼任基础设施 root，应用层无法保证其看不到明文，此时要求独立运维信任域或另行立项评估机密计算。

| 场景               | 部署和默认策略                                                                                                          | 明确不开放的路径                                                                        |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| 本人多设备         | 保留 ADR-0224 个人 Host、设备审批和 ADR-0245 文件或历史受限设备                                                         | 设备配对不能生成第二个成员，个人 Host 不能在线切成团队共享                              |
| 同组织多人，首发   | 同组织可有多台常驻 Host。成员一次登录获得个人分区，私人任务和专属云桌面各有独立所有者。退出客户端可继续已获准的后台运行 | 同一已登录 OS 桌面轮流使用，共用浏览器 profile、终端或 bearer，工作区成员自动看私人任务 |
| 团队项目与协助     | 共享已发布版本、指定文件或安全投影，短期授权限资源、动作、接收人和设备。控制协助使用干净协助环境                        | 默认接管私人桌面、复用他人的模型或第三方登录态、共享历史全量回放                        |
| 无人值守           | 个人作业绑定人，团队机器人绑定独立服务主体、责任人和预算，受审批上限约束                                                | Host 主凭据代跑、离组后自动转移私人作业、无人自动批准高危操作                           |
| 跨组织、访客、外包 | 独立 Host、VM 或专用节点池、daemon、网络、密钥、卷、模型与云账号额度。只接受重新授权的交付件                            | 共用可访问宿主控制面的 daemon 或以 Namespace、标签作为唯一区隔                          |

| 目标              | 基线                                       | 完成定义                                                         | 验收              |
| ----------------- | ------------------------------------------ | ---------------------------------------------------------------- | ----------------- |
| G1 部署可判定     | 模式、卷、网络和配置可能与文档不一致       | 每个入口报告实效配置和证明，错误组合零放行                       | A01–A04、A13、A14 |
| G2 权限可撤销     | 个人与项目执行检查不同，失联无硬时限       | 每次敏感动作均可追溯，过期后零新输入、输出与续票，未确认停止单列 | A05–A07、A15      |
| G3 数据私有       | 个人根、共享运行和桌面所有者存在范围差异   | A 的合成内容、凭据和索引在未授权 B、管理员与其他组织 C 端零可见  | A08、A15–A18      |
| G4 资源有硬边界   | 现有容量控制以运行池为主                   | 超额在实际执行层受限，B 仍可交互，重复请求零重复扣账，重启可对账 | A09–A14、A18      |
| G5 桌面可安全回收 | owner 归属和上限在本地定义，删除测试有缺口 | 专属分配、单控制者、独立传输授权、供应商和磁盘处置可证实         | A12、A16–A18      |

范围包括已有入口的封堵、迁移与回退。首发不承诺共享内核对抗恶意基础设施、撤回接收者已下载的副本、保留整个已登录桌面跨人复用，或在授权服务失联时无限运行。需要强隔离且不具备对应条件时，继续使用一人一机。

## 2. 用原审查编号追踪整改

原审查的 01–14 以下加 F 前缀。P1 是开放对应场景的阻断项，F08 依赖管理员同时拥有相关 Host 能力，F14 原评为 P2，本方案把路径证明提前为开放前置。S01、S02 是产品选择，T01 是验证缺口。下表均为基线证据和拟议措施，不表示线上已泄露或已修好。工作包负责人与回退见第 10 节。

| 编号 | 已确认的现状与入口                                                                                                                                   | 改动及边界                                                    | 工作包 | 验收 |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ------ | ---- |
| F01  | [租户模板](../../deploy/k8s/tenant-template/kustomization.yaml) 已有 OIDC 引用，[模式](../../crates/cognia-core/src/deployment.rs) 缺省 single-user  | 显式组织部署档、启动校验、禁执行档和实际探针                  | W1     | A01  |
| F02  | 两个 Compose project 省略实例名时均指向 `cognia_workspaces` 和 `cognia`。[现有锁](../../crates/cognia-server/src/tenant_lease.rs) 不能证明工作卷独占 | 物理池独占登记、卷不可变归属、启动前拒绝冲突、存量分拣        | W1     | A02  |
| F03  | [T2](../../deploy/compose/docker-compose.t2.yml) 代理与普通服务共网，有策略但缺少独立调用者认证                                                      | 仅控制面 socket，保留对象和请求校验，限制代理资源             | W1     | A03  |
| F04  | [Compose](../../deploy/compose/docker-compose.yml) 叠加运行环境、有无 production 两次渲染均缺 7 个注入值                                             | 分层透传，核对实际挂载、解析和限值来源                        | W1     | A04  |
| F05  | [brain](../../crates/cognia-server/src/brain.rs) 部分移除父环境，成员进程与 Host 同身份                                                              | 最小环境、独立 OS 身份和挂载、短期凭据                        | W3     | A05  |
| F06  | [工作区准入](../../crates/cognia-companion/src/remote_execution.rs) 可沿用最长 5 秒的 actions 缓存                                                   | 敏感操作实时查询，异步等待后再次校验                          | W2     | A06  |
| F07  | [standing](../../crates/cognia-companion/src/standing.rs) 有通知和 30 秒补查，失联时无运行截止保证                                                   | 有界授权期、独立监护、版本隔离、撤权与停止分开记账            | W2     | A07  |
| F08  | [个人根](../../crates/cognia-external-agent/src/person_workspace.rs) 在通用工作区树内，0700 对同 UID 有限                                            | 物理分根、句柄授权、缓存与备份分区、管理面脱离内容            | W3     | A08  |
| F09  | [Docker 池](../../crates/cognia-sandbox-pool/src/docker.rs) 空用户在 gVisor 或 VM 可落到 guest UID 0，根可写                                         | 显式非 root、最少能力、固定挂载与出网实测。无宿主 root 的推断 | W5     | A09  |
| F10  | 个人盘默认 5 GiB、约 30 秒检查、遍历有 100000 项上限，持久卷不在运行租约内                                                                           | 写入时强制字节及 inode，纳入缓存、日志、快照和待回收数据      | W4     | A10  |
| F11  | [CapacityLedger](../../crates/cognia-sandbox-pool/src/capacity.rs) 已有公平与交互预留，范围主要是单提供方                                            | 组织跨 Host 预留、物理池预算、按人限额和真实强制              | W4     | A11  |
| F12  | [本地 CUA](../../crates/cognia-automation/src/cua_sandbox/lifecycle.rs) 默认缺 CPU、内存硬限，接管及恢复检查不全                                     | 加固个人容器，所有复用路径核实完整配置，组织禁用本地透传      | W6     | A12  |
| F13  | [基础策略](../../deploy/k8s/base/guardrails.yaml) 出口宽、同命名空间可达，[角色](../../deploy/k8s/base/cognia-server-rbac.yaml) 可管理 Pod           | 按能力挂角色，控制与执行分区，准入、网络和存储实测            | W1     | A13  |
| F14  | [启动判定](../../crates/cognia-sandbox-pool/src/boot.rs) 的提供方并集不等于 [成员可用路径](../../crates/cognia-companion/src/host_surface_gate.rs)   | 对具体路径签发有时效的可用证明，拒绝降级                      | W5     | A14  |
| S01  | [service plane](../../crates/cognia-companion-rpc/src/rpc/service_plane.rs) 对满足权限及挂载要求的同项目成员可允许 send、kill                        | 私人默认，显式协作，服务主体单列，区分管理暂停与交互控制      | W2     | A15  |
| S02  | [托管桌面 RPC](../../crates/cognia-companion-rpc/src/managed_desktops.rs) owner 对应本地账号域，多租户 delegation 明确拒绝                           | 成员分配、跨 Host 额度、专属 guest、协助、证据与清理          | W7     | A16  |
| T01  | [删除套件](../../lib/automation/managed-desktop-result-deletion.test.ts) 的 transport mock 缺监听函数，15 项在 fixture 初始化时失败                  | 先修测试隔离并保留原断言，补撤权、删除与中断恢复              | W0、W7 | A17  |

## 3. 授权在 Host 生效，跨 Host 的事实由 collab 持有

沿用现有 Companion 协议和 Rust 分层。复用本仓库 [cognia-collab-server](../../crates/cognia-collab-server/src/standing.rs) 的组织、成员、PostgreSQL 隔离和变更流，增加组织内唯一的分配、授权和预留记录。Host 保持实际工作负载、控制通道和清理进度的权威。客户端选择意图，不能声明 owner 或自证角色。

```text
Web / Tauri / Capacitor / CLI / IM / scheduler
          | authenticated device or verified service identity
          v
Companion API -> surface + device gate -> resource + standing + policy
                                            |                 |
                                  collab transaction      Host journal
                                  grants, version,        outbox, leases,
                                  placement, quotas       provider receipts
                                            |                 |
                                            +-------+---------+
                                                    v
                                trusted supervisor + credential broker
                                   /             |               \
                       person brain       per-run sandbox     dedicated guest
                       private store      private overlay     scoped frame relay
                                   \             |               /
                                    publish explicitly to shared project
```

图 1　同一策略覆盖直连、代理和后台入口，成员工作负载没有直接访问控制面或其他分区的通道。

| 备选方案                                   | 取舍                                                                                    |
| ------------------------------------------ | --------------------------------------------------------------------------------------- |
| 每人独立 Host                              | 最快建立清晰边界，适合过渡和高隔离客户。重复运维、容量利用率低，共享仍需受控交付        |
| 每组织独立控制面，成员与任务各自隔离       | 推荐。复用 person fleet、组织权限和现有池，代价是需要跨 Host 一致性、运行监护及清理证明 |
| 每组织共用一个登录会话或只靠应用层路径前缀 | 无法分别约束登录态、任意代码、进程和资源，排除                                          |
| 每台 Host 各自发放组织额度                 | 多台可重复消费。只有提前划分且不可重叠的物理预算可本地执行，组织逻辑额度统一预留        |

### 3.1 身份、授权与事实归属

下列为拟议契约，名称表示逻辑字段。优先扩展现有类型并生成绑定，禁止形成两个可互相覆盖的权限源。

| 记录             | 关键字段和校验                                                                                                                                                              | 写入与约束                                                                                                                 |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| 调用上下文       | `orgId, subjectId, actorId, deviceId, hostId, tenantId, accountEpoch, authRevision`。成员由 issuer、subject 与当前组织关系映射，不信任客户端传入的组织、owner、邮箱或文件名 | Host 从已认证通道、设备绑定和组织凭据导出。服务主体另有 `serviceId, requesterId, responsibleId`，不伪装人类                |
| 个人归属         | `orgId, subjectId, partitionId, dataGeneration, homeHostId, placementEpoch`。保留 PersonPartition 的 `pb_*` 标识，brain 重启代际独立                                        | collab 保证单一可写归属。Host 维护本地密钥引用和分区，其他 Host 路由到归属端或拒绝。跨 Host 并发作业只取授权版本和私有输出 |
| 资源绑定         | `resourceKind, resourceId, generation, ownerId, workspaceId?, runId?, hostId, allocationId?, policyDigest`                                                                  | 创建时服务端封存，转移需新分配。每次读、写、流订阅和结果提交均以组织及代际复查父资源                                       |
| 授权             | `grantId, issuer, recipient, device, resource, generation, actions, purpose, notAfter, revision, revokedAt`                                                                 | 仅所有者可授私人权，收件人确认后使用，不可转授。组织策略、设备范围和人类审批仍是上限。只存可撤销引用，不用永久链接         |
| 容量及分配       | `operationId, requestDigest, orgId, ownerId, hostId, poolId, providerAccountRef, reservationId, vector, generation, state, deadline`                                        | collab 事务持有唯一分配意图和预算。Host 记录真实实例、实际限值、阶段和回执，供应商确认外部事实。账号引用只能由平台登记     |
| 事件、版本与凭据 | `eventId, prev, revision, audience, authExpiry, grantId?, keyRef, resourceGeneration`                                                                                       | 扩展 standing 通知和重同步。密钥只在受保护存储，路由票据限定受众及动作，操作日志仅持摘要                                   |

新增数据库迁移落在 [collab migrations](../../crates/cognia-collab-server/migrations)，实施时取下一空号。所有引用以组织和资源代际做复合外键，跨组织冲突拒绝。对表、列表、关联查询、统计、导出、事件与后台任务同时执行 RLS 和服务端对象检查。RLS 角色按事务设置并复位，应用连接不得有绕过权限。本人、被授权者和管理员分别使用最小投影，管理员只能获得随机资源引用、成员、用量、费用、状态及清理码。写操作用预期版本条件更新，业务事务同写 outbox。全局幂等键按组织、操作主体、操作类型和操作号唯一，相同键不同摘要拒绝，重放结果前重新鉴权。

### 3.2 逐动作授权，不能从管理权推导内容权

取身份有效性、设备能力、当前组织关系、资源归属或显式授权、运行策略、人类审批和实际运行能力的交集，任一缺失即拒绝。组织角色是上限，工作区写权不推导运行权。以下是**私人资源**的决策表，组织共享目录仍按 [ADR-0149](../content/docs/en/adr/0149-a-person-is-not-a-device.md) 处理。资源存在性、数量、名称、缩略图、路径、提示词和错误回显也属于内容或敏感元数据。

| 动作                                         | 本人                       | 同组 B | 被授权人                                                             | 组织管理员默认             | 清理服务             |
| -------------------------------------------- | -------------------------- | ------ | -------------------------------------------------------------------- | -------------------------- | -------------------- |
| 私人文件、列表、历史、运行详情、结果         | 设备范围内                 | 拒     | 限授权版本与投影                                                     | 拒                         | 拒                   |
| 追加输入、停止、重试、批准、导出             | 按动作复核和审批           | 拒     | 私人输入与代批拒绝。仅按授权停止或导出，重试另建无原主凭据的协作运行 | 拒                         | 仅系统终止           |
| 屏幕、输入、剪贴板双向、文件双向、录制       | 本人受策略约束             | 拒     | 短时观看和逐项授权的传输，输入仅在独立协助 guest，首版禁录制         | 拒                         | 拒                   |
| 签发共享、授予访问、使用凭据                 | 分享需本人确认，凭据限用途 | 拒     | 不得转授或取得密钥                                                   | 拒                         | 拒                   |
| 查看用量和状态、管理额度、暂停、回收计算     | 限自身，不能提高硬上限     | 拒     | 无附带权限                                                           | 允许，额度变更限组织预算内 | 按任务回收           |
| 清除用户数据、恢复备份、替换镜像或供应商凭据 | 可申请本人数据处置         | 拒     | 拒                                                                   | 拒                         | 仅经独立数据处置流程 |

**收回原有宽权限。** [actions_for](../../crates/cognia-tenant-auth/src/actions.rs) 同时授予组织 Owner、Admin 全局表面与策略管理权。[org_policy](../../crates/cognia-companion/src/org_policy.rs) 把额度、凭据和 Agent 策略放在同一权限下。W2 将私人资源管理拆为拟议的 `quota.read/write`、`compute.pause/reclaim`，同时更改 REST、RPC、TS 能力、Host 全局 fallback、审计与旧端。组织所有者不等于私人资源所有者。组织成员治理与已发布项目的既有权限独立保留，不可转成私人内容权限。凭据、网关、恢复策略和模板变更另由受信身份审批。迁移时移除日常角色对执行和设备全局面的隐式通行，升策略版本，失效旧广域设备授权、管理租约、票据和缓存，旧端重配。

- 管理暂停只允许冻结、断流、封锁续票。管理回收先撤销 session、终止计算、隔离持久数据，再按保留策略处置。不能连入、下载、代批、恢复为管理员所有或将旧盘交给他人。向用户展示未保存状态可能丢失，常规回收通知并提供本人保存窗口，紧急冻结优先。
- 用户求助时由所有者在可信设备确认接收人、资源范围、用途和截止时间。管理员若需查看，走相同授权，禁止自己发起并批准、角色提权后补发授权、模拟 owner 设备或重置凭据后自动恢复授权。所有者离线或离组时默认不开放。特殊合规取证需要另行定义独立授权，首发无隐式后门。
- 清理主体只接收签名的目标 ID、代际和固定操作，不提供任意命令、路径、挂载或读取。平台部署、密钥轮换和模板发布使用独立运维身份及审计，普通管理员不能改变私人运行的可信镜像、网关和出网策略来间接读取内容。
- 个人运行读取项目时，固定获准的提交或快照，只读输入加私人写层。发布需本人显式选择 diff 或产物、重新检查目标写权、版本冲突、秘密和 PII，生成独立共享副本。撤权停止未来访问，已发布副本受目标空间策略管理，发布前提示。按 [ADR-0241](../content/docs/en/adr/0241-a-shared-run-streams-to-its-members.md) 只共享安全事件投影，文件、工具原文和历史另授。
- [协作会话](../../crates/cognia-collab-server/src/chat.rs) 的 Member 可发起运行和普通审批，Viewer 也有附件权限，[chat API](../../crates/cognia-collab-server/src/chat_api.rs) 有管理员 break-glass 读取路径。私人和协助投影保留独立受众，禁止通过旧授权、break-glass 自批、房间角色、导入、归档、`toolDetail=full` 或附件地址取得原文。未经明确发布不得写进普通房间历史。
- 跨人 send、交互控制可能读取上下文和使用隐含凭据。私人运行禁止原地委托任意指令。显式协作须新建无私人挂载、无原持有人凭据的协作运行，输入按实际操作者重新检查并计账。停止授权限对应运行，不能授权任意进程信号。批准限符合策略的真人和单次请求摘要，撤权或改参失效。
- 服务主体绑定组织、工作区、入口、用途、模型、工具、额度、有效期和责任人。IM、计划、重试、派生 Agent 保留最初 requester 与当前 actor，子任务只能收窄上限。沿用 [ADR-0198](../content/docs/en/adr/0198-a-runs-capabilities-are-granted-not-patched.md) 的 `AgentCapabilityGrantV1`、[bot ceilings](../../lib/bot/policy/ceilings.ts) 和无人值守审批。无法映射身份拒绝。责任人离组时暂停，组织按服务主体专用流程重新指定责任人并复批，私人数据和历史授权不迁移。

### 3.3 从入口到推送都执行同一检查

**三种服务身份分离。** [remote_execution](../../crates/cognia-companion/src/remote_execution.rs) 对内部 service 有能力检查例外，组织策略接口也允许受信操作方指定组织。机器人绝不能取得内部 service JWT。限定该 JWT 的来源、audience 和命令，排除成员业务代办。现有 [collab 凭据](../../crates/cognia-collab-server/src/service_credentials.rs) 按组织集合授权，支持 `*`。组织 Host 要求单组织、单 Host 密钥证明、动词白名单和短有效期，禁止通配。轮换或退出要撤销旧 key 和存量连接。代表成员操作时另验 actor 绑定与权限，不能只验 Host 身份。

扩展 [命令注册表](../../protocol/companion-commands.json) 及 `companion-{resources,verbs,api-routes,request-schemas,response-schemas}.json`、[Host 策略](../../protocol/host-surface-policy.json)、`headless-command-dispositions.json`、`person-partition-problems.json` 和 `collab-capabilities-v1.json`。在 `cognia-tenant-auth` 的 actions、roles、membership 与 TS `types/identity` 同步鉴权语义。Rust `api`、`host_surface_gate`、`workspace_access`、RPC 和具体资源服务都要验证，不能只靠入口、前端隐藏或字符串前缀。组织管理员只获类型化管理动作，不授予 `host.admin`、`host.global-surfaces` 或通用 `process.spawn` 作为捷径。

协议 v4 基线 1901 条命令，桌面相关四组共 90 条。下表覆盖现有后缀。实施时生成逐命令清单，CI 发现新增、别名、漏分组或无策略时失败。仅通过新版本的成员资源动作调用下层服务，旧全局命令不能直接变成成员命令。

| 组                           | 动作与规则                                                                                                                                                                                                                                                                                                                                                                    |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `managed_desktop_*` 56       | `quote/create/list/health/monitor/delete/release_status` 分本人生命周期和管理最小投影。`authorize/connect/control_*/clipboard_*/files_*` 逐项检查。`handoff_*/acceptance_*/results_*` 复核源、目标、证据与结果权限。`config_*/template_*/list_configs/prepare_template/qualify_*` 仅平台运维，成员只看已批准模板的安全目录。`delegate/delegation_*/local_call` 对组织成员关闭 |
| `remote_desktop_*` 11        | `session_open/renew/close` 只能由受控绑定服务按授权代理。`target_*/credential_set/binding_launch/open_app/local_call` 保持既有可信个人边界，禁止借原生查看器或外部控制台绕过流撤权                                                                                                                                                                                            |
| `cua_sandbox_*` 20           | 全部保留 client.local。组织不能转发到本机桌面，亦不能用本地容器 ID 认领托管实例                                                                                                                                                                                                                                                                                               |
| `environment_task_shell_*` 3 | `exec/release/cancel` 保持内部。外部成员不增加该入口，内部调用仍传递 owner、运行和租约                                                                                                                                                                                                                                                                                        |

同时枚举四组以外的文件、终端、Git、进程、端口转发、备份、诊断包、插件、MCP、路由票据、模型、历史、搜索、共享链接和管理接口，按可达资源做覆盖测试。HTTP、WebSocket、LAN、relay、Tauri 本地命令、后台队列和 SDK 进入相同的资源检查。订阅、帧、分页游标、重放、推送、重连和导出下载再核对当前受众。旧设备、受限设备、无交互客户端和旧 Host 仅保留原来明确支持的能力。通过 `host_feature_manifest` 逐功能谈判，缺字段时拒绝组织新能力，不重试旧管理接口。

### 3.4 实时复核和有界离线运行

沿用 [ADR-0253](../content/docs/en/adr/0253-a-members-standing-reaches-the-host-and-every-partition-effect-answers-to-it.md) 与 [standing 变更流](../../crates/cognia-companion/src/standing_stream.rs)。为组织工作区增加与个人同强度的 fresh 强制查询，敏感动作不读 `LiveStanding.actions` 的正向缓存。撤权域覆盖成员、组织、工作区、设备、授权、会话、模型策略和分配代际。

```text
request -> verify actor & fresh standing -> admit to bounded queue
dequeue -> recheck -> reserve -> prepare image or guest
start   -> recheck resource + revision + remaining lease -> commit start intent
worker  -> consume one-use permit -> execute -> refresh or fence -> stop receipt
stream  -> check audience and generation at open and every emission -> close
revoke  -> bump revision -> invalidate tickets -> stop channels -> reconcile
```

图 2　排队、拉镜像、等待审批、恢复和接管都可能跨越撤权点，副作用发生前必须重新裁决。

[现有 access 响应](../../crates/cognia-collab-server/src/api.rs) 无上述裁决版本。W2 增加版本化查询、签发和一次性消费。将成员、资源授权、预算和版本校验与许可消费放在 collab 同一事务，和撤权按同一锁顺序串行化。许可绑定 Host、执行者、操作摘要、版本及最晚启动时间。实际执行器在副作用前通过受信通道消费，撤权先提交则拒绝，消费先提交则按在途动作中断与对账。超时查询同一许可结果，不盲目重放。跨主机仅传剩余寿命上限，接收端保守折算，禁止直接比较异机单调时间值。

1. 对创建、重新派发、输入、停止、共享、批准、读写私人数据、签发凭据、续租、发布和交付做实时检查。网络失败拒绝新敏感操作。局部清理、主动断开自身连接和系统安全终止走独立不可扩权路径。使用预期版本和一次性许可，在实际提交点再比对本地撤权水位，过期响应与重复请求不产生新副作用。
2. Q1 建议运行授权最长 30 秒，每 10 秒尝试更新。从发起查询的单调时间起算，扣除往返和时钟不确定性，子票据寿命取所有父授权剩余时间最小值。重启、休眠恢复或时钟异常先冻结复核。流打开时实时查验，每帧本地校验版本和期限，不为每帧发远端查询。
3. 确认撤权立即升版本、清控制队列、关 stream、停续票、撤销模型和网络访问、通知执行器停止。`prev` 不连续、失去心跳或重连时冻结新增，重新取权威快照再恢复。无法确认有效身份的存量运行最迟在授权期满断流及冻结或终止，禁止凭缓存、心跳或本地续期延长。现有流静默阈值为 45 秒，独立的授权定时器不能等流超时。离组或组织停用终止本人 brain、无工具对话和所有相关运行。项目移除只撤该项目能力，角色降级撤失去的动作，设备解绑仅切该设备及其授权，组织恢复不自动重启。管理员暂停计算不等于运维停用组织。旧成员重入、重新配对或再次分享必须新授权。
4. 执行器之外部署独立监护，工作负载不能自行续期。Host 进程卡死时由节点监护或供应商强制截止，外部凭据和网络代理同步失效。无法实证隔离失联实例、禁止唤醒旧快照或阻止过期副作用的提供方禁入。停止请求、通道隔离、worker 确认和供应商销毁分开记录，未确认时保持占额并告警，遵循 [ADR-0244](../content/docs/en/adr/0244-a-remote-run-has-stopped-only-when-its-worker-says-so.md)。外部已提交动作只能对账或补偿，不能承诺撤回。

## 4. 先让部署和执行边界可验证

### 4.1 部署模式与控制面

- 保留 `single-user`。新增明确的组织部署清单，使用已有 `COGNIA_DEPLOYMENT_MODE=multi-tenant`，初始 `COGNIA_EXECUTION=disabled`。分别定义只开放数据、模型对话、私人执行、项目执行、成员桌面和协助的能力开关，禁止用“登录成功”作为可用依据。组织安装入口、已有组织数据标记与渲染模式三者不符时启动失败，禁止缺变量回落到单人模式。
- [Kubernetes server](../../deploy/k8s/base/cognia-server.yaml) 和 Compose 组织档必须核对 OIDC issuer 与 audience、Host 身份、组织绑定、`COGNIA_COLLAB_SERVICE_CREDENTIAL` 引用、person fleet 和存储。执行档额外要求 `COGNIA_ENVIRONMENT_BASELINE_FILE` 可读且版本相符、真实运行时和有效根。组织模型功能单独验证网关和模型授权。缺基础身份停止服务，缺可选执行能力仅关闭该档。渲染、启动、健康报告三层交叉校验。
- [基础](../../deploy/compose/docker-compose.yml)、[T2](../../deploy/compose/docker-compose.t2.yml)、[runtime-environment](../../deploy/compose/docker-compose.runtime-environment.yml)、[production](../../deploy/compose/compose.production.yaml) 统一声明并验证以下 7 项，区分未设、空值、零、负数、溢出和单位。同步检查 reserve、size class、idle、server 与代理总上限。健康接口只报告脱敏的值、来源和强制结果，敏感配置仅报告已绑定或缺失。

| 变量                                                                                                                  | 运行要求                                                                                           |
| --------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `COGNIA_WORKSPACE_ROOTS_DIR`                                                                                          | 专用共享根已挂载，不能用 `COGNIA_WORKSPACES_DIR` 代替。保留 `workspace_root_unconfigured` 拒绝行为 |
| `COGNIA_PERSON_BRAINS_MAX`、`COGNIA_PERSON_WORKSPACE_MAX_BYTES`                                                       | 活跃 brain 和私人卷硬上限均需实测，超过物理预算拒绝配置                                            |
| `COGNIA_SANDBOX_CPU_MILLIS`、`COGNIA_SANDBOX_MEMORY_MIB`、`COGNIA_SANDBOX_MAX_SESSIONS`、`COGNIA_SANDBOX_STORAGE_MIB` | 渲染值、分配器可用值、运行时限制三方一致，明确会话上限的适用实例                                   |

- 新部署在创建或挂载卷前固定 `COGNIA_INSTANCE` 并与 Compose project 一致，将部署 ID、代理范围、数据卷、共享卷和私有卷一起登记。使用 OS 管理的独占 daemon 或受信宿主管理器，以物理池身份、部署 ID 和不可变随机所有权记录做原子占用，绑定 Host 公钥、卷身份和代际。保留 [tenant lease](../../crates/cognia-server/src/tenant_lease.rs)。重名、复制、租约失效、恢复旧卷、不能确认旧进程已隔离时禁止启动写入和 orphan sweep。旧版个人单实例经验证可显式保留原名，不自动改名。
- [Docker 代理](../../crates/cognia-docker-proxy/src/proxy.rs) 移除共享网络 TCP 监听，只向控制服务的受限 UID 或组提供专用 Unix socket。调用方 transport、探活和 Compose 挂载一并改，只有代理能接真实 daemon。保留并扩展 [policy](../../crates/cognia-docker-proxy/src/policy.rs) 对请求体、镜像、标签、部署代际、卷子路径、网络和对象所有权的检查。禁止任意 bind、特权、设备及 Host namespace。share、signaling、brain、Runner、workspace-runtime 和更新器均无 socket。给代理配 CPU、内存、PID、并发和请求大小限制。
- W1 默认停用组织档 [host-updates 叠加层](../../deploy/compose/compose.host-updates.yaml)。启用前验证更新代理的 compose-service socket 和运行池代理双向隔离，更新器只能访问限定项目和服务的更新代理，无原始 daemon 和运行池权限。将 [自动回滚](../../crates/cognia-deploy-agent/src/host_updates/agent.rs) 纳入最低版本检查，拒绝降至旧 schema、旧部署身份或旧授权策略，失败时停写等待前向恢复。
- Kubernetes 拆控制、执行 namespace。无执行时移除 Pod 角色与不必要的 SA token。执行时仅在目标 namespace 将最小 Role 绑定给指定控制 SA，限定 verbs、对象和清理范围。准入强制镜像摘要、RuntimeClass、非 root、只读根、能力清零、seccomp、禁 hostPath、设备、特权、主机网络及 token，限制可引用的 Secret、SA、PVC 和节点。W1 替换现有 `COGNIA_RUNNER_NAMESPACE`、`COGNIA_RUNNER_NODE_NAME` 按 server Pod 注入的方式，在 [kube_backend](../../crates/cognia-external-agent/src/kube_backend.rs) 以执行侧固定调度约束、RuntimeClass 和镜像拉取凭据引用代替按 `COGNIA_SERVER_POD_NAME` 读取控制 Pod 继承配置，禁读控制 Secret。跨 namespace 用受控数据传输或在执行侧独立供卷，不复用控制面 PVC。仅有 RBAC 不能约束 Pod 所能挂载的内容，见 [Kubernetes RBAC](https://kubernetes.io/docs/concepts/security/rbac-good-practices/)。
- 迁移时先安装逐服务白名单和默认拒绝策略，隔离流量并删除原放通策略后分别验证进出站，逐条允许网关与服务所需流量。仅有需要的档允许受控 DNS，Off 档连通用 DNS 也禁。验证同网段、跨节点、IPv4/IPv6、metadata、内网、API、控制面和外网，包含代理重定向。核对所有叠加策略及 CNI 实效。增加 Pod 数、PVC 数与总容量、临时存储、CPU、内存配额，验证 kubelet PID 及节点余量。参见 [网络策略叠加](https://kubernetes.io/docs/concepts/services-networking/network-policies/) 和 [多租户边界](https://kubernetes.io/docs/concepts/security/multi-tenancy/)。

### 4.2 常驻 Host 与工作负载分离

1. [person fleet](../../crates/cognia-server/src/persons.rs) 保留按人启动、空闲淘汰及代际校验。brain 用 [env_clear](https://doc.rust-lang.org/std/process/struct.Command.html#method.env_clear) 后显式设置最小 PATH、locale、私有 HOME、临时目录与一次性 IPC 引用。关闭继承 FD，避免命令行、错误、崩溃转储和日志泄密。不向子进程传 `COGNIA_MASTER_KEY`、collab、云、Docker、SSH agent、宿主 keychain 或其他人的数据密钥。
2. 生产组织档由受信 supervisor 依据固定模板拉起独立 UID/GID、进程和挂载命名空间及 cgroup 的成员 worker，保留受鉴 IPC 与 brain generation。只挂其个人存储，禁止访问父进程环境、宿主 `/proc`、公用临时目录、其他 worker 和控制 socket。普通 server 不增加常驻 root 或 Docker 全权。无法满足时独立 VM，组织共享进程模式禁用。brain 仍不得直接执行成员代码。
3. 在 [person spec](../../crates/cognia-companion/src/environment_pool.rs)、[Docker 池](../../crates/cognia-sandbox-pool/src/docker.rs) 与 [sandboxd](../../crates/cognia-sandboxd/src/init.rs) 统一显式 UID/GID，例如镜像约定的 10001。按挂载映射处理所有权，不以全局相同 UID 代替隔离。受控初始化与工作负载分离，工作负载附加组、有效及可恢复 capability 为空，开启 no-new-privileges、seccomp、只读根和 bundle。只给定额 scratch、临时 HOME 和精确授权数据卷写权。依赖安装进入审计过的构建模板。需提权的例外只可独立短期 VM，无私人挂载。
4. 组织档禁止 `local-process`、`hostProcess`、无项目回退、弱化隔离和自动改用其他 provider。[路由](../../crates/cognia-external-agent/src/sandbox_routing_backend.rs)、[前端放置](../../lib/sandbox/host-agent-placement.ts)、终端、插件、工具、sidecar 和 agent 重启走同一门槛。保留个人档既有明确选择。常规 [Runner](../../deploy/runner/Dockerfile) 默认 10001、2 CPU、2 GiB、512 PID 和 bridge，须单验网络及限制，不能替代成员 spec 证明。
5. 私人任务保留强隔离下限、临时执行和 Off 出网。必要模型通信走 [受限路由票据](../../crates/cognia-gateway/src/route_ticket.rs) 和受控代理，区分无任意网卡访问与受信 IPC。凭据按 org、actor、资源、代际、目的、域、操作和时限签发，优先代理代用，禁止直接暴露长效密钥。按人记录模型用量，外发本地文本和 embedding 经 [PII gate](../../packages/redact/src/index.ts)。需出网的项目模板单独验证 DNS、重定向、地址重解析、端口、下载及带宽限制，无有效证明保持关闭。
6. [workspace-runtime](../../services/workspace-runtime/src/supervisor.mjs) 目前按 workspace 共享。组织私人路径以成员、工作区、会话代际重建实例、目录、浏览器 profile、cookie、下载、端口与 bearer，更新路由模板、[入口](../../services/workspace-runtime/entrypoint.sh) 和 [runtime server](../../services/workspace-runtime/src/runtime-server.mjs)。旧 workspace 级 runtime 仅用于明确共享且无私人状态的项目，不能承接个人交互。预热池只保存从未接触用户数据的模板。
7. 同步更改 Host [Agent 路由](../../crates/cognia-external-agent/src/workspace_runtime_backend.rs) 和 [浏览器网关](../../crates/cognia-companion/src/browser_gateway.rs)。定位器、端点缓存、profile 锁、媒体、下载和 `/ws/browser` 订阅以服务端组织、成员、工作区、运行、会话代际为键。组织禁用单例 URL 或旧 secret 回退，拆出仅观看、控制和本次 Agent 的票据，禁止成员调用 `agent.kill-all`。轮换、撤权和重启必须清旧端点并断流，无法分开时禁用该路径。

### 4.3 实际能力证明

`processReady`、`personalExecution`、`workspaceExecution`、`memberDesktop` 和 `assistance` 分别报告。证明键含 Host、部署代际、provider、镜像、策略、内核、存储、网络和模板摘要。启动时、配置变化后、定期及实际启动前验证。过期、漂移、探针失败或实物不符时关对应入口，冻结受影响实例，告知缺失项。探针用受配额约束的合成工作负载，不触碰用户数据。

| 路径       | 最低证据                                                        | 不能据此推出                                                       |
| ---------- | --------------------------------------------------------------- | ------------------------------------------------------------------ |
| 个人 Agent | 当前实际可走的本地 runsc、gVisor、固定挂载、UID、网络和配额通过 | 远程 VM 提供方提高启动并集并不证明其能挂载个人目录                 |
| 项目执行   | 精确目标的 ACL、快照、隔离级别、网络、限额与 worker 回执        | 普通 Docker Runner 可启动不能自动开放任意代码，Kubernetes 必须另验 |
| 托管桌面   | 当前 provider 资格、Off、账单、单控、清理、监护和成员绑定均通过 | 本地 CUA、个人远程绑定和外部控制台不可替代                         |
| 协助       | 逐接收人断流、控制切换、隐私提示和拒绝回退有证据                | 可连本人桌面不自动开放协助                                         |

## 5. 配额贯穿预留、强制、计量与释放

### 5.1 一次申请同时满足所有维度

沿用 [ADR-0269](../content/docs/en/adr/0269-a-sandbox-start-holds-a-capacity-lease-before-anything-is-prepared.md) 的先租后启动、派生任务公平调度和人类交互预留。新增 collab 侧组织账本。物理池和供应商账号独立于 Host ID，同一账号多个配置或多个 Host 只算一个池。首版不允许多个独立组织控制器共同管理同一账号或 daemon。确需共用基础设施时平台预分互斥硬分区，无法证明总额就禁止。

| 预算       | 记账单位与强制位置                                                                                                                                                      | 耗尽时                                                                                            |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| 计算       | CPU 毫核、内存 MiB 含 swap 策略、PID、文件描述符、运行时间、brain、桌面、会话、队列和并发。按节点和身份分层 cgroup 或等效 VM 约束，限制派生进程，单独保护 Host 和监护者 | 限流、拒绝或有界排队，OOM 局限于对应执行组，禁止无限重启                                          |
| 存储       | 持久个人卷、共享工作区、写层、scratch、tmpfs、缓存、profile、镜像、日志、快照、导入导出、备份和待清理对象。分别记 bytes、inode 或对象数。持久盘预留到实际删除           | 文件系统项目配额或独立定容卷加 inode 硬限。超限拒写并通知，保留只读访问和有独立空间的受控流式导出 |
| 流量与设备 | 网络速率、连接数、帧率、观众数、文件传输、I/O 速率和 IOPS。在代理、虚拟网卡、块设备和流服务限制                                                                         | 降速或拒绝，监护及撤权有独立通道。GPU、USB 和其他裸设备默认拒绝                                   |
| 成本       | 模型 token、供应商计费时间、快照和流量分别预留上限，以供应商账号、组织、成员、服务主体和周期核销                                                                        | 预算不足拒开或拒续，费用未知继续占额。新报价或加时需本人再确认                                    |

对申请向量 `r`，每个维度满足 `used + reserved + r ≤ limit − protected`。`used` 与 `reserved` 互斥，包含未确认销毁，`protected` 按请求类别保护系统与其他成员交互。逐级检查物理池、provider 账号、组织、成员或服务、项目、运行与派生树。共享任务同时校验项目和操作者上限，同一成本事件只记一笔实际费用。按实际计费主体汇总多设备和多 Host，避免通过换配置、分叉任务或服务别名扩大额度。

示例仅作测试参数。池有 8000m、16 GiB、2048 PID，系统预留 2000m、4 GiB、512 PID，另为交互留 2000m、4 GiB、512 PID。后台最多使用 4000m、8 GiB、1024 PID。每项申请 1000m、2 GiB、256 PID 时总共可启动 4 项，再限制每人最多 2 项。A 持续排队时 B 的交互申请仍能进入。实际部署按节点探测、压测和预算定档，不能把 server 容器的 4 CPU、8 GiB、1024 PID 算作整个 daemon 容量，也不能把单 runtime 的 4 会话或 fleet 的 8 个活跃 brain 当作每人配额。

**模型和云费用另行核账。** 现有 [route_ticket](../../crates/cognia-gateway/src/route_ticket.rs) 有本机用量预留和重启保守记账。W4 在每次计费调用前按周期、组织、主体、请求和尝试号在 collab 预留输入和最大输出，续轮和可重复计费的重试分别申请。同一尝试的传输重放去重，本机票据只收紧中央额度。旧月未决预留留在原账期，崩溃后的保守扣额以同一尝试号对账一次，个人清退后仅保留必要的去内容化结算及限额依据，重入不能重置本期额度。

[托管报价](../../crates/cognia-automation/src/cua_sandbox/managed/service.rs) 现有上限只覆盖计算估算。W7 另核算最小计费单位、存储、传输、清理尾款和最晚强制截止，按币种分别预留，不把 monitor 当账单。模板构建和资格探测走独立平台预算并先审批，禁止借成员身份启动。无可验证费用上界或核销途径的提供方不可入池。

### 5.2 并发、宕机与回收

1. 先检查队列长度、请求速率、超时和授权。现有 CapacityLedger 对真人优先 FIFO，仅派生按份额排序。W4 在 collab 聚合跨 Host 请求，由服务端判定流量类别，在真人和派生各自队列内按主体公平轮转，为每个有资格的活跃主体设排队上限与交互机会，预留不足时限制可接纳人数。派生计入父树，处理过期与取消。只有轮到时在 collab 一个事务内按固定顺序锁定预算行、复核版本和额度，写唯一 reservation。事务内不等待 Host 或云 API。
2. Host 再取本地 [leases](../../crates/cognia-sandbox-pool/src/docker/leases.rs)，立即失败则在确认未准备资源后退还，禁止持有一方无限等另一方。两者齐备且有新鲜授权后，先持久化启动意图和幂等号，再准备镜像、卷、容器或云实例。每个执行器校验 placement epoch 及一次性启动令牌。只有观测到限制生效才交付用户。
3. 同操作号重试查询原状态。超时先按供应商幂等号或不可变标签取证，无法排除已创建时禁止重发。取消和创建交错则不交付、进入清理。调低配额只阻断新增，超额运行通过明确暂停或到期退出。已知从未派发的意图可以超时作废，派发后不能靠 TTL 释放。
4. Host 本地 journal 与 collab outbox 双向重放，按 eventId 去重并校验代际。重启、分区恢复、周期巡检先对照实际工作负载、路由、账本、磁盘及账单。无主或归属冲突隔离，禁止按名称批删。核实进程树停止后释放计算，供应商已销毁后释放实例，盘和快照清理后释放存储，结算回执到达再释放费用差额。各维度条件更新一次，迟到旧回执不能释放新实例。
5. 现有遍历扫描保留作漂移检测。宿主和各池设置字节、inode 低水位，预留清理、日志和控制面空间。存储后端不支持写时限制、根盘无限、共享缓存无界或计量失效时，停止新增与扩容。按目录实测一次大写入、小文件风暴、并行写、稀疏文件、打开后删除、日志轮换、快照和恢复。不能只靠轮询或 Pod 驱逐。验证依据见 [Docker 限制](https://docs.docker.com/engine/containers/resource_constraints/)、[cgroup v2](https://docs.kernel.org/admin-guide/cgroup-v2.html)、[gVisor](https://gvisor.dev/docs/architecture_guide/security/) 和 [Kubernetes 存储管理](https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/)。

## 6. 私人数据按所有权贯穿整个生命周期

| 数据面                                               | 隔离与授权                                                                                                                                                                                          | 清退或恢复                                                                                                    |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| 文件和版本库                                         | 私人、组织共享、系统、临时四类独立卷，私人卷移出通用 workspace 树。挂载前绑定卷身份、根句柄、owner 和 dataGeneration。通用文件、Git、检索、预览、压缩解压、导入、选择器、终端和插件均不可寻址私人根 | 运行结束清临时层和残留挂载，持久卷不随容器删除。恢复到隔离区核实所有权和版本                                  |
| 聊天、附件、索引、向量、模型、记忆、历史、审批、通知 | 分区密钥、索引前缀、缓存和游标都含组织、主体、分区及代际。查询在分页、排序和计数前过滤，离线推送默认不含内容                                                                                        | 删除写 tombstone 并驱动对象、索引和同步端清扫。阻止旧事件、旧向量和旧备份复活                                 |
| 运行及桌面衍生物                                     | 截图、帧、录屏、剪贴板、浏览器资料、下载、工具日志、结果、证据、交付副本均登记父资源和新受众。临时下载经可撤销网关                                                                                  | 关闭时销毁临时密钥、缓存、临时 URL 和内存缓冲。独立发布的交付件按目标保留规则管理                             |
| 客户端与服务                                         | 账户、Host、成员、设备与代际共同确定本地缓存域。包括 Dexie、Zustand、service worker、原生文件、向量库、keychain、插件和 mobile 离线队列                                                             | 账户切换先取消请求、订阅和后台写入，关闭本地库和旧窗口，清理内存及权限，再接入下一身份。迟到回调按 epoch 丢弃 |
| 备份和审计                                           | 分区独立信封密钥，可信 broker 按用途解封。备份密钥与日常管理分权。审计仅保留必要的主体引用、动作、决定和证据摘要                                                                                    | 恢复前重放最新撤权及删除记录，轮转 key、token 和代际，验证失效副本不可读。保留期内的备份单列到期时间          |

**同步改挂载协议。** W3 和 W5 替换 `person_mount_paths` 对 `workspaces_dir/persons/<id>` 的假设、[RunnerHostSettings](../../crates/cognia-external-agent/src/container_backend.rs) 的单卷子路径解析和 Docker 代理的卷白名单。由可信卷目录签发绑定部署、成员、分区代际、操作号、目标和读写模式的短期不透明挂载句柄。代理核对真实卷 ID、挂载策略和受众后仅挂指定不可变根，cwd 在沙箱内解析。禁通配放行私人卷、整棵共享根或任意 bind。禁执行档只允许 broker 访问本人卷，P2 开启前再验证执行挂载。

路径操作采用相对受信目录句柄、拒绝越根、符号或硬链接跨界、挂载穿越和设备节点。打开、改名、写入及解包复验对象身份，防止检查后替换。根注册做双向祖先和卷别名冲突检查。没有安全原语的平台禁用该共享路径。模板和镜像允许共享只读公开内容，不得把个人构建凭据、缓存或历史写回模板。

[PersonPartition::new](../../crates/cognia-companion/src/person_partition.rs) 的 `pb_*` 由 org 与 user 确定，重入会相同。只将其作为逻辑别名。物理目录、密钥名称、票据、WS 槽、session owner、回放、purge 标记及迁移游标都附加不可复用的 `membershipEpoch + dataGeneration`。扩展 [purge_stopped](../../crates/cognia-server/src/persons.rs) 的持久 `purging` 状态和启动续清逻辑，每步按旧代际比对并幂等清除，最后才删旧元数据。未归属帧进入隔离，禁止降成管理者可见的全局帧。任何旧任务不得按相同 `pb_*` 清除新代。

离组时立即切断访问和续票，暂停计划及转交，标记分区 quarantined。按 Q2 的已批准策略进入本人授权导出、受限保留或不可逆删除，管理员回收计算不能自行选择永久清除。到期后清真实卷、索引、对象、复制品和密钥，保存不含内容的清理回执。备份到期前标记未完全清除。重新入组签新 membership epoch 和空分区，旧数据恢复另走核验及本人明确批准，绝不按相同邮箱自动接续。

## 7. 云电脑按成员分配，协助单独授权

### 7.1 三类桌面分开处理

- **本地 Docker CUA** 继续个人专用。修改 [连接设置](../../components/settings/automation/sandbox-connections-tab.tsx)、[registry](../../crates/cognia-automation/src/cua_sandbox/registry.rs) 和 lifecycle。新连接有固定非零 CPU、内存、PID、盘和时长上限，默认关闭任意出网，个人联网需明确策略。保留回环发布、只读根和启动器限制，实际用户无额外能力。create、adopt、start、resume、reconnect 和执行前比对账户、Host、不可变容器 ID、代际、镜像摘要、启动命令、用户、资源、挂载源及读写、cap-add/drop、特权、设备、端口绑定、网络和安全选项。旧连接先只读检查，不能凭 connection ID、名称或镜像一致认领。异常实例停止接入，归属核实后由本人迁出再重建。
- **自带远程桌面** 保留 [ADR-0234](../content/docs/en/adr/0234-a-remote-desktop-is-a-provider-binding-brokered-by-the-host.md) 的目标绑定和本机或 owner 设备边界。缺少可撤销代理、独立 OS 会话和按成员凭据证明时不参与组织池。外部查看器启动后无法持续管控的路径禁用组织共享。
- **托管云电脑** 复用 [service](../../crates/cognia-automation/src/cua_sandbox/managed/service.rs)、[journal](../../crates/cognia-automation/src/cua_sandbox/managed/journal.rs)、[control](../../crates/cognia-automation/src/cua_sandbox/managed/control.rs)、[远程 session](../../crates/cognia-remote-desktop/src/session.rs)。保留原本地 owner 和服务器配置边界，在其内增加成员分配，旧 owner 不能直接映射组织成员。禁止关闭旧人类审批或把原 admin lease 发给普通成员。新增仅对指定分配、动作和期限有效的人类确认凭据，独立成员入口验证后调用窄化服务。旧个人调用仍要求原租约，多租户 delegation 继续拒绝。

**先补提供方能力。** 目前 [managed provider](../../crates/cognia-automation/src/cua_sandbox/managed/provider.rs) 未提供暂停、持久盘和实际账单接口，service 还拒绝 `auto_resume`。按 ADR-0233 增补契约和验证记录，分别证明管理冻结、受控恢复、专属盘、跨 Host 交付与实际核销。冻结必须证明 guest 停止执行，单纯关流无效，也不能暗中改成销毁。缺冻结、隔离、限额或关停证明时不得进入组织池。模板和配置级资格回执保持原 owner、Host、模板和 revision 约束，成员另取本次分配证明，不复用他人的回执。签名镜像和模板来源、原生截止与安全传输都须真实验证。

### 7.2 从报价到回收的闭环

```text
quote -> owner consent -> reserved -> provisioning -> verified -> active
                           |              |                         |
                       cancelled      uncertain               paused / draining
                                          |                         |
                                       quarantine <---- failure ----+
                                          |                         |
                                          +-- reconcile --> destroying
                                                                  |
                                              provider receipt + disk disposition
                                                                  v
                                                settled / retained private volume
```

图 3　用户断开、管理员回收、供应商返回成功和费用结清是不同事实。暂停或状态不明仍占相应额度。

1. 平台先登记供应商账号和已通过 qualification 的只读模板。成员只能选择批准档。报价绑定组织、成员、Host、账号、镜像摘要、配置代际、时长、预算和出网证明。沿用 [contracts](../../crates/cognia-automation/src/cua_sandbox/managed/contracts.rs) 的报价期限（5 分钟、价格和套餐失效时间取最早）、最长 3600 秒、空闲 600 秒和已验证 Off。延时、配置或价格变化需新报价和确认，不得靠重连绕过限时。
2. 成员首次领取时分配独立 guest、OS 身份、磁盘密钥、浏览器 profile、剪贴板域和会话。按 `org + member + desktopId + generation` 独占，供应商实例 ID 同时只能有一条有效绑定。首版每成员建议最多一台，保留本 Host 原 owner/provider 跨配置最多两台未销毁限制，再叠加供应商账号、组织与物理池上限。不得因新增成员维度把原两台上限乘以人数。
3. 交付前核验实例、启动模板、网络、磁盘、资源和临时凭据，首次握手校验真实 guest 与分配代际。旧实例、重复回调和跨 Host 错投进入隔离。桌面重建只挂本人批准的持久加密数据卷，不迁移旧 RAM、cookie、长期凭据或共享 OS 登录态。无法提供独立持久盘时明确标为临时桌面，须本人接受保存策略，有数据风险时禁止静默切换。
4. 断开时立即释放控制、停止敏感通道，计时和账单继续。暂停不承诺停止计费。恢复需同成员、最新授权和新会话，到期、撤权、回收或 Host 失联按第 3、5 节处理。回收先断所有通道和挂载，保全批准持久数据，销毁临时盘、快照、guest、路由及临时密钥。更换供应商凭据时保留原账号仅清理能力至核销结束。错误账号的 404、列表缺项或超时都不是销毁凭证。确认真实销毁、核对账单与归档回执后也只能重新分配全新 guest。
5. [handoff](../../crates/cognia-automation/src/cua_sandbox/managed/handoff.rs) 与 [acceptance](../../crates/cognia-automation/src/cua_sandbox/managed/acceptance.rs) 继续绑定交付提交、源和目标、接收者及证据摘要。跨 Host 时源端和目标端分别复核双方权限，使用一次性交付，拒绝全盘同步。跨组织默认关闭。批准、读取证据、准备删除、提交或中止删除都检查目标版本、操作者和持有关系。撤权后禁止恢复访问，未决删除交由有界清理主体幂等完成或隔离，不凭缓存删除新一代结果。

**人工交付与自动验收分开。** `managed_desktop_acceptance_start` 也调用 `delegation_deployment` 并在多租户拒绝。首发组织档不开放旧 acceptance 启动、attach、Agent checkpoint、自动完成或 journal 恢复委托。只开放经授权的人工固定版本交付、本人历史查询、撤销与清理。跨 Host 交付必须另有源和目标证明。将来如需自动验收，另设绑定本人分配、动作、运行、截止和人类确认的受限委托并重新评审，不复用旧管理入口。

[结果删除](../../lib/automation/managed-desktop-result-deletion.ts) 保留事务相位。`preparing` 回滚必须 abort，只有本地已提交删除才可恢复远端 commit。按原 Host 和操作号核实回执及 `cleanupPending`，撤源后重新取得权威任务清单。离线缺记录不能判定已删除或触发误删。

### 7.3 共享屏幕与控制

默认无观察者。本人在可信客户端确认屏幕可见范围，提醒通知、屏幕秘密和已看内容无法收回。短时只读协助可以只投指定窗口，无法可靠裁剪时只允许本人明确确认整个屏幕或改用脱敏快照。输入相当于使用可见会话的应用权限，首发只在剥离私人文件和登录态的独立协助 guest 开放，不能用禁剪贴板替代凭据隔离。

- 观看、输入、文件上传、文件下载、剪贴板写入、剪贴板读取、导出和录制分别定权，默认全关。输入还需观看权和本人在线同意。屏幕常驻可见观众、控制者、剩余时间和一键撤销。本人离线、锁屏或授权到期结束协助。接收端录屏无法技术保证，产品内录制首发关闭。
- [原生目标](../../crates/cognia-remote-desktop/src/host.rs) 另有 sandbox 和 managed 入口，现有 owner 设备检查保留。组织对 `sandbox:*` 禁止枚举、直连与接管，`managed-desktop:*` 仅凭有效成员分配经 Host 代理。对 [WS 与 relay](../../crates/cognia-companion/src/ws_remote_desktop.rs) 的 `/ws/remote-desktop/{session_id}` 和 `cognia.rfb` 从握手至发送都校验受众。帧池、编码、增量基帧和缓存按分配代际与可见范围隔离，服务端在编码前裁剪。窗口身份不确定、锁屏、缩小权限或投影改变先停流并清缓存，再重新授权。不得把整屏发给客户端裁剪。
- [控制](../../crates/cognia-remote-desktop/src/control.rs) 与 [帧](../../crates/cognia-remote-desktop/src/frames.rs) 按分配代际、控制 epoch、device、通道和序号绑定，只允许一个控制者。保留现有控制租约最多 15 秒，并取所有上游期限最小值。先核实接管资格和预期版本，再原子抢占，拒绝请求不能使原主掉线。接管以条件更新升 epoch，清理按键状态、排队输入、旧帧及剪贴板缓存，再交新票。旧连接和旧 relay 重放均拒绝。观看票不能转控制票。
- 文件传输只走受控目录，限制文件、总量、带宽、类型和解包，检查两端实时授权。验证 guest recipe 8 的各项功能，保持 [guest](../../crates/cognia-desktop-guest/src/operations.rs) 单文件 8 MiB、单控制连接读写合计 32 MiB、纯文本 1 MiB，以及 [Host](../../crates/cognia-automation/src/cua_sandbox/managed/operations.rs) 按不可变 desktop ID 跨重连、代际和重启累计 256 MiB 文件、剪贴板和 exec 传输上限。这些只约束传输，磁盘另限。剪贴板首版仅允许有界纯文本并确认方向，禁自动同步。禁用 VNC/RDP 等协议自带的旁路剪贴板、盘符、USB、音频和文件映射，无法关闭则禁用协助。会话断开销毁令牌，日志不写内容。

## 8. 客户端、运维和回退需要一起交付

### 8.1 接入点

| 责任模块                                                                                                                                         | 用户可见变化与兼容性                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `components/chat/composer/person-agent-chip.tsx`、`hooks/chat/use-person-agents.ts`、`lib/execution/run-control.ts`                              | 创建前显示身份、归属、私有或共享、预算、授权期限及执行位置。权限不足禁用并说明原因，禁止静默改 Host。停止请求和已停止分开呈现      |
| `components/devices/sections/workspace-grants-section.tsx`、`components/devices/org-models/org-usage-panel.tsx`、`lib/remote-host/org-models.ts` | 独立授权面板和用量管理界面。列出谁可看、谁可控、何时到期。管理员只能看到最小投影。暂停或回收提示账单、持久卷和未保存数据影响       |
| `components/settings/automation/managed-desktop-*.tsx`、`hooks/agent-runs/use-managed-desktop-results.ts`                                        | 个人桌面、组织分配、临时协助分别呈现。提供报价同意、保存、断开、回收、清理中、费用待确认、撤权和恢复结果                           |
| `stores/account`、移动端、CLI、Web 与 Tauri                                                                                                      | 同一账户切换屏障及拒绝码，离线不签新授权。不支持安全输入的端只读或拒绝。旧 SDK 或插件不继承新权限，禁用态同时在类型、UI 和测试固定 |

保留 Next.js 静态导出，HTTP 由现有 Rust 服务承载。Rust 逻辑下沉所属 crate，Tauri 仅组装并收窄 capabilities。模块通过现有 manifest 对外贡献，新增文案同步 en、zh-CN。优先复用现有数据库和 journal。若客户端确需新增 Dexie 表，同步 schema 版本、catalog、治理输出与重置流程，不做静默回填。外部身份、signaling 或 sync 契约若变化，先在 cognia-services 落地再按 [pin](../../integrations/cognia-services.json) 更新。冻结插件镜像不直接改。

### 8.2 可观测性和应急措施

审计记录请求 ID、组织、实际 actor、owner、设备、Host、资源引用和代际、决策原因、策略版本、授权截止、额度变化、原始请求者和停止或清理回执摘要。对授权、拒绝、读取、共享、接管、管理员动作、清理与恢复写入追加式受限审计，敏感操作无法持久记录则拒绝，安全停止保留本地持久补记。指标仅按能力、版本、provider 类型和低基数结果码汇总。禁写原始路径、屏幕、提示、文件名、密钥和 token。管理员可查管理事件，不可查看内容日志。

| 信号与触发                                       | 处理人及立即动作                                                                  | 恢复前证据                             |
| ------------------------------------------------ | --------------------------------------------------------------------------------- | -------------------------------------- |
| 任何未授权内容、错误 owner、过期控制或旧代际成功 | 安全值班关闭受影响能力，撤票断流、隔离资源、保留脱敏回执并评估密钥轮换与通知      | 确定范围，复测对应负例，安全负责人放行 |
| 身份服务失联、变更流有缺口、监护失效             | Host 值班禁新增，按截止冻结，检查未确认运行                                       | 全量重同步、对账、代际更新及监护实测   |
| 实际限制缺失、池超配或触及保留水位               | 平台值班拒绝扩容并保护清理和交互容量，禁止自动删除私人资料                        | 硬限制重新实测，账实相符，余量恢复     |
| 销毁失败、超期、账单不符、孤儿对象               | 云桌面值班隔离该分配，停止重复创建与错误退款，按账号对账，必要时关闭整个 provider | 唯一销毁证明、磁盘去向与费用核销       |
| 共享延迟或排队饥饿                               | 容量值班比较冷启动和稳定态，收紧后台配额，按池缩小灰度                            | 同负载重测，B 的交互指标恢复           |

### 8.3 存量迁移、灰度和回退

1. 先禁组织新增执行、共享和桌面分配。按 [ADR-0266](../content/docs/en/adr/0266-a-single-host-release-is-one-signed-stack-with-its-recovery-point.md) 记录版本、密钥引用、绑定、卷、容器、供应商对象和恢复点。核实旧实例仍在计费和运行的范围，不触发自动清理。对未知部署、共享卷、旧桌面和重复归属建立隔离清单。
2. 先扩展数据库和版本化 journal，部署能识别新写入的读取器和最低版本检查，禁旧写入。迁移器 dry-run 输出对象数、字节、归属证明和冲突。先停止旧写者并验证独占代际，再一致性备份，在隔离环境恢复抽验。仅按已验证 owner 分卷复制、验清单摘要、权限、密钥和索引，逐对象可重入。混用或归属不明保留原件、人工核验，禁止按目录名或最后登录人认领。
3. 存量共享运行先排空或安全终止。保留 [Host 启动清算](../../crates/cognia-server/src/main.rs) 的 `host_restarted`，组织档默认关闭 `resumeAfterRestart`，拒绝旧策略绕过。重试需要重新获权、预算与幂等核对，不重放无法确认结果的工具副作用，也不恢复协助输入或桌面授权。只对有确定发起人的私人历史建立归属。原明确发布的共享内容维持原受众上限，停用含糊的控制权和旧票据。旧云桌面需本人确认身份、保存、核销、销毁后新领，不得原地改 owner。旧本地 CUA 走第 7 节。切换新根前核对旧路径、代理、备份及索引均不可再指向私人卷。
4. 按组织和 Host 灰度，顺序为合成测试域、内部试点、单组织双 Host、受控扩面。先影子比较权限与额度差异，不放宽既有拒绝。分开控制组织数据、模型、执行、桌面、协助输入、文件和剪贴板开关。每次进入下一档前满足第 10 节门槛，经过一次完整的创建、撤权、宕机、回收与账单对账周期。
5. 回退先关能力和续票、断流、冻结写入，再对账和保留新数据。只回到理解当前数据代际且仍执行隔离策略的版本。切换前可恢复校验过的只读备份，切换后有新写入时走前向修复或隔离恢复并合并经验证的增量。禁止自动降级到旧共享根、旧授权、单用户模式或丢弃新数据。物理删除和密钥销毁无回滚，须独立批准、期限到达、保留检查及凭证齐全。

## 9. 逐项验收，以真实负例决定是否开放

固定 A、B 为同组织成员且同属一个项目，C 为另一组织，另设组织管理员 M、非资源所有者的组织 Owner、受限设备 D、服务主体 S、两台 Host 和同一供应商测试账号的两个配置。使用独立合成标记、受限测试租户和预算。每项均需成功对照和拒绝对照，检查响应、事件、实际资源、账本和审计，拒绝时不得留下非预期副作用。以下均为**实施后的验收要求**。

| ID  | 操作与判定                                                                                                                                                                       | 必留证据                                   |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| A01 | 渲染个人、组织禁执行、组织执行档，逐个缺失模式、组织凭据、OIDC、根和基线。实际进程与预期一致，禁执行仍拒绝 RPC 和后台启动                                                        | 清单、进程探针、拒绝码                     |
| A02 | 同 daemon 并发启动同名和不同名部署，复制旧数据、重启旧 Host 和执行孤儿清理。冲突在挂载前失败，互不删除                                                                           | 卷身份、锁代际和启动顺序                   |
| A03 | 正常 server 可调用受限代理，非控制服务无 socket，代理拒绝错误部署、挂载和权限，压力下不耗尽控制面                                                                                | 拓扑、拒绝审计、实效限制                   |
| A04 | base、T2、runtime 和 production 的支持组合注入七项非默认值及空值、越界值，核对进程解析、内核和挂载                                                                               | 配置三方比较                               |
| A05 | A/B 并发启动 brain，合成环境和文件密钥标记不出现在子进程、日志或兄弟目录，IPC 旧代际失效                                                                                         | 脱敏环境键集合、UID、FD、挂载和 cgroup     |
| A06 | 在缓存有效期内、排队后、镜像准备后和真正启动前撤权。直接调用、重试、发消息、终止、授权和凭据均拒绝，系统清理可用                                                                 | 查询、版本与副作用时间线                   |
| A07 | 运行时离组、设备撤销、流缺号、网络分区、Host 卡死或休眠恢复。测最后授权至断流和冻结的最大时长，过期后无输出、输入和续签。重入旧票拒绝                                            | 独立时钟、监护与 worker 回执、未决清单     |
| A08 | A 植入标记，B/M/C/D 从原始文件、别名、Git、预览、历史、附件、通知、模型、索引、缓存、备份恢复和事件重放均不可见。账户切换无残留，获授仅见指定项                                  | 全入口矩阵、删除与恢复证明                 |
| A09 | 在最终进程核对 UID、GID、能力、根、可写点、镜像、网络、seccomp 和路由。弱化后拒开，实际文件可由清理服务回收                                                                      | 每种执行器实测报告                         |
| A10 | 单次超额、并发写、inode 耗尽、快照、日志和低水位，超额写入现场被拒，B 正常保存，清理和受控导出仍可用                                                                             | 配额、实际占用和保留空间                   |
| A11 | A 多设备在双 Host 并发申请、派生、取消、重试和超额，B 持续交互。边界内成功，超一单位拒绝，实际 CPU、内存、PID、I/O、网络和费用均受限                                             | 限值、队列延迟、用量与核销                 |
| A12 | 本地 CUA 创建、复用、恢复时改变挂载、用户、能力、发布地址、限额或归属，必须拒接并隔离。所有 20 个 local 命令从组织远端不可用                                                     | 实例配置差异和 RPC 拒绝                    |
| A13 | 实际集群验证无执行档无建 Pod 权，执行档只能用准入模板。实测 CNI、DNS、元数据、跨 namespace、存储、PID 和服务账号边界                                                             | RBAC、准入结果与真实连通矩阵               |
| A14 | 仅远程 VM 可用、本地 runsc 不可用、证明过期、网络漂移或磁盘无硬限。进程可健康但对应按钮和底层动作均拒绝                                                                          | manifest、实测路径和原因码                 |
| A15 | 同项目 B 不能向 A 私人运行输入或停止。分别授权投影、协作输入、停止、批准和导出，验证无隐含扩权。责任人离组后 S 暂停，移交需复批                                                  | 请求者、操作者、账单与版本                 |
| A16 | A/B 双桌面同时活跃，profile、屏幕和剪贴板标记不串。M 只能管额度、暂停和回收。观众无输入，单控争抢、断连、过期、双向传输、交付和重领全部验证                                      | 分配记录、通道状态、费用与清理凭证         |
| A17 | A17a 修正 transport fixture 后原 15 项全部执行且通过。A17b 补删除准备到提交间切换 Host、撤权、重复确认、崩溃恢复及证据读取负例                                                   | Jest 明细及真实结果删除回执                |
| A18 | A18a 对账本、故障重放和迁移，A18b 对真实供应商的创建、交付、销毁和回款，逐边界模拟断电、迟到或重复回执、恢复旧备份、双主和部分迁移。零重复计费、错误释放和跨代写入，账实最终一致 | 故障时序、对账差异归零或隔离记录、回退演练 |

### 复查后增加的必测分支

这些分支纳入对应验收 ID。每次执行记录版本、环境、起止时间和脱敏证据，不能用静态审阅关闭真机门槛。

| 对应 ID            | 补充场景与期望结果                                                                                                                                                                                    |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A01、A06、A07      | 错误 Host、通配凭据、机器人冒充内部 service 均拒绝。在准备后阻断通知并先提交撤权，许可消费失败。即使 45 秒静默检测未触发也要按更短授权期冻结                                                          |
| A03、A04、A09、A13 | 渲染更新叠加层，两个代理互不可用。整卷挂载、跨成员及过期句柄被拒。执行 Pod 无需读控制 Pod 或 Secret 即能按指定运行时启动，错误配置不能降级                                                            |
| A08、A15           | Owner 和 Admin 带旧设备权限、旧租约直接调用 HTTP、RPC 不能读私人内容、改凭据或启动重试。房间角色与旧 break-glass ID 不得读投影。离组后同主体立即重入，旧清理、旧备份和旧 Host 延迟写入都不能影响新代  |
| A08、A14           | A/B 同项目、同名 profile 和 session 并行运行 Agent 与真实 Chromium。隔离 WS、观看、接管、媒体、下载、profile 删除和 kill-all。轮换凭据及重启后不能命中旧端点                                          |
| A11                | A 同时用真人和派生流量压满双 Host，B 仍可交互。只剩一次模型调用预算时两机竞争仅一次成功，覆盖续轮、重试、周期切换、崩溃和重入。核对不同币种及清理尾款                                                 |
| A12、A16           | 旧原生 sandbox 直达被拒。A 全屏与 B 单窗口同时观看，收窄、锁屏和重连无整屏残留。非法抢占不影响原控制者。模拟暂停时 guest 无执行，重连不能重置累计传输额度。人工交付成功，自动验收委托被拒且重启不复活 |
| A17、A18           | 删除准备态仅 abort，已提交态才恢复 commit，换 Host 时按原来源核实。密钥轮换到另一云账号的 404 不得释放额度。迁移后模拟更新失败，禁止自动回退到不认识新隔离代际的镜像                                  |

### 实施验证命令与范围

- 先复现 `pnpm test -- --runInBand --runTestsByPath lib/automation/managed-desktop-result-deletion.test.ts`。修复测试时保留真实 transport 导出或补齐具备注册及注销语义的监听，避免屏蔽账户切换，保留原断言。分模块补 colocated Jest 和 Rust 测试，按 `cargo test -p <crate>` 覆盖受影响 crate 和适用 feature。`pnpm --dir services/workspace-runtime test` 覆盖实际 Chromium。
- 更新协议后运行 `pnpm companion-api:gen`、`pnpm companion-api:check`、`pnpm audit:host-parity`、`pnpm audit:agent-host-image`、`pnpm audit:managed-desktop-release`。对所有受影响命令逐个测试 owner、他人、服务、受限设备和旧版本，含直接调用及事件流。
- 代码阶段需 `pnpm typecheck`、`pnpm lint`、`pnpm build`、`pnpm audit:colocated-tests`、`pnpm audit:modules`、`pnpm audit:rust-architecture`、`pnpm lint:static-export`、`pnpm i18n:build`、`pnpm i18n:build:check`、`pnpm lint:i18n`。若涉及 sidecar 再跑其测试、类型和架构检查。用户可见变更附 changeset。
- 扩展 [Compose CI](../../.github/workflows/compose-e2e.yml)、[smoke](../../scripts/smoke/compose-smoke.mjs) 与 [双 Host CI](../../.github/workflows/dual-host.yml)。执行 `pnpm compose:smoke:runtime-environment:test`、`pnpm test:e2e:web-headless`、`pnpm test:e2e:dual-host:web-headless`。保留禁执行夹具，另加开启执行的合规测试域，覆盖 Web、Tauri、Capacitor、CLI、断网和旧端。需要真实 Docker、Kubernetes、OIDC、云供应商账单和销毁凭证的任务单独设发布门槛，跳过不算成功。
- 扩展 [host-fairness](../../protocol/load/scenarios/host-fairness.json) 和 [容量工具](../../scripts/load/host-capacity/)，用 `pnpm scripts:test:load` 检查工具后执行独立开放到达率负载。固定版本和硬件，对比 B 无争用与 A 饱和时的 p95、失败率、首次交互和排队时间，报告样本量、冷暖启动、取消、超时和丢弃。现有 ADR-0259 观测基线不自动变成新发布门槛。

**证据边界**　原审查中部署模式 Rust 3 项通过，workspace-runtime 315 项通过，Compose 31 项通过、1 项因 Caddy 缺失跳过，Jest 392 项通过、15 项失败。2026-12-18 本方案复跑删除套件，仍为 15/15 初始化失败，错误为 `TypeError: (0 , _transportrouting.onBeforeRemoteTransportChange) is not a function`，见 [监听使用点](../../lib/automation/background-window.ts)。不能推断产品删除一定失败。原审查 Docker context 不可达，未验证线上实例、真实资源争用、多用户 OIDC、云或集群。本方案不声称 A01–A18 已通过。

## 10. 以独立工作包实施，按能力逐级放行

每个工作包指定一个牵头角色。日期仅是拟议评审检查点，便于排期，没有承诺交付日期。安全故障始终先关入口和续票，保留审计、清理与对账。风险优先级按可能影响的边界划分，不据此估计线上发生率。

| 工作包 | 可交付项                                                          | 依赖              | 负责人           | 验收            | 失败时回退                         | 检查点     |
| ------ | ----------------------------------------------------------------- | ----------------- | ---------------- | --------------- | ---------------------------------- | ---------- |
| W0     | 恢复删除测试，冻结命令及部署基线，定义策略 ADR 和危险组合禁用清单 | 无                | 质量负责人       | A17a            | 保持组织结果删除与桌面禁用         | 2026-12-22 |
| W1     | 部署档、所有权登记、代理、配置、Kubernetes 最小权限和真实探针     | W0 基线           | 部署负责人       | A01–A04、A13    | 停止新部署，恢复已验证隔离档       | 2026-12-29 |
| W2     | 身份与逐动作契约、版本、授权流、监护、私人运行和服务主体          | W0 基线           | 授权负责人       | A06、A07、A15   | 撤票关执行与共享，只允安全清理     | 2026-12-29 |
| W3     | brain 分权、私有卷与密钥、数据全链路、离组和恢复                  | W1、W2            | 数据负责人       | A05、A08        | 冻结迁移，隔离冲突卷，保留恢复点   | 2027-01-08 |
| W4     | 跨 Host 账本、硬配额、限流、预算、收据及对账                      | W1、W2            | 容量负责人       | A10、A11、A18a  | 拒绝新预留，既有占额不清零         | 2027-01-08 |
| W5     | 非 root、模板、网络、执行器监护、runtime 分区及能力证明           | W3、W4            | 沙箱负责人       | A09、A14        | 禁对应 provider，禁止回退本机      | 2027-01-15 |
| W6     | 本地 CUA 默认值、归属与复用修复，封堵远端透传                     | W0 基线           | 本地自动化负责人 | A12             | 禁止接管旧实例，保留手动救援       | 2026-12-29 |
| W7     | 成员桌面分配、报价、单控和传输授权、交付、结果与销毁              | W0、W2–W6         | 云桌面负责人     | A16、A17b、A18b | 先关协助再关分配，逐实例清理和核账 | 2027-01-22 |
| W8     | 各阶段客户端权限、费用、回收体验，跨端矩阵、迁移演练、告警和发布  | 随 W1–W7 分档集成 | 发布负责人       | A01–A18         | 按第 8 节关功能，隔离恢复          | 2027-01-29 |

A17a 是 W0 的原测试基线，A17b 由 W7 完成真实结果处置。A18a 由 W4 验证账本和迁移机制，A18b 由 W7 验证真实云端资源及费用。W8 按版本复跑集成场景。W1–W6 先交付各自边界的检查，后续功能在对应运行档启用前复验，禁止把早期局部通过当作完整验收。

各阶段累积前序条件。P0 的禁用措施立即执行，不等测试修复。P1 前落实 Q1、Q2 和模型及存储预算。P2 前落实 Q3 任务容量，P3 前落实桌面预算和账单上界，P4 前落实协助时限。无对应实测证据的部署组合继续关闭。

| 发布顺序    | 进入和退出条件                                                                                | 最高可用能力                                 |
| ----------- | --------------------------------------------------------------------------------------------- | -------------------------------------------- |
| P0 立即止损 | 完成 W0 基线，盘点现存实例与风险，禁不安全组合，保留旧安全个人路径                            | 单人独占、受控离线交付                       |
| P1 组织数据 | W1–W4 的身份、存储、进程、配额和 W8 对应端验收通过，迁移和切回演练成功                        | 私人数据及获准的无工具模型对话               |
| P2 私人任务 | W5、W6 和 W8 对应端通过，真实双 Host 撤权及资源争用通过                                       | 私人任务、明确发布的产物。共享执行入口仍关   |
| P3 专属桌面 | W0 删除套件和 W7 本人生命周期、W8 桌面验收通过，取得真实账单、磁盘及回收凭证                  | 成员独立云电脑，远程协助仍关                 |
| P4 按需共享 | W7、W8 全量通过。依次启用安全投影、只读观看、独立协作运行、隔离协助输入、定向传输，各自可关闭 | 仅已验收动作可授予，未验证 provider 维持关闭 |

## 11. 评审决定和来源

用户已确定两项原则，独立私人空间优先，管理权和查看权分离。以下数值均为建议，未批准前以不开对应能力或保留数据为安全默认。

| 决策              | 选项及建议                                                                                                                                                                           | 验证与责任                                                  |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------- |
| Q1 撤权期限       | 建议运行授权 30 秒、每 10 秒续期，协助会话总长最多 15 分钟且受更短运行授权限制。更短可降低失联暴露，需评估控制面负载。禁止无限宽限                                                   | 授权负责人在 A07 测极端延迟和隔离时间，达不到就禁该执行路径 |
| Q2 数据保留       | 建议离组立即封存、30 天内独立处理恢复申请，到期按已批准组织保留政策清退。也可采用更短保存期。备份与审计另定期限，未确认前禁止自动永久删除                                            | 数据负责人在 A08、A18 提供处置清单、例外冻结和恢复演练      |
| Q3 资源和交互目标 | 建议先每人 1 台桌面、最多 2 个后台任务，受原上限和更小预算约束。B 在预留内的 p95 排队时间建议不超过无争用基线的两倍或 2 秒中的较大值，连续 30 分钟无饥饿。也可按更严格实测档下调并发 | 容量负责人按 A11 记录目标机型、负载曲线和成本，再批准上线档 |

### 评审记录

| 日期       | 评审方                  | 结论与处理                                                                                                            |
| ---------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------- |
| 2026-12-18 | 需求方                  | 已确定同组织独立桌面与私人任务优先、按需共享，管理额度、暂停和回收与内容授权分开                                      |
| 2026-12-18 | 方案主审                | 14 条技术项、2 项策略和 1 项测试缺口全部映射，运行时验收仍待实施                                                      |
| 2026-12-18 | 授权复查 subagent       | 核实旧角色、共享会话紧急读取、服务身份、撤权竞态与重复入组。修订第 3、6、8 节和 A01、A06–A08、A15                     |
| 2026-12-18 | 部署与资源复查 subagent | 核实自动回滚、Docker 挂载、Pod 继承、端点缓存、公平排队、模型及云核销。修订第 4–6、8–10 节，拆分 A17 与 A18 先后门槛  |
| 2026-12-18 | 云电脑复查 subagent     | 核实原生入口、投影缓存、workspace-runtime、委托与实际 provider 能力。修订第 4、5、7、9 节，保留传输限额和结果删除事务 |

2026-12-18 三个领域的 subagent 在主审核对源码并修订后分别完成第二轮只读复核，确认原意见已纳入方案及验收条件，未发现新的设计阻断项。复核范围限于设计和仓库证据，未批准上线或替代实际环境验证。

### 下一步

- [ ] 质量负责人于 2026-12-22 提交 W0 基线和 T01 修复验证，保护原删除与撤销断言。
- [ ] 授权负责人于 2026-12-22 提交 Q1 和成员动作契约评审，实施时按仓库下一可用编号记录双语 ADR。
- [ ] 数据负责人于 2026-12-29 提交 Q2、既有卷清单和不可逆操作审批流程。
- [ ] 容量负责人于 2026-12-29 提交 Q3 预算参数、硬限制能力清单和测试账号边界。

### 来源

证据按章节链接到对应实现。当前审查台账保留在[验证记录](../evidence/2026-12-18-multi-user-host-and-cloud-desktop-isolation.md)。运行归属沿用 [ADR-0243](../content/docs/en/adr/0243-a-run-acts-for-someone-and-says-who.md)，provider 接口沿用 [ADR-0221](../content/docs/en/adr/0221-a-remote-sandbox-is-a-provider-behind-the-same-seam.md)，桌面交付沿用 [ADR-0233](../content/docs/en/adr/0233-a-managed-desktop-accepts-a-delivered-commit.md)。对象级默认拒绝和逐次检查参考 [OWASP 授权指南](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html)。外部技术资料用于确定设计边界，实际部署仍以 A01–A18 为准。
