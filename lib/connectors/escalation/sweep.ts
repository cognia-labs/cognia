/**
 * SLA escalation sweep (IM delegation slice 1B).
 *
 * Every tick: select conversations whose `nextResponseDueAt` has passed
 * (indexed — `conversationOverrides.nextResponseDueAt`), skip resolved /
 * snoozed ones, resolve the policy (`row.escalation ?? adapter
 * .defaultEscalation`), and fire every step that is due and has not fired
 * yet (`escalatedStep`). Each fired step is persisted (`escalatedStep` /
 * `escalatedAt`) and audited as `sla.escalated`; each action that could not
 * run is audited as `sla.escalation_action_failed` and the chain continues.
 * Per-row try/catch so one poisoned row cannot stall the others.
 *
 * Actions wait on notifications and deliveries, so the row and its bot are read
 * again before each one and the chain stops as soon as the overdue wait it began
 * for is no longer open (answered, resolved, snoozed, replaced by a newer
 * inbound). `escalatedStep` is written under the same condition, so an overtaken
 * chain leaves the next breach starting at step 0. A disabled bot's waits are
 * swept too, for the internal notices only (see `runEscalationAction`).
 */

import { getDb } from "@/lib/db/schema"
import { getAdapterInstance as getAdapterInstanceDb } from "@/lib/db/adapter-instances"
import {
  isSlaWaitOpen,
  readForResolution,
  recordEscalatedStep,
  slaWaitOf,
} from "@/lib/db/conversation-overrides"
import type { AdapterInstanceRow } from "@/lib/db/connector-types"
import { appendAudit as appendAuditDefault } from "@/lib/connectors/audit"
import { parseConversationKey } from "@cognia/plugin-contract/types/connectors/event"
import { loggers } from "@cognia/logging"
import { dueSteps, overdueMinutesAt, resolveEscalationPolicy } from "./policy"
import { runEscalationAction as runEscalationActionDefault, SLA_WAIT_ENDED } from "./actions"

export interface SweepSlaEscalationsDeps {
  now?: () => number
  getAdapterInstance?: (id: string) => Promise<AdapterInstanceRow | undefined>
  runAction?: typeof runEscalationActionDefault
  appendAudit?: typeof appendAuditDefault
}

export interface SweepSlaEscalationsResult {
  /** Overdue rows examined (after the resolved / snoozed filter). */
  scanned: number
  /** Steps fired across all rows. */
  escalated: number
  /** Actions attempted. */
  actions: number
  /** Actions that reported a failure outcome. */
  failures: number
  /** Rows whose processing threw (caught, logged, skipped). */
  errors: number
}

export { resolveEscalationPolicy }

export async function sweepSlaEscalations(
  deps: SweepSlaEscalationsDeps = {}
): Promise<SweepSlaEscalationsResult> {
  const now = (deps.now ?? Date.now)()
  const getAdapterInstance = deps.getAdapterInstance ?? getAdapterInstanceDb
  const runAction = deps.runAction ?? runEscalationActionDefault
  const appendAudit = deps.appendAudit ?? appendAuditDefault
  const db = getDb()
  const result: SweepSlaEscalationsResult = {
    scanned: 0,
    escalated: 0,
    actions: 0,
    failures: 0,
    errors: 0,
  }

  const overdue = await db.conversationOverrides
    .where("nextResponseDueAt")
    .belowOrEqual(now)
    .toArray()

  for (const listed of overdue) {
    const { conversationKey } = listed
    try {
      // Earlier rows may have taken a while: act on what this one says now.
      const initial = await readForResolution(conversationKey)
      if (!isSlaWaitOpen(initial, listed)) continue
      result.scanned++
      let adapterId: string
      try {
        adapterId = parseConversationKey(conversationKey).adapterId
      } catch {
        continue
      }
      const configured = await getAdapterInstance(adapterId)
      if (!configured) continue
      const { policy, source } = resolveEscalationPolicy(initial, configured)
      if (!policy || policy.steps.length === 0) continue

      let wait = slaWaitOf(initial)
      const overdueMinutes = Math.floor(overdueMinutesAt(initial.nextResponseDueAt!, now))
      const due = dueSteps(policy, overdueMinutes, wait.escalatedStep)
      if (due.length === 0) continue

      chain: for (const { index, step } of due) {
        const ran: string[] = []
        const failed: Array<{ action: string; reason: string }> = []
        for (const [actionIndex, action] of step.actions.entries()) {
          const row = await readForResolution(conversationKey)
          const adapter = await getAdapterInstance(adapterId)
          if (!adapter || !isSlaWaitOpen(row, wait)) break chain
          const outcome = await runAction(
            { adapter, row, conversationKey, stepIndex: index, overdueMinutes, now, wait },
            action
          )
          if (!outcome.ok && outcome.reason === SLA_WAIT_ENDED) break chain
          result.actions++
          ran.push(action.type)
          if (!outcome.ok) {
            result.failures++
            failed.push({ action: action.type, reason: outcome.reason })
            await appendAudit({
              adapterId,
              projectId: row.projectId,
              kind: "sla.escalation_action_failed",
              at: now,
              conversationKey,
              reason: outcome.reason,
              message: outcome.message,
              fields: {
                step: index,
                actionIndex,
                action: action.type,
                overdueMinutes,
                policySource: source,
              },
            }).catch(() => undefined)
          }
        }
        if (!(await recordEscalatedStep(conversationKey, wait, index, now))) break
        wait = { ...wait, escalatedStep: index }
        result.escalated++
        await appendAudit({
          adapterId,
          projectId: initial.projectId,
          kind: "sla.escalated",
          at: now,
          conversationKey,
          fields: {
            step: index,
            afterOverdueMinutes: step.afterOverdueMinutes,
            overdueMinutes,
            actions: ran,
            failed,
            policySource: source,
          },
        }).catch(() => undefined)
      }
    } catch (err) {
      result.errors++
      loggers.network.warn("[sla-escalation] row sweep failed", {
        conversationKey,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
  return result
}
