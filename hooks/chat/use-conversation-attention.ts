"use client"

/**
 * The list-wide "Needs you" / "Working" answer (ADR-0270 §4), read from the
 * stores that hold each signal: the chat slices' approvals and run status,
 * the `ask_user` queue and the external elicitation queue.
 *
 * Each read is shallow, so a streamed token re-renders nothing; the derived
 * value is recomputed only when one of those signals changes.
 */

import { useMemo } from "react"
import { useShallow } from "zustand/react/shallow"

import { useSessionRunStatusMap } from "@/hooks/chat/use-session-run-status-map"
import {
  type ConversationAttention,
  deriveConversationAttention,
} from "@/lib/chat/conversation-attention"
import { useAskUserStore } from "@/stores/agent/ask-user-store"
import { useExternalElicitationStore } from "@/stores/agent/external-elicitation-store"
import { useChatStore } from "@/stores/chat"

export function useConversationAttention(): ConversationAttention {
  const approvals = useChatStore(
    useShallow((s) => {
      const ids: string[] = []
      for (const [id, slice] of Object.entries(s.sessions ?? {})) {
        // An interrupted approval was already denied; nothing waits on it.
        if (slice?.pendingApprovals?.some((approval) => approval.status !== "interrupted")) {
          ids.push(id)
        }
      }
      return ids
    })
  )
  const questions = useAskUserStore(
    useShallow((s) => {
      const ids: string[] = []
      for (const ask of [s.active, ...s.queue]) {
        if (ask?.sessionId && !ids.includes(ask.sessionId)) ids.push(ask.sessionId)
      }
      return ids
    })
  )
  const elicitations = useExternalElicitationStore(
    useShallow((s) => Object.keys(s.bySession).filter((id) => s.bySession[id]?.length))
  )
  const runStatus = useSessionRunStatusMap()

  return useMemo(
    () => deriveConversationAttention({ approvals, questions, elicitations, runStatus }),
    [approvals, questions, elicitations, runStatus]
  )
}
