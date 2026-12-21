/**
 * Session observer that detects settled worker thread turns and reports results.
 *
 * Watches live session slices through {@link getProjectCoordinatorHostAdapter}
 * for in-flight-to-settled transitions, forwards completion or error summaries
 * to the coordinator, and releases background holds.
 */

import type { ChatSession } from "@cognia/agent-config-types"
import type { UIMessage } from "ai"
import type { ChatStatus } from "@cognia/plugin-contract/stores/chat/chat-store"
import { chatTurnOutcomeOf, lastUserMessage } from "@/lib/chat/continuation"
import { extractAssistantText } from "@/lib/chat/message-text"
import { turnAdmissionMetaOf } from "@/lib/chat/turn-admission"
import { getProjectCoordinatorHostAdapter, type ThreadSliceView } from "./host-adapter"
import { reportThreadToCoordinator, type ThreadOutcome, type ThreadReport } from "./report"
import { isThreadStopping, releaseThreadHold } from "./thread-runtime"

/** Event emitted when a monitored project thread finishes an in-flight turn. */
export interface ThreadTurnSettled {
  thread: ChatSession
  outcome: ThreadOutcome
  summary: string
}

type SliceView = ThreadSliceView

function isInFlight(status: ChatStatus | undefined): boolean {
  return status === "streaming" || status === "awaiting_approval"
}

function lastAssistantText(messages: readonly UIMessage[]): string {
  const last = [...messages].reverse().find((message) => message.role === "assistant")
  return extractAssistantText(last).trim()
}

/** Pure: the settled turns implied by one store transition. */
export function settledThreadTurns(
  previous: Readonly<Record<string, SliceView>>,
  next: Readonly<Record<string, SliceView>>,
  threadOf: (sessionId: string) => ChatSession | undefined
): ThreadTurnSettled[] {
  const settled: ThreadTurnSettled[] = []
  for (const [sessionId, slice] of Object.entries(next)) {
    if (!isInFlight(previous[sessionId]?.status) || isInFlight(slice.status)) continue
    const thread = threadOf(sessionId)
    if (!thread) continue
    const lastUser = lastUserMessage(slice.messages)
    const turnOutcome = chatTurnOutcomeOf(lastUser?.metadata)?.state
    const admission = turnAdmissionMetaOf(lastUser?.metadata)
    const admissionDetail = admission && admission.state !== "queued" ? admission.detail : undefined
    if (
      slice.status === "error" ||
      turnOutcome === "failed" ||
      admission?.state === "failed" ||
      admission?.state === "outcome_unknown" ||
      slice.errorDiagnostic != null
    ) {
      settled.push({
        thread,
        outcome: "error",
        summary: slice.errorMessage ?? slice.errorDiagnostic?.message ?? admissionDetail ?? "",
      })
    } else if (turnOutcome === "interrupted") {
      settled.push({
        thread,
        outcome: "interrupted",
        summary: lastAssistantText(slice.messages),
      })
    } else {
      settled.push({ thread, outcome: "completed", summary: lastAssistantText(slice.messages) })
    }
  }
  return settled
}

/** Convert a settled thread turn event into a coordinator {@link ThreadReport}, if linked. */
export function toThreadReport(event: ThreadTurnSettled): ThreadReport | undefined {
  const coordinatorSessionId = event.thread.projectThread?.coordinatorSessionId
  if (!coordinatorSessionId) return undefined
  return {
    threadId: event.thread.id,
    coordinatorSessionId,
    title: event.thread.title,
    outcome: event.outcome,
    summary: event.summary,
    ...(event.thread.projectThread?.declaredState
      ? { declaredState: event.thread.projectThread.declaredState }
      : {}),
  }
}

/** Injectable report, hold-release, and subscription callbacks for the project thread watcher. */
export interface ThreadWatcherDeps {
  report: (report: ThreadReport) => void
  release: (threadId: string) => void
  isStopping: (threadId: string) => boolean
  subscribe?: (
    listener: (
      next: Readonly<Record<string, ThreadSliceView>>,
      previous: Readonly<Record<string, ThreadSliceView>>
    ) => void
  ) => () => void
  onSettled?: (event: ThreadTurnSettled) => void
}

const defaultDeps: ThreadWatcherDeps = {
  report: (report) => reportThreadToCoordinator(report),
  release: (threadId) => releaseThreadHold(threadId),
  isStopping: isThreadStopping,
}

/**
 * Start watching. `threadOf` answers from the caller's live view of the
 * workspace's threads. Returns the unsubscribe.
 */
export function watchProjectThreadTurns(
  threadOf: (sessionId: string) => ChatSession | undefined,
  deps: ThreadWatcherDeps = defaultDeps
): () => void {
  const subscribe =
    deps.subscribe ?? ((listener) => getProjectCoordinatorHostAdapter().subscribeSessions(listener))
  return subscribe((next, previous) => {
    for (const event of settledThreadTurns(previous, next, threadOf)) {
      deps.onSettled?.(event)
      if (deps.isStopping(event.thread.id)) continue
      const report = toThreadReport(event)
      if (report) deps.report(report)
      deps.release(event.thread.id)
    }
  })
}
