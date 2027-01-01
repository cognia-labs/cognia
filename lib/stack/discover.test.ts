import { createFakeForge } from "./forge/fake"
import type { ForgePullRequest } from "./forge/types"
import {
  discoverStacks,
  lookUpPullRequests,
  matchPullRequest,
  readStackGraph,
  stackIdFor,
} from "./discover"

function deps(pairs: Array<[string, string]>) {
  return { parents: jest.fn(async () => pairs) }
}

describe("discoverStacks", () => {
  it("walks the parent pointers into a chain, bottom layer first", async () => {
    const stacks = await discoverStacks(
      { repositoryRoot: "/repos/app" },
      deps([
        ["me/c", "me/b"],
        ["me/a", "main"],
        ["me/b", "me/a"],
      ])
    )
    expect(stacks).toHaveLength(1)
    expect(stacks[0]!.trunk).toBe("main")
    expect(stacks[0]!.layers.map((layer) => layer.branch)).toEqual(["me/a", "me/b", "me/c"])
    expect(stacks[0]!.layers.map((layer) => layer.order)).toEqual([0, 1, 2])
    expect(stacks[0]!.id).toBe(stackIdFor("me/c"))
  })

  it("returns two stacks when a layer has two children, sharing the prefix", async () => {
    // They are two independent things to publish and land that happen to rest
    // on the same work — not one branching stack.
    const stacks = await discoverStacks(
      { repositoryRoot: "/repos/app" },
      deps([
        ["me/a", "main"],
        ["me/b", "me/a"],
        ["me/c", "me/a"],
      ])
    )
    expect(stacks.map((stack) => stack.layers.map((layer) => layer.branch))).toEqual([
      ["me/a", "me/b"],
      ["me/a", "me/c"],
    ])
  })

  it("finds several independent stacks in one repository", async () => {
    const stacks = await discoverStacks(
      { repositoryRoot: "/repos/app" },
      deps([
        ["feature/one", "main"],
        ["fix/two", "release/3"],
      ])
    )
    expect(stacks.map((stack) => stack.trunk)).toEqual(["main", "release/3"])
  })

  it("is deterministic, so a panel does not reshuffle between reads", async () => {
    const pairs: Array<[string, string]> = [
      ["z/tip", "main"],
      ["a/tip", "main"],
    ]
    const first = await discoverStacks({ repositoryRoot: "/r" }, deps(pairs))
    const second = await discoverStacks({ repositoryRoot: "/r" }, deps([...pairs].reverse()))
    expect(first.map((stack) => stack.id)).toEqual(second.map((stack) => stack.id))
  })

  it("drops a pointer cycle without hiding the stacks that are fine", async () => {
    // A loop is corrupt data one `git config --unset` fixes. Refusing to show
    // anything because of it hides the nine stacks that work.
    const stacks = await discoverStacks(
      { repositoryRoot: "/repos/app" },
      deps([
        ["loop/a", "loop/b"],
        ["loop/b", "loop/a"],
        ["good/one", "main"],
      ])
    )
    expect(stacks.map((stack) => stack.id)).toEqual([stackIdFor("good/one")])
  })

  it("finds nothing in a repository with no pointers", async () => {
    expect(await discoverStacks({ repositoryRoot: "/repos/app" }, deps([]))).toEqual([])
  })

  it("stamps the authoring model the caller asked for", async () => {
    const stacks = await discoverStacks(
      { repositoryRoot: "/r", model: "commitPerPullRequest" },
      deps([["a", "main"]])
    )
    expect(stacks[0]!.model).toBe("commitPerPullRequest")
  })
})

describe("readStackGraph", () => {
  it("names the branches of a loop, so one of them can be taken out of it", async () => {
    const graph = await readStackGraph(
      { repositoryRoot: "/repos/app" },
      deps([
        ["loop/b", "loop/c"],
        ["loop/c", "loop/a"],
        ["loop/a", "loop/b"],
        // Rests on a loop, so it has no trunk either and is not part of it.
        ["on/loop", "loop/a"],
        ["other", "self"],
        ["self", "self"],
        ["good/one", "main"],
      ])
    )
    expect(graph.stacks.map((stack) => stack.id)).toEqual([stackIdFor("good/one")])
    expect(graph.loops).toEqual([["loop/a", "loop/b", "loop/c"], ["self"]])
  })

  it("has no loops in a healthy repository", async () => {
    const graph = await readStackGraph(
      { repositoryRoot: "/repos/app" },
      deps([
        ["a", "main"],
        ["b", "a"],
        ["c", "a"],
      ])
    )
    expect(graph.loops).toEqual([])
    expect(graph.stacks).toHaveLength(2)
  })
})

describe("matchPullRequest", () => {
  const pull = (number: number, over: Partial<ForgePullRequest> = {}): ForgePullRequest => ({
    number,
    url: "",
    baseBranch: "main",
    headSha: "h",
    state: "open",
    ...over,
  })

  it("takes the open one on the expected base, not the first", () => {
    const candidates = [pull(3, { baseBranch: "release" }), pull(2), pull(1, { state: "closed" })]
    expect(matchPullRequest(candidates, { baseBranch: "main" })).toMatchObject({
      pullRequest: { number: 2 },
    })
  })

  it("takes the only open one when its base has drifted", () => {
    expect(
      matchPullRequest([pull(3, { baseBranch: "release" })], { baseBranch: "main" })
    ).toMatchObject({ kind: "found", pullRequest: { number: 3 } })
  })

  it("does not choose between several on other bases", () => {
    const candidates = [pull(3, { baseBranch: "release" }), pull(2, { baseBranch: "next" })]
    expect(matchPullRequest(candidates, { baseBranch: "main" })).toEqual({
      kind: "ambiguous",
      numbers: [3, 2],
    })
  })

  it("counts a landed one only for the commit that landed", () => {
    const landed = [pull(4, { state: "merged", mergeSha: "m" })]
    expect(matchPullRequest(landed, { baseBranch: "main", headSha: "h" })).toMatchObject({
      pullRequest: { number: 4 },
    })
    for (const headSha of ["new work", null, undefined]) {
      expect(matchPullRequest(landed, { baseBranch: "main", headSha })).toEqual({ kind: "none" })
    }
  })
})

describe("lookUpPullRequests", () => {
  it("looks each layer up against the base it should have", async () => {
    const adapter = createFakeForge()
    const input = { repository: "octo/app", title: "A", order: 0, total: 2 }
    await adapter.createPullRequest({ ...input, branch: "me/a", baseBranch: "main" })
    const [stack] = await discoverStacks(
      { repositoryRoot: "/repos/app" },
      deps([
        ["me/a", "main"],
        ["me/b", "me/a"],
      ])
    )
    const found = await lookUpPullRequests(stack!, "octo/app", adapter)
    expect(found.get("me/a")).toMatchObject({ kind: "found", pullRequest: { number: 1 } })
    expect(found.get("me/b")).toEqual({ kind: "none" })
  })

  it("fails when a lookup fails, instead of reporting no pull request", async () => {
    const [stack] = await discoverStacks({ repositoryRoot: "/r" }, deps([["me/a", "main"]]))
    await expect(
      lookUpPullRequests(stack!, "octo/app", {
        listByBranch: async () => {
          throw new Error("rate limited")
        },
      })
    ).rejects.toThrow("rate limited")
  })
})
