import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { IssueRun } from "@cognia/plugin-contract/types/issues/index"

let mockWait: string | null = null
let mockStored: unknown
jest.mock("@/hooks/data", () => ({
  useClientLiveQuery: (query: () => unknown, _deps: unknown[], initial: unknown) => {
    void query()
    return initial === null ? mockWait : mockStored
  },
}))
const send = jest.fn()
let mockRemote = false
jest.mock("@/hooks/agents/use-agent-task-gesture", () => ({
  useAgentTaskGesture: () => ({
    send,
    remote: mockRemote,
    hostName: "Studio",
    hostLabel: "Studio",
  }),
}))
const mockListAttempts = jest.fn(async () => [])
jest.mock("@/lib/db/agent-tasks", () => ({
  getAgentTask: jest.fn(async () => undefined),
  listAgentTaskAttempts: () => mockListAttempts(),
}))
const mockRefresh = jest.fn(async (_options: unknown) => undefined)
jest.mock("@/lib/issues/accepted-pull-requests", () => ({
  ACCEPTED_PULL_REQUEST_OPEN_READ_MS: 60_000,
  refreshAcceptedPullRequests: (options: unknown) => mockRefresh(options),
}))
const mockJudge = jest.fn()
jest.mock("@/lib/issues/verdict", () => ({
  acceptedIssueWait: jest.fn(async () => null),
  judgeIssueRunResult: (...args: unknown[]) => mockJudge(...args),
}))
jest.mock("@/lib/issues/run/agent-task-adapter", () => ({
  sessionHref: (id: string) => `/?session=${id}`,
}))
jest.mock("@/components/chat/markdown-renderer", () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
}))
jest.mock("../deliverables/issue-run-artifact-link", () => ({
  IssueRunArtifactLink: ({ artifact }: { artifact: { label: string } }) => <i>{artifact.label}</i>,
}))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

import { toast } from "sonner"
import { IssueRunResult } from "./issue-run-result"

type IssueProp = React.ComponentProps<typeof IssueRunResult>["issue"]
const issue: IssueProp = {
  id: "iss-1",
  identifier: "MERC-1",
  title: "Fix it",
  statusCategory: "started",
}
const run = (over: Partial<IssueRun> = {}): IssueRun => ({
  id: "run-1",
  issueId: "iss-1",
  projectId: "w1",
  adapterId: "agent-team",
  kind: "agent-team",
  targetId: "team-1",
  status: "succeeded",
  by: { kind: "human" },
  startedAt: 2,
  updatedAt: 2,
  artifacts: [{ label: "Squad run", href: "/squads" }],
  summary: "Fixed the login",
  ...over,
})
const taskRun = run({ adapterId: "agent-task", kind: "agent-task", targetId: "task-1" })

beforeEach(() => {
  jest.clearAllMocks()
  mockWait = null
  mockStored = undefined
  mockRemote = false
  mockJudge.mockResolvedValue({ ok: true, issue: { id: "iss-1", wait: null } })
  send.mockResolvedValue({ ok: true, remote: true })
})

it("asks for a decision on the latest run and records it on that run", async () => {
  render(<IssueRunResult issue={issue} runs={[run(), run({ id: "old", startedAt: 1 })]} />)
  expect(screen.getByText("A result is waiting for your decision.")).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "Review result" }))
  expect(screen.getByTestId("result-panel-text")).toHaveTextContent("Fixed the login")
  expect(screen.getByText("Squad run")).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "Accept" }))
  await waitFor(() =>
    expect(mockJudge).toHaveBeenCalledWith({
      runId: "run-1",
      outcome: "accepted",
      by: { kind: "human" },
    })
  )
  expect(toast.success).toHaveBeenCalledWith("Result accepted.")
})

it("shows the whole answer of a board task's run, not its excerpt", () => {
  mockStored = {
    task: { id: "task-1", agentId: "a" },
    attempt: {
      id: "attempt-1",
      result: JSON.stringify({ text: "The whole answer", sessionId: "s1" }),
    },
  }
  render(<IssueRunResult issue={issue} runs={[taskRun]} />)
  // The attempts are read when the result is opened, not with the issue.
  expect(mockListAttempts).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", { name: "Review result" }))
  expect(mockListAttempts).toHaveBeenCalled()
  expect(screen.getByTestId("result-panel-text")).toHaveTextContent("The whole answer")
  expect(screen.getByTestId("result-panel-conversation")).toHaveAttribute("href", "/?session=s1")
})

it("links each thing the run left once", () => {
  mockStored = {
    task: { id: "task-1", agentId: "a" },
    attempt: { id: "attempt-1", result: JSON.stringify({ text: "Done", sessionId: "s1" }) },
  }
  const artifacts = [
    { label: "Session (attempt 1)", href: "/?session=s1", createdAt: 1 },
    { label: "Pull request 7", href: "https://github.com/acme/app/pull/7", createdAt: 1 },
  ]
  render(<IssueRunResult issue={issue} runs={[{ ...taskRun, artifacts }]} />)
  fireEvent.click(screen.getByRole("button", { name: "Review result" }))
  expect(screen.getByTestId("result-panel-conversation")).toBeInTheDocument()
  expect(screen.getByText("Pull request 7")).toBeInTheDocument()
  expect(screen.queryByText("Session (attempt 1)")).not.toBeInTheDocument()
})

it("says when it only has the start of a result", () => {
  render(<IssueRunResult issue={issue} runs={[run({ summary: "x".repeat(500) })]} />)
  fireEvent.click(screen.getByRole("button", { name: "Review result" }))
  expect(screen.getByText(/This is only the start of the result/)).toBeInTheDocument()
})

it.each([
  ["merge", "Accepted. The issue completes when the pull request is merged."],
  ["pull-request-closed", "Accepted, but the pull request was closed without merging."],
])("says what an accepted issue waits for: %s", (wait, text) => {
  mockWait = wait
  const verdict = { outcome: "accepted" as const, by: { kind: "human" as const }, at: 3 }
  render(
    <IssueRunResult
      issue={{ ...issue, acceptedResult: { runId: "run-1", by: { kind: "human" }, at: 3 } }}
      runs={[run({ verdict })]}
    />
  )
  expect(screen.getByTestId(`issue-run-result-${wait}`)).toHaveTextContent(text)
  expect(screen.getByTestId("result-verdict-accepted")).toBeInTheDocument()
  expect(mockRefresh).toHaveBeenCalledWith({ issueId: "iss-1", minIntervalMs: 60_000 })
  fireEvent.click(screen.getByRole("button", { name: "View result" }))
  expect(screen.queryByRole("button", { name: "Accept" })).not.toBeInTheDocument()
})

it("says why a decision was not taken and keeps the panel open", async () => {
  mockJudge.mockResolvedValue({ ok: false, reason: "expired" })
  render(<IssueRunResult issue={issue} runs={[run()]} />)
  fireEvent.click(screen.getByRole("button", { name: "Review result" }))
  fireEvent.click(screen.getByRole("button", { name: "Accept" }))
  await waitFor(() =>
    expect(toast.error).toHaveBeenCalledWith(
      "There is a newer result, or this one was already decided. Look at it again."
    )
  )
  expect(screen.getByRole("dialog")).toBeInTheDocument()

  mockJudge.mockRejectedValue(new Error("disk full"))
  fireEvent.click(screen.getByRole("button", { name: "Accept" }))
  await waitFor(() =>
    expect(toast.error).toHaveBeenLastCalledWith("The decision was not saved. Try again.")
  )
})

it("keeps asking about the delivered result after a run that brought nothing", () => {
  render(
    <IssueRunResult
      issue={issue}
      runs={[run({ id: "later", startedAt: 3, status: "failed", summary: "No model" }), run()]}
    />
  )
  fireEvent.click(screen.getByRole("button", { name: "Review result" }))
  expect(screen.getByTestId("result-panel-text")).toHaveTextContent("Fixed the login")
})

it("steps aside while another run is at work", () => {
  render(
    <IssueRunResult
      issue={issue}
      runs={[run({ id: "now", startedAt: 3, status: "running" }), run()]}
    />
  )
  expect(screen.queryByTestId("issue-run-result")).not.toBeInTheDocument()
})

it("says it is looking when nobody read the pull request yet", async () => {
  mockJudge.mockResolvedValue({ ok: true, issue: { id: "iss-1", wait: "merge-unknown" } })
  render(<IssueRunResult issue={issue} runs={[run()]} />)
  fireEvent.click(screen.getByRole("button", { name: "Review result" }))
  fireEvent.click(screen.getByRole("button", { name: "Accept" }))
  await waitFor(() =>
    expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/pull request/))
  )
})

it("asks nothing for work that is running, failed, under a delivery or on a finished issue", () => {
  for (const [latest, over] of [
    [run({ status: "running" }), {}],
    [run({ status: "failed" }), {}],
    [run({ parentRunId: "delivery" }), {}],
    [run({ checkedIn: true }), {}],
    [run(), { statusCategory: "completed" }],
  ] as [IssueRun, Partial<IssueProp>][]) {
    const view = render(<IssueRunResult issue={{ ...issue, ...over }} runs={[latest]} />)
    expect(screen.queryByTestId("issue-run-result")).not.toBeInTheDocument()
    view.unmount()
  }
  render(<IssueRunResult issue={issue} runs={[]} />)
  expect(screen.queryByTestId("issue-run-result")).not.toBeInTheDocument()
})

describe("on a device that holds a copy of the issue", () => {
  beforeEach(() => {
    mockRemote = true
  })

  it("sends the decision about the attempt it shows", async () => {
    const task = { id: "task-1", agentId: "a" }
    mockStored = { task, attempt: { id: "attempt-1", result: "Answer" } }
    render(<IssueRunResult issue={issue} runs={[taskRun]} />)
    fireEvent.click(screen.getByRole("button", { name: "Review result" }))
    fireEvent.click(screen.getByRole("button", { name: "Accept" }))
    await waitFor(() =>
      expect(send).toHaveBeenCalledWith(task, {
        kind: "judge",
        attemptId: "attempt-1",
        outcome: "accepted",
      })
    )
    expect(mockJudge).not.toHaveBeenCalled()
  })

  it("says so when the task behind the run is gone", async () => {
    mockStored = { task: undefined, attempt: undefined }
    render(<IssueRunResult issue={issue} runs={[taskRun]} />)
    fireEvent.click(screen.getByRole("button", { name: "Review result" }))
    fireEvent.click(screen.getByRole("button", { name: "Accept" }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("The run no longer exists."))
    expect(send).not.toHaveBeenCalled()
  })

  it("points to the computer for a run it has no command for", () => {
    render(<IssueRunResult issue={issue} runs={[run()]} />)
    fireEvent.click(screen.getByRole("button", { name: "Review result" }))
    expect(screen.queryByRole("button", { name: "Accept" })).not.toBeInTheDocument()
    expect(
      screen.getByText("Accept this result on the computer that keeps the issue.")
    ).toBeInTheDocument()
  })
})
