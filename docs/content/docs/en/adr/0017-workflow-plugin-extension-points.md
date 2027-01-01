---
title: ADR 0017 — Workflow Plugin Extension Points
description: Canonical contracts that let plugins contribute node executors and trigger sources to the visual workflow runtime.
---

## Status

Accepted — 2026-05-09

## Amendment (2027-01-02): `workflow.task` is removed

`workflow.task` never reached a plugin. Registering one was refused in every governance
mode, because the registration check did not know the point, and `action.plugin.invoke`
looked up a handler that could not exist. The point, the node's task mode and its form are
deleted. `action.plugin.invoke` calls a tool the plugin registers; a plugin that wants a
node of its own registers a `workflow.node`. The text below is as first decided.

## Context

The visual workflow subsystem (ADR 0011) ships 32 built-in node executors
and 5 trigger kinds. Plugins could participate only through one
entry point — the `action.plugin.invoke` node, which dispatches into a
plugin's `workflow.task` extension point. This supports a single
plugin call. However, it does not let a plugin contribute a domain-specific node (e.g., a "Fetch from JIRA" action with
its own params schema and label) or a custom trigger source (e.g., a
GitHub webhook listener that emits trigger events on push).

The gap surfaced when we audited the editor's left-rail node palette:
`groupedCatalog()` was hard-coded to the built-in registry, plugins had
no way to surface their own node kind, and the executor registry had
neither an `unregister` nor a `subscribe` API — meaning even if we
wired a back-channel, the editor couldn't react to plugin enable /
disable lifecycle events.

## Decision

Introduce two new canonical extension points alongside the existing
`workflow.task`:

```ts
export const CANONICAL_RUNTIME_POINTS = [
  "workflow.node", // plugin-contributed node executor
  "workflow.trigger", // plugin-contributed long-running trigger source
  "workflow.task", // existing — pre-formalized action.plugin.invoke target
] as const
```

These join the existing `ui-slot` / `hook` / `activation` taxonomies as
a fourth `runtime` kind. Permission gate: `extension:workflow`. ADR
audit (`auditPluginPointContracts`) traverses all three.

### Type contracts

`types/plugin/plugin-workflow.ts` declares the runtime shapes:

```ts
interface PluginNodeDef {
  kind: string // unprefixed; see "Kind prefixing"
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

`PluginManifest` gains an optional `workflows` block that mirrors the
runtime shapes minus the `execute` / `start` functions. The bridge that
wires manifest entries to the actual functions reads them off the
plugin's `main` entry on activate.

### Plugin-facing API

`PluginContext.workflow` is the single entry point plugins use:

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

Each `register*` returns an unsubscribe function. The runtime also
tracks every registration on a per-pluginId map so a force-disable from
the manager calls `teardownPluginWorkflowRegistrations(pluginId)` to
clean up everything in one shot.

### Kind prefixing

Plugin authors supply unprefixed kinds (e.g., `"action.fetchPage"`).
`prefixPluginKind(pluginId, kind)`, which the SDK exports, gives the kind
used in the registry, the catalog and saved workflows:

| Plugin | Declared kind | Kind in a workflow |
| --- | --- | --- |
| `acme` | `action.fetchPage` | `acme.action.fetchPage` |
| `acme` | `trigger.newTicket` | `trigger.acme.newTicket` |

A trigger keeps the leading `trigger.` segment, which is how the runtime
tells a root from a step, so a trigger kind has to start with it. Kinds are
dotted segments of letters, digits, `-` and `_`. The manifest validator and
registration refuse anything else.

### Registry subscribe

`lib/workflow/nodes/registry.ts` (and the parallel
`lib/workflow/triggers/registry.ts`) gain `subscribeNodeRegistry(fn)` /
`subscribePluginTriggerRegistry(fn)` returning an unsubscribe function.
Notifications dispatch on a `queueMicrotask` so React effects mounted
after eager built-in registration still observe the population.

### Catalog hot-merge

`lib/workflow/nodes/catalog.ts` adds a parallel `pluginCatalog` map +
`addPluginCatalogEntry` / `removePluginCatalogEntry` /
`subscribePluginCatalog` / `getPluginCatalogSnapshot`. `groupedCatalog()`
emits a virtual `category: "plugin"` group at the bottom; the editor's
NodeSearchSidebar uses `useSyncExternalStore` to react to plugin
add / remove without manual re-renders. `searchCatalog()` includes plugin
entries in scoring.

## Consequences

### Positive

- Plugins finally have a first-class extension surface in the visual
  workflow editor — not just a passive `workflow.task` callback.
- Hot reload works end-to-end: enable a plugin while the editor is
  open, the new nodes appear in the sidebar without a refresh.
- Existing `action.plugin.invoke` paths stay valid — the new
  `workflow.task` runtime point is a strict formalization, not a
  breaking redefinition.
- Cleanly bounded: the new types live in
  `types/plugin/plugin-workflow.ts`, the bridge in `PluginContext`,
  and the catalog merge in `lib/workflow/nodes/`. No cross-cutting
  changes to the orchestrator or to `WorkflowNodeKind`.

### Negative

- `WorkflowNodeKind` is a closed union of built-ins; plugin kinds
  extend it at runtime via `as never` casts at registration time.
  Long-term we may want to widen the type to `string` and rely on the
  catalog for known-shape validation. For Phase 1 we accept the cast.
- A plugin is trusted to call `emitTriggerEvent` only for workflows it was
  started for or was told about; the call names the workflow itself.

### Neutral

- Permission gate `extension:workflow` is new but reuses the existing
  permission machinery. Existing plugin manifests don't need to declare
  it unless they actually use `PluginContext.workflow.*`.

## Migration

No migration required for existing plugins or workflows. Plugins
opting into the new surface declare:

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

and call `context.workflow.registerNode` / `registerTrigger` from
`activate`. The host calls the returned unsubscribe automatically on
deactivate.

## Amendment — 2026-12-25: versions, receipts and observers

**A contribution is `kind` and `typeVersion`.** The catalog, the params
schema, the executor, the trigger source and the manifest declaration are all
looked up by both. A workflow saved with version 1 keeps version 1's schema
and executor while version 2 is installed next to it, and when version 1 is
gone the editor and publishing say so instead of falling back to version 2.

**`paramsSchema` is a contract.** The editor and publishing check it against
what the author wrote, leaving expressions to the run. The step checks it
again on the resolved values and fails before `execute`. `format` only picks
a form control.

**Events go to the published version.** `emit` and `emitTriggerEvent` find
the root in the active deployment, never in the draft, and resolve once the
event is durably accepted or declined:

- `{ accepted: true, runId, duplicate }`, or `dispatchId` when another Host
  runs it;
- `{ accepted: false, reason }`, for example `not-deployed`, `paused` or
  `ambiguous-trigger`.

Passing `eventId`, the source's own id of the event, makes a second delivery
of the same event return the first run with `duplicate: true`.

**A source that does not start is reported.** `start` runs once per published
root. When it throws, or no running plugin provides the version, publishing
shows which root failed and offers a retry that starts only those.

**Workflow hooks only observe.** They need `workflow:read`, each plugin gets
its own copy of the payload, and steps inside loops are reported with
`run.iterations`.

**A WASM plugin** contributes what its manifest declares. The guest is the
source of its triggers and calls `workflow.emit-event`; the payload must be
JSON. Since contract 0.2.2, `workflow.emit-trigger-event` also takes the trigger
node and the event id, and answers with the run, like `emit` does for a
JavaScript plugin.

**A published workflow app** may only use contributions its plugins declare
in `manifest.workflows`, because the release locks plugins by their manifest.

## References

- `lib/plugin/contracts/plugin-points.ts` — `CANONICAL_RUNTIME_POINTS`
- `types/plugin/plugin-workflow.ts` — definition types
- `lib/workflow/nodes/registry.ts` — subscribe / unregister
- `lib/workflow/triggers/registry.ts` — trigger lifecycle
- `lib/workflow/nodes/catalog.ts` — plugin catalog hot-merge
- `lib/plugin/core/context.ts` — `createWorkflowAPI`
- `components/workflow/editor/node-search-sidebar.tsx` —
  `useSyncExternalStore` integration
- ADR 0011 — visual workflow subsystem (foundation)
- ADR 0006 / 0016 — plugin system architecture
