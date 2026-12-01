---
title: "0263 — 第三方 .vsix 扩展收敛至 code-server，独立 Monaco Shim 聚焦轻量 LSP 与声明式资产"
description: "Cognia 将完整第三方 VS Code `.vsix` 扩展执行收敛至嵌入式 Pro IDE `code-server`（Code 1.128.0，ADR-0088），不再在独立 Monaco 1.91.0 Shim 中追赶上游 API 对齐。独立 Shim 冻结于 1.91.0 API 边界，专注于嵌入式 Monaco 轻量 LSP 路由与声明式资产（主题、TextMate 语法、图标主题、代码片段与语言配置）。"
---

# ADR 0263 — 第三方 `.vsix` 扩展收敛至 `code-server`

**状态：** 已接受
**日期：** 2026-11-29

**关联文档：**
- [ADR-0044](./0044-unified-lsp-configuration)：统一 LSP 配置与用户管理的语言服务器。
- [ADR-0046](./0046-lsp-maturity)：Sidecar LSP 监督器、诊断缓冲与安装编排。
- [ADR-0088](./0088-pro-ide-code-server)：Pro IDE（嵌入式 `code-server`），按规范化项目根目录托管。
- [ADR-0016](./0016-plugin-system-completion)：Cognia 插件平台运行时生命周期。

**依据：** `docs/evidence/2026-11-29-plugin-extension-performance-audit.md`（插件与扩展性能及架构缺口审计，决策 D6 / D6.1）。

## 背景

Cognia 当前并存两套 VS Code 扩展运行时：

1. **嵌入式 Pro IDE（`code-server`，Code `1.128.0`）**（ADR-0088，`sidecar/codeserver-agent-ext/`）：按项目根目录托管完整的上游 VS Code Web Workbench 与原生扩展宿主。
2. **独立 Monaco `1.91.0` VS Code Shim**（`lib/plugin/vscode-shim/`、`sidecar/vscode-ext-host/`、`crates/cognia-plugin-runtime/src/vscode/`）：为每个已加载的 `.vsix` 启动独立 Node Sidecar，通过 Tauri 事件将 `1.91.0` 子集 API 桥接到嵌入式 Monaco 编辑器。

对两套栈的深度审计暴露出结构性分歧：

- **生态版本漂移**：Open VSX / Marketplace 现代扩展普遍要求 `engines.vscode >= 1.95` 乃至 `1.128`，依赖新版工作台 API，并假设共享扩展宿主而非单扩展单 Node 进程（每进程约 80–150 MiB RSS）。
- **维护与安全面重复**：在自定义 Shim 中持续复刻上游 VS Code API 存在永久性的兼容缺口，并重复引入协议细节隐患（CSS 装饰注入、全量文档同步、Memento 同步落盘阻塞、Webview 资源二次编解码、取消令牌丢失与崩溃残留）。
- **长期高价值能力**：即便完整 `.vsix` 扩展迁移至 `code-server`，嵌入式 Monaco 面板（Artifact 预览、Canvas、快捷文件查看）仍直接受益于：
  - 独立轻量 LSP 路由（`CogniaLspClient` / `LspService`，ADR-0044 / ADR-0046）。
  - 零 Sidecar 开销的声明式渲染层资产：颜色主题、TextMate 语法、图标主题、代码片段与语言配置（`hasThemeOnlyContributions`）。

## 决策

### 1. 完整第三方 `.vsix` 扩展收敛至 `code-server`（`1.128.0`）

- 后续面向完整第三方 VS Code 扩展的兼容性建设统一落在嵌入式 Pro IDE `code-server`（Code `1.128.0` 及后续上游版本），不再扩展独立 `1.91.0` Shim 的 API 覆盖面。
- 需要完整工作台 API、富 Webview 面板、多扩展导出互调、调试器或 `engines.vscode > 1.91.0` 的扩展统一由 `code-server` 原生扩展宿主承载。

### 2. 冻结并加固独立 Monaco `1.91.0` Shim

- 独立 Shim 声明的 `SHIM_VSCODE_VERSION = "1.91.0"` **正式冻结**，不再新增 `vscode.*` 工作台 API 家族。
- 独立 Shim 收缩并明确为三项稳定职责：
  1. **嵌入式 Monaco 轻量 LSP**（`CogniaLspClient`、`LspService`、诊断防抖、增量 `textDocument/didChange`、全方法请求取消及受控的按设备 LSP 进程池）。
  2. **声明式 Monaco 资产**（主题、TextMate 语法、图标主题、代码片段、语言配置），直接在渲染层生效，不启动 Node Sidecar。
  3. **既有 `1.91.0` 扩展的向后兼容**，直至平滑过渡至 `code-server`。
- 对保留面上的性能、泄漏与安全缺陷立即完成修复：
  - 文档变更队列合并与真正的 LSP 增量范围 diff（`textDocumentSync.change === 2`）。
  - `decoration-styles.ts` / `monaco-bridge.ts` 单次 `<style>` 批量刷新、过期范围 CSS 清理与 CSS 值注入消毒。
  - Rust 侧 `memento:write` 异步合并落盘（移出 stdout 读取循环），以及 `device_lsp_hosts` LRU 与空闲回收。
  - Sidecar `SIGTERM` 异步等待子 LSP/协议进程退出、全命名 LSP 方法取消支持、提升 egress 动态导入、Webview 队列与 `file-doc-pool` 字节上限、Webview 状态持久化防抖，以及 Supervisor 重试耗尽后的 Monaco 注册清理。

## 影响

- **收益**：避免两套体系重复追赶上游 VS Code API；第三方 `.vsix` 兼容能力直接跟随 `code-server` 上游演进；嵌入式 Monaco 保持低内存、低延迟的轻量 LSP 与主题体验。
- **权衡**：需要完整第三方 VS Code 扩展（目标版本 `>= 1.92`、调试器或重型工作台面板）的场景引导至 Pro IDE（`code-server`），而非轻量嵌入式 Monaco 面板。
- **可逆性**：本 ADR 不删除既有 `1.91.0` 运行时代码，仅冻结其扩张边界并加固保留能力。
