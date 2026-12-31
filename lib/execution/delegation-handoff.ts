/**
 * Handing a delegation to a person.
 *
 * The brief is a PROJECTION, not a new table. Everything a person needs in
 * order to pick the work up is already in the journal — what was asked, who
 * asked, what is done, what was tried, where it stuck, what decision is
 * outstanding, what came out of it. Copying that into a handoff record would
 * create a second source of truth that goes stale the moment the run moves.
 *
 * Two existing envelopes were considered and rejected:
 *
 *  - `HandoffEnvelope` is a parent→child handoff INSIDE one run, and its
 *    validator rejects URLs and absolute paths. That is right for a machine
 *    recipient and wrong for a human, whose first question is "where exactly
 *    did it stop?"
 *  - `ThreadHandoffTicket` moves a conversation between HOSTS. It says nothing
 *    about who owns the work.
 *
 * The handoff does NOT terminate the delegation. That is the whole point: the
 * commitment is still open, the thread it reports to is still the thread the
 * person is answering in, and handing it back is a control on the same run
 * rather than a new request.
 */

import {
  currentRunBinding,
  finishExecutionRunInterrupt,
  getExecutionRun,
  isOverdueOnlyInterrupt,
  listChildExecutionRuns,
  listExecutionRunBindings,
  runEventJournal,
  semanticRunEvent,
} from "@/lib/db/execution-runs"
import { getDb } from "@/lib/db/schema"
import { delegationStopRequested } from "@/lib/execution/delegation"
import { sanitizeActivityLabel } from "@/lib/execution/run-activity"
import { flattenTree, readRunSubtree } from "@/lib/execution/run-tree"
import {
  isExternalTaskPauseInterrupt,
  isTerminalRunStatus,
  type ExecutionRunBinding,
  type ExecutionRunInitiator,
  type ExecutionRunInterrupt,
  type ExecutionRunStatus,
  type RunActivitySnapshot,
  type RunArtifactSnapshot,
  type RunProgressSnapshot,
  type RunStepSnapshot,
} from "@cognia/plugin-contract/types/execution/run"

/** How long a handoff may sit before the surface starts calling it overdue. */
export const HANDOFF_SLA_MS = 24 * 60 * 60 * 1_000

export interface DelegationHandoffBrief {
  runId: string
  title: string
  status: ExecutionRunStatus
  /** Who asked for the work, if the run recorded an initiator. */
  requestedBy?: ExecutionRunInitiator
  /** Who it is handed to now, while a handoff is pending. */
  heldBy?: string
  startedAt: number
  elapsedMs: number
  progress: RunProgressSnapshot
  /** Milestones already settled — "what is done". */
  done: RunStepSnapshot[]
  /** Milestones in flight — "what was mid-way when it stopped". */
  inFlight: RunStepSnapshot[]
  /** Milestones never started — "what is left". */
  notStarted: RunStepSnapshot[]
  /** The safe execution timeline — "what was tried". */
  tried: RunActivitySnapshot[]
  blockedOn: {
    /** Only ever populated for the desktop rendering; see `renderHandoffBrief`. */
    error?: string
    waitingReason?: string
    failedSteps: RunStepSnapshot[]
  }
  awaitingDecision?: {
    id: string
    title: string
    type: ExecutionRunInterrupt["type"]
    createdAt: number
    expiresAt: number
  }
  artifacts: RunArtifactSnapshot[]
  /** The engine runs carrying the work, so the reader knows what to look at. */
  children: Array<{ id: string; kind: string; title: string; status: ExecutionRunStatus }>
}

/**
 * Assemble the brief from what the run already knows.
 *
 * Reads only projected, sanitized state (`latestSnapshot` plus the visible
 * event stream), so the brief inherits the reducer's redaction rather than
 * re-deriving it from raw payloads.
 */
export async function buildDelegationHandoffBrief(
  runId: string
): Promise<DelegationHandoffBrief | undefined> {
  const run = await getExecutionRun(runId)
  if (!run) return undefined
  const snapshot = run.latestSnapshot
  const steps = [
    ...(snapshot?.activeSteps ?? []),
    ...(snapshot?.recentSteps ?? []),
    ...(snapshot?.pendingSteps ?? []),
  ]
  const pending = await getDb()
    .executionRunInterrupts.where("[runId+status]")
    .equals([runId, "pending"])
    .toArray()
  // Oldest pending decision first: it is the one that has been blocking longest.
  // The handoff itself is recorded the same way, and names the new owner.
  pending.sort((left, right) => left.createdAt - right.createdAt)
  const decision = pending.find((interrupt) => interrupt.type !== "human_handoff")
  const heldBy = pending.find((interrupt) => interrupt.type === "human_handoff")?.subject
    ?.assigneeLabel
  const children = await listChildExecutionRuns(runId)

  return {
    runId,
    title: sanitizeActivityLabel(run.title, "Delegated task"),
    status: snapshot?.status ?? run.status,
    ...(run.initiator ? { requestedBy: run.initiator } : {}),
    ...(typeof heldBy === "string" && heldBy ? { heldBy } : {}),
    startedAt: run.startedAt,
    elapsedMs: snapshot?.elapsedMs ?? Math.max(0, run.updatedAt - run.startedAt),
    progress: snapshot?.progress ?? { completed: 0, total: 0, trustworthy: false },
    done: steps.filter((step) => step.status === "completed"),
    inFlight: steps.filter((step) => step.status === "in_progress"),
    notStarted: steps.filter((step) => step.status === "pending" || step.status === "blocked"),
    tried: snapshot?.activities ?? [],
    blockedOn: {
      ...(snapshot?.error ? { error: snapshot.error } : {}),
      ...(snapshot?.waitingReason ? { waitingReason: snapshot.waitingReason } : {}),
      failedSteps: steps.filter((step) => step.status === "failed"),
    },
    ...(decision
      ? {
          awaitingDecision: {
            id: decision.id,
            title: sanitizeActivityLabel(decision.title, "Decision required"),
            type: decision.type,
            createdAt: decision.createdAt,
            expiresAt: decision.expiresAt,
          },
        }
      : {}),
    artifacts: snapshot?.artifacts ?? [],
    children: children.map((child) => ({
      id: child.id,
      kind: child.kind,
      title: sanitizeActivityLabel(child.title, "Run"),
      status: child.status,
    })),
  }
}

export interface RenderHandoffBriefOptions {
  zh?: boolean
  /**
   * IM rendering. Drops `blockedOn.error` — the reducer's `error` is the last
   * failure message, which can carry a stack, and the same reasoning already
   * keeps it out of the stopped-run note every platform receives. The reader
   * gets `waitingReason` plus the unfinished remainder, which is what actually
   * tells them where to pick up.
   */
  imSafe?: boolean
}

function stepLines(steps: readonly RunStepSnapshot[], limit = 6): string[] {
  return steps.slice(0, limit).map((step) => `  - ${step.title}`)
}

const WEB_URL = /^https?:\/\//i

/** An artifact with where to open it and what checking it found. */
function artifactLine(artifact: RunArtifactSnapshot, zh: boolean): string {
  const checked = artifact.verification
  const verdict = checked
    ? {
        passed: zh ? "通过" : "passed",
        failed: zh ? "未通过" : "failed",
        inconclusive: zh ? "无结论" : "inconclusive",
      }[checked.conclusion]
    : undefined
  const counts = checked && checked.total > 0 ? ` ${checked.passed}/${checked.total}` : ""
  return [
    `  - ${artifact.title}`,
    ...(verdict ? [` (${verdict}${counts})`] : []),
    // A link only: anything else could be a path on the machine that ran it.
    ...(artifact.url && WEB_URL.test(artifact.url) ? [`: ${artifact.url}`] : []),
  ].join("")
}

/** The one thing to do first, read off the state the sections below list in full. */
function nextStep(brief: DelegationHandoffBrief, zh: boolean): string {
  const say = (en: string, cn: string) => (zh ? cn : en)
  if (brief.awaitingDecision) {
    return say(
      `Decide: ${brief.awaitingDecision.title}`,
      `先作出决定：${brief.awaitingDecision.title}`
    )
  }
  const failed =
    brief.blockedOn.failedSteps[0]?.title ??
    brief.artifacts.find((artifact) => artifact.verification?.conclusion === "failed")?.title
  if (failed) return say(`Fix: ${failed}`, `先解决：${failed}`)
  const open = brief.inFlight[0] ?? brief.notStarted[0]
  if (open) {
    return brief.inFlight[0]
      ? say(`Continue: ${open.title}`, `继续：${open.title}`)
      : say(`Start: ${open.title}`, `开始：${open.title}`)
  }
  // Once handed over, the run waits for the handoff itself.
  if (brief.blockedOn.waitingReason && !brief.heldBy) {
    return say(
      `Unblock: ${brief.blockedOn.waitingReason}`,
      `先解除阻塞：${brief.blockedOn.waitingReason}`
    )
  }
  return say("Check the result, then finish it.", "核对结果，确认后完成。")
}

/** One builder, two renderings — desktop keeps full fidelity, IM does not. */
export function renderHandoffBrief(
  brief: DelegationHandoffBrief,
  options: RenderHandoffBriefOptions = {}
): string {
  const zh = options.zh === true
  const t = (en: string, cn: string) => (zh ? cn : en)
  const lines: string[] = [`# ${brief.title}`]

  const who = brief.requestedBy?.displayName
  const minutes = Math.round(brief.elapsedMs / 60_000)
  lines.push(
    who
      ? t(`Requested by ${who} · running ${minutes} min`, `${who} 发起 · 已运行 ${minutes} 分钟`)
      : t(`Running ${minutes} min`, `已运行 ${minutes} 分钟`)
  )

  if (brief.heldBy) lines.push(t(`Now with ${brief.heldBy}`, `当前负责人：${brief.heldBy}`))

  const { completed, total, trustworthy } = brief.progress
  lines.push(
    trustworthy
      ? t(`Progress: ${completed}/${total}`, `进度：${completed}/${total}`)
      : t(`Progress: ${completed} done`, `进度：已完成 ${completed} 项`)
  )
  lines.push(`${t("Next:", "下一步：")}${zh ? "" : " "}${nextStep(brief, zh)}`)

  if (brief.done.length > 0) {
    lines.push("", t("## Done", "## 已完成"), ...stepLines(brief.done))
  }
  if (brief.inFlight.length > 0) {
    lines.push("", t("## In flight", "## 进行中"), ...stepLines(brief.inFlight))
  }
  if (brief.notStarted.length > 0) {
    lines.push("", t("## Not started", "## 尚未开始"), ...stepLines(brief.notStarted))
  }

  const blocked: string[] = []
  if (brief.blockedOn.waitingReason) blocked.push(`  - ${brief.blockedOn.waitingReason}`)
  if (!options.imSafe && brief.blockedOn.error) blocked.push(`  - ${brief.blockedOn.error}`)
  for (const step of brief.blockedOn.failedSteps.slice(0, 3)) blocked.push(`  - ${step.title}`)
  if (blocked.length > 0) {
    lines.push("", t("## Stuck on", "## 卡在哪"), ...blocked)
  }

  if (brief.awaitingDecision) {
    lines.push(
      "",
      t("## Waiting on a decision", "## 等待决定"),
      `  - ${brief.awaitingDecision.title}`
    )
  }

  if (brief.artifacts.length > 0) {
    lines.push(
      "",
      t("## Produced", "## 产出"),
      ...brief.artifacts.slice(0, 6).map((artifact) => artifactLine(artifact, zh))
    )
  }

  if (!options.imSafe && brief.tried.length > 0) {
    lines.push(
      "",
      t("## Tried", "## 已尝试"),
      ...brief.tried.slice(-8).map((activity) => `  - ${activity.label}`)
    )
  }

  return lines.join("\n")
}

export interface HandOffDelegationInput {
  runId: string
  assignee: { kind: "human"; id?: string; label?: string }
  actor?: ExecutionRunInitiator
  /** SLA window; on expiry the handoff is marked overdue, never forgotten. */
  slaMs?: number
  now?: number
  /**
   * Injected in tests; the delivery half is a connector concern. Resolves
   * whether there was a chat to deliver to.
   */
  deliverBrief?: (input: {
    conversationKey: string
    adapterId: string
    brief: DelegationHandoffBrief
    idempotencyKey: string
  }) => Promise<boolean>
}

export interface HandOffDelegationResult {
  handedOff: boolean
  interruptId?: string
  reason?:
    | "run_not_found"
    | "not_a_delegation"
    | "already_handed_off"
    | "terminal"
    | "child_stop_failed"
    /** The delegation was stopped while it was being handed over. */
    | "stopped"
  /** Live child run ids that could not be paused or stopped before handoff (O3). */
  blockedChildIds?: string[]
  /** The chat was sent the brief. Absent when there was no chat to send it to. */
  briefDelivered?: boolean
  /** Runs this attempt had halted that did not go on after it was called off. */
  haltedRunIds?: string[]
}

const handoffLocks = new Map<string, Promise<unknown>>()

async function withDelegationHandoffLock<T>(runId: string, fn: () => Promise<T>): Promise<T> {
  const previous = handoffLocks.get(runId) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const queued = previous.catch(() => undefined).then(() => gate)
  handoffLocks.set(runId, queued)
  await previous.catch(() => undefined)
  try {
    return await fn()
  } finally {
    release()
    if (handoffLocks.get(runId) === queued) handoffLocks.delete(runId)
  }
}

function handoffInterruptId(runId: string, now: number): string {
  return `handoff:${runId}:${now}:${crypto.randomUUID().slice(0, 8)}`
}

/**
 * The runs one handoff halted, kept on its interrupt. Handing the work back
 * sets going again what the handoff paused, and nothing a person had paused
 * before it. A run that could only be stopped cannot go on by itself.
 */
interface HaltedRuns {
  pausedRunIds: string[]
  stoppedRunIds: string[]
}

function haltedRunsOf(subject: Record<string, unknown> | undefined): HaltedRuns {
  const ids = (value: unknown) =>
    Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : []
  return { pausedRunIds: ids(subject?.pausedRunIds), stoppedRunIds: ids(subject?.stoppedRunIds) }
}

const WORKING: ReadonlySet<ExecutionRunStatus> = new Set<ExecutionRunStatus>([
  "queued",
  "running",
  "waiting",
])

/**
 * Halt every live run under a delegation: pause it, or stop it when its kind
 * has no pause (D12-04, O3). A delegation among them is skipped: it executes
 * nothing itself, and the runs under it are in the same tree. What is still
 * working afterwards is `blocked`, and the work may not be handed over yet.
 */
async function haltDescendants(
  runId: string,
  interruptId: string,
  actor: ExecutionRunInitiator
): Promise<HaltedRuns & { blocked: string[] }> {
  const { executeRunControlCommand, stopRunTree } = await import("@/lib/execution/run-control")
  // Whoever hands the work over was admitted on the delegation. The runs under
  // it mostly record nobody, and would refuse a pause from anyone.
  const operatorIds = [actor.remoteUserId, actor.platformIdentityId].filter(
    (id): id is string => id !== undefined
  )
  const working = async () => {
    const tree = await readRunSubtree(runId)
    return (tree ? flattenTree(tree.children) : [])
      .map((node) => node.item)
      .filter((run) => run.kind !== "delegation" && WORKING.has(run.status))
  }
  const halted: HaltedRuns = { pausedRunIds: [], stoppedRunIds: [] }
  for (const { id } of await working()) {
    const child = await getExecutionRun(id).catch(() => undefined)
    if (!child || !WORKING.has(child.status)) continue
    const paused = await executeRunControlCommand(
      {
        runId: id,
        action: "pause",
        idempotencyKey: `handoff-pause:${interruptId}:${id}`,
        expectedRevision: child.currentRevision,
        actor,
      },
      { operatorIds }
    ).catch(() => ({ accepted: false }))
    if (paused.accepted) {
      halted.pausedRunIds.push(id)
      continue
    }
    const stop = await stopRunTree(id, {
      actor,
      idempotencyKey: `handoff-stop:${interruptId}:${id}`,
    }).catch(() => ({ stopped: false }))
    if (stop.stopped) halted.stoppedRunIds.push(id)
  }
  return { ...halted, blocked: (await working()).map((run) => run.id) }
}

/** Hand the runs a handoff halted over to the one that won against it. */
async function addHaltedRuns(runId: string, halted: HaltedRuns): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.executionRunInterrupts, async () => {
    const winner = (
      await db.executionRunInterrupts.where("[runId+status]").equals([runId, "pending"]).toArray()
    ).find((row) => row.type === "human_handoff")
    if (!winner) return
    const theirs = haltedRunsOf(winner.subject)
    await db.executionRunInterrupts.update(winner.id, {
      subject: {
        ...winner.subject,
        pausedRunIds: [...new Set([...theirs.pausedRunIds, ...halted.pausedRunIds])],
        stoppedRunIds: [...new Set([...theirs.stoppedRunIds, ...halted.stoppedRunIds])],
      },
    })
  })
}

/**
 * Set going again what a handoff paused, and answer which of the runs it
 * halted did not go on. A run a person resumed, stopped or retried meanwhile
 * is theirs and is left as it is.
 */
async function releaseHaltedRuns(
  halted: HaltedRuns,
  interruptId: string,
  actor: ExecutionRunInitiator
): Promise<string[]> {
  const { executeRunControlCommand } = await import("@/lib/execution/run-control")
  const operatorIds = [actor.remoteUserId, actor.platformIdentityId].filter(
    (id): id is string => id !== undefined
  )
  const still: string[] = []
  for (const id of halted.pausedRunIds) {
    const run = await getExecutionRun(id).catch(() => undefined)
    if (run?.status !== "paused") continue
    const resumed = await executeRunControlCommand(
      {
        runId: id,
        action: "resume",
        idempotencyKey: `handoff-resume:${interruptId}:${id}`,
        expectedRevision: run.currentRevision,
        actor,
      },
      { operatorIds }
    ).catch(() => ({ accepted: false }))
    if (!resumed.accepted) still.push(id)
  }
  for (const id of halted.stoppedRunIds) {
    const run = await getExecutionRun(id).catch(() => undefined)
    if (run && !run.retry && run.status !== "completed") still.push(id)
  }
  return still
}

function assigneeLabelOf(assignee: { id?: string; label?: string }): string {
  return assignee.label ?? assignee.id ?? "a teammate"
}

/** The first of these a control can be recorded for. */
function controlActorOf(...candidates: Array<ExecutionRunInitiator | undefined>) {
  return (
    candidates.find((actor) => actor?.remoteUserId || actor?.platformIdentityId) ?? {
      remoteUserId: "system",
    }
  )
}

/**
 * A handoff is two facts in two tables: the pending interrupt, and the
 * conversation given to the person. They change together or not at all, so a
 * stop and a handoff that meet settle on one order, in this window or another.
 */
async function withHandoffWrite<T>(write: () => Promise<T>): Promise<T> {
  const db = getDb()
  return db.transaction(
    "rw",
    [
      db.executionRunInterrupts,
      db.executionRuns,
      db.executionRunEvents,
      db.notificationProjectionWork,
      db.conversationOverrides,
      db.connectorAudit,
      db.conversationAssignmentEvents,
    ],
    write
  )
}

/** Close a pending handoff and take its conversation back. `false` when it was closed already. */
async function closeHandoff(input: {
  interrupt: ExecutionRunInterrupt
  binding: ExecutionRunBinding | undefined
  resolution: "approve" | "deny" | "expired"
  via: string
  actor?: ExecutionRunInitiator
  now: number
  /** Leave a conversation somebody else was given meanwhile with them. */
  onlyOwnAssignee?: boolean
}): Promise<boolean> {
  const { interrupt, binding } = input
  const { readForResolution, setAssignee } = await import("@/lib/db/conversation-overrides")
  return withHandoffWrite(async () => {
    const latest = await getDb().executionRunInterrupts.get(interrupt.id)
    if (latest?.status !== "pending") return false
    if (binding) {
      const assignee = (await readForResolution(binding.conversationKey))?.assignee
      const own =
        assignee?.kind === "human" &&
        assignee.id === interrupt.subject?.assigneeId &&
        assigneeLabelOf(assignee) === interrupt.subject?.assigneeLabel
      if (assignee && (own || !input.onlyOwnAssignee)) {
        await setAssignee(binding.conversationKey, null, {
          adapterId: binding.adapterId,
          via: input.via,
        })
      }
    }
    return finishExecutionRunInterrupt(interrupt.runId, interrupt.id, input.resolution, input.now, {
      ...(input.actor ? { actor: input.actor } : {}),
      sourceWinner: true,
    })
  })
}

/**
 * Close everything a stopped delegation was waiting on, and take its
 * conversation back from whoever it was handed to. `false` when that failed:
 * the handoff then stays pending, so the delegation does not end with a person
 * still holding its chat, and the next reconcile tries again.
 */
export async function closePendingInterruptsForStop(
  runId: string,
  now: number = Date.now()
): Promise<boolean> {
  const pending = await getDb()
    .executionRunInterrupts.where("[runId+status]")
    .equals([runId, "pending"])
    .toArray()
  const binding = pending.some((row) => row.type === "human_handoff")
    ? currentRunBinding(await listExecutionRunBindings(runId))
    : undefined
  let closed = true
  for (const interrupt of pending) {
    if (interrupt.type !== "human_handoff") {
      await finishExecutionRunInterrupt(runId, interrupt.id, "expired", now, {
        sourceWinner: true,
      }).catch(() => undefined)
      continue
    }
    try {
      await closeHandoff({
        interrupt,
        binding,
        resolution: "expired",
        via: "delegation-handoff-stop",
        now,
        onlyOwnAssignee: true,
      })
    } catch {
      closed = false
      await runEventJournal
        .append(
          runId,
          semanticRunEvent(
            "run.degraded",
            { reason: "handoff_release_failed", interruptId: interrupt.id },
            { ts: now, sourceEventId: `handoff:${interrupt.id}:release-failed` }
          )
        )
        .catch(() => undefined)
    }
  }
  return closed
}

/**
 * Park the delegation on a person.
 *
 * Ordered so a crash at any point leaves a state someone can still act on, and
 * the one irreversible-looking step is compensated: if assigning fails after
 * the interrupt is recorded, the interrupt is resolved back out and the run
 * resumed, rather than leaving a delegation waiting on a human nobody told.
 */
export async function handOffDelegationToHuman(
  input: HandOffDelegationInput
): Promise<HandOffDelegationResult> {
  return withDelegationHandoffLock(input.runId, async () => {
    const run = await getExecutionRun(input.runId)
    if (!run) return { handedOff: false, reason: "run_not_found" }
    if (run.kind !== "delegation") return { handedOff: false, reason: "not_a_delegation" }
    if (isTerminalRunStatus(run.status)) {
      return { handedOff: false, reason: "terminal" }
    }

    if (await delegationStopRequested(input.runId)) {
      return { handedOff: false, reason: "stopped" }
    }

    const existing = await getDb()
      .executionRunInterrupts.where("[runId+status]")
      .equals([input.runId, "pending"])
      .toArray()
    if (existing.some((interrupt) => interrupt.type === "human_handoff")) {
      return { handedOff: false, reason: "already_handed_off" }
    }

    const now = input.now ?? Date.now()
    const interruptId = handoffInterruptId(input.runId, now)
    const label = assigneeLabelOf(input.assignee)
    const { createRunInterrupt, HandoffInterruptConflictError } =
      await import("@/lib/execution/run-control")

    // Nothing may go on working behind the assignee's back, so every live run
    // under the delegation halts before the work changes hands.
    const controlActor = controlActorOf(input.actor, run.initiator)
    const { blocked: blockedChildIds, ...halted } = await haltDescendants(
      input.runId,
      interruptId,
      controlActor
    )
    const release = () => releaseHaltedRuns(halted, interruptId, controlActor)

    if (blockedChildIds.length > 0) {
      await runEventJournal
        .append(
          input.runId,
          semanticRunEvent(
            "run.degraded",
            { reason: "handoff_child_stop_failed", blockedChildIds },
            { ts: now, sourceEventId: `handoff:${interruptId}:child-stop-failed` }
          )
        )
        .catch(() => undefined)
      const haltedRunIds = await release()
      return {
        handedOff: false,
        reason: "child_stop_failed",
        blockedChildIds,
        ...(haltedRunIds.length ? { haltedRunIds } : {}),
      }
    }

    const interrupt: ExecutionRunInterrupt = {
      id: interruptId,
      runId: input.runId,
      ...(run.projectId ? { projectId: run.projectId } : {}),
      type: "human_handoff",
      status: "pending",
      title: `Handed to ${label}`,
      subject: {
        ...(input.assignee.id ? { assigneeId: input.assignee.id } : {}),
        assigneeLabel: label,
        ...halted,
      },
      expiresAt: now + (input.slaMs ?? HANDOFF_SLA_MS),
      createdAt: now,
    }
    try {
      await createRunInterrupt(interrupt)
    } catch (error) {
      if (error instanceof HandoffInterruptConflictError) {
        // Whoever closed or took the delegation decides about the runs under
        // it: a stop ends them, and the other handoff needs them halted.
        if (error.reason === "already_handed_off") await addHaltedRuns(input.runId, halted)
        return { handedOff: false, reason: error.reason }
      }
      await release()
      throw error
    }

    let binding: ExecutionRunBinding | undefined
    let briefDelivered: boolean | undefined
    try {
      const { readForResolution, setAssignee, upsertByConversationKey } =
        await import("@/lib/db/conversation-overrides")
      const current = currentRunBinding(await listExecutionRunBindings(input.runId))
      // A chat nobody has set anything on has no row to assign yet.
      if (current && run.sessionId && !(await readForResolution(current.conversationKey))) {
        await upsertByConversationKey({
          conversationKey: current.conversationKey,
          sessionId: run.sessionId,
        })
      }
      const assigned = await withHandoffWrite(async () => {
        const latest = await getDb().executionRunInterrupts.get(interruptId)
        if (latest?.status !== "pending") return false
        if (await delegationStopRequested(input.runId)) {
          await finishExecutionRunInterrupt(input.runId, interruptId, "expired", now)
          return false
        }
        if (current) {
          await setAssignee(current.conversationKey, input.assignee, {
            adapterId: current.adapterId,
            via: "delegation-handoff",
          })
        }
        return true
      })
      if (!assigned) return { handedOff: false, reason: "stopped" }
      binding = current
    } catch (error) {
      // Compensate only if THIS handoff interrupt is still pending — if a
      // concurrent `stop` already closed it, never append `run.resumed` and
      // flip a stopping delegation back to running.
      const compensated = await finishExecutionRunInterrupt(input.runId, interruptId, "deny", now, {
        actor: input.actor,
        sourceWinner: true,
      }).catch(() => false)
      if (compensated) {
        await runEventJournal
          .append(
            input.runId,
            semanticRunEvent(
              "run.resumed",
              { reason: "handoff_failed" },
              { ts: now, sourceEventId: `handoff:${interruptId}:compensated` }
            )
          )
          .catch(() => undefined)
        await release()
      }
      throw error
    }

    // The work has changed hands. A brief that does not arrive does not undo
    // that; the caller says so instead.
    if (binding && input.deliverBrief) {
      const brief = await buildDelegationHandoffBrief(input.runId)
      briefDelivered = brief
        ? await input
            .deliverBrief({
              conversationKey: binding.conversationKey,
              adapterId: binding.adapterId,
              brief,
              idempotencyKey: `delegation-handoff:${input.runId}:${interruptId}`,
            })
            .catch(() => false)
        : false
    }
    return {
      handedOff: true,
      interruptId,
      ...(briefDelivered !== undefined ? { briefDelivered } : {}),
    }
  })
}

export interface ResumeHandoffInput {
  runId: string
  interruptId: string
  actor?: ExecutionRunInitiator
  now?: number
}

/**
 * Hand the work back.
 *
 * The conversation and the interrupt change together, so a failed write leaves
 * a handoff that can be handed back again (ADV03). The runs the handoff paused
 * go on after that: in the other order, a stop that won in between would leave
 * them working under a delegation that has ended. `haltedRunIds` names those
 * that did not go on.
 */
export async function resumeDelegationHandoff(
  input: ResumeHandoffInput
): Promise<{ resumed: boolean; haltedRunIds?: string[] }> {
  return withDelegationHandoffLock(input.runId, async () => {
    const interrupt = await getDb().executionRunInterrupts.get(input.interruptId)
    if (!interrupt || interrupt.runId !== input.runId || interrupt.status !== "pending") {
      return { resumed: false }
    }
    if (interrupt.type !== "human_handoff") return { resumed: false }

    const now = input.now ?? Date.now()
    const closed = await closeHandoff({
      interrupt,
      binding: currentRunBinding(await listExecutionRunBindings(input.runId)),
      resolution: "approve",
      via: "delegation-handoff-return",
      ...(input.actor ? { actor: input.actor } : {}),
      now,
    })
    if (!closed) return { resumed: false }

    const initiator = (await getExecutionRun(input.runId))?.initiator
    const haltedRunIds = await releaseHaltedRuns(
      haltedRunsOf(interrupt.subject),
      interrupt.id,
      controlActorOf(input.actor, initiator)
    )
    if (haltedRunIds.length === 0) return { resumed: true }
    await runEventJournal
      .append(
        input.runId,
        semanticRunEvent(
          "run.degraded",
          { reason: "handback_incomplete", haltedRunIds },
          { ts: now, sourceEventId: `handoff:${interrupt.id}:handback-incomplete` }
        )
      )
      .catch(() => undefined)
    return { resumed: true, haltedRunIds }
  })
}

/**
 * Mark overdue person-owned interrupts instead of expiring them.
 *
 * `recoverPendingRunInterrupts` expires anything past its deadline, which is
 * right for a tool approval — nobody answered, deny and move on — and wrong
 * for what a person is only late with (`isOverdueOnlyInterrupt`). The deadline
 * is an SLA, so it produces a visible `run.degraded` (once, by `sourceEventId`)
 * and the interrupt stays pending. Called at startup and on every delegation
 * reconcile, so the mark lands within a tick of the due time.
 */
export async function markOverdueParkedInterrupts(now: number = Date.now()): Promise<number> {
  const pending = await getDb().executionRunInterrupts.where("status").equals("pending").toArray()
  let marked = 0
  for (const interrupt of pending) {
    if (!isOverdueOnlyInterrupt(interrupt) || interrupt.expiresAt > now) continue
    const [reason, scope] =
      interrupt.type === "human_handoff"
        ? ["handoff_overdue", "handoff"]
        : isExternalTaskPauseInterrupt(interrupt)
          ? ["external_answer_overdue", "external-pause"]
          : ["decision_overdue", "delivery-decision"]
    try {
      await runEventJournal.append(
        interrupt.runId,
        semanticRunEvent(
          "run.degraded",
          { reason, interruptId: interrupt.id },
          { ts: now, sourceEventId: `${scope}:${interrupt.id}:overdue` }
        )
      )
      marked += 1
    } catch {
      // The run settled while the question was outstanding. Nothing to say.
    }
  }
  return marked
}
