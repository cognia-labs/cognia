/**
 * @jest-environment jsdom
 */

import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { renderHook, waitFor } from "@testing-library/react"
import { getDb } from "@/lib/db/schema"
import { useAdapterHealth } from "./use-adapter-health"

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(restoreDb)

const NOW = 1_700_000_000_000

describe("useAdapterHealth", () => {
  it("returns unknown state when no audit entries exist", async () => {
    const { result } = renderHook(() => useAdapterHealth("lark-empty", { now: () => NOW }))
    await waitFor(() => {
      expect(result.current.current.state).toBe("unknown")
      expect(result.current.buckets).toHaveLength(48)
      expect(result.current.buckets.every((b) => b.state === "unknown")).toBe(true)
      expect(result.current.lastOk).toBeUndefined()
      expect(result.current.lastError).toBeUndefined()
      expect(result.current.pendingOutboundCount).toBe(0)
    })
  })

  it("derives running state from the latest heartbeat snapshot", async () => {
    await getDb().connectorAudit.put({
      id: "hb-running",
      adapterId: "lark-ok",
      kind: "adapter.heartbeat",
      at: NOW - 60_000,
      fields: { state: "running", lastActivityAt: NOW - 90_000, pendingOutboundCount: 3 },
    })
    const { result } = renderHook(() => useAdapterHealth("lark-ok", { now: () => NOW }))
    await waitFor(() => {
      expect(result.current.current.state).toBe("running")
      expect(result.current.pendingOutboundCount).toBe(3)
    })
  })

  it("surfaces lastError when an adapter.error row exists", async () => {
    const errorEntry = {
      id: "err-1",
      adapterId: "lark-err",
      kind: "adapter.error" as const,
      at: NOW - 30_000,
      reason: "auth_failed",
      message: "invalid creds",
    }
    const okEntry = {
      id: "ok-1",
      adapterId: "lark-err",
      kind: "delivery.success" as const,
      at: NOW - 120_000,
    }
    await getDb().connectorAudit.bulkPut([okEntry, errorEntry])
    const { result } = renderHook(() => useAdapterHealth("lark-err", { now: () => NOW }))
    await waitFor(() => {
      expect(result.current.lastError?.id).toBe("err-1")
      expect(result.current.lastOk?.id).toBe("ok-1")
    })
  })

  it("surfaces reauthRequired from the runner's adapter.reauth_required row", async () => {
    await getDb().connectorAudit.bulkPut([
      {
        id: "ok-r",
        adapterId: "slack-reauth",
        kind: "delivery.success" as const,
        at: NOW - 120_000,
      },
      {
        id: "reauth-1",
        adapterId: "slack-reauth",
        kind: "adapter.reauth_required" as const,
        at: NOW - 30_000,
        reason: "auth_failed",
        message: "invalid_auth",
      },
    ])
    const { result } = renderHook(() => useAdapterHealth("slack-reauth", { now: () => NOW }))
    await waitFor(() => {
      expect(result.current.reauthRequired?.id).toBe("reauth-1")
    })
  })

  it("bucketises events into the 24h grid", async () => {
    const inWindow = {
      id: "w-1",
      adapterId: "lark-grid",
      kind: "delivery.success" as const,
      at: NOW - 60 * 60 * 1000, // 1h ago
    }
    const outsideWindow = {
      id: "w-2",
      adapterId: "lark-grid",
      kind: "delivery.success" as const,
      at: NOW - 48 * 60 * 60 * 1000,
    }
    await getDb().connectorAudit.bulkPut([inWindow, outsideWindow])
    const { result } = renderHook(() => useAdapterHealth("lark-grid", { now: () => NOW }))
    await waitFor(() => {
      const hits = result.current.buckets.filter((b) => b.eventCount > 0)
      expect(hits).toHaveLength(1)
      expect(hits[0].state).toBe("running")
    })
  })

  it("returns empty results when adapterId is null", async () => {
    const { result } = renderHook(() => useAdapterHealth(null, { now: () => NOW }))
    await waitFor(() => {
      expect(result.current.current.state).toBe("unknown")
    })
  })

  it("honours custom windowMs + bucketMs", async () => {
    const { result } = renderHook(() =>
      useAdapterHealth("lark-tiny", {
        now: () => NOW,
        windowMs: 60 * 60 * 1000,
        bucketMs: 5 * 60 * 1000,
      })
    )
    await waitFor(() => {
      expect(result.current.buckets).toHaveLength(12)
    })
  })

  it("surfaces breaker + rateBucket snapshots from the latest heartbeat", async () => {
    await getDb().connectorAudit.put({
      id: "aud-runtime-1",
      adapterId: "lark-runtime",
      kind: "adapter.heartbeat",
      at: NOW - 1000,
      fields: {
        state: "running",
        pendingOutboundCount: 0,
        breakerState: "half_open",
        breakerOpenedAt: NOW - 5000,
        breakerFailureRate: 60,
        breakerEventCount: 5,
        rateAvailable: 4.5,
        rateCapacity: 20,
        rateRefillPerSec: 5,
        rateNextRefillAt: NOW + 1000,
      },
    })

    const { result } = renderHook(() => useAdapterHealth("lark-runtime", { now: () => NOW }))
    await waitFor(() => {
      expect(result.current.breaker).toEqual({
        state: "half_open",
        openedAt: NOW - 5000,
        failureRate: 60,
        eventCount: 5,
      })
      expect(result.current.rateBucket).toEqual({
        available: 4.5,
        capacity: 20,
        refillPerSec: 5,
        nextRefillAt: NOW + 1000,
      })
    })
  })

  it("returns null breaker + rateBucket when the heartbeat lacks runtime fields", async () => {
    await getDb().connectorAudit.put({
      id: "aud-legacy",
      adapterId: "lark-legacy",
      kind: "adapter.heartbeat",
      at: NOW - 100,
      fields: { state: "running", pendingOutboundCount: 0 },
    })
    const { result } = renderHook(() => useAdapterHealth("lark-legacy", { now: () => NOW }))
    await waitFor(() => {
      expect(result.current.breaker).toBeNull()
      expect(result.current.rateBucket).toBeNull()
    })
  })

  it("merges heartbeats from the dedicated table with real audit events (v51)", async () => {
    // Heartbeat snapshot lives in connectorHeartbeats; a real error event lives
    // in connectorAudit. The hook must merge both: surface the breaker snapshot
    // from the heartbeat AND the error from the audit stream.
    await getDb().connectorHeartbeats.put({
      id: "hb-merge",
      adapterId: "lark-merge",
      kind: "adapter.heartbeat",
      at: NOW - 1000,
      fields: {
        state: "running",
        pendingOutboundCount: 3,
        breakerState: "open",
        breakerOpenedAt: NOW - 2000,
        breakerFailureRate: 90,
        breakerEventCount: 7,
      },
    })
    await getDb().connectorAudit.put({
      id: "aud-merge-err",
      adapterId: "lark-merge",
      kind: "delivery.error",
      at: NOW - 500,
      reason: "network",
      message: "boom",
    })

    const { result } = renderHook(() => useAdapterHealth("lark-merge", { now: () => NOW }))
    await waitFor(() => {
      // From the dedicated heartbeat table:
      expect(result.current.pendingOutboundCount).toBe(3)
      expect(result.current.breaker).toEqual({
        state: "open",
        openedAt: NOW - 2000,
        failureRate: 90,
        eventCount: 7,
      })
      // From the audit table:
      expect(result.current.lastError?.id).toBe("aud-merge-err")
    })
  })

  it("marks a 12-hour-old running heartbeat stale (unknown) and drops its stale breaker/pending fields (F9, B3)", async () => {
    await getDb().connectorHeartbeats.put({
      id: "hb-stale-12h",
      adapterId: "lark-stale",
      kind: "adapter.heartbeat",
      at: NOW - 12 * 60 * 60 * 1000,
      fields: {
        state: "running",
        pendingOutboundCount: 9,
        breakerState: "open",
        breakerOpenedAt: NOW - 12 * 60 * 60 * 1000,
        breakerFailureRate: 100,
        breakerEventCount: 5,
      },
    })
    const { result } = renderHook(() => useAdapterHealth("lark-stale", { now: () => NOW }))
    await waitFor(() => {
      expect(result.current.current.state).toBe("unknown")
      expect(result.current.current.reason).toBe("heartbeat_stale")
      expect(result.current.pendingOutboundCount).toBe(0)
      expect(result.current.breaker).toBeNull()
    })
  })

  it("isolates adapterId switches on tick 1 and includes real-time events arriving between 60s ticks (#7, #12)", async () => {
    const baseNow = Date.now()
    await getDb().connectorAudit.put({
      id: "aud-a-err",
      adapterId: "adapter-a",
      kind: "adapter.error",
      at: baseNow - 1000,
      reason: "adapter_a_down",
    })
    const { result, rerender } = renderHook(({ id }: { id: string }) => useAdapterHealth(id), {
      initialProps: { id: "adapter-a" },
    })
    await waitFor(() => {
      expect(result.current.current.state).toBe("down")
      expect(result.current.lastError?.id).toBe("aud-a-err")
    })

    // Switching adapterId must immediately enter loading state without showing Adapter A error.
    rerender({ id: "adapter-b" })
    expect(result.current.lastError).toBeUndefined()

    // A real-time event arriving seconds after mount (before the next 60s tick) must appear in buckets.
    const liveAt = Date.now() + 5_000
    await getDb().connectorAudit.put({
      id: "aud-b-live",
      adapterId: "adapter-b",
      kind: "adapter.error",
      at: liveAt,
      reason: "live_fault",
    })
    await waitFor(() => {
      expect(result.current.current.state).toBe("down")
      const totalEvents = result.current.buckets.reduce((sum, b) => sum + b.eventCount, 0)
      expect(totalEvents).toBeGreaterThanOrEqual(1)
    })
  })
})
