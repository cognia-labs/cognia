/** @jest-environment jsdom */

import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { toast } from "sonner"
import type { ConversationHistoryState } from "@/lib/connectors/inbox-writes/history"

jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() },
}))
const mockLoad = jest.fn()
const mockDismiss = jest.fn()
jest.mock("@/lib/connectors/inbox-writes/history", () => ({
  loadConversationHistory: (...args: unknown[]) => mockLoad(...args),
  dismissMissedHistory: (...args: unknown[]) => mockDismiss(...args),
}))

import { hasHistoryNotice, HistoryGapNotice } from "./history-gap-notice"

const GAP = { from: Date.UTC(2026, 11, 28, 1), to: Date.UTC(2026, 11, 28, 5) }
const SCOPE = { conversationKey: "lark:bot:room", adapterId: "bot", sessionId: "chat" }
const onChanged = jest.fn()

const show = (state: ConversationHistoryState) =>
  render(<HistoryGapNotice {...SCOPE} state={state} onChanged={onChanged} />)
const open = (missed: ConversationHistoryState["missed"] = "readable") =>
  show({ missed, gap: { ...GAP, state: "open" } })

beforeEach(() => {
  jest.clearAllMocks()
  mockDismiss.mockResolvedValue(undefined)
})

it("has something to say only about a gap or messages nobody handed on", () => {
  expect(hasHistoryNotice(null)).toBe(false)
  expect(hasHistoryNotice({ missed: "resent" })).toBe(false)
  expect(hasHistoryNotice({ missed: "lost", gap: { ...GAP, state: "open" } })).toBe(true)
  expect(hasHistoryNotice({ missed: "caught_up", shownOnly: 1 })).toBe(true)
})

it.each([
  [{ status: "loaded", inserted: 2, more: false }, "success", "2 missing messages loaded"],
  [{ status: "loaded", inserted: 0, more: false }, "info", "No message was missing"],
  [{ status: "loaded", inserted: 9, more: true }, "info", "There are more"],
  [{ status: "failed" }, "error", "Couldn't load earlier messages"],
  [{ status: "unavailable", reason: "not_running" }, "error", "The bot is not connected"],
] as const)("asks for what is missing and says what came: %j", async (outcome, tone, words) => {
  mockLoad.mockResolvedValue(outcome)
  open()
  expect(screen.getByTestId("history-gap-notice")).toHaveTextContent("The bot was offline")
  await userEvent.click(screen.getByRole("button", { name: "Load them" }))
  expect(mockLoad).toHaveBeenCalledWith(SCOPE, "missed")
  await waitFor(() => expect(toast[tone]).toHaveBeenCalledWith(expect.stringContaining(words)))
  expect(onChanged).toHaveBeenCalledTimes(1)
})

it("points to the platform where the bot cannot read back", () => {
  open("lost")
  expect(screen.getByTestId("history-gap-notice")).toHaveTextContent("Check the chat there")
  expect(screen.queryByRole("button", { name: "Load them" })).not.toBeInTheDocument()
})

it("offers another try after a failure, and no second one while it is being read", () => {
  const { rerender } = show({ missed: "caught_up", gap: { ...GAP, state: "failed" } })
  expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled()
  rerender(
    <HistoryGapNotice
      {...SCOPE}
      state={{ missed: "caught_up", gap: { ...GAP, state: "reading" } }}
      onChanged={onChanged}
    />
  )
  expect(screen.getByTestId("history-gap-notice")).toHaveTextContent("Reading back")
  expect(screen.getAllByRole("button")).toEqual([screen.getByTestId("history-gap-dismiss")])
})

it("tells which messages were shown but not handed to the AI", () => {
  show({ missed: "caught_up", shownOnly: 3 })
  expect(screen.getByTestId("history-gap-notice")).toHaveTextContent(
    "3 messages from while the bot was offline are shown but were not handed to the AI."
  )
})

it("can be put away, and says when that was not saved", async () => {
  open()
  await userEvent.click(screen.getByTestId("history-gap-dismiss"))
  expect(mockDismiss).toHaveBeenCalledWith(SCOPE)
  await waitFor(() => expect(onChanged).toHaveBeenCalled())
  mockDismiss.mockRejectedValue(new Error("offline"))
  await userEvent.click(screen.getByTestId("history-gap-dismiss"))
  await waitFor(() => expect(toast.error).toHaveBeenCalled())
})
