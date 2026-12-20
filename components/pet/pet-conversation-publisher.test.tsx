import { render, waitFor } from "@testing-library/react"
import { __resetTopicsForTesting, readTopic } from "@/lib/runtime/topics"

let settings: unknown = { petSettings: { enabled: true } }
jest.mock("@/lib/pet/settings", () => ({
  usePetSettingsView: (select: (s: unknown) => unknown) => select(settings),
}))

// A live query that resolves its reader once per dependency change.
jest.mock("dexie-react-hooks", () => {
  const React = jest.requireActual<typeof import("react")>("react")
  return {
    useLiveQuery: (query: () => Promise<unknown>, deps: unknown[], fallback?: unknown) => {
      const [value, setValue] = React.useState<unknown>(fallback)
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

let state: { characterId: string | null; conversationId: string | null } = {
  characterId: "pet",
  conversationId: "s1",
}
jest.mock("@/lib/db/pet", () => ({ getPetState: jest.fn(async () => state) }))

const characters = new Set<string>(["pet"])
jest.mock("@/lib/db/characters", () => ({
  resolveCharacterById: jest.fn(async (id: string) => (characters.has(id) ? { id } : undefined)),
}))

const releasePetCharacter = jest.fn(async (_id: string) => {})
jest.mock("@/lib/pet/conversation", () => ({
  releasePetCharacter: (id: string) => releasePetCharacter(id),
}))

let role = "main"
jest.mock("@/lib/platform/window-role", () => ({
  getWindowRole: () => role,
  isSecondaryOverlayRole: (r: string) => r !== "main" && r !== "web",
}))
let platform = "tauri"
jest.mock("@/hooks/use-platform", () => ({ usePlatform: () => platform }))

import { PetConversationPublisher } from "./pet-conversation-publisher"

beforeEach(() => {
  __resetTopicsForTesting()
  settings = { petSettings: { enabled: true } }
  state = { characterId: "pet", conversationId: "s1" }
  characters.clear()
  characters.add("pet")
  role = "main"
  platform = "tauri"
  releasePetCharacter.mockClear()
})

describe("PetConversationPublisher", () => {
  it("publishes the pet conversation in the main desktop window", async () => {
    render(<PetConversationPublisher />)
    await waitFor(() => expect(readTopic("pet.conversation")).toEqual({ conversationId: "s1" }))
  })

  it("publishes no conversation before a pet is picked", async () => {
    state = { characterId: null, conversationId: null }
    render(<PetConversationPublisher />)
    await waitFor(() => expect(readTopic("pet.conversation")).toEqual({ conversationId: null }))
  })

  it("leaves the conversation ordinary while the pet is off", async () => {
    settings = { petSettings: { enabled: false } }
    render(<PetConversationPublisher />)
    await waitFor(() => expect(readTopic("pet.conversation")).toEqual({ conversationId: null }))
    expect(releasePetCharacter).not.toHaveBeenCalled()
  })

  it("releases a pet whose stored Character was deleted", async () => {
    characters.clear()
    render(<PetConversationPublisher />)
    await waitFor(() => expect(releasePetCharacter).toHaveBeenCalledWith("pet"))
    expect(readTopic("pet.conversation")).toEqual({ conversationId: null })
  })

  it("never takes a plugin pack's Character for deleted", async () => {
    state = { characterId: "cognia-pack:p:pack:pet", conversationId: "s1" }
    characters.clear()
    render(<PetConversationPublisher />)
    await waitFor(() => expect(readTopic("pet.conversation")).toEqual({ conversationId: "s1" }))
    expect(releasePetCharacter).not.toHaveBeenCalled()
  })

  it("publishes nothing in a secondary window or off the desktop app", async () => {
    role = "overlay"
    const { unmount } = render(<PetConversationPublisher />)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(readTopic("pet.conversation")).toBeUndefined()
    unmount()
    role = "web"
    platform = "web"
    render(<PetConversationPublisher />)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(readTopic("pet.conversation")).toBeUndefined()
  })

  it("withdraws the topic when it unmounts", async () => {
    const { unmount } = render(<PetConversationPublisher />)
    await waitFor(() => expect(readTopic("pet.conversation")).toBeDefined())
    unmount()
    expect(readTopic("pet.conversation")).toBeUndefined()
  })
})
