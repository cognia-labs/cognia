import { useTaskWorkspaceStore } from "./task-workspace-store"

describe("task workspace store", () => {
  beforeEach(() => useTaskWorkspaceStore.getState().clear())

  it("refreshes resources without completing the owned running lease", () => {
    useTaskWorkspaceStore.getState().activate({
      taskId: "task-1",
      runId: "run-1",
      sessionId: "session-1",
      workspaceRoot: "/repo",
      executionRoot: "/isolated",
      state: "running",
    })
    useTaskWorkspaceStore.getState().ingestEvent({
      taskId: "task-1",
      runId: "run-1",
      revision: 1,
      changes: [{ path: "src/a.ts", kind: "modified" }],
      overflow: false,
      resyncRequired: false,
    })
    expect(useTaskWorkspaceStore.getState().provisionalByRun["run-1"]).toBeDefined()

    useTaskWorkspaceStore.getState().reconcile("session-1", [])
    expect(useTaskWorkspaceStore.getState().provisionalByRun["run-1"]).toBeUndefined()
    expect(useTaskWorkspaceStore.getState().activeBySession["session-1"].state).toBe("running")
    expect(useTaskWorkspaceStore.getState().ownedRunBySession["session-1"]).toBe("run-1")
  })

  it("T005 ignores a late activation from a prior account", () => {
    useTaskWorkspaceStore.getState().activate({
      taskId: "task",
      runId: "old",
      sessionId: "session",
      workspaceRoot: "/repo",
      executionRoot: "/isolated",
      state: "running",
      databaseScope: {
        databaseName: "other",
        databaseEpoch: 1,
        isActive: () => false,
        assertActive: jest.fn(),
      },
    })
    expect(useTaskWorkspaceStore.getState().activeBySession).toEqual({})
    expect(useTaskWorkspaceStore.getState().activeByRun).toEqual({})
  })

  it("T108 binds a late journal to its own run without replacing the newer turn in the session", () => {
    const store = useTaskWorkspaceStore.getState()
    for (const runId of ["first", "second"]) {
      store.activate({
        runId,
        taskId: "same",
        sessionId: "session",
        workspaceRoot: "/repo",
        executionRoot: "/isolated",
        state: "running",
      })
    }
    store.bindExecutionRun("first", "host-first")
    store.bindExecutionRun("second", "host-second")
    const { activeByRun, activeBySession } = useTaskWorkspaceStore.getState()
    expect(activeByRun.first.executionRunId).toBe("host-first")
    expect(activeByRun.second.executionRunId).toBe("host-second")
    expect(activeBySession.session).toEqual(activeByRun.second)
  })

  it("ignores stale watcher revisions", () => {
    const state = useTaskWorkspaceStore.getState()
    state.ingestEvent({
      taskId: "task-1",
      runId: "run-1",
      revision: 2,
      changes: [{ path: "new.ts", kind: "created" }],
      overflow: false,
      resyncRequired: false,
    })
    state.ingestEvent({
      taskId: "task-1",
      runId: "run-1",
      revision: 1,
      changes: [{ path: "old.ts", kind: "created" }],
      overflow: false,
      resyncRequired: false,
    })
    expect(useTaskWorkspaceStore.getState().provisionalByRun["run-1"].changes[0].path).toBe(
      "new.ts"
    )

    state.ingestEvent({
      taskId: "task-1",
      runId: "run-1",
      revision: 3,
      changes: [{ path: "newest.ts", kind: "modified" }],
      overflow: true,
      resyncRequired: true,
    })
    expect(useTaskWorkspaceStore.getState().provisionalByRun["run-1"].revision).toBe(3)
  })

  it("leaves state unchanged when reconciling an inactive session", () => {
    const before = useTaskWorkspaceStore.getState()
    before.reconcile("missing", [])
    expect(useTaskWorkspaceStore.getState().activeBySession).toEqual({})
    expect(useTaskWorkspaceStore.getState().resourcesByTask).toEqual({})
  })

  it("binds a late-created trace span to the active workspace run", () => {
    const state = useTaskWorkspaceStore.getState()
    state.activate({
      taskId: "task-1",
      runId: "run-1",
      sessionId: "session-1",
      workspaceRoot: "/repo",
      executionRoot: "/isolated",
      state: "running",
      origin: { kind: "remote", hostId: "host-a", accountId: "account-a" },
    })
    state.bindTrace("session-1", "trace-1", "span-1")
    expect(useTaskWorkspaceStore.getState().activeBySession["session-1"]).toEqual(
      expect.objectContaining({
        traceId: "trace-1",
        traceSpanId: "span-1",
        origin: { kind: "remote", hostId: "host-a", accountId: "account-a" },
      })
    )
    expect(useTaskWorkspaceStore.getState().activeByRun["run-1"]).toEqual(
      expect.objectContaining({
        traceId: "trace-1",
        traceSpanId: "span-1",
        origin: { kind: "remote", hostId: "host-a", accountId: "account-a" },
      })
    )
  })

  it("retains metadata for parallel runs in one session", () => {
    const state = useTaskWorkspaceStore.getState()
    for (const runId of ["run-1", "run-2"]) {
      state.activate({
        taskId: "task-1",
        runId,
        sessionId: "session-1",
        workspaceRoot: "/repo",
        executionRoot: `/isolated/${runId}`,
        state: "running",
      })
    }
    expect(Object.keys(useTaskWorkspaceStore.getState().activeByRun)).toEqual(["run-1", "run-2"])
  })

  it("reconciles a grouped member by run without replacing the primary session run", () => {
    const state = useTaskWorkspaceStore.getState()
    for (const runId of ["run-additional", "run-primary"]) {
      state.activate({
        taskId: `task-${runId}`,
        runId,
        sessionId: "session-1",
        workspaceRoot: "/repo",
        executionRoot: `/isolated/${runId}`,
        state: "running",
      })
    }
    state.ingestEvent({
      taskId: "task-run-additional",
      runId: "run-additional",
      revision: 1,
      changes: [{ path: "docs.md", kind: "modified" }],
      overflow: false,
      resyncRequired: false,
    })

    useTaskWorkspaceStore.getState().reconcileRun("run-additional", [])

    expect(useTaskWorkspaceStore.getState().activeByRun["run-additional"].state).toBe("running")
    expect(useTaskWorkspaceStore.getState().activeBySession["session-1"].runId).toBe("run-primary")
    expect(useTaskWorkspaceStore.getState().provisionalByRun["run-additional"]).toBeUndefined()
  })

  it("ignores reconciliation for a run that is no longer active", () => {
    const before = useTaskWorkspaceStore.getState()

    before.reconcileRun("missing-run", [])

    expect(useTaskWorkspaceStore.getState()).toBe(before)
  })

  it("reconciles the session projection when the grouped run is primary", () => {
    const state = useTaskWorkspaceStore.getState()
    state.activate({
      taskId: "task-primary",
      runId: "run-primary",
      sessionId: "session-primary",
      workspaceRoot: "/repo",
      executionRoot: "/isolated/primary",
      state: "running",
    })

    useTaskWorkspaceStore.getState().reconcileRun("run-primary", [])

    expect(useTaskWorkspaceStore.getState().activeBySession["session-primary"].state).toBe(
      "running"
    )
  })

  it.each(["ready", "failed", "cancelled"] as const)(
    "ends ownership only after an authoritative %s result",
    (finalState) => {
      const store = useTaskWorkspaceStore.getState()
      store.activate({
        taskId: "task",
        runId: "run",
        sessionId: "session",
        workspaceRoot: "/repo",
        executionRoot: "/repo",
        state: "running",
      })
      store.completeRun("run", finalState, [])
      expect(useTaskWorkspaceStore.getState().activeByRun.run.state).toBe(finalState)
      expect(useTaskWorkspaceStore.getState().activeBySession.session.state).toBe(finalState)
      expect(useTaskWorkspaceStore.getState().ownedRunBySession.session).toBeUndefined()
    }
  )

  it("completes the captured run without releasing a newer lease or replacing its resource cache", () => {
    const store = useTaskWorkspaceStore.getState()
    const base = {
      taskId: "task",
      sessionId: "session",
      workspaceRoot: "/repo",
      executionRoot: "/repo",
      state: "running" as const,
    }
    store.activate({ ...base, runId: "old" })
    store.activate({ ...base, runId: "next" })
    store.reconcileRun("next", [])
    const currentCache = useTaskWorkspaceStore.getState().resourcesByTask.task
    store.completeRun("old", "cancelled", [])
    expect(useTaskWorkspaceStore.getState().activeByRun.old.state).toBe("cancelled")
    expect(useTaskWorkspaceStore.getState().activeBySession.session.runId).toBe("next")
    expect(useTaskWorkspaceStore.getState().ownedRunBySession.session).toBe("next")
    expect(useTaskWorkspaceStore.getState().resourcesByTask.task).toBe(currentCache)
  })

  it("does not create renderer ownership for retained ready history", () => {
    useTaskWorkspaceStore.getState().activate({
      taskId: "task",
      runId: "old",
      sessionId: "session",
      workspaceRoot: "/repo",
      executionRoot: "/repo",
      state: "ready",
    })
    expect(useTaskWorkspaceStore.getState().ownedRunBySession.session).toBeUndefined()
  })

  it("caps retained completed runs and preserves unchanged map references on completeRun", () => {
    const store = useTaskWorkspaceStore.getState()
    for (let i = 0; i < 210; i += 1) {
      store.activate({
        taskId: `task-${i}`,
        runId: `run-${i}`,
        sessionId: "s-main",
        workspaceRoot: "/repo",
        executionRoot: "/repo",
        state: "running",
      })
      store.completeRun(`run-${i}`, "ready", [])
    }
    expect(Object.keys(useTaskWorkspaceStore.getState().activeByRun).length).toBeLessThanOrEqual(
      200
    )

    // bindTrace no-ops when traceId + traceSpanId are already bound.
    store.bindTrace("s-main", "t1", "sp1")
    const before = useTaskWorkspaceStore.getState()
    store.bindTrace("s-main", "t1", "sp1")
    expect(useTaskWorkspaceStore.getState()).toBe(before)
  })
})
