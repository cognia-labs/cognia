/**
 * Webhook trigger bridge — extracts the `trigger.webhook` and `trigger.cron`
 * nodes from a workflow snapshot and registers / unregisters them with the
 * Rust side via `registerTrigger` / `unregisterTrigger`.
 *
 * The snapshot is always a PUBLISHED version's definition: every caller goes
 * through `projectWorkflowTriggerRegistrations`, which resolves the active
 * deployment and passes the draft row's pause overrides. Registering a draft
 * would arm a schedule admission then refuses (or runs the older version).
 * A shell without a native plane arms nothing and records who does.
 */

import { recordTriggerRegistration } from "./trigger-registration-health"
import type { VisualWorkflow, WorkflowNode } from "@cognia/plugin-contract/types/workflow/visual"
import {
  validateWorkflowCronExpression,
  validateWorkflowCronTimezone,
} from "@/lib/scheduler/cron-parser"
import {
  syncPluginTriggerInstances,
  unsyncPluginTriggerInstances,
} from "@/lib/workflow/triggers/lifecycle"
import {
  registerTrigger,
  unregisterTrigger,
  getWebhookUrl,
  type TriggerRegistrar,
} from "./tauri-bridge"
import { isLocalWorkflowHostRef } from "./local-host-ref"

interface FileWatchParams {
  root?: string
  globs?: string[]
  ignoreGlobs?: string[]
  respectGitignore?: boolean
  events?: string[]
  recursive?: boolean
  debounceMs?: number
  settleMs?: number
  catchUpOnStart?: boolean
  maxFiresPerMinute?: number
}

interface WebhookParams {
  path?: string
  method?: string
  hmacSecret?: string
  deliveryIdHeader?: string
  responseStatus?: number
  responseTemplate?: string
  responseTimeoutMs?: number
}

interface CronParams {
  cron?: string
  timezone?: string
}

const SYNCED_TRIGGER_KINDS = new Set<WorkflowNode["type"]>([
  "trigger.manual",
  "trigger.cron",
  "trigger.connector.inbound",
  "trigger.connector.system",
  "trigger.chat.message",
  "trigger.goal.completed",
  "trigger.webhook",
  "trigger.team",
  "trigger.desktop.event",
  "trigger.terminal.command",
  "trigger.workflow.completed",
  "trigger.plan.event",
  "trigger.scheduler.taskCompleted",
  "trigger.capture.item",
  "trigger.memory.written",
  "trigger.file.watch",
])

const syncedTriggersByWorkflow = new Map<string, Map<string, WorkflowNode["type"]>>()

/**
 * One sync or unsync per workflow at a time. Registrations await the native
 * plane; an unsync that ran meanwhile would drop the projection map, and the
 * late registration would then land in a map nothing tracks, leaving a live
 * cron / webhook / file watch no later sync can find to remove.
 */
const triggerOperationQueues = new Map<string, Promise<void>>()

function serializeTriggerOperation(workflowId: string, run: () => Promise<void>): Promise<void> {
  const previous = triggerOperationQueues.get(workflowId) ?? Promise.resolve()
  const next = previous.catch(() => undefined).then(run)
  const tail = next.catch(() => undefined)
  triggerOperationQueues.set(workflowId, tail)
  void tail.then(() => {
    if (triggerOperationQueues.get(workflowId) === tail) triggerOperationQueues.delete(workflowId)
  })
  return next
}

interface TriggerSyncOptions {
  signal?: AbortSignal
  /**
   * Trigger ids the operator paused (`VisualWorkflow.triggerPauses` on the
   * draft row). A paused cron or webhook is registered DISABLED — the cron
   * does not fire, the webhook answers 503 — and a paused file watch is not
   * armed, so resuming is one re-projection, never a republish.
   */
  pausedTriggerIds?: ReadonlySet<string>
}

/**
 * Push every trigger node in `workflow` to Rust. Uses the node id as the
 * trigger id so the registry stays stable across saves.
 *
 * The module retains the last successful projection so removed, disabled, or
 * kind-changed nodes are unregistered before the current projection is
 * upserted. Rust restarts with the desktop process, so rebuilding this map on
 * renderer boot is sufficient; every active workflow is synced at startup.
 */
export function syncWorkflowTriggers(
  workflow: VisualWorkflow,
  options: TriggerSyncOptions = {}
): Promise<void> {
  return serializeTriggerOperation(workflow.id, () => syncWorkflowTriggersNow(workflow, options))
}

async function syncWorkflowTriggersNow(
  workflow: VisualWorkflow,
  options: TriggerSyncOptions
): Promise<void> {
  if (options.signal?.aborted) return
  const triggers =
    workflow.isTemplate || workflow.isBuiltIn
      ? []
      : workflow.nodes.filter((node) => !node.data.disabled && SYNCED_TRIGGER_KINDS.has(node.type))
  const invalid: Array<{ node: WorkflowNode; error: unknown }> = []
  for (const node of triggers) {
    try {
      validateTriggerForSync(node)
    } catch (error) {
      invalid.push({ node, error })
    }
  }
  if (invalid.length) {
    // Do not leave an older valid schedule active after an invalid save.
    try {
      await unsyncWorkflowTriggersNow(workflow)
    } finally {
      for (const { node, error } of invalid) {
        recordTriggerRegistration({
          workflowId: workflow.id,
          triggerId: node.id,
          status: "failed",
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    throw invalid[0].error
  }

  const paused = options.pausedTriggerIds ?? new Set<string>()
  const previous = syncedTriggersByWorkflow.get(workflow.id) ?? new Map()
  syncedTriggersByWorkflow.set(workflow.id, previous)
  // A watch that must not be armed here (paused, or pinned to another Host)
  // is not desired at all: leaving it in the map kept a previously armed
  // watch registered after the workflow was paused or re-pinned.
  const armed = triggers.filter(
    (node) =>
      node.type !== "trigger.file.watch" || (!paused.has(node.id) && !watchesTheWrongDisk(workflow))
  )
  const desired = new Map(armed.map((node) => [node.id, node.type]))
  const staleIds = [...previous].flatMap(([triggerId, kind]) =>
    desired.get(triggerId) === kind ? [] : [triggerId]
  )
  await settleTriggerOperations(
    staleIds.map((triggerId) => unregisterWithHealth(workflow.id, triggerId))
  )
  if (options.signal?.aborted) return

  // A workflow with an `io.webhook.respond` node wants the receiver to hold
  // the inbound request open for a dynamic reply. Computed once and threaded
  // into every webhook trigger so the opt-in is implicit (no extra config).
  const awaitResponse = workflow.nodes.some((n) => n.type === "io.webhook.respond")
  await settleTriggerOperations(
    triggers.map(async (node) => {
      try {
        const status = desired.has(node.id)
          ? await syncOneTrigger(workflow.id, node, awaitResponse, !paused.has(node.id))
          : "skipped"
        if (status === "registered") previous.set(node.id, node.type)
        recordTriggerRegistration({ workflowId: workflow.id, triggerId: node.id, status })
      } catch (error) {
        // The daemon keeps what an earlier version registered when it refuses
        // the replacement, and would go on starting this version on that one's
        // terms. An unarmed trigger that says it failed is the safer state.
        await unregisterTrigger(workflow.id, node.id).then(
          () => previous.delete(node.id),
          () => undefined
        )
        recordTriggerRegistration({
          workflowId: workflow.id,
          triggerId: node.id,
          status: "failed",
          error: error instanceof Error ? error.message : String(error),
        })
        throw error
      }
    })
  )
  if (options.signal?.aborted) return
  const unserved = await syncPluginTriggerInstances(workflow)
  if (unserved.length > 0) throw new Error(unserved.join("; "))
}

function validateTriggerForSync(node: WorkflowNode): void {
  if (node.type === "trigger.file.watch") {
    // Checked here as well as in Rust, for the same reason the cron
    // expression is: a registration that will be refused should fail where the
    // author is standing, not later in a daemon nobody is looking at. Rust
    // remains the authority, and refuses the overbroad roots this cannot see.
    const root = ((node.data.params ?? {}) as FileWatchParams).root?.trim() ?? ""
    if (!root) {
      throw new Error("Cannot register a file watch with no root directory")
    }
    if (!root.startsWith("/") && !/^[a-zA-Z]:[\\/]/.test(root)) {
      throw new Error(
        `Cannot register a file watch on '${root}': the root has to be an absolute path`
      )
    }
    return
  }
  if (node.type !== "trigger.cron") return
  const expression = ((node.data.params ?? {}) as CronParams).cron ?? ""
  const validation = validateWorkflowCronExpression(expression)
  if (!validation.valid) {
    throw new Error(
      "Cannot register workflow cron '" +
        expression +
        "': " +
        (validation.error ?? "invalid expression")
    )
  }
  const timezone = cronTimezone(node.data.params as CronParams)
  const zone = timezone === undefined ? undefined : validateWorkflowCronTimezone(timezone)
  if (zone && !zone.valid) throw new Error(`Cannot register workflow cron: ${zone.error}`)
}

/** The daemon parses the name as given: a blank one means the Host's zone. */
function cronTimezone(params: CronParams): string | undefined {
  return params.timezone?.trim() || undefined
}

/**
 * A file watch registers on the machine whose daemon answers, which is this
 * one. A workflow pinned to a different Host would therefore watch the WRONG
 * disk and fire on churn that has nothing to do with its own run.
 *
 * Only a pin to ANOTHER Host is refused: a pin to `"local"` or to this Host's
 * own id is exactly where the watch belongs. `colocate` and `auto`
 * both mean "wherever this runs", and this is where it is running.
 */
function watchesTheWrongDisk(workflow: VisualWorkflow): boolean {
  const runOn = workflow.settings?.runOn
  return runOn?.mode === "pinned" && !isLocalWorkflowHostRef(runOn.ref)
}

async function syncOneTrigger(
  workflowId: string,
  node: WorkflowNode,
  awaitResponse: boolean,
  enabled: boolean
): Promise<TriggerRegistrar | "skipped"> {
  const baseInput = {
    workflowId,
    triggerId: node.id,
    kind: node.type,
    enabled,
  }
  const params = (node.data.params ?? {}) as Record<string, unknown>
  switch (node.type) {
    case "trigger.cron": {
      const cronParams = params as CronParams
      const expression = cronParams.cron ?? ""
      return registerTrigger({
        ...baseInput,
        cron: expression,
        timezone: cronTimezone(cronParams),
      })
    }
    case "trigger.webhook": {
      const webhookParams = params as WebhookParams
      return registerTrigger({
        ...baseInput,
        webhookPath: webhookParams.path,
        webhookMethod: webhookParams.method,
        webhookHmacSecret: webhookParams.hmacSecret,
        webhookResponseStatus: webhookParams.responseStatus,
        webhookResponseBody: webhookParams.responseTemplate,
        webhookAwaitResponse: awaitResponse,
        webhookResponseTimeoutMs:
          typeof webhookParams.responseTimeoutMs === "number"
            ? webhookParams.responseTimeoutMs
            : undefined,
        webhookDeliveryIdHeader: webhookParams.deliveryIdHeader?.trim() || undefined,
      })
    }
    case "trigger.file.watch": {
      // Only reached for a watch this Host should arm (see `armed` above):
      // the Host a run is pinned to installs its own from its own boot sync.
      const watchParams = params as FileWatchParams
      return registerTrigger({
        ...baseInput,
        fileWatchRoot: watchParams.root,
        fileWatchGlobs: watchParams.globs,
        fileWatchIgnoreGlobs: watchParams.ignoreGlobs,
        fileWatchRespectGitignore: watchParams.respectGitignore,
        fileWatchEvents: watchParams.events,
        fileWatchRecursive: watchParams.recursive,
        fileWatchDebounceMs: watchParams.debounceMs,
        fileWatchSettleMs: watchParams.settleMs,
        fileWatchCatchUpOnStart: watchParams.catchUpOnStart,
        fileWatchMaxFiresPerMinute: watchParams.maxFiresPerMinute,
      })
    }
    case "trigger.connector.inbound":
    case "trigger.connector.system":
    case "trigger.chat.message":
    case "trigger.goal.completed":
    case "trigger.workflow.completed":
    case "trigger.terminal.command":
    case "trigger.desktop.event":
    case "trigger.team":
    case "trigger.manual":
      // No Rust state for these — they ride existing TS hooks or synthesized
      // runs, so every shell that runs this module serves them itself.
      await registerTrigger(baseInput)
      return "registered"
    default:
      return "skipped"
  }
}

/**
 * Unregister every trigger node in `workflow`. Called when a workflow is
 * deleted; idempotent for nodes not previously registered.
 */
export function unsyncWorkflowTriggers(workflow: VisualWorkflow): Promise<void> {
  return serializeTriggerOperation(workflow.id, () => unsyncWorkflowTriggersNow(workflow))
}

async function unsyncWorkflowTriggersNow(workflow: VisualWorkflow): Promise<void> {
  const triggerIds = new Set(
    workflow.nodes.filter((node) => node.type.startsWith("trigger.")).map((node) => node.id)
  )
  for (const triggerId of syncedTriggersByWorkflow.get(workflow.id)?.keys() ?? []) {
    triggerIds.add(triggerId)
  }
  await settleTriggerOperations(
    [...triggerIds].map((triggerId) => unregisterWithHealth(workflow.id, triggerId))
  )
  syncedTriggersByWorkflow.delete(workflow.id)
  await unsyncPluginTriggerInstances(workflow)
}

async function settleTriggerOperations(operations: Promise<void>[]): Promise<void> {
  const results = await Promise.allSettled(operations)
  const failed = results.find((result) => result.status === "rejected")
  if (failed?.status === "rejected") throw failed.reason
}

async function unregisterWithHealth(workflowId: string, triggerId: string): Promise<void> {
  try {
    await unregisterTrigger(workflowId, triggerId)
    syncedTriggersByWorkflow.get(workflowId)?.delete(triggerId)
    recordTriggerRegistration({ workflowId, triggerId, status: "unregistered" })
  } catch (error) {
    recordTriggerRegistration({
      workflowId,
      triggerId,
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
    })
    throw error
  }
}

/** Test-only reset for the renderer-local registration projection. */
export function _resetSyncedTriggerStateForTest(): void {
  syncedTriggersByWorkflow.clear()
  triggerOperationQueues.clear()
}

/** Re-export so the inspector form can show the URL without a second hop. */
export { getWebhookUrl }
