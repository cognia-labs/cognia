/**
 * The `issue-wakeup` executor: one fire becomes one delivery.
 *
 * The fire gate (`gate.ts`) already decided the input is for this rule. The
 * executor re-reads everything fresh — the rule, the issue, the runs — since
 * a fire can wait in the scheduler's queue, and then:
 *
 *   0. Skips a fire that has nothing left to do: the rule was deleted, paused
 *      or spent since, its inputs already went out, or its condition no longer
 *      holds. Skipping never spends a one-shot rule.
 *   1. Stops the rule when it must: the issue is gone (the rule is deleted),
 *      finished (`issue-closed`), the fire continues a chain that already
 *      visited this rule {@link ISSUE_WAKEUP_MAX_CHAIN_VISITS} times with no
 *      person in between (`loop`; system rules are exempt, since a stage
 *      hand-off crosses issues by design), or an event rule already fired
 *      {@link ISSUE_WAKEUP_RATE_LIMIT_PER_HOUR} times this hour (`rate`).
 *   2. Delivers by what the issue looks like right now:
 *        active run   → the brief is steered into it (`joined`); when the run
 *                       cannot take it, the inputs are held until it settles;
 *        agent/squad  → a new run through `startIssueRun`, refuse-or-dispatch
 *                       like every other door, carrying the chain onward; an
 *                       issue in triage refuses a derived run, so the inputs
 *                       are held until someone accepts it;
 *        a person     → a `wakeup_fired` trail entry the notification funnel
 *                       turns into a directed notification;
 *        nobody       → the trail entry is the whole delivery.
 *      A one-shot timer the issue cannot take yet is held the same way: the
 *      rule remembers when it came due and goes out once, when it can.
 *   3. Takes exactly the inputs it delivered off the rule, and consumes a
 *      one-shot rule. An input that arrived meanwhile stays for its own fire.
 *
 * An abort is honoured up to the moment something is handed over: the inputs
 * stay on the rule. Delivery is at least once across a crash, and the
 * `eventIds` of each `wakeup_fired` entry keep a replay from repeating it.
 */

import type { ScheduledTask, TaskExecution, TaskExecutorResult } from "@/types/scheduler"
import type {
  Issue,
  IssueRun,
  IssueWakeupDelivery,
  IssueWakeupEvidence,
  IssueWakeupPauseReason,
} from "@cognia/plugin-contract/types/issues/index"
import {
  ISSUE_WAKEUP_PAUSE_TERMINAL_REASONS,
  ISSUE_WAKEUP_TASK_TYPE,
  ISSUE_WAKEUP_MAX_CHAIN_VISITS,
  issueWakeupEventSource,
} from "@cognia/plugin-contract/types/issues/index"
import { getIssue, listIssues } from "@/lib/db/issues"
import { getIssueProject } from "@/lib/db/issue-projects"
import type { IssueRunRefusalReason } from "@/lib/issues/run/types"
import { appendIssueEvent, listIssueEvents } from "@/lib/db/issue-events"
import { listIssueRuns } from "@/lib/db/issue-runs"
import {
  IssueRunRefusedError,
  listIssueRunOptions,
  startIssueRun,
  steerIssueRun,
} from "@/lib/issues/run/registry"
import { completeAcceptedIssues } from "@/lib/issues/verdict"
import { SYSTEM_WAKEUP_ACTOR } from "./actor"
import {
  ISSUE_WAKEUP_RATE_LIMIT_PER_HOUR,
  appendDeferred,
  buildWakeupBrief,
  chainOfInputs,
  effectiveWakeupInstruction,
  evidenceFromActivity,
  isHoldingWakeup,
  isOverWakeupRate,
  isPeriodicWakeup,
  isSameWakeupInput,
  isTerminalIssueStatus,
  isWakeupLoop,
  readActivityData,
  readBarrier,
  readHeldDueAt,
  readWakeupPayload,
  withoutInputs,
} from "./model"
import {
  consumeIssueWakeup,
  getIssueWakeup,
  listAllIssueWakeups,
  listIssueWakeups,
  pauseIssueWakeupFor,
  updateIssueWakeupInputs,
} from "./service"
import {
  WAKEUP_BARRIER_KEY,
  WAKEUP_HELD_FLAG,
  WAKEUP_RELEASE_FLAG,
  couldTakeHeldInputs,
  createIssueWakeupFireGate,
  stoppedByPerson,
  wakeupConditionNow,
} from "./gate"
import {
  getTaskScheduler,
  registerEventFireGate,
  registerTaskExecutor,
  registerTaskExpiryHandler,
} from "@/lib/scheduler/task-scheduler"

/** Merged over the payload of the one run a rule's deadline starts (`onTimeout: "wake"`). */
export const WAKEUP_TIMEOUT_FLAG = "wakeupTimedOut"

export interface IssueWakeupExecutorDeps {
  now: () => number
  loadTask: (taskId: string) => Promise<ScheduledTask | null>
  /** Start times of this task's earlier EVENT fires, newest first. */
  priorEventFires: (taskId: string, excludeExecutionId: string) => Promise<Date[]>
  deleteTask: (taskId: string) => Promise<void>
  pause: (taskId: string, reason: IssueWakeupPauseReason) => Promise<void>
  consume: (taskId: string) => Promise<void>
  updateInputs: typeof updateIssueWakeupInputs
  steer: typeof steerIssueRun
  startRun: typeof startIssueRun
  listRunOptions: typeof listIssueRunOptions
}

async function schedulerTable() {
  const { schedulerDb } = await import("@/lib/scheduler/scheduler-db")
  return schedulerDb
}

const defaultDeps: IssueWakeupExecutorDeps = {
  now: Date.now,
  loadTask: async (taskId) => (await schedulerTable()).getTask(taskId),
  priorEventFires: async (taskId, excludeExecutionId) => {
    const rows = await (
      await schedulerTable()
    ).getTaskExecutions(taskId, ISSUE_WAKEUP_RATE_LIMIT_PER_HOUR + 2)
    return rows
      .filter(
        (row) =>
          row.id !== excludeExecutionId && row.triggerSource === "event" && row.status !== "skipped"
      )
      .map((row) => row.startedAt)
  },
  deleteTask: async (taskId) => {
    await getTaskScheduler().deleteTask(taskId)
  },
  pause: (taskId, reason) => pauseIssueWakeupFor(taskId, reason),
  consume: consumeIssueWakeup,
  updateInputs: updateIssueWakeupInputs,
  steer: steerIssueRun,
  startRun: startIssueRun,
  listRunOptions: listIssueRunOptions,
}

/**
 * Refusals that mean "not yet" rather than "never": the input is held on the
 * rule and released by the gate when the run settles or triage is accepted,
 * by {@link releaseHeldIssueWakeupsForIssue} for a rule that watches another
 * issue, or by {@link releaseHeldIssueWakeupsForProject} when the project
 * reopens.
 */
const HELD_REFUSALS: ReadonlySet<IssueRunRefusalReason> = new Set([
  "run-active",
  "issue-in-triage",
  "project-paused",
  "project-closed",
])

function paused(reason: IssueWakeupPauseReason, error: string): TaskExecutorResult {
  return {
    success: false,
    error,
    terminalReason: ISSUE_WAKEUP_PAUSE_TERMINAL_REASONS[reason],
    output: { outcome: "paused", reason },
  }
}

/** Identifiers for the subjects an input names, so the brief can say "on MERC-7". */
async function identifiersFor(
  issue: Issue,
  inputs: readonly IssueWakeupEvidence[]
): Promise<Map<string, string>> {
  const map = new Map<string, string>([[issue.id, issue.identifier]])
  for (const input of inputs) {
    if (map.has(input.subjectId)) continue
    const subject = await getIssue(input.subjectId)
    if (subject) map.set(subject.id, subject.identifier)
  }
  return map
}

function skipped(why: string): TaskExecutorResult {
  return { success: true, output: { outcome: "skipped", why } }
}

/** Trail entries an earlier fire of this rule already delivered. */
async function deliveredEventIds(issueId: string, taskId: string): Promise<Set<string>> {
  const ids = new Set<string>()
  for (const { payload } of await listIssueEvents({ issueId })) {
    if (payload.kind !== "wakeup_fired" || payload.taskId !== taskId) continue
    for (const id of payload.eventIds ?? []) ids.add(id)
  }
  return ids
}

async function recordFired(
  issue: Issue,
  task: ScheduledTask,
  instruction: string,
  delivery: IssueWakeupDelivery,
  inputs: readonly IssueWakeupEvidence[],
  runId?: string,
  timedOut = false
): Promise<void> {
  const eventIds = inputs.flatMap((input) => (input.eventId ? [input.eventId] : []))
  await appendIssueEvent({
    issueId: issue.id,
    payload: {
      kind: "wakeup_fired",
      taskId: task.id,
      delivery,
      ...(runId ? { runId } : {}),
      instruction,
      inputs: inputs.length,
      ...(eventIds.length > 0 ? { eventIds } : {}),
      ...(timedOut ? { timedOut: true as const } : {}),
    },
  })
}

export function createIssueWakeupExecutor(overrides: Partial<IssueWakeupExecutorDeps> = {}) {
  const deps: IssueWakeupExecutorDeps = { ...defaultDeps, ...overrides }

  return async function executeIssueWakeupTask(
    task: ScheduledTask,
    execution: TaskExecution,
    signal: AbortSignal
  ): Promise<TaskExecutorResult> {
    const queued = readWakeupPayload(task.payload)
    if (!queued) {
      return {
        success: false,
        error: "This task's payload is not an issue wakeup (it needs issueId and instruction).",
        terminalReason: "wakeup-refused",
      }
    }
    const envelope = (task.payload as Record<string, unknown>).event as
      { data?: unknown } | undefined
    const release = (task.payload as Record<string, unknown>)[WAKEUP_RELEASE_FLAG] === true
    const timedOut = (task.payload as Record<string, unknown>)[WAKEUP_TIMEOUT_FLAG] === true
    const eventData = readActivityData(envelope?.data)
    const byEvent = !timedOut && (release || Boolean(eventData))
    // The rule is read from its row, not from the snapshot the fire was queued
    // with: it may have been edited, paused or handed more inputs since.
    const latest = await deps.loadTask(task.id)
    if (!latest) return skipped("wakeup-deleted")
    if (byEvent && latest.status !== "active") return skipped("wakeup-inactive")
    const payload = readWakeupPayload(latest.payload) ?? queued
    const held = payload.deferred ?? []
    const own = eventData && !release ? evidenceFromActivity(eventData) : undefined
    if (own && (task.payload as Record<string, unknown>)[WAKEUP_HELD_FLAG] === true) {
      // The gate wrote it to the rule. Gone means another fire carried it.
      if (!held.some((input) => isSameWakeupInput(input, own))) return skipped("already-delivered")
    }
    let inputs = own ? appendDeferred(held, own) : [...held]

    let issue = await getIssue(payload.issueId)
    if (issue?.acceptedResult) {
      // The merge or sub-issue that woke this rule can be the last thing an
      // accepted issue waited for. A new run would undo the acceptance.
      await completeAcceptedIssues()
      issue = await getIssue(payload.issueId)
    }
    if (!issue) {
      await deps.deleteTask(task.id)
      return paused(
        "issue-closed",
        `Issue ${payload.issueId} no longer exists; the wakeup was removed.`
      )
    }
    if (isTerminalIssueStatus(issue.status)) {
      // The deadline already expired the rule; a finished issue needs no wake.
      if (timedOut) return skipped("issue-finished")
      await deps.pause(task.id, "issue-closed")
      return paused("issue-closed", `${issue.identifier} is ${issue.status}; its wakeups stopped.`)
    }

    /** Takes these off the rule. Whatever arrived meanwhile stays held. */
    const settleInputs = (taken: readonly IssueWakeupEvidence[]) =>
      deps.updateInputs(task.id, (now) => withoutInputs(now, taken))

    if (inputs.some((input) => input.eventId)) {
      const before = await deliveredEventIds(issue.id, task.id)
      const repeated = inputs.filter((input) => input.eventId && before.has(input.eventId))
      if (repeated.length > 0) {
        await settleInputs(repeated)
        inputs = withoutInputs(inputs, repeated)
      }
    }
    const heldDueAt = readHeldDueAt(latest)
    if (byEvent && inputs.length === 0 && heldDueAt === undefined) return skipped("nothing-held")

    let barrier = readBarrier((task.payload as Record<string, unknown>)[WAKEUP_BARRIER_KEY])
    if (byEvent && payload.condition) {
      const condition = await wakeupConditionNow(payload)
      if (!condition.holds) {
        // What it waited for was undone while the input waited (a sub-issue
        // reopened). It fires again when that happens again.
        await settleInputs(inputs)
        return skipped("condition-unmet")
      }
      barrier = condition.barrier ?? barrier
    }

    const chain = chainOfInputs(inputs)
    if (!payload.system && isWakeupLoop(chain, task.id)) {
      await deps.pause(task.id, "loop")
      return paused(
        "loop",
        `This wakeup was reached ${ISSUE_WAKEUP_MAX_CHAIN_VISITS} times on one chain of agent runs with no person in between (${chain.join(" → ")}).`
      )
    }
    if (task.trigger.type === "event" && !release && !timedOut) {
      const prior = await deps.priorEventFires(task.id, execution.id)
      if (isOverWakeupRate(prior, deps.now())) {
        await deps.pause(task.id, "rate")
        return paused(
          "rate",
          `This wakeup already fired ${ISSUE_WAKEUP_RATE_LIMIT_PER_HOUR} times in the last hour.`
        )
      }
    }

    const periodic = isPeriodicWakeup(task)
    const identifiersById = await identifiersFor(issue, inputs)
    // Resolved now, not when the rule was written: a container default a
    // person changed since reaches every parent's next hand-off.
    const instruction = effectiveWakeupInstruction(
      payload,
      payload.system ? await getIssueProject(issue.issueProjectId) : undefined
    )
    const brief = (joined: boolean) =>
      buildWakeupBrief({
        taskId: task.id,
        instruction,
        identifier: issue.identifier,
        inputs,
        joined,
        periodic,
        identifiersById,
        ...(barrier ? { barrier } : {}),
        ...(timedOut && task.endAt ? { timedOutAt: task.endAt } : {}),
        ...(heldDueAt !== undefined ? { heldDueAt: new Date(heldDueAt) } : {}),
      })
    const delivered = async (
      delivery: IssueWakeupDelivery,
      runId?: string,
      extra: Record<string, unknown> = {}
    ): Promise<TaskExecutorResult> => {
      await recordFired(issue, task, instruction, delivery, inputs, runId, timedOut)
      if (inputs.length > 0 || heldDueAt !== undefined) {
        await deps.updateInputs(
          task.id,
          (now) => withoutInputs(now, inputs),
          () => ({
            heldDueAt: undefined,
          })
        )
      }
      if (payload.once) await deps.consume(task.id)
      return {
        success: true,
        output: { outcome: delivery, inputs: inputs.length, ...(runId ? { runId } : {}), ...extra },
      }
    }
    const hold = async (why: string, run?: IssueRun): Promise<TaskExecutorResult> => {
      // An expired rule is never fired again, so nothing would release what it
      // held: the deadline's wake lands on the trail instead of being lost.
      if (timedOut) return delivered("trail", run?.id, { why })
      // A cron or interval tick has a next one; a single timer has not.
      const dueAt = task.trigger.type === "once" ? task.trigger.runAt?.getTime() : undefined
      if (inputs.length > 0 || dueAt !== undefined) {
        await deps.updateInputs(
          task.id,
          (now) => inputs.reduce(appendDeferred, [...now]),
          () => (dueAt !== undefined ? { heldDueAt: dueAt } : {})
        )
      }
      return {
        success: true,
        terminalReason: "wakeup-deferred",
        output: {
          outcome: "deferred",
          why,
          inputs: inputs.length,
          ...(run ? { runId: run.id } : {}),
        },
      }
    }

    const refused = async (
      error: string,
      output: Record<string, unknown>
    ): Promise<TaskExecutorResult> => {
      // This fire's own input was answered with a no. What it found held stays.
      if (own) await settleInputs([own])
      return {
        success: false,
        error,
        terminalReason: "wakeup-refused",
        output: { outcome: "refused", ...output },
      }
    }
    /** Asked right before each hand-over: may this fire still act? */
    const stopReason = async (): Promise<TaskExecutorResult | null> => {
      if (signal.aborted) {
        return { success: false, error: "The wakeup was cancelled before it delivered anything." }
      }
      if (!byEvent) return null
      const now = await deps.loadTask(task.id)
      if (signal.aborted) return stopReason()
      return now?.status === "active" ? null : skipped("wakeup-inactive")
    }

    if (payload.system === "children-done" && byEvent && issue.status === "backlog") {
      return hold("parent-in-backlog")
    }

    const active = (await listIssueRuns({ issueId: issue.id, activeOnly: true }))[0]
    if (active) {
      // A wakeup is a derived input: it joins the running turn at its boundary,
      // behind anything the person said meanwhile (ADR-0252 §5).
      const stop = await stopReason()
      if (stop) return stop
      if (await deps.steer(active, brief(true), { origin: "derived" })) {
        return delivered("joined", active.id)
      }
      return hold("active-run-not-steerable", active)
    }

    const assignee = issue.assignee
    if (!assignee || assignee.kind === "human") {
      return (await stopReason()) ?? delivered(assignee ? "notified" : "trail")
    }

    // A person stopped this work (ADR-0247 §7): an event never restarts it.
    // The inputs wait on the rule until a person runs the issue again, which
    // makes that run the newest one and lifts the stop.
    if (await stoppedByPerson(issue.id)) return hold("stopped")

    let adapterId = payload.adapterId
    if (!adapterId) {
      const options = await deps.listRunOptions(issue.id, undefined, "wakeup")
      const accepting = options.find((option) => option.verdict.ok)
      if (!accepting) {
        const reasons = options.map((option) =>
          option.verdict.ok ? option.adapter.id : `${option.adapter.id}: ${option.verdict.reason}`
        )
        const waiting = options.find(
          (option) => !option.verdict.ok && HELD_REFUSALS.has(option.verdict.reason)
        )
        if (waiting && !waiting.verdict.ok) return hold(waiting.verdict.reason)
        return refused(
          `No run engine accepts ${issue.identifier} (${reasons.join("; ") || "none registered"}).`,
          { reasons }
        )
      }
      adapterId = accepting.adapter.id
    }

    const stop = await stopReason()
    if (stop) return stop
    try {
      const run = await deps.startRun({
        issueId: issue.id,
        adapterId,
        by: payload.author ?? SYSTEM_WAKEUP_ACTOR,
        origin: "wakeup",
        brief: brief(false),
        wakeup: {
          taskId: task.id,
          chain: [...chain, task.id],
          statusBefore: issue.status,
          periodic,
        },
      })
      return delivered("run", run.id, { adapterId })
    } catch (error) {
      if (error instanceof IssueRunRefusedError) {
        // Another door started a run between our read and the dispatch, or
        // the issue went into triage: either way the input waits.
        if (HELD_REFUSALS.has(error.reason)) return hold(error.reason)
        return refused(
          `${issue.identifier} was refused by ${adapterId}: ${error.reason}${error.detail ? ` (${error.detail})` : ""}`,
          { reason: error.reason, detail: error.detail ?? null }
        )
      }
      // The failed dispatch settles as `run_failed`, itself a release moment:
      // inputs left on the rule would start it again, without end.
      if (inputs.length > 0) await settleInputs(inputs)
      throw error
    }
  }
}

let registered = false

/**
 * Register the executor and the fire gate. Idempotent and synchronous, so the
 * scheduler's owner loader (`executor-owners.ts`) finds both the moment it
 * returns. The issue tracker boot reaches this through a dynamic import, which
 * keeps the scheduler graph out of the tracker's own import cost.
 */
export function registerIssueWakeupExecutor(): void {
  if (registered) return
  registered = true
  registerTaskExecutor(ISSUE_WAKEUP_TASK_TYPE, createIssueWakeupExecutor())
  registerEventFireGate(ISSUE_WAKEUP_TASK_TYPE, createIssueWakeupFireGate())
  registerTaskExpiryHandler(ISSUE_WAKEUP_TASK_TYPE, wakeOnTimeout)
}

/**
 * A rule whose deadline passed before its condition held, set to wake: one
 * last run through the executor, flagged so the brief says the wait ran out.
 * Only for the deadline (`ended`): a spent fire budget is not a timeout.
 */
export async function wakeOnTimeout(
  task: ScheduledTask,
  reason: "ended" | "max-runs-reached"
): Promise<void> {
  if (reason !== "ended") return
  if (readWakeupPayload(task.payload)?.onTimeout !== "wake") return
  await getTaskScheduler().runTaskNow(task.id, {
    triggerSource: "schedule",
    payload: { [WAKEUP_TIMEOUT_FLAG]: true },
  })
}

export interface ReleaseHeldWakeupsDeps {
  listWakeups: (issueId: string) => Promise<ScheduledTask[]>
  listAllWakeups: () => Promise<ScheduledTask[]>
  run: (taskId: string) => Promise<unknown>
}

const defaultReleaseDeps: ReleaseHeldWakeupsDeps = {
  listWakeups: listIssueWakeups,
  listAllWakeups: listAllIssueWakeups,
  run: (taskId) =>
    getTaskScheduler().runTaskNow(taskId, {
      triggerSource: "event",
      payload: { [WAKEUP_RELEASE_FLAG]: true },
    }),
}

/**
 * Run each rule that can deliver what it holds once through the executor with
 * the release flag, exactly as a gate release does. One rule that cannot run
 * here does not keep the others back.
 */
async function releaseHeld(
  issue: Issue,
  tasks: readonly ScheduledTask[],
  run: ReleaseHeldWakeupsDeps["run"]
): Promise<string[]> {
  const released: string[] = []
  for (const task of tasks) {
    if (!(await couldTakeHeldInputs(issue, task))) continue
    try {
      await run(task.id)
      released.push(task.id)
    } catch (error) {
      console.warn(
        `[issues/wakeups] releasing ${task.id} failed:`,
        error instanceof Error ? error.message : String(error)
      )
    }
  }
  return released
}

/**
 * A project was resumed or reopened: send out what its issues' rules held
 * while it was not open (`project-paused` / `project-closed`). Nothing else
 * would: the gate releases on an issue's own trail, and a project's status is
 * not on any issue's trail.
 */
export async function releaseHeldIssueWakeupsForProject(
  issueProjectId: string,
  overrides: Partial<ReleaseHeldWakeupsDeps> = {}
): Promise<string[]> {
  const deps = { ...defaultReleaseDeps, ...overrides }
  const released: string[] = []
  for (const issue of await listIssues({ issueProjectId })) {
    released.push(...(await releaseHeld(issue, await deps.listWakeups(issue.id), deps.run)))
  }
  return released
}

/**
 * What held an issue's inputs back is over (`isReleaseMoment`): send out what
 * its rules on OTHER sources hold. The scheduler asks the gate only about
 * rules listening on the source that spoke, so a rule waiting for issue B
 * never hears that its own issue A is free again.
 */
export async function releaseHeldIssueWakeupsForIssue(
  issueId: string,
  overrides: Partial<ReleaseHeldWakeupsDeps> = {}
): Promise<string[]> {
  const deps = { ...defaultReleaseDeps, ...overrides }
  const issue = await getIssue(issueId)
  if (!issue) return []
  const ownSource = issueWakeupEventSource(issueId)
  const elsewhere = (await deps.listWakeups(issueId)).filter(
    (task) => !(task.trigger.type === "event" && task.trigger.eventSource === ownSource)
  )
  return releaseHeld(issue, elsewhere, deps.run)
}

/** One rule was resumed: send out what it holds, if its issue can take it. */
export async function releaseHeldIssueWakeup(
  taskId: string,
  overrides: Partial<Pick<ReleaseHeldWakeupsDeps, "run">> = {}
): Promise<string[]> {
  const task = await getIssueWakeup(taskId)
  const payload = task && readWakeupPayload(task.payload)
  const issue = payload && (await getIssue(payload.issueId))
  if (!task || !issue) return []
  return releaseHeld(issue, [task], overrides.run ?? defaultReleaseDeps.run)
}

/**
 * Boot: deliver what a previous process accepted and never handed over, or
 * whose release moment passed while nothing was running.
 */
export async function releaseAllHeldIssueWakeups(
  overrides: Partial<ReleaseHeldWakeupsDeps> = {}
): Promise<string[]> {
  const deps = { ...defaultReleaseDeps, ...overrides }
  const released: string[] = []
  for (const task of await deps.listAllWakeups()) {
    const payload = readWakeupPayload(task.payload)
    if (!payload || !isHoldingWakeup(task)) continue
    const issue = await getIssue(payload.issueId)
    if (issue) released.push(...(await releaseHeld(issue, [task], deps.run)))
  }
  return released
}

/** Test-only. */
export function resetIssueWakeupExecutorRegistration(): void {
  registered = false
}
