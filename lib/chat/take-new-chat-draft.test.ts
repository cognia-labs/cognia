import { persistModelSelection } from "@/lib/chat/model-selection"
import { useChatStore } from "@/stores/chat"
import { resetNewChatDraft, useNewChatDraftStore } from "@/stores/chat/new-chat-draft-store"
import { takeNewChatDraft } from "./take-new-chat-draft"

afterEach(() => {
  resetNewChatDraft()
  useChatStore.setState({ activeSessionId: null })
})

it("waits for a pick that is still saving", async () => {
  let finish = () => {}
  const saving = new Promise<void>((resolve) => (finish = resolve))
  void persistModelSelection(null, async () => {
    await saving
    useNewChatDraftStore.getState().setNewChatDraft({ model: "auto" })
  })
  const draft = takeNewChatDraft()
  finish()
  expect(await draft).toMatchObject({ model: "auto" })
})

it("does not start a conversation on a pick that failed to save", async () => {
  const failed = persistModelSelection(null, async () => {
    throw new Error("disk full")
  })
  await expect(takeNewChatDraft()).rejects.toThrow("disk full")
  await expect(failed).rejects.toThrow("disk full")
})
