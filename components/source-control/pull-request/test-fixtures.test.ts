import { pullRequestTodos } from "@/lib/github/branch-pull-request"
import { aCheck, aPullRequest, aThread } from "./test-fixtures"

it("starts from a pull request with nothing left to do", () => {
  expect(pullRequestTodos(aPullRequest())).toEqual([])
  expect(
    pullRequestTodos(aPullRequest({ threads: [aThread()], checks: [aCheck({ state: "failed" })] }))
  ).toHaveLength(2)
})
