"use client"

/**
 * The list-wide "Needs you" / "Working" answer (ADR-0270 §4), read from the
 * stores that hold each signal: the chat slices' approvals, run status and
 * error start, the `ask_user` queue, the external elicitation queue, and the
 * person's own attention state (`sessionState`: snoozes, handled errors).
 *
 * Each in-memory read is shallow, so a streamed token re-renders nothing. The
 * `sessionState` read asks only for the conversations a signal names, by
 * primary key, never the whole table; and a timer re-judges the band when the
 * earliest snooze ends.
 */

import { useEffect, useMemo, useState } from "react"
import { useShallow } from "zustand/react/shallow"

import { useClientLiveQuery } from "@/hooks/data/use-client-live-query"
import { useSessionRunStatusMap } from "@/hooks/chat/use-session-run-status-map"
import {
  type ConversationAttention,
  type ConversationAttentionState,
  conversationAttentionCandidates,
  deriveConversationAttention,
} from "@/lib/chat/conversation-attention"
import { getSessionStates, type SessionStateRow } from "@/lib/db/session-state"
import { useAskUserStore } from "@/stores/agent/ask-user-store"
import { useExternalElicitationStore } from "@/stores/agent/external-elicitation-store"
import { useChatStore } from "@/stores/chat"

const NO_STATES: ReadonlyArray<SessionStateRow | undefined> = []
/** `setTimeout` holds a signed 32-bit delay; a longer snooze re-arms on wake. */
const MAX_TIMER_MS = 2 ** 31 - 1

// Reading the wall clock is impure, so it lives outside the hook body.
function readClock(): number {
  return Date.now()
}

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
  const errorAtRecord = useChatStore(
    useShallow((s) => {
      const out: Record<string, number> = {}
      for (const [id, slice] of Object.entries(s.sessions ?? {})) {
        if (slice?.status === "error") out[id] = slice.errorAt ?? 0
      }
      return out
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

  const candidates = useMemo(
    () => conversationAttentionCandidates({ approvals, questions, elicitations, runStatus }),
    [approvals, questions, elicitations, runStatus]
  )
  const candidateKey = candidates.join("\n")
  const rows =
    useClientLiveQuery(() => getSessionStates(candidates), [candidateKey], NO_STATES) ?? NO_STATES
  const states = useMemo(() => {
    const map = new Map<string, ConversationAttentionState>()
    for (const row of rows) if (row) map.set(row.sessionId, row)
    return map
  }, [rows])
  const errorAt = useMemo(() => new Map(Object.entries(errorAtRecord)), [errorAtRecord])

  // The clock snoozes are judged by. It only moves when a snooze ends: a stale
  // reading can only keep a snooze that already ended, and the timer below
  // (due at once, then) corrects it on the next tick.
  const [now, setNow] = useState(readClock)
  const attention = useMemo(
    () =>
      deriveConversationAttention({
        approvals,
        questions,
        elicitations,
        runStatus,
        errorAt,
        states,
        now,
      }),
    [approvals, questions, elicitations, runStatus, errorAt, states, now]
  )
  const wakeAt = attention.wakeAt
  useEffect(() => {
    if (wakeAt === null) return
    const timer = setTimeout(
      () => setNow(Date.now()),
      Math.min(MAX_TIMER_MS, Math.max(0, wakeAt - Date.now()))
    )
    return () => clearTimeout(timer)
  }, [wakeAt])
  return attention
}
