/**
 * Visual workflows — n8n-style graph orchestration over cognia-next runtime
 * entities (Characters, Agent Teams, Skills, Twins, Connectors, MCP, Plugins).
 *
 * NOT to be confused with the existing `./workflow.ts` — that file is the
 * higher-level WorkflowType / WorkflowDefinition system used by PPT
 * generation. This file is the data model for the visual graph editor and
 * its execution engine.
 *
 * Dexie schema v156 backs the definition, immutable deployment, execution,
 * event-log, and durable checkpoint planes. The core workflow tables are:
 *
 *   • `workflows`         — visual workflow definitions (graph + settings)
 *   • `workflowRuns`      — one row per execution (status, frozen snapshot)
 *   • `workflowRunEvents` — durable per-step event log (live-queried by UI)
 *   • `workflowVersions` / `workflowDeployments` / `workflowInvocations`
 *                         — immutable production authority and admission ledger
 *   • `workflowWaitpoints` / `workflowWaitEvents`
 *                         — CAS-controlled HITL/risk/event checkpoints
 *
 * The hybrid runtime split (Rust triggers + TS orchestration) is documented in
 * `docs/content/docs/adr/0011-workflows-subsystem.md`. The shapes here are the
 * wire format for both the editor (TS-only) and the IPC contract (TS ↔ Rust).
 */

import type { PlacementConstraint } from "../../lib/placement/types"

// ─────────────────────────────────────────────────────────────────────────────
// Node taxonomy. Namespaced as `<group>.<kind>` so plugin-contributed nodes
// can use their own prefix (e.g., `myplugin.action.foo`) without colliding.
// ─────────────────────────────────────────────────────────────────────────────

export type WorkflowNodeKind =
  // Triggers
  | "trigger.manual"
  | "trigger.cron"
  | "trigger.connector.inbound"
  // Non-message platform events (reaction added/removed, poke, request,
  // lifecycle) surfaced by the connector bus's `applySystemEvent`.
  | "trigger.connector.system"
  | "trigger.chat.message"
  | "trigger.webhook"
  | "trigger.integration.event"
  | "trigger.team"
  | "trigger.goal.completed"
  // Actions on cognia-next runtime entities
  | "action.character.send"
  | "action.character.create"
  | "action.character.update"
  // Full tool-enabled agent turn (sidecar on desktop; text-only fallback on
  // web). User-placeable — the workflow-native "ask an agent" primitive.
  | "action.agent.turn"
  // Goal lifecycle actions (mirrors lib/plugin/api/goal-api.ts over
  // GoalRuntime so workflow nodes preserve redaction, guardrails, events, and
  // terminal fan-out side effects).
  | "action.goal.create"
  | "action.goal.get"
  | "action.goal.list"
  | "action.goal.events"
  | "action.goal.updateObjective"
  | "action.goal.pause"
  | "action.goal.resume"
  | "action.goal.stop"
  | "action.goal.preempt"
  | "action.goal.updateConfig"
  | "action.goal.decomposeSubgoals"
  | "action.goal.toggleSubgoal"
  | "action.goal.clearSubgoals"
  | "action.goal.delete"
  | "action.goal.analytics"
  | "action.goal.template.list"
  | "action.goal.template.createGoal"
  | "action.goal.template.upsert"
  | "action.goal.template.favorite"
  | "action.goal.template.delete"
  | "action.team.run"
  | "action.team.create"
  | "action.team.update"
  | "action.team.task.dispatch"
  // Blocking lead review of a task's work (ADR-0071). Synthesizer-emitted only,
  // never placed by users in the editor.
  | "action.team.task.review"
  | "action.team.reconcile"
  // Agent-team surface exposure (multi-bot orchestration): auto-compose a
  // team from an objective, query team state/results mid-workflow, delegate
  // to twin/background/external/team, and post into the team blackboard.
  | "action.team.compose"
  | "action.team.status"
  | "action.team.delegate"
  | "action.team.message"
  // User-placeable plan lifecycle actions (ADR-0045). These expose the
  // AgentPlan runtime and DB readers without going through the synthesized
  // per-step dispatch node below.
  // Issue tracker (spec 2026-09-06 D9): the same operations the /issue
  // command, ctx.issues and the External Bridge expose, through
  // `lib/issues/service.ts`.
  | "action.issue.create"
  | "action.issue.get"
  | "action.issue.list"
  | "action.issue.update"
  | "action.issue.assign"
  | "action.issue.comment"
  | "action.issue.label"
  | "action.plan.create"
  | "action.plan.get"
  | "action.plan.list"
  | "action.plan.events"
  | "action.plan.updateDraft"
  | "action.plan.approve"
  | "action.plan.reject"
  | "action.plan.refine"
  | "action.plan.pause"
  | "action.plan.resume"
  | "action.plan.cancel"
  | "action.plan.delete"
  | "action.plan.run"
  | "action.plan.setStepStatus"
  // Native scheduler task actions. These wrap lib/scheduler TaskScheduler so
  // workflows can manage existing scheduled-task capability directly.
  | "action.scheduler.task.create"
  | "action.scheduler.task.get"
  | "action.scheduler.task.list"
  | "action.scheduler.task.update"
  | "action.scheduler.task.pause"
  | "action.scheduler.task.resume"
  | "action.scheduler.task.delete"
  | "action.scheduler.task.runNow"
  | "action.scheduler.task.executions"
  | "action.scheduler.task.backfill"
  | "action.scheduler.task.export"
  | "action.scheduler.task.import"
  | "action.scheduler.status"
  | "action.scheduler.statistics"
  | "action.scheduler.upcoming"
  | "action.scheduler.executions.recent"
  | "action.scheduler.execution.get"
  | "action.scheduler.event.trigger"
  // Unified Plan Execution Hub (ADR-0045). Synthesizer-emitted only: one per
  // PlanStep. Looks up the per-run PlanRunContext and executes the step by its
  // `kind` (agent_turn / approval_gate / sub_workflow / tool_call /
  // teammate_dispatch). Not placed by users in the editor.
  | "action.plan.step.dispatch"
  | "action.skill.invoke"
  | "action.skill.upsert"
  | "action.twin.ingest"
  // Workflow-native knowledge production stages. Content-bearing handoffs
  // use encrypted run-scoped artifacts rather than workflow event payloads.
  | "knowledge.source"
  | "knowledge.parse"
  | "knowledge.transform"
  | "knowledge.chunk"
  | "knowledge.embed"
  | "knowledge.index"
  | "knowledge.publish"
  // One ranked search over workspace knowledge, knowledge bases, a twin and
  // code (ADR-0115 §12): the retrieval module's own search.
  | "retrieval.search"
  // Autonomous long-term memory (lib/memory): hybrid recall + explicit store.
  | "action.memory.store"
  | "action.connector.send"
  | "action.connector.draft"
  // Fine-grained connector feedback ops (multi-bot round 3): react to /
  // delete a platform message by id, and block until a reply arrives in a
  // conversation (the workflow-side feedback loop for IM sends).
  | "action.connector.reaction"
  | "action.connector.delete"
  // Forward / merge-forward an existing message to another conversation.
  | "action.connector.forward"
  | "action.connector.waitReply"
  // Human-in-the-loop gate (ADR 0061 P2): blocks until a human approves or
  // rejects — desktop notification action, or a paired device via the
  // `workflow_approval_respond` RPC. Routes downstream via decision handles.
  | "action.approval.request"
  // Durable multi-field, multi-action Human Input with any/all/quorum assignees.
  | "action.humanInput.request"
  // Native media (`crates/cognia-media`, FFmpeg). Tauri only, and honestly so:
  // the commands are raw `invoke` with no companion RPC arm and no manifest
  // descriptor, so they are unreachable from the brain, a companion and a
  // remote host. `applyEffect` / `addTransition` are absent because they are
  // no-ops in Rust today, and `export` because it reads up to 128 MiB over IPC.
  | "action.media.probe"
  | "action.media.frame"
  | "action.media.trim"
  | "action.media.concat"
  // Video generation (ADR-0205): a durable provider job whose video lands as a
  // file under AppData, so it chains into the four nodes above.
  | "action.media.generateVideo"
  // Image editing (ADR-0168's engine). Resize, crop, rotate and flip collapse
  // into one `transform`, because the engine already takes all four in one
  // pass and four nodes would be four lossy re-encodes.
  | "action.image.info"
  | "action.image.transform"
  | "action.image.adjust"
  | "action.image.convert"
  // Agent browser (ADR-0055 / 0072 / 0085). The engine is run-scoped: a graph
  // does not borrow whichever engine a React pane happened to bind, and never
  // takes over the page a person has open. `evaluate` is deliberately absent,
  // as are the five ops the embedded engine throws on.
  | "action.browser.open"
  | "action.browser.snapshot"
  | "action.browser.readPage"
  | "action.browser.act"
  | "action.browser.fillForm"
  | "action.browser.waitFor"
  | "action.browser.screenshot"
  | "action.browser.diagnostics"
  | "action.browser.replayFlow"
  // Search (ADR-0129). `query` runs the same engine and providers the command
  // palette does, through a React-free context; `messages` runs the chat
  // history engine, which needs no context at all.
  | "action.search.query"
  | "action.search.messages"
  // Conversations. `create` goes through `startSeededSession` (which wraps
  // `startNewSession`) rather than `createSession`, so a conversation a
  // workflow started is the same kind of object as one a person started, and
  // reaches a companion through the sync that already carries every other one.
  // No `delete`: an unattended graph removing a conversation someone saved is
  // a consent problem, and `archive` is the reversible one.
  | "action.session.create"
  | "action.session.get"
  | "action.session.list"
  | "action.session.appendMessage"
  | "action.session.update"
  | "action.session.archive"
  | "action.session.export"
  // Notification centre (ADR-0042). Distinct from `action.mobile.notify` (a
  // proxy addressed at one paired device) and from the approval / human-input
  // notifications (blocking gates carrying registered commands): these write a
  // durable row on the executing Host that nothing waits for.
  | "action.notify.send"
  | "action.notify.list"
  | "action.notify.resolve"
  // A message left in the desktop pet's conversation (ADR-0273 §10).
  | "action.pet.deliver"
  // Remote device steps (ADR 0061 P3): hub-side proxy executors dispatch to
  // a capable paired device via the remote-step broker and marshal the
  // device's output back into the run.
  | "action.mobile.camera"
  | "action.mobile.scanBarcode"
  | "action.mobile.location"
  | "action.mobile.share"
  | "action.mobile.notify"
  | "action.mcp.invokeTool"
  // An operation of an API the user imported (Settings, External services): one
  // that was reviewed as a read, and one that changes something.
  | "action.openapi.read"
  | "action.openapi.write"
  | "action.plugin.invoke"
  // Workspace filesystem. Addressed as (root, relPath) through
  // `lib/files/workspace-fs.ts`, so the Host canonicalises and range-checks
  // every path and a desktop routing to a remote Host reaches that Host's
  // disk. Text only: `fs_read_workspace_file` is `read_to_string` and this
  // seam has no binary read.
  | "action.fs.read"
  | "action.fs.write"
  | "action.fs.list"
  | "action.fs.stat"
  | "action.fs.search"
  | "action.fs.mkdir"
  | "action.fs.move"
  | "action.fs.copy"
  | "action.fs.delete"
  // Local Git (Source Control panel backend — ADR-0038)
  | "action.git.stage"
  | "action.git.commit"
  | "action.site.build"
  | "action.site.deploy"
  | "action.site.rollback"
  | "action.site.status"
  // Artifacts + Canvas (ADR-0139 surfaces, ADR-0158 storage). A flow can mint
  // an artifact, revise it, read it back and render it to bytes; deleting one,
  // and writing into an open Canvas buffer, stay out — see
  // `lib/workflow/nodes/artifacts/index.ts`.
  | "action.artifact.create"
  | "action.artifact.update"
  | "action.artifact.get"
  | "action.artifact.export"
  | "action.canvas.create"
  | "action.canvas.get"
  | "action.git.push"
  | "action.git.branch"
  // Stacked branches (ADR — stacks as first-class). Local git only: publishing
  // and merging a stack talks to a forge, which stays plugin territory.
  | "action.stack.list"
  | "action.stack.parent"
  | "action.stack.validate"
  | "action.stack.restack"
  | "action.stack.push"
  // Embedded code-server "Pro IDE" (ADR-0088 Phase 3). Addressing mirrors
  // `action.git.*`: an explicit `root`, else the bound Pro IDE, else a throw.
  | "action.editor.open"
  | "action.editor.reveal"
  | "action.editor.showDiff"
  | "action.editor.readActive"
  | "action.editor.applyEdit"
  | "action.editor.saveAll"
  // Desktop UI automation (provided by the automation subsystem — see
  // `docs/superpowers/specs/2026-05-12-ui-automation-subsystem-design.md`)
  | "action.desktop.listApps"
  | "action.desktop.getAppState"
  | "action.desktop.queryElements"
  | "action.desktop.expandElement"
  | "action.desktop.performAction"
  | "trigger.desktop.event"
  // Wave 3 — integrated terminal action. Runs a command in a dock tab
  // (or spawns a fresh tab), surfaces stdout / exit code downstream.
  // Reuses `lib/terminal/run-in-dock.ts` so the consent + tab gating
  // matches the chat affordance and the agent's MCP tool path.
  | "action.system.terminal"
  // Persistent terminal sessions — open once, run several commands in the
  // same shell/cwd, close (or let the orchestrator's run cleanup close).
  // Dock mode shares the consent gate with `action.system.terminal`;
  // `unattended: true` routes through the headless policy layer
  // (`lib/terminal/headless-exec.ts`).
  | "action.terminal.session.open"
  | "action.terminal.session.run"
  | "action.terminal.session.close"
  // Run a script file (.sh / .ps1 / .py / .js / …) under the right
  // interpreter — reuses `lib/terminal/script-runner.ts:detectScriptType`
  // for the extension → interpreter mapping; same dock / unattended gates
  // as `action.system.terminal`.
  | "action.terminal.script"
  // Dock parity nodes for the remaining `terminal_dock_*` actions: read the
  // recent-commands ring of a tab, or wait for the next OSC 633 command_end.
  | "action.terminal.readRecent"
  | "action.terminal.waitForExit"
  // Fires when a command finishes in a *user-spawned* dock tab (agent /
  // workflow-spawned tabs are excluded to prevent self-trigger loops).
  // TS-hook trigger — fan-out lives in `lib/terminal/command-trigger.ts`.
  | "trigger.terminal.command"
  | "trigger.issue.event"
  // Plan trail (ADR-0045). One kind with a `kinds[]` filter, the way
  // `trigger.issue.event` covers seven. Until this, `action.plan.*` had
  // seventeen nodes and nothing to react to one.
  | "trigger.plan.event"
  // A scheduled task settled (ADR-0128 / 0167). Fired from the settle point in
  // the scheduler's own `finally`, which is the only place that sees every
  // task type and every terminal status, failures included.
  | "trigger.scheduler.taskCompleted"
  // Content capture landed an item (ADR-0060). Payload is ids and
  // classification; the clipboard text rides only when the node asks and only
  // through the PII gate.
  | "trigger.capture.item"
  // A long-term memory was created (ADR-0069). Never carries the memory text.
  | "trigger.memory.written"
  // A watched path changed. The only one of the five backed by a Rust daemon,
  // because a `notify` watcher cannot survive a webview reload and this
  // trigger's whole point is to fire while the app sits in the tray. Its mute
  // window is what stops a workflow's own writes re-triggering it.
  | "trigger.file.watch"
  // Chained workflows (ADR-0081): fires when another workflow's run reaches a
  // terminal status (succeeded/failed). Emitted by the orchestrator through
  // `lib/workflow/runtime/workflow-completion-fanout.ts` with a chain-depth
  // guard + self-trigger protection, consumed via the TS-hook trigger index.
  | "trigger.workflow.completed"
  // AI primitives
  | "ai.prompt"
  | "ai.classify"
  | "ai.extract"
  | "ai.embed"
  | "ai.browserModel"
  // Flow control
  | "flow.branch"
  | "flow.switch"
  | "flow.split"
  | "flow.join"
  | "flow.loop"
  | "flow.wait"
  | "flow.set"
  | "flow.subworkflow"
  | "flow.break"
  | "flow.continue"
  // Terminal-failure catch (run-fallback safety net). Executes only when the
  // run hits a terminal failure (retries exhausted / errorPolicy=stop / no
  // error edge); its downstream is the recovery / notify path. Input is the
  // error envelope `{ stepId, message, code }`. See orchestrator's
  // terminal-failure block + `lib/workflow/runtime/failure-handler.ts`.
  | "flow.catch"
  // Data
  | "data.transform"
  | "data.aggregate"
  | "data.code"
  | "data.template"
  | "ocr.extract"
  // Eval (agent evaluation engine)
  | "eval.run"
  | "eval.gate"
  // I/O
  | "io.http"
  | "io.webhook.respond"
  | "io.output"
  | "io.answer"
  | "io.webClone"
  // Annotation
  | "annotation.note"
  | "annotation.group"
  // Ultracode orchestration patterns (ADR-0022 addendum). Higher-order
  // Agent-Team nodes that fan out tool-enabled teammate dispatches and apply a
  // quality pattern. Synthesizer-emitted only — not placed by users in the
  // editor. See `lib/squads/patterns/`.
  | "pattern.multi-modal-sweep"
  | "pattern.loop-until-dry"
  | "pattern.adversarial-verify"
  | "pattern.judge-panel"
  | "pattern.completeness-critic"
  | "pattern.synthesize"

export type WorkflowNodeCategory =
  "trigger" | "action" | "ai" | "flow" | "data" | "io" | "annotation"

const CATEGORY_BY_SEGMENT: ReadonlyMap<string, WorkflowNodeCategory> = new Map([
  ["action", "action"],
  ["ai", "ai"],
  ["flow", "flow"],
  ["data", "data"],
  ["knowledge", "data"],
  ["retrieval", "data"],
  ["io", "io"],
  // OCR extraction is a data-producing node (ADR-0024).
  ["ocr", "data"],
  // Eval nodes run / judge agent evaluations — a flavour of action.
  ["eval", "action"],
  // Ultracode pattern nodes are a flavour of action.
  ["pattern", "action"],
])

/**
 * The category a kind's name says. A plugin kind reads `<pluginId>.<kind>`, so
 * its own category segment comes later; one without any is an action, because
 * a plugin cannot contribute an annotation.
 */
export function workflowNodeCategory(kind: WorkflowNodeKind): WorkflowNodeCategory {
  const segments = kind.split(".")
  if (segments[0] === "trigger" || segments[0] === "annotation") return segments[0]
  for (const segment of segments) {
    const category = CATEGORY_BY_SEGMENT.get(segment)
    if (category) return category
  }
  return "action"
}

/**
 * The shape of a plugin-contributed kind: the plugin id's own characters, then
 * dotted segments that keep the case the plugin author wrote
 * (`acme.action.fetchPage`, `trigger.acme.newTicket`).
 */
const PLUGIN_NODE_KIND_PATTERN = /^[a-z0-9][a-z0-9_-]*(\.[A-Za-z0-9_-]+)+$/

/** Whether `kind` is a built-in kind or well-formed as a plugin's. */
export function isWorkflowNodeKind(kind: unknown): kind is WorkflowNodeKind {
  return (
    typeof kind === "string" &&
    ((WORKFLOW_NODE_KINDS as readonly string[]).includes(kind) ||
      PLUGIN_NODE_KIND_PATTERN.test(kind))
  )
}

/**
 * The full enumeration of node kinds. Useful for runtime iteration (e.g.,
 * the node search sidebar) without re-listing the union by hand.
 */
export const WORKFLOW_NODE_KINDS: readonly WorkflowNodeKind[] = [
  "trigger.manual",
  "trigger.cron",
  "trigger.connector.inbound",
  "trigger.connector.system",
  "trigger.chat.message",
  "trigger.webhook",
  "trigger.integration.event",
  "trigger.team",
  "trigger.goal.completed",
  "action.character.send",
  "action.character.create",
  "action.character.update",
  "action.agent.turn",
  "action.goal.create",
  "action.goal.get",
  "action.goal.list",
  "action.goal.events",
  "action.goal.updateObjective",
  "action.goal.pause",
  "action.goal.resume",
  "action.goal.stop",
  "action.goal.preempt",
  "action.goal.updateConfig",
  "action.goal.decomposeSubgoals",
  "action.goal.toggleSubgoal",
  "action.goal.clearSubgoals",
  "action.goal.delete",
  "action.goal.analytics",
  "action.goal.template.list",
  "action.goal.template.createGoal",
  "action.goal.template.upsert",
  "action.goal.template.favorite",
  "action.goal.template.delete",
  "action.team.run",
  "action.team.create",
  "action.team.update",
  "action.team.task.dispatch",
  "action.team.task.review",
  "action.team.reconcile",
  "action.issue.create",
  "action.issue.get",
  "action.issue.list",
  "action.issue.update",
  "action.issue.assign",
  "action.issue.comment",
  "action.issue.label",
  "action.plan.create",
  "action.plan.get",
  "action.plan.list",
  "action.plan.events",
  "action.plan.updateDraft",
  "action.plan.approve",
  "action.team.compose",
  "action.team.status",
  "action.team.delegate",
  "action.team.message",
  "action.plan.reject",
  "action.plan.refine",
  "action.plan.pause",
  "action.plan.resume",
  "action.plan.cancel",
  "action.plan.delete",
  "action.plan.run",
  "action.plan.setStepStatus",
  "action.scheduler.task.create",
  "action.scheduler.task.get",
  "action.scheduler.task.list",
  "action.scheduler.task.update",
  "action.scheduler.task.pause",
  "action.scheduler.task.resume",
  "action.scheduler.task.delete",
  "action.scheduler.task.runNow",
  "action.scheduler.task.executions",
  "action.scheduler.task.backfill",
  "action.scheduler.task.export",
  "action.scheduler.task.import",
  "action.scheduler.status",
  "action.scheduler.statistics",
  "action.scheduler.upcoming",
  "action.scheduler.executions.recent",
  "action.scheduler.execution.get",
  "action.scheduler.event.trigger",
  "action.plan.step.dispatch",
  "action.skill.invoke",
  "action.skill.upsert",
  "action.twin.ingest",
  "knowledge.source",
  "knowledge.parse",
  "knowledge.transform",
  "knowledge.chunk",
  "knowledge.embed",
  "knowledge.index",
  "knowledge.publish",
  "retrieval.search",
  "action.memory.store",
  "action.connector.send",
  "action.connector.draft",
  "action.approval.request",
  "action.humanInput.request",
  "action.media.probe",
  "action.media.frame",
  "action.media.trim",
  "action.media.concat",
  "action.media.generateVideo",
  "action.image.info",
  "action.image.transform",
  "action.image.adjust",
  "action.image.convert",
  "action.browser.open",
  "action.browser.snapshot",
  "action.browser.readPage",
  "action.browser.act",
  "action.browser.fillForm",
  "action.browser.waitFor",
  "action.browser.screenshot",
  "action.browser.diagnostics",
  "action.browser.replayFlow",
  "action.search.query",
  "action.search.messages",
  "action.session.create",
  "action.session.get",
  "action.session.list",
  "action.session.appendMessage",
  "action.session.update",
  "action.session.archive",
  "action.session.export",
  "action.notify.send",
  "action.notify.list",
  "action.notify.resolve",
  "action.pet.deliver",
  "action.mobile.camera",
  "action.mobile.scanBarcode",
  "action.mobile.location",
  "action.mobile.share",
  "action.mobile.notify",
  "action.connector.reaction",
  "action.connector.delete",
  "action.connector.forward",
  "action.connector.waitReply",
  "action.mcp.invokeTool",
  "action.openapi.read",
  "action.openapi.write",
  "action.plugin.invoke",
  "action.fs.read",
  "action.fs.write",
  "action.fs.list",
  "action.fs.stat",
  "action.fs.search",
  "action.fs.mkdir",
  "action.fs.move",
  "action.fs.copy",
  "action.fs.delete",
  "action.git.stage",
  "action.git.commit",
  "action.site.build",
  "action.site.deploy",
  "action.site.rollback",
  "action.site.status",
  "action.artifact.create",
  "action.artifact.update",
  "action.artifact.get",
  "action.artifact.export",
  "action.canvas.create",
  "action.canvas.get",
  "action.git.push",
  "action.git.branch",
  "action.stack.list",
  "action.stack.parent",
  "action.stack.validate",
  "action.stack.restack",
  "action.stack.push",
  "action.editor.open",
  "action.editor.reveal",
  "action.editor.showDiff",
  "action.editor.readActive",
  "action.editor.applyEdit",
  "action.editor.saveAll",
  "action.desktop.listApps",
  "action.desktop.getAppState",
  "action.desktop.queryElements",
  "action.desktop.expandElement",
  "action.desktop.performAction",
  "trigger.desktop.event",
  "action.system.terminal",
  "action.terminal.session.open",
  "action.terminal.session.run",
  "action.terminal.session.close",
  "action.terminal.script",
  "action.terminal.readRecent",
  "action.terminal.waitForExit",
  "trigger.terminal.command",
  "trigger.issue.event",
  "trigger.plan.event",
  "trigger.scheduler.taskCompleted",
  "trigger.capture.item",
  "trigger.memory.written",
  "trigger.file.watch",
  "trigger.workflow.completed",
  "ai.prompt",
  "ai.classify",
  "ai.extract",
  "ai.embed",
  "ai.browserModel",
  "flow.branch",
  "flow.switch",
  "flow.split",
  "flow.join",
  "flow.loop",
  "flow.wait",
  "flow.set",
  "flow.subworkflow",
  "flow.break",
  "flow.continue",
  "flow.catch",
  "data.transform",
  "data.aggregate",
  "data.code",
  "data.template",
  "ocr.extract",
  "eval.run",
  "eval.gate",
  "io.http",
  "io.webhook.respond",
  "io.output",
  "io.answer",
  "io.webClone",
  "annotation.note",
  "annotation.group",
  "pattern.multi-modal-sweep",
  "pattern.loop-until-dry",
  "pattern.adversarial-verify",
  "pattern.judge-panel",
  "pattern.completeness-critic",
  "pattern.synthesize",
] as const

// ─────────────────────────────────────────────────────────────────────────────
// Definition shape — what gets serialized to JSON / Dexie / the workflow JSON
// export format. Modeled on n8n with two simplifications: flat edges (no
// per-output-type nested map) and expression strings for variable passthrough.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Top-level shape version. Bumped on breaking changes to the JSON shape; only
 * the current version is accepted. The optional `variables` map added
 * alongside the Settings tab is additive so it does NOT require a version bump.
 */
export type VisualWorkflowSchemaVersion = 2

/**
 * The visual workflow definition. Named `VisualWorkflow` (not
 * `WorkflowDefinition`) to avoid colliding with the PPT-generation
 * `WorkflowDefinition` already exported from `./workflow.ts`.
 */
export interface VisualWorkflow {
  /** Stable surrogate id; never reuse across renames. */
  id: string
  schemaVersion: VisualWorkflowSchemaVersion
  name: string
  description?: string
  /** Optional emoji or lucide icon name for the library card. */
  icon?: string
  tags?: string[]
  isTemplate?: boolean
  isBuiltIn?: boolean
  /**
   * Optional complexity hint used by the templates picker to group / filter
   * built-in examples. Author-supplied; not derived. Templates without a
   * value fall through to the picker's default bucket.
   */
  complexity?: "starter" | "intermediate" | "advanced"
  /**
   * Library folder this workflow lives in. `ROOT_FOLDER_ID` ("root") = the
   * library root. Stored as a non-null sentinel string (never `null`/
   * `undefined`) so Dexie's `where("folderId")` range queries can index it —
   * IndexedDB cannot match null keys. See `types/workflow/folder.ts`.
   */
  folderId?: string
  createdAt: number
  updatedAt: number
  nodes: WorkflowNode[]
  edges: WorkflowEdge[]
  settings: WorkflowSettings
  /** Refs only — never values. Resolved at run time from the keychain. */
  credentials?: Record<string, WorkflowCredentialRef>
  /**
   * Author-time environment variables, referenced in expressions as
   * `{{ $vars.KEY }}`. Distinct from `staticData` (run-mutable). Keys must be
   * valid identifiers so they resolve through the expression tokenizer.
   */
  variables?: Record<string, string>
  /** UI-only test data pinned per node so the inspector can replay outputs. */
  pinData?: Record<string, unknown>
  /** Cross-run mutable state. Persisted on the workflow row, not snapshots. */
  staticData?: Record<string, unknown>
  /** Last saved canvas viewport so reopening lands the user where they were. */
  viewport?: WorkflowViewport
  /**
   * Declared call interface (D5). When present the workflow can be published as
   * a typed callable unit — an agent tool, a typed `flow.subworkflow` target,
   * and a skill-catalog entry. Stored as serializable JSON Schemas; the canvas
   * `trigger.manual` input + `io.output` node edit them. Interface (schema) is
   * declared separately from implementation (the graph).
   */
  interface?: WorkflowInterface
  /** Set when the workflow has been published as a callable unit. */
  published?: WorkflowPublication
  /**
   * Runtime pause overrides for this workflow's PUBLISHED triggers, keyed by
   * trigger node id → epoch ms the pause was set. Not part of the graph: it
   * is stripped from every version, kept across editor saves, written only
   * through `lib/workflow/runtime/trigger-pauses.ts` (the Scheduler's and
   * the phone's pause/resume), and honoured by every trigger sync — a paused
   * cron or webhook stays registered disabled, so resuming needs no
   * republish and a publish or boot reconcile cannot silently resume it.
   */
  triggerPauses?: Record<string, number>
  /**
   * Per-trigger runtime cron watermark and missed-slot summary, keyed by
   * trigger node id. Host runtime state outside the graph (like
   * {@link triggerPauses}): stripped from immutable versions, preserved across
   * editor saves, and written only by `lib/workflow/runtime/cron-catchup.ts`.
   */
  triggerCronState?: Record<string, WorkflowCronTriggerRuntimeState>
  /**
   * Set on a workflow compiled from another definition (ADR-0254 §2). The
   * source stays the definition: the row is regenerated whenever the source's
   * content hash changes, so it is stored {@link readOnly}. Duplicating it
   * ("detach") yields an ordinary workflow without this field.
   */
  derivedFrom?: WorkflowDerivation
  /**
   * Ordinary writes (editor save, patch, trigger edits, publish) are refused.
   * Only the compiler that owns {@link derivedFrom} rewrites the row. Folder
   * and tag changes still apply: they organise the library, not the graph.
   */
  readOnly?: boolean
}

/** Summary of the most recent missed-slot reconciliation for a workflow cron trigger. */
export interface WorkflowCronMissedSummary {
  /** Epoch ms when reconciliation observed the missed slots. */
  at: number
  /** Catch-up policy applied during reconciliation. */
  policy: "skip" | "latest" | "bounded-all"
  /** Missed slots detected since the previous watermark. */
  missedCount: number
  /** The count stopped at its cap: at least this many slots were missed. */
  missedCountIsLowerBound?: boolean
  /** Scheduled slot timestamps dispatched for catch-up execution. */
  replayedSlots: number[]
  /** Sample of missed slot timestamps dropped because `catchupWindowMs` expired. */
  expiredSlots: number[]
  /** Sample of fresh missed slot timestamps skipped or coalesced by policy. */
  skippedSlots: number[]
  /** Primary terminal reason when one or more slots were not executed. */
  reason?: "missed-run-skipped" | "catchup-window-expired" | "missed-run-coalesced"
}

/** Durable per-account runtime state for one published `trigger.cron` node. */
export interface WorkflowCronTriggerRuntimeState {
  /**
   * Last slot or reconciliation instant (epoch ms) already accounted for: every
   * slot up to it was decided, or is still listed in `owedSlots`.
   */
  watermarkAt: number
  /** Canonical `${cron}\0${timezone}` key; changing the schedule resets the watermark. */
  scheduleKey: string
  /** Most recent scheduled slot (epoch ms) dispatched for this trigger. */
  lastTriggeredSlotAt?: number
  /**
   * Slots (epoch ms, oldest first) this Host accepted that no run or handoff
   * has durably admitted yet. A slot leaves the list when it is admitted or
   * refused for good, never when its run finishes.
   */
  owedSlots?: number[]
  /** Most recent missed-slot reconciliation outcome for workbench observability. */
  lastMissed?: WorkflowCronMissedSummary
}

/** Where a derived workflow came from (ADR-0254 §2). */
export interface WorkflowDerivation {
  /** A playbook skill whose `references/flow.yaml` was compiled. */
  kind: "playbook"
  skillId: string
  /**
   * Hash over everything the compiled graph depends on: the compiler version,
   * the playbook's flow text and name, and every inlined playbook's hash.
   */
  contentHash: string
  compilerVersion: number
  compiledAt: number
}

/** Typed input/output contract a published workflow exposes to callers. */
export interface WorkflowInterface {
  /** JSON object schema for the run payload (surfaces as `$trigger.payload`). */
  inputSchema?: Record<string, unknown>
  /** JSON object schema the terminal output must satisfy. */
  outputSchema?: Record<string, unknown>
}

/** Publication record: registers the 3 call surfaces (tool / subworkflow / skill). */
export interface WorkflowPublication {
  at: number
  /** Display-only slug; execution always uses the shared typed workflow runner. */
  toolName: string
  /** Immutable artifact selected by the production deployment. */
  versionId?: string
  /** Stable production deployment pointer. Optional only during legacy migration. */
  deploymentId?: string
  /** Revision of the pointer when this projection was written. */
  deploymentRevision?: number
}

export interface WorkflowNode<TParams = Record<string, unknown>> {
  /** Graph-local unique id (e.g., "n_start"). Stable across renames. */
  id: string
  type: WorkflowNodeKind
  /**
   * Parent container node id (e.g. a `flow.loop` container). Set on nodes
   * that live inside another node's sub-canvas; React Flow renders these with
   * `extent: 'parent'`. Undefined for top-level nodes.
   */
  parentId?: string
  /** Per-node-type schema version; nodes evolve their params shape via this. */
  typeVersion: number
  position: { x: number; y: number }
  data: WorkflowNodeData<TParams>
  /** React Flow v12 hydration-friendly: store on save, restore on load. */
  width?: number
  height?: number
}

/**
 * The index signature on the next interface is required so it satisfies
 * React Flow v12's `Node<TData extends Record<string, unknown>>` constraint
 * without forcing every consumer to widen at the boundary.
 */
/**
 * Per-node error handling (n8n/Dify parity). Lives in node SETTINGS (not
 * params — kind-agnostic), purely additive: nodes without it keep the legacy
 * behavior (workflow-level `settings.errorPolicy`, workflow retryDefaults).
 */
export interface WorkflowNodeErrorHandling {
  /** Per-node retry override; absent → workflow `settings.retryDefaults`. */
  retry?: {
    /** Extra attempts after the first failure (0 = no retry). */
    maxRetries: number
    retryIntervalMs: number
    backoff: "fixed" | "exponential"
    /** Cap for exponential mode. */
    maxIntervalMs?: number
  }
  /**
   * What to do when the step ultimately fails (after retries):
   *  - "fail"        — legacy: defer to the workflow-level errorPolicy.
   *  - "continue"    — output `{ error }` and RUN downstream (n8n semantics).
   *  - "errorBranch" — route to edges leaving the node's "error" handle.
   *  - "defaultValue"— substitute `defaultValue` as the output, run downstream.
   */
  onError?: "fail" | "continue" | "errorBranch" | "defaultValue"
  /** Static output used when `onError === "defaultValue"`. */
  defaultValue?: unknown
  /**
   * Per-node circuit breaker. After `threshold` consecutive failures of this
   * (workflowId, nodeId) pair, the breaker opens: subsequent attempts
   * fail-fast with a non-retryable `CircuitOpenError` for `cooldownMs`,
   * routing through the same onError / error-edge path. A success resets the
   * counter. State is process-local (`lib/workflow/runtime/circuit-breaker.ts`).
   * Absent → no breaker.
   */
  circuitBreaker?: {
    /** Consecutive failures that trip the breaker (≥1). */
    threshold: number
    /** How long the breaker stays open before a half-open retry (ms). */
    cooldownMs: number
  }
}

export interface WorkflowNodeData<TParams = Record<string, unknown>> {
  [key: string]: unknown
  /** User-visible label. Often the node type's default at create time. */
  label: string
  /** Per-node-kind params. Validated by the kind's zod schema in NodeRegistry. */
  params: TParams
  /** Optional sticky-note text shown beneath the node body. */
  notes?: string
  /** Map of param-path → credential ref id (e.g., {"apiKey": "cred_abc"}). */
  credentialRefs?: Record<string, string>
  /** Whether this node is currently disabled (skipped during runs). */
  disabled?: boolean
  /**
   * Provenance: `"ai"` if the node was authored by the workflow-AI
   * agent (via the `cognia-workflow-ai` plugin), `"user"` for manual
   * authoring, undefined for nodes that pre-date the field.
   */
  authoredBy?: "ai" | "user"
  /** Per-node error handling; absent = legacy "fail" behavior. */
  errorHandling?: WorkflowNodeErrorHandling
  /**
   * Canvas lock: when true the node cannot be dragged or resized (React Flow
   * `draggable: false`). Purely an editor affordance — does not affect runs.
   * Carried explicitly through `reactFlowToWorkflow` (field-by-field rebuild).
   */
  locked?: boolean
}

export interface WorkflowEdge {
  id: string
  source: string
  sourceHandle?: string
  target: string
  targetHandle?: string
  /** Optional label rendered on the edge (e.g., "true" / "false" for branch). */
  label?: string
  /** Optional author annotation on the connection (distinct from the label;
   * shown as a hover indicator on the canvas). Additive — no schema bump. */
  data?: { kind?: WorkflowEdgeKind; comment?: string }
}

export type WorkflowEdgeKind = "default" | "conditional" | "parallel" | "loop" | "error"

export interface WorkflowSettings {
  errorPolicy: "stop" | "continue" | "branch"
  /**
   * Placement for top-level asynchronous invocations. Legacy definitions omit
   * the field and validate to `colocate`, preserving the pre-placement runtime.
   */
  runOn?: PlacementConstraint
  /**
   * Auto-gate medium/high-risk nodes behind an approval wait (ADR-0070 Phase 3).
   *
   * Unlike `AgentTeamConfig.riskGating` and `GoalConfig.riskGating`, this is
   * **opt-in**: `undefined` means OFF. A workflow authored before ADR-0070 has
   * no field, and turning gating on retroactively would start pausing
   * (interactive) or failing (headless) automations users already rely on.
   * `createWorkflow` stamps `true` on newly created workflows, so new work is
   * gated and existing work is left exactly as it was.
   */
  riskGating?: boolean
  /**
   * Ceiling on the time one run may take. It covers the whole run: a resumed
   * run gets what is left, and time nobody drove it (the app was closed) is
   * not counted.
   */
  timeoutMs: number
  /**
   * Spend ceiling for one run, in USD, counted from the usage its steps report
   * (ADR-0254 §6). A budget, not an estimate: ADR-0232 estimates stay advisory.
   *
   * Declared on the run tree's ledger (ADR-0243 3B): every model call a step
   * makes reserves there before it starts, a call with no price under this USD
   * limit is refused, one that reports no usage is charged its whole hold, and
   * a refused or stopped call fails the run with `budget_exhausted`. A
   * sub-workflow draws on what its parent has left.
   * Set in the editor's settings tab, or from a playbook's `limits.maxBudgetUsd`.
   */
  maxCostUsd?: number
  /** How many runs of THIS workflow may execute concurrently. */
  concurrency: number
  /**
   * Per ADR-0022 §3.7. How many TOP-LEVEL steps of one run may be in flight.
   * It does not cap what runs inside them: a `flow.loop` takes one of these
   * slots however many items it works on, and those are capped by the loop's
   * `iterationConcurrency` and the process-wide gate of 16 shared by every
   * loop (`run-concurrency-gate.ts`). A run may therefore have more step
   * executions in flight than this number. Optional; absent values are
   * backfilled to {@link DEFAULT_MAX_CONCURRENCY} by the zod settings schema.
   * NOT the same as `concurrency`, which caps concurrent RUNS.
   */
  maxConcurrency?: number
  retryDefaults: WorkflowRetryPolicy
  /** Default cron timezone — falls back to AppSettings.timezone. */
  timezone?: string
  /**
   * Terminal-failure safety net. When a run fails terminally (retries
   * exhausted / errorPolicy resolves to stop with no handled branch):
   *  - `runCatchNodes` (default true): execute any `flow.catch` nodes + their
   *    downstream as a finalization phase before the run is marked failed.
   *  - `notify` (default false): append a `run_failed` NOTICE event so the UI
   *    can surface a toast / banner.
   * Absent → `{ runCatchNodes: true, notify: false }`.
   */
  onFailure?: {
    runCatchNodes?: boolean
    notify?: boolean
  }
}

export interface WorkflowRetryPolicy {
  attempts: number
  backoff: "exponential" | "fixed"
  baseMs: number
  /** Optional max backoff cap for exponential mode. */
  maxMs?: number
}

export interface WorkflowCredentialRef {
  id: string
  name: string
  /** Optional display kind ("anthropic_api_key", "telegram_bot_token", …). */
  kind?: string
}

export interface WorkflowViewport {
  x: number
  y: number
  zoom: number
}

// ─────────────────────────────────────────────────────────────────────────────
// Run lifecycle — separate from definitions.
// ─────────────────────────────────────────────────────────────────────────────

export type RunStatus =
  "pending" | "running" | "waiting" | "paused" | "succeeded" | "failed" | "cancelled"

/**
 * Trigger envelope — produced by triggers (manual button, cron daemon, webhook
 * receiver, connector inbound tap, chat-message hook). The orchestrator
 * accepts any TriggerEvent and decides whether to fan-out via a graph node.
 */
export interface TriggerEvent {
  workflowId: string
  /** Which trigger node kind produced this event. */
  kind: WorkflowNodeKind
  /** Exact workflow trigger-node id that produced this event. */
  triggerId?: string
  /** Free-form payload — chat message body, webhook headers/body, etc. */
  payload: unknown
  /**
   * When the occurrence happened (Rust mirror or webview Date.now()). A
   * scheduled trigger reports its slot, not when a host got to it.
   */
  originAt: number
  /**
   * The source's own id for this occurrence: a provider delivery id, a
   * platform message id. The same occurrence always carries the same key and
   * two occurrences never share one. Absent when the source gives none
   * (ADR-0224 A9).
   */
  occurrenceKey?: string
  /** Optional binding identifier — adapter id, conversation key, session id. */
  binding?: WorkflowTriggerBinding
}

export interface WorkflowTriggerBinding {
  adapterId?: string
  sessionId?: string
  /** Platform-native inbound message id used to anchor thread-native run streams. */
  sourceMessageId?: string
  conversationKey?: string
  characterId?: string
  /** Scopes a `trigger.goal.completed` subscription to a specific goal id. */
  goalId?: string
  /** Scopes a `trigger.team` subscription to a specific team id. */
  teamId?: string
}

/**
 * Origin of a run that did NOT come from the workflow's own trigger node.
 * Today this means a Claude tool invocation (`wf_run_workflow_by_name`) fired
 * from an IM session, or a desktop UI button, or an HTTP API call. Distinct
 * from `WorkflowTriggerBinding` (which describes the trigger node payload):
 * a manual run from IM has `triggerKind: "trigger.manual"` AND
 * `triggeredBy.source: "im"`. The execution bridge mirrors such runs into
 * `executionRuns` and the run-presentation runner projects them back to
 * `triggeredBy.conversationKey` through the governed outbound queue.
 */
export interface WorkflowTriggeredFrom {
  /**
   * `"chat"` = the main chat `/workflow` slash command; `"desktop"` = the
   * library card Run button. Both are surfaced by the global run-progress
   * toaster (`"ui"` — editor/run-list — keeps its own inline toasts).
   * `"schedule"` = a `workflow` scheduled task fired by the app scheduler
   * (`lib/scheduler/executors/workflow-executor.ts`); run history can then
   * tell a timed run from a human-initiated one. `"trigger"` = an automatic
   * event trigger (native cron / webhook / file watch, a TS event
   * subscription, a plugin trigger, or such an occurrence forwarded from
   * another Host): nobody chose to start the run, so the risk gate treats it
   * as headless (fail-closed) on every Host.
   */
  source: "im" | "ui" | "api" | "chat" | "desktop" | "schedule" | "bot" | "trigger"
  adapterId?: string
  conversationKey?: string
  sourceMessageId?: string
  deliveryTarget?: import("../connectors/event").ConversationDeliveryTarget
  sessionId?: string
  /** Run-scoped persona reference supplied by an IM conversation binding. */
  characterId?: string
  initiator?: {
    platformIdentityId?: string
    remoteUserId?: string
    displayName?: string
    /** Resolved principal/account stamp — see `ExecutionRunInitiator`. */
    principalId?: string
    accountId?: string
    /** True only when the request surface verified an OIDC member. */
    authenticated?: boolean
    /** Verified OIDC groups captured at admission for document ACL evaluation. */
    groupIds?: string[]
    /** App-local ownership key; never grants document permissions. */
    externalSubjectKey?: string
  }
  /**
   * Paired-device id of the companion caller (ADR-0060). Stamped server-side
   * from the verified device JWT — never client-supplied — so run history and
   * audit surfaces can answer "which device triggered this". Absent for runs
   * originating on the desktop itself.
   */
  deviceId?: string
  /** The schedules behind the run, when one started it. Its end starts none of them. */
  cause?: import("../scheduler/index").TaskCause
}

// ─────────────────────────────────────────────────────────────────────────────
// Dexie row shapes (what `lib/db/schema.ts` v22 stores).
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The `workflows` table row. Identical shape to `VisualWorkflow` — kept as
 * its own alias so callers reading the table can grep for the row type.
 */
export type WorkflowRow = VisualWorkflow

/**
 * Execution lease (ADR 0061 P4). Exactly one executor process may drive a
 * run: the lease is claimed before the first step and heartbeat-renewed
 * while the run is live, so a second process (crash-resume race, a future
 * cloud brain) backs off instead of double-executing. Additive +
 * non-indexed — no Dexie version bump.
 */
export interface WorkflowRunLease {
  /** Per-process executor id (`lib/workflow/runtime/run-lease.ts`). */
  ownerId: string
  claimedAt: number
  /** Epoch ms; a lease past this is stale and free to claim. */
  expiresAt: number
}

export type WorkflowRetryMode = "original-version" | "current-deployment" | "failed-step"

/** Author-selected policy at a workflow egress boundary. */
export type WorkflowPiiGateMode = "off" | "block" | "redact"

/** Boundary classes covered by the workflow PII egress policy. */
export type WorkflowEgressSink = "model" | "connector" | "remote-tool" | "local-tool"

/** Immutable relationship metadata shared by nested and retried runs. */
export interface WorkflowRunLineage {
  rootRunId: string
  /** Host calling execution run for an agent-tool launch, never workflow input. */
  authorityParentRunId?: string
  parentRunId?: string
  parentStepId?: string
  retryOfRunId?: string
  retryMode?: WorkflowRetryMode
  /**
   * How many triggered runs led to the run that called this one. A call hands
   * its caller's depth on, so that a loop over calls and triggers still ends.
   */
  chainDepth?: number
  /**
   * The run is part of a test someone made from a draft, as the draft's own run
   * or as one it called. Its end starts nothing.
   */
  preview?: true
  /**
   * The environment the workflows it calls come from, for a run that has no
   * deployment of its own: the handler of a published run that failed.
   */
  environment?: import("./deployment").WorkflowEnvironment
  /**
   * The work this run's steps belong to, when it began outside the run: in the
   * run it continues from a failed step, or in the step that called it. A step
   * keeps its operation id for as long as the scope and its own key stay.
   */
  operation?: {
    scope: string
    /** An earlier run may have done part of this work. */
    continues?: true
  }
}

/** Security provenance that must survive subflows and crash recovery. */
export interface WorkflowRunSecurityContext {
  piiEgressRequired: boolean
  sourceTriggerKind: WorkflowNodeKind
  /**
   * Parent IM ceiling for dynamic agent turns. Fixed workflow nodes retain
   * their deployment and node-level security policy.
   */
  permissionCeiling?: import("../agent/permission-ceiling").AgentPermissionCeiling
  /** Host-owned Bot causation; retained across recovery and completion fan-out. */
  botProvenance?: import("../bot/event").BotEventProvenanceV1
}

/**
 * Where a run came from, established by the Host when it admits the run and
 * kept for as long as the run exists: a restart resumes it in the same place,
 * for the same conversation. Nothing a workflow, a payload or a plugin says
 * changes it.
 */
export interface WorkflowRunOrigin {
  /** The conversation that started the run. */
  sessionId?: string
  /**
   * The directory the run works in: the conversation's own, which can be a
   * managed worktree, else the primary folder of the run's project. Absent when
   * there is none on this machine.
   */
  workspaceRoot?: string
  /**
   * The published version that runs. A failure handler carries the version it
   * recovers for, which its own run row does not name. Absent for a draft.
   */
  versionId?: string
  /**
   * Whether somebody was there to answer a question when the run started. False
   * for schedules, automatic triggers, bots and API calls.
   */
  attended: boolean
}

export interface WorkflowRunRow {
  id: string
  workflowId: string
  /** Immutable artifact used for this formal invocation. */
  versionId?: string
  /** Deployment pointer resolved before the run was admitted. */
  deploymentId?: string
  deploymentRevision?: number
  /** Formal ingress provenance; draft/editor runs intentionally omit it. */
  executionBinding?: import("./deployment").WorkflowExecutionBinding
  /** New runs always carry a W3C-compatible 128-bit trace id; legacy rows may omit it. */
  traceId?: string
  /** First-class parent/retry relationship; legacy rows may omit it. */
  lineage?: WorkflowRunLineage
  securityContext?: WorkflowRunSecurityContext
  /** Immutable child workflow/index versions resolved before formal admission. */
  dependencyLock?: import("./deployment").WorkflowDependencyLock
  /** Every version `dependencyLock` pins, at any depth. Indexed. */
  lockedVersionIds?: string[]
  /**
   * Owning workspace id — Workspace isolation column (Dexie v86). Workflow
   * DEFINITIONS stay profile-shared; only their RUN history is per-project.
   * Stamped from the active project at run start. See `lib/db/project-scope.ts`.
   */
  projectId?: string
  status: RunStatus
  /** Which trigger kind started this run. */
  triggerKind: WorkflowNodeKind
  /** Exact trigger-node id, when the producer identified one. */
  triggerId?: string
  triggerPayload: unknown
  triggerBinding?: WorkflowTriggerBinding
  /** Original producer timestamp; distinct from local run admission time. */
  triggerOriginAt?: number
  input?: unknown
  output?: unknown
  error?: WorkflowRunError
  startedAt: number
  completedAt?: number
  /**
   * Frozen workflow definition at run start. Editing the live workflow doesn't
   * retroactively change this run; re-runs from history use the snapshot.
   */
  workflowSnapshot: VisualWorkflow
  /** Highest stepId successfully completed; resume picks up at the next one. */
  lastCompletedStepId?: string
  /**
   * How many times an executor has taken the run: 1 at admission, one more
   * each time a resume enters it again. Workflow plugin hooks receive it.
   */
  attempt?: number
  /**
   * The bounds a DRAFT run was started with ("run from here", "run this step",
   * pin data, seeded upstream outputs, a catch sub-run). Kept on the row so a
   * crash resume replays the same bounded run instead of the whole graph.
   * Formal runs keep theirs on the invocation and never carry this.
   */
  draftScope?: WorkflowRunDraftScope
  /**
   * Small-model "work content" title summarising what this particular run did,
   * generated once on completion (see `lib/ai/generation/run-title-task.ts`).
   * Falls back to `workflowSnapshot.name` in the agent-runs view when absent.
   * Additive + non-indexed — no Dexie version bump.
   */
  title?: string
  /**
   * `true`/undefined while the run title is machine-managed; a manual rename
   * sets it `false` to opt out of (re)generation. Mirrors `ChatSession.titleAuto`.
   */
  titleAuto?: boolean
  /**
   * Origin metadata for runs whose `trigger.kind === "trigger.manual"` was
   * fired by an external surface (IM Claude tool, desktop button, HTTP API)
   * rather than the workflow's own trigger node. Drives IM-side progress
   * fan-out — see `lib/execution/workflow-bridge.ts` and
   * `lib/connectors/run-presentation/runner.ts`.
   */
  triggeredBy?: WorkflowTriggeredFrom
  /** Host-established provenance; absent on rows written before it existed. */
  origin?: WorkflowRunOrigin
  /**
   * Denormalised copy of `triggeredBy.source` (Dexie v91), promoted to a
   * top-level INDEXED column because Dexie cannot index nested object props.
   * Lets IM-scoped readers (`lib/workflow/runtime/risk-gate.ts`,
   * `execution-authority.ts`) watch only IM-triggered runs via
   * `.where("triggeredBySource").equals("im")` instead of scanning the whole
   * `workflowRuns` table on every run. Stamped at run creation and backfilled
   * for legacy rows (`triggeredBy?.source ?? "ui"`).
   */
  triggeredBySource?: string
  /** Execution lease (ADR 0061 P4) — see {@link WorkflowRunLease}. */
  lease?: WorkflowRunLease
  /**
   * Time executors spent on the run under earlier leases. A resumed run has
   * `settings.timeoutMs` minus this left; time nobody drove it is not counted.
   */
  drivenMs?: number
  /**
   * Epoch ms when a cancel was requested by a surface that could NOT abort
   * the run locally (the lease is held by another live executor). The lease
   * owner's heartbeat observes this and aborts. Additive + non-indexed.
   */
  cancelRequestedAt?: number
  /**
   * Epoch ms this run's executor released its lease on the way out.
   *
   * A desktop quitting mid-run used to leave a live lease behind, so the run
   * stayed unclaimable for the rest of the lease TTL even though its executor
   * was demonstrably gone. Stamping the release makes the handoff explicit —
   * whoever picks the run up can tell "the previous host stood down" from "the
   * previous host vanished", which are different stories in an audit.
   */
  releasedForHandoffAt?: number
  /**
   * The install that started this run, set by a browser or a phone only. Their
   * run table also holds copies of a paired Host's runs, so they continue the
   * runs that carry their own id and leave the rest alone. A Host drives its
   * whole table and sets none. Additive + non-indexed.
   */
  startedOnDeviceId?: string
  /**
   * Dead-letter / replay metadata (A3). All additive + non-indexed (no Dexie
   * version bump): the dead-letter panel queries the existing `status` index
   * for `"failed"` rows.
   *  - `acknowledgedAt`: epoch ms a user dismissed this failure (hides it from
   *    the dead-letter list).
   *  - `replayedByRunIds`: the runs that retried this one, oldest first.
   */
  acknowledgedAt?: number
  replayedByRunIds?: string[]
}

/** Which of its connections a finished step followed. */
export interface WorkflowStepRouting {
  /** Branch/switch decision (handle ids or labels the step selected). */
  decision?: string | string[]
  /** A handled failure: `"error"` follows only the error edges, `"halt"` none. */
  route?: "error" | "halt"
}

/** See {@link WorkflowRunRow.draftScope}. */
export interface WorkflowRunDraftScope {
  startStepId?: string
  restrictToStepIds?: string[]
  honorPinData?: boolean
  /** Upstream outputs the run was seeded with; they never re-execute. */
  seedOutputs?: Record<string, unknown>
  /** How each seeded step led on when it ran. */
  seedRouting?: Record<string, WorkflowStepRouting>
  /** A catch sub-run: its own failure must not run catch handlers again. */
  suppressCatch?: boolean
}

export interface WorkflowRunError {
  message: string
  stack?: string
  /** Which node raised the failure (if any — engine-level errors omit this). */
  nodeId?: string
  /** Whether the underlying error is retryable (per the node implementation). */
  retryable?: boolean
  /**
   * Discriminator for engine-level failure modes consumers may want to handle
   * differently from a generic node failure (e.g. `"timeout"` for wall-clock
   * expiry). Absent on ordinary executor errors.
   */
  code?: "timeout" | "aborted" | string
}

export type RunEventType =
  | "run_started"
  | "run_progress"
  | "step_started"
  | "step_completed"
  | "step_failed"
  | "step_skipped"
  | "run_log"
  | "run_completed"
  | "run_failed"
  | "run_cancelled"
  | "step.long_running.checkpoint"
  | "step.long_running.progress"
  // Streaming LLM output chunks (throttled via stream-sink; payload
  // `{ delta, seq }`). Presentation-only — resume reads the final output
  // from `step_completed`, never reassembles chunks.
  | "step_stream"
  // User-visible agent narration, kept separate from model reasoning and
  // coalesced by the runtime before presentation.
  | "step_commentary"
  // Token/cost usage snapshot for one step (payload = StepUsage).
  | "step_usage"
  // Emitted before each retry backoff wait (payload
  // `{ attempt, maxAttempts, delayMs, error }`).
  | "step_retrying"
  // A loop item failed and the loop's own item policy settled it (payload
  // `LoopItemError & { cacheKey }`). A resumed run keeps that outcome.
  | "loop_item_failed"

export type RunEventLogLevel = "debug" | "info" | "warn" | "error"

export interface WorkflowRunEventRow {
  id: string
  runId: string
  /** Durable per-run cursor. Present on v145+ rows; migration backfills history. */
  sequence?: number
  ts: number
  type: RunEventType
  /** Node id if the event is step-scoped; absent for run-scoped events. */
  stepId?: string
  level?: RunEventLogLevel
  payload?: unknown
}

// ─────────────────────────────────────────────────────────────────────────────
// Step execution — passed to `NodeExecutor.execute(ctx)` at run time.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Token/cost usage reported by an LLM-backed step. Persisted as the payload
 * of a `step_usage` event; aggregated per-run by the Runs UI.
 */
export interface StepUsage {
  /** Runtime-owned identity of one actual attempt; reports for it are cumulative snapshots. */
  stepExecutionId?: string
  inputTokens: number
  outputTokens: number
  totalTokens: number
  /** Prompt-cache READ tokens (billed at a discount). Absent ⇒ 0. */
  cacheReadTokens?: number
  /** Prompt-cache WRITE/creation tokens (billed at a premium). Absent ⇒ 0. */
  cacheCreationTokens?: number
  /** Provider that actually served the call (post-routing/fallback). */
  providerId?: string
  modelId?: string
  /** Estimated USD cost; undefined when no pricing is known for the model. */
  costUsd?: number
  /** False marks an incomplete/unpriced aggregate; it must not be repriced as an exact bill. */
  costKnown?: boolean
}

/**
 * Something outside the workflow that a step acts on: a device, an account, a
 * machine. The Host asks a person before a run may act on it and remembers the
 * answer, so a plugin names it instead of asking on its own.
 */
export interface WorkflowStepTarget {
  /**
   * Stable identity of the target, up to 200 characters. Another id is another
   * target and needs its own answer, so include whatever must not change
   * silently (a serial number, not "the connected device").
   */
  id: string
  /** What the person is asked about, such as "Pixel 8 (emulator-5554)". */
  label: string
  /** What the step does to it, in a few words. */
  action?: string
}

/**
 * Per-step execution context. The runtime constructs one of these per
 * `(runId, stepId)` pair and passes it to the registered NodeExecutor.
 */
export interface StepExecutionContext<TParams = Record<string, unknown>> {
  runId: string
  workflowId: string
  stepId: string
  /** Loop-container provenance for this concrete step execution. */
  iteration?: { loopId: string; iterationIndex: number }
  /**
   * Identity of this execution within the run when it differs from `stepId`:
   * the full loop-iteration key (nested loops included). Anything a step keys
   * per execution — an approval request, a checkpoint — must use
   * `stepKey ?? stepId`, or every iteration would share one.
   */
  stepKey?: string
  /** Formal run provenance, including the pre-admission dependency lock. */
  executionBinding?: import("./deployment").WorkflowExecutionBinding
  /** Parent/retry provenance shared with nested node executors. */
  lineage?: WorkflowRunLineage
  securityContext?: WorkflowRunSecurityContext
  /**
   * The workspace this run belongs to, stamped from the active project when the
   * run was admitted (the same value as `WorkflowRunRow.projectId`).
   *
   * Threaded onto the step so an executor that needs a directory can ask the
   * run rather than a UI store. A scheduled or headless run has no open panel,
   * so a store read there is not a fallback — it is an empty value dressed up
   * as one.
   */
  projectId?: string
  /** Where the run came from and the directory it works in. */
  origin?: WorkflowRunOrigin
  /** What the step may act on, once authorized; set when its node names a target. */
  target?: WorkflowStepTarget
  /**
   * Optional run-scoped agent-trace id. When set (e.g. by the eval workflow
   * target), AI nodes emit their LLM spans under this trace so the run can be
   * assembled via `queryByTrace`. Undefined for normal runs.
   */
  traceId?: string
  /** Resolved params after expression evaluation. */
  params: TParams
  /**
   * Outputs from upstream nodes, keyed by node id. The expression resolver
   * uses this map to evaluate `{{ $node['n_id'].field }}` references.
   */
  upstream: Record<string, unknown>
  /**
   * What reached this step over its own connections, keyed by node id. A step
   * that collects its inputs (a join, an aggregate) reads this: inside a loop,
   * `upstream` also holds `$item`, `$loop` and everything the loop itself can
   * see. The first steps of a loop's body receive what the loop received.
   * Absent when the two are the same.
   */
  inputs?: Record<string, unknown>
  /** Trigger payload (echoed from the run for trigger-aware nodes). */
  trigger: TriggerEvent
  /** AbortSignal that fires on workflow timeout / user cancel. */
  signal: AbortSignal
  /** Per-run logger; appends to `workflowRunEvents`. */
  log: (level: RunEventLogLevel, message: string, payload?: unknown) => void
  /**
   * The node's own credential bindings, verbatim from
   * `WorkflowNodeData.credentialRefs` — a map of slot name (e.g. `apiKey`) to
   * the id of a credential declared in `VisualWorkflow.credentials`. Values
   * are ref ids, never secrets: pass one to {@link resolveSecret} to read it.
   *
   * Lives on the node's `data`, NOT its `params`, which is why the executor
   * needs it handed over here — `params` carries only the authored fields.
   */
  credentialRefs?: Record<string, string>
  /**
   * The key behind a credential ref, for a request to `url`. Only keys entered
   * for a workflow step can be read, each for its own site: any other ref or
   * site throws. `undefined` when this machine has no such key.
   */
  resolveSecret: (refId: string, url: string) => Promise<string | undefined>
  /**
   * Push one streaming output delta (LLM token chunk). Buffered/throttled by
   * the runtime's stream sink before landing as `step_stream` events, so
   * executors may call this per token without write amplification. Absent
   * when the run surface doesn't render live output.
   */
  emitStream?: (delta: string) => void
  /**
   * Push user-visible mid-turn agent narration. This is distinct from
   * `emitStream` (the final answer) and never carries raw model analysis.
   */
  emitCommentary?: (delta: string) => void
  /**
   * Report token/cost usage for this step. Lands as a `step_usage` event;
   * reports within one actual attempt are cumulative snapshots. The runtime
   * stamps their identity; independent attempts/iterations accumulate separately.
   */
  reportUsage?: (usage: StepUsage) => void
}

/** What a step's provider found out about an attempt that left no result. */
export type WorkflowStepFinding =
  /** The work is done. The step takes `result` as its own and does not run again. */
  | { state: "done"; result: StepExecutionResult }
  /** Nothing was done and nothing is under way. The step may run again. */
  | { state: "not-done" }
  /** It cannot be told. Somebody has to look. */
  | { state: "unknown" }

/**
 * Result returned by a NodeExecutor. `decision` is set by branch/switch nodes
 * so the orchestrator knows which downstream edge to follow.
 */
export interface StepExecutionResult<TOutput = unknown> {
  output: TOutput
  /** Branch name(s) the orchestrator should follow. Used by branch/switch. */
  decision?: string | string[]
  /**
   * The step found nothing to do yet and left its work for a later pass under
   * the same run id. It completes this pass, and the next one runs it again
   * instead of replaying it.
   */
  putOff?: boolean
  /** Optional structured log entries. */
  logs?: Array<{ level: RunEventLogLevel; message: string; payload?: unknown }>
}

// ─────────────────────────────────────────────────────────────────────────────
// IPC contract — exact shapes used by `lib/workflow/runtime/tauri-bridge.ts`
// and `src-tauri/src/workflow/commands.rs`. Keep these in lockstep.
// ─────────────────────────────────────────────────────────────────────────────

export interface PersistRunStateInput {
  runId: string
  workflowId: string
  status: RunStatus
  lastStepId?: string
  /**
   * Frozen workflow definition; only included on first persist. Subsequent
   * persists omit the snapshot to keep the IPC payload small.
   */
  snapshot?: VisualWorkflow
}

export interface InFlightRunRow {
  runId: string
  workflowId: string
  lastStepId?: string
  snapshot: VisualWorkflow
  startedAt: number
}

export interface RegisterTriggerInput {
  workflowId: string
  triggerId: string
  kind: WorkflowNodeKind
  /** Absolute directory for `trigger.file.watch`. */
  fileWatchRoot?: string
  /** Include globs relative to the root. Empty watches everything under it. */
  fileWatchGlobs?: string[]
  fileWatchIgnoreGlobs?: string[]
  /** Honour the root's `.gitignore`. Defaults to true. */
  fileWatchRespectGitignore?: boolean
  /** created / modified / removed / renamed. Empty means any. */
  fileWatchEvents?: string[]
  fileWatchRecursive?: boolean
  fileWatchDebounceMs?: number
  /** Quiet required after the run acks before the watch re-arms. */
  fileWatchSettleMs?: number
  /** Emit one summary event for changes made while the process was down. */
  fileWatchCatchUpOnStart?: boolean
  fileWatchMaxFiresPerMinute?: number
  cron?: string
  /** IANA timezone used by the Rust cron daemon; absent means host local. */
  timezone?: string
  webhookPath?: string
  /**
   * The path of every webhook of the workflow, by trigger id. One that holds
   * this trigger's path and belongs elsewhere moves there in the same step.
   */
  webhookRoutes?: Readonly<Record<string, string>>
  /** HTTP method the receiver allows. Defaults to POST. */
  webhookMethod?: string
  /** Optional HMAC secret for X-Signature-256 verification. */
  webhookHmacSecret?: string
  /** HTTP status code returned to the caller. Defaults to 200. */
  webhookResponseStatus?: number
  /** Optional response body, sent as written. */
  webhookResponseBody?: string
  /**
   * True when this trigger leads to an `io.webhook.respond` node: the Rust
   * receiver then holds the inbound request open for the run's reply instead of
   * answering as soon as the run is admitted.
   */
  webhookAwaitResponse?: boolean
  /**
   * How long (ms) a held request waits for the reply before it is a 504 that
   * names the run. Absent / 0 = the Rust default (25 s).
   */
  webhookResponseTimeoutMs?: number
  /**
   * Header naming the sender's delivery id, which keys the run so a retried
   * delivery does not start a second one. Absent: `Idempotency-Key`.
   */
  webhookDeliveryIdHeader?: string
  binding?: WorkflowTriggerBinding
  enabled: boolean
}

// ─────────────────────────────────────────────────────────────────────────────
// Defaults — the editor and seed loaders use these when creating new entities.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The ONE in-run ready-set parallelism default. Four sources used to disagree
 * (zod: none, seed: 4, orchestrator: 1, editor: 1/4) — making the same
 * workflow sequential or 4-wide depending on whether its persisted `settings`
 * blob happened to carry the field. Every consumer now derives from this
 * constant: the zod settings schema backfills it at validation, so legacy
 * no-field workflows run 4-wide like new ones.
 */
export const DEFAULT_MAX_CONCURRENCY = 4

export const DEFAULT_WORKFLOW_SETTINGS: WorkflowSettings = {
  errorPolicy: "stop",
  runOn: { mode: "colocate" },
  timeoutMs: 600_000,
  concurrency: 1,
  maxConcurrency: DEFAULT_MAX_CONCURRENCY,
  retryDefaults: { attempts: 3, backoff: "exponential", baseMs: 1000, maxMs: 30_000 },
  onFailure: { runCatchNodes: true, notify: false },
}

export const DEFAULT_RETRY_POLICY: WorkflowRetryPolicy = {
  attempts: 3,
  backoff: "exponential",
  baseMs: 1000,
  maxMs: 30_000,
}

// ─────────────────────────────────────────────────────────────────────────────
// Editor-only NDV (node data view) shapes. These are NOT persisted and NOT part
// of the wire format — they are derived at render time by
// `lib/workflow/editor/node-io-data.ts` from the latest run's `step_completed`
// payloads overlaid with `VisualWorkflow.pinData`. Kept here so the resolver and
// its UI consumers share one definition (project rule: types live in `types/`).
// ─────────────────────────────────────────────────────────────────────────────

/** Where a piece of NDV data came from. `pin` wins over `run`; `none` = absent. */
export type NodeIoSource = "pin" | "run" | "none"

/** The selected node's resolved output for the Output tab. */
export interface NodeIoOutput {
  value: unknown
  /** True when the value came from `pinData` rather than a real run. */
  pinned: boolean
  source: NodeIoSource
}

/** One upstream node's contribution to the selected node's Input tab. */
export interface NodeIoInputEntry {
  upstreamNodeId: string
  upstreamLabel: string
  value: unknown
  source: NodeIoSource
}

/** Resolved input + output data for a single node, for the inspector NDV tabs. */
export interface NodeIoData {
  output: NodeIoOutput
  inputs: NodeIoInputEntry[]
}

/** Primitive/structural type tag used by the Schema view + drag-to-map rows. */
export type SchemaRowType =
  "string" | "number" | "boolean" | "object" | "array" | "null" | "undefined"

/**
 * One row of the Schema view — a flattened path into a node's output object.
 * `segments` is the structured accessor (e.g. `["items", 0, "id"]`) used to
 * build a node reference expression; `path` is its human display form
 * (e.g. `items[0].id`); `sample` is a short string preview of the value at
 * that path. Produced by `flattenSchema`.
 *
 * NOTE: there is intentionally NO `.out` wrapper — paths address the node's
 * raw output object exactly as the runtime stores it (`upstream[id]`), so a
 * dragged reference resolves correctly. See `lib/workflow/editor/expr-ref.ts`.
 */
export interface SchemaRow {
  segments: Array<string | number>
  path: string
  type: SchemaRowType
  sample: string
}

// ─────────────────────────────────────────────────────────────────────────────
// Two-level palette taxonomy (schemaVersion 2). The top-level
// `WorkflowNodeCategory` is derived from the kind prefix; `subcategory` is
// author-supplied catalog metadata (see `lib/workflow/nodes/catalog.ts`).
// Kept as a string (not a closed union) so plugin-contributed nodes can
// introduce their own subcategory without a type change. Known built-in
// values are listed in `BUILTIN_NODE_SUBCATEGORIES`.
// ─────────────────────────────────────────────────────────────────────────────

export type WorkflowNodeSubcategory = string

export const BUILTIN_NODE_SUBCATEGORIES = [
  "github",
  "desktop",
  "agent",
  "connectors",
  "logic",
  "loops",
  "parallel",
  "data",
  "io",
  "ai",
  "triggers",
  "system",
  "twin",
  "skills",
] as const

// ─────────────────────────────────────────────────────────────────────────────
// Loop container params (flow.loop) — the container sub-canvas authoring shape.
// ─────────────────────────────────────────────────────────────────────────────

export interface LoopNodeParams {
  mode: "forEach" | "times" | "while"
  /** forEach: expression resolving to an array to iterate. */
  source?: string
  /** times: iteration count (literal or expression). */
  times?: number | string
  /** while: per-iteration boolean expression, re-evaluated each round. */
  whileExpression?: string
  /**
   * while only — when the condition is checked relative to the body.
   * `"pre"` (default) is a classic while; `"post"` runs the body first and
   * checks AFTER each round (do-while: at least one iteration). Both timings
   * continue while truthy.
   */
  conditionTiming?: "pre" | "post"
  /**
   * Expression evaluated at the END of each iteration; its result is pushed
   * into the loop's `items[]` output. `$item`/`$loop` are in scope. When
   * omitted, the iteration index is collected instead.
   */
  output?: string
  /**
   * Max concurrent iterations for forEach/times. Default 1 (sequential).
   * Bounded at run time by the shared global in-flight gate.
   */
  iterationConcurrency?: number
  /**
   * forEach only — groups the source into sequential batches of this size
   * (n8n SplitInBatches semantics). Items INSIDE a batch still parallelize up
   * to `iterationConcurrency`; the next batch starts only when the previous
   * one fully drains. Unset/0 → one implicit batch (today's behavior).
   */
  batchSize?: number
  /** Hard cap on total iterations (defends against runaway while-loops). */
  maxIterations?: number
  /**
   * Container-level backstop for iteration errors that the child's own
   * error handling (errorBranch / continue / defaultValue) did NOT absorb:
   * `"fail"` (default) rejects the container — today's behavior;
   * `"continue-with-null"` preserves source alignment with a `null` item;
   * `"remove-failed"` records the failure and compacts it from `items[]`;
   * `"break"` records it and stops the loop with partial output.
   */
  onItemError?: "fail" | "continue-with-null" | "remove-failed" | "break"
}

/** One failed iteration collected by any non-failing `onItemError` policy. */
export interface LoopItemError {
  /** Global iteration index (source order). */
  index: number
  /** The forEach item, when applicable (undefined for times/while). */
  item?: unknown
  error: string
  errorType?: string
}
