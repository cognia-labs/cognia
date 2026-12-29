/**
 * The dispatch loop shared by the triggers that fire from an event inside this
 * process: issues, plans, captures, memories, scheduled tasks, the desktop.
 *
 * Every matching trigger node is a target of its own, with its own payload and
 * its own cooldown. Two decisions belong here:
 *
 *  - **Did the workflow cause this event itself?** Then it is refused, or a
 *    workflow that writes what it listens for would run for ever.
 *  - **Is the node still cooling down?** `cooldownMs` spaces out the events one
 *    node hands to its workflow; 0 switches it off. An event that starts
 *    nothing does not use it up: the next one only waits a moment.
 *
 * How many runs a workflow may have at once is not one of them. An independent
 * event that arrives during a run goes to the run admission like any other,
 * which starts, queues or refuses it by the workflow's own settings.
 *
 * An event that starts nothing leaves a log entry that names the node and the
 * reason.
 */

import { loggers } from "@cognia/logging"
import type { WorkflowNodeKind } from "@cognia/plugin-contract/types/workflow/visual"
import type { SubscribedTrigger, TriggerMatchContext } from "./trigger-subscriptions"

const log = loggers.scheduler

/** What a node whose `cooldownMs` is unset gets; the inspector shows the same number. */
export const DEFAULT_TRIGGER_COOLDOWN_MS = 2_000

/**
 * How long a node whose event was refused stands back, so that a burst of
 * events does not ask the run admission about every one of them.
 */
export const REFUSED_TRIGGER_PAUSE_MS = 250

/** Chain-depth ceiling, shared with `workflow-completion-fanout`. */
export const MAX_TRIGGER_CHAIN_DEPTH = 10

export interface TriggerFanOutState {
  /** When each trigger node last handed an event on, by `triggerKey`. */
  lastFired: Map<string, number>
  /** When each trigger node was last refused a run, and why. */
  lastRefused: Map<string, { at: number; reason: string }>
  /** Events without an id a node refused in a row for one reason, by `triggerKey`. */
  refusedInARow: Map<string, { reason: string; count: number }>
  now: () => number
  active: boolean
  unsubscribe?: () => void
}

export function createFanOutState(now: () => number = Date.now): TriggerFanOutState {
  return {
    lastFired: new Map(),
    lastRefused: new Map(),
    refusedInARow: new Map(),
    now,
    active: true,
  }
}

/** Identity of one trigger node. A copied workflow keeps its node ids, so the node id alone is not one. */
export function triggerKey(target: Pick<SubscribedTrigger, "workflowId" | "nodeId">): string {
  return JSON.stringify([target.workflowId, target.nodeId])
}

type TriggerPayload = Record<string, unknown>

export interface FanOutInput {
  state: TriggerFanOutState
  kind: WorkflowNodeKind
  match: TriggerMatchContext
  /**
   * The event's own id. Each such event that starts nothing gets its log entry.
   * Without one (the desktop reports hundreds of changes a second) a row of
   * refusals for one reason is logged when it begins and counted when it ends.
   */
  eventId?: string
  /** What a target receives. A function is asked per target, for data a node has to opt in to. */
  payload:
    TriggerPayload | ((target: SubscribedTrigger) => TriggerPayload | Promise<TriggerPayload>)
  /** The workflows whose runs caused this event. */
  causedBy?: ReadonlySet<string>
  /** How many triggered runs led to this event. */
  chainDepth?: number
  /** Narrows the matches by something the subscription index does not know. */
  accepts?: (target: SubscribedTrigger) => boolean
}

/** Returns how many runs (or handoffs to another Host) the event started. */
export async function fanOutTrigger(input: FanOutInput): Promise<number> {
  const { state, kind, eventId, payload } = input
  if (!state.active) return 0

  const [{ dispatchTrigger }, { findMatchingWorkflows }] = await Promise.all([
    import("./trigger-bridge"),
    import("./trigger-subscriptions"),
  ])
  const matches = findMatchingWorkflows(kind, input.match).filter(input.accepts ?? (() => true))
  if (matches.length === 0) return 0

  const chainDepth = input.chainDepth ?? 0
  const now = state.now()

  const started = await Promise.all(
    matches.map(async (target): Promise<boolean> => {
      const { workflowId, nodeId, params } = target
      const key = triggerKey(target)
      const skip = (reason: string, data: Record<string, unknown> = {}) => {
        const entry = { workflowId, triggerId: nodeId, reason, ...data }
        if (eventId !== undefined) {
          log.warn(`${kind}: event started nothing`, { ...entry, eventId })
          return false
        }
        const row = state.refusedInARow.get(key)
        if (row?.reason === reason) {
          row.count += 1
          return false
        }
        endRow(state, kind, target)
        state.refusedInARow.set(key, { reason, count: 1 })
        log.warn(`${kind}: event started nothing`, entry)
        return false
      }

      if (input.causedBy?.has(workflowId)) return skip("caused-by-own-run")
      if (chainDepth >= MAX_TRIGGER_CHAIN_DEPTH) return skip("chain-too-deep", { chainDepth })
      const cooldownMs =
        typeof params.cooldownMs === "number" ? params.cooldownMs : DEFAULT_TRIGGER_COOLDOWN_MS
      const lastFired = state.lastFired.get(key)
      if (lastFired !== undefined && now - lastFired < cooldownMs) {
        return skip("cooldown", { cooldownMs })
      }
      const refused = state.lastRefused.get(key)
      if (refused && now - refused.at < Math.min(cooldownMs, REFUSED_TRIGGER_PAUSE_MS)) {
        return skip(refused.reason)
      }
      // Counts from here, so that nothing overtakes the dispatch.
      state.lastFired.set(key, now)
      const refuse = (reason: string, data?: Record<string, unknown>) => {
        if (state.lastFired.get(key) === now) {
          if (lastFired === undefined) state.lastFired.delete(key)
          else state.lastFired.set(key, lastFired)
        }
        state.lastRefused.set(key, { at: state.now(), reason })
        return skip(reason, data)
      }

      let admitted = false
      try {
        const outcome = await dispatchTrigger(
          {
            workflowId,
            kind,
            triggerId: nodeId,
            payload: {
              ...(typeof payload === "function" ? await payload(target) : payload),
              chainDepth: chainDepth + 1,
            },
            originAt: now,
          },
          {
            onAdmitted: () => {
              admitted = true
              state.lastRefused.delete(key)
              endRow(state, kind, target)
            },
          }
        )
        return outcome.kind === "admitted" || refuse(outcome.reason)
      } catch (error) {
        // Per-target isolation. Once admitted, the run row carries the failure.
        if (admitted) return true
        return refuse(refusalCode(error), {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    })
  )
  return started.filter(Boolean).length
}

/** Close a row of refusals nobody has counted yet. */
function endRow(state: TriggerFanOutState, kind: string, target: SubscribedTrigger): void {
  const key = triggerKey(target)
  const row = state.refusedInARow.get(key)
  if (!row) return
  state.refusedInARow.delete(key)
  if (row.count > 1) {
    log.warn(`${kind}: ${row.count} events in a row started nothing`, {
      workflowId: target.workflowId,
      triggerId: target.nodeId,
      ...row,
    })
  }
}

/** `workflow-concurrency-limit`, `workflow-queue-full` and the like, when admission named one. */
function refusalCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === "string" ? code : "dispatch-failed"
}

/** Stop a runner: mark it inactive and drop its bus subscription. */
export function disposeFanOut(state: TriggerFanOutState | null): void {
  if (!state) return
  state.active = false
  try {
    state.unsubscribe?.()
  } catch {
    // best-effort
  }
}
