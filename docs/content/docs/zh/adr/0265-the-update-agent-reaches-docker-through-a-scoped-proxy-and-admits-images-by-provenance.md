---
title: "0265 — 更新代理经受限代理访问 Docker，并按构建来源准入镜像"
description: "Compose 的 host-updates 代理不再直接持有 Docker 套接字，而是经 cognia-docker-proxy 的 Compose 项目策略访问 Docker，只放行一次更新确实需要的调用。拉取版本前，代理读取 BuildKit 附在签名目录所固定的镜像索引上的 SLSA 来源证明，不是由 Cognia 发布工作流从该版本提交构建的镜像一律拒绝。漏洞准入在发布时决定并签入目录，不在主机上扫描。"
---

# ADR 0265 — 更新代理经受限代理访问 Docker，并按构建来源准入镜像

**状态：** 已接受
**日期：** 2026-12-04

**相关：**

- [ADR-0224](./0224-an-always-on-host-is-a-peer-the-user-brings)：A10（Compose 主机从旁自更新），以及“host 只经 Cognia 自有、会检查请求体的 API 代理访问 Docker”。本 ADR 把这条规则也用于更新代理。
- [ADR-0183](./0183-the-agent-is-brought-to-the-image)：agent bundle 与沙箱池，目前由 `cognia-docker-proxy` 守护。本 ADR 为该代理增加第二种角色。

**依据：** `docs/evidence/2026-12-02-container-install-update-gap-audit.md` 中的审计项 F10。代码事实核对于 `dev` 的 `a1f6f7e679`。

## 背景

`deploy/compose/compose.host-updates.yaml` 中的 `host-updates` 服务以读写方式挂载 `/var/run/docker.sock`，以 root 运行并保留 `CHOWN` 与 `DAC_OVERRIDE`。借此代理能做 Docker 守护进程能做的一切，而一次更新只需要少数调用。`crates/cognia-deploy-agent/src/host_updates/docker.rs` 中的 `DockerCli` 运行：

| 命令 | 需要的 Engine API |
| --- | --- |
| `docker ps -a --filter label=com.docker.compose.project=… --filter label=com.docker.compose.service=…` | `GET /containers/json` |
| `docker inspect <id>`、`docker image inspect <id>` | `GET /containers/{id}/json`、`GET /images/{id}/json` |
| `docker compose … config --format json <service>` | 仅 `/_ping` 与 `/version`（Compose 在本地渲染） |
| `docker compose … pull --quiet <service>` | 按 `repository@digest` 调用 `POST /images/create` |
| `docker compose … up -d --no-deps --no-build <service>` | 该服务容器的创建、启动、停止、重命名、删除与等待；网络与卷的检查；按项目标签列出 |
| `docker exec <id> curl … /readyz` | `POST /containers/{id}/exec`、`POST /exec/{id}/start`、`GET /exec/{id}/json` |

`crates/cognia-docker-proxy` 已经位于服务器与 Docker 之间，服务于沙箱池。它读取请求体，只放行固定的方法与路径（`policy.rs` 的 `classify`），转发按 id 寻址的调用前先对照守护进程中的标签核对归属，按标签限定列表，并拒绝特权容器、宿主命名空间、bind 挂载和关闭隔离的安全选项。它的策略固定为沙箱池：`cognia.owner=cognia-external-agent` 标签、workspaces 与 bundle 卷，没有网络和重命名路由。

目前镜像信任只依赖一点：签名目录固定 `HostArtifact::Image { repository, digest }`（`crates/cognia-update-catalog/src/host_release.rs`），代理只拉取这个摘要。CI 构建每个镜像时都带有 BuildKit SBOM 与 `provenance: mode=max` 证明（`.github/workflows/images.yml`），但没有任何地方读取它们，也没有 cosign 或 Sigstore 签名。发布签名人如果固定了错误的摘要（手工构建的镜像、来自分支仓库的镜像），主机上没有任何环节能发现。

## 决定

### 1. 代理的第二种角色：一个项目的一个 Compose 服务

`cognia-docker-proxy` 增加策略角色 `compose-service`，配置一个 Compose 项目和一个服务名。在该角色下代理只放行：

- 按 `com.docker.compose.project=<project>` 过滤的列表，无论调用方发送什么，过滤条件都由代理强制加上；
- 对带有该项目与服务标签的容器做检查、启动、停止、等待、重命名和删除；
- 创建容器：其标签须指向该项目与服务，镜像须为 `repository@sha256:…`，安全设置不得比被替换的容器更宽（特权、能力、命名空间、设备、安全选项、挂载与发布端口逐项比较）；
- 只接受摘要引用的 `POST /images/create`；
- 网络与卷的检查，以及该项目自身网络的连接与断开；
- 在该服务的容器内执行命令，供就绪探测使用。

其余一律拒绝，与沙箱池角色相同。代理所在的 overlay 不再挂载套接字，改由一个持有套接字的代理旁车监听只有更新代理挂载的 Unix 套接字。更新代理保留 `CHOWN` 与 `DAC_OVERRIDE` 用于改写 `.env`，但不再拥有 root 对守护进程的全部访问。沙箱池角色不变。

关键规则是“不比被替换的容器更宽”。重建可以换镜像，但不能新增能力、bind 挂载或发布端口。这与更新代理拉取前已经拒绝的配置漂移（F14，`config_drift`）一致，代理在此再独立执行一次。

### 2. 按构建来源准入，读取自被固定的索引

规定目录中的镜像摘要一律是多平台镜像索引的摘要。`scripts/release/update-catalog.mjs` 目前由操作者提供摘要（`--digest`）；之后它会从镜像仓库解析摘要，并拒绝平台清单摘要。BuildKit 把 SLSA 来源证明和 SBOM 作为证明清单存放在该索引中，因此签名的摘要同时覆盖了它们：不改变目录所签的摘要，就无法替换证明。

拉取前，代理按摘要获取索引，找到主机平台的来源证明，满足以下条件才准入：

- 构建者是运行 `cognia-labs/cognia-next` 的 `.github/workflows/images.yml` 的 GitHub Actions；
- 源码版本等于该版本的提交，提交成为目录 `host-server` 条目中的签名字段（`sourceRevision`）；
- 构建不是由拉取请求触发的。

证明缺失或不匹配时拒绝更新并说明原因（`provenance_missing`、`provenance_mismatch`）。证明本身不另行验签，其完整性来自签名的摘要。这一检查增加的保证是：签名人固定的镜像，确实是发布工作流从该版本所指的提交构建的。摘要错误或被替换的构建会在主机上被发现，而不只依赖签名人的细心。

### 3. 漏洞准入是发布决定

主机不扫描 SBOM：它没有可靠的漏洞源，而因主机而异的扫描结果也不构成策略。发布脚本签名时对 SBOM 证明做扫描，超过严重度阈值且没有记录明确豁免时拒绝签名，并把结果（`scannedAt`、阈值、豁免）写入签名条目，主机在 **主机更新** 中展示。需要紧急撤回某个版本时，使用现有的发布节奏 `abort`。

## 影响

- 经套接字被攻破的更新代理不再能启动特权容器或读取其他项目；最坏情况是用目录签名过的镜像重建服务器。
- 代理增加 Compose 的网络调用和容器重命名，只有新角色放行。沙箱池角色的测试须证明它们在那里仍被拒绝。
- 发布签名需要提交，而 `scripts/release/update-catalog.mjs` 已经知道它。本决定上线后，没有 `sourceRevision` 的旧目录条目会被拒绝，因此其下第一个版本须重新签名。
- 会丢弃证明清单的镜像仓库（部分镜像站会压平索引）会使准入失败。镜像站必须保留索引，主机会报告 `provenance_missing` 及仓库名。

## 备选方案

- **保持 cognia-docker-proxy 不变，另加一个按 URL 放行的代理（Tecnativa 式）。** 否决，理由见 `crates/cognia-docker-proxy/src/lib.rs`：URL 前缀无法区分加固容器与特权容器。
- **对照 Sigstore 校验 cosign 无密钥签名。** 身份更强，但主机需要访问 Fulcio 与 Rekor 或内置信任根，离线或使用镜像站的安装做不到。被固定索引中的来源证明只需要镜像本来所在的仓库。以后可以追加，不改变本决定。
- **在主机上扫描。** 否决，见第 3 节。

## 实现

**第 1 节，代理角色。** `crates/cognia-docker-proxy` 有两种角色（`Role::Pool`、`Role::ComposeService`），每个实例只取一种，由 `COGNIA_DOCKER_PROXY_ROLE` 选择；Compose 角色读取 `COGNIA_DOCKER_PROXY_COMPOSE_PROJECT` 与 `…_SERVICE`。`src/compose.rs` 保存其路由表与“不宽于”比较（`no_wider`）。Compose 会先以临时名称创建替代容器，再停止、删除并重命名旧容器，因此创建请求只要不宽于该服务现有的任一容器即可放行。调用清单取自 Compose v2 中 `up --no-deps` 的源码（创建、停止、删除、重命名、启动、网络连接与断开、按项目过滤的列表、网络、卷与镜像读取），以及代理自身的 `docker` 调用。沙箱池角色的测试固定了网络与重命名调用在那里仍被拒绝。`deploy/compose/compose.host-updates.yaml` 以 `host-updates-docker` 运行该代理，套接字所在卷只有更新代理以只读方式挂载。

**第 2 节，构建来源。** BuildKit 的来源证明记录构建者（Actions 运行的 URL）、构建参数和 Git 源，但不记录工作流文件和触发事件。因此 `.github/workflows/images.yml` 为两个服务器构建打上三个标签：`cognia.build.workflow`（`GITHUB_WORKFLOW_REF`）、`cognia.build.event` 和 `cognia.build.revision`。`mode=max` 的来源证明会把它们作为 `label:` 参数保留。同一条规则分别实现在 `crates/cognia-update-catalog/src/provenance.rs` 和 JavaScript 版 `scripts/release/image-admission.mjs` 中，读取 SLSA v0.2 与 v1 两种声明，两者都固定在 `test-fixtures/updates/provenance-statement.json`。规则只在以下条件同时成立时放行：

- 声明主体是平台清单；
- 构建者是发布仓库的一次运行；
- 工作流标签指向该仓库的 `images.yml`；
- 触发事件不是拉取请求；
- 提交标签等于 `sourceRevision`；BuildKit 记录了 Git 提交与仓库时，二者也须与之一致。

`crates/cognia-environment/src/registry/attestation.rs` 依次读取索引、平台清单、证明清单和 in-toto 层，并逐级校验摘要。`HostRelease.source_revision` 为必填（完整提交号），更新代理在 `docker compose pull` 之前检查来源证明。拒绝会带上代码（`update_agent::Refused.code`），服务器将其保存为 `HostUpdateStatus.lastErrorCode`，**主机更新** 据此说明原因。`COGNIA_HOST_UPDATES_RELEASE_REPOSITORY` 可指定另一条发布线；取值无效时，更新代理在启动时即退出。

**第 3 节，扫描。** `update-catalog.mjs host-entries --image` 把 `--tag` 或 `--digest` 解析到索引，拒绝平台清单。它按同一规则读取来源证明，用 grype 扫描索引中的每个 SBOM 证明。超过 `--fail-on` 的发现若没有未过期的豁免（`--waivers`），就拒绝写入条目。签名条目中的 `vulnerabilityScan` 记录 `scannedAt`、`scanner`、`failOn`、各严重度计数和所用豁免。缺少可放行扫描结果的 `host-server` 镜像条目在主机上同样被拒绝，**主机更新** 会随可用版本展示扫描结果。

**尚未实际运行：** 经代理对真实守护进程执行 Compose 重建、从 GHCR 读取来源证明、对已发布 SBOM 运行 grype，以及标签改动在真实镜像构建中的效果。按此工作流构建的第一个镜像，才是主机能放行的第一个镜像。

## 待定问题

1. Compose v2.29 及以上的 `docker compose up` 是否需要第 1 节之外的调用。清单取自 Compose 源码。被拒绝的调用会在 `docker compose logs host-updates-docker` 中显示为 403，首次真实运行须确认没有出现。
2. macOS 归档路径是否也带 `sourceRevision` 并校验归档的构建来源。归档没有索引，需要单独的证明。
