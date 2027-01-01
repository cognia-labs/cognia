import type { ChatSession } from "@cognia/agent-config-types"

jest.mock("@/lib/git/commands", () => ({
  gitPush: jest.fn(),
  runGitUserAction: jest.fn((_command: string, write: () => unknown) => write()),
}))

import type { SessionPrObservationRow } from "@/lib/db/session-pr-observations"
import { gitPush, runGitUserAction } from "@/lib/git/commands"
import { GITHUB_DOT_COM, parseGithubHost } from "@/lib/github/host"
import { repositoryOnHost, repositoryTarget } from "@/lib/policy/action-review/outbound-targets"
import type { GitPushTarget } from "@cognia/plugin-contract/types/git/index"

import { availablePrActions, createThreadPr, mergeThreadPr } from "./pr-actions"

const withPr = {
  executionContext: { branch: "thread/x", worktreePath: "/wt/x" },
  projectThread: {
    coordinatorSessionId: "c",
    brief: "b",
    proposedBy: "user",
  },
  pullRequest: { repo: "o/n", branch: "thread/x", number: 7, url: "https://github.com/o/n/pull/7" },
} as unknown as ChatSession

describe("availablePrActions", () => {
  it("maps each PR state to what the user can do", () => {
    expect(availablePrActions(withPr, "ci_failed")).toEqual(["fix-ci", "review"])
    expect(availablePrActions(withPr, "changes_requested")).toEqual(["address-comments", "review"])
    expect(availablePrActions(withPr, "merge_conflict")).toEqual(["resolve-conflicts", "review"])
    expect(availablePrActions(withPr, "mergeable")).toEqual(["merge", "review"])
    expect(availablePrActions(withPr, "ci_pending")).toEqual(["review"])
    expect(availablePrActions(withPr, "merged")).toEqual([])
  })

  it("offers Create PR for a pushed-branch thread with no PR, nothing without a branch", () => {
    const noPr = {
      executionContext: withPr.executionContext,
      projectThread: undefined,
    } as ChatSession
    expect(availablePrActions(noPr, undefined)).toEqual(["create"])
    expect(availablePrActions({} as ChatSession, undefined)).toEqual([])
  })
})

const ghes = parseGithubHost("https://ghe.acme.io")!

/** What the watch last read of the pull request. */
function observed(number = 7): SessionPrObservationRow {
  return {
    facts: { fetched: true, pr: { number, headSha: "seen", targetBranch: "main" } },
  } as unknown as SessionPrObservationRow
}

describe("mergeThreadPr", () => {
  function deps(over: Record<string, unknown> = {}) {
    let landed = false
    const request = jest.fn(async (route: string, _params?: unknown) => {
      if (route.startsWith("PUT")) landed = true
      return {
        status: 200,
        headers: {},
        data: route.startsWith("PUT")
          ? { merged: true, sha: "landed" }
          : {
              number: 7,
              state: landed ? "closed" : "open",
              merged: landed,
              ...(landed ? { merged_at: "2026-12-31T00:00:00Z", merge_commit_sha: "landed" } : {}),
              head: { sha: "seen" },
              base: { ref: "main" },
            },
      }
    })
    return {
      request,
      injected: {
        observation: jest.fn(async () => observed()),
        hostOf: jest.fn(() => undefined),
        octokitFor: jest.fn(async () => ({ request }) as never),
        record: jest.fn(async () => {
          // A person's merge is on record before GitHub sees it.
          expect(request).not.toHaveBeenCalled()
        }),
        ...over,
      },
    }
  }
  const thread = { ...withPr, id: "t" }

  it("lands the commit whose state offered the button, and no other", async () => {
    const { request, injected } = deps()
    await mergeThreadPr(thread, injected)
    expect(injected.record).toHaveBeenCalledWith({
      targets: [repositoryTarget("o/n")],
      operation: "github.mergePr",
      surface: "thread-pr",
      sessionId: "t",
    })
    expect(request).toHaveBeenCalledWith(
      "PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge",
      expect.objectContaining({ pull_number: 7, sha: "seen", merge_method: "squash" })
    )
  })

  it("goes to the deployment the repository lives on, and records it there", async () => {
    const untracked = { ...thread, pullRequest: { ...thread.pullRequest!, hostId: ghes.id } }
    const { injected } = deps()
    await mergeThreadPr(untracked, injected)
    expect(injected.octokitFor).toHaveBeenCalledWith(
      "o/n",
      expect.objectContaining({ id: ghes.id })
    )
    expect(injected.record).toHaveBeenCalledWith(
      expect.objectContaining({ targets: [repositoryOnHost("o/n", ghes.id)] })
    )

    const tracked = deps({ hostOf: () => ghes })
    await mergeThreadPr(thread, tracked.injected)
    expect(tracked.injected.octokitFor).toHaveBeenCalledWith("o/n", ghes)

    const plain = deps()
    await mergeThreadPr(thread, plain.injected)
    expect(plain.injected.octokitFor).toHaveBeenCalledWith("o/n", GITHUB_DOT_COM)
  })

  it.each([
    ["no pull request", { id: "t" } as never, {}, /no pull request/],
    ["no reading of it yet", thread, { observation: async () => undefined }, /not been read/],
    ["a reading of another one", thread, { observation: async () => observed(6) }, /not been read/],
    ["no access", thread, { octokitFor: async () => null }, /No GitHub access/],
  ])("writes nothing with %s", async (_label, subject, over, message) => {
    const { request, injected } = deps(over)
    await expect(mergeThreadPr(subject, injected)).rejects.toThrow(message)
    expect(request).not.toHaveBeenCalled()
    expect(injected.record).not.toHaveBeenCalled()
  })
})

describe("createThreadPr", () => {
  const target: GitPushTarget = {
    remote: "fork",
    url: "https://github.com/me/n.git",
    remoteId: "id",
    branch: "thread/x",
    sourceOid: "pushed",
    targetRef: "refs/heads/thread/x",
    remoteOid: null,
  }

  it("opens the pull request for what the push wrote, where it wrote it", async () => {
    ;(gitPush as jest.Mock).mockResolvedValue({ target, upToDate: false })
    const open = jest.fn(async () => ({ outcome: "refused", reason: "no_repository" }) as const)
    const result = await createThreadPr(
      { id: "t", title: "Fix login", executionContext: withPr.executionContext },
      { open }
    )
    // No remote is named: the branch goes where this checkout pushes.
    expect(gitPush).toHaveBeenCalledWith("/wt/x", { branch: "thread/x", setUpstream: true })
    expect(runGitUserAction).toHaveBeenCalledWith("git_push", expect.any(Function))
    expect(open).toHaveBeenCalledWith({
      repoPath: "/wt/x",
      pushed: target,
      title: "Fix login",
      body: "",
      draft: true,
      sessionId: "t",
      surface: "thread-pr",
    })
    expect(result).toEqual({ outcome: "refused", reason: "no_repository" })
  })

  it("refuses without a branch", async () => {
    const push = jest.fn()
    await expect(createThreadPr({ id: "t", title: "x" }, { push })).rejects.toThrow(/no branch/)
    expect(push).not.toHaveBeenCalled()
  })
})
