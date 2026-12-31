/**
 * Goal completion linkage (ADR-0019 — group 4).
 *
 * Fired once from every terminal transition (judge_done / turn / budget /
 * timeout / user stop / preempt) so the side effects are consistent across
 * exit paths:
 *
 *   (a) a desktop notification (reuses `lib/tauri/notification` — a no-op
 *       outside Tauri);
 *   (b) a `trigger.goal.completed` workflow fan-out (mirrors
 *       `dispatchChatMessageTriggers` in `lib/db/messages.ts`).
 *
 * Best-effort and never throws into the caller — a notification or workflow
 * failure must not break the goal state machine. The workflow payload carries
 * only `safeObjective` (the redacted text) — never `rawObjective`.
 */

import { goalOutcome, type Goal } from "@cognia/plugin-contract/types/goal"
import type { GoalHookPayload } from "@cognia/plugin-contract/types/plugin/plugin-hooks"
import { getPluginEventHooks } from "@/lib/plugin/messaging/hooks-system"
import { dispatchCompletionFanout } from "@/lib/runtime/completion-linkage-core"

/**
 * Project a `Goal` row down to the redacted snapshot handed to plugin goal
 * hooks. Carries ONLY `safeObjective` — never `rawObjective` / the redaction
 * map — so a hook listener can't observe stripped PII.
 */
export function toGoalHookPayload(goal: Goal): GoalHookPayload {
  return {
    goalId: goal.id,
    sessionId: goal.sessionId,
    characterId: goal.characterId,
    status: goal.status,
    safeObjective: goal.safeObjective,
    turnsUsed: goal.turnsUsed,
    tokensUsed: goal.tokensUsed,
  }
}

/** Run notification + workflow fan-out for a goal that just reached a terminal status. */
export async function onGoalTerminal(goal: Goal): Promise<void> {
  // Plugin goal hook — redacted payload, best-effort, alongside the existing
  // notification + workflow fan-out.
  void getPluginEventHooks().dispatchGoalComplete(toGoalHookPayload(goal))
  await Promise.all([
    notifyGoalTerminal(goal),
    dispatchGoalCompletedTriggers(goal),
    emitGoalCompletedSchedulerEvent(goal),
  ])
}

/**
 * Tell the scheduler that a goal ended: the tasks that listen for it, and the
 * scheduled run that made the goal, when that run waits for its acceptance.
 * Lazy import keeps the goal subsystem cheap; best-effort (never throws).
 */
async function emitGoalCompletedSchedulerEvent(goal: Goal): Promise<void> {
  try {
    const { emitRunCompleted } = await import("@/lib/scheduler/event-integration")
    await emitRunCompleted({
      type: "goal:completed",
      runId: goal.id,
      outcome: goalOutcome(goal.status),
      source: "goal",
      ...(goal.cause ? { cause: goal.cause } : {}),
      data: {
        goalId: goal.id,
        sessionId: goal.sessionId,
        status: goal.status,
        turnsUsed: goal.turnsUsed,
        tokensUsed: goal.tokensUsed,
      },
    })
    if (goal.schedulerExecutionId) {
      const { getTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
      await getTaskScheduler().settleAcceptance(goal.schedulerExecutionId)
    }
  } catch {
    // Scheduler unavailable (e.g. web-only path) — best-effort.
  }
}

const ATTENTION_GOAL_STATUSES = new Set<Goal["status"]>([
  "budget_limited",
  "turn_limited",
  "timed_out",
])

async function notifyGoalTerminal(goal: Goal): Promise<void> {
  try {
    const [
      { notify },
      { getNotificationPreferences, getNotificationTimeZone },
      { shouldPlayNotificationSound },
      { isInQuietHours },
    ] = await Promise.all([
      import("@/lib/tauri/notification"),
      import("@/lib/notifications/runtime"),
      import("@/lib/notifications/sound"),
      import("@/lib/notifications/policy/quiet-hours"),
    ])
    const prefs = getNotificationPreferences()
    const needsAttention = ATTENTION_GOAL_STATUSES.has(goal.status)
    const inQuietHours = isInQuietHours(Date.now(), prefs.quietHours, getNotificationTimeZone())
    const silent =
      inQuietHours ||
      !shouldPlayNotificationSound(
        { level: needsAttention ? "warning" : "success", directed: needsAttention },
        prefs
      ).play
    await notify({
      title: `Cognia · goal ${goal.status}`,
      body: goal.safeObjective,
      ...(silent ? { sound: "" } : {}),
    })
  } catch {
    // Best-effort — notification permission / transport issues must not throw.
  }
}

async function dispatchGoalCompletedTriggers(goal: Goal): Promise<void> {
  // Shared fan-out mechanics (lazy runtime load, match → dispatch with
  // per-match isolation, outer best-effort) live in the core module. The
  // payload carries the pre-redacted `safeObjective` only — never the raw
  // text — so no additional PII gate is needed here.
  await dispatchCompletionFanout({
    kind: "trigger.goal.completed",
    match: {
      characterId: goal.characterId,
      sessionId: goal.sessionId,
      goalId: goal.id,
      status: goal.status,
    },
    payload: {
      goalId: goal.id,
      status: goal.status,
      safeObjective: goal.safeObjective,
      turnsUsed: goal.turnsUsed,
      tokensUsed: goal.tokensUsed,
    },
    binding: { sessionId: goal.sessionId, characterId: goal.characterId, goalId: goal.id },
  })
}
