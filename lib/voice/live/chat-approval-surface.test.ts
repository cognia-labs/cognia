/** @jest-environment jsdom */
import type { PendingApproval } from "@cognia/agent-config-types"
import { clearRealtimeApproval, openRealtimeApprovalSurface } from "./chat-approval-surface"

const store = {
  sessions: {} as Record<string, { status: string }>,
  activeSessionId: null as string | null,
  status: "idle",
  pushApproval: jest.fn(),
  clearApproval: jest.fn(),
}
jest.mock("@/stores/chat/chat-store", () => ({ useChatStore: { getState: () => store } }))

const approval = { sessionId: "s1", requestId: "r1" } as PendingApproval

beforeEach(() => {
  jest.clearAllMocks()
  store.sessions = {}
})

it("shows a card that gives the conversation its status back, and takes it down", async () => {
  store.sessions = { s1: { status: "streaming" } }
  const surface = await openRealtimeApprovalSurface()
  const card = surface.show(approval)
  expect(store.pushApproval).toHaveBeenCalledWith(approval, { restoreStatus: "streaming" })
  card.clear()
  expect(store.clearApproval).toHaveBeenCalledWith("r1", "s1")
})

it("never restores a conversation to waiting, and starts from idle without a slice", async () => {
  const surface = await openRealtimeApprovalSurface()
  store.sessions = { s1: { status: "awaiting_approval" } }
  surface.show(approval)
  store.sessions = {}
  surface.show(approval)
  expect(store.pushApproval.mock.calls.map(([, options]) => options)).toEqual([
    { restoreStatus: "idle" },
    { restoreStatus: "idle" },
  ])
})

it("survives a conversation that is already gone", async () => {
  store.clearApproval.mockImplementationOnce(() => {
    throw new Error("no such session")
  })
  await expect(clearRealtimeApproval("s1", "r1")).resolves.toBeUndefined()
})
