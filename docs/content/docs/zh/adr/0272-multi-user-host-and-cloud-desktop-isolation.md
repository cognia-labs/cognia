---
title: "0272 — 组织多租户常驻 Host 严格隔离成员任务、配额与专属云电脑"
description: "同组织成员可共用常驻 Host 调度与策略，但每名成员的私人任务、文件、Brain 进程、凭据与专属云电脑默认完全私有。组织管理员默认仅管额度、暂停与计算回收，无隐式内容读取权。所有敏感动作均经版本化实时撤权裁决、30 秒有界授权租期与真实 OS/cgroup/文件系统/供应商边界强制执行，并仅在确认销毁后释放占额。"
---

# ADR 0272 — 组织多租户常驻 Host 严格隔离成员任务、配额与专属云电脑

**状态：** 已接受，正在实施（W0–W8）
**日期：** 2026-12-18

**关联：**
- [ADR-0149](./0149-a-person-is-not-a-device)：成员身份与配对设备分离。
- [ADR-0198](./0198-a-runs-capabilities-are-granted-not-patched)：单次运行能力授权与只收窄上限。
- [ADR-0224](./0224-a-personal-host-follows-its-owner)：保留个人单用户 Host 体验，禁止在线切换为团队共享。
- [ADR-0233](./0233-a-managed-desktop-accepts-a-delivered-commit) 与 [ADR-0234](./0234-a-remote-desktop-is-a-provider-binding-brokered-by-the-host)：托管云桌面交付与远程桌面代理。
- [ADR-0241](./0241-a-shared-run-streams-to-its-members)：共享运行安全事件投影。
- [ADR-0243](./0243-a-run-acts-for-someone-and-says-who)：运行归属与请求者/操作者分离。
- [ADR-0244](./0244-a-remote-run-has-stopped-only-when-its-worker-says-so)：Worker 确认停止回执。
- [ADR-0253](./0253-a-members-standing-reaches-the-host-and-every-partition-effect-answers-to-it)：成员 standing 实时变更流。
- [ADR-0269](./0269-a-sandbox-start-holds-a-capacity-lease-before-anything-is-prepared)：先租后启容量账本与交互车道保护。

**方案与证据：** `docs/plans/2026-12-18-multi-user-host-and-cloud-desktop-isolation.md`、`docs/evidence/2026-12-18-multi-user-host-and-cloud-desktop-isolation.md`。

## 背景

2026-12-18 的全链路隔离审查（`F01–F14`、`S01–S02`、`T01`）指出部署清单、Docker 代理暴露面、Kubernetes 权限与网络策略、Brain 父环境继承、物理分卷、粗粒度组织管理员权限、standing 缓存延迟、跨 Host 四维配额、非 root 沙箱、按成员隔离 `workspace-runtime`、本地 Docker CUA 默认限额以及云桌面成员分配与协助控制存在系统性缺口。

## 决策

1. **私人默认、按需显式共享。** 每名组织成员拥有独立私人分区、私人运行与专属云桌面 Guest。跨人协作必须通过显式固定版本发布或绑定资源代际、收件人确认的短期可撤销授权进行。
2. **治理权与内容权彻底分离。** 组织 `owner`/`admin` 仅拥有类型化治理动作（`quota.read`、`quota.write`、`compute.pause`、`compute.reclaim`）和随机资源引用最小投影；查看成员私人内容须由所有者显式授权，移除管理员破窗读私路径。
3. **部署与执行边界可实证。** 组织部署强制显式声明 `COGNIA_DEPLOYMENT_MODE=multi-tenant` 且默认 `COGNIA_EXECUTION=disabled`，必须通过 F14 五路径实效证明（`processReady`、`personalExecution`、`workspaceExecution`、`memberDesktop`、`assistance`）方可放行。Docker 代理收口到控制面 Unix socket；Kubernetes 拆分控制与执行双命名空间；组织档默认停用 `host-updates` 并校验最低隔离版本。2026-12-30 修订（[ADR-0284](./0284-a-version-check-names-the-failure-it-prevents)）：下限是第一个具备租户隔离的正式版，它的版本号确定之前取 `0.1.0`，不再是没有任何发布达到过的 `v0.20.0`。只有部署 Agent 定义它，`COGNIA_HOST_UPDATES_MIN_ISOLATION_VERSION` 只能调高、不能调低。版本按 SemVer 排序，所以 `0.1.0-beta.1` 低于 `0.1.0`；无法识别的版本一律拒绝。
4. **已拍板运行默认参数（Q1–Q3）：**
   - **Q1（撤权与离线期限）：** 运行授权上限 `30s`、每 `10s` 续期、协助会话总长上限 `15m`（并取上游剩余寿命最小值）；敏感操作在 `collab` 事务内串行校验版本与消费一次性许可。
   - **Q2（离组数据保留）：** 离组立即标记 `quarantined` 封存，保留期 `30 天`（到期并经确认前禁止自动永久删除）；重新入组强制签发新 `membershipEpoch + dataGeneration`。
   - **Q3（首发容量与交互目标）：** 首发每人最多 `1` 台专属云桌面与 `2` 个并发后台任务；交互车道按 `used + reserved + r <= limit - protected` 保护，p95 排队目标 `<= max(2 * 基线, 2s)`。
5. **桌面四组 90 条协议命令由 CI 策略门禁冻结。** `managed_desktop_*`（56）、`remote_desktop_*`（11）、`cua_sandbox_*`（20）与 `environment_task_shell_*`（3）均在 `protocol/multi-user-desktop-command-policy.json` 明确标注多租户处置。
6. **按 `P0 -> P4` 五档与 `W0–W8` 工作包逐级放行。** 立即封堵危险组合（`P0`），依次验证并开放组织数据（`P1`）、私人任务（`P2`）、专属云桌面（`P3`）与按需共享协助（`P4`）。

> 2026-12-23 由 [ADR-0276](./0276-a-member-desktop-runs-on-the-organizations-own-host-first) 修订：成员桌面的第一个提供方是组织 Host 自身，并以用量凭证结清。

> 2026-12-30 修订：`personalExecution` 和 `workspaceExecution` 的一份证明只覆盖一个镜像与一个 Agent 运行时包的组合。同一条路径可以有多份证明，每份一个文件。Host 每次回答都重新读取，并在镜像目录里列出项目运行可用的组合。

## 影响

- 个人单用户 Host（`ADR-0224`）保持既有本地体验不受破坏。
- 多租户组织 Host 遇到缺失变量、卷归属冲突、运行时漂移或供应商缺少冻结/销毁回执时默认拒绝启动或停新，绝不静默降级至宿主机进程或单用户路径。
