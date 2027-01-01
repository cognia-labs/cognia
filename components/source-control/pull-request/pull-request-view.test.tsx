jest.mock("@/components/chat/markdown-renderer", () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <p>{content}</p>,
}))
const toastError = jest.fn()
jest.mock("sonner", () => ({ toast: { error: (text: string) => toastError(text) } }))
jest.mock("@/lib/git/commands", () => ({
  ...jest.requireActual("@/lib/git/commands"),
  gitLog: jest.fn(async () => []),
}))

import { act, fireEvent, render, screen } from "@testing-library/react"
import type { BranchPullRequestState } from "@/hooks/scm/use-branch-pull-request"
import type { BranchPullRequest } from "@/lib/github/branch-pull-request"
import type { BranchPullRequestView } from "@/lib/scm/branch-pull-request"
import type { GitStatus } from "@cognia/plugin-contract/types/git/index"
import { PullRequestView } from "./pull-request-view"
import { aComment, aPullRequest, aThread, HEAD, OLD_HEAD } from "./test-fixtures"

const proposal = {
  repository: "acme/app",
  baseBranch: "main",
  target: { remote: "origin", targetRef: "refs/heads/feature", sourceOid: HEAD, remoteOid: HEAD },
}
const found = (over: Partial<BranchPullRequest> = {}) =>
  ({ kind: "found", pullRequest: aPullRequest(over), ...proposal }) as BranchPullRequestView

const actions = {
  refresh: jest.fn(async () => undefined),
  write: jest.fn(async (): Promise<string | null> => null),
  open: jest.fn(),
  searchReviewers: jest.fn(async () => []),
}
let state: Partial<BranchPullRequestState>
const usePullRequest = jest.fn(
  () => ({ view: null, error: null, loading: false, writing: null, ...actions, ...state }) as never
)
const view = (onReviewChanges?: () => void) => (
  <PullRequestView
    rootDir="/repo"
    status={{ branch: "feature", headOid: HEAD } as GitStatus}
    usePullRequest={usePullRequest}
    onReviewChanges={onReviewChanges}
  />
)

beforeEach(() => {
  jest.clearAllMocks()
  state = {}
})

it("follows the branch and the commit that are checked out", () => {
  render(view())
  expect(usePullRequest).toHaveBeenCalledWith({
    rootDir: "/repo",
    branch: "feature",
    headOid: HEAD,
  })
  expect(screen.getByRole("status", { name: "Reading the pull request" })).toBeInTheDocument()
})

it("says why it could not be read, and keeps what it has when that happens later", () => {
  state = { error: "offline" }
  const { rerender } = render(view())
  expect(screen.getByTestId("sc-read-error")).toHaveTextContent("offline")
  fireEvent.click(screen.getByTestId("sc-read-error-retry"))
  expect(actions.refresh).toHaveBeenCalled()
  state = { error: "offline", view: found() }
  rerender(view())
  expect(screen.getByRole("link", { name: "Add the thing #12" })).toBeInTheDocument()
  expect(screen.getByTestId("sc-read-error")).toBeInTheDocument()
})

it.each([
  [{ kind: "no_branch" }, "No branch is checked out"],
  [{ kind: "no_remote" }, "Nowhere to push yet"],
  [{ kind: "no_repository", remote: "origin" }, "Not a GitHub repository"],
  [{ kind: "no_credentials", repository: "acme/app" }, "Connect GitHub"],
  [{ kind: "default_branch", repository: "acme/app", branch: "main" }, "This is main"],
] as [BranchPullRequestView, string][])("explains %j", (shown, title) => {
  state = { view: shown }
  render(view())
  expect(screen.getByText(title)).toBeInTheDocument()
})

it("offers to open one when there is none", async () => {
  state = { view: { kind: "none", ...proposal } as BranchPullRequestView }
  render(view())
  await act(async () => {})
  expect(screen.getByTestId("pull-request-create")).toBeInTheDocument()
})

it("shows all of it, and opens the review of the change", () => {
  const review = jest.fn()
  state = {
    view: found({
      body: "Because.",
      threads: [aThread()],
      remarks: [{ ...aComment({ id: "R" }), review: "changes_requested" }],
    }),
  }
  render(view(review))
  for (const part of ["description", "checks", "reviewers", "threads", "remarks", "review"]) {
    expect(screen.getByTestId(`pull-request-${part}`)).toBeInTheDocument()
  }
  expect(screen.getByTestId("pull-request-remarks")).toHaveTextContent("Changes requested")
  fireEvent.click(screen.getByTestId("pull-request-review-changes"))
  expect(review).toHaveBeenCalled()
})

it("says that a write failed and why", async () => {
  actions.write.mockResolvedValueOnce("no permission")
  state = { view: found({ threads: [aThread()] }) }
  render(view())
  await act(async () => void fireEvent.click(screen.getByTestId("pull-request-resolve-T1")))
  expect(actions.write).toHaveBeenCalledWith("resolve:T1", {
    kind: "resolve",
    threadId: "T1",
    resolved: true,
  })
  expect(toastError).toHaveBeenCalledWith("The discussion was not changed: no permission")
})

it("tells the reader that the pull request moved on", () => {
  state = { view: found({ headSha: OLD_HEAD }) }
  const { rerender } = render(view())
  expect(screen.queryByTestId("pull-request-moved")).toBeNull()
  state = { view: found() }
  rerender(view())
  expect(screen.getByTestId("pull-request-moved")).toHaveTextContent("from bbbbbbb to aaaaaaa")
})

it("offers another one once this is merged and the branch went on", async () => {
  state = { view: found({ state: "merged" }) }
  const { rerender } = render(view())
  expect(screen.queryByTestId("pull-request-review")).toBeNull()
  // Nothing new to propose.
  expect(screen.queryByTestId("pull-request-open-another")).toBeNull()
  state = { view: found({ state: "merged", headSha: OLD_HEAD }) }
  rerender(view())
  await act(async () => void fireEvent.click(screen.getByTestId("pull-request-open-another")))
  expect(screen.getByTestId("pull-request-create")).toHaveTextContent("feature into main")
})
