import type { GitStackLayerState } from "@cognia/plugin-contract/types/git/index"

import { discoverStacks } from "./discover"
import { createFakeForge, type FakeForge } from "./forge/fake"
import type { ForgeObservation } from "./forge/types"
import type { Stack } from "./model"
import { chooseMergeMethod, mergeBlockReason, mergeStack, type MergeStackInput } from "./merge"
import { publishStack } from "./publish"
import type { RestackStackInput, RestackStackResult } from "./restack"
import type { StackVerdict } from "./validate"

const OK: StackVerdict = { ok: true, problems: [], remedy: "none" }

function observation(over: Partial<ForgeObservation> = {}): ForgeObservation {
  return {
    headSha: "h",
    baseBranch: "main",
    ci: "passing",
    review: "approved",
    mergeable: true,
    conflict: false,
    merged: false,
    ...over,
  }
}

const BASE_STACK: Stack = {
  id: "s1",
  repositoryRoot: "/repos/app",
  trunk: "main",
  model: "branchPerLayer",
  layers: [
    { id: "a", branch: "me/a", title: "First", order: 0 },
    { id: "b", branch: "me/b", title: "Second", order: 1 },
    { id: "c", branch: "me/c", title: "Third", order: 2 },
  ],
}

/**
 * The local repository as far as landing a stack looks at it: where each branch
 * is, what it is recorded on, and a remote that the forge sees pushes to.
 */
async function published(adapter: FakeForge = createFakeForge()) {
  const heads = new Map(BASE_STACK.layers.map((layer) => [layer.branch, `${layer.branch}-sha`]))
  const parents = new Map<string, string | null>([
    ["me/a", "main"],
    ["me/b", "me/a"],
    ["me/c", "me/b"],
  ])
  const log: string[] = []
  const deps = {
    validate: jest.fn(async (_root: string, branches: string[]) =>
      branches.map((branch): GitStackLayerState => ({
        branch,
        parent: parents.get(branch) ?? null,
        head: heads.get(branch) ?? null,
        containsParent: true,
        checkedOutIn: null,
      }))
    ),
    fetch: jest.fn(async (_root: string, remote: string) => void log.push(`fetch:${remote}`)),
    setParent: jest.fn(async (_root: string, branch: string, parent: string | null) => {
      log.push(`parent:${branch}=${parent}`)
      parents.set(branch, parent)
    }),
    restack: jest.fn(async (input: RestackStackInput): Promise<RestackStackResult> => {
      log.push(`restack:${input.stack.layers.map((l) => l.branch).join("+")}->${input.onto}`)
      const updates = input.stack.layers.map(({ branch }) => {
        const from = heads.get(branch)!
        const to = `${branch} on ${input.onto}`
        heads.set(branch, to)
        adapter.setHead(branch, to)
        return { branch, from, to, historyRef: `refs/cognia/stack-history/${branch}/1` }
      })
      return { status: "restacked", verdict: OK, method: "replay", updates }
    }),
    sleep: jest.fn(async () => {}),
  }
  const result = await publishStack({ stack: BASE_STACK, repository: "octo/app", adapter })
  if (result.status !== "published") throw new Error("unreachable")
  const watched: FakeForge = {
    ...adapter,
    merge: async (repository, number, target) => {
      log.push(`merge:${number}`)
      return adapter.merge(repository, number, target)
    },
    retarget: async (repository, number, base) => {
      log.push(`retarget:${number}->${base}`)
      return adapter.retarget(repository, number, base)
    },
  }
  return {
    adapter,
    heads,
    parents,
    log,
    deps,
    /** Land what the parent pointers describe now, like a later press of the button. */
    land: async (over: Partial<MergeStackInput> = {}) => {
      const stacks = await discoverStacks(
        { repositoryRoot: "/repos/app" },
        {
          parents: async () =>
            [...parents].filter((pair): pair is [string, string] => pair[1] !== null),
        }
      )
      const stack = stacks.find((candidate) => candidate.layers.at(-1)?.branch === "me/c")!
      return mergeStack(
        { stack, repository: "octo/app", adapter: watched, remote: "origin", ...over },
        deps
      )
    },
  }
}

describe("mergeBlockReason", () => {
  it("lets a repository with no CI configured merge", () => {
    // Blocking here would make the feature unusable on every repository
    // without checks.
    expect(mergeBlockReason(observation({ ci: "none" }))).toBeNull()
  })

  it("refuses to merge on a CI state it could not read", () => {
    // "Could not tell" is not "fine" — merging on an unread signal is how a
    // red stack lands.
    expect(mergeBlockReason(observation({ ci: "unknown" }))).toBe("ciUnknown")
  })

  it("lets an unreviewed pull request merge where no review is required", () => {
    expect(mergeBlockReason(observation({ review: "none" }))).toBeNull()
    expect(mergeBlockReason(observation({ review: "reviewRequired" }))).toBe("reviewRequired")
    expect(mergeBlockReason(observation({ review: "changesRequested" }))).toBe("changesRequested")
  })

  it("reports a conflict ahead of everything else", () => {
    expect(mergeBlockReason(observation({ conflict: true, ci: "failing" }))).toBe("conflict")
  })

  it("blocks failing and pending checks, and an unmergeable pull request", () => {
    expect(mergeBlockReason(observation({ ci: "failing" }))).toBe("ciFailing")
    expect(mergeBlockReason(observation({ ci: "pending" }))).toBe("ciPending")
    expect(mergeBlockReason(observation({ mergeable: false }))).toBe("notMergeable")
  })
})

describe("chooseMergeMethod", () => {
  it("prefers a squash for branch-per-layer", () => {
    expect(chooseMergeMethod("branchPerLayer", ["squash", "merge"])).toBe("squash")
  })

  it("never squashes a commit-per-pull-request stack", () => {
    // Each commit IS a pull request; collapsing it destroys the trailer that
    // identifies the next one.
    expect(chooseMergeMethod("commitPerPullRequest", ["squash", "rebase", "merge"])).toBe("rebase")
    expect(chooseMergeMethod("commitPerPullRequest", ["squash"])).toBeNull()
  })

  it("honours an explicit preference the repository allows", () => {
    expect(chooseMergeMethod("branchPerLayer", ["squash", "merge"], "merge")).toBe("merge")
  })

  it("ignores a preference the repository forbids, rather than failing", () => {
    expect(chooseMergeMethod("branchPerLayer", ["squash"], "merge")).toBe("squash")
  })
})

describe("mergeStack", () => {
  it("moves the layers above onto the commit the forge made, then retargets", async () => {
    // Against the local trunk there is nothing to move: every layer already
    // sits on it, and would show what landed a second time.
    const { land, log, parents } = await published()
    const result = await land()
    expect(log).toEqual([
      "merge:1",
      "fetch:origin",
      "parent:me/b=main",
      "restack:me/b+me/c->merge-of-1",
      "parent:me/a=null",
      "retarget:2->main",
      "merge:2",
      "fetch:origin",
      "parent:me/c=main",
      "restack:me/c->merge-of-2",
      "parent:me/b=null",
      "retarget:3->main",
      "merge:3",
      "parent:me/c=null",
    ])
    expect(result).toEqual({
      status: "merged",
      merged: [
        { branch: "me/a", pullRequest: 1, mergeSha: "merge-of-1", method: "squash" },
        { branch: "me/b", pullRequest: 2, mergeSha: "merge-of-2", method: "squash" },
        { branch: "me/c", pullRequest: 3, mergeSha: "merge-of-3", method: "squash" },
      ],
    })
    expect([...parents.values()]).toEqual([null, null, null])
  })

  it("rewrites nothing above a layer that landed as a merge commit", async () => {
    const { land, deps, log } = await published()
    expect((await land({ method: "merge" })).status).toBe("merged")
    expect(deps.restack).not.toHaveBeenCalled()
    expect(log).toContain("retarget:2->main")
  })

  it("does not land a commit the local branch does not have", async () => {
    const { land, adapter, deps } = await published()
    adapter.setHead("me/a", "pushed-by-somebody-else")
    expect(await land()).toMatchObject({ status: "blocked", branch: "me/a", reason: "headMoved" })
    expect(adapter.merged).toEqual([])
    expect(deps.fetch).not.toHaveBeenCalled()
  })

  it("does not land on another base than the trunk", async () => {
    const { land, adapter } = await published()
    adapter.pullRequests.get(1)!.baseBranch = "release"
    expect(await land()).toMatchObject({ status: "blocked", reason: "baseMoved", pullRequest: 1 })
    expect(adapter.merged).toEqual([])
  })

  it("picks the pull request on the trunk, whatever order they come in", async () => {
    const { land, adapter } = await published()
    const extra = { repository: "octo/app", branch: "me/a", title: "", order: 0, total: 1 }
    const other = await adapter.createPullRequest({ ...extra, baseBranch: "release" })
    expect((await land()).status).toBe("merged")
    expect(adapter.merged.map((row) => row.pullRequest)).not.toContain(other.number)
  })

  it("does not guess between several that are all on another base", async () => {
    const { land, adapter } = await published()
    const extra = { repository: "octo/app", branch: "me/a", title: "", order: 0, total: 1 }
    await adapter.createPullRequest({ ...extra, baseBranch: "release" })
    adapter.pullRequests.get(1)!.baseBranch = "next"
    expect(await land()).toMatchObject({ status: "blocked", reason: "ambiguousPullRequest" })
    expect(adapter.merged).toEqual([])
  })

  it("does not take checks of another commit for this one's", async () => {
    const { land, adapter } = await published()
    adapter.setObservation("me/a", { headSha: "an-older-push" })
    expect(await land()).toMatchObject({ status: "blocked", reason: "headMoved" })
  })

  it("reports a push that arrives between the check and the merge", async () => {
    const { land, adapter } = await published()
    const observe = adapter.observe
    const racing = {
      ...adapter,
      observe: async (repository: string, number: number) => {
        const seen = await observe(repository, number)
        adapter.setHead("me/a", "pushed-meanwhile")
        return seen
      },
    }
    expect(await land({ adapter: racing })).toMatchObject({
      status: "blocked",
      reason: "headMoved",
      detail: "the head moved",
      merged: [],
    })
  })

  it("stops at the first layer that is not ready, keeping what already merged", async () => {
    const { land, adapter } = await published()
    adapter.setObservation("me/b", { ci: "failing" })
    const result = await land()
    expect(result).toMatchObject({ status: "blocked", branch: "me/b", reason: "ciFailing" })
    expect(result).toHaveProperty("merged", [expect.objectContaining({ pullRequest: 1 })])
  })

  it("goes on from where it stopped", async () => {
    const { land, adapter } = await published()
    adapter.setObservation("me/c", { ci: "failing" })
    expect((await land()).status).toBe("blocked")
    adapter.setObservation("me/c", { ci: "passing" })
    expect((await land()).status).toBe("merged")
    expect(adapter.merged.map((entry) => entry.pullRequest)).toEqual([1, 2, 3])
  })

  it("settles a layer somebody landed on the forge, without landing it again", async () => {
    const { land, adapter, log } = await published()
    Object.assign(adapter.pullRequests.get(1)!, { state: "merged", mergeSha: "by-hand" })
    adapter.setObservation("me/b", { ci: "pending" })
    const result = await land()
    expect(log).toContain("restack:me/b+me/c->by-hand")
    expect(adapter.merged).toEqual([])
    expect(result).toMatchObject({
      status: "blocked",
      branch: "me/b",
      merged: [{ branch: "me/a", pullRequest: 1, mergeSha: "by-hand" }],
    })
  })

  it("waits for the forge to notice its own push before calling the head moved", async () => {
    const { land, adapter, deps } = await published()
    const push = adapter.setHead
    let noticed = () => {}
    deps.sleep.mockImplementation(async () => noticed())
    deps.restack.mockImplementationOnce(async (input) => ({
      status: "restacked",
      verdict: OK,
      method: "replay",
      updates: input.stack.layers.map(({ branch }) => {
        noticed = () => ["me/b", "me/c"].forEach((name) => push(name, `${name} moved`))
        return { branch, from: `${branch}-sha`, to: `${branch} moved`, historyRef: "" }
      }),
    }))
    adapter.setObservation("me/c", { ci: "pending" })
    expect(await land()).toMatchObject({ status: "blocked", branch: "me/c", reason: "ciPending" })
    expect(deps.sleep).toHaveBeenCalledTimes(1)
  })

  it("hands back the worktree when settling the remainder conflicts", async () => {
    const { land, adapter, deps, parents } = await published()
    deps.restack.mockResolvedValueOnce({
      status: "conflict",
      verdict: OK,
      branch: "me/b",
      worktree: "/repos/app/.git/cognia-stack-restack",
      updates: [],
    })
    const result = await land()
    expect(result).toMatchObject({
      status: "conflict",
      worktree: "/repos/app/.git/cognia-stack-restack",
    })
    // The pull request keeps its old base: its branch is not on the trunk yet.
    expect(adapter.pullRequests.get(2)?.baseBranch).toBe("me/a")
    // Continued, the move ends in a stack on the trunk.
    expect(Object.fromEntries(parents)).toEqual({ "me/a": null, "me/b": "main", "me/c": "me/b" })
  })

  it.each([
    ["the merge cannot be fetched", "fetch"],
    ["the layers cannot be moved", "restack"],
  ] as const)("says what landed when %s, and the next run goes on", async (_name, step) => {
    const { land, adapter, deps, parents } = await published()
    deps[step].mockRejectedValueOnce(new Error("offline"))
    const result = await land()
    expect(result).toMatchObject({
      status: "interrupted",
      branch: "me/a",
      error: new Error("offline"),
      merged: [{ branch: "me/a", mergeSha: "merge-of-1" }],
    })
    // Still on the layer that landed: it carries its commits.
    expect(parents.get("me/b")).toBe("me/a")
    expect((await land()).status).toBe("merged")
    expect(adapter.merged.map((entry) => entry.pullRequest)).toEqual([1, 2, 3])
  })

  it("leaves the moved layers on the trunk when only their push failed", async () => {
    const { land, deps, heads, parents } = await published()
    deps.restack.mockImplementationOnce(async () => {
      heads.set("me/b", "moved")
      throw new Error("push rejected")
    })
    expect((await land()).status).toBe("interrupted")
    expect(parents.get("me/b")).toBe("main")
  })

  it("does nothing to a stack whose layers do not sit on each other", async () => {
    const { land, adapter, heads } = await published()
    heads.delete("me/b")
    expect(await land()).toMatchObject({ status: "notReady", verdict: { remedy: "createBranch" } })
    expect(adapter.merged).toEqual([])
  })

  it("refuses a repository that allows no method this stack can use", async () => {
    const adapter = createFakeForge({ capabilities: { allowedMergeMethods: ["squash"] } })
    const { land } = await published(adapter)
    const stack: Stack = { ...BASE_STACK, model: "commitPerPullRequest" }
    expect(await land({ stack })).toEqual({ status: "unsupportedMethod", allowed: ["squash"] })
    expect(adapter.merged).toEqual([])
  })

  it("refuses a layer with no pull request instead of skipping it", async () => {
    const { land, adapter } = await published()
    adapter.pullRequests.delete(1)
    expect(await land()).toMatchObject({
      status: "blocked",
      reason: "noPullRequest",
      pullRequest: null,
    })
  })

  it("does not take a failed lookup for a layer without a pull request", async () => {
    const { land, adapter } = await published()
    const failing = { ...adapter, listByBranch: async () => Promise.reject(new Error("offline")) }
    await expect(land({ adapter: failing })).rejects.toThrow("offline")
  })
})
