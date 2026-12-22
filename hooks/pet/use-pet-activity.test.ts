/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import { act, renderHook, waitFor } from "@testing-library/react"
import { NO_CONVERSATION_ATTENTION } from "@/lib/chat/conversation-attention"
import { EMPTY_ISLAND_STATE, NO_ISLAND_CAPABILITIES } from "@/lib/island/types"
import { publishIslandProjection } from "@/lib/island/projection-store"

let attention = NO_CONVERSATION_ATTENTION
jest.mock("@/hooks/chat/use-conversation-attention", () => ({
  useConversationAttention: () => attention,
}))
const getSessionsByIds = jest.fn(async (ids: string[]) =>
  ids.map((id) => ({ id, title: `Title ${id}`, updatedAt: 7 }))
)
jest.mock("@/lib/db/sessions", () => ({
  getSessionsByIds: (ids: string[]) => getSessionsByIds(ids),
}))
jest.mock("@/lib/db/session-state", () => ({
  listUnreadSessionStates: async () => [{ sessionId: "news", unreadCount: 2 }],
}))

import { usePetActivity } from "./use-pet-activity"

const island = (revision: number) => ({
  ...EMPTY_ISLAND_STATE,
  revision,
  rows: [
    {
      id: "run:r1",
      source: "run" as const,
      owner: { kind: "run" as const, runId: "r1" },
      status: "done" as const,
      priority: 3,
      title: "Report",
      summary: "",
      startedAt: 1,
      updatedAt: 9,
      capabilities: NO_ISLAND_CAPABILITIES,
      stale: false,
      unread: { key: "workflow:w1", at: 9 },
    },
  ],
})

afterEach(() => act(() => publishIslandProjection(null)))

it("joins the island, the list's answer and the unread conversations", async () => {
  attention = { ...NO_CONVERSATION_ATTENTION, needsYou: new Map([["ask", ["approval"]]]) }
  publishIslandProjection(island(1))
  const { result } = renderHook(() => usePetActivity("pet"))
  await waitFor(() => expect(result.current.rows).toHaveLength(3))
  expect(result.current.rows.map((row) => row.id)).toEqual(["chat:ask", "run:r1", "chat:news"])
  expect(result.current.rows[0].title).toBe("Title ask")
  // A re-projection that draws the same keeps the value.
  const before = result.current
  act(() => publishIslandProjection(island(2)))
  expect(result.current).toBe(before)
})
