import type { FoldedRegistry } from "@cognia/sync-protocol"

import type { DeviceKeys } from "../crypto"
import { SyncApiError, type SyncApi } from "../sync-api"
import {
  classifyLeasePolicy,
  createExecutionLeaseManager,
  hasNoCompetingWritableHost,
  hashLeaseResource,
  type LeaseLossReason,
} from "./leases"

function makeRegistry(
  devices: { deviceId: string; platform: string; status: "active" | "revoked" }[]
): FoldedRegistry {
  return {
    state: {
      spaceId: "space_test",
      epoch: 1,
      head: { seq: 1, hash: "h1" },
      devices: Object.fromEntries(
        devices.map((d) => [
          d.deviceId,
          {
            deviceId: d.deviceId,
            name: d.deviceId,
            platform: d.platform as never,
            status: d.status,
            signPub: "",
            encPub: "",
            addedAt: 1,
            addedInEpoch: 1,
          },
        ])
      ),
    },
  } as unknown as FoldedRegistry
}

const SELF_DEVICE = {
  deviceId: "dev_self",
} as unknown as DeviceKeys

const EPOCH_KEY = new Uint8Array(32).fill(7)

function createMockApi() {
  return {
    acquireLease: jest.fn(),
    renewLease: jest.fn(),
    releaseLease: jest.fn(async () => undefined),
  } as unknown as SyncApi & {
    acquireLease: jest.Mock
    renewLease: jest.Mock
    releaseLease: jest.Mock
  }
}

describe("hasNoCompetingWritableHost & classifyLeasePolicy", () => {
  it("ignores web, mobile, and revoked desktops when checking competing hosts", () => {
    const solo = makeRegistry([
      { deviceId: "dev_self", platform: "desktop", status: "active" },
      { deviceId: "dev_web", platform: "web", status: "active" },
      { deviceId: "dev_mob", platform: "mobile", status: "active" },
      { deviceId: "dev_old", platform: "desktop", status: "revoked" },
    ])
    expect(hasNoCompetingWritableHost(solo, "dev_self")).toBe(true)

    const withDesktop = makeRegistry([
      { deviceId: "dev_self", platform: "desktop", status: "active" },
      { deviceId: "dev_other", platform: "desktop", status: "active" },
    ])
    expect(hasNoCompetingWritableHost(withDesktop, "dev_self")).toBe(false)

    const withHeadless = makeRegistry([
      { deviceId: "dev_self", platform: "desktop", status: "active" },
      { deviceId: "dev_cloud", platform: "headless", status: "active" },
    ])
    expect(hasNoCompetingWritableHost(withHeadless, "dev_self")).toBe(false)
  })

  it("enforces Q7 tiered fail-closed policy across resource kinds and host topologies", () => {
    const solo = makeRegistry([{ deviceId: "dev_self", platform: "desktop", status: "active" }])
    const multi = makeRegistry([
      { deviceId: "dev_self", platform: "desktop", status: "active" },
      { deviceId: "dev_peer", platform: "desktop", status: "active" },
    ])

    for (const kind of [
      "connector",
      "bot",
      "oauth_refresh",
      "compaction",
      "schedule:shared",
    ] as const) {
      expect(classifyLeasePolicy({ kind, selfDeviceId: "dev_self", registry: solo })).toBe("strict")
      expect(
        classifyLeasePolicy({
          kind,
          selfDeviceId: "dev_self",
          pinnedDeviceId: "dev_self",
          registry: solo,
        })
      ).toBe("strict")
    }

    expect(
      classifyLeasePolicy({ kind: "schedule:local", selfDeviceId: "dev_self", registry: solo })
    ).toBe("local-resilient")
    expect(
      classifyLeasePolicy({ kind: "conversation:local", selfDeviceId: "dev_self", registry: solo })
    ).toBe("local-resilient")
    expect(
      classifyLeasePolicy({ kind: "schedule:local", selfDeviceId: "dev_self", registry: multi })
    ).toBe("strict")
    expect(
      classifyLeasePolicy({
        kind: "schedule:local",
        selfDeviceId: "dev_self",
        pinnedDeviceId: "dev_self",
        registry: multi,
      })
    ).toBe("local-resilient")
  })
})

describe("hashLeaseResource", () => {
  it("produces deterministic, opaque, space-scoped resource hashes", async () => {
    const h1 = await hashLeaseResource(EPOCH_KEY, "space_1", "bot", "feishu-bot-secret")
    const h2 = await hashLeaseResource(EPOCH_KEY, "space_1", "bot", "feishu-bot-secret")
    const hDiffSpace = await hashLeaseResource(EPOCH_KEY, "space_2", "bot", "feishu-bot-secret")
    const hDiffKind = await hashLeaseResource(
      EPOCH_KEY,
      "space_1",
      "connector",
      "feishu-bot-secret"
    )

    expect(h1).toBe(h2)
    expect(h1).not.toBe(hDiffSpace)
    expect(h1).not.toBe(hDiffKind)
    expect(h1).not.toContain("feishu-bot-secret")
  })
})

describe("createExecutionLeaseManager", () => {
  beforeEach(() => {
    jest.useFakeTimers()
  })
  afterEach(() => {
    jest.useRealTimers()
  })

  it("acquires, renews periodically, stays idempotent, and releases on the server", async () => {
    const api = createMockApi()
    let nowMs = 1_000
    api.acquireLease.mockResolvedValue({
      resourceHash: "rh",
      holderDeviceId: "dev_self",
      generation: 1,
      expiresAt: 31_000,
    })
    api.renewLease.mockResolvedValue({
      resourceHash: "rh",
      holderDeviceId: "dev_self",
      generation: 2,
      expiresAt: 41_000,
    })

    const manager = createExecutionLeaseManager({
      api,
      device: SELF_DEVICE,
      spaceId: "space_1",
      getRegistry: () =>
        makeRegistry([{ deviceId: "dev_self", platform: "desktop", status: "active" }]),
      getEpochKey: () => EPOCH_KEY,
      now: () => nowMs,
      ttlMs: 30_000,
      renewIntervalMs: 10_000,
    })

    const first = await manager.acquire({ kind: "connector", resourceId: "slack-1" })
    expect(first).toMatchObject({
      acquired: true,
      mode: "server",
      generation: 1,
      expiresAt: 31_000,
    })
    expect(manager.isHeld("connector", "slack-1")).toBe(true)
    expect(manager.modeOf("connector", "slack-1")).toBe("server")

    // Idempotent second acquire does not hit the API again.
    const second = await manager.acquire({ kind: "connector", resourceId: "slack-1" })
    expect(second).toMatchObject({ acquired: true, mode: "server", generation: 1 })
    expect(api.acquireLease).toHaveBeenCalledTimes(1)

    // Heartbeat renews the lease.
    nowMs = 11_000
    await jest.advanceTimersByTimeAsync(10_000)
    expect(api.renewLease).toHaveBeenCalledTimes(1)
    expect(api.renewLease).toHaveBeenCalledWith(
      SELF_DEVICE,
      expect.objectContaining({ generation: 1, holderDeviceId: "dev_self", ttlMs: 30_000 })
    )

    if (first.acquired) await first.release()
    expect(api.releaseLease).toHaveBeenCalledWith(
      SELF_DEVICE,
      expect.objectContaining({ generation: 2, holderDeviceId: "dev_self" })
    )
    expect(manager.isHeld("connector", "slack-1")).toBe(false)
    expect(manager.modeOf("connector", "slack-1")).toBeNull()
  })

  it("fails closed for strict resources on lease_held, offline, unsupported, lease_lost, and expiry", async () => {
    const api = createMockApi()
    let nowMs = 1_000
    const registry = makeRegistry([{ deviceId: "dev_self", platform: "desktop", status: "active" }])
    const manager = createExecutionLeaseManager({
      api,
      device: SELF_DEVICE,
      spaceId: "space_1",
      getRegistry: () => registry,
      getEpochKey: () => EPOCH_KEY,
      now: () => nowMs,
      ttlMs: 30_000,
      renewIntervalMs: 10_000,
    })

    // 409 lease_held
    api.acquireLease.mockRejectedValueOnce(
      new SyncApiError("lease_held", 409, "held", {
        holderDeviceId: "dev_other",
        expiresAt: 50_000,
      })
    )
    expect(await manager.acquire({ kind: "bot", resourceId: "b1" })).toEqual({
      acquired: false,
      reason: "lease_held",
      holderDeviceId: "dev_other",
      expiresAt: 50_000,
    })

    // Offline network failure -> strict fails closed
    api.acquireLease.mockRejectedValueOnce(new SyncApiError("network", 0, "offline"))
    expect(await manager.acquire({ kind: "connector", resourceId: "c1" })).toEqual({
      acquired: false,
      reason: "offline",
    })

    // Unsupported endpoint -> strict fails closed
    api.acquireLease.mockRejectedValueOnce(new SyncApiError("bad_request", 404, "missing"))
    expect(await manager.acquire({ kind: "compaction", resourceId: "space_1" })).toEqual({
      acquired: false,
      reason: "unsupported",
    })

    // Acquired then lost during renew (409 lease_lost)
    const lostReasons: LeaseLossReason[] = []
    api.acquireLease.mockResolvedValueOnce({
      resourceHash: "rh",
      holderDeviceId: "dev_self",
      generation: 3,
      expiresAt: 31_000,
    })
    const held = await manager.acquire({
      kind: "connector",
      resourceId: "c2",
      onLost: (reason) => lostReasons.push(reason),
    })
    expect(held.acquired).toBe(true)

    api.renewLease.mockRejectedValueOnce(new SyncApiError("lease_lost", 409, "stolen"))
    await jest.advanceTimersByTimeAsync(10_000)
    expect(lostReasons).toEqual(["lease_lost"])
    expect(manager.isHeld("connector", "c2")).toBe(false)

    // Acquired then offline past expiresAt -> strict calls onLost("offline")
    api.acquireLease.mockResolvedValueOnce({
      resourceHash: "rh",
      holderDeviceId: "dev_self",
      generation: 4,
      expiresAt: 31_000,
    })
    await manager.acquire({
      kind: "bot",
      resourceId: "b2",
      onLost: (reason) => lostReasons.push(reason),
    })
    api.renewLease.mockRejectedValue(new SyncApiError("network", 0, "offline"))
    nowMs = 15_000
    await jest.advanceTimersByTimeAsync(10_000)
    // Still before expiresAt -> remains held during transient blip
    expect(manager.isHeld("bot", "b2")).toBe(true)
    nowMs = 31_500
    await jest.advanceTimersByTimeAsync(10_000)
    expect(manager.isHeld("bot", "b2")).toBe(false)
    expect(lostReasons).toEqual(["lease_lost", "offline"])
  })

  it("allows local-fallback for single-host local tasks, upgrades online, and revokes on competing host", async () => {
    const api = createMockApi()
    let currentRegistry = makeRegistry([
      { deviceId: "dev_self", platform: "desktop", status: "active" },
    ])
    const manager = createExecutionLeaseManager({
      api,
      device: SELF_DEVICE,
      spaceId: "space_1",
      getRegistry: () => currentRegistry,
      getEpochKey: () => EPOCH_KEY,
      renewIntervalMs: 10_000,
    })

    // Offline single host falls back locally for schedule:local.
    api.acquireLease.mockRejectedValueOnce(new SyncApiError("network", 0, "offline"))
    const lost: LeaseLossReason[] = []
    const res = await manager.acquire({
      kind: "schedule:local",
      resourceId: "morning-brief",
      onLost: (reason) => lost.push(reason),
    })
    expect(res).toMatchObject({
      acquired: true,
      mode: "local-fallback",
      generation: 0,
      expiresAt: null,
    })
    expect(manager.modeOf("schedule:local", "morning-brief")).toBe("local-fallback")

    // When a second active desktop joins, local-fallback must immediately revoke!
    currentRegistry = makeRegistry([
      { deviceId: "dev_self", platform: "desktop", status: "active" },
      { deviceId: "dev_other", platform: "desktop", status: "active" },
    ])
    manager.onRegistryUpdated(currentRegistry)
    expect(lost).toEqual(["competing_host"])
    expect(manager.isHeld("schedule:local", "morning-brief")).toBe(false)

    // Pinned local task stays resilient offline and promotes back to server mode once online.
    api.acquireLease.mockRejectedValueOnce(new SyncApiError("network", 0, "offline"))
    const pinned = await manager.acquire({
      kind: "schedule:local",
      resourceId: "pinned-job",
      pinnedDeviceId: "dev_self",
    })
    expect(pinned).toMatchObject({ acquired: true, mode: "local-fallback" })

    api.acquireLease.mockResolvedValueOnce({
      resourceHash: "rh",
      holderDeviceId: "dev_self",
      generation: 5,
      expiresAt: 60_000,
    })
    await jest.advanceTimersByTimeAsync(10_000)
    expect(manager.modeOf("schedule:local", "pinned-job")).toBe("server")

    await manager.stopAll()
    expect(manager.isHeld("schedule:local", "pinned-job")).toBe(false)
    expect(api.releaseLease).toHaveBeenCalledTimes(1)
  })
})
