/**
 * The boot replay gate's topics (ADR-0260 §4). The recovery module publishes
 * them; every boot replay entry reads them through
 * `lib/runtime/boot-replay.ts`, so no owner of a replay imports the recovery
 * module. Types only: the foundation reads this file.
 */

/**
 * Every boot replay entry: work left over from an earlier run that a start
 * would otherwise run again on its own. New work (a new chat, an inbound
 * message, a scheduled slot that comes due now) is never an entry. The list
 * every host walks is `BOOT_REPLAY_ENTRIES` in `lib/runtime/boot-replay.ts`.
 *
 * - `workflow-resume`: unfinished workflow runs re-dispatched after trigger sync.
 * - `connector-inbound`: durable inbound connector jobs a crashed start left.
 * - `bot-stale-delivery`: bot delivery attempts abandoned by a dead owner.
 * - `bot-first-flush`: bot run events staged before the start.
 * - `scheduler-pending-start`: scheduled starts claimed or retried, never run.
 * - `scheduler-catch-up`: recurring slots missed while the app was down.
 * - `work-submission-outbox`: work the outbox dispatched or queued before.
 * - `squad-recovery`: squad runs from checkpoints, team recovery, parked delegations.
 * - `background-task-resume`: interrupted background runs redispatched on their own.
 */
export type BootReplayEntry =
  | "workflow-resume"
  | "connector-inbound"
  | "bot-stale-delivery"
  | "bot-first-flush"
  | "scheduler-pending-start"
  | "scheduler-catch-up"
  | "work-submission-outbox"
  | "squad-recovery"
  | "background-task-resume"

/**
 * Why boot replays are held. `safeBoot`: safe boot is on. `minimal`: the
 * startup policy cannot be trusted. `unavailable`: the desktop could not read
 * the startup policy at all, so it holds as if it were untrusted.
 */
export type BootReplayHoldReason = "safeBoot" | "minimal" | "unavailable"

/** `recovery.boot`: whether boot replays may run in this realm. */
export interface BootReplayGateTopic {
  allowed: boolean
  /** Set while held. */
  reason?: BootReplayHoldReason
  /**
   * Release the held replays now ("Resume automatic tasks"). Present while
   * held and a person may release them; resolves whether the release applied.
   */
  resume?: () => Promise<boolean>
}

/** `recovery.bootReplayHolds`: how many items each entry holds right now. */
export type BootReplayHoldsTopic = Readonly<Partial<Record<BootReplayEntry, number>>>

declare module "@/lib/runtime/topics" {
  interface TopicMap {
    "recovery.boot": BootReplayGateTopic
    "recovery.bootReplayHolds": BootReplayHoldsTopic
  }
}
