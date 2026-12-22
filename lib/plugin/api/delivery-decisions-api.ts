/**
 * Plugin delivery decisions: `ctx.deliveryDecisions` (ADR-0264 §4, §7).
 *
 * A thin, owner-checked face over `lib/execution/delivery-decision.ts`. The
 * root a decision is asked on must be one of the calling plugin's execution
 * roots, and the installation its answer is announced to must be one of the
 * plugin's own Bot installations on this Host, with an event type in the
 * plugin's namespace: a plugin can neither park another plugin's work nor
 * wake another plugin's handler. Answering stays a person's: `open` only
 * shows the Host's answer dialog for a click in the plugin's view, and the
 * dialog answers through the run control gate as that person.
 *
 * Gated by `agent:control`, like `ctx.executionRoots`.
 */

import type { ExecutionRunInterrupt } from "@cognia/plugin-contract/types/execution/run"
import type {
  PluginDeliveryDecision,
  PluginDeliveryDecisionNotify,
  PluginDeliveryDecisionsAPI,
} from "@cognia/plugin-contract/lib/plugin/api/delivery-decisions-api"
import { createGuardedAPI } from "@/lib/plugin/security/permission-guard"
import { requireOwnedExecutionRoot } from "./execution-roots-api"

export type {
  PluginDeliveryDecision,
  PluginDeliveryDecisionNotify,
  PluginDeliveryDecisionOpenResult,
  PluginDeliveryDecisionRequestInput,
  PluginDeliveryDecisionRequestResult,
  PluginDeliveryDecisionsAPI,
} from "@cognia/plugin-contract/lib/plugin/api/delivery-decisions-api"

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** A delivery decision row as the plugin that asked sees it. */
export function pluginDeliveryDecisionView(
  row: ExecutionRunInterrupt,
  now: number = Date.now(),
  /** The question the Host asked again after an opinion voided this answer. */
  renewal?: ExecutionRunInterrupt
): PluginDeliveryDecision | null {
  const decision = row.deliveryDecision
  if (row.type !== "delivery_decision" || !decision) return null
  const prefix = `delivery-decision:${row.runId}:`
  const outcome = decision.outcome
  return {
    id: row.id,
    rootId: row.runId,
    requestKey: row.id.startsWith(prefix) ? row.id.slice(prefix.length) : row.id,
    kind: decision.kind,
    subject: { kind: decision.subject.kind, id: decision.subject.id },
    subjectRevision: decision.subjectRevision,
    title: row.title,
    status: row.status,
    dueAt: row.expiresAt,
    overdue: row.status === "pending" && now > row.expiresAt,
    createdAt: row.createdAt,
    ...(decision.notify ? { notify: { ...decision.notify } } : {}),
    ...(outcome
      ? {
          outcome: {
            outcome: outcome.outcome,
            ...(outcome.text ? { text: outcome.text } : {}),
            at: outcome.at,
            notified: outcome.notifiedAt !== undefined,
          },
        }
      : {}),
    ...(renewal ? { renewal: renewalView(renewal) } : {}),
  }
}

function renewalView(row: ExecutionRunInterrupt): NonNullable<PluginDeliveryDecision["renewal"]> {
  const outcome = row.deliveryDecision?.outcome
  return {
    decisionId: row.id,
    status: row.status,
    ...(outcome
      ? {
          outcome: {
            outcome: outcome.outcome,
            ...(outcome.text ? { text: outcome.text } : {}),
            at: outcome.at,
          },
        }
      : {}),
  }
}

/**
 * Refuse a notify target that is not one of this plugin's enabled Bot
 * installations on this Host, or an event type outside its namespace. The
 * announcement would be refused later, after a person answered, otherwise.
 */
async function assertOwnNotify(
  pluginId: string,
  notify: PluginDeliveryDecisionNotify
): Promise<void> {
  const { getBotInstallation } = await import("@/lib/db/bot-installations")
  const installation =
    typeof notify?.installationId === "string"
      ? await getBotInstallation(notify.installationId)
      : undefined
  if (
    !installation ||
    installation.syncedFromHost ||
    installation.definitionSource !== "plugin" ||
    !installation.definitionId.startsWith(`${pluginId}:`)
  ) {
    throw new Error("A delivery decision notifies one of this plugin's Bot installations")
  }
  if (
    typeof notify.eventType !== "string" ||
    !new RegExp(`^${escapeRegExp(pluginId)}\\.[A-Za-z0-9_.-]+$`).test(notify.eventType)
  ) {
    throw new Error(`A delivery decision's event type must start with '${pluginId}.'`)
  }
}

export function createDeliveryDecisionsAPI(pluginId: string): PluginDeliveryDecisionsAPI {
  const api: PluginDeliveryDecisionsAPI = {
    request: async (input) => {
      const root = await requireOwnedExecutionRoot(pluginId, input?.rootId)
      if (input.notify !== undefined) await assertOwnNotify(pluginId, input.notify)
      const { requestDeliveryDecision } = await import("@/lib/execution/delivery-decision")
      const result = await requestDeliveryDecision({
        runId: root.id,
        requestKey: input.requestKey,
        kind: input.kind,
        subject: input.subject,
        subjectRevision: input.subjectRevision,
        title: input.title,
        ...(input.dueAt !== undefined ? { dueAt: input.dueAt } : {}),
        ...(input.notify
          ? {
              notify: {
                installationId: input.notify.installationId,
                eventType: input.notify.eventType,
                correlationKey: input.notify.correlationKey,
              },
            }
          : {}),
      })
      if (result.outcome === "refused") {
        // Ownership proved the root exists and is a delegation.
        if (result.reason !== "terminal") throw new Error(`Execution root ${root.id} is gone`)
        return { outcome: "refused", reason: "terminal" }
      }
      const decision = pluginDeliveryDecisionView(result.interrupt)
      if (!decision) throw new Error("The delivery decision could not be read back")
      return { outcome: result.outcome, decision }
    },
    get: async (rootId, requestKey) => {
      const root = await requireOwnedExecutionRoot(pluginId, rootId)
      const { getDeliveryDecision, listDeliveryDecisions } =
        await import("@/lib/execution/delivery-decision")
      const row = await getDeliveryDecision(root.id, requestKey)
      if (!row) return null
      if (row.deliveryDecision?.kind !== "acceptance") return pluginDeliveryDecisionView(row)
      const { renewalOf } = await import("@/lib/execution/acceptance-scope")
      const renewal = renewalOf(row, await listDeliveryDecisions(root.id))
      return pluginDeliveryDecisionView(row, Date.now(), renewal)
    },
    list: async (rootId) => {
      const root = await requireOwnedExecutionRoot(pluginId, rootId)
      const [{ listDeliveryDecisions }, { renewalOf }] = await Promise.all([
        import("@/lib/execution/delivery-decision"),
        import("@/lib/execution/acceptance-scope"),
      ])
      const now = Date.now()
      const rows = await listDeliveryDecisions(root.id)
      return rows.flatMap((row) => {
        const view = pluginDeliveryDecisionView(row, now, renewalOf(row, rows))
        return view ? [view] : []
      })
    },
    open: async (rootId, requestKey) => {
      const root = await requireOwnedExecutionRoot(pluginId, rootId)
      const { getDeliveryDecision } = await import("@/lib/execution/delivery-decision")
      const row = await getDeliveryDecision(root.id, requestKey)
      if (!row) return { opened: false, reason: "not_found" }
      if (row.status !== "pending") return { opened: false, reason: "answered" }
      const { requestDeliveryDecisionAnswer } =
        await import("@/lib/execution/delivery-decision-request")
      return requestDeliveryDecisionAnswer({ runId: root.id, interruptId: row.id })
        ? { opened: true }
        : { opened: false, reason: "no_surface" }
    },
    expire: async (rootId, requestKey) => {
      const root = await requireOwnedExecutionRoot(pluginId, rootId)
      if (typeof requestKey !== "string" || !requestKey.trim()) return false
      const { expireDeliveryDecision } = await import("@/lib/execution/delivery-decision")
      return expireDeliveryDecision(root.id, requestKey.trim())
    },
  }

  return createGuardedAPI(pluginId, api, {
    request: "agent:control",
    get: "agent:control",
    list: "agent:control",
    open: ["agent:control", "extension:ui"],
    expire: "agent:control",
  })
}
