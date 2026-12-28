const mockEarlier = jest.fn()
const mockMissed = jest.fn()
const mockDismiss = jest.fn()
const mockState = jest.fn()
jest.mock("@/lib/connectors/history-load", () => ({
  loadEarlierMessages: (...args: unknown[]) => mockEarlier(...args),
  loadMissedMessages: (...args: unknown[]) => mockMissed(...args),
  dismissMissedMessages: (...args: unknown[]) => mockDismiss(...args),
  readConversationHistoryState: (...args: unknown[]) => mockState(...args),
}))
const mockCall = jest.fn()
jest.mock("@/lib/tauri/transport-instance", () => ({
  transport: { call: (...args: unknown[]) => mockCall(...args) },
}))
let mockRoute: "local" | "remote" | "unavailable"
let mockAvailable: string
jest.mock("./route", () => ({
  ...jest.requireActual("./route"),
  resolveInboxWriteRoute: () => mockRoute,
  resolveInboxWriteAvailability: () => ({ state: mockAvailable }),
}))

import { dismissMissedHistory, loadConversationHistory, readHistoryState } from "./history"

const SCOPE = { conversationKey: "lark:bot:room", adapterId: "bot", sessionId: "chat" }
const LOADED = { status: "loaded", inserted: 1, more: false }

beforeEach(() => {
  jest.clearAllMocks()
  mockRoute = "local"
  mockAvailable = "available"
  mockEarlier.mockResolvedValue(LOADED)
  mockMissed.mockResolvedValue(LOADED)
  mockCall.mockResolvedValue(LOADED)
})

it("reads here when the bot runs here", async () => {
  expect(await loadConversationHistory(SCOPE, "earlier", "p1")).toBe(LOADED)
  expect(mockEarlier).toHaveBeenCalledWith(SCOPE, "p1")
  await loadConversationHistory(SCOPE, "missed")
  expect(mockMissed).toHaveBeenCalledWith(SCOPE)
  await dismissMissedHistory(SCOPE)
  expect(mockDismiss).toHaveBeenCalledWith(SCOPE)
  mockState.mockResolvedValue({ missed: "readable" })
  expect(await readHistoryState(SCOPE)).toEqual({ missed: "readable" })
  expect(mockCall).not.toHaveBeenCalled()
})

it("asks the paired Host when the bot runs there (G08)", async () => {
  mockRoute = "remote"
  expect(await loadConversationHistory(SCOPE, "earlier", "p1")).toBe(LOADED)
  expect(mockCall).toHaveBeenLastCalledWith(
    "connector_history_load",
    { ...SCOPE, action: "earlier", resume: "p1" },
    { idempotencyKey: expect.any(String) }
  )
  await loadConversationHistory(SCOPE, "missed")
  expect(mockCall.mock.lastCall?.[1]).toEqual({ ...SCOPE, action: "missed" })
  await dismissMissedHistory(SCOPE)
  expect(mockCall.mock.lastCall?.[1]).toEqual({ ...SCOPE, action: "dismiss" })
  mockCall.mockResolvedValue({ state: { missed: "lost" } })
  expect(await readHistoryState(SCOPE)).toEqual({ missed: "lost" })
  expect(mockCall.mock.lastCall?.[0]).toBe("connector_history_get")
  expect(mockEarlier).not.toHaveBeenCalled()
  expect(mockDismiss).not.toHaveBeenCalled()
})

it("asks nobody while nothing that runs the bot is in reach", async () => {
  mockRoute = "remote"
  mockAvailable = "offline"
  expect(await loadConversationHistory(SCOPE, "earlier")).toEqual({
    status: "unavailable",
    reason: "not_running",
  })
  expect(mockCall).not.toHaveBeenCalled()
})

it("reports a request that broke on the way as failed", async () => {
  mockRoute = "remote"
  mockCall.mockRejectedValue(new Error("timeout"))
  expect(await loadConversationHistory(SCOPE, "missed")).toEqual({ status: "failed" })
})
