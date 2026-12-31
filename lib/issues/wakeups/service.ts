/**
 * Issue wakeups — the write half: create, list, pause, resume, delete, the
 * cascade when issues go, and the platform-owned "parent waits for its
 * children" rule (plan Phase 1).
 *
 * Every write goes through the scheduler (`getTaskScheduler`) rather than the
 * table, so a cron rule is armed and disarmed like any other task. The two
 * exceptions write the row directly on purpose: held inputs and the pause
 * reason are payload/bookkeeping changes the scheduler must NOT treat as an
 * edit (an edit re-arms the timer and restarts its clock), and the system rule
 * is an event rule with nothing to arm.
 *
 * Authority: a person in the UI and an agent through `issue.wakeup_*` both
 * pass `authorizeTaskWrite`, the one gate every non-user schedule write goes
 * through, so the user's scheduler policy (agents allowed at all, quota,
 * confirmation) applies to wakeups exactly as to any task.
 */

import type {
  Issue,
  IssueWakeupEvidence,
  IssueWakeupPauseReason,
  IssueWakeupPayload,
} from "@cognia/plugin-contract/types/issues/index"
import {
  ISSUE_WAKEUP_PAUSE_TERMINAL_REASONS,
  ISSUE_WAKEUP_TASK_TYPE,
} from "@cognia/plugin-contract/types/issues/index"
import type { ScheduledTask, ScheduledTaskCreator } from "@/types/scheduler"
import { DEFAULT_EXECUTION_CONFIG } from "@/types/scheduler"
import type { TaskWriteSource } from "@/lib/scheduler/write-authority"
import {
  matchesTaskPrecondition,
  sameTaskDefinition,
  taskActionTarget,
  type TaskActionTarget,
} from "@/lib/scheduler/task-revision"
import { getIssue } from "@/lib/db/issues"
import { getIssueProject } from "@/lib/db/issue-projects"
import { isGithubImportBinding } from "@/lib/issues/sync/bindings"
import { captureDatabaseScope, getDb, type DatabaseScopeSnapshot } from "@/lib/db/schema"
import { getSettledRuntimeTargetRevision } from "@/lib/runtime/runtime-target-lifecycle"
import { uniqueIndexKeys } from "@/lib/db/unique-keys"
import { resolvePromptAsync } from "@/lib/prompts/resolve"
import { SYSTEM_WAKEUP_ACTOR } from "./actor"
import {
  CHILDREN_DONE_INSTRUCTION_PROMPT,
  CHILDREN_DONE_KINDS,
  compileIssueWakeup,
  isTerminalIssueStatus,
  normalizeWakeupInstruction,
  readWakeupPayload,
  type IssueWakeupSpec,
  type WakeupBarrierSignal,
} from "./model"

async function scheduler() {
  const { getTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
  return getTaskScheduler()
}

async function schedulerTable() {
  const { schedulerDb } = await import("@/lib/scheduler/scheduler-db")
  return schedulerDb.pinned()
}

/**
 * One read-modify-write at a time per task. Two inputs for the same rule can
 * be held from two concurrent event fan-outs; without this the second write
 * would be computed from the row before the first and drop an input.
 */
const taskLocks = new Map<string, Promise<unknown>>()

export async function withWakeupLock<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
  const previous = taskLocks.get(taskId) ?? Promise.resolve()
  const next = previous.catch(() => undefined).then(fn)
  taskLocks.set(taskId, next)
  try {
    return await next
  } finally {
    if (taskLocks.get(taskId) === next) taskLocks.delete(taskId)
  }
}

/** Every wakeup task, newest first. */
export async function listAllIssueWakeups(): Promise<ScheduledTask[]> {
  const rows = await (await schedulerTable()).getTasksByType(ISSUE_WAKEUP_TASK_TYPE)
  return rows
    .filter((task) => readWakeupPayload(task.payload) !== undefined)
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
}

/** Wakeups that belong to one issue (not the ones merely watching it). */
export async function listIssueWakeups(issueId: string): Promise<ScheduledTask[]> {
  return (await listAllIssueWakeups()).filter(
    (task) => readWakeupPayload(task.payload)?.issueId === issueId
  )
}

/** Wakeups of every issue in a workspace, for the board's cues. */
export async function listWorkspaceIssueWakeups(projectId: string): Promise<ScheduledTask[]> {
  return (await listAllIssueWakeups()).filter((task) => task.projectId === projectId)
}

/** A wakeup by id, or `undefined` when the id is not a wakeup at all. */
export async function getIssueWakeup(taskId: string): Promise<ScheduledTask | undefined> {
  const task = await (await schedulerTable()).getTask(taskId)
  if (!task || task.type !== ISSUE_WAKEUP_TASK_TYPE) return undefined
  return readWakeupPayload(task.payload) ? task : undefined
}

export interface CreateIssueWakeupInput extends IssueWakeupSpec {
  scope?: Pick<DatabaseScopeSnapshot, "assertActive">
  /** Scheduler row name. Defaults to "<identifier> wakeup". */
  name?: string
  /** Who is writing — decides which policy rules apply (`authorizeTaskWrite`). */
  source: TaskWriteSource
  /** Provenance on the task row; an agent write names its session. */
  createdBy?: ScheduledTaskCreator
  sessionId?: string
  /** A person pressed Confirm on this very write (skill dispatcher). */
  humanConfirmed?: boolean
}

/** Why a wakeup write was refused, keyed for the UI and the skills. */
export class IssueWakeupWriteError extends Error {
  readonly reason:
    | "issue-missing"
    | "issue-finished"
    | "target-missing"
    | "target-other-workspace"
    | "pr-unobservable"
    | "not-a-wakeup"
    | "wakeup-changed"
    | "policy"

  constructor(reason: IssueWakeupWriteError["reason"], message: string) {
    super(message)
    this.name = "IssueWakeupWriteError"
    this.reason = reason
    Object.setPrototypeOf(this, IssueWakeupWriteError.prototype)
  }
}

async function authorize(input: {
  source: TaskWriteSource
  sessionId?: string
  humanConfirmed?: boolean
  operation: "create" | "mutate"
}): Promise<void> {
  const { authorizeTaskWrite, verdictNeedsConfirmation } =
    await import("@/lib/scheduler/write-authority")
  const verdict = await authorizeTaskWrite({
    taskType: ISSUE_WAKEUP_TASK_TYPE,
    source: input.source,
    operation: input.operation,
    humanConfirmed: input.humanConfirmed === true,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
  })
  if (!verdict.allowed) throw new IssueWakeupWriteError("policy", verdict.message)
  if (verdictNeedsConfirmation(verdict)) {
    throw new IssueWakeupWriteError(
      "policy",
      `${verdict.message} It was not added because nobody confirmed this write.`
    )
  }
}

/**
 * Validate a spec against the tracker without writing: the issue exists and
 * is open, and a watched issue exists in the same workspace. Shared by the
 * skill's preflight and {@link createIssueWakeup}.
 */
export async function validateIssueWakeupSpec(spec: IssueWakeupSpec): Promise<Issue> {
  const issue = await getIssue(spec.issueId)
  if (!issue) throw new IssueWakeupWriteError("issue-missing", `No issue ${spec.issueId}.`)
  if (isTerminalIssueStatus(issue.status)) {
    throw new IssueWakeupWriteError(
      "issue-finished",
      `${issue.identifier} is ${issue.status}; wakeups only watch open issues.`
    )
  }
  if (spec.trigger.on === "issue-finished") {
    const target = await getIssue(spec.trigger.targetIssueId)
    if (!target) {
      throw new IssueWakeupWriteError("target-missing", `No issue ${spec.trigger.targetIssueId}.`)
    }
    if (target.projectId !== issue.projectId) {
      throw new IssueWakeupWriteError(
        "target-other-workspace",
        `${target.identifier} belongs to another workspace.`
      )
    }
  }
  if (spec.trigger.on === "pr-merged" || spec.trigger.on === "pr-checks") {
    // Pull request state and CI only move when the import sweep observes
    // them. A rule on a container that is not swept would wait forever, so
    // say so now.
    const project = await getIssueProject(issue.issueProjectId)
    if (!project?.resources.some(isGithubImportBinding)) {
      const what =
        spec.trigger.on === "pr-merged" ? "a pull request merging" : "a pull request's checks"
      throw new IssueWakeupWriteError(
        "pr-unobservable",
        `${issue.identifier}'s project is not bound to a GitHub repository in import mode, so ${what} would never be observed.`
      )
    }
  }
  // Compiling throws on an instruction, budget or trigger it cannot honour.
  compileIssueWakeup(spec)
  return issue
}

export async function createIssueWakeup(input: CreateIssueWakeupInput): Promise<ScheduledTask> {
  const scope = input.scope ?? captureDatabaseScope()
  scope.assertActive()
  const issue = await validateIssueWakeupSpec(input)
  scope.assertActive()
  await authorize({
    source: input.source,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(input.humanConfirmed ? { humanConfirmed: true } : {}),
    operation: "create",
  })
  const compiled = compileIssueWakeup(input)
  const sched = await scheduler()
  scope.assertActive()
  return sched.createTask(
    {
      name: input.name?.trim() || `${issue.identifier} wakeup`,
      description: compiled.payload.instruction.slice(0, 200),
      type: ISSUE_WAKEUP_TASK_TYPE,
      trigger: compiled.trigger,
      payload: compiled.payload,
      config: compiled.config,
      // A fire that starts a run is visible on the issue; a pause or a refusal
      // is the thing worth hearing about.
      notification: { onStart: false, onComplete: false, onError: true },
      ...(input.createdBy ? { createdBy: input.createdBy } : {}),
      // The issue decides the workspace; the creating conversation does not.
      projectId: issue.projectId,
      workspaceResolved: true,
      tags: ["issue-wakeup", issue.identifier],
      ...(compiled.endAt ? { endAt: compiled.endAt } : {}),
    },
    { quota: input.source }
  )
}

async function requireWakeup(taskId: string): Promise<ScheduledTask> {
  const task = await getIssueWakeup(taskId)
  if (!task) throw new IssueWakeupWriteError("not-a-wakeup", `No issue wakeup ${taskId}.`)
  return task
}

export interface MutateIssueWakeupOptions {
  source: TaskWriteSource
  sessionId?: string
  humanConfirmed?: boolean
  scope?: Pick<DatabaseScopeSnapshot, "assertActive">
  expected?: TaskActionTarget
}

function refuseWakeupMutation(taskId: string): never {
  throw new IssueWakeupWriteError(
    "wakeup-changed",
    `Wakeup ${taskId} changed or the scheduler refused the operation.`
  )
}

async function prepareWakeupMutation(taskId: string, options: MutateIssueWakeupOptions) {
  const scope = options.scope ?? captureDatabaseScope()
  scope.assertActive()
  const task = await requireWakeup(taskId)
  scope.assertActive()
  if (options.expected && !matchesTaskPrecondition(task, options.expected))
    refuseWakeupMutation(taskId)
  const expected = options.expected ?? taskActionTarget(task)
  await authorize({ ...options, operation: "mutate" })
  return { scope, task, expected, sched: await scheduler() }
}

/**
 * Pause or resume. Resuming a rule on a finished issue is refused: reopening
 * the issue does not re-enable its wakeups either, so a resume is the one way
 * back and it has to find the issue open.
 */
export async function setIssueWakeupEnabled(
  taskId: string,
  enabled: boolean,
  options: MutateIssueWakeupOptions
): Promise<ScheduledTask> {
  const { scope, task, expected, sched } = await prepareWakeupMutation(taskId, options)
  scope.assertActive()
  if (enabled) {
    const payload = readWakeupPayload(task.payload)!
    const issue = await getIssue(payload.issueId)
    scope.assertActive()
    if (!issue) throw new IssueWakeupWriteError("issue-missing", `No issue ${payload.issueId}.`)
    if (isTerminalIssueStatus(issue.status)) {
      throw new IssueWakeupWriteError(
        "issue-finished",
        `${issue.identifier} is ${issue.status}; reopen it before resuming its wakeups.`
      )
    }
    if (!(await sched.resumeTask(taskId, expected))) refuseWakeupMutation(taskId)
  } else if (!(await sched.pauseTask(taskId, expected))) refuseWakeupMutation(taskId)
  scope.assertActive()
  const saved = await requireWakeup(taskId)
  scope.assertActive()
  if (saved.createdAt.toISOString() !== expected.expectedCreatedAt) refuseWakeupMutation(taskId)
  if (enabled) {
    // What it held stayed on the rule while it was paused, and the moment that
    // would have released it may have passed. Not awaited: it runs a delivery.
    void import("./executor")
      .then(({ releaseHeldIssueWakeup }) => {
        scope.assertActive()
        return releaseHeldIssueWakeup(taskId)
      })
      .catch((error) => {
        console.warn(
          `[issues/wakeups] releasing ${taskId} failed:`,
          error instanceof Error ? error.message : String(error)
        )
      })
  }
  return saved
}

export async function deleteIssueWakeup(
  taskId: string,
  options: MutateIssueWakeupOptions
): Promise<void> {
  const { scope, expected, sched } = await prepareWakeupMutation(taskId, options)
  scope.assertActive()
  if (!(await sched.deleteTask(taskId, expected))) refuseWakeupMutation(taskId)
}

export type WakeupWriteScope = { task: ScheduledTask; isCurrent: () => boolean }

function ownsRule(task: ScheduledTask, scope?: WakeupWriteScope): boolean {
  return (
    task.type === ISSUE_WAKEUP_TASK_TYPE &&
    (!scope || (scope.isCurrent() && sameTaskDefinition(task, scope.task)))
  )
}

async function settleRule(
  taskId: string,
  scope: WakeupWriteScope | undefined,
  apply: (
    sched: Awaited<ReturnType<typeof scheduler>>,
    target: TaskActionTarget
  ) => Promise<boolean>
): Promise<boolean> {
  const database = captureDatabaseScope()
  const [sched, table] = await Promise.all([scheduler(), schedulerTable()])
  return withWakeupLock(taskId, async () => {
    if (!database.isActive()) return false
    const latest = await table.getTask(taskId)
    if (!database.isActive() || !latest || !ownsRule(latest, scope)) return false
    return apply(sched, taskActionTarget(latest))
  })
}

export async function pauseIssueWakeupFor(
  taskId: string,
  reason: IssueWakeupPauseReason,
  now = new Date(),
  scope?: WakeupWriteScope
): Promise<boolean> {
  return settleRule(taskId, scope, (sched, target) =>
    sched.pauseTask(taskId, {
      ...target,
      pauseTerminal: {
        lastTerminalReason: ISSUE_WAKEUP_PAUSE_TERMINAL_REASONS[reason],
        lastTerminalAt: now,
      },
    })
  )
}

/**
 * The issue finished: every active wakeup it owns stops. Reopening does not
 * re-enable them — a rule written for the old work should not silently start
 * waking agents on the new work.
 */
export async function pauseWakeupsForIssue(issueId: string): Promise<string[]> {
  const { isActive } = captureDatabaseScope()
  const paused: string[] = []
  for (const task of await listIssueWakeups(issueId)) {
    if (!isActive()) break
    if (task.status !== "active") continue
    if (
      await pauseIssueWakeupFor(task.id, "issue-closed", new Date(), { task, isCurrent: isActive })
    )
      paused.push(task.id)
  }
  return paused
}

export async function consumeIssueWakeup(taskId: string, scope: WakeupWriteScope): Promise<void> {
  await settleRule(
    taskId,
    scope,
    async (sched, target) => !!(await sched.updateTask(taskId, { status: "expired" }, target))
  )
}

/**
 * Change what a rule holds, under the rule's lock. `change` gets what is held
 * NOW and answers the new list (empty clears it), so a delivery takes out
 * exactly the inputs it carried and never one that arrived while it ran.
 * `notes`, asked after `change`, are written with it: what else the rule
 * remembers about waiting (`undefined` clears one). Never re-arms the task.
 */
export async function updateIssueWakeupInputs(
  taskId: string,
  change: (
    held: readonly IssueWakeupEvidence[],
    payload: IssueWakeupPayload
  ) => IssueWakeupEvidence[],
  notes: () => { heldDueAt?: number; barrierSignal?: WakeupBarrierSignal } = () => ({}),
  scope?: WakeupWriteScope
): Promise<void> {
  const database = captureDatabaseScope()
  const table = await schedulerTable()
  await withWakeupLock(taskId, async () => {
    if (!database.isActive()) return
    await table.mutateTask(taskId, (latest) => {
      if (!database.isActive() || !ownsRule(latest, scope)) return null
      const payload = readWakeupPayload(latest.payload)
      if (!payload) return null
      const { deferred, ...others } = payload
      const next = change(deferred ?? [], payload)
      const rest: IssueWakeupPayload = { ...others, ...notes() }
      if (rest.heldDueAt === undefined) delete rest.heldDueAt
      return { payload: next.length > 0 ? { ...rest, deferred: next } : rest }
    })
  })
}

/**
 * Cascade for deleted issues. Removes the rules the issues owned AND the rules
 * watching them (`issue-finished` on a deleted issue can never fire). Runs
 * after the deleting transaction commits: the scheduler has timers to disarm,
 * which a Dexie transaction cannot do.
 */
export async function deleteWakeupsForIssues(issueIds: readonly string[]): Promise<string[]> {
  if (issueIds.length === 0) return []
  const scope = captureDatabaseScope()
  const target = getSettledRuntimeTargetRevision()
  if (target === null) return []
  const gone = new Set(issueIds)
  const removed: string[] = []
  const sched = await scheduler()
  for (const task of await listAllIssueWakeups()) {
    const payload = readWakeupPayload(task.payload)!
    const watched = payload.condition?.kind === "issue-finished" ? payload.condition.issueId : null
    if (!gone.has(payload.issueId) && !(watched && gone.has(watched))) continue
    if (!scope.isActive() || target !== getSettledRuntimeTargetRevision()) break
    if (await sched.deleteTask(task.id, taskActionTarget(task))) removed.push(task.id)
  }
  return removed
}

/**
 * Fire-and-forget form of {@link deleteWakeupsForIssues} for the CRUD layer,
 * which must not import the scheduler graph statically nor fail a deletion
 * because a rule could not be removed (the executor also deletes a rule whose
 * issue is gone, the next time it fires).
 */
export function cascadeDeleteIssueWakeups(issueIds: readonly string[]): void {
  if (issueIds.length === 0) return
  void deleteWakeupsForIssues(issueIds).catch((error) => {
    console.warn(
      "[issues/wakeups] cascade delete failed:",
      error instanceof Error ? error.message : String(error)
    )
  })
}

// ─── System rule: the parent waits for its children (plan Phase 1) ─────────

/** Deterministic id, so "ensure" is a lookup rather than a scan. */
export function childrenDoneWakeupId(parentId: string): string {
  return `issue-wakeup::children-done::${parentId}`
}

/**
 * Make sure a parent has its children-done rule. Idempotent. Skipped for a
 * finished parent. Written straight to the table: it is an event rule, so
 * there is no timer to arm, and the deterministic id is what keeps concurrent
 * ensures from creating two.
 */
export async function ensureChildrenDoneWakeup(
  parentId: string
): Promise<"created" | "exists" | "skipped"> {
  const scope = captureDatabaseScope()
  const table = await schedulerTable()
  const id = childrenDoneWakeupId(parentId)
  return withWakeupLock(id, async () => {
    scope.assertActive()
    const existing = await table.getTask(id)
    if (existing) {
      // The platform owns this rule's match: a rule written before a derived
      // kind existed (`child_removed`) is brought up to the kinds it listens
      // to now, or it would never hear a child leave.
      const kinds = readWakeupPayload(existing.payload)?.match?.kinds ?? []
      if (CHILDREN_DONE_KINDS.some((kind) => !kinds.includes(kind))) {
        await table.mutateTask(id, (latest) => {
          if (!scope.isActive() || !sameTaskDefinition(latest, existing)) return null
          const payload = readWakeupPayload(latest.payload)
          if (!payload) return null
          return {
            payload: { ...payload, match: { ...payload.match, kinds: [...CHILDREN_DONE_KINDS] } },
          }
        })
      }
      return "exists"
    }
    scope.assertActive()
    const parent = await getIssue(parentId)
    if (!parent || isTerminalIssueStatus(parent.status)) return "skipped"
    // Resolved in the parent's workspace and frozen into the payload here.
    const instruction = (
      await resolvePromptAsync(CHILDREN_DONE_INSTRUCTION_PROMPT, {
        context: parent.projectId ? { workspaceId: parent.projectId } : {},
      })
    ).text
    const compiled = compileIssueWakeup({
      issueId: parentId,
      instruction,
      trigger: { on: "children-done" },
      // Children can be added after the first batch finishes, and each batch
      // finishing is worth one delivery.
      once: false,
      author: SYSTEM_WAKEUP_ACTOR,
      system: "children-done",
    })
    const { resolveCatchupDefaults } = await import("@/lib/scheduler/catchup-policy")
    scope.assertActive()
    const now = new Date()
    await table.createTask({
      id,
      name: `${parent.identifier} — sub-issues finished`,
      description: compiled.payload.instruction,
      type: ISSUE_WAKEUP_TASK_TYPE,
      trigger: compiled.trigger,
      payload: compiled.payload,
      config: {
        ...DEFAULT_EXECUTION_CONFIG,
        ...resolveCatchupDefaults(ISSUE_WAKEUP_TASK_TYPE),
        ...compiled.config,
      },
      notification: { onStart: false, onComplete: false, onError: true },
      status: "active",
      projectId: parent.projectId,
      tags: ["issue-wakeup", "system", parent.identifier],
      runCount: 0,
      successCount: 0,
      failureCount: 0,
      createdAt: now,
      updatedAt: now,
    })
    return "created"
  })
}

/**
 * Set (or clear, with `null`) what the platform children-done rule asks for
 * on ONE parent, over its container's default and the built-in text. Creates
 * the rule when the parent has none yet, so a person can say what the hand-off
 * should be before the first sub-issue is filed. Written straight to the row,
 * like held inputs: an instruction is not a trigger edit and must not re-arm.
 */
export async function setChildrenDoneInstruction(
  parentId: string,
  instruction: string | null,
  options: MutateIssueWakeupOptions
): Promise<ScheduledTask> {
  const scope = options.scope ?? captureDatabaseScope()
  scope.assertActive()
  const text = instruction === null ? null : normalizeWakeupInstruction(instruction)
  await authorize({ ...options, operation: "mutate" })
  scope.assertActive()
  const ensured = await ensureChildrenDoneWakeup(parentId)
  scope.assertActive()
  if (ensured === "skipped") {
    const parent = await getIssue(parentId)
    if (!parent) throw new IssueWakeupWriteError("issue-missing", `No issue ${parentId}.`)
    throw new IssueWakeupWriteError(
      "issue-finished",
      `${parent.identifier} is ${parent.status}; wakeups only watch open issues.`
    )
  }
  const id = childrenDoneWakeupId(parentId)
  const table = await schedulerTable()
  return withWakeupLock(id, async () => {
    scope.assertActive()
    const saved = await table.mutateTask(id, (latest) => {
      scope.assertActive()
      if (options.expected && !matchesTaskPrecondition(latest, options.expected)) return null
      const payload = readWakeupPayload(latest.payload)
      if (!payload || payload.system !== "children-done" || payload.issueId !== parentId)
        return null
      const next = { ...payload }
      if (text) next.instructionOverride = text
      else delete next.instructionOverride
      return { payload: next }
    })
    scope.assertActive()
    if (!saved) refuseWakeupMutation(id)
    return saved
  })
}

/**
 * Boot reconcile: every open parent has its rule. Covers issues that gained
 * children before this feature existed, and children filed with a parent
 * (`createIssue` records `created`, not `parent_changed`) while the tracker
 * was not running.
 */
export async function reconcileChildrenDoneWakeups(): Promise<number> {
  const { isActive } = captureDatabaseScope()
  const parentIds = (await uniqueIndexKeys(getDb().issues.orderBy("parentId"))) as string[]
  let created = 0
  for (const parentId of parentIds) {
    if (!isActive()) break
    if (!parentId) continue
    if ((await ensureChildrenDoneWakeup(parentId)) === "created") created += 1
  }
  return created
}
