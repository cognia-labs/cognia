/**
 * Coalesced thread-to-coordinator report delivery over session peer messaging.
 *
 * Batches worker-thread completion reports within a short window, enforces an
 * hourly triggered-turn cap, and downgrades excess or paused-project reports
 * to non-triggering transcript notes.
 */

import type { ChatSession, ProjectThreadDeclaredState } from "@cognia/agent-config-types"
import { loggers } from "@cognia/logging"
import { getSession, updateSession } from "@/lib/db/sessions"
import { DEFAULT_MAX_REPORT_WAKES_PER_HOUR, resolveCoordinatorConfig } from "./config"
import { getProject, isProjectRoleSessionPaused } from "./project-access"
import {
  sendSessionPeerMessage,
  type SendSessionPeerMessageInput,
} from "@/lib/chat/session-peer-messaging"

/** Coalescing window in milliseconds for batching nearby thread reports into one message. */
export const REPORT_COALESCE_MS = 5_000
/** Default rolling hourly limit on report-triggered coordinator turns. */
export const MAX_TRIGGERED_REPORTS_PER_HOUR = DEFAULT_MAX_REPORT_WAKES_PER_HOUR
export const REPORT_TTL_MS = 24 * 60 * 60 * 1000
export const REPORT_SUMMARY_MAX_CHARS = 1_500
const HOUR_MS = 60 * 60 * 1000

/** Terminal outcome reported when a worker thread turn finishes. */
export type ThreadOutcome = "completed" | "error" | "interrupted"

/** Structured report payload delivered from a worker thread to its coordinator. */
export interface ThreadReport {
  threadId: string
  coordinatorSessionId: string
  title: string
  outcome: ThreadOutcome
  summary: string
  declaredState?: ProjectThreadDeclaredState
}

/** Injectable peer-messaging, session, and timer dependencies for report delivery. */
export interface ReportDeps {
  send: (input: SendSessionPeerMessageInput) => Promise<unknown>
  getSession: (id: string) => Promise<ChatSession | undefined>
  updateSession: (id: string, patch: Partial<ChatSession>) => Promise<unknown>
  setTimer: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
  now: () => number
  /** A paused coordinator (ADR-0204) takes reports as notes, never as turns. */
  isPaused: (session: ChatSession | undefined) => boolean
  /** Rolling hourly auto-wake cap for the given coordinator session. */
  maxTriggeredPerHour?: (coordinator: ChatSession | undefined) => number
}

function defaultDeps(): ReportDeps {
  return {
    send: sendSessionPeerMessage,
    getSession,
    updateSession,
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    now: Date.now,
    isPaused: (session) => isProjectRoleSessionPaused(session),
    maxTriggeredPerHour: (coordinator) =>
      coordinator?.projectId
        ? resolveCoordinatorConfig(getProject(coordinator.projectId)).preferences
            .maxReportWakesPerHour
        : MAX_TRIGGERED_REPORTS_PER_HOUR,
  }
}

interface PendingBatch {
  reports: ThreadReport[]
  deps: ReportDeps
  timer?: unknown
}

const pending = new Map<string, PendingBatch>()
const triggeredAt = new Map<string, number[]>()

function truncate(text: string, max: number): string {
  const trimmed = text.trim()
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1)}…`
}

/** The model-facing report body. One section per thread, newest last. */
export function renderThreadReports(
  reports: readonly ThreadReport[],
  options: { throttledLimitPerHour?: number } = {}
): string {
  const sections = reports.map((report) => {
    const state = report.declaredState ? ` · declared: ${report.declaredState}` : ""
    return [
      `### Thread "${report.title}" (${report.threadId}) — ${report.outcome}${state}`,
      truncate(report.summary, REPORT_SUMMARY_MAX_CHARS) || "(no summary)",
    ].join("\n")
  })
  const lines = [
    `Thread report${reports.length > 1 ? "s" : ""} for this project:`,
    ...sections,
    "Read the full result with read_thread_report when the summary is not enough.",
  ]
  if (options.throttledLimitPerHour !== undefined) {
    lines.push(
      `Note: coordinator auto-wake limit (${options.throttledLimitPerHour}/hour) reached; delivered as a note instead of starting a new turn. Raise max_report_wakes_per_hour in project settings if you want more automatic wakes.`
    )
  }
  return lines.join("\n\n")
}

/** Queue a report; it is sent with any others that arrive in the coalescing window. */
export function reportThreadToCoordinator(
  report: ThreadReport,
  deps: ReportDeps = defaultDeps()
): void {
  const batch = pending.get(report.coordinatorSessionId)
  if (batch) {
    // A newer report from the same thread supersedes its earlier one.
    batch.reports = [...batch.reports.filter((r) => r.threadId !== report.threadId), report]
    return
  }
  const entry: PendingBatch = { reports: [report], deps }
  pending.set(report.coordinatorSessionId, entry)
  entry.timer = deps.setTimer(
    () => void flushThreadReports(report.coordinatorSessionId),
    REPORT_COALESCE_MS
  )
}

/** Send the coalesced batch for one coordinator now. */
export async function flushThreadReports(coordinatorSessionId: string): Promise<void> {
  const batch = pending.get(coordinatorSessionId)
  if (!batch) return
  pending.delete(coordinatorSessionId)
  if (batch.timer !== undefined) batch.deps.clearTimer?.(batch.timer)
  const { reports, deps } = batch
  // The batch goes out as a peer message from one of its threads. Any of them
  // is linked to the coordinator, but one deleted inside the window is not a
  // live sender and would drop the whole batch, so take the first that exists.
  const threads = await Promise.all(reports.map((report) => deps.getSession(report.threadId)))
  const sender = threads.find((thread) => thread !== undefined)
  if (!sender) return
  const now = deps.now()
  const coordinator = await deps.getSession(coordinatorSessionId)
  const paused = deps.isPaused(coordinator)
  const limit = Math.max(
    1,
    Math.trunc(deps.maxTriggeredPerHour?.(coordinator) ?? MAX_TRIGGERED_REPORTS_PER_HOUR)
  )
  const recent = (triggeredAt.get(coordinatorSessionId) ?? []).filter((at) => now - at < HOUR_MS)
  const throttled = !paused && recent.length >= limit
  const trigger = !paused && !throttled

  try {
    const receipt = await deps.send({
      senderSessionId: sender.id,
      receiverSessionId: coordinatorSessionId,
      content: renderThreadReports(reports, throttled ? { throttledLimitPerHour: limit } : {}),
      intent: trigger ? "trigger_turn" : "note",
      origin: "agent",
      ttlMs: REPORT_TTL_MS,
    })
    if (receipt && typeof receipt === "object" && "status" in receipt) {
      const status = (receipt as { status?: unknown; statusReason?: unknown }).status
      if (status === "refused" || status === "target_unavailable") {
        const reason = (receipt as { statusReason?: unknown }).statusReason
        throw new Error(typeof reason === "string" && reason.trim() ? reason : String(status))
      }
    }
  } catch (error) {
    // The PII gate refused the text, or the channel failed: keep `lastReportAt`
    // untouched and record the delivery failure on the thread row so callers
    // can inspect why the coordinator was not woken (and do not burn a wake slot).
    const errorText = String(error).slice(0, 500)
    loggers.chat.warn("project thread report was not delivered", {
      coordinatorSessionId,
      error: errorText,
    })
    await Promise.all(
      reports.map(async (report) => {
        const thread = await deps.getSession(report.threadId).catch(() => undefined)
        if (!thread?.projectThread) return
        await deps
          .updateSession(report.threadId, {
            projectThread: { ...thread.projectThread, lastReportError: errorText },
          })
          .catch(() => undefined)
      })
    )
    return
  }

  if (trigger) {
    recent.push(now)
    triggeredAt.set(coordinatorSessionId, recent)
  } else {
    triggeredAt.set(coordinatorSessionId, recent)
    if (throttled) {
      loggers.chat.info("project thread report delivered as note due to hourly wake limit", {
        coordinatorSessionId,
        limit,
        reportCount: reports.length,
      })
    }
  }

  await Promise.all(
    reports.map(async (report) => {
      const thread = await deps.getSession(report.threadId)
      if (!thread?.projectThread) return
      const { lastReportError: _cleared, ...rest } = thread.projectThread
      await deps.updateSession(report.threadId, {
        projectThread: { ...rest, lastReportAt: now },
      })
    })
  )
}

/**
 * True when a report delivery error represents a permanent policy/PII refusal
 * rather than a transient runtime or storage hiccup. Reload reconciliation
 * skips auto-retrying permanent refusals so they cannot loop indefinitely,
 * while transient failures are retried on the next boot or resume.
 */
export function isPermanentReportDeliveryError(error: unknown): boolean {
  if (!error) return false
  const text = String(error)
  return /\bpii\b|redaction|cross-workspace|not allowed|refused/i.test(text)
}

/** Flush every buffered coordinator report batch immediately (used on shutdown/reload). */
export async function flushAllPendingThreadReports(): Promise<void> {
  const coordinatorIds = [...pending.keys()]
  await Promise.all(coordinatorIds.map((id) => flushThreadReports(id)))
}

export function __resetThreadReportsForTesting(): void {
  for (const batch of pending.values()) {
    if (batch.timer !== undefined) batch.deps.clearTimer?.(batch.timer)
  }
  pending.clear()
  triggeredAt.clear()
}
