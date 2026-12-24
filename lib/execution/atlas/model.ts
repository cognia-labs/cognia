/**
 * The collaboration atlas (ADR-0278): one Squad run's record turned into what
 * the map, the dependency graph, the timeline and the list draw.
 *
 * Two halves. `buildAtlas` settles what must not move while time does: which
 * tasks, stages and members ever existed, and the ordered list of things that
 * happened. `atlasFrame` folds the record up to a moment, or to its end, and
 * says how everything stood then. Every view reads the same frame, so they
 * cannot disagree.
 *
 * Nothing is inferred from message text, and nothing about the present is
 * written into the past: a figure the record does not hold is reported as
 * unmeasured, never as zero.
 */

import type {
  CollaborationMember,
  CollaborationTask,
  PeerDeliveryReceipt,
} from "@cognia/agent-orchestration/collaboration-events"
import type { ExecutionRunInterrupt } from "@cognia/plugin-contract/types/execution/run"

import type { RunCallTotals } from "@/lib/db/run-model-calls"
import type {
  RunAttempt,
  RunCollaborationSource,
  RunMaterial,
} from "@/lib/execution/run-collaboration-source"

/** Where a task stands. The order is the order in which a stage takes its colour. */
export const ATLAS_TASK_STATES = [
  "needs_person",
  "failed",
  "running",
  "review",
  "queued",
  "claimed",
  "paused",
  "ready",
  "blocked",
  "stopped",
  "done",
] as const
export type AtlasTaskState = (typeof ATLAS_TASK_STATES)[number]

/** What a member is doing. */
export type AtlasMemberState = "needs_person" | "working" | "waiting" | "idle"

export type AtlasApproval = Pick<
  ExecutionRunInterrupt,
  "id" | "type" | "title" | "status" | "childRunId" | "createdAt" | "resolvedAt"
>

export interface AtlasInput {
  source: RunCollaborationSource
  approvals?: readonly AtlasApproval[]
}

export interface AtlasSpan {
  id: string
  attemptId: string
  taskId: string
  memberId: string
  /** 1 for the first start of this task by this member. */
  number: number
  queuedAt: number
  startedAt?: number
  endedAt?: number
  outcome?: "completed" | "failed" | "paused"
  /** Absent while it runs, and when it ended without reporting usage. */
  tokens?: number
  error?: string
}

export interface AtlasMessage {
  id: string
  at: number
  fromId: string
  /** Absent: the whole team. */
  toId?: string
  type: string
  taskId?: string
  text?: string
  withheld?: true
  outcome?: string
  receipts: PeerDeliveryReceipt[]
}

export interface AtlasHandoff {
  id: string
  at: number
  taskId: string
  fromId: string
  toId: string
}

/** One thing that happened, in the order it was recorded. */
export type AtlasHappening = { id: string; at: number } & (
  | { kind: "plan"; reason: "started" | "resumed"; tasks: number }
  | { kind: "task_added" | "task_removed"; taskId: string }
  | { kind: "task_status"; taskId: string; status: string; memberId?: string }
  | { kind: "task_assigned"; taskId: string; memberId: string }
  | { kind: "handoff" | "task_offered"; taskId: string; memberId: string; toId: string }
  | { kind: "message"; messageId: string; memberId: string; toId?: string; taskId?: string }
  | {
      kind: "attempt"
      phase: "started" | "completed" | "failed" | "paused"
      taskId: string
      memberId: string
      number: number
    }
  | { kind: "approval_asked" | "approval_answered"; approvalId: string; taskId?: string }
  | { kind: "control"; action: string }
)

export interface AtlasStage {
  id: string
  /** The Lead's own name for it. Absent: a step of the dependency order. */
  name?: string
  /** 1-based, in order of first use. */
  number: number
  taskIds: string[]
}

export interface Atlas {
  source: RunCollaborationSource
  approvals: readonly AtlasApproval[]
  /** Every task the record ever names, each as last described. */
  tasks: CollaborationTask[]
  stages: AtlasStage[]
  stageOf: ReadonlyMap<string, string>
  members: CollaborationMember[]
  happenings: AtlasHappening[]
  /** Distinct moments something happened at, for the replay. */
  moments: number[]
  startedAt: number
  /** The last recorded moment. */
  endedAt: number
  /** The run recorded no plan: names and links are the board's, not the run's. */
  partial: boolean
}

/** Tokens as far as they are known. */
export interface AtlasUsage {
  tokens: number
  /** Ended attempts that reported no usage; `tokens` is a floor. */
  unmeasured: number
  /** Attempts still running. What they use is reported when they end. */
  open: number
}

export interface AtlasTask extends AtlasUsage {
  id: string
  title: string
  stageId: string
  dependencies: string[]
  /** Dependencies that are not done yet. */
  waitingFor: string[]
  ownerId?: string
  /** Whom its owner asked to take it. */
  offeredTo?: string
  state: AtlasTaskState
  attempts: number
  order: number
}

export interface AtlasStageFrame extends AtlasStage, AtlasUsage {
  state: AtlasTaskState
  done: number
  total: number
}

export interface AtlasMemberFrame extends CollaborationMember, AtlasUsage {
  state: AtlasMemberState
  /** Where to stand: the stage of the current task, or of the last one. */
  stageId?: string
  taskId?: string
  done: number
}

export interface AtlasFrame extends AtlasUsage {
  /** The moment shown; the end of the record when live. */
  at: number
  live: boolean
  tasks: AtlasTask[]
  stages: AtlasStageFrame[]
  members: AtlasMemberFrame[]
  spans: AtlasSpan[]
  messages: AtlasMessage[]
  handoffs: AtlasHandoff[]
  approvals: AtlasApproval[]
  /** How many of `atlas.happenings` had happened. */
  happened: number
}

const ENDED_RUN = new Set(["completed", "failed", "cancelled", "terminated"])
const SETTLED_TASK = new Set(["completed", "failed", "cancelled"])

/** The teammate a record says holds the task. */
const holderOf = (task: CollaborationTask): string | undefined => task.claimedBy ?? task.assignedTo

/** Longest path from a task without prerequisites. A cycle is cut where it is met again. */
export function dependencyDepths(
  tasks: readonly Pick<CollaborationTask, "id" | "dependencies">[]
): Map<string, number> {
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const depths = new Map<string, number>()
  const open = new Set<string>()
  const visit = (id: string): number => {
    const known = depths.get(id)
    if (known !== undefined) return known
    if (open.has(id)) return 0
    open.add(id)
    const above = byId.get(id)!.dependencies.filter((dep) => byId.has(dep))
    const depth = above.length === 0 ? 0 : 1 + Math.max(...above.map(visit))
    open.delete(id)
    depths.set(id, depth)
    return depth
  }
  for (const task of tasks) visit(task.id)
  return depths
}

/**
 * Which stage each task belongs to. The Lead's names win; a task without one
 * joins the stage it depends on, or the one that depends on it. When no task
 * names a stage the dependency order stands in.
 */
function placeTasks(tasks: readonly CollaborationTask[]): {
  stages: AtlasStage[]
  stageOf: Map<string, string>
} {
  const stages: AtlasStage[] = []
  const stageOf = new Map<string, string>()
  const put = (task: CollaborationTask, id: string, name?: string) => {
    let stage = stages.find((item) => item.id === id)
    if (!stage) {
      stage = { id, ...(name ? { name } : {}), number: stages.length + 1, taskIds: [] }
      stages.push(stage)
    }
    stage.taskIds.push(task.id)
    stageOf.set(task.id, id)
  }
  const nameOf = (task: CollaborationTask) => task.stage?.trim() || undefined
  if (!tasks.some(nameOf)) {
    const depths = dependencyDepths(tasks)
    const byDepth = [...tasks].sort((a, b) => depths.get(a.id)! - depths.get(b.id)!)
    for (const task of byDepth) put(task, `step:${depths.get(task.id)!}`)
    return { stages, stageOf }
  }
  for (const task of tasks) {
    const name = nameOf(task)
    if (name) put(task, `stage:${name}`, name)
  }
  const dependents = new Map<string, string[]>()
  for (const task of tasks)
    for (const dep of task.dependencies)
      dependents.set(dep, [...(dependents.get(dep) ?? []), task.id])
  for (const task of tasks) {
    if (stageOf.has(task.id)) continue
    const neighbour = [...task.dependencies].reverse().concat(dependents.get(task.id) ?? [])
    const stage = neighbour.flatMap((id) => stageOf.get(id) ?? []).at(0)
    put(task, stage ?? "step:0")
  }
  return { stages, stageOf }
}

/** Every task and member the record names, each as last described. */
function collectIdentities(source: RunCollaborationSource) {
  const tasks = new Map<string, CollaborationTask>()
  const members = new Map<string, CollaborationMember>()
  for (const task of source.board?.tasks ?? []) tasks.set(task.id, task)
  for (const member of source.board?.members ?? []) members.set(member.id, member)
  for (const event of source.events) {
    if (event.kind === "plan_recorded") {
      for (const task of event.payload.tasks) tasks.set(task.id, task)
      for (const member of event.payload.members) members.set(member.id, member)
    } else if (event.kind === "task_changed") {
      tasks.set(event.payload.task.id, event.payload.task)
    }
  }
  return {
    tasks: [...tasks.values()].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id)),
    members: [...members.values()],
  }
}

function collectHappenings(
  source: RunCollaborationSource,
  approvals: readonly AtlasApproval[]
): AtlasHappening[] {
  const attempts = new Map(source.attempts.map((attempt) => [attempt.id, attempt]))
  const known = new Map<string, CollaborationTask>()
  const starts = new Map<string, number>()
  const happenings: AtlasHappening[] = []
  for (const event of source.events) {
    const base = { id: `e${event.sequence}`, at: event.at }
    switch (event.kind) {
      case "plan_recorded":
        for (const task of event.payload.tasks) known.set(task.id, task)
        happenings.push({
          ...base,
          kind: "plan",
          reason: event.payload.reason,
          tasks: event.payload.tasks.length,
        })
        break
      case "task_changed": {
        const { change, task } = event.payload
        const before = known.get(task.id)
        known.set(task.id, task)
        if (change !== "updated") {
          happenings.push({
            ...base,
            kind: change === "added" ? "task_added" : "task_removed",
            taskId: task.id,
          })
          break
        }
        const from = before && holderOf(before)
        const to = holderOf(task)
        if (from && to && from !== to)
          happenings.push({ ...base, kind: "handoff", taskId: task.id, memberId: from, toId: to })
        else if (to && !from)
          happenings.push({ ...base, kind: "task_assigned", taskId: task.id, memberId: to })
        if (to && task.offeredTo && task.offeredTo !== before?.offeredTo)
          happenings.push({
            ...base,
            id: `${base.id}:offer`,
            kind: "task_offered",
            taskId: task.id,
            memberId: to,
            toId: task.offeredTo,
          })
        if (before?.status !== task.status)
          happenings.push({
            ...base,
            id: `${base.id}:status`,
            kind: "task_status",
            taskId: task.id,
            status: task.status,
            ...(to ? { memberId: to } : {}),
          })
        break
      }
      case "peer_message":
        happenings.push({
          ...base,
          kind: "message",
          messageId: event.payload.messageId,
          memberId: event.payload.fromId,
          ...(event.payload.toId ? { toId: event.payload.toId } : {}),
          ...(event.payload.taskId ? { taskId: event.payload.taskId } : {}),
        })
        break
      case "attempt": {
        const attempt = attempts.get(event.attemptId)
        if (!attempt || event.phase === "queued") break
        if (event.phase === "started") starts.set(attempt.id, (starts.get(attempt.id) ?? 0) + 1)
        happenings.push({
          ...base,
          kind: "attempt",
          phase: event.phase,
          taskId: attempt.taskId,
          memberId: attempt.memberId,
          number: starts.get(attempt.id) ?? 1,
        })
        break
      }
      case "control":
        happenings.push({ ...base, kind: "control", action: event.action })
        break
    }
  }
  for (const approval of approvals) {
    const taskId = approval.childRunId ? attempts.get(approval.childRunId)?.taskId : undefined
    const about = { approvalId: approval.id, ...(taskId ? { taskId } : {}) }
    happenings.push({
      id: `ask:${approval.id}`,
      at: approval.createdAt,
      kind: "approval_asked",
      ...about,
    })
    if (approval.resolvedAt !== undefined)
      happenings.push({
        id: `answer:${approval.id}`,
        at: approval.resolvedAt,
        kind: "approval_answered",
        ...about,
      })
  }
  // Stable: records keep their sequence, an approval lands at its own time.
  return happenings.sort((a, b) => a.at - b.at)
}

export function buildAtlas({ source, approvals = [] }: AtlasInput): Atlas {
  const { tasks, members } = collectIdentities(source)
  const { stages, stageOf } = placeTasks(tasks)
  const happenings = collectHappenings(source, approvals)
  const moments = [...new Set(happenings.map(({ at }) => at))]
  const startedAt = Math.min(source.run.startedAt ?? source.run.createdAt, ...moments.slice(0, 1))
  return {
    source,
    approvals,
    tasks,
    stages,
    stageOf,
    members,
    happenings,
    moments,
    startedAt,
    endedAt: Math.max(startedAt, source.run.completedAt ?? 0, moments.at(-1) ?? 0),
    partial: source.board !== undefined,
  }
}

interface Fold {
  tasks: Map<string, CollaborationTask>
  messages: Map<string, AtlasMessage>
  handoffs: AtlasHandoff[]
  spans: AtlasSpan[]
}

/** An attempt whose events are not in the record: its row still says when it ran. */
function spanFromRow(attempt: RunAttempt, until: number): AtlasSpan | undefined {
  if (attempt.createdAt > until) return undefined
  const ended = attempt.completedAt !== undefined && attempt.completedAt <= until
  return {
    id: `${attempt.id}:1`,
    attemptId: attempt.id,
    taskId: attempt.taskId,
    memberId: attempt.memberId,
    number: 1,
    queuedAt: attempt.createdAt,
    ...(attempt.startedAt !== undefined && attempt.startedAt <= until
      ? { startedAt: attempt.startedAt }
      : {}),
    ...(ended
      ? {
          endedAt: attempt.completedAt,
          outcome: attempt.status === "completed" ? "completed" : "failed",
          ...(attempt.tokens > 0 ? { tokens: attempt.tokens } : {}),
          ...(attempt.error ? { error: attempt.error } : {}),
        }
      : {}),
  }
}

function foldRecord(source: RunCollaborationSource, until: number): Fold {
  const tasks = new Map<string, CollaborationTask>(
    (source.board?.tasks ?? []).map((task) => [task.id, { ...task, status: "pending" }])
  )
  const messages = new Map<string, AtlasMessage>()
  const handoffs: AtlasHandoff[] = []
  const spans: AtlasSpan[] = []
  const attempts = new Map(source.attempts.map((attempt) => [attempt.id, attempt]))
  const current = new Map<string, AtlasSpan>()
  const recorded = new Set<string>()
  const open = (attempt: RunAttempt, at: number): AtlasSpan => {
    const number = (current.get(attempt.id)?.number ?? 0) + 1
    const span: AtlasSpan = {
      id: `${attempt.id}:${number}`,
      attemptId: attempt.id,
      taskId: attempt.taskId,
      memberId: attempt.memberId,
      number,
      queuedAt: at,
    }
    current.set(attempt.id, span)
    spans.push(span)
    return span
  }
  for (const event of source.events) {
    if (event.kind === "attempt") recorded.add(event.attemptId)
    // An event that waited to be stored carries its own time, not its neighbours'.
    if (event.at > until) continue
    if (event.kind === "plan_recorded") {
      // A resumed run records its whole plan again; what it dropped is gone.
      tasks.clear()
      for (const task of event.payload.tasks) tasks.set(task.id, task)
    } else if (event.kind === "task_changed") {
      const { change, task } = event.payload
      if (change === "removed") {
        tasks.delete(task.id)
        continue
      }
      const before = tasks.get(task.id)
      const from = before && holderOf(before)
      const to = holderOf(task)
      if (from && to && from !== to)
        handoffs.push({
          id: `h${event.sequence}`,
          at: event.at,
          taskId: task.id,
          fromId: from,
          toId: to,
        })
      tasks.set(task.id, task)
    } else if (event.kind === "peer_message") {
      const { messageId, messageType, ...rest } = event.payload
      messages.set(messageId, {
        ...rest,
        id: messageId,
        at: event.at,
        type: messageType,
        receipts: [],
      })
    } else if (event.kind === "peer_message_delivered") {
      const message = messages.get(event.payload.messageId)
      if (message) {
        message.outcome = event.payload.outcome
        message.receipts = event.payload.receipts
      }
    } else if (event.kind === "attempt") {
      const attempt = attempts.get(event.attemptId)
      if (!attempt) continue
      const last = current.get(attempt.id)
      const live = last && last.endedAt === undefined ? last : undefined
      if (event.phase === "queued") {
        if (!live) open(attempt, event.at)
      } else if (event.phase === "started") {
        const span = live && live.startedAt === undefined ? live : open(attempt, event.at)
        span.startedAt = event.at
      } else {
        const span = live ?? open(attempt, event.at)
        span.endedAt = event.at
        span.outcome = event.phase
        if (event.tokens !== undefined) span.tokens = event.tokens
        if (event.error !== undefined) span.error = event.error
      }
    }
  }
  for (const attempt of source.attempts) {
    if (recorded.has(attempt.id)) continue
    const span = spanFromRow(attempt, until)
    if (span) spans.push(span)
  }
  return { tasks, messages, handoffs, spans }
}

function taskState(input: {
  task: CollaborationTask
  span: AtlasSpan | undefined
  waitingFor: readonly string[]
  asked: boolean
  ended: boolean
  boardOnly: boolean
}): AtlasTaskState {
  const { task, span, waitingFor, asked, ended } = input
  const status =
    input.boardOnly && span?.outcome === "completed"
      ? "completed"
      : input.boardOnly && span?.outcome === "failed"
        ? "failed"
        : task.status
  if (status === "completed") return "done"
  if (status === "failed") return "failed"
  if (status === "cancelled") return "stopped"
  if (status === "review" && !asked) return "review"
  if (ended) return "stopped"
  if (asked) return "needs_person"
  if (span && span.endedAt === undefined) return span.startedAt === undefined ? "queued" : "running"
  if (span?.outcome === "paused") return "paused"
  if (status === "in_progress") return "running"
  if (status === "claimed") return "claimed"
  return waitingFor.length > 0 ? "blocked" : "ready"
}

export function usageOf(spans: readonly AtlasSpan[]): AtlasUsage {
  const usage: AtlasUsage = { tokens: 0, unmeasured: 0, open: 0 }
  for (const span of spans) {
    if (span.endedAt === undefined) usage.open += span.startedAt === undefined ? 0 : 1
    else if (span.tokens === undefined) usage.unmeasured += 1
    else usage.tokens += span.tokens
  }
  return usage
}

/**
 * The present counts call by call, so it knows what working members have used
 * and what the lead has. A replay only has what each attempt reported at its
 * end, and so has a run from before calls were recorded.
 */
function counted(reported: AtlasUsage, calls: RunCallTotals | undefined): AtlasUsage {
  return calls
    ? {
        tokens: Math.max(reported.tokens, calls.tokens),
        unmeasured: calls.unmeasured,
        open: reported.open,
      }
    : reported
}

/** How many leading happenings are at or before `at`. */
function countUntil(happenings: readonly AtlasHappening[], at: number): number {
  let low = 0
  let high = happenings.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (happenings[middle].at <= at) low = middle + 1
    else high = middle
  }
  return low
}

const WORKING: ReadonlySet<AtlasTaskState> = new Set(["running", "review", "queued", "paused"])

/** How the run stood at `at`; at the end of its record when omitted. */
export function atlasFrame(atlas: Atlas, at?: number): AtlasFrame {
  const { source } = atlas
  const live = at === undefined
  const until = at ?? Infinity
  const { tasks: folded, messages, handoffs, spans } = foldRecord(source, until)
  const approvals = atlas.approvals.filter((approval) => approval.createdAt <= until)
  const pending = approvals.filter((approval) =>
    live ? approval.status === "pending" : (approval.resolvedAt ?? Infinity) > until
  )
  const waitingAttempts = new Set(pending.flatMap((approval) => approval.childRunId ?? []))
  if (live)
    for (const attempt of source.attempts)
      if (attempt.status === "needs_input") waitingAttempts.add(attempt.id)
  const ended = ENDED_RUN.has(source.run.status) && (source.run.completedAt ?? 0) <= until

  const lastSpan = new Map<string, AtlasSpan>()
  const byTask = new Map<string, AtlasSpan[]>()
  const byMember = new Map<string, AtlasSpan[]>()
  for (const span of spans) {
    lastSpan.set(span.taskId, span)
    for (const [index, key] of [
      [byTask, span.taskId],
      [byMember, span.memberId],
    ] as const) {
      const own = index.get(key)
      if (own) own.push(span)
      else index.set(key, [span])
    }
  }

  const calls = live ? source.calls : undefined
  const taskCalls = new Map(calls?.tasks.map((entry) => [entry.taskId, entry]))
  const memberCalls = new Map(calls?.members.map((entry) => [entry.memberId, entry]))

  const isDone = (id: string): boolean => {
    const task = folded.get(id)
    if (!task) return true
    return atlas.partial ? lastSpan.get(id)?.outcome === "completed" : task.status === "completed"
  }
  const tasks = [...folded.values()]
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
    .map((task): AtlasTask => {
      const span = lastSpan.get(task.id)
      const dependencies = task.dependencies.filter((id) => folded.has(id))
      const waitingFor = SETTLED_TASK.has(task.status)
        ? []
        : dependencies.filter((id) => !isDone(id))
      const ownerId = holderOf(task) ?? span?.memberId
      const own = byTask.get(task.id) ?? []
      return {
        id: task.id,
        title: task.title,
        stageId: atlas.stageOf.get(task.id)!,
        dependencies,
        waitingFor,
        ...(ownerId ? { ownerId } : {}),
        ...(task.offeredTo ? { offeredTo: task.offeredTo } : {}),
        state: taskState({
          task,
          span,
          waitingFor,
          asked: span !== undefined && waitingAttempts.has(span.attemptId),
          ended,
          boardOnly: atlas.partial,
        }),
        ...counted(usageOf(own), taskCalls.get(task.id)),
        attempts: own.filter((item) => item.startedAt !== undefined).length,
        order: task.order,
      }
    })

  const byId = new Map(tasks.map((task) => [task.id, task]))
  const stages = atlas.stages.map((stage): AtlasStageFrame => {
    const present = stage.taskIds.flatMap((id) => byId.get(id) ?? [])
    const states = new Set(present.map((task) => task.state))
    return {
      ...stage,
      // Tasks added later leave their stage empty until then.
      state: ATLAS_TASK_STATES.find((state) => states.has(state)) ?? "blocked",
      done: present.filter((task) => task.state === "done").length,
      total: present.length,
      ...present.reduce<AtlasUsage>(
        (sum, task) => ({
          tokens: sum.tokens + task.tokens,
          unmeasured: sum.unmeasured + task.unmeasured,
          open: sum.open + task.open,
        }),
        { tokens: 0, unmeasured: 0, open: 0 }
      ),
    }
  })

  const members = atlas.members.map((member): AtlasMemberFrame => {
    const mine = tasks.filter((task) => task.ownerId === member.id)
    const active =
      mine.find((task) => task.state === "needs_person") ??
      mine.find((task) => WORKING.has(task.state)) ??
      mine.find((task) => task.state === "claimed")
    const worked = spans.filter((span) => span.memberId === member.id).at(-1)
    const place = active ?? (worked && byId.get(worked.taskId)) ?? mine[0]
    const waits = mine.some((task) => ["claimed", "ready", "blocked"].includes(task.state))
    return {
      ...member,
      state: !active
        ? waits
          ? "waiting"
          : "idle"
        : active.state === "needs_person"
          ? "needs_person"
          : active.state === "claimed" || active.state === "queued" || active.state === "paused"
            ? "waiting"
            : "working",
      ...(place ? { stageId: place.stageId } : {}),
      ...(active ? { taskId: active.id } : {}),
      ...counted(usageOf(byMember.get(member.id) ?? []), memberCalls.get(member.id)),
      done: mine.filter((task) => task.state === "done").length,
    }
  })

  return {
    at: live ? atlas.endedAt : until,
    live,
    tasks,
    stages,
    members,
    spans,
    messages: [...messages.values()],
    handoffs,
    approvals,
    ...counted(
      usageOf(spans),
      // The run's own total also holds what no call of ours measured.
      calls && { ...calls, tokens: Math.max(calls.tokens, source.run.tokens) }
    ),
    happened: live ? atlas.happenings.length : countUntil(atlas.happenings, until),
  }
}

/**
 * What happened at the frame's last moment, for one line of text. A task's
 * new state is left out when the attempt that caused it is there to say so.
 */
export function latestHappenings(atlas: Atlas, frame: AtlasFrame, limit = 3): AtlasHappening[] {
  const past = atlas.happenings.slice(0, frame.happened)
  const at = past.at(-1)?.at
  const now = past.filter((item) => item.at === at)
  const told = new Set(now.flatMap((item) => (item.kind === "attempt" ? [item.taskId] : [])))
  return now.filter((item) => item.kind !== "task_status" || !told.has(item.taskId)).slice(-limit)
}

/** The newest messages and handoffs of a frame, for the map to draw. Older ones stay in the timeline. */
export const RECENT_LINKS = 4
const RECENT_MS = 60_000

export interface AtlasLink {
  id: string
  kind: "message" | "handoff"
  at: number
  fromId: string
  toId: string
}

/**
 * Who spoke or handed over to whom around the frame's moment. Relative to the
 * last thing that happened, so a quiet run keeps showing its latest exchange.
 */
export function recentLinks(frame: AtlasFrame, atlas: Atlas): AtlasLink[] {
  const last = atlas.happenings[frame.happened - 1]?.at
  if (last === undefined) return []
  const links: AtlasLink[] = [
    ...frame.handoffs.map(({ id, at, fromId, toId }) => ({
      id,
      kind: "handoff" as const,
      at,
      fromId,
      toId,
    })),
    ...frame.messages.flatMap(({ id, at, fromId, toId }) =>
      toId ? [{ id, kind: "message" as const, at, fromId, toId }] : []
    ),
  ]
  return links
    .filter((link) => link.at >= last - RECENT_MS)
    .sort((a, b) => b.at - a.at)
    .slice(0, RECENT_LINKS)
}

export interface AtlasFilter {
  text?: string
  memberId?: string
  only?: "blocked" | "active" | "handoffs"
}

const matches = (haystack: string, needle: string) => haystack.toLocaleLowerCase().includes(needle)

/** The tasks a filter keeps, or `undefined` when it keeps everything. */
export function filterTasks(
  frame: AtlasFrame,
  filter: AtlasFilter
): ReadonlySet<string> | undefined {
  const text = filter.text?.trim().toLocaleLowerCase()
  if (!text && !filter.memberId && !filter.only) return undefined
  const names = new Map(frame.members.map((member) => [member.id, member.name]))
  const handed = new Set(frame.handoffs.map((handoff) => handoff.taskId))
  return new Set(
    frame.tasks
      .filter((task) => {
        if (filter.memberId && task.ownerId !== filter.memberId) return false
        if (
          filter.only === "blocked" &&
          !["blocked", "needs_person", "failed"].includes(task.state)
        )
          return false
        if (filter.only === "active" && !WORKING.has(task.state) && task.state !== "needs_person")
          return false
        if (filter.only === "handoffs" && !handed.has(task.id)) return false
        if (!text) return true
        const owner = task.ownerId ? (names.get(task.ownerId) ?? "") : ""
        return matches(task.title, text) || matches(owner, text)
      })
      .map((task) => task.id)
  )
}

/**
 * Tasks nobody needs to look at any more: done, and everything that waited for
 * them is done too. The graph folds these away.
 */
export function settledBranches(frame: AtlasFrame): ReadonlySet<string> {
  const needed = new Set(
    frame.tasks.filter((task) => task.state !== "done").flatMap((task) => task.dependencies)
  )
  return new Set(
    frame.tasks.filter((task) => task.state === "done" && !needed.has(task.id)).map(({ id }) => id)
  )
}

/** A task, everything it waits for and everything that waits for it, however far away. */
export function relatedTasks(frame: AtlasFrame, taskId: string): ReadonlySet<string> {
  const up = new Map(frame.tasks.map((task) => [task.id, task.dependencies]))
  const down = new Map<string, string[]>()
  for (const task of frame.tasks)
    for (const id of task.dependencies) down.set(id, [...(down.get(id) ?? []), task.id])
  const related = new Set([taskId])
  for (const links of [up, down]) {
    const open = [taskId]
    const seen = new Set(open)
    for (let id = open.pop(); id !== undefined; id = open.pop())
      for (const next of links.get(id) ?? [])
        if (!seen.has(next)) {
          seen.add(next)
          related.add(next)
          open.push(next)
        }
  }
  return related
}

/** Materials recorded for a task by the frame's moment, newest first. */
export function materialsOf(
  source: RunCollaborationSource,
  taskId: string,
  until: number
): RunMaterial[] {
  return source.materials
    .filter((material) => material.taskId === taskId && material.createdAt <= until)
    .reverse()
}

/** Everything that happened around one task or member by the frame's moment, newest first. */
export function happeningsAbout(
  atlas: Atlas,
  frame: AtlasFrame,
  about: { taskId?: string; memberId?: string },
  limit = 30
): AtlasHappening[] {
  const found: AtlasHappening[] = []
  for (let index = frame.happened - 1; index >= 0 && found.length < limit; index -= 1) {
    const item = atlas.happenings[index]
    const task = "taskId" in item ? item.taskId : undefined
    const member = "memberId" in item ? item.memberId : undefined
    const to = "toId" in item ? item.toId : undefined
    if (
      (about.taskId && task === about.taskId) ||
      (about.memberId && (member === about.memberId || to === about.memberId))
    )
      found.push(item)
  }
  return found
}
