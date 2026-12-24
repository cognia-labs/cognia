// Notification V2 route resolver — the DB→planner bridge.
//
// The planner is pure; the resolver gathers its inputs. For a fact it loads
// the scope's enabled subscriptions, the union of their referenced targets,
// the open incidents, and the fact's prior intents — then hands the whole
// set to `planNotification` and returns the closed decision.
//
// This is also the seam the projection worker uses to re-plan: it re-reads
// the SAME inputs at send-commit time so a target/subscription that moved
// between plan and commit is re-validated, never trusted stale.

import { getDb } from "@/lib/db/schema"
import { listEnabledNotificationSubscriptions } from "@/lib/db/notification-subscriptions"
import { getNotificationTarget } from "@/lib/db/notification-targets"
import { listOpenIncidents } from "@/lib/db/notification-policy-state"
import {
  listIntentsForLogicalKey,
  listIntentsForNotification,
} from "@/lib/db/notification-delivery"
import { listExecutionRunBindings } from "@/lib/db/execution-runs"
import type { NotificationTarget } from "@cognia/plugin-contract/types/notifications/target"
import type {
  NotificationDecision,
  NotificationPolicyContext,
} from "@cognia/plugin-contract/types/notifications/decision"
import { planNotification, type PlannerFact, type PlannerInput } from "./planner"

export async function resolveOriginConversationKeys(runId: string): Promise<string[]> {
  const keys = new Set<string>()
  try {
    const bindings = await listExecutionRunBindings(runId)
    for (const b of bindings) {
      // A run that moved to another channel answers no more in the one it left.
      if (b.conversationKey && b.status !== "disabled") keys.add(b.conversationKey)
    }
    const db = getDb()
    const run = await db.executionRuns.get(runId)
    if (run?.sessionId) {
      const session = await db.sessions.get(run.sessionId)
      if (session?.platformBinding?.conversationKey) {
        keys.add(session.platformBinding.conversationKey)
      }
    }
  } catch {
    /* fail-closed: empty origin set refuses origin-reply targets */
  }
  return [...keys]
}

/** Gather the planner's inputs for a fact and produce its decision. */
export async function resolveNotificationPlan(input: {
  fact: PlannerFact
  scopeKey: string
  policy: NotificationPolicyContext
  /** Prior intents — pass when already loaded (the projector's cursor read). */
  priorIntents?: PlannerInput["priorIntents"]
  /** Pre-resolved targets — a caller that already fetched them (batch). */
  targetOverrides?: ReadonlyMap<string, NotificationTarget>
  now?: number
}): Promise<NotificationDecision> {
  const now = input.now ?? Date.now()
  const [subscriptions, incidents, priorIntents, originConversationKeys] = await Promise.all([
    listEnabledNotificationSubscriptions(input.scopeKey),
    listOpenIncidents(input.scopeKey),
    input.priorIntents !== undefined
      ? Promise.resolve(input.priorIntents)
      : input.fact.notificationId
        ? listIntentsForNotification(input.fact.notificationId)
        : listIntentsForLogicalKey(input.fact.factKey),
    input.fact.originConversationKeys !== undefined
      ? Promise.resolve(input.fact.originConversationKeys)
      : input.fact.runId
        ? resolveOriginConversationKeys(input.fact.runId)
        : Promise.resolve(undefined),
  ])

  // Resolve the union of referenced targets — enabled or not, the planner
  // needs the row to return `denied-by-target` vs `route-missing`.
  const targetIds = new Set<string>()
  for (const sub of subscriptions) for (const id of sub.targetIds) targetIds.add(id)
  for (const prior of priorIntents) targetIds.add(prior.targetId)
  const targets =
    input.targetOverrides ??
    new Map(
      (await Promise.all([...targetIds].map((id) => getNotificationTarget(id))))
        .filter((t): t is NotificationTarget => t !== undefined)
        .map((t) => [t.id, t] as const)
    )

  const enrichedFact: PlannerFact =
    originConversationKeys !== undefined ? { ...input.fact, originConversationKeys } : input.fact

  return planNotification({
    fact: enrichedFact,
    scopeKey: input.scopeKey,
    subscriptions,
    targets,
    incidents,
    priorIntents,
    policy: input.policy,
    now,
  })
}
