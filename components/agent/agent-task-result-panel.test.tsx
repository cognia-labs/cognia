import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { AgentTask, AgentTaskAttempt } from "@/types/agent/agent-task"

const useLiveQueryMock = jest.fn()
jest.mock("dexie-react-hooks", () => ({ useLiveQuery: () => useLiveQueryMock() }))
jest.mock("@/lib/db/agent-tasks", () => ({ listAgentTaskAttempts: jest.fn() }))
jest.mock("@/lib/issues/run/agent-task-adapter", () => ({
  sessionHref: (id: string) => `/?session=${id}`,
}))
jest.mock("@/components/chat/markdown-renderer", () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
}))
jest.mock("./attempt-evidence", () => ({
  AttemptEvidence: ({
    attempt,
    remoteHostName,
  }: {
    attempt: { executionRunId: string }
    remoteHostName?: string
  }) => (
    <p data-testid="attempt-evidence">
      {attempt.executionRunId}@{remoteHostName ?? "here"}
    </p>
  ),
}))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

import { toast } from "sonner"
import { AgentTaskResultPanel } from "./agent-task-result-panel"

const task = {
  id: "task-1",
  agentId: "agent-1",
  title: "Research",
  status: "review",
  comments: [],
} as unknown as AgentTask

function attempt(no: number, over: Partial<AgentTaskAttempt> = {}): AgentTaskAttempt {
  return {
    id: `attempt-${no}`,
    taskId: "task-1",
    agentId: "agent-1",
    attemptNo: no,
    status: "review",
    result: JSON.stringify({ text: `Result ${no}`, sessionId: `s${no}` }),
    createdAt: no,
    updatedAt: no,
    ...over,
  }
}

const send = jest.fn()
const panel = (over: Partial<React.ComponentProps<typeof AgentTaskResultPanel>> = {}) => (
  <AgentTaskResultPanel task={task} open onOpenChange={jest.fn()} send={send} {...over} />
)

beforeEach(() => {
  jest.clearAllMocks()
  useLiveQueryMock.mockReturnValue([attempt(1)])
  send.mockResolvedValue({ ok: true })
})

it("shows what the Agent said, not the stored envelope, and judges that attempt", async () => {
  render(panel())
  expect(screen.getByTestId("result-panel-text")).toHaveTextContent(/^Result 1$/)
  expect(screen.getByTestId("result-panel-conversation")).toHaveAttribute("href", "/?session=s1")
  expect(screen.getByText("Attempt 1: Review")).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "Accept" }))
  await waitFor(() =>
    expect(send).toHaveBeenCalledWith(task, {
      kind: "judge",
      attemptId: "attempt-1",
      outcome: "accepted",
    })
  )
  expect(toast.success).toHaveBeenCalledWith("Result accepted.")
})

it("leads back to the conversation whose assistant started the task", () => {
  const view = render(panel())
  expect(screen.queryByText(/Started by the assistant/)).not.toBeInTheDocument()
  view.rerender(panel({ task: { ...task, dispatchedBy: { sessionId: "chat-1" } } }))
  expect(screen.getByRole("link", { name: /Started by the assistant/ })).toHaveAttribute(
    "href",
    "/?session=chat-1"
  )
  view.rerender(
    panel({ task: { ...task, dispatchedBy: { sessionId: "chat-1", callId: "call-1" } } })
  )
  expect(screen.getByRole("link", { name: "Handed over in a voice call" })).toHaveAttribute(
    "href",
    "/?session=chat-1"
  )
})

it("says why it asks about the attempt it shows", () => {
  useLiveQueryMock.mockReturnValue([
    attempt(1, { review: { asked: true, reasons: ["sent-outside"] } }),
  ])
  render(panel())
  expect(screen.getByTestId("result-review")).toHaveTextContent("something was sent outside")
})

it("stays on the attempt it opened with and offers the newer one", () => {
  const view = render(panel())
  useLiveQueryMock.mockReturnValue([attempt(1, { status: "failed" }), attempt(2)])
  view.rerender(panel())
  expect(screen.getByTestId("result-panel-text")).toHaveTextContent("Result 1")
  expect(screen.getByTestId("result-panel-superseded")).toHaveTextContent("Attempt 2 is newer")
  expect(screen.queryByRole("button", { name: "Accept" })).not.toBeInTheDocument()

  fireEvent.click(screen.getByRole("button", { name: "Show latest" }))
  expect(screen.getByTestId("result-panel-text")).toHaveTextContent("Result 2")
  fireEvent.click(screen.getByRole("button", { name: "Accept" }))
  expect(send).toHaveBeenCalledWith(task, expect.objectContaining({ attemptId: "attempt-2" }))
})

it("says what an accepted issue still waits for", async () => {
  send.mockResolvedValue({ ok: true, issue: { id: "iss-1", wait: "merge" } })
  render(panel())
  fireEvent.click(screen.getByRole("button", { name: "Accept" }))
  await waitFor(() =>
    expect(toast.success).toHaveBeenCalledWith(
      "Accepted. The issue completes when the pull request is merged."
    )
  )
})

it("leaves the announcement to the gesture when another computer did it", async () => {
  send.mockResolvedValue({ ok: true, remote: true })
  const onOpenChange = jest.fn()
  render(panel({ onOpenChange }))
  fireEvent.click(screen.getByRole("button", { name: "Accept" }))
  await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
  expect(toast.success).not.toHaveBeenCalled()
})

it("shows an older attempt with its verdict and nothing to decide", () => {
  useLiveQueryMock.mockReturnValue([
    attempt(1, {
      status: "failed",
      errorMessage: "ignored once a person decided",
      verdict: { outcome: "ended", by: { kind: "human" }, at: 1, reason: "Wrong totals" },
    }),
    attempt(2, { status: "running", result: undefined }),
  ])
  render(panel({ attemptId: "attempt-1", task: { ...task, status: "in_progress" } }))
  expect(screen.getByTestId("result-verdict-ended")).toHaveTextContent("Wrong totals")
  expect(screen.queryByTestId("result-panel-error")).not.toBeInTheDocument()
  expect(screen.queryByRole("button", { name: "Accept" })).not.toBeInTheDocument()
})

it("says why an attempt failed, and waits for the attempts to load", () => {
  useLiveQueryMock.mockReturnValue(undefined)
  const view = render(panel())
  expect(screen.getByText("Loading the result…")).toBeInTheDocument()
  useLiveQueryMock.mockReturnValue([
    attempt(1, { status: "failed", result: undefined, errorMessage: "Out of credit" }),
  ])
  view.rerender(panel({ task: { ...task, status: "failed" } }))
  expect(screen.getByTestId("result-panel-error")).toHaveTextContent("Out of credit")
})

it.each([
  ["failed", "agent_result_not_saved", "The work is done, but saving it failed."],
  ["interrupted", "agent_delivery_uncertain", "The instruction was sent"],
  ["interrupted", "execution_missing", "The app closed"],
  ["failed", "agent_turn_incomplete", "The Agent stopped before it finished."],
  ["failed", "agent_stop_unconfirmed", "nothing shows that it did"],
] as const)(
  "says what a person has to know about an attempt that %s (%s)",
  (status, code, text) => {
    useLiveQueryMock.mockReturnValue([
      attempt(1, { status, result: undefined, errorCode: code, errorMessage: "disk full" }),
    ])
    render(panel({ task: { ...task, status: "failed" } }))
    expect(screen.getByTestId("result-panel-error")).toHaveTextContent(text)
    expect(screen.getByTestId("result-panel-error")).toHaveTextContent("disk full")
  }
)

it("shows what the attempt did, from the run it ran as", () => {
  useLiveQueryMock.mockReturnValue([attempt(1, { executionRunId: "execution:attempt-1" })])
  const view = render(panel())
  expect(screen.getByTestId("attempt-evidence")).toHaveTextContent("execution:attempt-1@here")
  view.rerender(panel({ remoteHostName: "Studio" }))
  expect(screen.getByTestId("attempt-evidence")).toHaveTextContent("@Studio")
  // An attempt from before every attempt had a run.
  useLiveQueryMock.mockReturnValue([attempt(1)])
  view.rerender(panel())
  expect(screen.queryByTestId("attempt-evidence")).not.toBeInTheDocument()
})

it("says a running attempt has no result yet, not that the Agent said nothing", () => {
  useLiveQueryMock.mockReturnValue([attempt(1, { status: "running", result: undefined })])
  render(panel())
  expect(screen.getByTestId("result-panel-empty")).toHaveTextContent("Still running.")
})

it("sends a result back with the reason, as another attempt", async () => {
  send.mockResolvedValue({ ok: true, start: "running" })
  render(panel())
  fireEvent.click(screen.getByRole("button", { name: "Rework…" }))
  fireEvent.change(screen.getByLabelText("What has to change?"), {
    target: { value: "Add the sources" },
  })
  fireEvent.click(screen.getByRole("button", { name: "Send back" }))
  await waitFor(() =>
    expect(send).toHaveBeenCalledWith(task, {
      kind: "continue",
      as: "rework",
      attemptId: "attempt-1",
      reason: "Add the sources",
    })
  )
  expect(toast.success).toHaveBeenCalledWith("The Agent is working on it again.")
})

it.each([
  ["paused", "paused", ["Continue…"]],
  ["failed", "interrupted", ["Continue…"]],
  ["completed", "completed", ["Reopen…"]],
  ["review", "review", ["Reject and end…", "Rework…", "Accept"]],
  ["pending", "failed", []],
  ["cancelled", "cancelled", []],
] as const)("offers what a person can do with a %s task", (status, attemptStatus, names) => {
  useLiveQueryMock.mockReturnValue([attempt(1, { status: attemptStatus })])
  render(panel({ task: { ...task, status } }))
  for (const name of ["Continue…", "Reopen…", "Reject and end…", "Rework…", "Accept"]) {
    const button = screen.queryByRole("button", { name })
    if ((names as readonly string[]).includes(name)) expect(button).toBeInTheDocument()
    else expect(button).not.toBeInTheDocument()
  }
})

it("leaves work under a delivery to that delivery", () => {
  useLiveQueryMock.mockReturnValue([attempt(1, { status: "completed" })])
  render(panel({ task: { ...task, status: "completed", parentRunId: "root" } }))
  expect(screen.queryByRole("button", { name: "Reopen…" })).not.toBeInTheDocument()
})

it("shows every round of a result that was sent back twice", () => {
  const by = { kind: "human" as const }
  const back = (reason: string) => ({ outcome: "rework" as const, by, at: 1, reason })
  const goesOn = (no: number, reason: string) => ({
    attemptId: `attempt-${no}`,
    kind: "rework" as const,
    by,
    at: 1,
    reason,
  })
  useLiveQueryMock.mockReturnValue([
    attempt(1, { status: "failed", verdict: back("Add sources") }),
    attempt(2, {
      status: "failed",
      verdict: back("Shorter"),
      continues: goesOn(1, "Add sources"),
    }),
    attempt(3, { continues: goesOn(2, "Shorter") }),
  ])
  for (const [no, came, decided] of [
    [1, null, "Add sources"],
    [2, "Add sources", "Shorter"],
    [3, "Shorter", null],
  ] as const) {
    const view = render(panel({ attemptId: `attempt-${no}` }))
    expect(screen.getByTestId("result-panel-text")).toHaveTextContent(`Result ${no}`)
    if (came) expect(screen.getByTestId("result-continues")).toHaveTextContent(came)
    else expect(screen.queryByTestId("result-continues")).not.toBeInTheDocument()
    if (decided) expect(screen.getByTestId("result-verdict-rework")).toHaveTextContent(decided)
    else expect(screen.queryByTestId("result-verdict-rework")).not.toBeInTheDocument()
    view.unmount()
  }
})
