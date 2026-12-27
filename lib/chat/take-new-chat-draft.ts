import { waitForModelSelection } from "@/lib/chat/model-selection"
import { newChatDraftSeedOf, type NewChatDraftSeed } from "@/lib/chat/new-chat-draft"
import { useChatStore } from "@/stores/chat"
import { readNewChatDraft } from "@/stores/chat/new-chat-draft-store"

/**
 * The welcome's choices for the conversation its first send creates. A model
 * pick can still be saving (Auto switches routing on first), so this waits for
 * it. Read before creating the conversation: focusing the new row ends the draft.
 */
export async function takeNewChatDraft(): Promise<NewChatDraftSeed> {
  await waitForModelSelection(null)
  return newChatDraftSeedOf(readNewChatDraft(), useChatStore.getState())
}
