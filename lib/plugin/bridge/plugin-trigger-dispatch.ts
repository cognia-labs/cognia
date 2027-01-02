/**
 * Plugin trigger dispatch (ADR-0016, ADR-0017): the one way an event a plugin
 * emits reaches the workflow runtime. Plugin code never imports the
 * orchestrator.
 *
 * An emission names a workflow, so it is resolved against that workflow's
 * published version: the draft in the editor neither receives events nor
 * blocks them. It resolves as soon as the runtime has durably accepted or
 * declined the event, and never waits for the run.
 *
 * `prefixPluginKind` namespaces the kind under the calling plugin, so a plugin
 * can only reach triggers it owns. Everything the runtime declined for a reason
 * the plugin author can fix goes through `recordSilentFailure` into the Audit
 * panel, and each emission lands in the devtools' trigger log.
 */

import type {
  PluginTriggerEmitResult,
  PluginTriggerRejection,
} from "@cognia/plugin-contract/types/plugin/plugin-workflow"
import { recordTriggerAuditEntry } from "@/lib/chat/trigger-audit-ring"
import { resolveWorkflowDeployment } from "@/lib/db/workflow-deployments"
import { isWorkflowFullCode } from "@/lib/workflow/runtime/run-admission"
import {
  getPluginTrigger,
  isTriggerMuted,
  listPluginTriggers,
} from "@/lib/workflow/triggers/registry"
import { recordSilentFailure } from "../contracts/diagnostics-store"
import { prefixPluginKind } from "./kind-prefix"

export interface DispatchPluginTriggerInput {
  pluginId: string
  workflowId: string
  /** Raw kind as the plugin wrote it (e.g. `trigger.bar`). */
  kind: string
  /** Arbitrary JSON-serializable payload that flows to the workflow. */
  payload: unknown
  /** Exact trigger-node root. Required when the workflow has duplicate kinds. */
  triggerId?: string
  /** The event's identity at its source; a repeat joins the first event's run. */
  eventId?: string
  /** Lives as long as the source that emits. What a stopped one sends starts nothing. */
  signal?: AbortSignal
}

/** Runtime state the user chose or has yet to choose; nothing for the author to fix. */
const EXPECTED_REJECTIONS: ReadonlySet<PluginTriggerRejection> = new Set([
  "muted",
  "paused",
  "stopped",
])

/** The source was stopped while its event was on the way. */
class SourceStoppedError extends Error {}

/** Never rejects: each way an event can be declined is a `reason`. */
export async function dispatchPluginTrigger(
  input: DispatchPluginTriggerInput
): Promise<PluginTriggerEmitResult> {
  const { pluginId, workflowId } = input
  const kind = prefixPluginKind(pluginId, input.kind)
  const audit = { sessionId: `plugin:${pluginId}`, messageId: null, kind, pluginId, workflowId }

  const reject = (
    reason: PluginTriggerRejection,
    message: string,
    error: unknown = new Error(reason)
  ): PluginTriggerEmitResult => {
    if (!EXPECTED_REJECTIONS.has(reason)) {
      recordSilentFailure(pluginId, { site: "trigger.dispatch", message, expected: false }, error)
    }
    recordTriggerAuditEntry({
      ...audit,
      status: reason === "dispatch-failed" ? "error" : "rejected",
      errorMessage: message,
    })
    return { accepted: false, reason }
  }

  const rejectStopped = () =>
    reject("stopped", `The source of ${kind} for workflow ${workflowId} was stopped`)

  try {
    if (input.signal?.aborted) return rejectStopped()
    if (isTriggerMuted(pluginId, kind, workflowId)) {
      return reject("muted", `Plugin trigger ${kind} is muted for workflow ${workflowId}`)
    }
    if (!listPluginTriggers().some((registration) => registration.kind === kind)) {
      return reject("not-registered", `Plugin trigger ${kind} has no live registration`)
    }
    const deployed = await resolveWorkflowDeployment(workflowId)
    if (!deployed) {
      return reject("not-deployed", `Workflow ${workflowId} has no active published version`)
    }

    const roots = deployed.workflow.nodes.filter(
      (node) => (node.type as string) === kind && node.data.disabled !== true
    )
    const triggerId = input.triggerId?.trim()
    if (!triggerId && roots.length > 1) {
      return reject(
        "ambiguous-trigger",
        `Workflow ${workflowId} has multiple enabled ${kind} nodes; emitTriggerEvent must include triggerId`
      )
    }
    const root = triggerId ? roots.find((node) => node.id === triggerId) : roots[0]
    if (!root) {
      return reject(
        "trigger-node-not-found",
        `The published version of workflow ${workflowId} has no enabled ${kind} node${triggerId ? ` ${triggerId}` : ""}`
      )
    }
    // A newer registration is another contract; it must not start a root that
    // was published against the version the plugin no longer serves.
    if (!getPluginTrigger(kind, root.typeVersion)) {
      return reject(
        "not-registered",
        `Plugin trigger ${kind}@${root.typeVersion} has no live registration`
      )
    }

    // Lazy-load the orchestrator to keep startup paths cheap.
    const { dispatchTrigger } = await import("@/lib/workflow/runtime/trigger-bridge")
    return await new Promise<PluginTriggerEmitResult>((resolve) => {
      let accepted = false
      dispatchTrigger(
        {
          workflowId,
          kind: root.type,
          triggerId: root.id,
          payload: input.payload,
          originAt: Date.now(),
          ...(input.eventId ? { occurrenceKey: input.eventId } : {}),
        },
        {
          // The last word is with the transaction that admits the run: the node
          // may have got other params, and another source, since.
          admissionCheck: async () => {
            const assertLive = () => {
              if (input.signal?.aborted) throw new SourceStoppedError()
            }
            assertLive()
            return assertLive
          },
          onAdmitted: (receipt) => {
            accepted = true
            recordTriggerAuditEntry({ ...audit, status: "dispatched" })
            resolve(
              receipt.kind === "run"
                ? { accepted: true, runId: receipt.runId, duplicate: receipt.reused === true }
                : { accepted: true, dispatchId: receipt.dispatchId }
            )
          },
        }
      ).then(
        (outcome) => {
          if (outcome.kind === "admitted") return
          resolve(
            reject(
              outcome.reason === "slot-taken" ? "dispatch-failed" : outcome.reason,
              `Workflow ${workflowId} declined ${kind}: ${outcome.reason}`
            )
          )
        },
        (error) => {
          // After acceptance the run row carries its own failure.
          if (accepted) return
          if (error instanceof SourceStoppedError) return resolve(rejectStopped())
          resolve(
            reject(
              isAtCapacity(error) ? "at-capacity" : "dispatch-failed",
              `Plugin trigger dispatch failed for ${kind} on workflow ${workflowId}`,
              error
            )
          )
        }
      )
    })
  } catch (error) {
    return reject(
      "dispatch-failed",
      `Plugin trigger dispatch failed for ${kind} on workflow ${workflowId}`,
      error
    )
  }
}

function isAtCapacity(error: unknown): boolean {
  return isWorkflowFullCode((error as { code?: unknown } | null)?.code)
}
