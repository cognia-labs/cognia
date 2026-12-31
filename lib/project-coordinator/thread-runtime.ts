/**
 * Background execution lifecycle manager for project coordinator worker threads.
 *
 * Acquires chat-store background holds so headless threads stream events and
 * surface approvals, submits staged briefs through standard chat send gates,
 * and handles thread start, stop, resume, and resolution transitions.
 */

import type { ChatSession } from "@cognia/agent-config-types"
import { automatedTurnProducerOf } from "@cognia/agent-config-types/automated-turn"
import type { ChatStatus } from "@cognia/plugin-contract/stores/chat/chat-store"
import { listMessages } from "@/lib/db/messages"
import { getSession, listSessionBranches, updateSession } from "@/lib/db/sessions"
import {
  consumeStagedPrompt,
  interruptAttachedSession,
  markAttachedSessionRunning,
} from "@/lib/chat/attached-session"
import { cancelQueuedChatTurn } from "@/lib/execution/chat-lease"
import {
  admitThreadCreation,
  admitThreadStart,
  startOfLocalDay,
  type ThreadAdmission,
  type ThreadRefusal,
} from "./admission"
import { resolveCoordinatorConfig } from "./config"
import { getProjectCoordinatorHostAdapter } from "./host-adapter"
import { projectAccess, type ProjectAccess } from "./project-access"
import {
  flushThreadReports,
  isPermanentReportDeliveryError,
  reportThreadToCoordinator,
  type ThreadReport,
} from "./report"

/** Background-hold owner identifier registered in the chat store for project threads. */
export const THREAD_HOLDER_ID = "project-thread"

/** Injectable session, messaging, and host-adapter dependencies for thread runtime operations. */
export interface ThreadRuntimeDeps extends Pick<ProjectAccess, "getProject"> {
  getSession: (id: string) => Promise<ChatSession | undefined>
  updateSession: (id: string, patch: Partial<ChatSession>) => Promise<unknown>
  listThreads: (coordinatorSessionId: string) => Promise<ChatSession[]>
  /** Like {@link listThreads}, archived ones included: the daily limit counts what was created. */
  listCreatedThreads: (coordinatorSessionId: string) => Promise<ChatSession[]>
  markRunning: (threadId: string) => Promise<void>
  interrupt: (threadId: string, ownerSessionId: string) => Promise<void>
  consumeStagedPrompt: (
    threadId: string,
    mode: NonNullable<ChatSession["spawnedTask"]>["mode"]
  ) => Promise<void>
  /**
   * Submit coordinator-written text into a session. Null when no chat runtime
   * is mounted; otherwise settles true once the text reached the transcript
   * and false when the send refused it first.
   */
  send: (sessionId: string, text: string) => Promise<boolean> | null
  /** Whether the thread's transcript already holds this brief as the coordinator's message. */
  transcriptHasBrief: (thread: ChatSession, brief: string) => Promise<boolean>
  stopTurn: (sessionId: string) => Promise<boolean>
  cancelQueued: (sessionId: string) => boolean
  hold: (sessionId: string) => void
  release: (sessionId: string) => void
  statusOf: (sessionId: string) => ChatStatus
  reportUndelivered?: (report: ThreadReport) => void
  flushReports?: (coordinatorSessionId: string) => Promise<void>
  now: () => number
}

/**
 * Send coordinator-written text into a session: routing, a PR nudge, a staged
 * brief. Marked as an automation's turn, so it is never read as the person's
 * own instruction (ADR-0239). Settles with whether the chat admitted it (see
 * {@link ThreadRuntimeDeps.send}).
 */
export function sendCoordinatorMessage(sessionId: string, text: string): Promise<boolean> | null {
  return getProjectCoordinatorHostAdapter().submitMessage(sessionId, text)
}

export function defaultThreadRuntimeDeps(): ThreadRuntimeDeps {
  return {
    getProject: projectAccess.getProject,
    getSession,
    updateSession,
    listThreads: listProjectThreads,
    listCreatedThreads: async (coordinatorSessionId) =>
      (await listSessionBranches(coordinatorSessionId)).filter(wasThreadOf(coordinatorSessionId)),
    markRunning: (threadId) => markAttachedSessionRunning(threadId),
    interrupt: (threadId, owner) => interruptAttachedSession(threadId, owner),
    consumeStagedPrompt: (threadId, mode) => consumeStagedPrompt(threadId, mode),
    send: sendCoordinatorMessage,
    transcriptHasBrief,
    stopTurn: (sessionId) => getProjectCoordinatorHostAdapter().stopTurn(sessionId),
    cancelQueued: cancelQueuedChatTurn,
    hold: (sessionId) =>
      getProjectCoordinatorHostAdapter().holdSession(sessionId, THREAD_HOLDER_ID),
    release: releaseThreadHold,
    statusOf: (sessionId) => getProjectCoordinatorHostAdapter().statusOf(sessionId),
    reportUndelivered: (report) => reportThreadToCoordinator(report),
    flushReports: (coordinatorSessionId) => flushThreadReports(coordinatorSessionId),
    now: Date.now,
  }
}

/**
 * Nothing but its brief is sent to a thread before its first start, so the
 * brief is told by its text and its writer. Older rows are a fork's history.
 */
async function transcriptHasBrief(thread: ChatSession, brief: string): Promise<boolean> {
  return (await listMessages(thread.id)).some((message) => {
    const metadata = message.metadata as { createdAt?: number } | undefined
    return (
      message.role === "user" &&
      automatedTurnProducerOf(metadata) === "project-coordinator" &&
      (metadata?.createdAt ?? thread.createdAt) >= thread.createdAt &&
      message.parts
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("")
        .trim() === brief.trim()
    )
  })
}

type ThreadSession = ChatSession & { projectThread: NonNullable<ChatSession["projectThread"]> }

function isThread(session: ChatSession): session is ThreadSession {
  return session.projectRole === "thread" && Boolean(session.projectThread)
}

function wasThreadOf(coordinatorSessionId: string) {
  return (session: ChatSession): boolean =>
    session.projectRole === "thread" &&
    session.projectThread?.coordinatorSessionId === coordinatorSessionId
}

export function isThreadOf(coordinatorSessionId: string) {
  const created = wasThreadOf(coordinatorSessionId)
  return (session: ChatSession): boolean =>
    created(session) && session.archivedAt === undefined && session.importTombstonedAt === undefined
}

/** A coordinator's threads (not archived), newest first — one indexed read. */
export async function listProjectThreads(coordinatorSessionId: string): Promise<ChatSession[]> {
  return (await listSessionBranches(coordinatorSessionId)).filter(isThreadOf(coordinatorSessionId))
}

/** Threads admitted to start whose turn is not visible yet: each holds its place. */
const starting = new Set<string>()

/** Threads of a coordinator with a turn in flight, about to have one, or waiting on a person. */
export async function countActiveThreads(
  coordinatorSessionId: string,
  deps: Pick<ThreadRuntimeDeps, "listThreads" | "statusOf"> = defaultThreadRuntimeDeps()
): Promise<number> {
  return (await deps.listThreads(coordinatorSessionId)).filter((thread) => isActive(thread, deps))
    .length
}

function isActive(thread: ChatSession, deps: Pick<ThreadRuntimeDeps, "statusOf">): boolean {
  return deps.statusOf(thread.id) !== "idle" || starting.has(thread.id) || awaitsRuntime(thread)
}

/** Started, with its brief waiting for the chat runtime to be mounted. */
function awaitsRuntime(thread: ChatSession): boolean {
  return thread.attachedChild?.status === "running" && Boolean(thread.spawnedTask?.pendingPrompt)
}

/** How many threads the coordinator created since local midnight, archived since or not. */
export async function countThreadsCreatedToday(
  coordinatorSessionId: string,
  deps: Pick<ThreadRuntimeDeps, "listCreatedThreads" | "now"> = defaultThreadRuntimeDeps()
): Promise<number> {
  const since = startOfLocalDay(deps.now())
  const threads = await deps.listCreatedThreads(coordinatorSessionId)
  return threads.filter((thread) => thread.createdAt >= since).length
}

/** Hard-limit check before creating a thread (paused, disabled, daily cap). */
export async function checkThreadCreation(
  projectId: string,
  coordinatorSessionId: string,
  deps: ThreadRuntimeDeps = defaultThreadRuntimeDeps()
): Promise<{ kind: "allow" } | { kind: "refuse"; reason: ThreadRefusal }> {
  const config = resolveCoordinatorConfig(deps.getProject(projectId))
  return admitThreadCreation({
    config,
    createdToday: await countThreadsCreatedToday(coordinatorSessionId, deps),
  })
}

export type StartThreadResult =
  | { kind: "started" }
  | { kind: "pending-runtime" }
  | Exclude<ThreadAdmission, { kind: "start" }>
  | { kind: "not-startable"; reason: "missing" | "not-thread" | "already-started" }
  | { kind: "not-delivered" }
  /** Someone stopped the thread before the start was through. */
  | { kind: "stopped" }

/**
 * Its brief was never admitted: still staged, or stopped before anyone started
 * it. Everything sent to it goes through {@link startThread} first.
 */
function awaitsFirstStart(thread: ChatSession): boolean {
  const status = thread.attachedChild?.status
  return (
    Boolean(thread.spawnedTask?.pendingPrompt) && (status === "staged" || status === "interrupted")
  )
}

/** Text on its way into a thread. A stop meanwhile is a stop of this too. */
interface Submission {
  stopped: boolean
}

const submissions = new Map<string, Set<Submission>>()

/** Run one submission under a record that {@link stopThread} can reach. */
async function withSubmission<T>(
  threadId: string,
  run: (submission: Submission) => Promise<T>
): Promise<T> {
  const submission: Submission = { stopped: false }
  const open = submissions.get(threadId) ?? new Set()
  submissions.set(threadId, open.add(submission))
  try {
    return await run(submission)
  } finally {
    open.delete(submission)
    if (open.size === 0) submissions.delete(threadId)
  }
}

/** Threads whose staged brief is being submitted right now (Start or resume). */
const delivering = new Set<string>()

function claimDelivery(threadId: string): boolean {
  if (delivering.has(threadId)) return false
  delivering.add(threadId)
  return true
}

/**
 * Admit and start a staged thread. `pending-runtime` means the chat runtime is
 * not mounted yet (app bootstrap): the thread is recorded as started and its
 * brief is delivered by {@link resumeProjectThreads} once it is. When the
 * chat refuses the brief after admission — the project paused in between
 * (`refuse`/`paused`) or any other send-time refusal (`not-delivered`) — the
 * thread stays staged with its brief, so a later Start delivers it.
 */
export async function startThread(
  threadId: string,
  requestedBy: "coordinator" | "user",
  deps: ThreadRuntimeDeps = defaultThreadRuntimeDeps()
): Promise<StartThreadResult> {
  const thread = await deps.getSession(threadId)
  if (!thread) return { kind: "not-startable", reason: "missing" }
  if (!isThread(thread) || !thread.projectId) {
    return { kind: "not-startable", reason: "not-thread" }
  }
  if (!awaitsFirstStart(thread) || !claimDelivery(threadId)) {
    return { kind: "not-startable", reason: "already-started" }
  }
  const { projectId, projectThread } = thread
  try {
    return await withSubmission(threadId, async (submission): Promise<StartThreadResult> => {
      const threads = await deps.listThreads(projectThread.coordinatorSessionId)
      // No await between the count and the place this start takes: two starts
      // that each counted before the other showed would both pass the limit.
      const admission = admitThreadStart({
        config: resolveCoordinatorConfig(deps.getProject(projectId)),
        running: threads.filter((other) => isActive(other, deps)).length,
        requestedBy,
      })
      if (admission.kind !== "start") return admission
      starting.add(threadId)
      // Recorded as started only once the brief is the transcript's (or, with
      // no runtime yet, as started-but-undelivered for resume to deliver).
      switch (await deliverStagedPrompt(thread, deps, submission, true)) {
        case "delivered":
          return { kind: "started" }
        case "already-delivered":
          return { kind: "not-startable", reason: "already-started" }
        case "stopped":
          return { kind: "stopped" }
        case "no-runtime":
          await deps.markRunning(threadId)
          if (!submission.stopped) return { kind: "pending-runtime" }
          await deps.interrupt(threadId, projectThread.coordinatorSessionId)
          return { kind: "stopped" }
        case "refused":
          return resolveCoordinatorConfig(deps.getProject(projectId)).paused
            ? { kind: "refuse", reason: "paused" }
            : { kind: "not-delivered" }
      }
    })
  } finally {
    starting.delete(threadId)
    delivering.delete(threadId)
  }
}

/**
 * Drop the hold a refused send took, unless a turn of the thread is live and
 * still needs it (its approvals must keep waiting for a person).
 */
function releaseUnlessLive(threadId: string, deps: ThreadRuntimeDeps): void {
  const status = deps.statusOf(threadId)
  if (status !== "streaming" && status !== "awaiting_approval") deps.release(threadId)
}

type Submitted = "admitted" | "no-runtime" | "refused" | "stopped"

/**
 * Submit coordinator text into a thread and, once the chat took it, record that
 * the thread runs. A stop that came before that was through wins: a turn the
 * chat started all the same is stopped too, and the thread stays interrupted.
 */
async function submit(
  thread: ThreadSession,
  text: string,
  deps: ThreadRuntimeDeps,
  submission: Submission,
  options: { markRunning: boolean; onTaken?: () => void }
): Promise<Submitted> {
  if (submission.stopped) return "stopped"
  deps.hold(thread.id)
  const admission = deps.send(thread.id, text)
  if (!admission) {
    releaseUnlessLive(thread.id, deps)
    return "no-runtime"
  }
  if (!(await admission)) {
    releaseUnlessLive(thread.id, deps)
    return submission.stopped ? "stopped" : "refused"
  }
  options.onTaken?.()
  try {
    if (options.markRunning && !submission.stopped) await deps.markRunning(thread.id)
  } finally {
    if (submission.stopped) await endThreadTurn(thread, deps)
  }
  return submission.stopped ? "stopped" : "admitted"
}

/** Briefs the chat took whose thread row still names them as staged. */
const unretired = new Set<string>()

/**
 * Submit a thread's staged brief and retire it once the chat admitted it; a
 * refusal leaves the brief staged. A brief that is in the transcript already
 * (retiring it failed the last time) is retired, never sent again.
 */
async function deliverStagedPrompt(
  thread: ThreadSession,
  deps: ThreadRuntimeDeps,
  submission: Submission,
  markRunning: boolean
): Promise<"delivered" | "already-delivered" | Exclude<Submitted, "admitted">> {
  const prompt = thread.spawnedTask?.pendingPrompt
  if (!prompt) return "refused"
  const retire = async () => {
    unretired.add(thread.id)
    await deps.consumeStagedPrompt(thread.id, thread.spawnedTask?.mode ?? "aside")
    unretired.delete(thread.id)
  }
  if (unretired.has(thread.id) || (await deps.transcriptHasBrief(thread, prompt))) {
    await retire()
    return "already-delivered"
  }
  let taken = false
  try {
    const outcome = await submit(thread, prompt, deps, submission, {
      markRunning,
      onTaken: () => (taken = true),
    })
    return outcome === "admitted" ? "delivered" : outcome
  } finally {
    // The transcript owns the brief now, whatever recording the start did.
    if (taken) await retire()
  }
}

/** What became of a follow-up: sent, or why the thread could not take it. */
export type ThreadMessageResult = { kind: "sent" } | Exclude<StartThreadResult, { kind: "started" }>

/**
 * Deliver a follow-up into a thread (coordinator routing, a PR nudge). Holds
 * it so the resulting turn runs — and can ask for approval — with no surface
 * open; a finished thread becomes running again. A thread nobody started yet
 * is started first, through the same admission a coordinator's Start passes;
 * when that does not start it, the text is not sent.
 */
export async function messageThread(
  threadId: string,
  text: string,
  deps: ThreadRuntimeDeps = defaultThreadRuntimeDeps()
): Promise<ThreadMessageResult> {
  const thread = await deps.getSession(threadId)
  if (!thread) return { kind: "not-startable", reason: "missing" }
  if (!isThread(thread) || !thread.projectId) {
    return { kind: "not-startable", reason: "not-thread" }
  }
  if (resolveCoordinatorConfig(deps.getProject(thread.projectId)).paused) {
    return { kind: "refuse", reason: "paused" }
  }
  if (awaitsFirstStart(thread)) {
    const start = await startThread(threadId, "coordinator", deps)
    if (start.kind !== "started") return start
  }
  const outcome = await withSubmission(threadId, (submission) =>
    submit(thread, text, deps, submission, {
      markRunning: thread.attachedChild?.status !== "running",
    })
  )
  if (outcome === "stopped") return { kind: "stopped" }
  if (outcome !== "admitted") return { kind: "not-delivered" }
  if (thread.projectThread.resolvedAt) await reopenThread(threadId, deps)
  return { kind: "sent" }
}

/** {@link messageThread} for a caller that only needs to know whether it arrived. */
export async function sendToThread(
  threadId: string,
  text: string,
  deps: ThreadRuntimeDeps = defaultThreadRuntimeDeps()
): Promise<boolean> {
  return (await messageThread(threadId, text, deps)).kind === "sent"
}

const stopping = new Set<string>()

/**
 * True while {@link stopThread} is tearing a thread down — the turn-end that
 * the stop itself causes is not a result to report.
 */
export function isThreadStopping(threadId: string): boolean {
  return stopping.has(threadId)
}

/** Stop a thread's turn (or withdraw a queued one) and mark it interrupted. */
export async function stopThread(
  threadId: string,
  deps: ThreadRuntimeDeps = defaultThreadRuntimeDeps()
): Promise<void> {
  for (const submission of submissions.get(threadId) ?? []) submission.stopped = true
  const thread = await deps.getSession(threadId)
  if (!thread || !isThread(thread)) return
  await endThreadTurn(thread, deps)
}

async function endThreadTurn(thread: ThreadSession, deps: ThreadRuntimeDeps): Promise<void> {
  const threadId = thread.id
  stopping.add(threadId)
  try {
    deps.cancelQueued(threadId)
    // A failed stop still marks the thread interrupted and drops the hold:
    // releasing the hold drops the slice, which ends the turn anyway, and a
    // hold kept here would pin the thread in the background for good.
    try {
      if (deps.statusOf(threadId) !== "idle") await deps.stopTurn(threadId)
    } finally {
      try {
        await deps.interrupt(threadId, thread.projectThread.coordinatorSessionId)
      } finally {
        deps.release(threadId)
      }
    }
  } finally {
    stopping.delete(threadId)
  }
}

/**
 * Mark a thread resolved (done from the coordinator's point of view). Its
 * branch, worktree and transcript are untouched; a new message reopens it.
 */
export async function resolveThread(
  threadId: string,
  by: NonNullable<ChatSession["projectThread"]>["resolvedBy"],
  deps: ThreadRuntimeDeps = defaultThreadRuntimeDeps()
): Promise<boolean> {
  const thread = await deps.getSession(threadId)
  if (thread?.projectRole !== "thread" || !thread.projectThread) return false
  await deps.updateSession(threadId, {
    projectThread: { ...thread.projectThread, resolvedAt: deps.now(), resolvedBy: by },
  })
  deps.release(threadId)
  return true
}

/** Clear a resolution — a resolved thread the user or coordinator picks back up. */
export async function reopenThread(
  threadId: string,
  deps: ThreadRuntimeDeps = defaultThreadRuntimeDeps()
): Promise<void> {
  const thread = await deps.getSession(threadId)
  if (!thread?.projectThread?.resolvedAt) return
  const { resolvedAt: _resolvedAt, resolvedBy: _resolvedBy, ...rest } = thread.projectThread
  await deps.updateSession(threadId, { projectThread: rest })
}

/**
 * A thread's turn ended: drop the hold unless the thread still needs its
 * slice (an ask waiting for a person keeps it; the store enforces that).
 */
export function releaseThreadHold(threadId: string): void {
  getProjectCoordinatorHostAdapter().releaseSessionHold(threadId, THREAD_HOLDER_ID)
}

/**
 * Reconcile after a reload (and on resuming a paused project):
 * 1. Deliver every brief that was started but never reached the transcript;
 * 2. Mark threads whose turn genuinely died with the previous process as interrupted;
 * 3. Re-queue completion/error reports whose 5-second coalesce timer was lost
 *    to a reload or crash before delivery (`lastCompletedTurnAt > lastReportAt`
 *    with no permanent delivery error recorded).
 */
export async function resumeProjectThreads(
  coordinatorSessionId: string,
  deps: ThreadRuntimeDeps = defaultThreadRuntimeDeps()
): Promise<void> {
  const threads = (await deps.listThreads(coordinatorSessionId)).filter(isThread)
  let recoveredReports = 0
  for (const thread of threads) {
    if (thread.attachedChild?.status === "running") {
      if (thread.spawnedTask?.pendingPrompt) {
        if (
          thread.projectId &&
          resolveCoordinatorConfig(deps.getProject(thread.projectId)).paused
        ) {
          continue
        }
        if (!claimDelivery(thread.id)) continue
        try {
          const outcome = await withSubmission(thread.id, (submission) =>
            deliverStagedPrompt(thread, deps, submission, false)
          )
          // Its turn ran, or died, with the process that delivered it.
          if (outcome === "already-delivered" && deps.statusOf(thread.id) === "idle") {
            await deps.interrupt(thread.id, coordinatorSessionId)
          }
        } finally {
          delivering.delete(thread.id)
        }
      } else if (deps.statusOf(thread.id) === "idle") {
        await deps.interrupt(thread.id, coordinatorSessionId)
      }
      continue
    }

    const pt = thread.projectThread
    if (
      pt.resolvedAt === undefined &&
      pt.lastCompletedTurnAt !== undefined &&
      pt.lastCompletedTurnAt > (pt.lastReportAt ?? 0) &&
      !isPermanentReportDeliveryError(pt.lastReportError) &&
      deps.statusOf(thread.id) === "idle" &&
      deps.reportUndelivered
    ) {
      const outcome = pt.lastCompletedTurnOutcome ?? "completed"
      const summary =
        outcome === "error"
          ? (pt.lastCompletedTurnError ?? "")
          : (thread.attachedChild?.result?.summary ?? "")
      deps.reportUndelivered({
        threadId: thread.id,
        coordinatorSessionId,
        title: thread.title,
        outcome,
        summary,
        ...(pt.declaredState ? { declaredState: pt.declaredState } : {}),
      })
      recoveredReports += 1
    }
  }
  if (recoveredReports > 0) {
    await deps.flushReports?.(coordinatorSessionId)
  }
}
