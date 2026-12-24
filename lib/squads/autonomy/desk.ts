/**
 * The desk an autonomous Squad run's members go to (ADR-0278).
 *
 * Members decide who does what and what else is needed; the desk is the Host's
 * side of it. It reads the live board, applies the rules of `task-board.ts` and
 * `plan-change.ts`, writes the answer in the same tick, and asks a person when
 * a plan change goes beyond what the run was given. One per run, on its
 * `TeamRunContext`.
 */

import type {
  AgentTeam,
  AgentTeamTask,
  SendMessageInput,
} from "@cognia/plugin-contract/types/agent/agent-team"
import type {
  ExecutionRunInterrupt,
  SquadPlanChange,
} from "@cognia/plugin-contract/types/execution/run"

import type { BudgetGuard } from "../gates/budget-guard"
import type { SquadReviewOutcome } from "../gates/squad-review-gate"
import { redactTeamTextForPersistence } from "../persisted-text"
import { classifyTeamTaskAccess } from "../synthesize-workflow"
import { isTaskInRunScope } from "../squad/task-scope"
import type { TeamNotifier } from "../team-notifier"
import type { TeamStoreWriter } from "../team-run-context"
import type { TeammatePool } from "../teammate/teammate-pool"
import { isAutonomousSquad } from "./mode"
import {
  applyPlanChange,
  isPlanChangeApplied,
  planChange,
  planChangeRequest,
  type PlanScope,
  type PlanWriter,
  type ResolvedPlanChange,
} from "./plan-change"
import { planVersionOf, type TaskMove } from "./task-board"

export interface DeskMember {
  id: string
  name: string
  /** The task it works on now. */
  taskId?: string
}

export type PlanChangeAnswer =
  | { status: "applied"; added: Array<{ id: string; title: string }>; dropped: string[] }
  | { status: "waiting"; beyond: SquadPlanChange["beyond"] }
  | { status: "declined"; beyond: SquadPlanChange["beyond"] }
  | { status: "refused"; issues: string[] }

export interface SquadPlanDesk {
  /** The run's tasks as the board has them now, in plan order. */
  tasks(): AgentTeamTask[]
  /** What a task still waits for on the live plan. */
  unmetDependencies(task: AgentTeamTask): string[]
  planVersion(): string
  /** Who can be given work now. */
  members(): Array<{ id: string; name: string }>
  budget(): PlanScope["budget"]
  /** Decide and write in one tick: nothing else can move the task in between. */
  move(taskId: string, decide: (tasks: readonly AgentTeamTask[]) => TaskMove): TaskMove
  propose(request: unknown, member: DeskMember): Promise<PlanChangeAnswer>
  /** Changes a person has not answered yet. */
  waiting(): number
  /** Resolves once one of them is answered and applied; at once when none waits. */
  nextAnswer(): Promise<void>
  /** Take up the changes an earlier leg of this run left open or unapplied. */
  resume(): Promise<void>
}

export interface SquadPlanDeskDeps {
  runId: string
  teamId: string
  projectId?: string
  /** The run's own tasks, live. */
  readTasks: () => AgentTeamTask[]
  readMembers: () => Array<{ id: string; name: string }>
  writer: PlanWriter & { addMessage(input: SendMessageInput): void }
  budget: () => PlanScope["budget"]
  notifier: Pick<TeamNotifier, "notify">
  /** A person can be asked. Without one a change beyond the limits is declined. */
  attended: boolean
  signal: AbortSignal
  review?: (change: SquadPlanChange) => Promise<SquadReviewOutcome>
  /** Reviews of this run that carry a plan change. */
  storedReviews?: () => Promise<ExecutionRunInterrupt[]>
  newId?: () => string
}

export function createSquadPlanDesk(deps: SquadPlanDeskDeps): SquadPlanDesk {
  const { runId, teamId, notifier } = deps
  /** Waiting changes by the member who asked: one each. */
  const waits = new Map<string, Promise<void>>()

  const scopeFor = (memberId: string, taskId: string | undefined): PlanScope => {
    const tasks = deps.readTasks()
    const own = tasks.find((task) => task.id === taskId)
    return {
      tasks,
      memberId,
      ...(taskId ? { taskId } : {}),
      memberAccess: own ? classifyTeamTaskAccess(own) : "read",
      budget: deps.budget(),
    }
  }

  const apply = (change: SquadPlanChange, resolved: ResolvedPlanChange) => {
    const tasks = deps.readTasks()
    const repositoryId = tasks.find((task) => task.id === change.taskId)?.metadata?.repositoryId
    const added = applyPlanChange(
      {
        runId,
        teamId,
        changeId: change.id,
        change: resolved,
        tasks,
        ...(typeof repositoryId === "string" ? { repositoryId } : {}),
      },
      deps.writer
    )
    // The run's record keeps what members say, so the change is told as one of
    // its messages. Nobody is woken for it: members read the plan when they act.
    deps.writer.addMessage({
      teamId,
      senderId: change.byId,
      type: "broadcast",
      content: [
        change.reason,
        ...added.map((task) => `+ ${task.title}`),
        ...change.drop.map((task) => `− ${task.title}`),
      ].join("\n"),
    })
    return added.map(({ id, title }) => ({ id, title }))
  }

  const review =
    deps.review ??
    (async (change) => {
      const { openSquadReview } = await import("../gates/squad-review-gate")
      return openSquadReview({
        runId,
        teamId,
        ...(deps.projectId ? { projectId: deps.projectId } : {}),
        kind: "replan",
        instance: `change-${change.id}`,
        subject: {
          teammateId: change.byId,
          newTasks: change.add.length,
          droppedTasks: change.drop.length,
          beyond: change.beyond,
        },
        planChange: change,
        signal: deps.signal,
      })
    })

  const resolve = (change: SquadPlanChange) =>
    planChange(
      { reason: change.reason, add: change.add, drop: change.drop.map((task) => task.id) },
      scopeFor(change.byId, change.taskId)
    )

  /** Apply an approved change to the plan as it is by then. */
  const applyApproved = (change: SquadPlanChange) => {
    if (isPlanChangeApplied(deps.readTasks(), change.id)) return
    const result = resolve(change)
    if (result.ok) apply(change, result.resolved)
    else
      notifier.notify({
        level: "warn",
        title: "Plan change not applied",
        body: `The plan moved on while it waited: ${result.issues.join("; ")}`,
        runId,
        teamId,
      })
  }

  const wait = (change: SquadPlanChange) => {
    const answered = review(change)
      .then((outcome) => {
        if (outcome.outcome === "approve") applyApproved(change)
      })
      // A stopped run ends the wait; the review stays for a resume to take up.
      .catch(() => undefined)
      .finally(() => waits.delete(change.byId))
    waits.set(change.byId, answered)
  }

  return {
    tasks: deps.readTasks,
    unmetDependencies(task) {
      const live = new Map(deps.readTasks().map((row) => [row.id, row.status]))
      // One in review is done for the run; the person decides on it later.
      return task.dependencies.filter((id) => {
        const status = live.get(id)
        return status !== undefined && status !== "completed" && status !== "review"
      })
    },
    planVersion: () => planVersionOf(deps.readTasks()),
    members: deps.readMembers,
    budget: deps.budget,
    move(taskId, decide) {
      const result = decide(deps.readTasks())
      if (result.ok) deps.writer.updateTask(taskId, result.patch)
      return result
    },
    async propose(request, member) {
      const asked = planChangeRequest(request, scopeFor(member.id, member.taskId))
      if (!asked.ok) return { status: "refused", issues: asked.issues }
      const id = (deps.newId ?? (() => crypto.randomUUID()))()
      const change = redactChange(
        { ...asked.change, id, byName: member.name },
        new Set(deps.readTasks().map((task) => task.id))
      )
      if (!change)
        return { status: "refused", issues: ["the text holds personal data; leave it out"] }
      // The board, the review and the record all hold the redacted change.
      const result = resolve(change)
      if (!result.ok) return { status: "refused", issues: result.issues }
      const { beyond } = change
      if (beyond.length === 0) {
        const added = apply(change, result.resolved)
        return { status: "applied", added, dropped: change.drop.map((task) => task.title) }
      }
      if (!deps.attended) return { status: "declined", beyond }
      if (waits.has(member.id))
        return { status: "refused", issues: ["your earlier change still waits for a person"] }
      notifier.notify({
        level: "critical",
        title: "Plan change awaiting approval",
        body: `${change.byName}: ${change.reason}`,
        runId,
        teamId,
        dedupeKey: `plan-change:${runId}:${id}`,
      })
      wait(change)
      return { status: "waiting", beyond }
    },
    waiting: () => waits.size,
    async nextAnswer() {
      if (waits.size > 0) await Promise.race(waits.values())
    },
    async resume() {
      for (const row of await (deps.storedReviews ?? (() => storedPlanReviews(runId)))()) {
        if (!row.planChange) continue
        if (row.status === "approved") applyApproved(row.planChange)
        else if (row.status === "pending") wait(row.planChange)
      }
    },
  }
}

export interface RunDeskInput {
  runId: string
  team: AgentTeam
  taskScope?: readonly string[]
  storeReader: { getTeamTasks(teamId: string): AgentTeamTask[] }
  storeWriter: TeamStoreWriter
  pool: Pick<TeammatePool, "members">
  budget: Pick<BudgetGuard, "status">
  notifier: SquadPlanDeskDeps["notifier"]
  attended: boolean
  signal: AbortSignal
}

/** The desk of one run, or undefined when its Squad is not autonomous. */
export function openSquadPlanDesk(input: RunDeskInput): SquadPlanDesk | undefined {
  const { runId, team, storeReader, storeWriter } = input
  const { addTask, updateTask } = storeWriter
  if (!isAutonomousSquad(team.config) || !addTask || !updateTask) return undefined
  const scope = { runId, ...(input.taskScope ? { taskScope: input.taskScope } : {}) }
  return createSquadPlanDesk({
    runId,
    teamId: team.id,
    ...(team.projectId ? { projectId: team.projectId } : {}),
    readTasks: () =>
      storeReader.getTeamTasks(team.id).filter((task) => isTaskInRunScope(task, scope)),
    readMembers: () => input.pool.members().map(({ id, name }) => ({ id, name })),
    writer: { addTask, updateTask, addMessage: (message) => storeWriter.addMessage(message) },
    budget: () => {
      const { used, limit } = input.budget.status()
      return { used, limit }
    },
    notifier: input.notifier,
    attended: input.attended,
    signal: input.signal,
  })
}

/** Every text in it redacted, or undefined when one still leaks. */
function redactChange(
  change: SquadPlanChange,
  taskIds: ReadonlySet<string>
): SquadPlanChange | undefined {
  let leaks = false
  const clean = (text: string): string => {
    const safe = redactTeamTextForPersistence(text)
    if (safe === undefined) leaks = true
    return safe ?? ""
  }
  const cleanRef = (ref: string) => (taskIds.has(ref) ? ref : clean(ref))
  const redacted: SquadPlanChange = {
    ...change,
    byName: clean(change.byName),
    reason: clean(change.reason),
    add: change.add.map((task) => ({
      ...task,
      title: clean(task.title),
      description: clean(task.description),
      ...(task.expectedOutput ? { expectedOutput: clean(task.expectedOutput) } : {}),
      ...(task.stage ? { stage: clean(task.stage) } : {}),
      dependsOn: task.dependsOn.map(cleanRef),
      blocks: task.blocks.map(cleanRef),
    })),
    titles: Object.fromEntries(
      Object.entries(change.titles ?? {}).map(([id, title]) => [id, clean(title)])
    ),
    drop: change.drop.map((task) => ({ ...task, title: clean(task.title) })),
  }
  return leaks ? undefined : redacted
}

async function storedPlanReviews(runId: string): Promise<ExecutionRunInterrupt[]> {
  const [{ getDb }, { agentTeamExecutionRunId }] = await Promise.all([
    import("@/lib/db/schema"),
    import("@/lib/execution/agent-team-bridge"),
  ])
  const rows = await getDb()
    .executionRunInterrupts.where("runId")
    .equals(agentTeamExecutionRunId(runId))
    .toArray()
  return rows
    .filter((row) => row.planChange !== undefined)
    .sort((a, b) => a.createdAt - b.createdAt)
}
