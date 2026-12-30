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
