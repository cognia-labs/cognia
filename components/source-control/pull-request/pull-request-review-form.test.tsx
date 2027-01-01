import { act, fireEvent, render, screen } from "@testing-library/react"
import { useGitStore } from "@/stores/git/git-store"
import type { BranchPullRequest } from "@/lib/github/branch-pull-request"
import { PullRequestReviewForm } from "./pull-request-review-form"
import { aPullRequest, OLD_HEAD } from "./test-fixtures"

const run = jest.fn(async () => true)
const form = (over: Partial<BranchPullRequest> = {}) => (
  <PullRequestReviewForm pullRequest={aPullRequest(over)} writing={null} run={run} />
)
const body = () => screen.getByTestId("pull-request-review-body")
const submit = () => screen.getByTestId("pull-request-review-submit")
const type = (value: string) => fireEvent.change(body(), { target: { value } })

beforeEach(() => {
  run.mockReset().mockResolvedValue(true)
  useGitStore.setState({ commitDraft: {} })
})

it("submits an opinion and starts over", async () => {
  render(form())
  expect(submit()).toBeDisabled()
  type(" Fine. ")
  await act(async () => void fireEvent.click(submit()))
  expect(run).toHaveBeenCalledWith("review", { kind: "review", verdict: "comment", body: "Fine." })
  expect(body()).toHaveValue("")
})

it("keeps the words when it was not submitted", async () => {
  run.mockResolvedValue(false)
  render(form())
  type("No.")
  await act(async () => void fireEvent.keyDown(body(), { key: "Enter", ctrlKey: true }))
  expect(run).toHaveBeenCalledTimes(1)
  expect(body()).toHaveValue("No.")
})

it("asks whether the words still hold once the pull request moved on", async () => {
  const { rerender } = render(form({ headSha: OLD_HEAD }))
  type("Fine.")
  rerender(form())
  expect(screen.getByTestId("pull-request-review-moved")).toHaveTextContent(
    "You wrote this about bbbbbbb. The pull request is at aaaaaaa now."
  )
  expect(submit()).toBeDisabled()
  await act(async () => void fireEvent.keyDown(body(), { key: "Enter", metaKey: true }))
  expect(run).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", { name: "It still holds" }))
  expect(submit()).toBeEnabled()
})

it("takes no verdict from the author, nor on a draft", () => {
  const { rerender } = render(form({ viewerIsAuthor: true }))
  expect(screen.queryByTestId("pull-request-verdict")).toBeNull()
  expect(screen.getByText("You cannot approve your own pull request.")).toBeInTheDocument()
  rerender(form({ draft: true }))
  expect(screen.getByText("A draft takes comments, not verdicts.")).toBeInTheDocument()
  rerender(form())
  expect(screen.getByTestId("pull-request-verdict")).toBeInTheDocument()
})
