/**
 * SLA escalation sweep (IM delegation slice 1B).
 *
 * Every tick: select conversations whose `nextResponseDueAt` has passed
 * (indexed — `conversationOverrides.nextResponseDueAt`), skip resolved /
 * snoozed ones, resolve the policy (`row.escalation ?? adapter
 * .defaultEscalation`), and fire every step that is due and has not fired
 * yet (`escalatedStep`). Each fired step is persisted with what its actions came
 * to (`escalationActions`) and audited as `sla.escalated`; each action that could
 * not run is audited as `sla.escalation_action_failed` and the chain continues.
 * Later sweeps try those again, on their own (`retryIsDue`).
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
  recordEscalation,
  slaWaitOf,
} from "@/lib/db/conversation-overrides"
import type { AdapterInstanceRow } from "@/lib/db/connector-types"
import { appendAudit as appendAuditDefault } from "@/lib/connectors/audit"
import { parseConversationKey } from "@cognia/plugin-contract/types/connectors/event"
import { loggers } from "@cognia/logging"
import type {
  EscalationAction,
  EscalationActionResult,
} from "@cognia/plugin-contract/types/connectors/escalation"
import {
  dueSteps,
  MAX_ESCALATION_ACTION_ATTEMPTS,
  overdueMinutesAt,
  resolveEscalationPolicy,
  retryIsDue,
  unfinishedActions,
} from "./policy"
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
  /** Steps fired across all rows of which every action was done. */
  escalated: number
  /** Steps fired across all rows of which some action was not. */
  incomplete: number
  /** Actions attempted, those tried again included. */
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
    incomplete: 0,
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
      /** One action for the wait as it is now; `undefined` once that has ended. */
      const attempt = async (
        action: EscalationAction,
        place: Pick<EscalationActionResult, "step" | "index">,
        earlier?: EscalationActionResult
      ): Promise<EscalationActionResult | undefined> => {
        const row = await readForResolution(conversationKey)
        const adapter = await getAdapterInstance(adapterId)
        if (!adapter || !isSlaWaitOpen(row, wait)) return undefined
        const outcome = await runAction(
          {
            adapter,
            row,
            conversationKey,
            stepIndex: place.step,
            actionIndex: place.index,
            overdueMinutes,
            now,
            wait,
          },
          action
        )
        if (!outcome.ok && outcome.reason === SLA_WAIT_ENDED) return undefined
        result.actions++
        const attempts = (earlier?.attempts ?? 0) + 1
        if (!outcome.ok) {
          result.failures++
          // The same answer once a minute, then two, says nothing new.
          if (outcome.reason !== earlier?.failure || attempts >= MAX_ESCALATION_ACTION_ATTEMPTS)
            await appendAudit({
              adapterId,
              projectId: row.projectId,
              kind: "sla.escalation_action_failed",
              at: now,
              conversationKey,
              reason: outcome.reason,
              message: outcome.message,
              fields: {
                step: place.step,
                actionIndex: place.index,
                action: action.type,
                attempts,
                overdueMinutes,
                policySource: source,
              },
            }).catch(() => undefined)
        }
        return {
          ...place,
          type: action.type,
          attempts,
          at: now,
          ...(outcome.ok ? {} : { failure: outcome.reason }),
        }
      }
      const auditDone = (
        step: number,
        actions: EscalationActionResult[],
        fields: Record<string, unknown>
      ) =>
        appendAudit({
          adapterId,
          projectId: initial.projectId,
          kind: "sla.escalated",
          at: now,
          conversationKey,
          fields: {
            step,
            overdueMinutes,
            actions: actions.filter((action) => !action.failure).map((action) => action.type),
            ...fields,
            policySource: source,
          },
        }).catch(() => undefined)

      let chain = initial.escalationActions ?? []
      let ended = false
      steps: for (const { index, step } of dueSteps(policy, overdueMinutes, wait.escalatedStep)) {
        const actions: EscalationActionResult[] = []
        for (const [actionIndex, action] of step.actions.entries()) {
          const done = await attempt(action, { step: index, index: actionIndex })
          if (!done) {
            ended = true
            break steps
          }
          actions.push(done)
        }
        if (!(await recordEscalation(conversationKey, wait, { step: index, actions }, now))) {
          ended = true
          break
        }
        wait = { ...wait, escalatedStep: index }
        chain = [...chain, ...actions]
        const failed = actions.filter((action) => action.failure)
        if (failed.length > 0) result.incomplete++
        else result.escalated++
        if (failed.length < actions.length)
          await auditDone(index, actions, {
            afterOverdueMinutes: step.afterOverdueMinutes,
            failed: failed.map(({ type, failure }) => ({ action: type, reason: failure })),
          })
      }

      for (const earlier of ended ? [] : unfinishedActions(chain)) {
        const action = policy.steps[earlier.step]?.actions[earlier.index]
        // A policy edited since then no longer asks for it.
        if (action?.type !== earlier.type || !retryIsDue(earlier, now)) continue
        const place = { step: earlier.step, index: earlier.index }
        const again = await attempt(action, place, earlier)
        if (!again || !(await recordEscalation(conversationKey, wait, { actions: [again] }, now)))
          break
        if (!again.failure) await auditDone(again.step, [again], { attempts: again.attempts })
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
