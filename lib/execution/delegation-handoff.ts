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
  finishExecutionRunInterrupt,
  getExecutionRun,
  isOverdueOnlyInterrupt,
  listChildExecutionRuns,
  listExecutionRunBindings,
  runEventJournal,
  semanticRunEvent,
} from "@/lib/db/execution-runs"
import { getDb } from "@/lib/db/schema"
import { sanitizeActivityLabel } from "@/lib/execution/run-activity"
import { flattenTree, readRunSubtree } from "@/lib/execution/run-tree"
import {
  isTerminalRunStatus,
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
  /** Injected in tests; the delivery half is a connector concern. */
  deliverBrief?: (input: {
    conversationKey: string
    adapterId: string
    brief: DelegationHandoffBrief
    idempotencyKey: string
  }) => Promise<void>
}

export interface HandOffDelegationResult {
  handedOff: boolean
  interruptId?: string
  reason?:
    "run_not_found" | "not_a_delegation" | "already_handed_off" | "terminal" | "child_stop_failed"
  /** Live child run ids that could not be paused or stopped before handoff (O3). */
  blockedChildIds?: string[]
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

    const existing = await getDb()
      .executionRunInterrupts.where("[runId+status]")
      .equals([input.runId, "pending"])
      .toArray()
    if (existing.some((interrupt) => interrupt.type === "human_handoff")) {
      return { handedOff: false, reason: "already_handed_off" }
    }

    const now = input.now ?? Date.now()
    const interruptId = handoffInterruptId(input.runId, now)
    const label = input.assignee.label ?? input.assignee.id ?? "a teammate"
    const {
      createRunInterrupt,
      executeRunControlCommand,
      HandoffInterruptConflictError,
      stopRunTree,
    } = await import("@/lib/execution/run-control")

    // D12-04 & O3: Pause (or stop if non-pausable, e.g. agent-turn) EVERY live
    // descendant across the full subtree (not only direct children) and verify
    // each one actually reached `paused` or a terminal status before confirming
    // human takeover so autonomous execution cannot keep running behind the
    // assignee's back.
    const subtree = await readRunSubtree(input.runId)
    const descendants = subtree ? flattenTree(subtree.children) : []
    const liveDescendants = descendants.filter((node) =>
      ["queued", "running", "waiting"].includes(node.item.status)
    )
    const controlActor = input.actor ?? run.initiator ?? { remoteUserId: "system" }
    const blockedChildIds: string[] = []
    for (const node of liveDescendants) {
      const child = await getExecutionRun(node.item.id).catch(() => undefined)
      if (!child || child.status === "paused" || isTerminalRunStatus(child.status)) continue
      const paused = await executeRunControlCommand({
        runId: child.id,
        action: "pause",
        idempotencyKey: `handoff-pause:${interruptId}:${child.id}`,
        expectedRevision: child.currentRevision,
        actor: controlActor,
      }).catch(() => ({ accepted: false as const, reason: "unsupported" as const }))
      if (!paused.accepted) {
        const stopResult = await stopRunTree(child.id, {
          actor: controlActor,
          idempotencyKey: `handoff-stop:${interruptId}:${child.id}`,
        }).catch(() => ({ stopped: false as const, descendantsStopped: 0 }))
        if (!stopResult.stopped) {
          const latestChild = await getExecutionRun(child.id).catch(() => undefined)
          if (
            latestChild &&
            latestChild.status !== "paused" &&
            !isTerminalRunStatus(latestChild.status)
          ) {
            blockedChildIds.push(child.id)
          }
        }
      }
    }
    // Second verification pass: confirm no descendant anywhere in the subtree
    // remained live (e.g. a grandchild under a paused child or a failed
    // descendant inside stopRunTree).
    const afterSubtree = await readRunSubtree(input.runId)
    const afterDescendants = afterSubtree ? flattenTree(afterSubtree.children) : []
    for (const node of afterDescendants) {
      if (
        ["queued", "running", "waiting"].includes(node.item.status) &&
        !blockedChildIds.includes(node.item.id)
      ) {
        const latest = await getExecutionRun(node.item.id).catch(() => undefined)
        if (latest && latest.status !== "paused" && !isTerminalRunStatus(latest.status)) {
          blockedChildIds.push(latest.id)
        }
      }
    }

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
      return { handedOff: false, reason: "child_stop_failed", blockedChildIds }
    }

    try {
      await createRunInterrupt({
        id: interruptId,
        runId: input.runId,
        ...(run.projectId ? { projectId: run.projectId } : {}),
        type: "human_handoff",
        status: "pending",
        title: `Handed to ${label}`,
        subject: {
          ...(input.assignee.id ? { assigneeId: input.assignee.id } : {}),
          ...(label ? { assigneeLabel: label } : {}),
        },
        expiresAt: now + (input.slaMs ?? HANDOFF_SLA_MS),
        createdAt: now,
      })
    } catch (error) {
      if (error instanceof HandoffInterruptConflictError) {
        return { handedOff: false, reason: error.reason }
      }
      throw error
    }

    const bindings = await listExecutionRunBindings(input.runId)
    const binding = bindings.find((candidate) => candidate.status === "active") ?? bindings[0]
    try {
      if (binding && input.deliverBrief) {
        const brief = await buildDelegationHandoffBrief(input.runId)
        if (brief) {
          await input.deliverBrief({
            conversationKey: binding.conversationKey,
            adapterId: binding.adapterId,
            brief,
            idempotencyKey: `delegation-handoff:${input.runId}:${interruptId}`,
          })
        }
      }
      if (binding) {
        const { setAssignee } = await import("@/lib/db/conversation-overrides")
        await setAssignee(binding.conversationKey, input.assignee, {
          adapterId: binding.adapterId,
          via: "delegation-handoff",
        })
      }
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
      }
      throw error
    }

    return { handedOff: true, interruptId }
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
 * Clearing the assignee happens BEFORE closing the interrupt (ADV03):
 * `setAssignee(..., null)` is idempotent whereas approving the interrupt is
 * irreversible. If writing routing fails, the interrupt stays pending so a
 * retry can still clear the assignee and restore normal routing.
 */
export async function resumeDelegationHandoff(
  input: ResumeHandoffInput
): Promise<{ resumed: boolean }> {
  return withDelegationHandoffLock(input.runId, async () => {
    const interrupt = await getDb().executionRunInterrupts.get(input.interruptId)
    if (!interrupt || interrupt.runId !== input.runId || interrupt.status !== "pending") {
      return { resumed: false }
    }
    if (interrupt.type !== "human_handoff") return { resumed: false }

    const bindings = await listExecutionRunBindings(input.runId)
    const binding = bindings.find((candidate) => candidate.status === "active") ?? bindings[0]
    if (binding) {
      const { setAssignee } = await import("@/lib/db/conversation-overrides")
      await setAssignee(binding.conversationKey, null, {
        adapterId: binding.adapterId,
        via: "delegation-handoff-return",
      })
    }

    const now = input.now ?? Date.now()
    const { resolveRunInterruptFromSource } = await import("@/lib/execution/run-control")
    await resolveRunInterruptFromSource(input.runId, input.interruptId, "approve", input.actor, now)
    return { resumed: true }
  })
}

/**
 * Mark overdue person-owned interrupts instead of expiring them.
 *
 * `recoverPendingRunInterrupts` expires anything past its deadline, which is
 * right for a tool approval — nobody answered, deny and move on — and wrong
 * for a handoff or a delivery decision (`isOverdueOnlyInterrupt`): expiring a
 * handoff would silently un-assign work a person still owns, and expiring a
 * delivery decision would decide for them. The deadline is an SLA, so it
 * produces a visible `run.degraded` (once, by `sourceEventId`) and the
 * interrupt stays pending. Called at startup and on every delegation
 * reconcile, so the mark lands within a tick of the due time.
 */
export async function markOverdueParkedInterrupts(now: number = Date.now()): Promise<number> {
  const pending = await getDb().executionRunInterrupts.where("status").equals("pending").toArray()
  let marked = 0
  for (const interrupt of pending) {
    if (!isOverdueOnlyInterrupt(interrupt) || interrupt.expiresAt > now) continue
    const handoff = interrupt.type === "human_handoff"
    try {
      await runEventJournal.append(
        interrupt.runId,
        semanticRunEvent(
          "run.degraded",
          { reason: handoff ? "handoff_overdue" : "decision_overdue", interruptId: interrupt.id },
          {
            ts: now,
            sourceEventId: `${handoff ? "handoff" : "delivery-decision"}:${interrupt.id}:overdue`,
          }
        )
      )
      marked += 1
    } catch {
      // The run settled while the question was outstanding. Nothing to say.
    }
  }
  return marked
}
