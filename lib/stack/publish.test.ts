import { createFakeForge } from "./forge/fake"
import type { CreatePullRequestInput } from "./forge/types"
import type { Stack } from "./model"
import { publishStack, stackBodyNote } from "./publish"

const STACK: Stack = {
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

describe("publishStack", () => {
  it("bases each layer on the one below and the bottom on the trunk", async () => {
    const adapter = createFakeForge()
    const result = await publishStack({ stack: STACK, repository: "octo/app", adapter })
    expect(result.status).toBe("published")
    if (result.status !== "published") throw new Error("unreachable")
    expect(result.layers.map((entry) => entry.pullRequest.baseBranch)).toEqual([
      "main",
      "me/a",
      "me/b",
    ])
    expect(result.layers.every((entry) => entry.action === "created")).toBe(true)
  })

  it("creates the pull requests bottom first", async () => {
    // A pull request whose base branch does not exist yet is rejected outright.
    const adapter = createFakeForge()
    const result = await publishStack({ stack: STACK, repository: "octo/app", adapter })
    if (result.status !== "published") throw new Error("unreachable")
    expect(result.layers.map((entry) => entry.pullRequest.number)).toEqual([1, 2, 3])
  })

  it("is idempotent — a second publish creates nothing", async () => {
    const adapter = createFakeForge()
    await publishStack({ stack: STACK, repository: "octo/app", adapter })
    const again = await publishStack({ stack: STACK, repository: "octo/app", adapter })
    if (again.status !== "published") throw new Error("unreachable")
    expect(again.layers.every((entry) => entry.action === "unchanged")).toBe(true)
    expect(adapter.pullRequests.size).toBe(3)
  })

  it("retargets a pull request whose base drifted, without making a new one", async () => {
    const adapter = createFakeForge()
    const first = await publishStack({ stack: STACK, repository: "octo/app", adapter })
    if (first.status !== "published") throw new Error("unreachable")
    await adapter.retarget("octo/app", 3, "main")

    const again = await publishStack({ stack: STACK, repository: "octo/app", adapter })
    if (again.status !== "published") throw new Error("unreachable")
    expect(again.layers.map((entry) => entry.action)).toEqual([
      "unchanged",
      "unchanged",
      "retargeted",
    ])
    expect(adapter.pullRequests.get(3)?.baseBranch).toBe("me/b")
    expect(adapter.pullRequests.size).toBe(3)
  })

  it("says which layer this is, so a reader is not lost on layer three", async () => {
    const adapter = createFakeForge()
    await publishStack({
      stack: STACK,
      repository: "octo/app",
      adapter,
      bodyFor: () => "Closes #12",
    })
    expect(stackBodyNote(2, 3, "me/b")).toBe("Stacked pull request 3 of 3 — based on `me/b`.")
  })

  it("registers the chain with the forge's own stack, once every layer exists", async () => {
    const adapter = createFakeForge()
    const result = await publishStack({ stack: STACK, repository: "octo/app", adapter })
    if (result.status !== "published") throw new Error("unreachable")
    expect(adapter.registered).toEqual([{ repository: "octo/app", pullRequests: [1, 2, 3] }])
    expect(result.nativeStackId).toBe("stack-1")
  })

  it("publishes fine against a forge with no stacks of its own", async () => {
    // The chain of base branches already carries the shape; the native object
    // only buys the forge's own UI and merge queue.
    const adapter = createFakeForge({ capabilities: { nativeStacks: false } })
    const result = await publishStack({ stack: STACK, repository: "octo/app", adapter })
    if (result.status !== "published") throw new Error("unreachable")
    expect(result.nativeStackId).toBeUndefined()
    expect(result.layers).toHaveLength(3)
  })

  it("treats a declined registration as no registration, not as a failure", async () => {
    const adapter = createFakeForge()
    const declining = {
      ...adapter,
      registerStack: async () => null,
    }
    const result = await publishStack({
      stack: STACK,
      repository: "octo/app",
      adapter: declining,
    })
    if (result.status !== "published") throw new Error("unreachable")
    expect(result.nativeStackId).toBeUndefined()
    expect(result.layers).toHaveLength(3)
  })

  it("refuses when only a fork can be pushed to", async () => {
    // Every layer above the bottom would be based on a branch the target
    // repository cannot see. No forge supports it.
    const adapter = createFakeForge({
      capabilities: { canPushToTarget: false, forkFullName: "me/app" },
    })
    const result = await publishStack({ stack: STACK, repository: "octo/app", adapter })
    expect(result).toEqual({ status: "forkOnly", repository: "octo/app", fork: "me/app" })
    expect(adapter.pullRequests.size).toBe(0)
  })

  it("asks everything that can refuse before the first write", async () => {
    const push = jest.fn()
    const input = { stack: STACK, repository: "octo/app", push }
    const forkOnly = createFakeForge({ capabilities: { canPushToTarget: false } })
    expect((await publishStack({ ...input, adapter: forkOnly })).status).toBe("forkOnly")

    const adapter = createFakeForge()
    const existing = { repository: "octo/app", branch: "me/b", title: "", order: 0, total: 1 }
    await adapter.createPullRequest({ ...existing, baseBranch: "release" })
    await adapter.createPullRequest({ ...existing, baseBranch: "next" })
    expect(await publishStack({ ...input, adapter })).toEqual({
      status: "ambiguous",
      branch: "me/b",
      numbers: [2, 1],
    })

    const unreadable = {
      ...adapter,
      listByBranch: async () => Promise.reject(new Error("offline")),
    }
    await expect(publishStack({ ...input, adapter: unreadable })).rejects.toThrow("offline")
    expect(push).not.toHaveBeenCalled()
  })

  it("pushes once, before any pull request refers to the branches", async () => {
    const adapter = createFakeForge()
    const pushed = { pushed: ["me/a"], unchanged: [], atomic: true, forceIfIncludes: true }
    const push = jest.fn(async () => {
      expect(adapter.pullRequests.size).toBe(0)
      return pushed
    })
    const result = await publishStack({ stack: STACK, repository: "octo/app", adapter, push })
    expect(push).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({ status: "published", pushed })
  })

  it("does not open a second pull request for a layer that has landed", async () => {
    const adapter = createFakeForge()
    await publishStack({ stack: STACK, repository: "octo/app", adapter })
    adapter.pullRequests.get(1)!.state = "merged"
    const push = jest.fn()
    const heads = new Map([["me/a", "me/a-sha"]])
    const input = { stack: STACK, repository: "octo/app", adapter, push }
    expect(await publishStack({ ...input, heads })).toEqual({
      status: "landed",
      branch: "me/a",
      pullRequest: 1,
    })
    expect(push).not.toHaveBeenCalled()
    // The same branch name with other commits is new work.
    push.mockResolvedValue({ pushed: [], unchanged: [], atomic: true, forceIfIncludes: true })
    expect(await publishStack({ ...input, heads: new Map([["me/a", "new"]]) })).toMatchObject({
      status: "published",
      layers: [{ action: "created" }, { action: "unchanged" }, { action: "unchanged" }],
    })
  })

  it("returns what was done when a later layer fails", async () => {
    const adapter = createFakeForge()
    const pushed = { pushed: ["me/a", "me/b"], unchanged: [], atomic: true, forceIfIncludes: true }
    const failing = {
      ...adapter,
      createPullRequest: async (input: CreatePullRequestInput) => {
        if (input.branch === "me/b") throw new Error("rate limited")
        return adapter.createPullRequest(input)
      },
    }
    expect(
      await publishStack({
        stack: STACK,
        repository: "octo/app",
        adapter: failing,
        push: async () => pushed,
      })
    ).toMatchObject({
      status: "interrupted",
      branch: "me/b",
      error: new Error("rate limited"),
      pushed,
      layers: [{ layer: { branch: "me/a" }, action: "created" }],
    })
  })

  it("does not register a stack of one", async () => {
    const adapter = createFakeForge()
    await publishStack({
      stack: { ...STACK, layers: [STACK.layers[0]!] },
      repository: "octo/app",
      adapter,
    })
    expect(adapter.registered).toEqual([])
  })
})
