/** @jest-environment jsdom */
import { act, fireEvent, render, screen } from "@testing-library/react"

import { resetNewChatDraft, useNewChatDraftStore } from "@/stores/chat/new-chat-draft-store"
import { WelcomeCharacterControl } from "./welcome-character-control"

// The character registry is the data adapter's; here only what it answers.
const mockCharacters: Record<string, { id: string; name: string; avatarColor: string }> = {
  c_ada: { id: "c_ada", name: "Ada", avatarColor: "#336699" },
}
jest.mock("@/lib/data-hooks/context", () => ({
  useCharacter: (id: string | null | undefined) => (id ? mockCharacters[id] : undefined),
}))

beforeEach(() => resetNewChatDraft())

const draft = () => useNewChatDraftStore.getState().draft

describe("WelcomeCharacterControl", () => {
  it("offers to choose a character while the welcome has none", () => {
    const onChoose = jest.fn()
    render(<WelcomeCharacterControl onChoose={onChoose} />)
    const entry = screen.getByTestId("welcome-character-entry")
    expect(entry).toHaveTextContent("Start as a character")
    expect(screen.queryByTestId("welcome-character-clear")).toBeNull()
    fireEvent.click(entry)
    expect(onChoose).toHaveBeenCalledTimes(1)
  })

  it("names the chosen character, and choosing again opens the picker", () => {
    useNewChatDraftStore.getState().setNewChatDraft({ characterId: "c_ada" })
    const onChoose = jest.fn()
    render(<WelcomeCharacterControl onChoose={onChoose} />)
    const entry = screen.getByTestId("welcome-character-entry")
    expect(entry).toHaveTextContent("Ada")
    expect(entry).toHaveAttribute("data-character-id", "c_ada")
    expect(entry).toHaveAccessibleName("Starting as Ada. Choose another character")
    fireEvent.click(entry)
    expect(onChoose).toHaveBeenCalledTimes(1)
  })

  it("clears the character and the lane it brought, keeping the other picks", () => {
    useNewChatDraftStore.getState().setNewChatDraft({
      characterId: "c_ada",
      characterRuntimeRef: { kind: "external", agentId: "codex" },
      thinkingLevel: "high",
    })
    render(<WelcomeCharacterControl onChoose={jest.fn()} />)
    const clear = screen.getByRole("button", { name: "Start without Ada" })
    act(() => fireEvent.click(clear))
    expect(draft()).toEqual({ thinkingLevel: "high" })
    expect(screen.getByTestId("welcome-character-entry")).toHaveTextContent("Start as a character")
  })

  it("keeps a character that no longer resolves visible until it is changed or cleared", () => {
    useNewChatDraftStore.getState().setNewChatDraft({ characterId: "c_gone" })
    render(<WelcomeCharacterControl onChoose={jest.fn()} />)
    expect(screen.getByTestId("welcome-character-entry")).toHaveTextContent("c_gone")
    expect(screen.getByTestId("welcome-character-clear")).toBeInTheDocument()
  })
})
