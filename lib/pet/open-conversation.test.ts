/** @jest-environment jsdom */
import {
  onPetConversationRequest,
  openPetConversation,
  PET_CONVERSATION_REQUEST_EVENT,
  requestPetConversation,
} from "./open-conversation"

const focusSessionInItsWorkspace = jest.fn(async (_id: string) => true)
jest.mock("@/lib/chat/focus-session", () => ({
  CHAT_ROUTE: "/",
  focusSessionInItsWorkspace: (id: string) => focusSessionInItsWorkspace(id),
}))

const ensurePetConversation = jest.fn()
jest.mock("./conversation", () => ({
  ensurePetConversation: () => ensurePetConversation(),
}))

beforeEach(() => {
  focusSessionInItsWorkspace.mockClear()
  ensurePetConversation.mockReset()
})

describe("requestPetConversation", () => {
  it("reaches a subscribed main window until it unsubscribes", () => {
    const handler = jest.fn()
    const off = onPetConversationRequest(handler)
    expect(requestPetConversation()).toBe(true)
    window.dispatchEvent(new CustomEvent(PET_CONVERSATION_REQUEST_EVENT))
    expect(handler).toHaveBeenCalledTimes(2)
    off()
    requestPetConversation()
    expect(handler).toHaveBeenCalledTimes(2)
  })
})

describe("openPetConversation", () => {
  it("focuses the pet conversation in its workspace and routes to the chat", async () => {
    const navigate = jest.fn()
    const showMainWindow = jest.fn()
    const outcome = await openPetConversation({
      navigate,
      showMainWindow,
      ensure: async () => ({
        status: "ready",
        characterId: "pet",
        conversationId: "s1",
        created: false,
      }),
    })
    expect(outcome).toBe("conversation")
    expect(showMainWindow).toHaveBeenCalled()
    expect(focusSessionInItsWorkspace).toHaveBeenCalledWith("s1")
    expect(navigate).toHaveBeenCalledWith("/")
    expect(focusSessionInItsWorkspace.mock.invocationCallOrder[0]).toBeLessThan(
      navigate.mock.invocationCallOrder[0]
    )
  })

  it("sends a person with no pet to the pick on Settings → Pet", async () => {
    const navigate = jest.fn()
    const outcome = await openPetConversation({
      navigate,
      ensure: async () => ({ status: "no-pet" }),
    })
    expect(outcome).toBe("pick")
    expect(navigate).toHaveBeenCalledWith("/settings?section=pet")
    expect(focusSessionInItsWorkspace).not.toHaveBeenCalled()
  })

  it("ensures through the pet's lifecycle by default and uses an injected focus", async () => {
    ensurePetConversation.mockResolvedValue({
      status: "ready",
      characterId: "pet",
      conversationId: "s2",
      created: true,
    })
    const focus = jest.fn(async () => true)
    await openPetConversation({ navigate: jest.fn(), focus })
    expect(ensurePetConversation).toHaveBeenCalled()
    expect(focus).toHaveBeenCalledWith("s2")
    expect(focusSessionInItsWorkspace).not.toHaveBeenCalled()
  })

  it("lets a failed create reach the caller", async () => {
    const navigate = jest.fn()
    await expect(
      openPetConversation({
        navigate,
        ensure: async () => {
          throw new Error("no model")
        },
      })
    ).rejects.toThrow("no model")
    expect(navigate).not.toHaveBeenCalled()
  })
})
