"use client"

/**
 * The pet's activity tray, followed live in the main window
 * (`lib/pet/activity/tray.ts`): the island projection, the conversation list's
 * attention answer and the unread conversations. The returned value keeps its
 * identity while the tray would draw the same.
 */

import { useMemo, useSyncExternalStore } from "react"
import { useLiveQuery } from "dexie-react-hooks"

import { useConversationAttention } from "@/hooks/chat/use-conversation-attention"
import { isBadgeableUnread } from "@/lib/chat/unread-sessions"
import { getSessionsByIds } from "@/lib/db/sessions"
import { listUnreadSessionStates } from "@/lib/db/session-state"
import {
  getIslandProjection,
  getIslandProjectionServerSnapshot,
  subscribeIslandProjection,
} from "@/lib/island/projection-store"
import {
  buildPetActivity,
  type PetActivity,
  type PetActivityConversation,
} from "@/lib/pet/activity/tray"

const NO_CONVERSATIONS: PetActivityConversation[] = []

async function readConversations(named: readonly string[]): Promise<PetActivityConversation[]> {
  const unread = new Map(
    (await listUnreadSessionStates()).map((state) => [state.sessionId, state.unreadCount])
  )
  const sessions = await getSessionsByIds([...new Set([...named, ...unread.keys()])])
  return sessions.map((session) => ({
    id: session.id,
    title: session.title ?? "",
    listed: isBadgeableUnread(session),
    unreadCount: unread.get(session.id) ?? 0,
    lastMessageAt: session.lastMessageAt ?? session.updatedAt,
  }))
}

export function usePetActivity(petConversationId: string | null): PetActivity {
  const island = useSyncExternalStore(
    subscribeIslandProjection,
    getIslandProjection,
    getIslandProjectionServerSnapshot
  )
  const attention = useConversationAttention()
  const named = useMemo(
    () =>
      [
        ...attention.needsYou.keys(),
        ...attention.working,
        ...(island?.rows ?? []).flatMap((row) =>
          row.owner.kind === "chat" ? [row.owner.sessionId] : []
        ),
      ].sort(),
    [attention, island]
  )
  const conversations = useLiveQuery(
    () => readConversations(named),
    [named.join("\n")],
    NO_CONVERSATIONS
  )
  // By value: the island re-projects for changes the tray does not draw.
  const key = useMemo(
    () => JSON.stringify(buildPetActivity({ island, attention, conversations, petConversationId })),
    [island, attention, conversations, petConversationId]
  )
  return useMemo(() => JSON.parse(key) as PetActivity, [key])
}
