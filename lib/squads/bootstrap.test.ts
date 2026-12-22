import {
  __resetSquadBootstrapForTesting,
  awaitSquadRuntimeReady,
  getSquadRuntimeState,
  isSquadRuntimeReady,
  runSquadBootstrap,
  type SquadBootstrapDeps,
  type SquadBootstrapStage,
} from "./bootstrap"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import {
  getDurableTeamCoordinator,
  __resetDurableTeamCoordinatorForTesting,
} from "@/lib/squads/durable/durable-runtime"
import { beginDurableDispatch } from "@/lib/squads/durable/durable-dispatch"
import { awaitSquadRunSettlement } from "@/lib/squads/squad/watch-squad-run"
import type { AgentTeam } from "@cognia/plugin-contract/types/agent/agent-team"

const mockLiveSidecarSessions = jest.fn<Promise<ReadonlySet<string> | undefined>, []>()
jest.mock("@/lib/ai/agent/execution/sidecar-client", () => ({
  ...jest.requireActual("@/lib/ai/agent/execution/sidecar-client"),
}))
jest.mock("@/lib/native/local-runtime", () => ({
  ...jest.requireActual("@/lib/native/local-runtime"),
  getLiveSidecarSessionIds: () => mockLiveSidecarSessions(),
}))

function deferred<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function harness(over: Partial<SquadBootstrapDeps> = {}) {
  const calls: string[] = []
  const stages: SquadBootstrapStage[] = []
  const disposeBridge = jest.fn(() => calls.push("dispose"))
  const deps: SquadBootstrapDeps = {
    startBridge: () => {
      calls.push("startBridge")
      return disposeBridge
    },
    whenHydrated: async () => {
      calls.push("hydrated")
    },
    setCandidateResolver: () => {
      calls.push("setResolver")
    },
    resolveCandidates: async () => ({}),
    installAdapters: () => {
      calls.push("adapters")
    },
    recoverInterrupts: async () => {
      calls.push("interrupts")
    },
    recoverRuns: async () => {
      calls.push("runs")
      return [{ runId: "r1", status: "recovering" as const }]
    },
    armRecoveries: async () => {
      calls.push("recoveries")
      return { armed: 1, alreadyPending: 0 }
    },
    restoreParkedDelegations: async () => {
      calls.push("parked")
      return { restored: 1, withheld: 0, dropped: 0 }
    },
    watchPullRequests: async () => {
      calls.push("watch")
      return () => calls.push("unwatch")
    },
    onStage: (s) => stages.push(s),
    now: () => 1_000,
    ...over,
  }
  return { calls, stages, deps, disposeBridge }
}

describe("startup stop reconciliation through the recovery bootstrap", () => {
  const fixture = createDbTestFixture()
  beforeAll(fixture.initialize)
  beforeEach(async () => {
    await fixture.restore()
    __resetSquadBootstrapForTesting()
    __resetDurableTeamCoordinatorForTesting()
    mockLiveSidecarSessions.mockReset().mockResolvedValue(new Set())
  })
  afterAll(fixture.dispose)

  it.each(["live", "unknown"] as const)(
    "does not settle a surviving local turn at startup: %s",
    async (mode) => {
      mockLiveSidecarSessions.mockResolvedValue(
        mode === "live" ? new Set(["surviving-session"]) : undefined
      )
      const coordinator = getDurableTeamCoordinator()
      const team = {
        id: "surviving-team",
        leadId: "lead",
        task: "Finish",
        config: {
          repositories: [{ id: "primary", role: "primary", path: "/repo", writable: true }],
        },
      } as AgentTeam
      const runId = `startup-${mode}`
      await coordinator.prepareRun(team, runId)
      await coordinator.registerChild({
        runId,
        childRunId: "survivor",
        runtime: "claude",
        executorRegistry: "sidecar",
        teammateId: "mate",
        taskId: "task",
        repositoryId: "primary",
        access: "read",
        sessionId: "surviving-session",
      })
      await coordinator.store.updateChild("survivor", {
        status: "running",
        startedAt: 1,
        dispatchEpoch: 1,
      })
      await coordinator.store.updateRun(runId, {
        stop: { state: "requested", action: "stop", epoch: 1, requestedAt: 10 },
      })
      const handle = runSquadBootstrap(harness({ recoverRuns: undefined }).deps)
      try {
        expect(await handle.done).toMatchObject({
          ok: true,
          recovered: [{ runId, status: "needs_input" }],
        })
        expect((await coordinator.store.getChild("survivor"))?.stop?.proof).toBeUndefined()
        expect((await getDb().executionRuns.get(`execution:team:${runId}`))?.status).not.toBe(
          "cancelled"
        )
        expect(mockLiveSidecarSessions).toHaveBeenCalled()
      } finally {
        handle.dispose()
      }
    }
  )

  it.each(["stop", "terminate"] as const)(
    "settles the canonical execution run after a persisted %s request",
    async (action) => {
      const coordinator = getDurableTeamCoordinator()
      const runId = `startup-${action}`
      const team = {
        id: "missing-definition",
        leadId: "lead",
        task: "Finish",
        config: {
          repositories: [{ id: "primary", role: "primary", path: "/repo", writable: true }],
        },
      } as AgentTeam
      await coordinator.prepareRun(team, runId)
      const dispatch = await beginDurableDispatch({
        coordinator,
        team,
        runId,
        teammateId: "mate",
        taskId: "task",
        access: "read",
        repositoryId: "primary",
        runtime: "claude",
        executorRegistry: "sidecar",
      })
      // Persist the pre-restart state. This process has no executor or live control;
      // only the production restart rule may establish its stop proof.
      await dispatch.startLocalExecution()
      await coordinator.store.updateRun(runId, {
        stop: { state: "requested", action, epoch: dispatch.dispatchEpoch, requestedAt: 10 },
      })
      const handle = runSquadBootstrap(harness({ recoverRuns: undefined }).deps)
      try {
        expect(await handle.done).toMatchObject({
          ok: true,
          recovered: [{ runId, status: action === "stop" ? "cancelled" : "terminated" }],
        })
        expect(await getDb().executionRuns.get(`execution:team:${runId}`)).toMatchObject({
          status: "cancelled",
        })
        const events = await getDb()
          .executionRunEvents.where("runId")
          .equals(`execution:team:${runId}`)
          .toArray()
        expect(events.filter((event) => event.type === "run.cancelled")).toHaveLength(1)
        await expect(awaitSquadRunSettlement(`execution:team:${runId}`)).resolves.toBe("cancelled")
        const second = runSquadBootstrap(harness({ recoverRuns: undefined }).deps)
        await second.done
        second.dispose()
        expect(
          await getDb()
            .executionRunEvents.where("runId")
            .equals(`execution:team:${runId}`)
            .filter((event) => event.type === "run.cancelled")
            .count()
        ).toBe(1)
      } finally {
        handle.dispose()
      }
    }
  )
})

describe("runSquadBootstrap", () => {
  beforeEach(() => __resetSquadBootstrapForTesting())

  it("is idle, and therefore dispatchable, before any bootstrap runs", async () => {
    expect(getSquadRuntimeState()).toBe("idle")
    expect(isSquadRuntimeReady()).toBe(true)
    await expect(awaitSquadRuntimeReady()).resolves.toBe(true)
  })

  it("runs the stages in order and flips ready at the end", async () => {
    const h = harness()
    const handle = runSquadBootstrap(h.deps)
    expect(getSquadRuntimeState()).toBe("starting")
    expect(isSquadRuntimeReady()).toBe(false)

    const outcome = await handle.done
    expect(outcome).toEqual({
      ok: true,
      recovered: [{ runId: "r1", status: "recovering" }],
      recoveries: { armed: 1, alreadyPending: 0 },
      parkedDelegations: { restored: 1, withheld: 0, dropped: 0 },
      durationMs: 0,
    })
    expect(h.calls).toEqual([
      "setResolver",
      "startBridge",
      "hydrated",
      "adapters",
      "interrupts",
      "runs",
      "recoveries",
      "watch",
      "parked",
    ])
    expect(h.stages).toEqual(["hydrate", "adapters", "recover", "ready"])
    expect(getSquadRuntimeState()).toBe("ready")
    await expect(awaitSquadRuntimeReady()).resolves.toBe(true)
  })

  it("is ready for new runs while boot replays are held, and recovers once they may (ADR-0260 §4)", async () => {
    const { __resetTopicsForTesting, publishTopic, readTopic } =
      await import("@/lib/runtime/topics")
    __resetTopicsForTesting()
    publishTopic("recovery.boot", { allowed: false, reason: "safeBoot" })
    try {
      const h = harness({ countRecoveryCandidates: async () => 2 })
      const handle = runSquadBootstrap(h.deps)
      const outcome = await handle.done
      expect(outcome).toEqual({
        ok: true,
        bootReplayHeld: true,
        parkedDelegations: { restored: 1, withheld: 0, dropped: 0 },
        durationMs: 0,
      })
      expect(h.calls).toEqual([
        "setResolver",
        "startBridge",
        "hydrated",
        "adapters",
        "interrupts",
        "parked",
      ])
      expect(getSquadRuntimeState()).toBe("ready")
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(readTopic("recovery.bootReplayHolds")?.["squad-recovery"]).toBe(2)

      publishTopic("recovery.boot", { allowed: true })
      for (let i = 0; i < 50 && !h.calls.includes("watch"); i += 1)
        await new Promise((resolve) => setTimeout(resolve, 0))
      expect(h.calls.slice(-3)).toEqual(["runs", "recoveries", "watch"])
      handle.dispose()
    } finally {
      __resetTopicsForTesting()
    }
  })

  it("stops watching pull requests with the runtime (R08)", async () => {
    const h = harness()
    const handle = runSquadBootstrap(h.deps)
    await handle.done
    expect(h.calls).not.toContain("unwatch")
    handle.dispose()
    expect(h.calls.filter((call) => call === "unwatch")).toHaveLength(1)
  })

  it("is ready without the pull request watch when it cannot start (R08)", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    const h = harness({
      watchPullRequests: async () => {
        throw new Error("no store")
      },
    })
    const handle = runSquadBootstrap(h.deps)
    expect(await handle.done).toMatchObject({ ok: true })
    expect(warn).toHaveBeenCalledWith("stacked PR watch failed", expect.anything())
    handle.dispose()
    warn.mockRestore()
  })

  it("makes an early launch wait for readiness instead of racing it", async () => {
    const hydrated = deferred()
    const h = harness({ whenHydrated: () => hydrated.promise })
    const handle = runSquadBootstrap(h.deps)
    const waiting = awaitSquadRuntimeReady()
    let settled = false
    void waiting.then(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    hydrated.resolve()
    await expect(waiting).resolves.toBe(true)
    await handle.done
  })

  it("starts without the parked delegations it could not read, and says so (F03)", async () => {
    const h = harness({
      restoreParkedDelegations: async () => {
        throw new Error("store unreadable")
      },
    })
    const outcome = await runSquadBootstrap(h.deps).done
    expect(outcome).toMatchObject({ ok: true, parkedDelegationsFailed: true })
    expect(outcome.parkedDelegations).toBeUndefined()
    expect(getSquadRuntimeState()).toBe("ready")
  })

  it("fails closed: a stage that throws names itself and leaves the runtime refusing", async () => {
    const h = harness({
      installAdapters: () => {
        throw new Error("no deps")
      },
    })
    const outcome = await runSquadBootstrap(h.deps).done
    expect(outcome).toMatchObject({ ok: false, failedStage: "adapters" })
    expect(h.calls).not.toContain("interrupts")
    expect(getSquadRuntimeState()).toBe("failed")
    expect(isSquadRuntimeReady()).toBe(false)
    await expect(awaitSquadRuntimeReady()).resolves.toBe(false)
  })

  it("times out a wait when the bootstrap never finishes", async () => {
    const h = harness({ whenHydrated: () => new Promise<void>(() => {}) })
    runSquadBootstrap(h.deps)
    await expect(awaitSquadRuntimeReady(5)).resolves.toBe(false)
  })

  it("dispose stops the mirror and returns to idle, and a superseded run cannot flip ready", async () => {
    const hydrated = deferred()
    const first = harness({ whenHydrated: () => hydrated.promise })
    const handle = runSquadBootstrap(first.deps)
    handle.dispose()
    expect(getSquadRuntimeState()).toBe("idle")

    const second = harness()
    const next = runSquadBootstrap(second.deps)
    hydrated.resolve()
    const firstOutcome = await handle.done
    expect(firstOutcome.ok).toBe(false)
    // The bridge starts synchronously with the run, so the disposal was
    // immediate and the second run started its own bridge afterwards.
    expect(first.disposeBridge).toHaveBeenCalledTimes(1)
    expect(second.calls.indexOf("startBridge")).toBeGreaterThan(-1)
    const secondOutcome = await next.done
    expect(secondOutcome.ok).toBe(true)
    expect(getSquadRuntimeState()).toBe("ready")
  })

  it("a bootstrap started while one is in flight supersedes it", async () => {
    const hydrated = deferred()
    const first = harness({ whenHydrated: () => hydrated.promise })
    const a = runSquadBootstrap(first.deps)
    const second = harness()
    const b = runSquadBootstrap(second.deps)
    await b.done
    expect(getSquadRuntimeState()).toBe("ready")
    hydrated.resolve()
    const outcome = await a.done
    expect(outcome.ok).toBe(false)
    // The stale run must not have touched the state the live run owns.
    expect(getSquadRuntimeState()).toBe("ready")
    expect(first.calls).not.toContain("adapters")
    // Superseding disposes the older bridge before the newer one starts, so
    // the bridge singleton is never left pointing at a run that lost.
    expect(first.disposeBridge).toHaveBeenCalledTimes(1)
  })

  it("cancels account-owned recovery waiters on replacement and disposal", async () => {
    const signals: AbortSignal[] = []
    const recoverRuns = async (signal: AbortSignal) => {
      signals.push(signal)
      return []
    }
    const first = runSquadBootstrap(harness({ recoverRuns }).deps)
    await first.done
    expect(signals[0].aborted).toBe(false)
    const second = runSquadBootstrap(harness({ recoverRuns }).deps)
    await second.done
    expect(signals[0].aborted).toBe(true)
    first.dispose()
    expect(signals[1].aborted).toBe(false)
    second.dispose()
    expect(signals[1].aborted).toBe(true)
  })

  it("dispose of a superseded run does not touch the live run's bridge", async () => {
    const first = harness({ whenHydrated: () => new Promise<void>(() => {}) })
    const a = runSquadBootstrap(first.deps)
    const second = harness()
    const b = runSquadBootstrap(second.deps)
    a.dispose()
    expect(second.disposeBridge).not.toHaveBeenCalled()
    await b.done
    expect(getSquadRuntimeState()).toBe("ready")
  })
})
