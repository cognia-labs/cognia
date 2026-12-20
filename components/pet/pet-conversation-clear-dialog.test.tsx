import { fireEvent, render, screen, waitFor } from "@testing-library/react"

const focusSessionInItsWorkspace = jest.fn(async (_id: string) => {})
jest.mock("@/lib/chat/focus-session", () => ({
  focusSessionInItsWorkspace: (id: string) => focusSessionInItsWorkspace(id),
}))
jest.mock("@/lib/pet/conversation", () => ({ clearPetConversation: jest.fn() }))

let activeSessionId: string | null = null
jest.mock("@/stores/chat", () => ({
  useChatStore: { getState: () => ({ activeSessionId }) },
}))

const toastSuccess = jest.fn()
const toastWarning = jest.fn()
const toastError = jest.fn()
jest.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccess(...args),
    warning: (...args: unknown[]) => toastWarning(...args),
    error: (...args: unknown[]) => toastError(...args),
  },
}))

import { PetConversationClearDialog } from "./pet-conversation-clear-dialog"

const RESULT = {
  status: "ready" as const,
  characterId: "c1",
  conversationId: "s2",
  created: true,
  previousConversationId: "s1",
  previousConversationKept: false,
}

beforeEach(() => {
  activeSessionId = null
  focusSessionInItsWorkspace.mockClear()
  toastSuccess.mockReset()
  toastWarning.mockReset()
  toastError.mockReset()
})

describe("PetConversationClearDialog", () => {
  it("names the pet and promises its memory stays", () => {
    render(
      <PetConversationClearDialog open onOpenChange={jest.fn()} petName="Mochi" clear={jest.fn()} />
    )
    expect(screen.getByText("Clear the conversation with Mochi?")).toBeInTheDocument()
    expect(screen.getByText(/What Mochi remembers about you stays/)).toBeInTheDocument()
  })

  it("clears, confirms and closes", async () => {
    const clear = jest.fn().mockResolvedValue(RESULT)
    const onOpenChange = jest.fn()
    const onCleared = jest.fn()
    render(
      <PetConversationClearDialog
        open
        onOpenChange={onOpenChange}
        petName="Mochi"
        clear={clear}
        onCleared={onCleared}
      />
    )
    fireEvent.click(screen.getByTestId("pet-conversation-clear-confirm"))
    await waitFor(() => expect(onCleared).toHaveBeenCalledWith(RESULT))
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(toastSuccess).toHaveBeenCalledWith("The conversation with Mochi is empty again.")
    expect(focusSessionInItsWorkspace).not.toHaveBeenCalled()
  })

  it("follows the chat to the new conversation when the cleared one was on screen", async () => {
    activeSessionId = "s1"
    const clear = jest.fn().mockResolvedValue(RESULT)
    render(
      <PetConversationClearDialog open onOpenChange={jest.fn()} petName="Mochi" clear={clear} />
    )
    fireEvent.click(screen.getByTestId("pet-conversation-clear-confirm"))
    await waitFor(() => expect(focusSessionInItsWorkspace).toHaveBeenCalledWith("s2"))
  })

  it("says the old conversation stayed when only its delete failed, and still follows", async () => {
    activeSessionId = "s1"
    const clear = jest.fn().mockResolvedValue({ ...RESULT, previousConversationKept: true })
    const onOpenChange = jest.fn()
    render(
      <PetConversationClearDialog open onOpenChange={onOpenChange} petName="Mochi" clear={clear} />
    )
    fireEvent.click(screen.getByTestId("pet-conversation-clear-confirm"))
    await waitFor(() =>
      expect(toastWarning).toHaveBeenCalledWith(
        "Mochi has a new, empty conversation. The old one could not be deleted and stays in your chats."
      )
    )
    expect(toastSuccess).not.toHaveBeenCalled()
    expect(focusSessionInItsWorkspace).toHaveBeenCalledWith("s2")
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("stays open and says so when the clear fails", async () => {
    const clear = jest.fn().mockRejectedValue(new Error("handed off"))
    const onOpenChange = jest.fn()
    render(
      <PetConversationClearDialog open onOpenChange={onOpenChange} petName="Mochi" clear={clear} />
    )
    fireEvent.click(screen.getByTestId("pet-conversation-clear-confirm"))
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith("The pet conversation could not be cleared", {
        description: "handed off",
      })
    )
    expect(onOpenChange).not.toHaveBeenCalledWith(false)
    expect(screen.getByTestId("pet-conversation-clear-dialog")).toBeInTheDocument()
  })
})
