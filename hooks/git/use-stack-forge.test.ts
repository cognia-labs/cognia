/** @jest-environment jsdom */
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"

import { act, renderHook, waitFor } from "@testing-library/react"

jest.mock("@/lib/stack/forge-session", () => ({
  ...jest.requireActual("@/lib/stack/forge-session"),
  openStackForge: jest.fn(async () => ({ status: "noCredential" })),
}))
import type { StackForge } from "@/lib/stack/forge-session"
import { createFakeForge } from "@/lib/stack/forge/fake"
import type { Stack } from "@/lib/stack/model"
import type {
  GitStackLayerState,
  GitStackPushOutcome,
} from "@cognia/plugin-contract/types/git/index"

import { repositoryTarget } from "@/lib/policy/action-review/outbound-targets"

import { useStackForge, type UseStackForgeDeps } from "./use-stack-forge"

const STACK: Stack = {
  id: "stack:me/b",
  repositoryRoot: "/repos/app",
  trunk: "main",
  model: "branchPerLayer",
  layers: [
    { id: "me/a", branch: "me/a", title: "Layer A", order: 0 },
    { id: "me/b", branch: "me/b", title: "Layer B", order: 1 },
  ],
}

const PUSHED: GitStackPushOutcome = {
  pushed: ["me/a", "me/b"],
  unchanged: [],
  atomic: true,
  forceIfIncludes: true,
}

function ready(adapter = createFakeForge()): StackForge {
  return { status: "ready", repository: "acme/app", remote: "origin", adapter }
}

/** The commits the fake forge says a newly opened pull request is at. */
const HEADS: Record<string, string> = { "me/a": "me/a-sha", "me/b": "me/b-sha" }

function state(branch: string, over: Partial<GitStackLayerState> = {}): GitStackLayerState {
  return {
    branch,
    parent: branch === "me/a" ? "main" : "me/a",
    head: HEADS[branch]!,
    containsParent: true,
    checkedOutIn: null,
    ...over,
  }
}

function deps(over: Partial<UseStackForgeDeps> = {}) {
  const adapter = createFakeForge()
  const parents = new Map<string, string | null>([
    ["me/a", "main"],
    ["me/b", "me/a"],
  ])
  const git = {
    push: jest.fn(async () => PUSHED),
    restack: jest.fn(async () => ({ method: "replay" as const, updates: [], conflict: null })),
    setParent: jest.fn(async (_root: string, branch: string, parent: string | null) => {
      parents.set(branch, parent)
    }),
    fetch: jest.fn(async () => {}),
  }
  const injected = {
    open: jest.fn(async () => ready(adapter)),
    validate: jest.fn(async (_root: string, branches: string[]) =>
      branches.map((branch) => state(branch, { parent: parents.get(branch) ?? null }))
    ),
    git,
    record: jest.fn(async () => undefined),
    ...over,
  }
  return {
    injected: injected as Partial<UseStackForgeDeps> & { open: jest.Mock; record: jest.Mock },
    adapter,
    git,
  }
}

describe("useStackForge", () => {
  it("costs nothing until something is published", async () => {
    // The panel opens on every repository; resolving a credential there would
    // shell out for people who never publish from this machine at all.
    const { injected } = deps()
    const { result } = renderHook(() => useStackForge("/repos/app", injected))
    await waitFor(() => expect(result.current.forge).toBeNull())
    expect(injected.open).not.toHaveBeenCalled()
  })

  it("pushes the whole stack before opening any pull request", async () => {
    const { injected, adapter, git } = deps()
    const { result } = renderHook(() => useStackForge("/repos/app", injected))

    let outcome: Awaited<ReturnType<typeof result.current.publish>> | null = null
    await act(async () => {
      outcome = await result.current.publish(STACK)
    })

    // Bound to the tips that were checked: a branch that moves now is not pushed.
    expect(git.push).toHaveBeenCalledWith("/repos/app", "origin", ["me/a", "me/b"], HEADS)
    expect(outcome).toMatchObject({ kind: "published" })
    // A person's publish is recorded as theirs, before anything is pushed (ADR-0239).
    expect(injected.record).toHaveBeenCalledWith({
      targets: [repositoryTarget("acme/app")],
      operation: "github.publishStack",
      surface: "stack-panel",
    })
    expect(injected.record.mock.invocationCallOrder[0]).toBeLessThan(
      git.push.mock.invocationCallOrder[0]!
    )
    // Bottom first, each based on the one below: a pull request whose base does
    // not exist yet is rejected outright.
    const opened = [...adapter.pullRequests.values()]
    expect(opened.map((pull) => [pull.branch, pull.baseBranch])).toEqual([
      ["me/a", "main"],
      ["me/b", "me/a"],
    ])
  })

  it("remembers the pull requests it opened, so the panel can link to them", async () => {
    const { injected } = deps()
    const { result } = renderHook(() => useStackForge("/repos/app", injected))
    await act(async () => {
      await result.current.publish(STACK)
    })
    expect(Object.keys(result.current.pullRequests).sort()).toEqual(["me/a", "me/b"])
  })

  it("reports an unusable forge instead of throwing at a button", async () => {
    const { injected, git } = deps({
      open: jest.fn(
        async () =>
          ({ status: "noCredential", repository: "acme/app", remote: "origin" }) as StackForge
      ),
    })
    const { result } = renderHook(() => useStackForge("/repos/app", injected))
    let outcome: Awaited<ReturnType<typeof result.current.publish>> | null = null
    await act(async () => {
      outcome = await result.current.publish(STACK)
    })
    expect(outcome).toEqual({
      kind: "unavailable",
      forge: { status: "noCredential", repository: "acme/app", remote: "origin" },
    })
    expect(git.push).not.toHaveBeenCalled()
  })

  it("asks again where the remote points each time", async () => {
    // Between two presses somebody connected an account, or changed the remote.
    const { injected } = deps()
    injected.open.mockResolvedValueOnce({ status: "noRemote" })
    const { result } = renderHook(() => useStackForge("/repos/app", injected))
    await act(async () => {
      expect(await result.current.publish(STACK)).toMatchObject({ kind: "unavailable" })
      expect(await result.current.publish(STACK)).toMatchObject({ kind: "published" })
    })
    expect(injected.open).toHaveBeenCalledTimes(2)
  })

  it("writes nothing when a layer has moved since the list was read", async () => {
    const { injected, git } = deps({
      validate: async (_root, branches) =>
        branches.map((branch) => state(branch, { containsParent: branch === "me/a" })),
    })
    const { result } = renderHook(() => useStackForge("/repos/app", injected))
    await act(async () => {
      expect(await result.current.publish(STACK)).toMatchObject({
        kind: "notReady",
        verdict: { remedy: "restack" },
      })
    })
    expect(git.push).not.toHaveBeenCalled()
    expect(injected.record).not.toHaveBeenCalled()
  })

  it("shows the pull requests a stack already has when it is landed", async () => {
    // They were opened by an earlier session, so nothing here remembers them.
    const { injected } = deps()
    const earlier = renderHook(() => useStackForge("/repos/app", injected))
    await act(async () => {
      await earlier.result.current.publish(STACK)
    })
    const { result } = renderHook(() => useStackForge("/repos/app", injected))
    expect(result.current.pullRequests).toEqual({})
    await act(async () => {
      await result.current.merge(STACK)
    })
    expect(Object.keys(result.current.pullRequests).sort()).toEqual(["me/a", "me/b"])
  })

  it("lands bottom first, moving the rest as this person", async () => {
    const { injected, adapter, git } = deps()
    const { result } = renderHook(() => useStackForge("/repos/app", injected))
    await act(async () => {
      await result.current.publish(STACK)
    })
    let outcome: Awaited<ReturnType<typeof result.current.merge>> | null = null
    await act(async () => {
      outcome = await result.current.merge(STACK)
    })
    expect(outcome).toMatchObject({ kind: "merged", result: { status: "merged" } })
    expect(adapter.merged.map((entry) => entry.pullRequest)).toEqual([1, 2])
    expect(git.fetch).toHaveBeenCalledWith("/repos/app", "origin")
    expect(git.restack).toHaveBeenCalled()
    expect(injected.record).toHaveBeenLastCalledWith(
      expect.objectContaining({ operation: "github.mergeStack", surface: "stack-panel" })
    )
  })

  it("says nothing on a pull request when nobody has connected a forge", async () => {
    // A local-only restack must not start authenticating against GitHub.
    const { injected, adapter } = deps()
    const { result } = renderHook(() => useStackForge("/repos/app", injected))
    await act(async () => {
      await result.current.announce([
        {
          branch: "me/a",
          from: "a".repeat(40),
          to: "b".repeat(40),
          historyRef: "refs/cognia/stack-history/me/a/1",
        },
      ])
    })
    expect(injected.open).not.toHaveBeenCalled()
    expect(adapter.comments).toEqual([])
    expect(injected.record).not.toHaveBeenCalled()
  })

  it("leaves the restack note on each moved layer, naming the tip it kept", async () => {
    const { injected, adapter } = deps()
    const { result } = renderHook(() => useStackForge("/repos/app", injected))
    await act(async () => {
      await result.current.publish(STACK)
    })
    await act(async () => {
      await result.current.announce([
        {
          branch: "me/b",
          from: "a".repeat(40),
          to: "b".repeat(40),
          historyRef: "refs/cognia/stack-history/me/b/17",
        },
      ])
    })
    expect(adapter.comments).toHaveLength(1)
    expect(injected.record).toHaveBeenLastCalledWith(
      expect.objectContaining({ operation: "github.restackNote" })
    )
    expect(adapter.comments[0]!.body).toContain("refs/cognia/stack-history/me/b/17")
    expect(adapter.comments[0]!.body).toContain("me/b")
  })

  it("forgets everything when the repository changes", async () => {
    const { injected } = deps()
    const { result, rerender } = renderHook(
      ({ root }: { root: string }) => useStackForge(root, injected),
      { initialProps: { root: "/repos/app" } }
    )
    await act(async () => {
      await result.current.publish(STACK)
    })
    expect(result.current.pullRequests["me/a"]).toBeDefined()

    rerender({ root: "/repos/other" })
    await waitFor(() => expect(result.current.forge).toBeNull())
    expect(result.current.pullRequests).toEqual({})
  })
})

it("admits a publish gesture explicitly at the Host hook entry", async () => {
  const { openStackForge } = await import("@/lib/stack/forge-session")
  const { result } = renderHook(() => useStackForge("/repos/app"))
  await act(async () => {
    await result.current.publish(STACK)
  })
  expect(openStackForge).toHaveBeenCalledWith("/repos/app", undefined, {
    localAuthorization: LOCAL_PERSON_RUN,
  })
})
