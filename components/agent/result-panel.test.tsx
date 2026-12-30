import { useState } from "react"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { ResultVerdict } from "@cognia/plugin-contract/types/issues/index"

jest.mock("@/components/chat/markdown-renderer", () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
}))

import { ResultPanel, VerdictLine, type ResultPanelProps } from "./result-panel"

const verdict: ResultVerdict = {
  outcome: "ended",
  by: { kind: "human" },
  at: Date.UTC(2026, 0, 2),
  reason: "The totals are wrong",
}

function Host(props: Partial<ResultPanelProps> & { keepOpener?: boolean }) {
  const { keepOpener = true, ...panel } = props
  const [open, setOpen] = useState(false)
  return (
    <>
      {(keepOpener || !open) && <button onClick={() => setOpen(true)}>Open it</button>}
      <button id="fallback">Fallback</button>
      <ResultPanel title="Report" open={open} onOpenChange={setOpen} {...panel} />
    </>
  )
}

it("shows the result before it can be accepted", async () => {
  const onJudge = jest.fn(async () => true)
  const view = render(
    <ResultPanel title="Report" open loading onOpenChange={jest.fn()} onJudge={onJudge} />
  )
  expect(screen.queryByRole("button", { name: "Accept" })).not.toBeInTheDocument()

  view.rerender(
    <ResultPanel title="Report" open text="All done" onOpenChange={jest.fn()} onJudge={onJudge} />
  )
  expect(screen.getByTestId("result-panel-text")).toHaveTextContent("All done")
  expect(screen.getByRole("button", { name: "Accept" })).toBeEnabled()
})

it("offers no decision when none is asked for", () => {
  render(<ResultPanel title="Report" open text="All done" onOpenChange={jest.fn()} />)
  expect(screen.queryByRole("button", { name: "Accept" })).not.toBeInTheDocument()
  expect(screen.queryByRole("button", { name: "Reject and end…" })).not.toBeInTheDocument()
})

it("closes once the decision is recorded, and sends one for two presses", async () => {
  let record!: (done: boolean) => void
  const onJudge = jest.fn(() => new Promise<boolean>((resolve) => (record = resolve)))
  const onOpenChange = jest.fn()
  render(<ResultPanel title="Report" open text="x" onOpenChange={onOpenChange} onJudge={onJudge} />)
  const accept = screen.getByRole("button", { name: "Accept" })
  fireEvent.click(accept)
  fireEvent.click(accept)
  expect(onJudge).toHaveBeenCalledTimes(1)
  expect(onJudge).toHaveBeenCalledWith("accepted", undefined)
  expect(onOpenChange).not.toHaveBeenCalled()
  await act(async () => record(true))
  expect(onOpenChange).toHaveBeenCalledWith(false)
})

it("asks what is wrong before it ends the work, and keeps the words when refused", async () => {
  const onJudge = jest.fn(async () => false)
  const onOpenChange = jest.fn()
  render(<ResultPanel title="Report" open text="x" onOpenChange={onOpenChange} onJudge={onJudge} />)
  fireEvent.click(screen.getByRole("button", { name: "Reject and end…" }))
  const confirm = screen.getByRole("button", { name: "Reject and end" })
  const reason = screen.getByLabelText("What is wrong with it?")
  expect(confirm).toBeDisabled()
  fireEvent.change(reason, { target: { value: "   " } })
  expect(confirm).toBeDisabled()
  fireEvent.change(reason, { target: { value: " The totals are wrong " } })
  fireEvent.click(confirm)
  await waitFor(() => expect(onJudge).toHaveBeenCalledWith("ended", "The totals are wrong"))
  await waitFor(() => expect(confirm).toBeEnabled())
  expect(reason).toHaveValue(" The totals are wrong ")
  expect(onOpenChange).not.toHaveBeenCalled()

  fireEvent.click(screen.getByRole("button", { name: "Back" }))
  expect(screen.getByRole("button", { name: "Accept" })).toBeInTheDocument()
})

it("says there are no words, and where to look instead", () => {
  const view = render(<ResultPanel title="Report" open onOpenChange={jest.fn()} />)
  expect(screen.getByTestId("result-panel-empty")).toHaveTextContent("The Agent left no text.")
  expect(screen.queryByTestId("result-panel-conversation")).not.toBeInTheDocument()

  view.rerender(
    <ResultPanel title="Report" open conversationHref="/?session=s1" onOpenChange={jest.fn()} />
  )
  expect(screen.getByTestId("result-panel-empty")).toHaveTextContent("Open the conversation")
  expect(screen.getByTestId("result-panel-conversation")).toHaveAttribute("href", "/?session=s1")
})

it("shows why failed work stopped and what was decided", () => {
  render(
    <ResultPanel
      title="Report"
      open
      error="Out of credit"
      verdict={verdict}
      notice={<p>Older</p>}
      onOpenChange={jest.fn()}
    />
  )
  expect(screen.getByTestId("result-panel-error")).toHaveTextContent("Out of credit")
  expect(screen.getByTestId("result-verdict-ended")).toHaveTextContent("The totals are wrong")
  expect(screen.getByText("Older")).toBeInTheDocument()
})

it("words an acceptance without a reason", () => {
  render(<VerdictLine verdict={{ outcome: "accepted", by: { kind: "human" }, at: verdict.at }} />)
  expect(screen.getByTestId("result-verdict-accepted")).toHaveTextContent(/^Accepted /)
})

describe("focus", () => {
  it("starts on the result, not in a text field", () => {
    render(
      <ResultPanel title="Report" open text="All done" onOpenChange={jest.fn()}>
        <input aria-label="Note" />
      </ResultPanel>
    )
    expect(screen.getByRole("region", { name: "Result" })).toHaveFocus()
  })

  it("opens, decides and closes from the keyboard, and goes back to where it was", async () => {
    const user = userEvent.setup()
    render(<Host text="x" onJudge={async () => true} />)
    screen.getByRole("button", { name: "Open it" }).focus()
    await user.keyboard("{Enter}")
    await screen.findByRole("dialog")
    const accept = screen.getByRole("button", { name: "Accept" })
    for (let i = 0; i < 6 && document.activeElement !== accept; i += 1) await user.tab()
    expect(accept).toHaveFocus()
    await user.keyboard("{Enter}")
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    expect(screen.getByRole("button", { name: "Open it" })).toHaveFocus()
  })

  it("goes to the fallback when the opener is gone", async () => {
    const user = userEvent.setup()
    render(
      <Host keepOpener={false} text="x" returnFocus={() => document.getElementById("fallback")} />
    )
    await user.click(screen.getByRole("button", { name: "Open it" }))
    await screen.findByRole("dialog")
    await user.keyboard("{Escape}")
    await waitFor(() => expect(screen.getByRole("button", { name: "Fallback" })).toHaveFocus())
  })
})
