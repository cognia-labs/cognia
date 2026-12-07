import { GITHUB_DOT_COM, parseGithubHost, type GithubHost } from "@/lib/github/host"
import type { ChatSession } from "@cognia/agent-config-types"
import type { PrObservation } from "@/lib/github/pr-observe/types"
import type { TimerHandle } from "@/lib/squads/pr-feedback/observer"
import {
  ThreadPrWatch,
  deliverThreadNudge,
  persistThreadPr,
  restorableThreads,
  type PrWatchDeps,
  type ThreadPrBinding,
} from "./pr-watch"

const thread = (id: string, extra: Partial<ChatSession> = {}): ChatSession =>
  ({
    id,
    projectId: "p1",
    title: id,
    createdAt: 1,
    updatedAt: 1,
    projectRole: "thread",
    projectThread: { coordinatorSessionId: "c", brief: "b", proposedBy: "coordinator" },
    executionContext: {
      location: "managedWorktree",
      projectId: "p1",
      projectRoot: "/repo",
      worktreePath: `/wt/${id}`,
      branch: `thread/${id}`,
      taskWorkspace: { taskId: "t", workspaceKey: "k" },
    },
    ...extra,
  }) as ChatSession

function obs(over: Partial<PrObservation["pr"]> = {}): PrObservation {
  return {
    fetched: true,
    observedAt: 5,
    repo: "o/n",
    pr: {
      url: "https://github.com/o/n/pull/7",
      number: 7,
      state: "open",
      draft: false,
      merged: false,
      closed: false,
      sourceBranch: "thread/t1",
      targetBranch: "main",
      headSha: "s1",
      title: "t",
      additions: 1,
      deletions: 0,
      author: "dev",
      ...over,
    },
    ci: { summary: "passing", headSha: "s1", failedChecks: [] },
    review: { decision: "none", threads: [] },
    mergeability: { state: "mergeable", mergeable: true, conflict: false, behindBase: false },
    changed: { metadata: true, ci: true, review: true },
    etags: {},
  }
}

function setup(over: Partial<PrWatchDeps> = {}) {
  const timers: Array<{ fn: () => void; handle: TimerHandle }> = []
  const deps: PrWatchDeps = {
    restorable: async () => [],
    resolveRepo: jest.fn(async () => ({
      fullName: "o/n",
      defaultBranch: "main",
      defaultBranchSource: "remote-head",
      defaultBranchExists: true,
    })) as unknown as PrWatchDeps["resolveRepo"],
    resolveOctokit: jest.fn(async () => ({ request: jest.fn() })),
    fetch: jest.fn(async () => obs()) as unknown as PrWatchDeps["fetch"],
    persist: jest.fn(async () => undefined),
    loadSignature: async () => undefined,
    deliver: jest.fn(async () => true),
    onError: jest.fn(),
    timers: {
      now: () => 5,
      setTimer: (fn) => {
        const handle = { cancelled: false }
        timers.push({ fn, handle })
        return handle
      },
      clearTimer: (h) => {
        h.cancelled = true
      },
    },
    pollIntervalMs: 1000,
    ...over,
  }
  const flush = async () => {
    const live = timers.splice(0).filter((t) => !t.handle.cancelled)
    for (const t of live) await t.fn()
  }
  return { deps, watch: new ThreadPrWatch(deps), flush }
}

describe("ThreadPrWatch", () => {
  it("tracks a thread's branch, fetches by branch and persists", async () => {
    const { deps, watch, flush } = setup()
    await expect(watch.track(thread("t1"))).resolves.toBe(true)
    await expect(watch.track(thread("t1"))).resolves.toBe(true)
    expect(deps.resolveRepo).toHaveBeenCalledWith("/wt/t1")
    await flush()
    expect(deps.fetch).toHaveBeenCalledWith(
      expect.anything(),
      "o/n",
      { branch: "thread/t1" },
      undefined,
      5
    )
    expect(deps.persist).toHaveBeenCalledWith(
      expect.objectContaining({
        binding: expect.objectContaining({ sessionId: "t1", projectId: "p1" }),
      })
    )
    expect(watch.tracked()).toEqual(["t1"])
  })

  it("skips threads without a branch, on the trunk, or without GitHub access", async () => {
    const { watch } = setup()
    await expect(watch.track(thread("a", { executionContext: undefined }))).resolves.toBe(false)
    const trunk = thread("b")
    trunk.executionContext!.branch = "main"
    await expect(watch.track(trunk)).resolves.toBe(false)
    const noAuth = setup({ resolveOctokit: async () => null })
    await expect(noAuth.watch.track(thread("c"))).resolves.toBe(false)
  })

  it("resolves the client on the repository's own deployment, one per host", async () => {
    const ghes = parseGithubHost("https://ghe.acme.io")!
    let host: GithubHost = GITHUB_DOT_COM
    const { deps, watch } = setup({
      resolveRepo: jest.fn(async () => ({
        fullName: "o/n",
        host,
        defaultBranch: "main",
        defaultBranchSource: "remoteHead",
        defaultBranchExists: true,
      })) as unknown as PrWatchDeps["resolveRepo"],
    })
    await watch.track(thread("a"))
    host = ghes
    await watch.track(thread("b"))
    // Same `owner/name` on two deployments is two repositories.
    expect(deps.resolveOctokit).toHaveBeenNthCalledWith(1, "o/n", GITHUB_DOT_COM)
    expect(deps.resolveOctokit).toHaveBeenNthCalledWith(2, "o/n", ghes)
  })

  it("watches a conversation outside a project only once it opened a pull request", async () => {
    const { deps, watch } = setup()
    const plain = (pullRequest?: ChatSession["pullRequest"]) =>
      thread("p", {
        projectRole: undefined,
        projectThread: undefined,
        executionContext: {
          location: "local",
          projectId: "p1",
          projectRoot: "/repo",
          taskWorkspace: { taskId: "t", workspaceKey: "k" },
        } as ChatSession["executionContext"],
        ...(pullRequest ? { pullRequest } : {}),
      })
    await expect(watch.track(plain())).resolves.toBe(false)
    await expect(
      watch.track(plain({ repo: "o/n", branch: "feat/x", number: 7, url: "u" }))
    ).resolves.toBe(true)
    expect(deps.resolveRepo).toHaveBeenLastCalledWith("/repo")
  })

  it("leaves other conversations alone when syncing the project threads", async () => {
    const { watch } = setup({
      restorable: async () => [
        thread("p", {
          projectRole: undefined,
          projectThread: undefined,
          pullRequest: { repo: "o/n", branch: "feat/x" },
        }),
      ],
    })
    await watch.restore()
    await watch.sync([thread("t1")])
    expect(watch.tracked().sort()).toEqual(["p", "t1"])
    await watch.sync([])
    expect(watch.tracked()).toEqual(["p"])
  })

  it("stops watching a conversation outside a project once its pull request ends", async () => {
    const { watch, flush } = setup({
      fetch: jest.fn(async () =>
        obs({ merged: true, state: "merged" })
      ) as unknown as PrWatchDeps["fetch"],
    })
    await watch.track(
      thread("p", {
        projectRole: undefined,
        projectThread: undefined,
        pullRequest: { repo: "o/n", branch: "feat/x" },
      })
    )
    await flush()
    await Promise.resolve()
    expect(watch.tracked()).toEqual([])
  })

  it("syncs to the unresolved threads", async () => {
    const { watch } = setup()
    await watch.sync([thread("t1"), thread("t2")])
    expect(watch.tracked().sort()).toEqual(["t1", "t2"])
    await watch.sync([
      thread("t1", {
        projectThread: { coordinatorSessionId: "c", brief: "b", proposedBy: "user", resolvedAt: 1 },
      }),
    ])
    expect(watch.tracked()).toEqual([])
  })
})

describe("persistThreadPr", () => {
  const binding: ThreadPrBinding = {
    sessionId: "t1",
    projectId: "p1",
    coordinated: true,
    repo: "o/n",
    branch: "b",
  }
  const ref = { repo: "o/n", branch: "b", number: 7, url: "https://github.com/o/n/pull/7" }
  const feedback = { key: "ci:x", category: "ci" as const, message: "CI failed", at: 3 }

  it("records the row and mirrors a new PR reference onto the conversation", async () => {
    const record = jest.fn(async () => undefined)
    const updateSession = jest.fn(async () => undefined)
    await persistThreadPr(
      {
        binding,
        observation: obs(),
        derivedStatus: "pr_open",
        signature: {},
      },
      {
        record,
        getObservation: async () => undefined,
        getSession: async () => thread("t1"),
        updateSession,
      }
    )
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ id: "t1", prNumber: 7, derivedStatus: "pr_open" })
    )
    expect(updateSession).toHaveBeenCalledWith("t1", { pullRequest: ref })
  })

  it("names an Enterprise deployment on the reference", async () => {
    const updateSession = jest.fn(async () => undefined)
    const ghes = parseGithubHost("https://ghe.acme.io")!
    await persistThreadPr(
      {
        binding: { ...binding, host: ghes },
        observation: obs(),
        derivedStatus: "pr_open",
        signature: {},
      },
      {
        record: async () => undefined,
        getObservation: async () => undefined,
        getSession: async () => thread("t1"),
        updateSession,
      }
    )
    expect(updateSession).toHaveBeenCalledWith("t1", { pullRequest: { ...ref, hostId: ghes.id } })
  })

  it("does not rewrite an unchanged reference", async () => {
    const updateSession = jest.fn()
    await persistThreadPr(
      { binding, observation: obs(), derivedStatus: "pr_open", signature: {} },
      {
        record: async () => undefined,
        getObservation: async () => undefined,
        getSession: async () => thread("t1", { pullRequest: ref }),
        updateSession,
      }
    )
    expect(updateSession).not.toHaveBeenCalled()
  })

  it("keeps feedback waiting for the person until the pull request ends", async () => {
    const record = jest.fn(async (_row: unknown) => undefined)
    const deps = {
      record,
      getObservation: async () => ({ pendingFeedback: feedback }) as never,
      getSession: async () => thread("t1", { pullRequest: ref }),
      updateSession: async () => undefined,
    }
    await persistThreadPr(
      { binding, observation: obs(), derivedStatus: "ci_failed", signature: {} },
      deps
    )
    expect(record).toHaveBeenLastCalledWith(expect.objectContaining({ pendingFeedback: feedback }))
    await persistThreadPr(
      { binding, observation: obs({ merged: true }), derivedStatus: "merged", signature: {} },
      deps
    )
    expect(record.mock.calls.at(-1)?.[0]).not.toHaveProperty("pendingFeedback")
  })
})

describe("deliverThreadNudge", () => {
  const nudge = {
    memberId: "t1",
    message: "CI failed",
    generation: 1,
    key: "ci",
    category: "ci" as const,
  }
  const binding: ThreadPrBinding = {
    sessionId: "t1",
    projectId: "p1",
    coordinated: true,
    repo: "o/n",
    branch: "b",
  }
  const held = () => {
    const hold = jest.fn(async (_sessionId: string, _feedback: unknown) => undefined)
    return { hold, now: () => 9 }
  }

  it("sends an auto-fixed project thread its nudge as the next message", async () => {
    const send = jest.fn(async () => true)
    const { hold, now } = held()
    await expect(
      deliverThreadNudge(binding, nudge, { autoFix: () => true, send, hold, now })
    ).resolves.toBe(true)
    expect(send).toHaveBeenCalledWith("t1", "CI failed")
    expect(hold).not.toHaveBeenCalled()
  })

  it("holds the nudge for the person without auto-fix, and outside a project", async () => {
    const send = jest.fn(async () => true)
    const { hold, now } = held()
    const expected = { key: "ci", category: "ci", message: "CI failed", at: 9 }
    await expect(
      deliverThreadNudge(binding, nudge, { autoFix: () => false, send, hold, now })
    ).resolves.toBe(true)
    expect(hold).toHaveBeenLastCalledWith("t1", expected)
    await expect(
      deliverThreadNudge({ ...binding, coordinated: false }, nudge, {
        autoFix: () => true,
        send,
        hold,
        now,
      })
    ).resolves.toBe(true)
    expect(hold).toHaveBeenCalledTimes(2)
    expect(send).not.toHaveBeenCalled()
  })

  it("reports a send the thread refused as undelivered", async () => {
    const send = jest.fn(async () => false)
    await expect(
      deliverThreadNudge(binding, nudge, { autoFix: () => true, send, ...held() })
    ).resolves.toBe(false)
  })

  it("does not record refused CI feedback as seen, so a restart offers it again", async () => {
    const failing = (): PrObservation => ({
      ...obs(),
      ci: {
        summary: "failing",
        headSha: "s1",
        failedChecks: [
          { name: "build", status: "completed", conclusion: "failure", commitHash: "s1" },
        ],
      },
    })
    const sends: string[] = []
    let saved: ThreadPrBinding | undefined
    let signature: Parameters<PrWatchDeps["persist"]>[0]["signature"] | undefined
    const run = (accept: boolean) =>
      setup({
        fetch: jest.fn(async () => failing()) as unknown as PrWatchDeps["fetch"],
        persist: async (record) => {
          saved = record.binding
          signature = record.signature
        },
        loadSignature: async () => signature,
        deliver: (b, n) =>
          deliverThreadNudge(b, n, {
            autoFix: () => true,
            send: async (threadId) => {
              sends.push(threadId)
              return accept
            },
            hold: async () => undefined,
            now: () => 5,
          }),
      })
    const first = run(false)
    await first.watch.track(thread("t1"))
    await first.flush()
    expect(sends).toEqual(["t1"])
    expect(saved?.sessionId).toBe("t1")
    expect(signature?.seen ?? {}).toEqual({})
    first.watch.dispose()

    // Restart: the persisted ledger does not suppress the feedback.
    const second = run(true)
    await second.watch.track(thread("t1"))
    await second.flush()
    expect(sends).toEqual(["t1", "t1"])
    expect(Object.keys(signature?.seen ?? {})).toHaveLength(1)
    second.watch.dispose()
  })
})

describe("restorableThreads", () => {
  it("names the conversations outside a project whose pull request is still open", async () => {
    const rows = [
      { sessionId: "open", derivedStatus: "ci_failed" },
      { sessionId: "merged", derivedStatus: "merged" },
      { sessionId: "project", derivedStatus: "pr_open" },
      { sessionId: "gone", derivedStatus: "pr_open" },
    ]
    const sessions: Record<string, ChatSession> = {
      open: thread("open", {
        projectRole: undefined,
        pullRequest: { repo: "o/n", branch: "a" },
      }),
      merged: thread("merged", {
        projectRole: undefined,
        pullRequest: { repo: "o/n", branch: "b" },
      }),
      project: thread("project", { pullRequest: { repo: "o/n", branch: "c" } }),
    }
    const found = await restorableThreads({
      list: async () => rows as never,
      getSession: async (id) => sessions[id],
    })
    expect(found.map((t) => t.id)).toEqual(["open"])
  })
})
