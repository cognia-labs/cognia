/**
 * Coverage for the pure bucket/classify helpers in `derive-history.ts`.
 */

import type { AuditEntry } from "@cognia/plugin-contract/types/connectors/audit"
import {
  deriveCurrentState,
  deriveHistory,
  deriveLastError,
  deriveLastOk,
  deriveReauthRequired,
} from "./derive-history"

function audit(partial: Partial<AuditEntry> & Pick<AuditEntry, "kind" | "at">): AuditEntry {
  return {
    id: `aud_${partial.kind}_${partial.at}`,
    adapterId: "lark-1",
    ...partial,
  }
}

const NOW = 1_700_000_000_000

describe("deriveHistory", () => {
  it("returns 48 buckets covering the last 24h at 30min resolution", () => {
    const buckets = deriveHistory([], { now: NOW })
    expect(buckets).toHaveLength(48)
    expect(buckets[0].bucketStart).toBe(NOW - 24 * 60 * 60 * 1000)
    expect(buckets[buckets.length - 1].bucketEnd).toBe(NOW)
  })

  it("an empty entry list yields unknown buckets", () => {
    const buckets = deriveHistory([], { now: NOW })
    expect(buckets.every((b) => b.state === "unknown")).toBe(true)
    expect(buckets.every((b) => b.eventCount === 0)).toBe(true)
  })

  it("classifies a heartbeat (running) bucket as running", () => {
    const buckets = deriveHistory(
      [
        audit({
          kind: "adapter.heartbeat",
          at: NOW - 60 * 60 * 1000,
          fields: { state: "running" },
        }),
      ],
      { now: NOW }
    )
    const hit = buckets.find((b) => b.eventCount > 0)!
    expect(hit.state).toBe("running")
    expect(hit.eventCount).toBe(1)
  })

  it("severity precedence: down beats degraded beats running in the same bucket", () => {
    const at = NOW - 5 * 60 * 1000
    const buckets = deriveHistory(
      [
        audit({ kind: "delivery.success", at }),
        audit({ kind: "circuit.opened", at: at + 1 }),
        audit({ kind: "adapter.error", at: at + 2 }),
      ],
      { now: NOW }
    )
    const hit = buckets[buckets.length - 1]
    expect(hit.state).toBe("down")
    expect(hit.eventCount).toBe(3)
  })

  it("classifies deferred_quiet_hours as degraded", () => {
    const buckets = deriveHistory(
      [audit({ kind: "inbound.deferred_quiet_hours", at: NOW - 30 * 60 * 1000 })],
      { now: NOW }
    )
    const hit = buckets.find((b) => b.eventCount > 0)!
    expect(hit.state).toBe("degraded")
  })

  it("heartbeat field state 'starting' classifies as starting", () => {
    const buckets = deriveHistory(
      [
        audit({
          kind: "adapter.heartbeat",
          at: NOW - 10 * 60 * 1000,
          fields: { state: "starting" },
        }),
      ],
      { now: NOW }
    )
    const hit = buckets.find((b) => b.eventCount > 0)!
    expect(hit.state).toBe("starting")
  })

  it("ignores entries outside the window", () => {
    const buckets = deriveHistory(
      [
        audit({ kind: "delivery.success", at: NOW - 48 * 60 * 60 * 1000 }), // old
        audit({ kind: "delivery.success", at: NOW + 60 * 1000 }), // future
      ],
      { now: NOW }
    )
    expect(buckets.every((b) => b.eventCount === 0)).toBe(true)
  })

  it("honours custom windowMs + bucketMs", () => {
    const buckets = deriveHistory([], {
      now: NOW,
      windowMs: 60 * 60 * 1000,
      bucketMs: 5 * 60 * 1000,
    })
    expect(buckets).toHaveLength(12) // 12 × 5min = 1h
  })
})

describe("deriveCurrentState", () => {
  it("returns unknown for an empty list", () => {
    expect(deriveCurrentState([])).toEqual({ state: "unknown" })
  })

  it("reads the latest adapter.heartbeat snapshot", () => {
    const result = deriveCurrentState([
      audit({
        kind: "adapter.heartbeat",
        at: NOW - 30_000,
        fields: { state: "degraded", reason: "rate limited", lastActivityAt: NOW - 60_000 },
      }),
      audit({ kind: "delivery.success", at: NOW - 60_000 }),
    ])
    expect(result.state).toBe("degraded")
    expect(result.reason).toBe("rate limited")
    expect(result.lastActivityAt).toBe(NOW - 60_000)
  })

  it("falls back to classify(latest non-heartbeat) when no heartbeat exists", () => {
    const result = deriveCurrentState([
      audit({ kind: "delivery.success", at: NOW - 120_000 }),
      audit({ kind: "adapter.error", at: NOW - 60_000, reason: "auth_failed" }),
    ])
    expect(result.state).toBe("down")
    expect(result.reason).toBe("auth_failed")
  })

  it("heartbeat state 'running' surfaces as running by default", () => {
    const result = deriveCurrentState(
      [audit({ kind: "adapter.heartbeat", at: NOW - 30_000, fields: {} })],
      { now: NOW }
    )
    expect(result.state).toBe("running")
  })

  it("degrades stale running/starting heartbeats to unknown when older than TTL, without masking newer faults or adapter.stopped (F9, B3)", () => {
    const twelveHoursAgo = NOW - 12 * 60 * 60 * 1000
    const stale = deriveCurrentState(
      [audit({ kind: "adapter.heartbeat", at: twelveHoursAgo, fields: { state: "running" } })],
      { now: NOW }
    )
    expect(stale).toMatchObject({ state: "unknown", reason: "heartbeat_stale", at: twelveHoursAgo })

    // A newer fault event (adapter.error / delivery.deadlettered) MUST NOT be masked by an older heartbeat!
    const masked = deriveCurrentState(
      [
        audit({ kind: "adapter.heartbeat", at: NOW - 10 * 60_000, fields: { state: "running" } }),
        audit({ kind: "adapter.error", at: NOW - 60_000, reason: "transport_error" }),
      ],
      { now: NOW }
    )
    expect(masked).toMatchObject({ state: "down", reason: "transport_error" })

    // An explicit adapter.stopped event stays starting/stopped rather than reporting heartbeat_stale,
    // even when an older heartbeat preceded it.
    const stopped = deriveCurrentState(
      [
        audit({
          kind: "adapter.heartbeat",
          at: twelveHoursAgo - 60_000,
          fields: { state: "running" },
        }),
        audit({ kind: "adapter.stopped", at: twelveHoursAgo, reason: "user_disabled" }),
      ],
      { now: NOW }
    )
    expect(stopped).toMatchObject({
      state: "starting",
      reason: "user_disabled",
      at: twelveHoursAgo,
    })

    // Without heartbeats, a 23h-old error must not override a fresh delivery.success (#11).
    const recoveredNoHeartbeat = deriveCurrentState(
      [
        audit({ kind: "delivery.error", at: NOW - 23 * 60 * 60 * 1000, reason: "transient" }),
        audit({ kind: "delivery.success", at: NOW - 1000 }),
      ],
      { now: NOW }
    )
    expect(recoveredNoHeartbeat.state).toBe("running")

    // An explicit stop after a fault beats the older fault (#11).
    const stoppedAfterError = deriveCurrentState(
      [
        audit({ kind: "adapter.heartbeat", at: NOW - 30_000, fields: { state: "running" } }),
        audit({ kind: "adapter.error", at: NOW - 20_000, reason: "network" }),
        audit({ kind: "adapter.stopped", at: NOW - 10_000, reason: "stopped_by_user" }),
      ],
      { now: NOW }
    )
    expect(stoppedAfterError).toMatchObject({ state: "starting", reason: "stopped_by_user" })

    // A fault after heartbeat followed by a healthy recovery signal does not linger (#11).
    const recoveredAfterHeartbeat = deriveCurrentState(
      [
        audit({ kind: "adapter.heartbeat", at: NOW - 30_000, fields: { state: "running" } }),
        audit({ kind: "delivery.error", at: NOW - 20_000, reason: "transient" }),
        audit({ kind: "delivery.success", at: NOW - 5_000 }),
      ],
      { now: NOW }
    )
    expect(recoveredAfterHeartbeat.state).toBe("running")

    // #8a boundary preserved: delivery.success MUST NOT override a down or stale inbound heartbeat.
    const downHeartbeatWithOutbound = deriveCurrentState(
      [
        audit({
          kind: "adapter.heartbeat",
          at: NOW - 40_000,
          fields: { state: "down", reason: "ws_closed" },
        }),
        audit({ kind: "delivery.success", at: NOW - 5_000 }),
      ],
      { now: NOW }
    )
    expect(downHeartbeatWithOutbound).toMatchObject({ state: "down", reason: "ws_closed" })

    const staleHeartbeatWithOutbound = deriveCurrentState(
      [
        audit({ kind: "adapter.heartbeat", at: NOW - 10 * 60_000, fields: { state: "running" } }),
        audit({ kind: "delivery.success", at: NOW - 5_000 }),
      ],
      { now: NOW }
    )
    expect(staleHeartbeatWithOutbound).toMatchObject({
      state: "unknown",
      reason: "heartbeat_stale",
    })

    // #8b: An explicit fresh adapter.started resets a prior down or stale heartbeat.
    const restartedAfterDown = deriveCurrentState(
      [
        audit({
          kind: "adapter.heartbeat",
          at: NOW - 40_000,
          fields: { state: "down", reason: "ws_closed" },
        }),
        audit({ kind: "adapter.started", at: NOW - 10_000 }),
      ],
      { now: NOW }
    )
    expect(restartedAfterDown).toMatchObject({ state: "running", at: NOW - 10_000 })

    // #8c: Deterministic same-millisecond tie-breaking regardless of array order.
    const tieStopA = deriveCurrentState(
      [
        audit({ kind: "adapter.error", at: NOW - 1000, reason: "crash" }),
        audit({ kind: "adapter.stopped", at: NOW - 1000, reason: "shutdown" }),
      ],
      { now: NOW }
    )
    const tieStopB = deriveCurrentState(
      [
        audit({ kind: "adapter.stopped", at: NOW - 1000, reason: "shutdown" }),
        audit({ kind: "adapter.error", at: NOW - 1000, reason: "crash" }),
      ],
      { now: NOW }
    )
    expect(tieStopA).toMatchObject({ state: "starting", reason: "shutdown" })
    expect(tieStopB).toMatchObject({ state: "starting", reason: "shutdown" })

    const tieFault = deriveCurrentState(
      [
        audit({ kind: "adapter.heartbeat", at: NOW - 1000, fields: { state: "running" } }),
        audit({ kind: "adapter.error", at: NOW - 1000, reason: "same_ms_error" }),
      ],
      { now: NOW }
    )
    expect(tieFault).toMatchObject({ state: "down", reason: "same_ms_error" })
  })
})

describe("deriveLastError", () => {
  it("returns undefined when no error rows exist", () => {
    expect(deriveLastError([])).toBeUndefined()
    expect(deriveLastError([audit({ kind: "delivery.success", at: NOW })])).toBeUndefined()
  })

  it("returns the newest delivery.error / adapter.error / deadletter", () => {
    const newer = audit({
      kind: "delivery.deadlettered",
      at: NOW - 1000,
      reason: "rate limit hit",
    })
    const older = audit({ kind: "delivery.error", at: NOW - 10_000 })
    const result = deriveLastError([older, newer])
    expect(result).toBe(newer)
  })

  it("includes inbound.signature_failed", () => {
    const sig = audit({ kind: "inbound.signature_failed", at: NOW - 500 })
    expect(deriveLastError([sig])).toBe(sig)
  })
})

describe("deriveLastOk", () => {
  it("returns undefined when no success rows exist", () => {
    expect(deriveLastOk([])).toBeUndefined()
  })

  it("returns the newest delivery.success / inbound.received / heartbeat (running)", () => {
    const newer = audit({
      kind: "adapter.heartbeat",
      at: NOW - 100,
      fields: { state: "running" },
    })
    const older = audit({ kind: "delivery.success", at: NOW - 1000 })
    expect(deriveLastOk([older, newer])).toBe(newer)
  })

  it("ignores heartbeats whose state is not running", () => {
    const degraded = audit({
      kind: "adapter.heartbeat",
      at: NOW - 100,
      fields: { state: "degraded" },
    })
    const success = audit({ kind: "delivery.success", at: NOW - 1000 })
    expect(deriveLastOk([degraded, success])).toBe(success)
  })
})

describe("deriveReauthRequired", () => {
  const reauth = (at: number) =>
    audit({ kind: "adapter.reauth_required", at, reason: "auth_failed", message: "401" })
  const heartbeat = (at: number, reason?: string, state = "running") =>
    audit({ kind: "adapter.heartbeat", at, reason, fields: { state, reason } })

  it("is undefined with no signal", () => {
    expect(deriveReauthRequired([])).toBeUndefined()
    expect(deriveReauthRequired([heartbeat(NOW)])).toBeUndefined()
  })

  it("returns the runner's reauth row while nothing has cleared it", () => {
    const row = reauth(NOW - 1000)
    expect(deriveReauthRequired([row])).toBe(row)
  })

  it("a healthy heartbeat does not clear the runner's reauth row", () => {
    const row = reauth(NOW - 5000)
    expect(deriveReauthRequired([row, heartbeat(NOW - 100)])).toBe(row)
  })

  it.each(["delivery.success", "adapter.credentials_rotated", "credential.refreshed"] as const)(
    "a newer %s clears it",
    (kind) => {
      expect(deriveReauthRequired([reauth(NOW - 5000), audit({ kind, at: NOW - 100 })])).toBe(
        undefined
      )
    }
  )

  it("an older clearing event does not clear a newer reauth row", () => {
    const row = reauth(NOW - 100)
    expect(deriveReauthRequired([audit({ kind: "delivery.success", at: NOW - 5000 }), row])).toBe(
      row
    )
  })

  it("returns the latest heartbeat when the adapter itself reports auth_failed", () => {
    const hb = heartbeat(NOW - 100, "auth_failed", "degraded")
    expect(deriveReauthRequired([audit({ kind: "delivery.success", at: NOW - 50 }), hb])).toBe(hb)
  })

  it("classifies adapter.reauth_required as down in the grid", () => {
    const buckets = deriveHistory([reauth(NOW - 60_000)], { now: NOW })
    expect(buckets[buckets.length - 1].state).toBe("down")
  })
})
