"use client"

/**
 * Everything a session is waiting on the user for, as one list.
 *
 * Three stores hold the three kinds: tool approvals on the chat session,
 * external-agent elicitations, and the `ask_user` tool's prompt queue. The
 * overview's status rail only needed a yes/no, so it used to collapse them on
 * the spot; the summary card lists them, so the collapse now lives here and
 * the yes/no is derived from the list.
 */

import { useMemo } from "react"
import type { UIMessage } from "ai"

import { isToolPart } from "@/lib/chat/mentions/tool-output-text"
import { useAskUserStore } from "@/stores/agent/ask-user-store"
import { useExternalElicitationStore } from "@/stores/agent/external-elicitation-store"
import { useSessionMessages, useSessionPendingApprovals } from "@/stores/chat"

export type NeedsYouKind = "approval" | "question" | "elicitation"

export interface NeedsYouItem {
  kind: NeedsYouKind
  id: string
  /** What to show: the tool's display name, the question, or the agent's message. */
  label: string
  /**
   * The transcript message holding the tool call this request belongs to, or
   * null when the request names no tool call or that call is not in the loaded
   * history. Never a guess: an unrelated newer message is not this request.
   */
  messageId: string | null
}

export interface SessionNeedsYou {
  items: NeedsYouItem[]
  /**
   * Where the first item that has one was made in the transcript (see
   * {@link NeedsYouItem.messageId}). Null when no waiting request can be
   * placed — a caller then has nothing to jump to and must say so.
   */
  jumpMessageId: string | null
}

const NO_ELICITATIONS: never[] = []

export interface SessionPendingRequest {
  kind: NeedsYouKind
  id: string
  label: string
  toolCallId: string | null
}

/** Message id per tool call id, for the calls in `wanted`. Newest message wins. */
export function messagesForToolCalls(
  messages: readonly UIMessage[],
  wanted: ReadonlySet<string>
): Map<string, string> {
  const found = new Map<string, string>()
  if (wanted.size === 0) return found
  for (let index = messages.length - 1; index >= 0 && found.size < wanted.size; index -= 1) {
    const message = messages[index]
    for (const part of message.parts ?? []) {
      if (!isToolPart(part) || !("toolCallId" in part)) continue
      if (wanted.has(part.toolCallId) && !found.has(part.toolCallId)) {
        found.set(part.toolCallId, message.id)
      }
    }
  }
  return found
}

/**
 * What a session is waiting for, without placing it in the transcript. For a
 * surface that stays mounted through a turn: it does not read the messages, so
 * a streamed token re-renders nothing.
 */
export function useSessionPendingRequests(sessionId: string): SessionPendingRequest[] {
  const approvals = useSessionPendingApprovals(sessionId)
  const elicitations = useExternalElicitationStore(
    (state) => state.bySession[sessionId] ?? NO_ELICITATIONS
  )
  const activeAsk = useAskUserStore((state) => state.active)
  const queuedAsks = useAskUserStore((state) => state.queue)

  return useMemo<SessionPendingRequest[]>(() => {
    const list: SessionPendingRequest[] = []
    for (const approval of approvals) {
      // An interrupted approval was already denied; its dialog only explains why.
      if (approval.status === "interrupted") continue
      list.push({
        kind: "approval",
        id: approval.requestId,
        label: approval.title ?? approval.displayName ?? approval.toolName,
        toolCallId: approval.toolUseID || null,
      })
    }
    for (const ask of [activeAsk, ...queuedAsks]) {
      if (!ask || ask.sessionId !== sessionId) continue
      list.push({
        kind: "question",
        id: ask.id,
        label: ask.request.question,
        toolCallId: ask.toolUseId ?? null,
      })
    }
    for (const elicitation of elicitations) {
      list.push({
        kind: "elicitation",
        id: elicitation.request.id,
        label: elicitation.request.message,
        toolCallId: elicitation.request.toolCallId ?? null,
      })
    }
    return list
  }, [approvals, activeAsk, queuedAsks, elicitations, sessionId])
}

export function useSessionNeedsYou(sessionId: string): SessionNeedsYou {
  const pending = useSessionPendingRequests(sessionId)
  const messages = useSessionMessages(sessionId)

  return useMemo(() => {
    const wanted = new Set(
      pending.flatMap((request) => (request.toolCallId ? [request.toolCallId] : []))
    )
    const located = messagesForToolCalls(messages, wanted)
    const items = pending.map<NeedsYouItem>(({ kind, id, label, toolCallId }) => ({
      kind,
      id,
      label,
      messageId: toolCallId ? (located.get(toolCallId) ?? null) : null,
    }))
    return {
      items,
      jumpMessageId: items.find((item) => item.messageId !== null)?.messageId ?? null,
    }
  }, [messages, pending])
}
