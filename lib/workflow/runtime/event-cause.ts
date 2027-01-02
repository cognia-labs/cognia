/**
 * Which workflow caused an event, for the triggers' loop guard.
 *
 * A trigger must not start the workflow whose own run wrote what it listens
 * for, and must not hold back anything else. Neither "a run is under way" nor
 * "one just started" answers that: both also cover what a person does in the
 * meantime. The answer comes from one of two places:
 *
 *  - the event names its author: an issue entry has an actor, a memory an
 *    origin. An agent that a workflow step started writes under its session or
 *    execution run, and `workflowBehind` leads back from there;
 *  - the event names nobody (a plan entry, a settled task, a desktop change).
 *    Then the step that changes the subject says so while it does, through
 *    `whileActingOn`.
 */

import { getDb } from "@/lib/db/schema"
import type { WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"

const ISSUE_ACTOR_PREFIX = "workflow:"
const EXECUTION_RUN_PREFIX = "execution:workflow:"
/** Same bound as the run ledger's walk. */
const MAX_ANCESTORS = 64

/** The `IssueActor.id` a workflow writes under. */
export function workflowIssueActorId(workflowId: string): string {
  return `${ISSUE_ACTOR_PREFIX}${workflowId}`
}

/** The workflow an `IssueActor.id` names, if it names one. */
export function workflowOfIssueActorId(actorId: string | undefined): string | undefined {
  return actorId?.startsWith(ISSUE_ACTOR_PREFIX)
    ? actorId.slice(ISSUE_ACTOR_PREFIX.length)
    : undefined
}

export interface WorkflowCause {
  workflowId: string
  runId: string
  /** How many triggered runs led to this one. */
  chainDepth: number
  /** The run is part of a test made from a draft. */
  preview: boolean
}

/**
 * The workflow whose run an agent is working for, or `undefined`.
 *
 * An agent step runs its turn under the workflow run's own id as session id;
 * whatever that turn starts records the run as an ancestor. Runs synthesized
 * for a plan or a Squad are passed over: nothing listens to them, and the
 * workflow that started them is further up.
 */
export async function workflowBehind(ref: {
  sessionId?: string
  executionRunId?: string
}): Promise<WorkflowCause | undefined> {
  const db = getDb()
  let next =
    ref.executionRunId ?? (ref.sessionId ? `${EXECUTION_RUN_PREFIX}${ref.sessionId}` : undefined)
  for (let walked = 0; next && walked < MAX_ANCESTORS; walked += 1) {
    if (next.startsWith(EXECUTION_RUN_PREFIX)) {
      const run = await db.workflowRuns.get(next.slice(EXECUTION_RUN_PREFIX.length))
      if (run && !run.workflowId.startsWith("__")) {
        return {
          workflowId: run.workflowId,
          runId: run.id,
          chainDepth: chainDepthOfRun(run),
          preview: run.lineage?.preview === true,
        }
      }
    }
    next = (await db.executionRuns.get(next))?.parentRunId
  }
  return undefined
}

/**
 * How many triggered runs led to a run: what the trigger that started it says,
 * or what the run that called it handed on. A manual start is never part of a
 * chain of its own; its payload holds the caller's inputs.
 */
export function chainDepthOfRun(
  run: Pick<WorkflowRunRow, "triggerKind" | "triggerPayload" | "lineage">
): number {
  const { chainDepth } = (run.triggerPayload ?? {}) as { chainDepth?: unknown }
  const stamped =
    run.triggerKind !== "trigger.manual" && typeof chainDepth === "number" && chainDepth > 0
      ? Math.floor(chainDepth)
      : 0
  return Math.max(Number.isFinite(stamped) ? stamped : 0, run.lineage?.chainDepth ?? 0)
}

/**
 * How long after a step ended its effects still count as its own: a window
 * takes focus, and an entry is published, a moment after the call returned.
 */
const SETTLE_MS = 2_000

interface Acting {
  workflowId: string
  from: number
  /** Absent while the step is still at it. */
  until?: number
}

const acting = new Map<string, Acting[]>()

/** Subject for everything that happens on the desktop itself. */
export const DESKTOP_SUBJECT = "desktop"

export function planSubject(planId: string): string {
  return `plan:${planId}`
}

export function taskSubject(taskId: string): string {
  return `task:${taskId}`
}

/** Run `act`, and count what it does to `subject` as the workflow's own. */
export async function whileActingOn<T>(
  subject: string,
  workflowId: string,
  act: () => Promise<T>
): Promise<T> {
  const entry: Acting = { workflowId, from: Date.now() }
  remember(subject, entry)
  try {
    return await act()
  } finally {
    entry.until = Date.now() + SETTLE_MS
  }
}

/** Count the plan a step just created as the workflow's own. Its id is only known afterwards. */
export function noteActedOn(subject: string, workflowId: string, from: number): void {
  remember(subject, { workflowId, from, until: Date.now() + SETTLE_MS })
}

function remember(subject: string, entry: Acting): void {
  const now = Date.now()
  for (const [key, entries] of acting) {
    const live = entries.filter((known) => known.until === undefined || known.until >= now)
    if (live.length > 0) acting.set(key, live)
    else acting.delete(key)
  }
  acting.set(subject, [...(acting.get(subject) ?? []), entry])
}

/** The workflows whose steps were changing `subject` at the time `at`. */
export function workflowsActingOn(subject: string, at: number): ReadonlySet<string> {
  return new Set(
    (acting.get(subject) ?? [])
      .filter((entry) => entry.from <= at && (entry.until === undefined || at <= entry.until))
      .map((entry) => entry.workflowId)
  )
}

/** Test-only: forget every step that was acting. */
export function _resetEventCausesForTest(): void {
  acting.clear()
}
