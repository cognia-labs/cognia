# Evidence ledger: 多人 Host 和云电脑隔离方案

- Status: verifying
- Lane: deep
- Created: 2026-12-18
- Updated: 2026-12-18
- Related: [技术方案](../plans/2026-12-18-multi-user-host-and-cloud-desktop-isolation.md)

## Original request

> 针对上面审查出来的所有问题，制定完整的修复方案，尤其是多人使用云电脑和常驻 Host 的权限、资源和数据隔离，结合现有架构考虑，确保没有遗漏，完成后再用 subagent 复查一下方案

## Knowledge

| ID  | Statement                                                                                | State        | Basis                                                                                             | Depends on |
| --- | ---------------------------------------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------- | ---------- |
| O1  | 基线审查有 01–14、两项产品选择和一个删除套件缺口                                         | Observed     | 2026-12-18 审查及方案第 2 节源码索引，dev d011ac0a 加工作树                                       | -          |
| O2  | 协议 v4 工作树 1901 个命令，四组 56、20、11、3 条                                        | Verified     | 2026-12-18 读取 [命令表](../../protocol/companion-commands.json) 按 name 分组，数量会随工作树变化 | -          |
| O3  | 原审查限定 Rust 3 通过，Chromium 315 通过，Compose 31 通过 1 跳过，Jest 392 通过 15 失败 | Observed     | 2026-12-18 原审查日志，跳过项缺 Caddy，非全量构建                                                 | -          |
| O4  | 删除测试仍在 fixture 初始化失败                                                          | Verified     | 2026-12-18 定向复跑 15/15 失败，onBeforeRemoteTransportChange 缺失，未到业务断言                  | O3         |
| G1  | 同组织成员优先，桌面及任务各自独立，按需共享                                             | Agreed       | 用户 2026-12-18 选择                                                                              | -          |
| G2  | 管理员默认仅管额度、暂停和回收，查看内容另行授权                                         | Agreed       | 用户 2026-12-18 选择                                                                              | -          |
| C1  | 本次交付是方案与复查，运行时修复和真实验收分开记录                                       | Observed     | 用户要求与方案范围                                                                                | -          |
| A1  | 受信平台运维可与组织日常管理员分权，部署支持独立资源监护                                 | Hypothesized | 逐环境验证，条件不成立时不放行共享执行                                                            | -          |
| Q1  | 具体授权期限、保留期、容量和延迟指标待评审                                               | Open         | 方案第 11 节 Q1–Q3                                                                                | -          |

## Problem frame

用 O1–O4 将 G1、G2 分解为可实施的权限、数据、资源和处置约束。C1 要求证明方案范围和可追溯性。A1 最终依赖实际平台验证，本文不能作为生产能力证明。

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                     |
| ------------ | ------ | ----------------------------------------------- |
| scale        | high   | 同一供应商账号、组织多 Host、跨设备和多代际     |
| technical    | high   | 挂载、流、硬配额、授权时限和外部回执            |
| coupling     | high   | collab、Companion、执行器、客户端和部署共同实施 |
| requirement  | medium | 两项原则已定，时限和费用需量化                  |
| verification | high   | 本地静态检查无法替代真实平台和供应商            |
| risk         | high   | 隐私、数据丢失、跨成员越权和费用                |

## Risks

| ID  | Risk (impact)              | Severity | Source                     | Claim                          | Refuted by                  |
| --- | -------------------------- | -------- | -------------------------- | ------------------------------ | --------------------------- |
| R1  | 原问题漏项或与仓库冲突     | high     | 原审查清单                 | 每项有边界、工作包、验收与回退 | 任一缺失或路径错误          |
| R2  | 管理权隐式读内容或撤权无效 | high     | ADR-0149、ADR-0253、S01    | 私有默认，过期无新能力         | 旧票、管理员或侧路仍可读写  |
| R3  | 资源超卖或隔离失效         | high     | F01–F05、F09–F14、ADR-0269 | 限额实际强制且不跨代释放       | 故障后重复预留或 B 无法交互 |
| R4  | 共享桌面串用或回收损坏数据 | high     | S02、F08、T01、ADR-0233    | 单人分配、逐项授权、清理可证   | 残留可见、误删或错误核销    |

## Verification obligations

| ID  | Risk           | Method                      | Independence | Evidence                                                                                                                                                                                                                                                                      | Coverage                         | Status  |
| --- | -------------- | --------------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- | ------- |
| V1  | R1             | ID、链接、命令与台账校验    | tool         | 对照审查清单检查 17 项、18 组验收及 9 个责任工作包。107 个本地链接可解析，20 条根脚本和 runtime test 存在，命令分组 90 条一致                                                                                                                                                 | 文档覆盖关系，不验证运行时       | passed  |
| V2  | R1, R2, R3, R4 | 分领域独立方案复查          | subagent     | 方案第 11 节。授权、云电脑和部署资源三个 subagent 先审阅，修订后均完成第二轮复核                                                                                                                                                                                              | 设计审阅，不证明生产隔离         | passed  |
| V3  | R4             | 基线删除测试                | tool         | `lib/automation/managed-desktop-result-deletion.test.ts` 修复 transport fixture 并补 A17b（Host 切换 / standing_revoked / 错误 operationId / 崩溃恢复），19/19 通过                                                                                                           | T01 / A17a + A17b 单元回归已闭合 | passed  |
| V3b | R1–R4          | W0–W8 代码实现与单测/门禁   | tool         | Rust 11 crates (181 passed), Jest 14 suites (243 passed), Node 2 suites (7 passed), `check-multi-user-command-policy` (90/90), `check-deploy-suite`, `i18n:build:check`, `audit:rust-architecture`, `lint:static-export`, ESLint & `tsc --noEmit` (0 errors on touched files) | 仓库内全栈代码、契约与单元门禁   | passed  |
| V4  | R2             | A05–A08、A15 和跨端权限矩阵 | real-env     | 方案第 9 节（需目标 OIDC / PostgreSQL / 双 Host 环境）                                                                                                                                                                                                                        | 真实撤权与数据隔离               | planned |
| V5  | R3             | A01–A04、A09–A14、A18       | real-env     | 方案第 9 节（需真实 Docker daemon / K8s / cgroup v2 环境）                                                                                                                                                                                                                    | 真实部署、争用和故障恢复         | planned |
| V6  | R4             | A08、A12、A16–A18           | real-env     | 方案第 9 节（需真实云桌面供应商账号与账单回执）                                                                                                                                                                                                                               | 真实云资源、清理和计费           | planned |

## Decisions

| ID  | Date       | Decision                                                     | Action   | Based on   | Reversal trigger         |
| --- | ---------- | ------------------------------------------------------------ | -------- | ---------- | ------------------------ |
| D1  | 2026-12-18 | 以成员私人空间为默认，授权限定资源、动作、接收方、时间和代际 | harden   | G1, G2     | 用户调整协作和管理员边界 |
| D2  | 2026-12-18 | 只提交方案与证据，真实验收列为发布门槛                       | diagnose | C1, O1, O4 | 后续进入实施和试点       |

## Residual risks

| ID  | Residual             | From       | Why still open                                                          | Next action                      | Status |
| --- | -------------------- | ---------- | ----------------------------------------------------------------------- | -------------------------------- | ------ |
| X1  | 设计复查及文档一致性 | V1, V2     | 已补权限、生命周期、额度和迁移缺口                                      | 按版本更新覆盖矩阵，保留实施验收 | closed |
| X2  | 删除回归未受保护     | V3         | W0 修复 transport fixture 并补 A17b（19/19 通过）                       | 留 W7 真机 A17b 联调             | closed |
| X3  | 目标环境真实隔离验收 | V4, V5, V6 | W0–W8 仓库全栈代码与单测/门禁已完成；本机无运行中 Docker/K8s/真实云账号 | 在目标环境按 P0–P4 复跑 A01–A18  | open   |

## Outcome

| ID  | Signal                           | How / when measured | Result                                | Status  |
| --- | -------------------------------- | ------------------- | ------------------------------------- | ------- |
| M1  | 原审查全部映射，方案经过独立复查 | 定稿时检查 V1、V2   | 17 项全部映射，三组复核确认意见已纳入 | met     |
| M2  | 真实使用符合 G1、G2              | 发布前检查 V3–V6    | 尚未实施                              | pending |
