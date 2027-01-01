jest.mock("@/lib/github/branch-pull-request", () => ({
  ...jest.requireActual("@/lib/github/branch-pull-request"),
  readBranchPullRequest: jest.fn(),
  replyToThread: jest.fn(async () => undefined),
  setThreadResolved: jest.fn(async () => undefined),
  submitReview: jest.fn(async () => undefined),
  requestReview: jest.fn(async () => undefined),
  markReadyForReview: jest.fn(async () => undefined),
  enqueuePullRequest: jest.fn(async () => undefined),
  dequeuePullRequest: jest.fn(async () => undefined),
  searchReviewers: jest.fn(async () => ["bob"]),
}))
jest.mock("./pull-request", () => ({
  ...jest.requireActual("./pull-request"),
  openBranchPullRequest: jest.fn(async () => ({ outcome: "refused", reason: "head_mismatch" })),
}))

import * as github from "@/lib/github/branch-pull-request"
import { GITHUB_DOT_COM } from "@/lib/github/host"
import type { GitPushTarget, GitRemote } from "@cognia/plugin-contract/types/git/index"
import {
  createBranchPullRequestSession,
  type BranchPullRequestSessionDeps,
  type PullRequestWrite,
} from "./branch-pull-request"
import { openBranchPullRequest } from "./pull-request"

const read = jest.mocked(github.readBranchPullRequest)

const TARGET: GitPushTarget = {
  remote: "origin",
  url: "https://github.com/acme/app.git",
  remoteId: "id-origin",
  branch: "feature",
  sourceOid: "s1",
  targetRef: "refs/heads/feature",
  remoteOid: "s1",
}
const PULL = {
  id: "PR_12",
  number: 12,
  repository: "acme/app",
  state: "open",
  headSha: "s1",
} as github.BranchPullRequest

function world(over: Partial<BranchPullRequestSessionDeps> = {}) {
  const octokit = { request: jest.fn() }
  const deps = {
    remotes: jest.fn(async () => [{ name: "origin" }] as unknown as GitRemote[]),
    pushTarget: jest.fn(async () => TARGET),
    push: jest.fn(async () => ({ target: TARGET, upToDate: false })),
    resolveRepository: jest.fn(async () => ({
      remote: "origin",
      fullName: "acme/app",
      host: GITHUB_DOT_COM,
      defaultBranch: "main",
    })),
    octokitFor: jest.fn(async () => octokit),
    sleep: jest.fn(async () => undefined),
    recordHumanWrite: jest.fn(async () => undefined),
    recordOnSession: jest.fn(async () => undefined),
    ...over,
  }
  return {
    deps: deps as jest.MockedObject<BranchPullRequestSessionDeps>,
    octokit,
    session: createBranchPullRequestSession("/repo", deps),
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  read.mockResolvedValue(PULL)
})

describe("what the tab shows", () => {
  const kindOf = async (over: Partial<BranchPullRequestSessionDeps>, branch: string | null = "b") =>
    (await world(over).session.read(branch)).kind

  it("says why there is no pull request to show", async () => {
    expect(await kindOf({}, null)).toBe("no_branch")
    expect(await kindOf({ remotes: async () => [] })).toBe("no_remote")
    expect(await kindOf({ resolveRepository: async () => null })).toBe("no_repository")
    expect(await kindOf({ octokitFor: async () => null })).toBe("no_credentials")
    read.mockResolvedValue(null)
    expect(
      await kindOf({ pushTarget: async () => ({ ...TARGET, targetRef: "refs/heads/main" }) })
    ).toBe("default_branch")
  })

  it("offers to propose a branch that has none, with what would be pushed", async () => {
    read.mockResolvedValue(null)
    await expect(world().session.read("feature")).resolves.toEqual({
      kind: "none",
      repository: "acme/app",
      baseBranch: "main",
      target: TARGET,
    })
  })

  it("asks for the branch it is pushed as, not its name here", async () => {
    const { session, octokit } = world({
      pushTarget: async () => ({ ...TARGET, targetRef: "refs/heads/ann/feature" }),
    })
    await session.read("feature")
    expect(read).toHaveBeenCalledWith(
      { octokit, host: GITHUB_DOT_COM },
      { repository: "acme/app", branch: "ann/feature" }
    )
  })

  it("shows a trunk's pull request only while it is open", async () => {
    const trunk = { pushTarget: async () => ({ ...TARGET, targetRef: "refs/heads/main" }) }
    expect(await kindOf(trunk)).toBe("found")
    read.mockResolvedValue({ ...PULL, state: "merged" })
    expect(await kindOf(trunk)).toBe("default_branch")
    expect(await kindOf({})).toBe("found")
  })
})

describe("credentials", () => {
  it("are resolved once, and again for another remote", async () => {
    const { session, deps } = world()
    await session.read("feature")
    await session.read("feature")
    expect(deps.octokitFor).toHaveBeenCalledTimes(1)
    deps.pushTarget.mockResolvedValue({ ...TARGET, remote: "fork", remoteId: "id-fork" })
    await session.read("feature")
    expect(deps.resolveRepository).toHaveBeenLastCalledWith("/repo", "fork")
    expect(deps.octokitFor).toHaveBeenCalledTimes(2)
  })

  it("are resolved again after GitHub turned them down", async () => {
    const { session, deps } = world()
    read.mockRejectedValueOnce(Object.assign(new Error("Bad credentials"), { status: 401 }))
    await expect(session.read("feature")).rejects.toThrow("Bad credentials")
    await session.read("feature")
    expect(deps.octokitFor).toHaveBeenCalledTimes(2)
  })
})

describe("writing", () => {
  const writes: [PullRequestWrite, string, keyof typeof github][] = [
    [{ kind: "reply", threadId: "T", body: "Done" }, "github.commentPr", "replyToThread"],
    [
      { kind: "resolve", threadId: "T", resolved: true },
      "github.resolveReviewThread",
      "setThreadResolved",
    ],
    [{ kind: "review", verdict: "approve", body: "Yes" }, "github.reviewPr", "submitReview"],
    [
      { kind: "request_review", reviewer: { name: "bob", kind: "person" } },
      "github.requestReview",
      "requestReview",
    ],
    [{ kind: "ready" }, "github.markPrReady", "markReadyForReview"],
    [{ kind: "enqueue" }, "github.enqueuePr", "enqueuePullRequest"],
    [{ kind: "dequeue" }, "github.dequeuePr", "dequeuePullRequest"],
  ]

  it.each(writes)("records %j before it is sent", async (write, operation, sender) => {
    const { session, deps } = world()
    await session.read("feature")
    const send = github[sender] as jest.Mock
    deps.recordHumanWrite.mockImplementation(async () => {
      expect(send).not.toHaveBeenCalled()
    })
    await session.write(PULL, write)
    expect(deps.recordHumanWrite).toHaveBeenCalledWith({
      targets: [expect.objectContaining({ recipient: "github:github.com/acme/app" })],
      operation,
      surface: "source-control-pull-request",
    })
    expect(send).toHaveBeenCalledTimes(1)
  })

  it("is refused before the pull request was read", async () => {
    const { session, deps } = world()
    await expect(session.write(PULL, { kind: "ready" })).rejects.toThrow("not read yet")
    expect(deps.recordHumanWrite).not.toHaveBeenCalled()
  })

  it("searches reviewers where the pull request is", async () => {
    const { session } = world()
    await session.read("feature")
    await expect(session.searchReviewers(PULL, "bo")).resolves.toEqual(["bob"])
    expect(github.searchReviewers).toHaveBeenCalledWith(expect.anything(), "acme/app", "bo")
  })
})

it("pushes the commit that was shown, then proposes what was pushed", async () => {
  const pushed = { ...TARGET, sourceOid: "s2" }
  const { session, deps } = world({
    push: jest.fn(async () => ({ target: pushed, upToDate: false })),
  })
  const words = { title: "Add it", body: "Why", draft: true }
  await session.open({ target: { ...TARGET, remoteOid: null }, ...words })
  expect(deps.push).toHaveBeenCalledWith(
    "/repo",
    { ...TARGET, remoteOid: null },
    { setUpstream: true }
  )
  expect(openBranchPullRequest).toHaveBeenCalledWith(
    { repoPath: "/repo", pushed, ...words, surface: "source-control-pull-request" },
    deps
  )
})
