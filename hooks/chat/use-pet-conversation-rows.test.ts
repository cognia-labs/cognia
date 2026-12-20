/**
 * @jest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react"
import type { ChatSession } from "@cognia/agent-config-types"

const mockGetSession = jest.fn<Promise<ChatSession | undefined>, [string]>()
jest.mock("@/lib/db/sessions", () => ({
  getSession: (id: string) => mockGetSession(id),
}))

// The live query, run once per dependency change: enough to see what is read
// and when, without a database.
jest.mock("dexie-react-hooks", () => {
  const React = jest.requireActual<typeof import("react")>("react")
  return {
    useLiveQuery: (query: () => unknown, deps: unknown[]) => {
      const [value, setValue] = React.useState<unknown>(undefined)
      React.useEffect(() => {
        let alive = true
        setValue(undefined)
        void Promise.resolve(query()).then((next) => {
          if (alive) setValue(next)
        })
        return () => {
          alive = false
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, deps)
      return value
    },
  }
})

import { clearTopic, publishTopic } from "@/lib/runtime/topics"
import { usePetConversationRows, withPetConversation } from "./use-pet-conversation-rows"

function row(id: string, projectId = "w-1"): ChatSession {
  return { id, title: id, kind: "direct", createdAt: 0, updatedAt: 0, projectId }
}

afterEach(() => {
  clearTopic("pet.conversation")
  mockGetSession.mockReset()
})

describe("withPetConversation", () => {
  const rows = [row("a"), row("b")]

  test("keeps the list as it is without a pet", () => {
    expect(withPetConversation(rows, null, row("p"))).toBe(rows)
  })

  test("keeps the list when it already carries the pet's conversation", () => {
    expect(withPetConversation(rows, "a", row("a", "w-2"))).toBe(rows)
  })

  test("adds the pet's conversation from another workspace", () => {
    const pet = row("p", "w-2")
    expect(withPetConversation(rows, "p", pet)).toEqual([...rows, pet])
  })

  test("ignores a read that answered for another id", () => {
    expect(withPetConversation(rows, "p", row("q"))).toBe(rows)
  })

  test("keeps the list while the read has not answered", () => {
    expect(withPetConversation(rows, "p", undefined)).toBe(rows)
  })
})

describe("usePetConversationRows", () => {
  test("reads nothing while nobody publishes the pet", () => {
    const rows = [row("a")]
    const { result } = renderHook(() => usePetConversationRows(rows))
    expect(result.current).toEqual({ petConversationId: null, sessions: rows })
    expect(mockGetSession).not.toHaveBeenCalled()
  })

  test("does not read a conversation the list already has", () => {
    publishTopic("pet.conversation", { conversationId: "a" })
    const rows = [row("a")]
    const { result } = renderHook(() => usePetConversationRows(rows))
    expect(result.current.petConversationId).toBe("a")
    expect(result.current.sessions).toBe(rows)
    expect(mockGetSession).not.toHaveBeenCalled()
  })

  test("adds the pet's conversation the scoped list lacks", async () => {
    const pet = row("p", "w-2")
    mockGetSession.mockResolvedValue(pet)
    publishTopic("pet.conversation", { conversationId: "p" })
    const rows = [row("a")]
    const { result } = renderHook(() => usePetConversationRows(rows))
    await act(async () => {})
    expect(mockGetSession).toHaveBeenCalledWith("p")
    expect(result.current.sessions).toEqual([...rows, pet])
  })

  test("follows the topic when the pet's conversation is replaced", async () => {
    mockGetSession.mockImplementation(async (id) => row(id, "w-2"))
    publishTopic("pet.conversation", { conversationId: "p" })
    const rows = [row("a")]
    const { result } = renderHook(() => usePetConversationRows(rows))
    await act(async () => {})
    act(() => publishTopic("pet.conversation", { conversationId: "p2" }))
    await act(async () => {})
    expect(result.current.petConversationId).toBe("p2")
    expect(result.current.sessions.map((s) => s.id)).toEqual(["a", "p2"])
  })

  test("drops back to the list when the pet is turned off", async () => {
    mockGetSession.mockResolvedValue(row("p", "w-2"))
    publishTopic("pet.conversation", { conversationId: "p" })
    const rows = [row("a")]
    const { result } = renderHook(() => usePetConversationRows(rows))
    await act(async () => {})
    act(() => publishTopic("pet.conversation", { conversationId: null }))
    expect(result.current).toEqual({ petConversationId: null, sessions: rows })
  })

  test("keeps the list when the conversation is gone from the database", async () => {
    mockGetSession.mockResolvedValue(undefined)
    publishTopic("pet.conversation", { conversationId: "p" })
    const rows = [row("a")]
    const { result } = renderHook(() => usePetConversationRows(rows))
    await act(async () => {})
    expect(result.current.sessions).toBe(rows)
  })
})
