---
title: "0266 — 单机版本是一组签名的组件栈，切换时带上恢复点"
description: "Compose 主机的自更新不再只替换 cognia-server。签名目录把主机版本列为一组组件栈：按索引摘要列出服务器、runner、workspace runtime、agent bundle 与 docker proxy 镜像，以及数据 schema 的变化和能否回退。部署代理在写入暂停下先建立恢复点，再把整组栈作为一个单元切换，并把两者记入更新结果；不可回退的版本回滚时同时恢复该恢复点与旧栈，绝不只换回镜像。"
---

# ADR 0266 — 单机版本是一组签名的组件栈，切换时带上恢复点

**状态：** 提议中
**日期：** 2026-12-04

**相关：**

- [ADR-0224](./0224-an-always-on-host-is-a-peer-the-user-brings)：A10，在主机上校验的单一发布单元。本 ADR 把该单元从服务器与大脑扩大到主机运行的整组组件。
- [ADR-0265](./0265-the-update-agent-reaches-docker-through-a-scoped-proxy-and-admits-images-by-provenance)：更新代理的 Docker 访问与来源校验，适用于组件栈中的每个镜像。
- [ADR-0183](./0183-the-agent-is-brought-to-the-image)：agent bundle 及其保留的旧 bundle。

**依据：** `docs/evidence/2026-12-02-container-install-update-gap-audit.md` 中的审计项 F08。代码事实核对于 `dev` 的 `a1f6f7e679`。

## 背景

Compose 主机运行多个 Cognia 镜像，它们各自配置：`deploy/compose/docker-compose.yml` 中的 `COGNIA_SERVER_IMAGE` 以及 web、signaling、share 镜像；`docker-compose.t2.yml` 中的 `COGNIA_RUNNER_IMAGE`、`COGNIA_WORKSPACE_RUNTIME_IMAGE`、`COGNIA_AGENT_BUNDLE_IMAGE` 与 `COGNIA_DOCKER_PROXY_IMAGE`；`compose.host-updates.yaml` 中的 `COGNIA_DEPLOY_AGENT_IMAGE`。自更新只替换其中一个：

- 签名目录把 Compose 版本列为 `HostArtifact::Image { repository, digest }`，只有服务器镜像（`crates/cognia-update-catalog/src/host_release.rs`）。
- 代理的记录 `PendingSwap`（`crates/cognia-deploy-agent/src/host_updates/state.rs`）只保存之前的服务器镜像和 env 行。`UpdateOutcome`（`crates/cognia-host-service/src/install_home.rs`）没有恢复点，也没有数据 schema 的信息。
- 两种更新器在切换前都不做备份。`crates/cognia-companion/src/backup.rs` 能在写入暂停下写出加密且经过校验的归档，但没有任何更新路径调用它。
- 回滚可能因数据失败。大脑会拒绝由更新 schema 写入的持久化快照（`cli/src/db/bootstrap.ts`，“written by a newer build”），而且不存在向下迁移。所以新版本一旦改变了 schema，换回旧镜像就不再是回滚，而 ADR-0224 A10 的试运行默认它是。

Ops Controller 路径已经具备大部分能力：`AgentRelease`（`crates/cognia-deployment/src/agent_protocol.rs`）列出服务器、runner、workspace runtime 与 agent bundle 镜像及配置版本，拒绝标签（`has_immutable_images`），控制器在恢复前建立恢复点（`crates/cognia-deploy-agent/src/driver.rs`）。单机路径一项都没有。

## 决定

### 1. 目录列出主机组件栈

对 `oci-*` 目标，`host-server` 条目不再只带一个镜像，而是带一组组件栈：

```json
{
  "stack": {
    "server": "ghcr.io/cognia-labs/cognia-server@sha256:…",
    "runner": "ghcr.io/cognia-labs/cognia-runner@sha256:…",
    "workspaceRuntime": "ghcr.io/cognia-labs/cognia-workspace-runtime@sha256:…",
    "agentBundle": "ghcr.io/cognia-labs/cognia-agent-bundle@sha256:…",
    "dockerProxy": "ghcr.io/cognia-labs/cognia-docker-proxy@sha256:…",
    "deployAgent": "ghcr.io/cognia-labs/cognia-deploy-agent@sha256:…"
  },
  "dataSchema": { "from": 219, "to": 221, "reversible": false }
}
```

每个镜像都是索引摘要，并遵守 ADR-0265 的来源规则。`dataSchema` 记录该版本读写的持久化 schema，以及上一版本能否打开本版本写入的数据。发布脚本根据两个提交的 schema 常量计算它，没有给出该字段的版本拒绝签名。字段与 `AgentRelease` 一一对应，控制器与单机读取同一形状。signaling、share 与 web 不在组件栈中：它们是有独立发布线（`cognia-services`）和独立固定的服务。

### 2. 准备阶段拉取整组栈；激活阶段先建恢复点再切换

`prepare`（协议 2）检查并拉取栈中每个镜像。`activate` 在服务器的写入暂停下进行：

1. 服务器用协调备份（`backup.rs`）把恢复点写到主机的备份位置，并报告其 id 与摘要。
2. 代理把离开的栈、进入的栈和恢复点记入 `PendingSwap` 并保存。
3. 在 `.env` 中固定栈的每一行，先重建 docker proxy，再重建服务器。runner、workspace runtime 与 bundle 是服务器启动的镜像，固定并拉取它们就是它们的切换。
4. 试运行照旧证明服务器，同时用新 bundle 和 runner 启动一个沙箱探测容器。沙箱起不来的组件栈不提交。

部署代理自身的镜像在提交后最后切换：由新代理镜像的一次性容器重建 `host-updates` 服务。代理绝不在切换中途替换自己。

### 3. 回滚依据 schema

- `reversible: true`：照旧固定并重建旧栈，数据保留。
- `reversible: false`：固定旧栈，并在旧服务器启动前恢复恢复点，作为同一次回滚。无法恢复该点的回滚记为 `rollback-failed` 并持续重试，这是 F02 的规则已经要求的。
- 不可回退且没有恢复点的版本（备份失败或未配置备份位置）不会自动激活。**主机更新** 会说明原因，**立即更新** 会请主人确认接受这次单向更新。

`UpdateOutcome` 记录两组栈、恢复点 id 和 `reversible`，这样 **主机更新** 可以说“已退回 1.4.0，并恢复了 14:02 的数据”，而不只是“已回滚”。

## 影响

- 写入暂停时间会增加备份所需的时间。须在真实规模的数据目录上实测；如果太长，在存储支持时改用卷快照作为恢复点。
- 目录签名需要一个版本全部镜像的摘要，即只有当同一提交的六个镜像都构建完成时才能发版。
- 使用组件栈之外镜像的主机（如自定义 runner）会保留它们。若操作者手工把某一栈行固定为与上一版本不同的值，代理拒绝切换该行并说明是哪一行。

## 备选方案

- **继续只更新服务器，其余写成手动步骤。** 这正是现状，也是审计发现的问题。
- **为每次 schema 变化编写向下迁移。** 这样每个版本都可回退，但迁移工作量翻倍，且很少被实际执行。恢复点在每次不可回退的更新时都会被用到。
- **用卷快照代替协调备份。** 在支持的环境（LVM、ZFS、云盘）更快，但普通文件系统上的 Compose 没有。保留为第 2 节第 1 步的优化。

## 待定问题

1. 未配置对象存储时，单机把恢复点放在哪里：同一磁盘（快，但不是灾备副本），或不保存，从而拒绝不可回退的更新。
2. 保留的 agent bundle（`COGNIA_AGENT_BUNDLE_RETAINED_IMAGES`）是否像控制器的历史那样自动跟随组件栈（上一 bundle 变为保留）。
