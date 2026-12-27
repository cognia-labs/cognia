"use client"

import { useNewChatDraftStore } from "@/stores/chat/new-chat-draft-store"
import { useProjectStore } from "@/stores/project/project-store"
import type { ChatSession } from "@cognia/agent-config-types"

/**
 * The character a composer part reads: the conversation's own, or, with no
 * conversation, the one the first send will start as. That is the welcome
 * draft's (ADR-0270 §7), else the workspace's default agent. A character's model
 * and runtime are what the conversation runs on when nobody picks one, so the
 * welcome's controls resolve against it the way a conversation's controls
 * resolve against its own.
 */
export function useComposerCharacterId(
  session: Pick<ChatSession, "characterId"> | null | undefined
): string | undefined {
  const draftCharacterId = useNewChatDraftStore((s) => (session ? undefined : s.draft.characterId))
  const workspaceCharacterId = useProjectStore((s) =>
    session
      ? undefined
      : s.projects.find((project) => project.id === s.activeProjectId)?.defaultCharacterId?.trim()
  )
  return session ? session.characterId : (draftCharacterId ?? (workspaceCharacterId || undefined))
}
