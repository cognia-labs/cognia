import { fireEvent, render, screen } from "@testing-library/react"
import type { BranchPullRequest } from "@/lib/github/branch-pull-request"
import { PullRequestOverview } from "./pull-request-overview"
import { aCheck, aPullRequest, aThread, HEAD, OLD_HEAD } from "./test-fixtures"

const run = jest.fn(async () => true)
function show(over: Partial<BranchPullRequest> = {}, localHead = HEAD) {
  render(
    <PullRequestOverview
      pullRequest={aPullRequest(over)}
      localHead={localHead}
      writing={null}
      run={run}
    />
  )
}
beforeEach(() => run.mockClear())

it("names what is left to do", () => {
  show({
    mergeable: "conflicting",
    decision: "changes_requested",
    reviewers: [{ name: "cat", kind: "person", state: "changes_requested", outdated: false }],
    threads: [aThread()],
    checks: [aCheck({ state: "failed", required: true }), aCheck({ name: "b", state: "running" })],
  })
  const todo = screen.getByTestId("pull-request-todo")
  expect([...todo.querySelectorAll("li")].map((row) => row.textContent)).toEqual([
    "It conflicts with main.",
    "Changes requested by cat.",
    "1 discussions are not resolved.",
    "1 checks failed. 1 of them are required.",
    "1 checks are still running.",
  ])
})

it("says when nothing is left, and when the commit here is another one", () => {
  show({}, OLD_HEAD)
  expect(screen.getByTestId("pull-request-todo-none")).toHaveTextContent("It can be merged")
  expect(screen.getByTestId("pull-request-local-differs")).toHaveTextContent(
    "Your branch here is at bbbbbbb, the pull request at aaaaaaa."
  )
})

it("queues what is ready, and shows its place", () => {
  show({ queue: { entry: null } })
  fireEvent.click(screen.getByTestId("pull-request-enqueue"))
  expect(run).toHaveBeenCalledWith("enqueue", { kind: "enqueue" })
})

it("follows its place in the queue and leaves it", () => {
  show({
    queue: { entry: { id: "E", position: 2, state: "checking", estimatedSeconds: 290 } },
  })
  expect(screen.getByTestId("pull-request-queue")).toHaveTextContent(
    "Number 2 in the merge queue, checks are running. About 5 minutes to go."
  )
  expect(screen.queryByTestId("pull-request-enqueue")).toBeNull()
  fireEvent.click(screen.getByTestId("pull-request-dequeue"))
  expect(run).toHaveBeenCalledWith("dequeue", { kind: "dequeue" })
})

it("does not queue what GitHub would refuse, and marks a draft ready", () => {
  show({ queue: { entry: null }, draft: true })
  expect(screen.queryByTestId("pull-request-enqueue")).toBeNull()
  expect(screen.getByTestId("pull-request-state")).toHaveTextContent("Draft")
  fireEvent.click(screen.getByTestId("pull-request-ready"))
  expect(run).toHaveBeenCalledWith("ready", { kind: "ready" })
})

it("asks for nothing once it is merged", () => {
  show({ state: "merged", draft: true, threads: [aThread()] })
  expect(screen.getByTestId("pull-request-state")).toHaveTextContent("Merged")
  expect(screen.queryByTestId("pull-request-todo")).toBeNull()
  expect(screen.queryByRole("button")).toBeNull()
})
