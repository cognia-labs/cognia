/**
 * Scheduler Event Integration
 *
 * Provides integration for event-triggered scheduled tasks.
 * Allows other parts of the application to trigger tasks based on events.
 */

import { loggers } from "@cognia/logging"
import { captureDatabaseScope } from "@/lib/db/schema"
import { TASK_EVENT_OUTCOMES, type TaskCause, type TaskEventOutcome } from "@/types/scheduler"

const log = loggers.scheduler

/**
 * Event types that can trigger scheduled tasks
 */
export const TASK_COMPLETED_EVENT = "task:completed"
export const SCHEDULER_EVENT_TYPES = [
  TASK_COMPLETED_EVENT,
  "session:created",
  "session:completed",
  "session:deleted",
  "sync:started",
  "sync:completed",
  "sync:failed",
  "backup:needed",
  "backup:completed",
  "workflow:completed",
  "agent:completed",
  // A single chat turn finished. Emitted by the ExecutionBroker event bridge
  // (`lib/execution/event-bridge.ts`) when a `chat` leg settles, so an
  // event-triggered task / forward chain can react to "any chat turn finished".
  // No subsystem emitted a per-turn chat event before the broker existed.
  "chat:completed",
  // Built-in multi-agent terminal events (ADR-0019 / 0022 / 0045). Emitted
  // when a Goal / Agent Team / Plan reaches a terminal status — from either a
  // direct (chat-driven) run or a scheduled run — so an event-triggered task
  // or a forward chain can react ("when goal X finishes → run task Y").
  "goal:completed",
  "agent-team:completed",
  "plan:completed",
  "custom",
  // Platform Connectors — proactive outbound events
  "connection:outbound:send",
  "connection:scheduled:digest",
  "connection:housekeeping:daily",
  "job:exited",
  "monitor:fired",
  // Every entry appended to an issue's activity trail, published by
  // `lib/issues/wakeups/bridge.ts` on `eventSource: "issue:<id>"`. The trail
  // kind and the actor ride in the data (`IssueActivityEventData`), so one
  // event type serves every issue wakeup rule.
  "issue:activity",
] as const

export type SchedulerEventType = (typeof SCHEDULER_EVENT_TYPES)[number]

/**
 * Event data that can be passed to event-triggered tasks
 */
export interface SchedulerEventData {
  eventType: SchedulerEventType
  timestamp: Date
  data?: Record<string, unknown>
}

/**
 * Emit a scheduler event to trigger any tasks listening for this event type
 *
 * @param eventType - The type of event to emit
 * @param data - Optional data to pass to the triggered tasks
 *
 * @example
 * ```ts
 * // Trigger tasks when a session completes
 * await emitSchedulerEvent('session:completed', {
 *   sessionId: 'sess-123',
 *   duration: 3600000,
 * });
 * ```
 */
export async function emitSchedulerEvent(
  eventType: SchedulerEventType,
  data?: Record<string, unknown>,
  eventSource?: string,
  lineage?: readonly string[]
): Promise<void> {
  const scope = captureDatabaseScope()
  try {
    const { getTaskScheduler } = await import("./task-scheduler")
    scope.assertActive()
    const scheduler = getTaskScheduler()

    log.debug(`Emitting scheduler event: ${eventType}`, { eventSource })

    // Trigger any tasks that listen for this event
    if (lineage) await scheduler.triggerEventTask(eventType, eventSource, data, lineage)
    else await scheduler.triggerEventTask(eventType, eventSource, data)

    log.info(`Scheduler event emitted: ${eventType}`)
  } catch (error) {
    log.error(`Failed to emit scheduler event: ${eventType}`, error)
    throw error
  }
}

/** The events that tell how a run ended. */
export type CompletionEventType = Exclude<
  Extract<SchedulerEventType, `${string}:completed`>,
  "session:completed"
>

/** Whether an event tells how some work ended. Nothing says so of a session. */
export function isCompletionEventType(eventType: string): eventType is CompletionEventType {
  return (
    isValidEventType(eventType) &&
    eventType.endsWith(":completed") &&
    eventType !== "session:completed"
  )
}

/**
 * How the work an event is about ended, or `undefined` when the event is about
 * something else or does not say. A custom event may use `outcome` for its own
 * purpose, so only the built-in completion events are read.
 */
export function completionOutcomeOf(
  eventType: string,
  data: Record<string, unknown> | undefined
): TaskEventOutcome | undefined {
  if (!isCompletionEventType(eventType)) return undefined
  return TASK_EVENT_OUTCOMES.find((outcome) => outcome === data?.outcome)
}

/**
 * Tell that a run ended (ADR-0288 §9). The owner of the run calls this, once,
 * when it has ended for good: a run that waits for a person has not. A task
 * that listens runs once for each root, so telling it again does no harm.
 */
export function emitRunCompleted(event: {
  type: CompletionEventType
  runId: string
  outcome: TaskEventOutcome
  source: string
  /**
   * The schedules behind the run, none of which its end starts. The root is the
   * scheduled execution when this run is all that execution does, and the run
   * itself when it is a step on the way: then each step counts on its own.
   */
  cause?: TaskCause
  /** Ids and counts. The words of a result stay where they are. */
  data?: Record<string, unknown>
}): Promise<void> {
  const { type, runId, outcome, source, cause, data } = event
  return emitSchedulerEvent(
    type,
    { ...data, runId, outcome, rootExecutionId: cause?.rootExecutionId ?? runId },
    source,
    cause?.ancestors ?? []
  )
}

/**
 * Create event data object with timestamp
 */
export function createEventData(
  eventType: SchedulerEventType,
  data?: Record<string, unknown>
): SchedulerEventData {
  return {
    eventType,
    timestamp: new Date(),
    data,
  }
}

/**
 * Check if an event type is a valid scheduler event
 */
export function isValidEventType(eventType: string): eventType is SchedulerEventType {
  return SCHEDULER_EVENT_TYPES.includes(eventType as SchedulerEventType)
}
