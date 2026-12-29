/**
 * Promotes a standalone workspace conversation into a coordinated project.
 *
 * Re-parents the existing conversation as the first completed project thread
 * without copying its transcript, enables coordination, and seeds the
 * coordinator session with a PII-checked handoff summary.
 */

import type { UIMessage } from "ai"
import type { ChatSession } from "@cognia/agent-config-types"
import type { ChatStatus } from "@cognia/plugin-contract/stores/chat/chat-store"
import { hasNoLeakingPii } from "@cognia/redact"
import { buildHandoffContext, openPlanForHandoff } from "@/lib/chat/handoff-context"
import { extractAssistantText } from "@/lib/chat/message-text"
import { listMessages } from "@/lib/db/messages"
import {
  preparePersonalHistory,
  preparePersonalDerivedHistory,
} from "@/lib/execution/personal-visibility"
import { getSession, updateSession } from "@/lib/db/sessions"
import { getProjectCoordinatorHostAdapter } from "./host-adapter"
import { enableProjectCoordination } from "./user-actions"
import { continueAsProjectRefusal, type ContinueAsProjectRefusal } from "./continue-eligibility"

/** The coordinator is told where things stand, not handed the whole history. */
export const CONTINUE_CONTEXT_MAX_CHARS = 12_000
export const CONTINUE_RESULT_MAX_CHARS = 1_500

/** Outcome returned when attempting to promote a conversation into a coordinated project. */
export type ContinueAsProjectResult =
  | { kind: "continued"; coordinator: ChatSession; thread: ChatSession; seeded: boolean }
  | { kind: "refused"; reason: ContinueAsProjectRefusal }

/** Injectable session, messaging, and PII-gate dependencies for continuing as a project. */
export interface ContinueAsProjectDeps {
  getSession: (id: string) => Promise<ChatSession | undefined>
  updateSession: (id: string, patch: Partial<ChatSession>) => Promise<unknown>
  listMessages: (sessionId: string) => Promise<UIMessage[]>
  statusOf: (sessionId: string) => ChatStatus
  enable: (projectId: string, coordinatorTitle: string) => Promise<ChatSession>
  send: (sessionId: string, text: string) => boolean
  gate: (text: string) => boolean
  now: () => number
}

function defaultDeps(): ContinueAsProjectDeps {
  return {
    getSession,
    updateSession,
    listMessages,
    statusOf: (sessionId) => getProjectCoordinatorHostAdapter().statusOf(sessionId),
    enable: (projectId, title) => enableProjectCoordination(projectId, title),
    // A coordinator seed, never the person's own instruction (ADR-0239).
    send: (sessionId, text) => getProjectCoordinatorHostAdapter().sendMessage(sessionId, text),
    gate: hasNoLeakingPii,
    now: Date.now,
  }
}

function truncate(text: string, max: number): string {
  const trimmed = text.trim()
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1)}…`
}

/** The coordinator's first message. The context is left out when it would trip the PII gate. */
export function renderContinueSeed(input: {
  title: string
  threadId: string
  context: string | null
}): string {
  return [
    `Continue the conversation "${input.title}" as this project.`,
    `It is now thread ${input.threadId} of the project, marked completed. read_thread_report reads its latest result, and message_thread continues it.`,
    "Review where the work stands, then propose threads for what remains with propose_threads.",
    input.context
      ? `Context from that conversation:\n\n${input.context}`
      : "Its content is not included here because it contains personal details or secrets; read it with read_thread_report.",
  ].join("\n\n")
}

export async function continueAsProject(
  input: { sessionId: string; coordinatorTitle: string },
  deps: ContinueAsProjectDeps = defaultDeps()
): Promise<ContinueAsProjectResult> {
  const session = await deps.getSession(input.sessionId)
  const refusal = continueAsProjectRefusal(session, deps.statusOf(input.sessionId))
  if (refusal || !session?.projectId) return { kind: "refused", reason: refusal ?? "missing" }

  const coordinator = await deps.enable(session.projectId, input.coordinatorTitle)
  const messages = await deps.listMessages(session.id)
  const lastAssistant = [...messages].reverse().find((message) => message.role === "assistant")
  const now = deps.now()
  const title = session.title?.trim() || session.id
  // The result feeds the coordinator's status digest on every turn, so it is
  // only recorded when the send path's PII gate would let it through.
  const result = lastAssistant
    ? truncate(extractAssistantText(lastAssistant), CONTINUE_RESULT_MAX_CHARS)
    : ""

  const patch: Partial<ChatSession> = {
    projectRole: "thread",
    parentSessionId: coordinator.id,
    projectThread: {
      coordinatorSessionId: coordinator.id,
      brief: title,
      proposedBy: "user",
    },
    attachedChild: {
      parentSessionId: coordinator.id,
      lifecycleOwnerSessionId: coordinator.id,
      context: { mode: "none" },
      workspace: "independent",
      status: "completed",
      createdAt: now,
      updatedAt: now,
      ...(lastAssistant && result && deps.gate(result)
        ? { result: { summary: result, messageId: lastAssistant.id, completedAt: now } }
        : {}),
    },
  }
  await deps.updateSession(session.id, patch)

  // The staged coordinator seed has no admitted reader yet. Canonical source
  // messages stay in the original thread; only the filtered projection enters
  // the new model's first prompt.
  const history = await preparePersonalHistory(
    undefined,
    messages.map((message) => ({ ...message, sessionId: session.id }))
  )
  const label = await preparePersonalDerivedHistory(
    undefined,
    [{ id: `continue-title:${session.id}`, text: title }],
    { sessionId: session.id }
  )
  const visibleTitle = label.messages[0].text
  const plan = history.withheldMessageIds.length ? undefined : await openPlanForHandoff(session.id)
  const context = buildHandoffContext(history.messages, {
    maxChars: CONTINUE_CONTEXT_MAX_CHARS,
    ...(plan ? { plan } : {}),
  }).text
  // Most to least: with the context, without it, and without the title — the
  // send path refuses a prompt carrying an email, key or token outright.
  const seed =
    [
      renderContinueSeed({ title: visibleTitle, threadId: session.id, context: context || null }),
      renderContinueSeed({ title: visibleTitle, threadId: session.id, context: null }),
    ].find((text) => deps.gate(text)) ??
    renderContinueSeed({ title: session.id, threadId: session.id, context: null })
  return {
    kind: "continued",
    coordinator,
    thread: { ...session, ...patch },
    seeded: deps.send(coordinator.id, seed),
  }
}
