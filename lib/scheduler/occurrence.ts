/**
 * Scheduled occurrences (ADR-0224).
 *
 * A scheduled task's occurrence is its slot: the instant the schedule named.
 * Everything that identifies a scheduled run is derived from the slot, never
 * from when a host got around to it, so a run fired late (a laptop that slept
 * through the slot, an OS wake that came minutes after it) keeps the identity
 * of the slot it belongs to.
 *
 * - {@link scheduledOccurrenceExecutionId} gives an automatic fire of a slot a
 *   deterministic execution id, so the second fire of the same slot on this
 *   host finds the first one's row instead of running again.
 * - {@link latestElapsedSlot} names the slot an OS-promoted wake belongs to.
 * - {@link scheduledBotTickRecordId} keys a Bot's timed tick on its slot.
 */

import { maxTime } from "date-fns/constants"
import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js"
import { alignOccurrenceInstant } from "@/lib/workflow/runtime/trigger-idempotency"
import type { TaskExecutionTriggerSource, TaskTrigger } from "@/types/scheduler"
import { getPreviousCronTime } from "./cron-parser"
import { advancePastExcludedDates } from "./runtime-policy"

/**
 * The finest distinction an occurrence id can make: slot instants are aligned
 * to this before they name a run (`alignOccurrenceInstant`). Two slots closer
 * than this would share one id, so a trigger must not produce them
 * (`trigger-normalizer.ts` refuses a shorter interval). `occurrence.test.ts`
 * pins it to the alignment.
 */
export const OCCURRENCE_RESOLUTION_MS = 1_000

export function overrideThroughMs(runAt: number, replacesSlot?: number): number {
  const lastMs = Math.min(maxTime, alignOccurrenceInstant(runAt) + OCCURRENCE_RESOLUTION_MS - 1)
  return Math.max(lastMs, replacesSlot ?? runAt)
}

const SLOT_FIRE_SOURCES: ReadonlySet<TaskExecutionTriggerSource> = new Set(["schedule", "catch-up"])

/**
 * Automatic fires share a run per slot. Forwarding and completion events
 * from one execution share a run per downstream task, even across branches.
 * Independent events, retries and manual starts keep their own identities.
 * Workspace directory names require bounded, filename-safe IDs.
 */
export function scheduledOccurrenceExecutionId(input: {
  taskId: string
  triggerSource: TaskExecutionTriggerSource
  scheduledFor?: Date
  rootExecutionId?: string
}): string | undefined {
  if (
    input.rootExecutionId &&
    (input.triggerSource === "event" || input.triggerSource === "dependency")
  ) {
    const identity = JSON.stringify([input.rootExecutionId, input.taskId])
    return `cause-${bytesToHex(sha256(utf8ToBytes(identity)))}`
  }
  if (!SLOT_FIRE_SOURCES.has(input.triggerSource)) return undefined
  const slot = input.scheduledFor?.getTime()
  if (slot === undefined || !Number.isFinite(slot)) return undefined
  return `occ-${input.taskId}-${alignOccurrenceInstant(slot)}`
}

/**
 * The latest slot at or before `now`, anchored on the task's
 * persisted `nextRunAt`. `undefined` when no slot has elapsed (the wake came
 * early or the schedule has no slot due), so the caller decides what an
 * unanchored wake means.
 */
export function latestElapsedSlot(input: {
  intervalAnchorMs?: number
  nextRunAt: Date | undefined
  now: Date
  trigger: TaskTrigger
}): Date | undefined {
  const { nextRunAt: head, now, trigger } = input
  if (!head || head > now || trigger.type === "event") return undefined
  if (trigger.type === "once") return head
  const moved = trigger.nextRunOverride
  const override = moved?.runAt.getTime() === head.getTime() ? moved : undefined
  const replaced = override?.replacesSlot
  const replacedThrough = override
    ? new Date(overrideThroughMs(head.getTime(), replaced?.getTime()))
    : head
  const latest = (until: Date): Date | undefined => {
    if (until < head) return undefined
    if (until <= replacedThrough) return head
    if (trigger.type === "interval" && trigger.intervalMs && trigger.intervalMs > 0) {
      const anchor =
        replaced?.getTime() ?? (override ? input.intervalAnchorMs : undefined) ?? head.getTime()
      const steps = Math.floor((until.getTime() - anchor) / trigger.intervalMs)
      const slot = new Date(anchor + steps * trigger.intervalMs)
      return slot > replacedThrough ? slot : head
    }
    if (trigger.type === "cron" && trigger.cronExpression) {
      return (
        getPreviousCronTime(
          trigger.cronExpression,
          until,
          trigger.timezone,
          "general",
          replacedThrough
        ) ?? head
      )
    }
    return head
  }
  return advancePastExcludedDates(latest(now), latest, trigger.excludedDates, trigger.timezone, -1)
}

/**
 * The source record id of a Bot's timed tick. A tick fired for a slot is that
 * slot's, so a second fire of the same slot lands on the same delivery. A
 * tick started by hand, or a retry (whose `scheduledFor` is the retry time,
 * not a slot), is its own event.
 */
export function scheduledBotTickRecordId(input: {
  installationId: string
  triggerId: string
  triggerSource: TaskExecutionTriggerSource
  scheduledFor?: Date
  oneOff: (prefix: string) => string
}): string {
  const prefix = `${input.installationId}-${input.triggerId}`
  const slot = input.scheduledFor?.getTime()
  if (SLOT_FIRE_SOURCES.has(input.triggerSource) && slot !== undefined && Number.isFinite(slot)) {
    return `${prefix}@${alignOccurrenceInstant(slot)}`
  }
  return input.oneOff(prefix)
}
