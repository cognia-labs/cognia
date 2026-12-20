import { fireEvent, render, screen, waitFor } from "@testing-library/react"

const push = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ push }) }))

// A live query that resolves its reader once per dependency change.
jest.mock("dexie-react-hooks", () => {
  const React = jest.requireActual<typeof import("react")>("react")
  return {
    useLiveQuery: (query: () => Promise<unknown>, deps: unknown[]) => {
      const [value, setValue] = React.useState<unknown>(undefined)
      React.useEffect(() => {
        let live = true
        void query().then((next) => {
          if (live) setValue(next)
        })
        return () => {
          live = false
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, deps)
      return value
    },
  }
})

let state = { characterId: null as string | null, conversationId: null as string | null }
jest.mock("@/lib/db/pet", () => ({ getPetState: jest.fn(async () => state) }))

const characters = new Map<string, Record<string, unknown>>()
jest.mock("@/lib/db/characters", () => ({
  resolveCharacterById: jest.fn(async (id: string) => characters.get(id)),
}))

const openPetConversation = jest.fn()
jest.mock("@/lib/pet/open-conversation", () => ({
  openPetConversation: (deps: unknown) => openPetConversation(deps),
}))

jest.mock("@/components/pet/pet-picker", () => ({
  PetPicker: ({ onPicked }: { onPicked?: () => void }) => (
    <button type="button" data-testid="stub-picker" onClick={() => onPicked?.()}>
      picker
    </button>
  ),
}))
jest.mock("@/components/pet/pet-conversation-clear-dialog", () => ({
  PetConversationClearDialog: ({ petName }: { petName: string }) => (
    <div data-testid="stub-clear">{petName}</div>
  ),
}))

const toastError = jest.fn()
jest.mock("sonner", () => ({ toast: { error: (...args: unknown[]) => toastError(...args) } }))

import { PetPane } from "./pet-pane"

beforeEach(() => {
  state = { characterId: null, conversationId: null }
  characters.clear()
  push.mockReset()
  openPetConversation.mockReset().mockResolvedValue("conversation")
  toastError.mockReset()
})

describe("PetPane", () => {
  it("asks for a pick when there is no pet yet", async () => {
    render(<PetPane />)
    expect(await screen.findByTestId("stub-picker")).toBeInTheDocument()
    expect(screen.queryByTestId("pet-pane-current")).toBeNull()
  })

  it("shows the pet's agent and opens its conversation", async () => {
    state = { characterId: "c1", conversationId: "s1" }
    characters.set("c1", {
      id: "c1",
      name: "Mochi",
      description: "Your desktop pet.",
      avatarColor: "red",
    })
    render(<PetPane />)
    expect(await screen.findByTestId("pet-pane-name")).toHaveTextContent("Mochi")
    expect(screen.getByText("Your desktop pet.")).toBeInTheDocument()
    expect(screen.getByTestId("pet-pane-edit")).toHaveAttribute("href", "/agents?id=c1&mode=edit")
    fireEvent.click(screen.getByTestId("pet-pane-open"))
    await waitFor(() => expect(openPetConversation).toHaveBeenCalledTimes(1))
    const deps = openPetConversation.mock.calls[0][0] as { navigate: (href: string) => void }
    deps.navigate("/")
    expect(push).toHaveBeenCalledWith("/")
  })

  it("says so when the conversation cannot be opened", async () => {
    state = { characterId: "c1", conversationId: "s1" }
    characters.set("c1", { id: "c1", name: "Mochi", avatarColor: "red" })
    openPetConversation.mockRejectedValue(new Error("no model"))
    render(<PetPane />)
    fireEvent.click(await screen.findByTestId("pet-pane-open"))
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith("The pet conversation could not be opened", {
        description: "no model",
      })
    )
  })

  it("changes pets through the pick and can keep the current one", async () => {
    state = { characterId: "c1", conversationId: "s1" }
    characters.set("c1", { id: "c1", name: "Mochi", avatarColor: "red" })
    render(<PetPane />)
    fireEvent.click(await screen.findByTestId("pet-pane-change"))
    expect(screen.getByTestId("pet-pane-changing")).toBeInTheDocument()
    expect(screen.getByText(/stays in your chats as an ordinary one/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Keep Mochi" }))
    expect(screen.getByTestId("pet-pane-current")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("pet-pane-change"))
    fireEvent.click(screen.getByTestId("stub-picker"))
    expect(screen.getByTestId("pet-pane-current")).toBeInTheDocument()
  })

  it("asks before clearing the conversation", async () => {
    state = { characterId: "c1", conversationId: "s1" }
    characters.set("c1", { id: "c1", name: "Mochi", avatarColor: "red" })
    render(<PetPane />)
    expect(screen.queryByTestId("stub-clear")).toBeNull()
    fireEvent.click(await screen.findByTestId("pet-pane-clear"))
    expect(screen.getByTestId("stub-clear")).toHaveTextContent("Mochi")
  })

  it("cannot clear a conversation the pet does not have yet", async () => {
    state = { characterId: "c1", conversationId: null }
    characters.set("c1", { id: "c1", name: "Mochi", avatarColor: "red" })
    render(<PetPane />)
    expect(await screen.findByTestId("pet-pane-clear")).toBeDisabled()
  })

  it("explains a pet whose agent cannot be found and offers a new pick", async () => {
    state = { characterId: "cognia-pack:p:pack:pet", conversationId: "s1" }
    render(<PetPane />)
    expect(await screen.findByTestId("pet-pane-missing")).toHaveTextContent(
      /may come from a plugin that is switched off/
    )
    expect(screen.getByTestId("stub-picker")).toBeInTheDocument()
  })
})
