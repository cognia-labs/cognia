import { GITHUB_DOT_COM } from "@/lib/github/host"
import type { Issue, IssueExternalRef } from "@cognia/plugin-contract/types/issues/index"
import {
  __resetAcceptedPullRequestReadsForTesting,
  refreshAcceptedPullRequests,
} from "./accepted-pull-requests"

beforeEach(__resetAcceptedPullRequestReadsForTesting)

const ref = (n: number, meta?: IssueExternalRef["meta"]): IssueExternalRef => ({
  provider: "github-pr",
  externalId: `o/r#${n}`,
  url: `https://github.com/o/r/pull/${n}`,
  ...(meta ? { meta } : {}),
})
const issue = (id: string, externalRefs: IssueExternalRef[]) => ({ id, externalRefs }) as Issue

function setup(issues: Issue[], answer: unknown = { state: "closed", merged_at: "2026-01-01" }) {
  const request = jest.fn(async () => ({ data: answer }))
  const record = jest.fn(async () => true)
  return {
    request,
    record,
    deps: {
      listIssues: async () => issues,
      resolveHost: async () => GITHUB_DOT_COM,
      resolveOctokit: async () => ({ request }) as never,
      record: record as never,
    },
  }
}

it("records what GitHub says about a pull request no sync observes", async () => {
  const { deps, record, request } = setup([issue("i1", [ref(1)])])
  await expect(refreshAcceptedPullRequests({ deps, now: 1 })).resolves.toBe(1)
  expect(request).toHaveBeenCalledWith(
    "GET /repos/{owner}/{repo}/pulls/{pull_number}",
    expect.objectContaining({ owner: "o", repo: "r", pull_number: 1 })
  )
  expect(record).toHaveBeenCalledWith("i1", "o/r#1", "merged", {
    kind: "agent",
    id: "sync:github",
  })
})

it("asks about one pull request once per interval, and again when the issue is opened", async () => {
  const { deps, request } = setup([issue("i1", [ref(1)])], { state: "open" })
  await refreshAcceptedPullRequests({ deps, now: 1_000 })
  await refreshAcceptedPullRequests({ deps, now: 61_000 })
  expect(request).toHaveBeenCalledTimes(1)
  await refreshAcceptedPullRequests({ deps, now: 61_000, issueId: "i1", minIntervalMs: 60_000 })
  expect(request).toHaveBeenCalledTimes(2)
})

it("leaves settled pull requests and those a bound repository reports", async () => {
  const { deps, request } = setup([
    issue("i1", [ref(1, { prState: "merged" }), ref(2, { prState: "closed" })]),
    issue("i2", [ref(3, { binding: "b" })]),
  ])
  await expect(refreshAcceptedPullRequests({ deps })).resolves.toBe(0)
  expect(request).not.toHaveBeenCalled()
})

it("keeps the last known state when nothing can read the repository", async () => {
  const { deps, record } = setup([issue("i1", [ref(1)])])
  await expect(
    refreshAcceptedPullRequests({ deps: { ...deps, resolveOctokit: async () => null }, now: 1 })
  ).resolves.toBe(0)
  await expect(
    refreshAcceptedPullRequests({
      now: 1e9,
      deps: {
        ...deps,
        resolveOctokit: async () =>
          ({ request: async () => Promise.reject(new Error("offline")) }) as never,
      },
    })
  ).resolves.toBe(0)
  expect(record).not.toHaveBeenCalled()
})
