/**
 * @jest-environment jsdom
 */
import "fake-indexeddb/auto"
import {
  DEFAULT_LEASE_TTL_MS,
  claimRunLease,
  claimRunLeaseFence,
  getExecutorId,
  heldRunIds,
  isExecutorAlive,
  releaseRunLease,
  renewRunLease,
  startLeaseHeartbeat,
  stopLeaseHeartbeat,
  __resetRunLeaseForTesting,
} from "./run-lease"
import { __resetDbForTesting, getDb, whenSeeded } from "@/lib/db/schema"
import type { WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"

jest.setTimeout(30_000)

function runRow(overrides: Partial<WorkflowRunRow> = {}): WorkflowRunRow {
  return {
    id: "run_lease",
    workflowId: "wf_1",
    status: "running",
    triggerKind: "trigger.manual",
    triggerPayload: {},
    startedAt: 1,
    workflowSnapshot: {} as WorkflowRunRow["workflowSnapshot"],
    ...overrides,
  }
}

beforeAll(async () => {
  await getDb().delete()
  __resetDbForTesting()
  getDb()
  await whenSeeded()
})

beforeEach(async () => {
  __resetRunLeaseForTesting()
  await getDb().workflowRuns.clear()
  await getDb().workflowRuns.put(runRow())
})

afterEach(() => __resetRunLeaseForTesting())

describe("executor identity", () => {
  it("is stable within a process and prefixed", () => {
    const id = getExecutorId()
    expect(id).toMatch(/^exec_/)
    expect(getExecutorId()).toBe(id)
  })
})

describe("executor lock", () => {
  const held = new Set<string>()
  const locks = {
    request: async (name: string, callback: () => Promise<void>) => {
      held.add(name)
      await callback()
      held.delete(name)
    },
    query: async () => ({ held: [...held].map((name) => ({ name })) }),
  }
  const useLocks = (value: unknown) =>
    Object.defineProperty(navigator, "locks", { configurable: true, value })

  beforeEach(() => held.clear())
  afterEach(() => Reflect.deleteProperty(navigator, "locks"))

  it("is taken before the lease is written, once", async () => {
    let leaseWhenLocked: unknown = "not locked"
    useLocks({
      ...locks,
      request: async (name: string, callback: () => Promise<void>) => {
        leaseWhenLocked = (await getDb().workflowRuns.get("run_lease"))?.lease
        return locks.request(name, callback)
      },
    })
    expect(await claimRunLease("run_lease")).toBe("claimed")
    expect(leaseWhenLocked).toBeUndefined()
    await claimRunLease("run_lease")
    expect([...held]).toEqual([`cognia:workflow-executor:${getExecutorId()}`])
  })

  it("tells an open tab from a closed one", async () => {
    useLocks(locks)
    held.add("cognia:workflow-executor:exec_open")
    expect(await isExecutorAlive("exec_open")).toBe(true)
    expect(await isExecutorAlive("exec_closed")).toBe(false)
    expect(await isExecutorAlive(getExecutorId())).toBe(true)
  })

  it("says so when the host cannot tell, and still claims", async () => {
    expect(await isExecutorAlive("exec_other")).toBeUndefined()
    const refuse = () => Promise.reject(new Error("SecurityError"))
    useLocks({ request: refuse, query: refuse })
    expect(await isExecutorAlive("exec_other")).toBeUndefined()
    expect(await claimRunLease("run_lease")).toBe("claimed")
  })
})

describe("claimRunLease", () => {
  it("claims a lease-free run and stamps expiry", async () => {
    expect(await claimRunLease("run_lease", { nowMs: 1_000 })).toBe("claimed")
    const row = await getDb().workflowRuns.get("run_lease")
    expect(row?.lease).toMatchObject({
      ownerId: getExecutorId(),
      claimedAt: 1_000,
      expiresAt: 1_000 + DEFAULT_LEASE_TTL_MS,
    })
  })

  it("re-claims its own lease (idempotent) preserving claimedAt", async () => {
    await claimRunLease("run_lease", { nowMs: 1_000 })
    expect(await claimRunLease("run_lease", { nowMs: 5_000 })).toBe("claimed")
    const row = await getDb().workflowRuns.get("run_lease")
    expect(row?.lease?.claimedAt).toBe(1_000)
    expect(row?.lease?.expiresAt).toBe(5_000 + DEFAULT_LEASE_TTL_MS)
  })

  it("refuses a live lease held by another executor, claims a stale one", async () => {
    await claimRunLease("run_lease", { ownerId: "exec_other", nowMs: 1_000 })
    expect(await claimRunLease("run_lease", { nowMs: 2_000 })).toBe("held")
    // Past the other executor's expiry the claim goes through.
    expect(await claimRunLease("run_lease", { nowMs: 1_000 + DEFAULT_LEASE_TTL_MS + 1 })).toBe(
      "claimed"
    )
  })

  it("adds up the time executors drove the run, up to a vanished one's last beat", async () => {
    await claimRunLease("run_lease", { ownerId: "exec_other", nowMs: 1_000 })
    await renewRunLease("run_lease", { ownerId: "exec_other", nowMs: 21_000 })
    // It was gone for an hour before this executor took over.
    expect(await claimRunLeaseFence("run_lease", { nowMs: 3_600_000 })).toMatchObject({
      outcome: "claimed",
      drivenMs: 20_000,
    })
    expect((await getDb().workflowRuns.get("run_lease"))?.drivenMs).toBe(20_000)
  })

  it("books the time of a lease it is handed back", async () => {
    await claimRunLease("run_lease", { nowMs: Date.now() - 5_000 })
    await releaseRunLease("run_lease")
    const row = await getDb().workflowRuns.get("run_lease")
    expect(row?.lease).toBeUndefined()
    expect(row?.drivenMs).toBeGreaterThanOrEqual(5_000)
    expect(row?.drivenMs).toBeLessThan(6_000)
  })

  it("reports not-found for unknown runs", async () => {
    expect(await claimRunLease("run_ghost")).toBe("not-found")
  })
})

describe("renew / release", () => {
  it("renews only while owning", async () => {
    await claimRunLease("run_lease", { nowMs: 1_000 })
    expect(await renewRunLease("run_lease", { nowMs: 10_000 })).toBe(true)
    expect((await getDb().workflowRuns.get("run_lease"))?.lease?.expiresAt).toBe(
      10_000 + DEFAULT_LEASE_TTL_MS
    )
    expect(await renewRunLease("run_lease", { ownerId: "exec_other" })).toBe(false)
  })

  it("release drops the lease only for the owner and is idempotent", async () => {
    await claimRunLease("run_lease")
    await releaseRunLease("run_lease", "exec_other")
    expect((await getDb().workflowRuns.get("run_lease"))?.lease).toBeDefined()
    await releaseRunLease("run_lease")
    expect((await getDb().workflowRuns.get("run_lease"))?.lease).toBeUndefined()
    await releaseRunLease("run_lease")
  })
})

describe("lease heartbeat", () => {
  it("renews on a cadence and fires onCancelRequested when stamped", async () => {
    await claimRunLease("run_lease")
    const onCancel = jest.fn()
    // ttl 3s → beat every 1s.
    startLeaseHeartbeat("run_lease", { ttlMs: 3_000, onCancelRequested: onCancel })
    await getDb().workflowRuns.update("run_lease", { cancelRequestedAt: Date.now() })
    await new Promise((resolve) => setTimeout(resolve, 1_300))
    expect(onCancel).toHaveBeenCalled()
    stopLeaseHeartbeat("run_lease")
  })

  it("reports a lost lease once and stops renewing when another executor holds it", async () => {
    await claimRunLease("run_lease")
    const onLeaseLost = jest.fn()
    startLeaseHeartbeat("run_lease", { ttlMs: 3_000, onLeaseLost })
    // Another executor took the run over (this one stalled past the TTL).
    await getDb().workflowRuns.update("run_lease", {
      lease: { ownerId: "exec-other", claimedAt: Date.now(), expiresAt: Date.now() + 30_000 },
    })
    await new Promise((resolve) => setTimeout(resolve, 2_300))
    expect(onLeaseLost).toHaveBeenCalledTimes(1)
    expect((await getDb().workflowRuns.get("run_lease"))?.lease?.ownerId).toBe("exec-other")
  })

  it("does not treat a healthy renewal as a loss", async () => {
    await claimRunLease("run_lease")
    const onLeaseLost = jest.fn()
    startLeaseHeartbeat("run_lease", { ttlMs: 3_000, onLeaseLost })
    await new Promise((resolve) => setTimeout(resolve, 1_300))
    expect(onLeaseLost).not.toHaveBeenCalled()
    stopLeaseHeartbeat("run_lease")
  })

  it("stop is idempotent and a superseded stop() does not kill the replacement heartbeat", async () => {
    await claimRunLease("run_lease")
    const stopFirst = startLeaseHeartbeat("run_lease", { ttlMs: 3_000 })
    const stopSecond = startLeaseHeartbeat("run_lease", { ttlMs: 3_000 })
    stopFirst()
    expect(heldRunIds()).toEqual(["run_lease"])
    stopSecond()
    expect(heldRunIds()).toEqual([])
    stopSecond()
  })

  it("does not fire onCancelRequested when stopped while a tick is in flight", async () => {
    await claimRunLease("run_lease")
    await getDb().workflowRuns.update("run_lease", {
      lease: { ownerId: "exec-other", claimedAt: Date.now(), expiresAt: Date.now() + 30_000 },
      cancelRequestedAt: Date.now(),
    })
    let tick!: () => void
    const intervalSpy = jest.spyOn(globalThis, "setInterval").mockImplementation(((
      fn: () => void
    ) => {
      tick = fn
      return 12345 as unknown as ReturnType<typeof setInterval>
    }) as typeof setInterval)
    const clearSpy = jest.spyOn(globalThis, "clearInterval").mockImplementation(() => undefined)
    try {
      const onCancel = jest.fn()
      const onLeaseLost = jest.fn()
      const stop = startLeaseHeartbeat("run_lease", {
        ttlMs: 3_000,
        onCancelRequested: onCancel,
        onLeaseLost,
      })
      tick()
      stop()
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(onCancel).not.toHaveBeenCalled()
      expect(onLeaseLost).not.toHaveBeenCalled()
    } finally {
      intervalSpy.mockRestore()
      clearSpy.mockRestore()
    }
  })

  it("refuses to claim a terminal row and atomically tracks firstStart across claims (WT-01, WT-02)", async () => {
    const { claimRunLeaseFence } = await import("./run-lease")
    const first = await claimRunLeaseFence("run_lease", { ownerId: "exec-1", nowMs: 1_000 })
    expect(first).toMatchObject({ outcome: "claimed", attempt: 1, firstStart: true })

    // After lease expires, a second claim is a resume (`firstStart: false`, `attempt: 2`).
    const second = await claimRunLeaseFence("run_lease", {
      ownerId: "exec-2",
      nowMs: 1_000 + DEFAULT_LEASE_TTL_MS + 1,
    })
    expect(second).toMatchObject({ outcome: "claimed", attempt: 2, firstStart: false })

    // Once terminal, claiming must be rejected so no late `run_started` can fire.
    await getDb().workflowRuns.update("run_lease", { status: "cancelled", completedAt: 50_000 })
    const afterTerminal = await claimRunLeaseFence("run_lease", {
      ownerId: "exec-3",
      nowMs: 60_000,
    })
    expect(afterTerminal.outcome).toBe("terminal")
  })
})
