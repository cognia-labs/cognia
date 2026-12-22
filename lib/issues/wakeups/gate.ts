/**
 * The `issue-wakeup` fire gate (`registerEventFireGate`).
 *
 * Runs before the scheduler records an execution, so everything that should
 * cost a rule nothing is decided here:
 *
 *   - held inputs are released when the run that blocked them settles, the
 *     issue that held them in triage is accepted, or a parent that held its
 *     sub-issue hand-off in backlog leaves it (`isReleaseMoment`). A rule
 *     that watches ANOTHER issue never hears those: the bridge releases it;
 *   - an input that fires is written to the rule first, so it survives the
 *     process between this verdict and its delivery;
 *   - an event the rule's own run caused never refires it;
 *   - the match (kinds, actor kinds, target statuses) and the condition
 *     (the sub-issue barrier advanced, the watched issue finished, a linked
 *     pull request merged or its checks settled) must hold; a children-done
 *     fire carries the barrier it reached;
 *   - an input that arrives while the issue's run cannot take it is held on
 *     the rule instead of firing, so it is neither lost nor turned into a
 *     second run racing the first;
 *   - the platform children-done rule holds its hand-off while the parent
 *     sits in backlog: nobody has started the parent, so there is no one to
 *     hand to yet. Every stage that finishes meanwhile is held, and the parent
 *     is woken ONCE, with all of them, when it leaves backlog. An author's
 *     children-done rule is not held: its author asked for it explicitly.
 *
 * Loop and rate protection are NOT here: tripping them is a fire that pauses
 * the rule, and a person reading the rule's history should see that fire.
 */

import type { ScheduledTask } from "@/types/scheduler"
import type {
  IssueActivityEventData,
  IssueChildrenBarrier,
  IssueWakeupPayload,
} from "@cognia/plugin-contract/types/issues/index"
import type { EventFireInput, EventFireVerdict } from "@/lib/scheduler/task-scheduler"
import { getIssue, listIssues } from "@/lib/db/issues"
import { listIssueRuns } from "@/lib/db/issue-runs"
import { canSteerIssueRun } from "@/lib/issues/run/registry"
import { hasMergedPullRequest, hasSettledPullRequestChecks } from "@/lib/issues/pull-requests"
import {
  appendDeferred,
  barrierAdvanced,
  childrenBarrier,
  describeBarrier,
  evidenceFromActivity,
  isReleaseMoment,
  isSameWakeupInput,
  isTerminalIssueStatus,
  matchesWakeup,
  readActivityData,
  readWakeupPayload,
  type BarrierChild,
} from "./model"
import { updateIssueWakeupInputs } from "./service"

/** Merged over the payload of a fire that releases held inputs. */
export const WAKEUP_RELEASE_FLAG = "wakeupRelease"

/** Merged over the payload of a children-done fire: the `IssueChildrenBarrier` it reached. */
export const WAKEUP_BARRIER_KEY = "wakeupBarrier"

/**
 * Merged over the payload of a fire whose input was written to the rule first.
 * The executor reads the rule, and an input no longer there was delivered.
 */
export const WAKEUP_HELD_FLAG = "wakeupInputHeld"

export interface IssueWakeupGateDeps {
  hold: typeof updateIssueWakeupInputs
}

const defaultDeps: IssueWakeupGateDeps = { hold: updateIssueWakeupInputs }

export type ConditionVerdict = { holds: false } | { holds: true; barrier?: IssueChildrenBarrier }

/** A children-done rule's sub-issues and how it counts them. */
async function barrierInput(payload: IssueWakeupPayload, stage: number | undefined) {
  const children: BarrierChild[] = (await listIssues({ parentId: payload.issueId })).map(
    (child) => ({
      id: child.id,
      status: child.status,
      ...(child.stage !== undefined ? { stage: child.stage } : {}),
    })
  )
  return {
    children,
    options: {
      ...(stage !== undefined ? { stage } : {}),
      // The platform rule hands off stage by stage; an author's rule waits
      // for its own stage (or everything).
      eachStage: payload.system === "children-done",
    },
  }
}

/**
 * Does the rule's condition hold right now, whatever event asked? What an
 * input that waited is checked against before it goes out: a sub-issue may
 * have been reopened, or the watched issue, since the input was accepted.
 */
export async function wakeupConditionNow(payload: IssueWakeupPayload): Promise<ConditionVerdict> {
  const condition = payload.condition
  if (!condition) return { holds: true }
  switch (condition.kind) {
    case "children-done": {
      const { children, options } = await barrierInput(payload, condition.stage)
      const barrier = childrenBarrier(children, options)
      return barrier ? { holds: true, barrier } : { holds: false }
    }
    case "issue-finished": {
      const target = await getIssue(condition.issueId)
      return { holds: Boolean(target && isTerminalIssueStatus(target.status)) }
    }
    case "pr-merged": {
      const issue = await getIssue(payload.issueId)
      return { holds: Boolean(issue && hasMergedPullRequest(issue)) }
    }
    case "pr-checks": {
      const issue = await getIssue(payload.issueId)
      return { holds: Boolean(issue && hasSettledPullRequestChecks(issue, condition.result)) }
    }
  }
}

/** The child that changed, as it was before the change the event reports. */
function childBefore(child: BarrierChild, data: IssueActivityEventData): BarrierChild {
  if (child.id !== data.subjectId) return child
  if (data.kind === "child_status_changed" && data.from) return { ...child, status: data.from }
  if (data.kind === "child_stage_changed" && data.fromStage !== undefined) {
    const { stage: _stage, ...rest } = child
    return data.fromStage === null ? rest : { ...rest, stage: data.fromStage }
  }
  return child
}

async function conditionHolds(
  payload: IssueWakeupPayload,
  data: IssueActivityEventData
): Promise<ConditionVerdict> {
  const condition = payload.condition
  if (!condition) return { holds: true }
  switch (condition.kind) {
    case "children-done": {
      if (
        data.kind !== "child_status_changed" &&
        data.kind !== "child_stage_changed" &&
        data.kind !== "child_removed"
      ) {
        return { holds: false }
      }
      const { children, options } = await barrierInput(payload, condition.stage)
      const after = childrenBarrier(children, options)
      // A child that left counted before it went: with an unfinished one
      // gone, the barrier over the children that remain can now be reached.
      const departed: BarrierChild[] =
        data.kind === "child_removed" &&
        data.from !== undefined &&
        !children.some((child) => child.id === data.subjectId)
          ? [
              {
                id: data.subjectId,
                status: data.from,
                ...(typeof data.fromStage === "number" ? { stage: data.fromStage } : {}),
              },
            ]
          : []
      const before = childrenBarrier(
        [...children.map((child) => childBefore(child, data)), ...departed],
        options
      )
      return barrierAdvanced(before, after) ? { holds: true, barrier: after } : { holds: false }
    }
    case "issue-finished": {
      if (data.kind !== "status_changed" || !isTerminalIssueStatus(data.to)) return { holds: false }
      return wakeupConditionNow(payload)
    }
    case "pr-merged": {
      if (data.kind !== "pr_state_changed" || data.prTo !== "merged") return { holds: false }
      return wakeupConditionNow(payload)
    }
    case "pr-checks": {
      if (data.kind !== "pr_checks_changed") return { holds: false }
      const settled = condition.result
        ? data.ciTo === condition.result
        : data.ciTo === "passing" || data.ciTo === "failing"
      if (!settled) return { holds: false }
      // The trail says a PR's checks moved; the refs say whether an OPEN one
      // still sits there (a PR merged in the same sweep is no answer).
      return wakeupConditionNow(payload)
    }
  }
}

export function createIssueWakeupFireGate(deps: IssueWakeupGateDeps = defaultDeps) {
  return async function issueWakeupFireGate(
    task: ScheduledTask,
    event: EventFireInput
  ): Promise<EventFireVerdict> {
    const payload = readWakeupPayload(task.payload)
    if (!payload) return { fire: false, reason: "not-a-wakeup" }
    const data = readActivityData(event.data)
    if (!data) return { fire: false, reason: "not-issue-activity" }

    const activeRuns = await listIssueRuns({ issueId: payload.issueId, activeOnly: true })

    const verdict = await ((): Promise<ConditionVerdict & { reason?: string }> => {
      if (data.originTaskId === task.id) return Promise.resolve({ holds: false, reason: "own-run" })
      if (!matchesWakeup(payload.match, data)) {
        return Promise.resolve({ holds: false, reason: "no-match" })
      }
      return conditionHolds(payload, data)
    })()

    // What held these inputs back is over. The event that says so goes out
    // with them when the rule was listening for it as well.
    if (
      payload.deferred?.length &&
      data.subjectId === payload.issueId &&
      isReleaseMoment(data) &&
      activeRuns.length === 0
    ) {
      if (verdict.holds) {
        await deps.hold(task.id, (held) => appendDeferred(held, evidenceFromActivity(data)))
      }
      return { fire: true, payload: { [WAKEUP_RELEASE_FLAG]: true } }
    }

    if (!verdict.holds) return { fire: false, reason: verdict.reason ?? "condition-unmet" }
    const { barrier } = verdict
    const holdInput = async (reason: string): Promise<EventFireVerdict> => {
      const evidence = evidenceFromActivity(data)
      // Which hand-off this was: the barrier may have moved on by its release.
      if (barrier) evidence.summary = `${evidence.summary} — ${describeBarrier(barrier)}`
      await deps.hold(task.id, (held) => appendDeferred(held, evidence))
      return { fire: false, reason }
    }

    if (payload.system === "children-done" && barrier) {
      const parent = await getIssue(payload.issueId)
      if (parent?.status === "backlog") return holdInput("held-parent-in-backlog")
    }

    const active = activeRuns[0]
    if (active && !(await canSteerIssueRun(active))) {
      return holdInput("held-for-active-run")
    }
    const evidence = evidenceFromActivity(data)
    let replayed = false
    await deps.hold(task.id, (held) => {
      replayed = held.some((input) => isSameWakeupInput(input, evidence))
      return appendDeferred(held, evidence)
    })
    // Accepted before this process started: the boot release delivers it.
    if (replayed) return { fire: false, reason: "already-held" }
    return {
      fire: true,
      payload: { [WAKEUP_HELD_FLAG]: true, ...(barrier ? { [WAKEUP_BARRIER_KEY]: barrier } : {}) },
    }
  }
}
