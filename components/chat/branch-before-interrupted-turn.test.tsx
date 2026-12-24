import { fireEvent, render, screen } from "@testing-library/react"
import type { UIMessage } from "ai"

const toastInfo = jest.fn()
jest.mock("sonner", () => ({ toast: { info: (...args: unknown[]) => toastInfo(...args) } }))

let visible: UIMessage[] = []
const readVisible = jest.fn((_sessionId: string) => visible)
jest.mock("@/hooks/chat/use-conversation-summary-draft", () => ({
  readVisibleSessionMessages: (sessionId: string) => readVisible(sessionId),
}))
jest.mock("./branch-dialog", () => ({
  BranchDialog: (props: {
    sessionId: string
    messageId: string
    open: boolean
    onOpenChange: (open: boolean) => void
  }) => (
    <button
      data-testid="branch-dialog"
      data-session={props.sessionId}
      data-message={props.messageId}
      onClick={() => props.onOpenChange(false)}
    />
  ),
}))

import { BranchBeforeInterruptedTurn } from "./branch-before-interrupted-turn"

const msg = (id: string, role: "user" | "assistant") => ({ id, role, parts: [] }) as UIMessage

beforeEach(() => {
  jest.clearAllMocks()
  visible = []
})

it("branches where the last finished turn ended, not at the cut-off reply", () => {
  visible = [
    msg("u1", "user"),
    msg("a1", "assistant"),
    msg("u2", "user"),
    msg("a2-partial", "assistant"),
  ]
  render(<BranchBeforeInterruptedTurn sessionId="s-1" />)
  fireEvent.click(screen.getByRole("button", { name: "Branch from last finished turn" }))
  expect(readVisible).toHaveBeenCalledWith("s-1")
  const dialog = screen.getByTestId("branch-dialog")
  expect(dialog).toHaveAttribute("data-session", "s-1")
  expect(dialog).toHaveAttribute("data-message", "a1")

  fireEvent.click(dialog)
  expect(screen.queryByTestId("branch-dialog")).not.toBeInTheDocument()
})

it("says so when the interrupted turn is the first one", () => {
  visible = [msg("u1", "user"), msg("a1-partial", "assistant")]
  render(<BranchBeforeInterruptedTurn sessionId="s-1" compact />)
  fireEvent.click(screen.getByRole("button", { name: "Branch from last finished turn" }))
  expect(toastInfo).toHaveBeenCalledWith(expect.stringContaining("nothing to branch from"))
  expect(screen.queryByTestId("branch-dialog")).not.toBeInTheDocument()
})
