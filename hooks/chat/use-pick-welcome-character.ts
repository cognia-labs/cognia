"use client"

/**
 * Choosing a character for the welcome (ADR-0270 §7).
 *
 * A character picked from the welcome's More menu is the character the next
 * conversation starts as, not a conversation of its own: the pick goes into
 * the welcome draft, and the first message creates the conversation
 * (`startNewSession` seeds it from `draft.characterId`). Picked from a
 * conversation (the banner of one whose character is gone), it lands on the
 * direct-chat welcome first, so a pick always ends in the same place.
 *
 * The character's default runtime (ADR-0220) is resolved here into
 * `draft.characterRuntimeRef`, so the welcome's engine chip and everything
 * that reads the lane show where the conversation will run. It is a preview:
 * the first send applies the default itself, unless the person picked an
 * engine. A default whose target is gone previews nothing, and the first
 * send reports it as it always has.
 */

import { useCallback } from "react"

import { getRemoteHostConfig } from "@/lib/ai/agent/external/runtimes/remote/remote-host-configs"
import { resolveRuntimeBinding, type RuntimeBindingDeps } from "@/lib/agents/runtime-binding"
import type { NewChatDraft } from "@/lib/chat/new-chat-draft"
import { useExternalAgentStore } from "@/stores/agent/external-agent-store"
import { useChatStore } from "@/stores/chat"
import { useNewChatDraftStore } from "@/stores/chat/new-chat-draft-store"
import { useUIStore } from "@/stores/ui"
import type { Character } from "@cognia/agent-config-types"

const DEFAULT_DEPS: RuntimeBindingDeps = {
  hasLocalExternalAgent: (agentId) =>
    useExternalAgentStore.getState().agents[agentId]?.enabled === true,
  getHostConfig: getRemoteHostConfig,
}

/** The draft fields a character pick sets: who to start as, and where it runs. */
export async function welcomeCharacterDraft(
  character: Pick<Character, "id" | "runtime">,
  deps: RuntimeBindingDeps = DEFAULT_DEPS
): Promise<Pick<NewChatDraft, "characterId" | "characterRuntimeRef">> {
  if (!character.runtime) return { characterId: character.id, characterRuntimeRef: undefined }
  const resolution = await resolveRuntimeBinding(character.runtime, deps)
  return {
    characterId: character.id,
    characterRuntimeRef: resolution.ok ? resolution.ref : undefined,
  }
}

/** Start the welcome without a character again. */
export function clearWelcomeCharacter(): void {
  useNewChatDraftStore
    .getState()
    .setNewChatDraft({ characterId: undefined, characterRuntimeRef: undefined })
}

export function usePickWelcomeCharacter(): (character: Character) => Promise<void> {
  const requestChatHome = useUIStore((s) => s.requestChatHome)
  return useCallback(
    async (character: Character) => {
      // Resolved before leaving anything, so the draft is written in one step
      // on the welcome it belongs to.
      const patch = await welcomeCharacterDraft(character)
      // A character starts a direct conversation. The home request keeps the
      // shell's reconcile from resuming a conversation; clearing the focused
      // one here, rather than leaving it to the reconcile, ends the old draft
      // now instead of after this pick.
      requestChatHome({ kind: "dm" })
      const chat = useChatStore.getState()
      if (chat.activeSessionId) chat.clearActiveSession()
      useNewChatDraftStore.getState().setNewChatDraft(patch)
    },
    [requestChatHome]
  )
}
