/**
 * Type contracts for plugin-contributed workflow extensions.
 *
 * Plugins extend the visual workflow editor in two ways:
 * 1. Custom **node executors** (`PluginNodeDef`) — appear in the editor's
 *    Sidebar palette under a "Plugin nodes" group, scheduled by the
 *    orchestrator like any built-in.
 * 2. Custom **trigger sources** (`PluginTriggerDef`) — produce
 *    `TriggerEvent`s that wake workflows. The plugin owns the lifecycle
 *    of the long-running listener via `start` / `stop`.
 *
 * The runtime registers these via `PluginContext.workflow.register*`
 * (see `lib/plugin/core/context.ts`). Both definition kinds live behind
 * the `extension:workflow` permission gate — declared in
 * `lib/plugin/contracts/plugin-points.ts:CANONICAL_RUNTIME_POINTS`.
 *
 * See ADR 0017 for the full design.
 */

import type {
  StepExecutionContext,
  StepExecutionResult,
  WorkflowNodeCategory,
  WorkflowStepFinding,
  WorkflowStepTarget,
} from "../workflow/visual"
import type { CapabilityId } from "../../lib/platform/capabilities"
import type { NodeWorkflowReference } from "../../lib/workflow/nodes/catalog"
import type { PluginWorkspaceHandle } from "../../lib/plugin/workspace/acquire"
import type { PluginIconName } from "./plugin-icon"

/** What a plugin node receives beside the step itself. */
export interface PluginNodeContext extends StepExecutionContext {
  /**
   * Identity of this step's call into the plugin. Pass it to the APIs that ask
   * where a call works (`ctx.persistentProcesses.start`, `ctx.files.deliver`):
   * it stands for the run's directory and conversation.
   */
  invocationId?: string
  /**
   * The directory this run works in (`ctx.origin.workspaceRoot`) as a handle
   * for `ctx.workspace`. Needs `filesystem:read`. Rejects when the run has no
   * directory on this machine.
   */
  acquireRunWorkspace?: () => Promise<PluginWorkspaceHandle>
  /**
   * Identity of the work this step does, a UUID. It stays the same when the
   * step runs again for the same work: after a failed attempt, after a restart,
   * and in a run that continues a failed one from this step. Send it to a
   * service that does a request with a known key once, or store it with what
   * the step creates so that `findOutcome` can look for it. A new run of the
   * workflow, and another round of a loop, is other work with another id.
   */
  operationId?: string
}

/** Node executor function: a built-in one, plus what the Host adds for a plugin. */
export type PluginNodeExecuteFn = (ctx: PluginNodeContext) => Promise<StepExecutionResult>

/**
 * Name what a step is about to act on, from its resolved params. Only look
 * things up here: nothing has been authorized yet. `null` means this step
 * touches nothing that needs an answer.
 */
export type PluginNodeTargetFn = (
  ctx: PluginNodeContext
) => WorkflowStepTarget | null | Promise<WorkflowStepTarget | null>

/**
 * Say what an attempt of this step did that left no result. Only look things
 * up. Answer `done` when the work is there, with the result `execute` would
 * have returned, and `not-done` only when it cannot happen any more either.
 */
export type PluginNodeFindOutcomeFn = (ctx: PluginNodeContext) => Promise<WorkflowStepFinding>

/**
 * A node definition the plugin contributes to the workflow editor catalog.
 * The host namespaces `kind` with the plugin id at registration: the plugin
 * `acme.fetch` registering `"action.fetchPage"` provides
 * `"acme.fetch.action.fetchPage"`. Plugin authors write the short form
 * everywhere; only a saved workflow and a workflow template name the full one.
 */
export interface PluginNodeDef {
  /**
   * Unprefixed kind (e.g. `"action.fetchPage"`): dotted segments of letters,
   * digits, `-` and `_`.
   */
  kind: string
  /**
   * Definition version — bump when params schema changes incompatibly. A
   * workflow keeps the version its node was authored with, so register every
   * version you still support; each is its own params contract and executor.
   */
  typeVersion: number
  /**
   * Editor category. Most plugin nodes use `"plugin"` so they land in the
   * dedicated "Plugin nodes" group; advanced authors can pick a built-in
   * category to interleave with the host's nodes.
   */
  category: WorkflowNodeCategory | "plugin"
  /**
   * Display name in the catalog (palette / inspector / canvas). Used verbatim
   * as the fallback. To LOCALIZE it, ship `manifest.i18n.locales.<locale>` with
   * the UNPREFIXED key `"workflow.nodes.<kind>.label"` (the host prefixes it to
   * `plugin.<pluginId>.workflow.nodes.<kind>.label`, where `<kind>` is THIS
   * `kind` field). The editor resolves that overlay key per the active locale
   * and falls back to this string when no translation is registered. See
   * `lib/workflow/i18n/node-translate.ts:pluginNodeMessageKey`.
   */
  label: string
  /**
   * Short description shown in the catalog tooltip / inspector. Localize via
   * the UNPREFIXED key `"workflow.nodes.<kind>.description"` (same scheme as
   * `label` above).
   */
  description: string
  /** lucide-react icon name; falls back to `Box` when missing. */
  iconName: PluginIconName
  /** Search keywords beyond label/description. Optional. */
  keywords?: string[]
  /**
   * JSON Schema (draft-07) of the node's params. It draws the inspector form
   * when the plugin doesn't supply a custom config component, and it is the
   * executor's contract: the editor and publishing check what the author
   * wrote, and a step whose resolved params do not match fails before
   * `execute`. `format` only picks the form control and is not checked.
   */
  paramsSchema: Record<string, unknown>
  /** Default param values inserted when the node is dropped on the canvas. */
  defaultParams?: Record<string, unknown>
  /** The params that name another workflow, so an import can point them at its copy. */
  workflowRef?: NodeWorkflowReference
  /** Marks the node as desktop-only; the editor shows a `Desktop` badge. */
  desktopOnly?: boolean
  /**
   * Platform capabilities the executor needs at run time (ADR 0060) — see
   * `lib/platform/capabilities.ts`. Checked by the orchestrator's capability
   * preflight; without it a bare `desktopOnly` maps to `["shell"]`.
   */
  requires?: readonly CapabilityId[]
  /**
   * Whether `execute` may run again when an earlier attempt may have done its
   * work: it failed, ran out of time, or was cut off by a restart.
   *
   * - `true`: nothing is left twice. The step only reads, or it ends in the
   *   same state each time, or the service it calls does a repeated
   *   `ctx.operationId` once.
   * - `false`: every run does something again, such as sending a message.
   * - not set: taken as `false`, except that a retry the workflow's author sets
   *   on the step itself is followed.
   *
   * An error from `execute` with `retryable: true` says that this attempt did
   * nothing, and is tried again whatever is set here. A step that may not run
   * again and was cut off ends its run, until somebody has checked what it did.
   */
  retryable?: boolean
  /**
   * Asked instead of giving up on a step that may not run again. What it finds
   * decides: the work is taken as done, the step runs again, or it stays for a
   * person to check.
   */
  findOutcome?: PluginNodeFindOutcomeFn
  /** Per-node timeout (ms). Falls back to the workflow's default. */
  timeoutMs?: number
  /**
   * Set it when the step acts on something outside the workflow. The Host asks
   * for the target before `execute`:
   *
   * - with somebody there, it asks once per run and target, and the answer
   *   survives a restart;
   * - for a schedule or a trigger, the target must have been allowed beforehand
   *   for the published version that runs. Otherwise the step fails and says
   *   where to allow it.
   *
   * `execute` receives the authorized target as `ctx.target`. It should still
   * check that the target it reaches is that one.
   */
  target?: PluginNodeTargetFn
  /** The actual executor invoked by the orchestrator. */
  execute: PluginNodeExecuteFn
}

/**
 * Lifecycle handle returned by `PluginTriggerDef.start`. The host calls
 * `stop()` when the trigger is unregistered (plugin disable, workflow
 * delete, host shutdown) and waits ten seconds for it. Stop must be idempotent.
 */
export interface PluginTriggerHandle {
  stop(): Promise<void> | void
}

/** What identifies an emitted event. */
export interface PluginTriggerEmitOptions {
  /**
   * The event's own id at its source, such as a delivery or message id. A
   * second emission with the same id for the same trigger joins the run the
   * first one started. Without an id every emission is a new event.
   */
  eventId?: string
}

/** Why an emitted event started nothing. */
export type PluginTriggerRejection =
  /** The plugin has no live trigger of this kind at the version published. */
  | "not-registered"
  /** The source was stopped, or replaced by one with the node's new params. */
  | "stopped"
  /** The user muted this trigger for the workflow. */
  | "muted"
  /** The user paused the workflow or this trigger. */
  | "paused"
  /** The workflow has no active published version. */
  | "not-deployed"
  /** The published version has no enabled node of this kind (or with this id). */
  | "trigger-node-not-found"
  /** The published version has several; name one with `triggerId`. */
  | "ambiguous-trigger"
  /** The published version changed and no longer binds this trigger. */
  | "trigger-binding-invalid"
  /** The workflow's concurrency limit and queue are full; a later emission may pass. */
  | "at-capacity"
  /** The runtime failed to accept the event. */
  | "dispatch-failed"

/**
 * What the runtime did with an emitted event, known as soon as it is durably
 * accepted or declined. The run itself continues afterwards.
 */
export type PluginTriggerEmitResult =
  /** A run on this device; `duplicate` when an earlier event with this id started it. */
  | { accepted: true; runId: string; duplicate: boolean }
  /** Handed to the device the workflow is placed on, which starts the run. */
  | { accepted: true; dispatchId: string }
  | { accepted: false; reason: PluginTriggerRejection }

export interface PluginTriggerStartContext {
  /** The workflow this trigger feeds. */
  workflowId: string
  /** Exact trigger-node root this live source instance feeds. */
  triggerId: string
  /** Workflow author's per-instance trigger params. */
  params: Record<string, unknown>
  /**
   * Emit a trigger event for this exact trigger node. Resolves with what the
   * runtime did with it and never rejects, so a source that does not care can
   * ignore the result. Once `signal` is aborted it starts nothing.
   */
  emit(payload: unknown, options?: PluginTriggerEmitOptions): Promise<PluginTriggerEmitResult>
  /** Aborted on plugin teardown so long-poll loops can wind down cleanly. */
  signal: AbortSignal
  /** Plugin-scoped logger; lines flow through the host's audit log. */
  logger: PluginTriggerLogger
}

export interface PluginTriggerLogger {
  debug(message: string, data?: unknown): void
  info(message: string, data?: unknown): void
  warn(message: string, data?: unknown): void
  error(message: string, data?: unknown): void
}

export interface PluginTriggerDef {
  /**
   * Unprefixed kind, starting with `trigger.` (e.g. `"trigger.cronEx"`). The
   * host puts the plugin id after that segment: the plugin `acme.fetch`
   * provides `"trigger.acme.fetch.cronEx"`.
   */
  kind: string
  typeVersion: number
  /**
   * Catalog display name (fallback). Localize via the UNPREFIXED overlay key
   * `"workflow.nodes.<kind>.label"` in `manifest.i18n.locales` — the host
   * resolves `plugin.<pluginId>.workflow.nodes.<kind>.label` for triggers too
   * (the leading `trigger.` segment is preserved). See
   * `lib/workflow/i18n/node-translate.ts:pluginNodeMessageKey`.
   */
  label: string
  /** Catalog description (fallback). Localize via `"workflow.nodes.<kind>.description"`. */
  description: string
  iconName: PluginIconName
  paramsSchema: Record<string, unknown>
  defaultParams?: Record<string, unknown>
  /** See {@link PluginNodeDef.workflowRef}. */
  workflowRef?: NodeWorkflowReference
  desktopOnly?: boolean
  /**
   * Begin emitting events. Must return a handle whose `stop()` shuts the
   * source down. May be called multiple times (one start per workflow
   * binding); the host tracks each instance separately.
   */
  start(ctx: PluginTriggerStartContext): Promise<PluginTriggerHandle>
}

/** Manifest-side mirror of `PluginNodeDef` — `execute` is resolved at runtime. */
export interface PluginManifestNodeDef {
  kind: string
  typeVersion: number
  category: WorkflowNodeCategory | "plugin"
  label: string
  description: string
  iconName: PluginIconName
  keywords?: string[]
  paramsSchema: Record<string, unknown>
  defaultParams?: Record<string, unknown>
  desktopOnly?: boolean
  requires?: readonly CapabilityId[]
  /** See {@link PluginNodeDef.retryable}. */
  retryable?: boolean
  timeoutMs?: number
}

/** Manifest-side mirror of `PluginTriggerDef`. */
export interface PluginManifestTriggerDef {
  kind: string
  typeVersion: number
  label: string
  description: string
  iconName: PluginIconName
  paramsSchema: Record<string, unknown>
  defaultParams?: Record<string, unknown>
  desktopOnly?: boolean
}

/** Optional `workflows` block under `PluginManifest`. */
export interface PluginManifestWorkflowsBlock {
  nodes?: PluginManifestNodeDef[]
  triggers?: PluginManifestTriggerDef[]
}
