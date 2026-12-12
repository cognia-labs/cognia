/**
 * The welcome's draft for the conversation it starts (ADR-0270 §7): engine,
 * mode, model, effort, per-agent models and the character (with the lane its
 * default runtime resolved to).
 *
 * Its own store rather than fields on the chat store, because the runtime
 * store's no-session selectors read the draft engine and mode (every composer
 * part that asks "which lane is this?" before a conversation exists goes
 * through them), and the runtime store must not import the chat store. It
 * imports nothing but its own types, so either can import it.
 *
 * Kept in memory only. The chat store ends it on every change of focus
 * (`setActiveSession`, `clearActiveSession`, closing the focused pane), the
 * same moments it ends the permission draft it keeps itself
 * (`ChatState.permissionMode` while no session is active); the first send
 * reads both (`newChatDraftSeedOf`) before it creates the conversation.
 */

import { useMemo } from "react"
import { create } from "zustand"

import type { ChatSession } from "@cognia/agent-config-types"
import {
  EMPTY_NEW_CHAT_DRAFT,
  mergeNewChatDraft,
  type NewChatDraft,
} from "@/lib/chat/new-chat-draft"

interface NewChatDraftState {
  draft: NewChatDraft
  /** Merge into the draft; a key given as `undefined` drops that pick. */
  setNewChatDraft: (patch: Partial<NewChatDraft>) => void
}

export const useNewChatDraftStore = create<NewChatDraftState>((set) => ({
  draft: EMPTY_NEW_CHAT_DRAFT,
  setNewChatDraft: (patch) => set((s) => ({ draft: mergeNewChatDraft(s.draft, patch) })),
}))

/** End the draft: the welcome was left, or its conversation was started. */
export function resetNewChatDraft(): void {
  if (useNewChatDraftStore.getState().draft !== EMPTY_NEW_CHAT_DRAFT)
    useNewChatDraftStore.setState({ draft: EMPTY_NEW_CHAT_DRAFT })
}

/** The draft as it stands, for code that runs outside React. */
export function readNewChatDraft(): NewChatDraft {
  return useNewChatDraftStore.getState().draft
}

/**
 * The draft's built-in model pick as the session-shaped fields the model
 * resolvers take (`resolveEffectiveBuiltInModelSelection`'s `session`), so a
 * composer part with no conversation passes `session ?? draftModel` and shows
 * what the first send will run on. Null without a pick.
 */
export function useNewChatDraftModelFields(): Pick<
  ChatSession,
  "model" | "providerOverride"
> | null {
  const model = useNewChatDraftStore((s) => s.draft.model)
  const providerOverride = useNewChatDraftStore((s) => s.draft.providerOverride)
  return useMemo(
    () => (model === undefined ? null : { model, providerOverride }),
    [model, providerOverride]
  )
}

/**
 * The character a composer part reads: the conversation's own, or, with no
 * conversation, the welcome draft's (ADR-0270 §7). A character's model and
 * runtime are what the conversation runs on when nobody picks one, so the
 * welcome's controls resolve against the character the first send will start
 * as, the way a conversation's controls resolve against its own.
 */
export function useComposerCharacterId(
  session: Pick<ChatSession, "characterId"> | null | undefined
): string | undefined {
  const draftCharacterId = useNewChatDraftStore((s) => (session ? undefined : s.draft.characterId))
  return session ? session.characterId : draftCharacterId
}
