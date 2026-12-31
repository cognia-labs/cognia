import { useState } from "react"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { ResultVerdict } from "@cognia/plugin-contract/types/issues/index"

jest.mock("@/components/chat/markdown-renderer", () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
}))

import {
  ContinuesLine,
  ResultPanel,
  ReviewLine,
  VerdictLine,
  type ResultAction,
  type ResultPanelProps,
} from "./result-panel"

const REVIEW: readonly ResultAction[] = ["end", "rework", "accept"]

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
  const onAct = jest.fn(async () => true)
  const view = render(
    <ResultPanel
      title="Report"
      open
      loading
      onOpenChange={jest.fn()}
      actions={REVIEW}
      onAct={onAct}
    />
  )
  expect(screen.queryByRole("button", { name: "Accept" })).not.toBeInTheDocument()

  view.rerender(
    <ResultPanel
      title="Report"
      open
      text="All done"
      onOpenChange={jest.fn()}
      actions={REVIEW}
      onAct={onAct}
    />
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
  const onAct = jest.fn(() => new Promise<boolean>((resolve) => (record = resolve)))
  const onOpenChange = jest.fn()
  render(
    <ResultPanel
      title="Report"
      open
      text="x"
      onOpenChange={onOpenChange}
      actions={REVIEW}
      onAct={onAct}
    />
  )
  const accept = screen.getByRole("button", { name: "Accept" })
  fireEvent.click(accept)
  fireEvent.click(accept)
  expect(onAct).toHaveBeenCalledTimes(1)
  expect(onAct).toHaveBeenCalledWith("accept", undefined)
  expect(onOpenChange).not.toHaveBeenCalled()
  await act(async () => record(true))
  expect(onOpenChange).toHaveBeenCalledWith(false)
})

it("asks what is wrong before it ends the work, and keeps the words when refused", async () => {
  const onAct = jest.fn(async () => false)
  const onOpenChange = jest.fn()
  render(
    <ResultPanel
      title="Report"
      open
      text="x"
      onOpenChange={onOpenChange}
      actions={REVIEW}
      onAct={onAct}
    />
  )
  fireEvent.click(screen.getByRole("button", { name: "Reject and end…" }))
  const confirm = screen.getByRole("button", { name: "Reject and end" })
  const reason = screen.getByLabelText("What is wrong with it?")
  expect(confirm).toBeDisabled()
  fireEvent.change(reason, { target: { value: "   " } })
  expect(confirm).toBeDisabled()
  fireEvent.change(reason, { target: { value: " The totals are wrong " } })
  fireEvent.click(confirm)
  await waitFor(() => expect(onAct).toHaveBeenCalledWith("end", "The totals are wrong"))
  await waitFor(() => expect(confirm).toBeEnabled())
  expect(reason).toHaveValue(" The totals are wrong ")
  expect(onOpenChange).not.toHaveBeenCalled()

  fireEvent.click(screen.getByRole("button", { name: "Back" }))
  expect(screen.getByRole("button", { name: "Accept" })).toBeInTheDocument()
})

it.each([
  ["rework", "Rework…", "What has to change?", "Send back"],
  ["reopen", "Reopen…", "What is left to do?", "Reopen"],
] as const)("needs words to %s", async (action, open, label, confirm) => {
  const onAct = jest.fn(async () => true)
  const onOpenChange = jest.fn()
  render(
    <ResultPanel
      title="Report"
      open
      text="x"
      onOpenChange={onOpenChange}
      actions={[action]}
      onAct={onAct}
    />
  )
  fireEvent.click(screen.getByRole("button", { name: open }))
  expect(screen.getByRole("button", { name: confirm })).toBeDisabled()
  fireEvent.change(screen.getByLabelText(label), { target: { value: "Add the sources" } })
  fireEvent.click(screen.getByRole("button", { name: confirm }))
  await waitFor(() => expect(onAct).toHaveBeenCalledWith(action, "Add the sources"))
  await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
})

it("says before it opens accepted work again that nothing is recalled", () => {
  render(
    <ResultPanel
      title="Report"
      open
      text="x"
      onOpenChange={jest.fn()}
      actions={["reopen"]}
      onAct={jest.fn()}
    />
  )
  fireEvent.click(screen.getByRole("button", { name: "Reopen…" }))
  expect(screen.getByLabelText("What is left to do?")).toHaveAccessibleDescription(
    /Work that already started because of it is not recalled/
  )
})

it("goes on with or without more words", async () => {
  const onAct = jest.fn(async () => false)
  render(
    <ResultPanel
      title="Report"
      open
      text="x"
      onOpenChange={jest.fn()}
      actions={["continue"]}
      onAct={onAct}
    />
  )
  fireEvent.click(screen.getByRole("button", { name: "Continue…" }))
  const go = screen.getByRole("button", { name: "Continue" })
  fireEvent.click(go)
  await waitFor(() => expect(onAct).toHaveBeenCalledWith("continue", undefined))
  await waitFor(() => expect(go).toBeEnabled())
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Skip the tests" } })
  fireEvent.click(go)
  await waitFor(() => expect(onAct).toHaveBeenLastCalledWith("continue", "Skip the tests"))
})

it("drops a decision that is no longer open while its reason is written", () => {
  const props = {
    title: "Report",
    open: true,
    text: "x",
    onOpenChange: jest.fn(),
    onAct: jest.fn(),
  }
  const view = render(<ResultPanel {...props} actions={REVIEW} />)
  fireEvent.click(screen.getByRole("button", { name: "Rework…" }))
  view.rerender(<ResultPanel {...props} actions={["reopen"]} />)
  expect(screen.queryByRole("textbox")).not.toBeInTheDocument()
  expect(screen.getByRole("button", { name: "Reopen…" })).toBeInTheDocument()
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

it("says that the assistant sent it back, and whether a person agreed", () => {
  const by = { kind: "agent" as const, id: "helper" }
  const sentBack = { ...verdict, outcome: "rework" as const, by }
  const view = render(<VerdictLine verdict={sentBack} />)
  expect(view.container).toHaveTextContent(/Sent back by the assistant/)
  expect(view.container).not.toHaveTextContent(/confirmed by a person/)
  view.rerender(<VerdictLine verdict={{ ...sentBack, confirmed: true }} />)
  expect(view.container).toHaveTextContent(/confirmed by a person/)

  const continues = { kind: "rework" as const, by, at: 1, reason: "Add the sources" }
  view.rerender(<ContinuesLine continues={continues} />)
  expect(view.container).toHaveTextContent("The assistant asked for this.")
  view.rerender(<ContinuesLine continues={{ ...continues, confirmed: true }} />)
  expect(view.container).toHaveTextContent("and a person confirmed it")
  view.rerender(<ContinuesLine continues={{ ...continues, by: { kind: "human" } }} />)
  expect(view.container).not.toHaveTextContent("assistant")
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

describe("why a person is asked", () => {
  it("names every reason in one sentence", () => {
    render(<ReviewLine review={{ asked: true, reasons: ["check-failed", "files-changed"] }} />)
    expect(screen.getByTestId("result-review")).toHaveTextContent(
      "Waits for your decision: a check failed, files changed."
    )
  })

  it("says why nobody was asked, as what the run reported", () => {
    render(<ReviewLine review={{ asked: false, reasons: ["no-risk"] }} />)
    expect(screen.getByTestId("result-review")).toHaveTextContent(
      "Passed without asking you: the run reported no changed files, nothing sent outside, nothing done on your desktop and no failed check."
    )
  })

  it("gives way to the decision", () => {
    const review = { asked: true, reasons: ["files-changed"] } as const
    const view = render(<ResultPanel open onOpenChange={jest.fn()} title="Work" review={review} />)
    expect(screen.getByTestId("result-review")).toBeInTheDocument()
    view.rerender(
      <ResultPanel open onOpenChange={jest.fn()} title="Work" review={review} verdict={verdict} />
    )
    expect(screen.queryByTestId("result-review")).toBeNull()
    expect(screen.getByTestId("result-verdict-ended")).toBeInTheDocument()
  })
})

it("says what work goes on from, with what was asked", () => {
  const view = render(
    <ContinuesLine
      continues={{ kind: "rework", by: { kind: "human" }, at: 1, reason: "Add the sources" }}
    />
  )
  expect(screen.getByTestId("result-continues")).toHaveTextContent("Reworks the result before it.")
  expect(screen.getByTestId("result-continues")).toHaveTextContent("Add the sources")
  view.rerender(
    <ContinuesLine
      continues={{ kind: "continue", by: { kind: "human" }, at: 1, newConversation: true }}
    />
  )
  expect(screen.getByTestId("result-continues")).toHaveTextContent(
    /The earlier conversation is gone/
  )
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
    render(<Host text="x" actions={REVIEW} onAct={async () => true} />)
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
