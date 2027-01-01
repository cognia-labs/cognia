---
title: ADR 0017 — 工作流插件扩展点
description: 让插件能向可视化工作流运行时贡献节点执行器和触发源的规范契约。
---

## 状态

已接受 —— 2026-05-09

## 修订（2027-01-02）：移除 `workflow.task`

`workflow.task` 从未对插件可用。注册检查不认识这个扩展点，所以在任何治理模式下都会拒绝注册，
`action.plugin.invoke` 查找的处理器也就不可能存在。扩展点、节点的 task 模式及其表单都已删除。
`action.plugin.invoke` 调用插件注册的工具；想要自有节点的插件注册 `workflow.node`。下文保留最初的决定。

## 背景

可视化工作流子系统（ADR 0011）出厂带 32 个内置节点执行器和 5 种触发器类型。插件此前只能通过单一逃生口参与 ——即 `action.plugin.invoke` 节点，它会分发进某个插件的 `workflow.task` 扩展点。这对一次性的「调用我的插件」模式有效，但一旦插件想贡献一个领域专属节点（例如带有自己参数 schema 和标签的「从 JIRA 拉取」action）或一个自定义触发源（例如在 push 时发出触发事件的 GitHub webhook 监听器），它就行不通了。

这个缺口在我们审计编辑器左栏节点面板时浮现出来：`groupedCatalog()` 被硬编码到内置注册表，插件无法呈现自己的节点类型，而且执行器注册表既没有 `unregister` 也没有 `subscribe` API —— 意味着即使我们接好了一条回传通道，编辑器也无法对插件启用 / 禁用生命周期事件作出反应。

## 决策

在现有 `workflow.task` 之外引入两个新的正典扩展点：

```ts
export const CANONICAL_RUNTIME_POINTS = [
  "workflow.node", // 插件贡献的节点执行器
  "workflow.trigger", // 插件贡献的长跑触发源
  "workflow.task", // 既有 —— 预先形式化的 action.plugin.invoke 目标
] as const
```

它们与既有的 `ui-slot` / `hook` / `activation` 分类法并列，作为第四种 `runtime` 类型。权限门：`extension:workflow`。ADR 审计（`auditPluginPointContracts`）会遍历全部三者。

### 类型契约

`types/plugin/plugin-workflow.ts` 声明运行时形状：

```ts
interface PluginNodeDef {
  kind: string // 无前缀；见“类型前缀”
  typeVersion: number
  category: WorkflowNodeCategory | "plugin"
  label: string
  description: string
  iconName: string
  paramsSchema: Record<string, unknown>
  defaultParams?: Record<string, unknown>
  desktopOnly?: boolean
  requires?: readonly CapabilityId[]
  retryable?: boolean
  timeoutMs?: number
  execute: (ctx: StepExecutionContext) => Promise<StepExecutionResult>
}

interface PluginTriggerDef {
  kind: string
  typeVersion: number
  label: string
  description: string
  iconName: string
  paramsSchema: Record<string, unknown>
  start(ctx: PluginTriggerStartContext): Promise<PluginTriggerHandle>
}
```

`PluginManifest` 新增一个可选的 `workflows` 块，镜像运行时形状但去掉 `execute` / `start` 函数。把清单条目接到实际函数上的桥接器，会在 activate 时从插件的 `main` 入口读取它们。

### 面向插件的 API

`PluginContext.workflow` 是插件使用的唯一入口：

```ts
interface PluginWorkflowAPI {
  registerNode(def: PluginNodeDef): () => void
  registerTrigger(def: PluginTriggerDef): () => void
  emitTriggerEvent(
    workflowId: string,
    kind: string,
    payload: unknown,
    triggerId?: string,
    options?: { eventId?: string }
  ): Promise<PluginTriggerEmitResult>
}
```

每个 `register*` 返回一个取消订阅函数。运行时还会在一张按 pluginId 索引的 map 上跟踪每一次注册，于是管理器的强制禁用会调用 `teardownPluginWorkflowRegistrations(pluginId)` 一次性清理掉所有东西。

### 类型前缀

插件作者提供无前缀的 kind（例如 `"action.fetchPage"`）。SDK 导出的 `prefixPluginKind(pluginId, kind)` 给出注册表、目录和已保存工作流中使用的 kind：

| 插件 | 声明的 kind | 工作流中的 kind |
| --- | --- | --- |
| `acme` | `action.fetchPage` | `acme.action.fetchPage` |
| `acme` | `trigger.newTicket` | `trigger.acme.newTicket` |

触发器保留开头的 `trigger.` 段，运行时据此区分根节点和步骤，所以触发器的 kind 必须以它开头。kind 由点分隔的段组成，每段只能包含字母、数字、`-` 和 `_`。清单校验和注册都会拒绝其他写法。

### 注册表订阅

`lib/workflow/nodes/registry.ts`（以及对应的 `lib/workflow/triggers/registry.ts`）新增 `subscribeNodeRegistry(fn)` /`subscribePluginTriggerRegistry(fn)`，返回一个取消订阅函数。通知在 `queueMicrotask` 上分发，使在内置项预先注册之后挂载的 React effect 仍能观察到这一填充。

### 目录热合并

`lib/workflow/nodes/catalog.ts` 新增一张并行的 `pluginCatalog` map + `addPluginCatalogEntry` / `removePluginCatalogEntry` /`subscribePluginCatalog` / `getPluginCatalogSnapshot`。`groupedCatalog()` 在底部生成一个虚拟的 `category: "plugin"` 分组；编辑器的 NodeSearchSidebar 用 `useSyncExternalStore` 对插件增 / 删作出反应，无需手动重渲染。`searchCatalog()` 会把插件条目纳入打分。

## 后果

### 正面

- 插件终于在可视化工作流编辑器里拥有了一级扩展表面 ——而不只是一个被动的 `workflow.task` 回调。
- 热重载端到端可用：在编辑器打开时启用一个插件，新节点无需刷新即出现在侧边栏。
- 既有的 `action.plugin.invoke` 路径保持有效 —— 新的 `workflow.task` 运行时点是严格的形式化，而非破坏性的重定义。
- 边界干净：新类型位于 `types/plugin/plugin-workflow.ts`，桥接在 `PluginContext` 中，目录合并在 `lib/workflow/nodes/` 中。对编排器或 `WorkflowNodeKind` 没有横切改动。

### 负面

- `WorkflowNodeKind` 是内置项的封闭联合类型；插件 kind 在注册时通过 `as never` 强转在运行时扩展它。长期看我们可能想把该类型放宽为 `string`，并依赖目录做已知形状校验。在 Phase 1 我们接受这次强转。
- 系统信任插件只为启动过它或告知过它的工作流调用 `emitTriggerEvent`；工作流由调用方自己指定。

### 中性

- 权限门 `extension:workflow` 是新的，但复用既有的权限机制。既有插件清单无需声明它，除非它们确实使用了 `PluginContext.workflow.*`。

## 迁移

既有插件或工作流无需迁移。选择接入新表面的插件声明：

```jsonc
{
  "capabilities": ["workflow", "workflow-trigger"],
  "permissions": ["extension:workflow"],
  "workflows": {
    "nodes": [...],
    "triggers": [...]
  }
}
```

并从 `activate` 调用 `context.workflow.registerNode` /`registerTrigger`。宿主会在 deactivate 时自动调用返回的取消订阅函数。

## 修订 —— 2026-12-25：版本、回执与观察者

**一个贡献由 `kind` 和 `typeVersion` 共同确定。** 目录、参数 schema、执行器、触发源和清单声明都同时按这两者查找。用版本 1 保存的工作流，在版本 2 并存时仍使用版本 1 的 schema 和执行器；版本 1 不在时，编辑器和发布会明确指出，而不会退回到版本 2。

**`paramsSchema` 是契约。** 编辑器和发布会用它检查作者填写的内容，表达式留给运行时。步骤会在解析后的值上再检查一次，不符合就在 `execute` 之前失败。`format` 只决定表单控件。

**事件送往已发布的版本。** `emit` 和 `emitTriggerEvent` 在当前部署中查找根节点，不看草稿，并在事件被持久接受或拒绝后返回：

- `{ accepted: true, runId, duplicate }`；由另一台 Host 运行时返回 `dispatchId`；
- `{ accepted: false, reason }`，例如 `not-deployed`、`paused` 或 `ambiguous-trigger`。

传入 `eventId`（来源自己的事件 id）后，同一事件第二次送达会返回第一次的运行，并带 `duplicate: true`。

**启动失败的触发源会被报告。** 每个已发布的根节点调用一次 `start`。如果它抛错，或没有运行中的插件提供该版本，发布界面会指出失败的根节点，并可只重试这些。

**工作流钩子只用于观察。** 它们需要 `workflow:read`，每个插件拿到自己的一份数据副本，循环内的步骤带有 `run.iterations`。

**WASM 插件**贡献清单中声明的内容。它的触发源就是 guest 本身，由 guest 调用 `workflow.emit-event`；负载必须是 JSON。从契约 0.2.2 起，`workflow.emit-trigger-event` 还可以指定触发器节点和事件 id，并返回对应的运行，与 JavaScript 插件的 `emit` 一致。

**发布为应用的工作流**只能使用插件在 `manifest.workflows` 中声明过的贡献，因为发布时按清单锁定插件。

## 参考

- `lib/plugin/contracts/plugin-points.ts` —— `CANONICAL_RUNTIME_POINTS`
- `types/plugin/plugin-workflow.ts` —— 定义类型
- `lib/workflow/nodes/registry.ts` —— 订阅 / 注销
- `lib/workflow/triggers/registry.ts` —— 触发器生命周期
- `lib/workflow/nodes/catalog.ts` —— 插件目录热合并
- `lib/plugin/core/context.ts` —— `createWorkflowAPI`
- `components/workflow/editor/node-search-sidebar.tsx` ——`useSyncExternalStore` 集成
- ADR 0011 —— 可视化工作流子系统（基础）
- ADR 0006 / 0016 —— 插件系统架构
