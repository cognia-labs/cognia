jest.mock("./origin", () => ({ taskWorkspaceHostTransport: jest.fn() }))
import { openHostTaskWorkspaceTurn } from "./host-turn"

it("executes a Host-owned run in its lease alias and settles once on the captured transport", async () => {
  const call = jest
    .fn()
    .mockResolvedValueOnce({ bundleId: "bundle" })
    .mockResolvedValueOnce({
      bundleTurnId: "turn",
      primaryAlias: "/alias",
      runs: [{ run: { taskId: "task", runId: "run", executionRoot: "/actual" } }],
    })
    .mockResolvedValueOnce({ resources: [{ path: "a.ts" }] })
  const lease = await openHostTaskWorkspaceTurn(
    { runId: "run", chatSessionId: "chat", agentId: "agent", workingDirectory: "/source" },
    { call }
  )
  expect(lease.workingDirectory).toBe("/alias")
  expect(lease.runs).toEqual([
    {
      taskId: "task",
      runId: "run",
      workspaceRoot: "/actual",
      executionRoot: "/actual",
      origin: { kind: "local" },
    },
  ])
  const first = lease.settle("cancelled")
  const second = lease.settle("ready")
  expect(first).toBe(second)
  await first
  expect(call).toHaveBeenLastCalledWith("task_workspace_bundle_turn_settle", {
    bundleTurnId: "turn",
    finalState: "cancelled",
  })
  expect(call).toHaveBeenCalledTimes(3)
})

it("releases an unusable lease instead of dispatching without a working root", async () => {
  const call = jest
    .fn()
    .mockResolvedValueOnce({ bundleId: "bundle" })
    .mockResolvedValueOnce({ bundleTurnId: "turn", primaryAlias: "", runs: [] })
    .mockResolvedValueOnce({})
  await expect(
    openHostTaskWorkspaceTurn(
      { runId: "run", chatSessionId: "chat", agentId: "agent", workingDirectory: "/source" },
      { call }
    )
  ).rejects.toThrow("no workspace execution root")
  expect(call).toHaveBeenLastCalledWith("task_workspace_bundle_turn_abort", {
    bundleTurnId: "turn",
  })
})

it("observes explicit Local roots without acquiring a managed bundle", async () => {
  const call = jest
    .fn()
    .mockResolvedValueOnce({
      taskId: "task",
      runId: "run",
      executionRoot: "/repo",
      isolationKind: "observed",
    })
    .mockResolvedValueOnce([])
  const lease = await openHostTaskWorkspaceTurn(
    {
      runId: "run",
      chatSessionId: "chat",
      agentId: "agent",
      workingDirectory: "/repo",
      observeInPlace: true,
    },
    { call }
  )
  expect(lease.workingDirectory).toBe("/repo")
  expect(lease.bundleTurnId).toBeUndefined()
  expect(call).toHaveBeenCalledWith("task_workspace_begin", {
    input: expect.objectContaining({ observeInPlace: true, workspaceRoot: "/repo" }),
  })
  await lease.settle("ready")
  expect(call).toHaveBeenLastCalledWith("task_workspace_settle", {
    runId: "run",
    finalState: "ready",
  })
})

it("rejects old Hosts that silently ignore observed mode", async () => {
  const call = jest
    .fn()
    .mockResolvedValueOnce({ runId: "run", executionRoot: "/isolated", isolationKind: "shadow" })
    .mockResolvedValueOnce([])
  await expect(
    openHostTaskWorkspaceTurn(
      {
        runId: "run",
        chatSessionId: "chat",
        agentId: "agent",
        workingDirectory: "/repo",
        observeInPlace: true,
      },
      { call }
    )
  ).rejects.toThrow("in place")
})

it("forwards explicit Git ref baseline, environmentKind, projectId, and worktreeName to bundle acquire (F2)", async () => {
  const call = jest
    .fn()
    .mockResolvedValueOnce({ bundleId: "bundle-ref" })
    .mockResolvedValueOnce({
      bundleTurnId: "turn-ref",
      primaryAlias: "/worktree-ref",
      runs: [{ run: { taskId: "task", runId: "run-ref", executionRoot: "/worktree-ref" } }],
    })
  const lease = await openHostTaskWorkspaceTurn(
    {
      runId: "run-ref",
      chatSessionId: "chat-ref",
      agentId: "agent",
      workingDirectory: "/source",
      projectId: "proj-1",
      environmentKind: "permanent",
      worktreeName: "feat/mobile-base",
      base: { kind: "gitRef", gitRef: "origin/release-2" },
    },
    { call }
  )
  expect(lease.workingDirectory).toBe("/worktree-ref")
  expect(call).toHaveBeenNthCalledWith(1, "task_workspace_bundle_acquire", {
    input: {
      ownerType: "session",
      ownerRef: "chat-ref",
      projectId: "proj-1",
      environmentKind: "permanent",
      base: { kind: "gitRef", gitRef: "origin/release-2" },
      requestedName: "feat/mobile-base",
      roots: [{ logicalRootId: "primary", role: "primary", sourceRoot: "/source" }],
    },
  })
})

it("supports abort() and reports executorStopUnproven when stop proof is not confirmed (A05, A11)", async () => {
  jest.useFakeTimers()
  try {
    const call = jest
      .fn()
      .mockResolvedValueOnce({ bundleId: "bundle-stop" })
      .mockResolvedValueOnce({
        bundleTurnId: "turn-stop",
        primaryAlias: "/alias-stop",
        runs: [{ run: { taskId: "task", runId: "run-stop", executionRoot: "/actual" } }],
      })
      .mockResolvedValueOnce({ resources: [] })
    const lease = await openHostTaskWorkspaceTurn(
      {
        runId: "run-stop",
        chatSessionId: "chat-stop",
        agentId: "agent",
        workingDirectory: "/source",
        executorStopRequired: true,
      },
      { call }
    )
    expect(call).toHaveBeenNthCalledWith(
      2,
      "task_workspace_bundle_turn_begin",
      expect.objectContaining({ executorStopRequired: true })
    )
    const neverStops = new Promise<void>(() => {})
    const settled = lease.settle("cancelled", neverStops)
    await jest.advanceTimersByTimeAsync(2_500)
    await settled
    expect(call).toHaveBeenLastCalledWith("task_workspace_bundle_turn_settle", {
      bundleTurnId: "turn-stop",
      finalState: "cancelled",
      executorStopUnproven: true,
    })

    // Also verify abort() releases an already-opened managed turn.
    const abortCall = jest
      .fn()
      .mockResolvedValueOnce({ bundleId: "bundle-abort" })
      .mockResolvedValueOnce({
        bundleTurnId: "turn-abort",
        primaryAlias: "/alias-abort",
        runs: [{ run: { taskId: "task", runId: "run-abort", executionRoot: "/actual" } }],
      })
      .mockResolvedValueOnce({ resources: [] })
    const abortLease = await openHostTaskWorkspaceTurn(
      {
        runId: "run-abort",
        chatSessionId: "chat-abort",
        agentId: "agent",
        workingDirectory: "/source",
      },
      { call: abortCall }
    )
    await abortLease.abort()
    expect(abortCall).toHaveBeenLastCalledWith("task_workspace_bundle_turn_abort", {
      bundleTurnId: "turn-abort",
    })
  } finally {
    jest.useRealTimers()
  }
})

it.each([
  {
    kind: "single workspace",
    input: { observeInPlace: true },
    opened: [
      {
        taskId: "task",
        runId: "run-late",
        executionRoot: "/source",
        isolationKind: "observed",
      },
    ],
    settle: "task_workspace_settle",
    target: { runId: "run-late" },
    settled: [],
  },
  {
    kind: "workspace bundle",
    input: { executorStopRequired: true },
    opened: [
      { bundleId: "bundle" },
      {
        bundleTurnId: "turn-late",
        primaryAlias: "/worktree",
        runs: [{ run: { taskId: "task", runId: "run-late", executionRoot: "/worktree" } }],
      },
    ],
    settle: "task_workspace_bundle_turn_settle",
    target: { bundleTurnId: "turn-late" },
    settled: { resources: [] },
  },
])(
  "keeps a $kind locked until the agent is proved gone, however late the proof comes",
  async ({ input, opened, settle, target, settled }) => {
    jest.useFakeTimers()
    try {
      const call = jest.fn()
      for (const answer of opened) call.mockResolvedValueOnce(answer)
      call.mockResolvedValue(settled)
      const lease = await openHostTaskWorkspaceTurn(
        {
          runId: "run-late",
          chatSessionId: "chat-late",
          agentId: "agent",
          workingDirectory: "/source",
          ...input,
        },
        { call }
      )
      let stopped!: () => void
      const done = lease.settle("ready", new Promise<void>((resolve) => (stopped = resolve)))
      await jest.advanceTimersByTimeAsync(2_500)
      await done
      const settles = () => call.mock.calls.filter(([command]) => command === settle)
      expect(settles()).toEqual([
        [settle, { ...target, finalState: "ready", executorStopUnproven: true }],
      ])
      stopped()
      await jest.advanceTimersByTimeAsync(0)
      expect(settles()).toEqual([
        [settle, { ...target, finalState: "ready", executorStopUnproven: true }],
        [settle, { ...target, finalState: "ready", executorStopUnproven: false }],
      ])
    } finally {
      jest.useRealTimers()
    }
  }
)
