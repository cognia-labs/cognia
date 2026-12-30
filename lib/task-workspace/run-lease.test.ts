jest.mock("./origin", () => ({
  ...jest.requireActual("./origin"),
  captureTaskWorkspaceOrigin: jest.fn(() => ({ kind: "local" })),
}))
const acquireBundle = jest.fn()
const beginBundleTurn = jest.fn()
const settleBundleTurn = jest.fn()
const abortBundleTurn = jest.fn()
const getBundleTurn = jest.fn()

jest.mock("./client", () => ({
  acquireWorkspaceBundle: (...args: unknown[]) => acquireBundle(...args),
  beginWorkspaceBundleTurn: (...args: unknown[]) => beginBundleTurn(...args),
  settleWorkspaceBundleTurn: (...args: unknown[]) => settleBundleTurn(...args),
  abortWorkspaceBundleTurn: (...args: unknown[]) => abortBundleTurn(...args),
  getWorkspaceBundleTurn: (...args: unknown[]) => getBundleTurn(...args),
  isWorkspaceBusyRefusal: (error: unknown) =>
    /pipeline workspace is already active/i.test(
      error instanceof Error ? error.message : String(error)
    ),
}))

// Only the minting is stubbed. The bind/close registry stays real, because the
// fact under test is that the scope is reachable by turn id from a settle path
// that never held the lease object.
const openScope = jest.fn()
const runUserAction = jest.fn((_command: string, action: () => unknown, _origin?: unknown) =>
  action()
)
jest.mock("./user-action", () => {
  const actual = jest.requireActual("./user-action")
  return {
    ...actual,
    openWorkspaceApprovalScope: () => openScope(),
    runWorkspaceUserAction: (...args: [string, () => unknown, unknown?]) => runUserAction(...args),
  }
})

const releaseTurn = jest.fn()
const abortIfUndriven = jest.fn()
jest.mock("./abandoned-turns", () => ({
  releaseOpenBundleTurn: (...args: unknown[]) => releaseTurn(...args),
  abortBundleTurnIfUndriven: (...args: unknown[]) => abortIfUndriven(...args),
}))

import { boundApprovalScopeTurnIds, closeApprovalScopeForTurn } from "./user-action"
import { captureTaskWorkspaceOrigin } from "./origin"
import { createHash } from "node:crypto"
import { __setReconcileReadWaitForTests, openWorkspaceBundleTurnLease } from "./run-lease"

describe("openWorkspaceBundleTurnLease", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    beginBundleTurn.mockResolvedValue(null)
    settleBundleTurn.mockResolvedValue({ resources: [] })
    abortBundleTurn.mockResolvedValue({ resources: [] })
    // A native host approves itself, which is what every other test here wants.
    openScope.mockResolvedValue(null)
  })

  afterEach(() => {
    for (const turnId of boundApprovalScopeTurnIds()) closeApprovalScopeForTurn(turnId)
    jest.useRealTimers()
  })

  async function stopTestLease() {
    beginBundleTurn.mockResolvedValue({
      bundleTurnId: "stop-turn",
      bundleId: "bundle",
      primaryAlias: "/root",
      additionalAliases: [],
      runs: [{ workspaceId: "ws", logicalRootIds: ["app"], run: { runId: "run" } }],
    })
    return (await openWorkspaceBundleTurnLease({ bundleId: "bundle", leases: [] }, "app", {
      taskId: "task",
      sessionId: "session",
      runId: "run",
      agentId: "agent",
      agentKind: "in-app",
      executorStopRequired: true,
      workspaceRoot: "/root",
    }))!
  }

  it("requires stop at admission and leaves the native run input unchanged", async () => {
    await stopTestLease()
    expect(beginBundleTurn).toHaveBeenCalledWith(
      "bundle",
      {
        primaryLogicalRootId: "app",
        run: {
          taskId: "task",
          sessionId: "session",
          runId: "run",
          agentId: "agent",
          agentKind: "in-app",
          workspaceRoot: "/root",
        },
      },
      { kind: "local" },
      true
    )
  })

  it("clears an admitted stop requirement when cancelled before any executor starts", async () => {
    const lease = await stopTestLease()
    await lease.abort()
    expect(settleBundleTurn).toHaveBeenCalledWith(
      "stop-turn",
      "cancelled",
      { kind: "local" },
      false
    )
    expect(abortBundleTurn).not.toHaveBeenCalled()
  })

  it("keeps late stop acknowledgement and its renewed approval on the original Host", async () => {
    jest.useFakeTimers()
    const a = { kind: "remote" as const, hostId: "a" }
    const b = { kind: "remote" as const, hostId: "b" }
    jest.mocked(captureTaskWorkspaceOrigin).mockReturnValueOnce(a)
    const lease = await stopTestLease()
    let stopped!: () => void
    const proof = new Promise<void>((resolve) => {
      stopped = resolve
    })
    const firstResources = [{ path: "first" }]
    settleBundleTurn.mockResolvedValueOnce({ resources: firstResources })
    const result = lease.settle("cancelled", proof)
    await jest.advanceTimersByTimeAsync(2000)
    await expect(result).resolves.toBe(firstResources)
    jest.mocked(captureTaskWorkspaceOrigin).mockReturnValueOnce(b)
    stopped()
    await jest.advanceTimersByTimeAsync(0)
    expect(settleBundleTurn).toHaveBeenNthCalledWith(1, "stop-turn", "cancelled", a, true)
    expect(settleBundleTurn).toHaveBeenNthCalledWith(2, "stop-turn", "cancelled", a, false)
    expect(runUserAction).toHaveBeenCalledWith(
      "task_workspace_bundle_turn_settle",
      expect.any(Function),
      a
    )
    expect(captureTaskWorkspaceOrigin()).toEqual(b)
    await expect(lease.settle("ready")).resolves.toBe(firstResources)
  })

  it("waits for independent stop before settling a cancelled turn", async () => {
    jest.useFakeTimers()
    const lease = await stopTestLease()
    let stopped!: () => void
    const proof = new Promise<void>((resolve) => {
      stopped = resolve
    })
    const completion = lease.settle("cancelled", proof)
    await jest.advanceTimersByTimeAsync(1000)
    expect(settleBundleTurn).not.toHaveBeenCalled()
    stopped()
    await completion
    expect(settleBundleTurn).toHaveBeenCalledWith(
      "stop-turn",
      "cancelled",
      { kind: "local" },
      false
    )
  })

  it("settles read-only on a bounded stop wait and confirms only on the real later stop", async () => {
    jest.useFakeTimers()
    const lease = await stopTestLease()
    let stopped!: () => void
    const proof = new Promise<void>((resolve) => {
      stopped = resolve
    })
    const completion = lease.abort(proof)
    await jest.advanceTimersByTimeAsync(2000)
    await completion
    expect(settleBundleTurn).toHaveBeenCalledWith("stop-turn", "cancelled", { kind: "local" }, true)
    expect(abortBundleTurn).not.toHaveBeenCalled()
    expect(boundApprovalScopeTurnIds()).not.toContain("stop-turn")
    stopped()
    await jest.advanceTimersByTimeAsync(0)
    expect(settleBundleTurn).toHaveBeenLastCalledWith(
      "stop-turn",
      "cancelled",
      { kind: "local" },
      false
    )
  })

  it("a rejected stop promise is not positive stop evidence", async () => {
    const lease = await stopTestLease()
    await lease.settle("failed", Promise.reject(new Error("transport disappeared")))
    expect(settleBundleTurn).toHaveBeenCalledTimes(1)
    expect(settleBundleTurn).toHaveBeenCalledWith("stop-turn", "failed", { kind: "local" }, true)
  })

  describe("a stop-unproven settle that does not land (postfix review P08)", () => {
    function laterProof() {
      let stopped!: () => void
      const proof = new Promise<void>((resolve) => {
        stopped = resolve
      })
      return { proof, stopped }
    }

    it("still sends the real stop proof that arrives after the first settle failed", async () => {
      jest.useFakeTimers()
      const lease = await stopTestLease()
      const { proof, stopped } = laterProof()
      settleBundleTurn.mockRejectedValueOnce(new Error("host unreachable"))
      const first = lease.settle("cancelled", proof)
      const observed = expect(first).rejects.toThrow("host unreachable")
      await jest.advanceTimersByTimeAsync(2000)
      await observed
      expect(settleBundleTurn).toHaveBeenCalledTimes(1)
      expect(settleBundleTurn).toHaveBeenLastCalledWith(
        "stop-turn",
        "cancelled",
        { kind: "local" },
        true
      )

      stopped()
      await jest.advanceTimersByTimeAsync(0)
      expect(settleBundleTurn).toHaveBeenCalledTimes(2)
      expect(settleBundleTurn).toHaveBeenLastCalledWith(
        "stop-turn",
        "cancelled",
        { kind: "local" },
        false
      )
      expect(runUserAction).toHaveBeenCalledWith(
        "task_workspace_bundle_turn_settle",
        expect.any(Function),
        { kind: "local" }
      )
    })

    it("lets a later settle try again instead of answering the first rejection", async () => {
      jest.useFakeTimers()
      const lease = await stopTestLease()
      const { proof, stopped } = laterProof()
      settleBundleTurn.mockRejectedValueOnce(new Error("host unreachable"))
      const first = lease.settle("cancelled", proof)
      const observed = expect(first).rejects.toThrow("host unreachable")
      await jest.advanceTimersByTimeAsync(2000)
      await observed

      const retryResources = [{ path: "retry" }]
      settleBundleTurn.mockResolvedValueOnce({ resources: retryResources })
      const retry = lease.settle("cancelled", proof)
      await jest.advanceTimersByTimeAsync(2000)
      await expect(retry).resolves.toBe(retryResources)
      expect(settleBundleTurn).toHaveBeenCalledTimes(2)
      // The turn's own approval closed with the failure; the retry renews it.
      expect(runUserAction).toHaveBeenCalledWith(
        "task_workspace_bundle_turn_settle",
        expect.any(Function),
        { kind: "local" }
      )
      // One late confirmation, not one per attempt.
      stopped()
      await jest.advanceTimersByTimeAsync(0)
      expect(settleBundleTurn).toHaveBeenCalledTimes(3)
      expect(settleBundleTurn).toHaveBeenLastCalledWith(
        "stop-turn",
        "cancelled",
        { kind: "local" },
        false
      )
      await expect(lease.settle("ready")).resolves.toBe(retryResources)
    })

    it("settles with the proof a retry already holds", async () => {
      jest.useFakeTimers()
      const lease = await stopTestLease()
      const { proof, stopped } = laterProof()
      settleBundleTurn.mockRejectedValueOnce(new Error("host unreachable"))
      const first = lease.settle("cancelled", proof)
      const observed = expect(first).rejects.toThrow("host unreachable")
      await jest.advanceTimersByTimeAsync(2000)
      await observed
      // The late confirmation itself is what fails this time.
      settleBundleTurn.mockRejectedValueOnce(new Error("still unreachable"))
      stopped()
      await jest.advanceTimersByTimeAsync(0)

      await lease.settle("cancelled", proof)
      expect(settleBundleTurn).toHaveBeenLastCalledWith(
        "stop-turn",
        "cancelled",
        { kind: "local" },
        false
      )
    })
  })

  it("leases every physical workspace in a bundle and preserves its logical aliases", async () => {
    beginBundleTurn.mockResolvedValue({
      bundleTurnId: "bundle-turn-1",
      bundleId: "bundle-1",
      primaryLogicalRootId: "app",
      primaryAlias: "/aliases/app",
      additionalAliases: ["/aliases/app-tests", "/aliases/docs"],
      runs: [
        {
          workspaceId: "workspace-app",
          logicalRootIds: ["app", "app-tests"],
          run: { runId: "turn-1", executionRoot: "/physical/app" },
        },
        {
          workspaceId: "workspace-docs",
          logicalRootIds: ["docs"],
          run: { runId: "turn-1:docs", executionRoot: "/physical/docs" },
        },
      ],
    })
    settleBundleTurn.mockResolvedValue({
      resources: [
        { runId: "turn-1", path: "src/a.ts" },
        { runId: "turn-1:docs", path: "guide.md" },
      ],
    })
    const input = {
      taskId: "task-1",
      sessionId: "session-1",
      runId: "turn-1",
      agentId: "built-in",
      agentKind: "in-app",
      workspaceRoot: "/aliases/app",
    }

    const lease = await openWorkspaceBundleTurnLease(
      {
        bundleId: "bundle-1",
        leases: [
          {
            bundleId: "bundle-1",
            workspaceId: "workspace-app",
            logicalRootId: "app",
            role: "primary",
            aliasPath: "/aliases/app",
          },
          {
            bundleId: "bundle-1",
            workspaceId: "workspace-app",
            logicalRootId: "app-tests",
            role: "additional",
            aliasPath: "/aliases/app-tests",
          },
          {
            bundleId: "bundle-1",
            workspaceId: "workspace-docs",
            logicalRootId: "docs",
            role: "additional",
            aliasPath: "/aliases/docs",
          },
        ],
      },
      "app",
      input
    )

    expect(beginBundleTurn).toHaveBeenCalledTimes(1)
    expect(beginBundleTurn).toHaveBeenCalledWith(
      "bundle-1",
      {
        primaryLogicalRootId: "app",
        run: input,
      },
      { kind: "local" }
    )
    expect(lease).toMatchObject({
      bundleId: "bundle-1",
      primaryAlias: "/aliases/app",
      additionalAliases: ["/aliases/app-tests", "/aliases/docs"],
    })
    expect(lease?.runs).toHaveLength(2)

    await lease?.settle("ready")
    expect(settleBundleTurn).toHaveBeenCalledWith("bundle-turn-1", "ready", { kind: "local" })
  })

  it("fails closed when the host cannot open the complete persisted bundle turn", async () => {
    beginBundleTurn.mockResolvedValueOnce(null)

    const lease = await openWorkspaceBundleTurnLease(
      {
        bundleId: "bundle-1",
        leases: [
          {
            bundleId: "bundle-1",
            workspaceId: "workspace-app",
            logicalRootId: "app",
            role: "primary",
            aliasPath: "/aliases/app",
          },
          {
            bundleId: "bundle-1",
            workspaceId: "workspace-docs",
            logicalRootId: "docs",
            role: "additional",
            aliasPath: "/aliases/docs",
          },
        ],
      },
      "app",
      {
        taskId: "task-1",
        sessionId: "session-1",
        runId: "turn-1",
        agentId: "built-in",
        agentKind: "in-app",
        workspaceRoot: "/aliases/app",
      }
    )

    expect(lease).toBeNull()
    expect(settleBundleTurn).not.toHaveBeenCalled()
  })

  it("aborts the complete persisted bundle turn", async () => {
    beginBundleTurn.mockResolvedValueOnce({
      bundleTurnId: "bundle-turn-1",
      bundleId: "bundle-1",
      primaryLogicalRootId: "app",
      primaryAlias: "/aliases/app",
      additionalAliases: [],
      runs: [
        {
          workspaceId: "workspace-app",
          logicalRootIds: ["app"],
          run: { runId: "turn-1", executionRoot: "/physical/app" },
        },
      ],
    })

    const lease = await openWorkspaceBundleTurnLease({ bundleId: "bundle-1", leases: [] }, "app", {
      taskId: "task-1",
      sessionId: "session-1",
      runId: "turn-1",
      agentId: "built-in",
      agentKind: "in-app",
      workspaceRoot: "/aliases/app",
    })

    await lease?.abort()
    expect(abortBundleTurn).toHaveBeenCalledWith("bundle-turn-1", { kind: "local" })
  })
})

/**
 * The chat controller takes the alias and run id off the lease and drops the
 * handle: a chat turn settles from the status edge, nowhere near the send call.
 * So `settle`/`abort` — the only closures that closed the scope — were never
 * called, and every managed chat turn on a companion left a 15-minute step-up
 * token covering every workspace write command.
 */
describe("the turn's approval scope", () => {
  const bundle = { bundleId: "bundle-1", leases: [] }
  const input = {
    taskId: "task-1",
    sessionId: "session-1",
    runId: "turn-1",
    agentId: "built-in",
    agentKind: "in-app",
    workspaceRoot: "/aliases/app",
  }

  function openedTurn() {
    return {
      bundleTurnId: "bundle-turn-1",
      bundleId: "bundle-1",
      primaryLogicalRootId: "app",
      primaryAlias: "/aliases/app",
      additionalAliases: [],
      runs: [
        {
          workspaceId: "workspace-app",
          logicalRootIds: ["app"],
          run: { runId: "turn-1", executionRoot: "/physical/app" },
        },
      ],
    }
  }

  let close: jest.Mock

  beforeEach(() => {
    close = jest.fn()
    openScope.mockResolvedValue({ close })
  })

  afterEach(() => {
    closeApprovalScopeForTurn("bundle-turn-1")
  })

  it("is reachable by turn id, so any settle path can close it", async () => {
    beginBundleTurn.mockResolvedValue(openedTurn())

    await openWorkspaceBundleTurnLease(bundle, "app", input)

    expect(boundApprovalScopeTurnIds()).toEqual(["bundle-turn-1"])
    expect(close).not.toHaveBeenCalled()
  })

  it("keeps its original authority when begin finishes after an A to B selection switch", async () => {
    const a = { kind: "remote" as const, hostId: "host-a" }
    const b = { kind: "remote" as const, hostId: "host-b" }
    ;(captureTaskWorkspaceOrigin as jest.Mock).mockReturnValueOnce(a)
    openScope.mockImplementationOnce(async () => {
      ;(captureTaskWorkspaceOrigin as jest.Mock).mockReturnValueOnce(b)
      return { origin: a, close }
    })
    beginBundleTurn.mockResolvedValue(openedTurn())
    const lease = await openWorkspaceBundleTurnLease(bundle, "app", input)
    await lease?.settle()
    expect(beginBundleTurn).toHaveBeenCalledWith(
      "bundle-1",
      { primaryLogicalRootId: "app", run: input },
      a
    )
    expect(settleBundleTurn).toHaveBeenCalledWith("bundle-turn-1", "ready", a)
    expect(close).toHaveBeenCalledTimes(1)
    expect(captureTaskWorkspaceOrigin()).toEqual(b)
    ;(captureTaskWorkspaceOrigin as jest.Mock).mockReturnValue({ kind: "local" })
  })

  it("is closed once, by whichever path ends the turn first", async () => {
    beginBundleTurn.mockResolvedValue(openedTurn())
    const lease = await openWorkspaceBundleTurnLease(bundle, "app", input)

    // The connector path still settles through the lease it holds.
    await lease?.settle("ready")

    expect(close).toHaveBeenCalledTimes(1)
    expect(boundApprovalScopeTurnIds()).toEqual([])
  })

  it("does not outlive a turn the host opened without the primary root", async () => {
    beginBundleTurn.mockResolvedValue({ ...openedTurn(), runs: [] })

    await expect(openWorkspaceBundleTurnLease(bundle, "app", input)).resolves.toBeNull()

    expect(abortBundleTurn).toHaveBeenCalledWith("bundle-turn-1", { kind: "local" })
    expect(close).toHaveBeenCalledTimes(1)
    expect(boundApprovalScopeTurnIds()).toEqual([])
  })

  it("T005 closes a pending approval without opening a turn in a new account", async () => {
    const { activateAccountDatabase, clearAccountDatabaseSelection } =
      await import("@/lib/db/schema")
    beginBundleTurn.mockClear().mockResolvedValueOnce(openedTurn())
    openScope.mockImplementationOnce(async () => {
      activateAccountDatabase("workspace-next")
      return { close }
    })
    try {
      await expect(openWorkspaceBundleTurnLease(bundle, "app", input)).resolves.toBeNull()
      expect(beginBundleTurn).not.toHaveBeenCalled()
      expect(close).toHaveBeenCalledTimes(1)
    } finally {
      clearAccountDatabaseSelection()
      beginBundleTurn.mockReset()
    }
  })

  it("closes the scope when the turn is aborted rather than settled", async () => {
    beginBundleTurn.mockResolvedValue(openedTurn())
    const lease = await openWorkspaceBundleTurnLease(bundle, "app", input)

    await lease?.abort()

    expect(close).toHaveBeenCalledTimes(1)
  })
})

/**
 * These callers settle through the lease, not through `settleTaskWorkspaceTurn`,
 * so a failure here never reaches `forgetOpenBundleTurn`: the scheduler, the
 * connector AI loop, agent execution and the team registry controller all kept
 * claiming a turn they could no longer end, and the conversation was refused
 * for good.
 */
describe("a lease settle that does not land", () => {
  const bundle = { bundleId: "bundle-1", leases: [] }
  const input = {
    taskId: "task-1",
    sessionId: "session-1",
    runId: "turn-1",
    agentId: "built-in",
    agentKind: "in-app",
    workspaceRoot: "/aliases/app",
  }

  beforeEach(() => {
    // Per-describe: these mocks are module-level and a `mockRejectedValue` set
    // by one test otherwise leaks into the next.
    jest.clearAllMocks()
    releaseTurn.mockReset()
    openScope.mockResolvedValue(null)
    settleBundleTurn.mockResolvedValue({ resources: [] })
    abortBundleTurn.mockResolvedValue({ resources: [] })
    beginBundleTurn.mockResolvedValue({
      bundleTurnId: "bundle-turn-1",
      bundleId: "bundle-1",
      primaryLogicalRootId: "app",
      primaryAlias: "/aliases/app",
      additionalAliases: [],
      runs: [
        {
          workspaceId: "workspace-app",
          logicalRootIds: ["app"],
          run: { runId: "turn-1", executionRoot: "/physical/app" },
        },
      ],
    })
  })

  afterEach(() => {
    for (const turnId of boundApprovalScopeTurnIds()) closeApprovalScopeForTurn(turnId)
  })

  it("hands the turn to the reclaim path and still reports the failure", async () => {
    settleBundleTurn.mockRejectedValue(new Error("host unreachable"))
    const lease = await openWorkspaceBundleTurnLease(bundle, "app", input)

    await expect(lease?.settle("ready")).rejects.toThrow("host unreachable")

    expect(releaseTurn).toHaveBeenCalledWith("bundle-turn-1", { kind: "local" })
  })

  it("does the same for an abort that cannot land", async () => {
    abortBundleTurn.mockRejectedValue(new Error("host unreachable"))
    const lease = await openWorkspaceBundleTurnLease(bundle, "app", input)

    await expect(lease?.abort()).rejects.toThrow("host unreachable")

    expect(releaseTurn).toHaveBeenCalledWith("bundle-turn-1", { kind: "local" })
  })

  // A turn that ended cleanly is forgotten by `settleWorkspaceBundleTurn`, not
  // released: releasing it would leave a record for a later send to re-poll.
  it("releases nothing when the settle lands", async () => {
    const lease = await openWorkspaceBundleTurnLease(bundle, "app", input)

    await lease?.settle("ready")

    expect(releaseTurn).not.toHaveBeenCalled()
  })
})

describe("a begin whose answer was lost", () => {
  const bundle = { bundleId: "bundle-1", leases: [] }
  const input = {
    taskId: "task:connector:s1",
    sessionId: "session-1",
    runId: "run:connector:s1:t1",
    executionRunId: "run:connector:s1:t1",
    turnId: "connector-turn-1",
    attemptId: "a1",
    agentId: "lark",
    agentKind: "connector",
    workspaceRoot: "/aliases/app",
  }
  const suffix = (workspaceId: string) =>
    createHash("sha256").update(workspaceId).digest("hex").slice(0, 12)

  /** A turn as the host stores it for `request`, scoped per workspace. */
  function hostTurn(
    request: { taskId: string; runId: string } = input,
    over: Record<string, unknown> = {}
  ) {
    return {
      bundleTurnId: "connector-turn-1",
      bundleId: "bundle-1",
      primaryLogicalRootId: "app",
      settledAt: null,
      runs: ["workspace-app", "workspace-docs"].map((workspaceId) => ({
        workspaceId,
        logicalRootIds: [workspaceId],
        run: {
          taskId: `${request.taskId}:${suffix(workspaceId)}`,
          runId: `${request.runId}:${suffix(workspaceId)}`,
          turnId: "connector-turn-1",
          agentId: "lark",
          agentKind: "connector",
          executionRunId: "run:connector:s1:t1",
          attemptId: "a1",
        },
      })),
      ...over,
    }
  }

  let close: jest.Mock
  let restoreWait: () => void

  beforeEach(() => {
    jest.clearAllMocks()
    close = jest.fn()
    openScope.mockResolvedValue({ close })
    abortIfUndriven.mockResolvedValue(true)
    beginBundleTurn.mockRejectedValue(new Error("companion request dropped"))
    restoreWait = __setReconcileReadWaitForTests(async () => undefined)
  })

  afterEach(() => restoreWait())

  it("aborts this request's committed turn, before closing the approval scope", async () => {
    getBundleTurn.mockResolvedValue(hostTurn())
    abortIfUndriven.mockImplementation(async () => {
      expect(close).not.toHaveBeenCalled()
      return true
    })

    await expect(openWorkspaceBundleTurnLease(bundle, "app", input)).rejects.toThrow(
      "companion request dropped"
    )

    expect(getBundleTurn).toHaveBeenCalledWith("connector-turn-1", { kind: "local" })
    expect(abortIfUndriven).toHaveBeenCalledWith("connector-turn-1", { kind: "local" })
    expect(close).toHaveBeenCalledTimes(1)
  })

  // The reported repro: the id is held by a different task/run's live turn.
  it("never aborts a turn that holds the same id for another task or run", async () => {
    getBundleTurn.mockResolvedValue(
      hostTurn({ taskId: "task:connector:other", runId: "run:connector:other:t1" })
    )

    await expect(openWorkspaceBundleTurnLease(bundle, "app", input)).rejects.toThrow()

    expect(abortIfUndriven).not.toHaveBeenCalled()
  })

  it("does not even look when the host refused on identity", async () => {
    beginBundleTurn.mockRejectedValueOnce(
      new Error("bundleTurnId is already owned by another workspace bundle: connector-turn-1")
    )
    getBundleTurn.mockResolvedValue(hostTurn())

    await expect(openWorkspaceBundleTurnLease(bundle, "app", input)).rejects.toThrow()

    expect(getBundleTurn).not.toHaveBeenCalled()
    expect(abortIfUndriven).not.toHaveBeenCalled()
  })

  it.each([
    ["missing", null],
    ["settled", hostTurn(input, { settledAt: 5 })],
    ["on another bundle", hostTurn(input, { bundleId: "bundle-2" })],
    ["on another primary root", hostTurn(input, { primaryLogicalRootId: "docs" })],
  ])("leaves a turn alone when it is %s", async (_label, found) => {
    getBundleTurn.mockResolvedValue(found)
    await expect(openWorkspaceBundleTurnLease(bundle, "app", input)).rejects.toThrow()
    expect(abortIfUndriven).not.toHaveBeenCalled()
  })

  it("leaves a turn alone when another attempt or agent owns it", async () => {
    const other = hostTurn()
    other.runs[1].run.attemptId = "a2"
    getBundleTurn.mockResolvedValue(other)
    await expect(openWorkspaceBundleTurnLease(bundle, "app", input)).rejects.toThrow()
    expect(abortIfUndriven).not.toHaveBeenCalled()
  })

  it("retries the read-back, then gives up without aborting anything", async () => {
    getBundleTurn.mockRejectedValue(new Error("host unreachable"))

    await expect(openWorkspaceBundleTurnLease(bundle, "app", input)).rejects.toThrow(
      "companion request dropped"
    )

    expect(getBundleTurn).toHaveBeenCalledTimes(3)
    expect(abortIfUndriven).not.toHaveBeenCalled()
    expect(close).toHaveBeenCalledTimes(1)
  })

  it("still reports the begin failure when the cleanup itself fails", async () => {
    getBundleTurn.mockResolvedValue(hostTurn())
    abortIfUndriven.mockRejectedValue(new Error("abort refused"))

    await expect(openWorkspaceBundleTurnLease(bundle, "app", input)).rejects.toThrow(
      "companion request dropped"
    )
    expect(close).toHaveBeenCalledTimes(1)
  })

  it("does not reconcile a busy refusal or a begin without a caller turn id", async () => {
    beginBundleTurn.mockRejectedValueOnce(new Error("pipeline workspace is already active"))
    await expect(openWorkspaceBundleTurnLease(bundle, "app", input)).rejects.toThrow()
    const { turnId: _omitted, ...withoutTurnId } = input
    await expect(openWorkspaceBundleTurnLease(bundle, "app", withoutTurnId)).rejects.toThrow()

    expect(getBundleTurn).not.toHaveBeenCalled()
  })
})

describe("openSendOptionsWorkspaceTurn (F05)", () => {
  const globals = globalThis as Record<string, unknown>
  beforeEach(() => {
    jest.clearAllMocks()
    globals.__COGNIA_HEADLESS__ = true
    openScope.mockResolvedValue({ close: jest.fn() })
    acquireBundle.mockResolvedValue({ bundleId: "bundle-bg", leases: [] })
    beginBundleTurn.mockResolvedValue({
      bundleTurnId: "bt-bg",
      bundleId: "bundle-bg",
      primaryLogicalRootId: "primary",
      primaryAlias: "/managed/repo",
      additionalAliases: ["/managed/extra"],
      runs: [
        {
          workspaceId: "ws-1",
          logicalRootIds: ["primary"],
          run: {
            runId: "run:plugin:s1:t1",
            taskId: "task:plugin:s1",
            executionRoot: "/managed/repo",
          },
        },
      ],
    })
  })
  afterEach(() => {
    delete globals.__COGNIA_HEADLESS__
  })

  it("opens one bundle turn lease, remaps cwd/confinement, and refuses double leases", async () => {
    const { openSendOptionsWorkspaceTurn } = await import("./run-lease")
    const inputOptions: import("./run-lease").WritableTurnSendOptions = {
      cwd: "/repo",
      additionalDirectories: ["/extra"],
      confinement: { enabled: true, roots: ["/repo", "/extra"] },
    }
    const opened = await openSendOptionsWorkspaceTurn(inputOptions, {
      sessionId: "s1",
      turnId: "t1",
      surface: "plugin",
      agentId: "char-1",
      agentKind: "plugin-turn",
    })
    expect(opened).not.toBeNull()
    expect(opened?.options.cwd).toBe("/managed/repo")
    expect(opened?.options.additionalDirectories).toEqual(["/managed/extra"])
    expect(opened?.options.confinement?.roots).toEqual(["/managed/repo", "/managed/extra"])
    expect(opened?.options.taskWorkspace).toMatchObject({
      runId: "run:plugin:s1:t1",
      workspaceRoot: "/repo",
    })

    // Passing options that already carry a taskWorkspace lease must not open a second lease.
    acquireBundle.mockClear()
    const second = await openSendOptionsWorkspaceTurn(opened!.options, {
      sessionId: "s1",
      turnId: "t1",
      surface: "goal",
      agentId: "g1",
      agentKind: "scheduled-goal",
    })
    expect(second).toBeNull()
    expect(acquireBundle).not.toHaveBeenCalled()
  })
})
