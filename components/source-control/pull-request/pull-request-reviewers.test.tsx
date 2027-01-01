import { act, fireEvent, render, screen } from "@testing-library/react"
import type { BranchPullRequest } from "@/lib/github/branch-pull-request"
import { PullRequestReviewers } from "./pull-request-reviewers"
import { aPullRequest } from "./test-fixtures"

const settle = () => act(async () => void (await jest.advanceTimersByTimeAsync(300)))

function show(over: Partial<BranchPullRequest> = {}, search = jest.fn(async () => ["bob", "ann"])) {
  const onRequest = jest.fn()
  const pullRequest = aPullRequest({
    reviewers: [
      { name: "cat", kind: "person", state: "approved", outdated: true },
      { name: "core", kind: "team", state: "requested", outdated: false },
    ],
    suggestedReviewers: ["fay", "core"],
    ...over,
  })
  render(
    <PullRequestReviewers
      pullRequest={pullRequest}
      writing={null}
      onRequest={onRequest}
      search={search}
    />
  )
  return { onRequest, search }
}

beforeEach(() => jest.useFakeTimers())
afterEach(() => jest.useRealTimers())

it("says what each one stands for, and asks again", () => {
  const { onRequest } = show()
  expect(screen.getByTestId("pull-request-reviewer-cat")).toHaveTextContent(
    "Older commit ·Approved"
  )
  expect(screen.getByTestId("pull-request-reviewer-core")).toHaveTextContent("TeamWaiting")
  // Someone who is asked already cannot be asked again.
  expect(screen.queryByRole("button", { name: "Ask core again" })).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: "Ask cat again" }))
  expect(onRequest).toHaveBeenCalledWith(expect.objectContaining({ name: "cat", kind: "person" }))
})

it("offers suggestions first, then the people GitHub finds", async () => {
  const { onRequest, search } = show()
  fireEvent.click(screen.getByTestId("pull-request-ask-reviewer"))
  await settle()
  const offered = () => screen.getAllByRole("option").map((option) => option.textContent)
  // Not the author, nor who was asked.
  expect(offered()).toEqual(["fay", "bob"])
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "bo" } })
  await settle()
  expect(search).toHaveBeenLastCalledWith("bo")
  expect(offered()).toEqual(["bob"])
  fireEvent.click(screen.getByRole("option", { name: "bob" }))
  expect(onRequest).toHaveBeenCalledWith({ name: "bob", kind: "person" })
})

it("says why the search failed", async () => {
  show(
    { suggestedReviewers: [] },
    jest.fn(async () => Promise.reject(new Error("rate limited")))
  )
  fireEvent.click(screen.getByTestId("pull-request-ask-reviewer"))
  await settle()
  expect(screen.getByText("rate limited")).toBeInTheDocument()
})

it("asks nobody where that is not allowed", () => {
  show({ viewerCanUpdate: false })
  expect(screen.queryByTestId("pull-request-ask-reviewer")).toBeNull()
  expect(screen.queryByRole("button", { name: "Ask cat again" })).toBeNull()
})
