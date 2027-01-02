---
title: ADR-0081 — Workflow callable-unit convergence & chained triggers
description: One shared typed runner backs every published workflow (no per-workflow ghost tools), workflow skills guarantee that runner in-session, and trigger.workflow.completed chains decoupled workflows with depth + self-trigger guards.
---

# ADR-0081 — Workflow callable-unit convergence & chained triggers

**Status**: Accepted (2026-07-17)

## Context

Publishing a workflow (ADR-0011, D5 in `lib/workflow/CONTEXT.md`) registers three call
surfaces: a typed agent tool, a typed `flow.subworkflow` target, and a skill-catalog
entry of `kind:"workflow"`. Two of these interfaces no longer matched the delivered behavior:

1. The generated skill body instructed the model to call a per-workflow `wf_<slug>`
   tool that **no code ever registers** — the real runner is the generic
   `wf_run_workflow_typed` (name-parameterized). Models enabling a workflow skill were
   pointed at a ghost tool.
2. Enabling a `kind:"workflow"` skill neither special-cased its rendering nor
   guaranteed the runner tool was present in the session — whether the graph was
   callable depended on the `cognia-workflow-ai` plugin happening to be enabled.
3. There was no native "workflow A finished → start workflow B" linkage. The only
   composition was `flow.subworkflow` (parent embeds child in its own run) and a
   narrow scheduler-task event path.

## Decision

1. **One shared typed runner, no per-workflow tools.** `wf_run_workflow_typed`
   (owned by `lib/workflow/publish/runner-tool.ts` — name + definition are the single
   source shared by the plugin registration and every other surface) is THE callable
   surface for published workflows. `published.toolName` (`wf_<slug>`) is display-only.
   The execution core lives in `lib/workflow/publish/run-workflow-typed-tool.ts`; the
   `cognia-workflow-ai` plugin registration is a thin wrapper over it.
2. **Graph-bodied skills self-heal and guarantee their runner.**
   `renderSkillsSection` / `renderSkillsCatalog` special-case `kind:"workflow"`:
   the body/catalog line is re-derived from the workflow name at render time
   (stale pre-fix bodies naming `wf_<slug>` are healed without a migration) and names
   the shared runner with the exact `{ "name": … }` call shape. The skills→tools
   projection in `lib/claude/build-options.ts` appends the runner manifest entry
   whenever a workflow skill is active and the plugin didn't provide it (post
   semantic-pruning, so it cannot be pruned), and `lib/claude/plugin-tool-ipc.ts`
   executes the shared core directly when plugin resolution misses.
   Amendment (2026-11-08, ADR-0250 §14): the guarantee is now the workflow module's tools
   contribution (`lib/workflow/agent-tools.ts`, `precedence: "fallback"`), offered when a
   workflow skill is active or at the `ultracode` tier; neither file above names the runner.
3. **`trigger.workflow.completed` chains decoupled workflows.** The orchestrator
   announces every real terminal state (succeeded/failed — including validation,
   preflight, and sort failures) through
   `lib/workflow/runtime/workflow-completion-fanout.ts`. Matching
   subscriptions (scoped by optional source `workflowId` and outcome `status`) are
   dispatched through the canonical trigger bridge with payload
   `{ workflowId, workflowName, runId, status, output?, error?, chainDepth }`.
4. **Loop/storm guards.** Chain depth is capped at `MAX_WORKFLOW_CHAIN_DEPTH` (10),
   inherited through the trigger payload (`chainDepth`); a workflow can never trigger
   itself, even via an unscoped subscription. Only a formal run (one admitted
   against an immutable deployment, so it carries an `executionBinding`) announces
   a completion: draft and editor runs, full previews included, never start
   published downstream workflows or bots. Catch sub-runs (`suppressCatch`) and
   partial runs (`startStepId` / `restrictToStepIds`) never announce either. A
   subscription names the workflow it listens to; that is an event source, not a
   dependency, so it is not locked at admission and unpublishing the source never
   blocks the subscriber's own entries.
5. **Event waits are real.** `flow.wait` event mode blocks on the in-process wake bus
   (`subscribeWake`) under a user-declared `eventKey` (or the run-scoped
   `runId:stepId` default) with an optional timeout; `wf_emit_workflow_event` is the
   agent-reachable wake source. Events firing before the subscription are dropped,
   not queued.

## Consequences

- A model enabling any published workflow skill can always execute the graph —
  the instruction, the manifest, and the execution fallback agree on one tool name.
- "A finished → run B" is expressed by dropping a `trigger.workflow.completed` node
  into B, without B being embedded in A's run, budget, or error policy.
- All cycles are now rejected at validation (see the companion topo-sort change):
  the old "authorized back-edge" tolerance validated graphs whose loops silently
  never iterated. Iteration is exclusively the `flow.loop` v2 container.
- The chain payload carries the source run's full output; consumers read it via
  `$trigger.payload.output` (or the trigger node's own passthrough output).

## Amendment (2026-12-23) — start inputs are read in one place

A manually started run received its inputs as the payload from IM, a paired device, the
scheduler and the editor, and under `payload.input` from the HTTP API, MCP, the typed runner,
apps and `flow.subworkflow`. One reference could not work everywhere, and the wrong one
resolved to nothing without an error.

- **`$trigger.payload.<field>` is the reference for a start input, from every entry point.**
  `withStartInputs` (`lib/workflow/runtime/start-inputs.ts`) puts the inputs on the payload the
  steps see when the run starts. The run row keeps the payload as the starter sent it, which
  retries, resume and app bindings read. The declared schema is checked against the same reading.
- **`$trigger.payload.input.<field>` keeps working** for workflows saved with it, whichever way
  they are started.
- **An input wins over what a starter records beside it** (`source`, `appId`, `depth`, …). Engine
  code reads those from the run row or the lineage: subworkflow depth is counted from the
  lineage, and `chainDepth` and `correlationId` are ignored on `trigger.manual`.
- **A start field named `input`** is read as `$trigger.payload.input` too. A workflow that
  declares one and is started through the API gets that field, no longer the whole input object.
- **The editor asks for declared inputs before it runs**, on the desktop, on the phone and
  against a paired Host (`workflow_preview_run` takes an optional `inputs`). So does the phone
  library's Run, for the published version's inputs (`runInputSchema`).
- **On a command line an input is `--field value`**, for `/workflow` in the chat and
  `/workflow run` in the terminal (`lib/workflow/definition/input-args.ts`). A value runs to the
  next `--field`; an unknown field or a value of the wrong type starts nothing. What the line
  leaves out is asked for in a form, and a lone `--` skips the form when nothing is required.

## Amendment (2027-01-02) — an environment and a chain hold across every way to start a run

A preview could start a published child whose own completion event reached production, and a
staging run was announced as if it were production. The chain guard counted triggers and
subworkflows apart, so a cycle that used both never reached its limit.

- **Preview is inherited.** `lineage.preview` marks everything a draft starts, children included,
  and a marked run announces nothing. A child of a staging run resolves its staging deployment.
- **Only production runs announce a completion.** `isFormalProductionWorkflowRun` decides for
  workflows, Bots and scheduled tasks alike.
- **One chain depth.** `chainDepthOfRun` (`lib/workflow/runtime/event-cause.ts`) reads the depth a
  trigger carried or the lineage inherited. Subworkflows pass it on.
- **The announcement is durable.** The transaction that ends the run adds a `workflow-completion`
  row to the host dispatch queue (`lib/workflow/runtime/workflow-completion-delivery.ts`), which
  replaces the fire-and-forget call. Listeners know the event by its run, so telling twice starts
  nothing twice.

## References

- `docs/plans/2026-07-16-workflow-linkage-remediation.md` — the audit that drove this.
- ADR-0011 (workflows subsystem), ADR-0022 (concurrency), ADR-0034 (error branches).
