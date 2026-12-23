---
name: workflow-node
description: Add or change a Cognia visual workflow node or trigger end to end. Use when introducing a WorkflowNodeKind, executor, catalog entry, parameter schema, inspector form, handles, or trigger registration; covers parity tests, i18n, and runtime wiring.
---

# Adding a Workflow Node

A node kind touches type, catalog, params schema, executor, inspector config,
and i18n, in different files. Each step below names the test that fails when it
is missed.

## Checklist (do every step; verify with the named test)

1. **Kind + types** — add the union member and `WORKFLOW_NODE_KINDS` entry in
   `packages/plugin-contract/src/types/workflow/visual.ts`. Parameter types are inferred from
   `lib/workflow/nodes/params-schemas.ts` through `typed-params.ts`; extend the
   schema rather than hand-writing a duplicate params interface.
2. **Catalog entry** — `lib/workflow/nodes/catalog.ts`: label, category,
   inputs/outputs (multi-output nodes declare named output handles —
   routing is sourceHandle-first). Verify: `catalog.test.ts`.
3. **Params schema** — `lib/workflow/nodes/params-schemas.ts`
   (`PARAMS_SCHEMAS`): REQUIRED for every kind; `params-schemas.test.ts`
   enforces the kind list. Validation runs through `validate-params.ts`.
4. **Executor** — implement it in the matching family folder under
   `lib/workflow/nodes/` (e.g. `source-control/`, `data/`, `media/`) and call
   `registerNodeExecutor` there. A new family file must also be imported from
   `lib/workflow/nodes/built-ins/index.ts`, or nothing registers. A family owned
   by a feature module is contributed through that module's `workflowNodes`
   manifest entry instead (`lib/workflow/nodes/module-nodes.ts`). Verify:
   `executor-coverage.test.ts`, which fails on any kind without an executor.
5. **Inspector config** — add the form/schema mapping under
   `components/workflow/editor/inspector/` and the explicit entry in
   `node-config-registry.tsx`. Verify with `node-config-registry.test.tsx`. Its
   `INTENTIONAL_FALLBACKS` list holds the kinds only the synthesizer creates
   (`pattern.*`, `action.team.task.review`). A kind the palette offers needs a
   form and never belongs there.
6. **i18n** — node label/description keys in the split sources for BOTH
   locales (`i18n/messages/{en,zh-CN}/**`), then run `pnpm i18n:build`; the
   aggregate `en.json` / `zh-CN.json` are generated. `lib/workflow/i18n/`
   holds the wiring.
7. **Tests** — co-located executor test (happy path + error path + param
   validation). If the node calls Tauri/sidecar, mock at the transport
   seam, not the executor.

## Triggers (extra steps on top)

A trigger kind that is only in the catalog never fires, and nothing reports it.
Wire all of these:

- **Registration:** add the kind to `SYNCED_TRIGGER_KINDS` in
  `lib/workflow/runtime/webhook-bridge.ts` and to `workflow_register_trigger` in
  `crates/cognia-scheduling/src/workflow/commands.rs`. Rust rejects an unknown
  kind.
- **Source, one of two:**
  - an event raised in TypeScript: add the kind to `INDEXED_KINDS` in
    `lib/workflow/runtime/trigger-subscriptions.ts` and dispatch from the place
    the event happens
  - cron, webhook or file watch: the Rust router under
    `crates/cognia-scheduling/src/workflow/triggers/`, whose events reach the
    engine through `lib/workflow/runtime/trigger-bridge.ts`
- **Published workflows only:** the subscription index reads active production
  deployments, not drafts. Test with a published workflow.
- **A real dispatch:** cover one path from the event to an admitted run.

`lib/workflow/triggers/registry.ts` is for triggers contributed by plugins.

## Known traps

- **Read a node's output directly:** `$node['id'].field`. The runtime accepts
  `$node['id'].out.field` only so that older saved workflows keep running. Don't
  write it.
- **A misspelled field resolves to nothing, without an error.** Check references
  against what the executor returns. `lib/workflow/definition/seed-run.test.ts`
  runs every shipped template and fails on a reference that resolves to nothing.
- **Params evaluated once per list item** (`$item`) must be listed in
  `lib/workflow/nodes/shared/item-expressions.ts`. Otherwise the step executor
  resolves them before there is an item.
- `honorPinData` is opt-in for editor execution; production-style runs leave
  it false.
- `runSingleNode` uses `seedOutputs`/`restrictToStepIds` — reuse it for
  node-level debugging instead of inventing a runner.

## Verify

```bash
pnpm test -- lib/workflow/nodes
pnpm test -- components/workflow/editor/inspector
pnpm typecheck
pnpm lint:i18n
```
