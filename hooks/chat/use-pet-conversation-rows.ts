"use client"

// The desktop pet's conversation in a conversation list (ADR-0273 §2). The
// pet keeps one conversation, pinned at the head of the sidebar in every
// workspace — but the row belongs to the workspace it was started in, and the
// list's session read is scoped to the active one. This reads the pet's
// conversation id from the `pet.conversation` topic (the pet publishes it;
// chat never imports the pet) and, when the list's rows do not already carry
// that conversation, adds it from the database so the list can lift it.
//
// Opening it from another workspace follows it there, the same as any row of
// another workspace (`handleSwitchToSession`). Off the pet's window nobody
// publishes the topic, and the lists stay exactly what they were.

import { useMemo } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import type { ChatSession } from "@cognia/agent-config-types"
import { useTopic } from "@/hooks/use-topic"
import { getSession } from "@/lib/db/sessions"

export interface PetConversationRows {
  /** The pet's conversation, or `null` without a pet (or off its window). */
  petConversationId: string | null
  /** The list's rows, with the pet's conversation added when it was missing. */
  sessions: ChatSession[]
}

/**
 * `sessions` with the pet's conversation in it. Keeps the caller's array when
 * nothing is added, so memoized consumers keep their identity.
 */
export function withPetConversation(
  sessions: ChatSession[],
  petConversationId: string | null,
  petSession: ChatSession | undefined
): ChatSession[] {
  if (!petConversationId || !petSession || petSession.id !== petConversationId) return sessions
  if (sessions.some((session) => session.id === petConversationId)) return sessions
  return [...sessions, petSession]
}

export function usePetConversationRows(sessions: ChatSession[]): PetConversationRows {
  const petConversationId = useTopic("pet.conversation")?.conversationId ?? null
  const listed = petConversationId
    ? sessions.some((session) => session.id === petConversationId)
    : true
  // Only read while the list lacks it: in its own workspace the scoped read
  // already carries it, and there is nothing to watch.
  const petSession = useLiveQuery(
    () => (petConversationId && !listed ? getSession(petConversationId) : undefined),
    [petConversationId, listed]
  )
  const rows = useMemo(
    () => withPetConversation(sessions, petConversationId, listed ? undefined : petSession),
    [sessions, petConversationId, listed, petSession]
  )
  return { petConversationId, sessions: rows }
}
