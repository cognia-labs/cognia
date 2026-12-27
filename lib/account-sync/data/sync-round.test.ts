import "fake-indexeddb/auto"

import { revokeDevice, rotateKeys } from "../enrollment/manage"
import { TEST_SPACE, testContext, testServer } from "../enrollment/test-support"
import { SyncApiError } from "../sync-api"
import { __clearAccountSyncKeyCache } from "../vault-store"
import { markRemoteTransaction } from "./capture-middleware"
import { SyncDeviceRemovedError, runSnapshotRound, runSyncRound } from "./sync-round"
import { closeAll, settleAll, syncedDevices, type SyncDevice } from "./test-support"
import type { AccountSyncCaptureState, AccountSyncCursorState } from "./types"

beforeEach(() => __clearAccountSyncKeyCache())
afterEach(() => jest.restoreAllMocks())

const session = (id: string) => ({ id, title: "Plan", createdAt: 1, updatedAt: 1 }) as never

async function pair() {
  const { server, devices } = await syncedDevices(["a", "b"])
  return { server, devices, a: devices[0] as SyncDevice, b: devices[1] as SyncDevice }
}

describe("runSyncRound", () => {
  it("pushes, then pulls until caught up, and says what changed", async () => {
    const { server, devices, a, b } = await pair()
    await a.db.sessions.put(session("s1"))
    const pushed = await a.round()
    expect(pushed).toMatchObject({ pushed: 1, applied: 0, parked: 0, tooLarge: [] })
    expect(pushed.epoch).toBe(server.state()!.epoch)
    expect(pushed.registryHead).toEqual(server.state()!.head)

    const pulled = await b.round()
    expect(pulled).toMatchObject({ pushed: 0, applied: 1 })
    expect([...pulled.tables]).toEqual(["sessions"])
    expect(((await b.db.accountSyncState.get("cursor")) as AccountSyncCursorState).serverSeq).toBe(
      1
    )
    closeAll(devices)
  })

  it("moves its sequence to what the server expects after a gap, once", async () => {
    const { devices, a } = await pair()
    await a.db.accountSyncState.put({
      id: "cursor",
      spaceId: TEST_SPACE,
      serverSeq: 0,
      deviceSeq: 7,
    })
    await a.db.sessions.put(session("s1"))
    expect((await a.round()).pushed).toBe(1)
    expect(await a.db.accountSyncState.get("cursor")).toMatchObject({ deviceSeq: 1 })

    // A second refusal in the same round is the caller's.
    await a.db.sessions.put(session("s2"))
    jest
      .spyOn(a.context.api, "pushOps")
      .mockRejectedValue(new SyncApiError("seq_gap", 409, "gap", { expected: 1 }))
    await expect(a.round()).rejects.toMatchObject({ code: "seq_gap" })
    closeAll(devices)
  })

  it("refreshes its keys when another device rotated mid-push, and pushes under the new epoch", async () => {
    const { server, devices, a, b } = await pair()
    const before = server.state()!.epoch
    await a.db.sessions.put(session("s1"))
    const api = a.context.api
    const original = api.pushOps.bind(api)
    jest.spyOn(api, "pushOps").mockImplementationOnce(async (device, ops) => {
      await rotateKeys(b.context, await b.keys())
      return original(device, ops)
    })
    const result = await a.round()
    expect(result).toMatchObject({ pushed: 1, epoch: before + 1 })
    expect(server.batches.at(-1)!.ops[0]!.epoch).toBe(before + 1)
    expect((await b.round()).applied).toBe(1)
    expect(await b.db.sessions.get("s1")).toMatchObject({ title: "Plan" })
    closeAll(devices)
  })

  it("stops a device that was removed, whether the list or the server says so", async () => {
    const { devices, a, b } = await pair()
    jest
      .spyOn(a.context.api, "pullOps")
      .mockRejectedValueOnce(new SyncApiError("device_revoked", 403, "revoked"))
    await expect(a.round()).rejects.toBeInstanceOf(SyncDeviceRemovedError)

    await revokeDevice(a.context, await a.keys(), (await b.keys()).deviceId)
    await expect(b.round()).rejects.toBeInstanceOf(SyncDeviceRemovedError)
    closeAll(devices)
  })

  it("only pulls when told to, and lets only the first pull wait", async () => {
    const { devices, a, b } = await pair()
    await b.db.sessions.put(session("from-b"))
    await b.round()
    await a.db.sessions.put(session("from-a"))
    const api = a.context.api
    const original = api.pullOps.bind(api)
    const pull = jest
      .spyOn(api, "pullOps")
      .mockImplementationOnce(async (device, after, waitS) => ({
        ...(await original(device, after, waitS)),
        more: true,
      }))
    const result = await a.round({ pullOnly: true, waitS: 25 })
    expect(result).toMatchObject({ pushed: 0, applied: 1 })
    expect(pull.mock.calls.map((call) => call[2])).toEqual([25, 0])
    expect(await a.db.accountSyncOutbox.count()).toBe(1)
    closeAll(devices)
  })

  it("only pushes when told to, leaving parked ops and the pull for the other lane", async () => {
    const { server, devices, a, b } = await pair()
    await b.db.sessions.put(session("from-b"))
    await b.round()
    await a.db.sessions.put(session("from-a"))
    const pull = jest.spyOn(a.context.api, "pullOps")
    expect(await a.round({ pushOnly: true })).toMatchObject({ pushed: 1, applied: 0 })
    expect(pull).not.toHaveBeenCalled()
    expect(await a.db.sessions.get("from-b")).toBeUndefined()
    expect(server.batches).toHaveLength(2)
    closeAll(devices)
  })

  it("names an account that has no sync devices yet", async () => {
    const { devices, a } = await pair()
    const empty = testContext(testServer(), "lonely")
    await expect(
      runSyncRound(
        { db: a.db, api: empty.api, vault: empty.vault, spaceId: TEST_SPACE, now: Date.now },
        await a.keys()
      )
    ).rejects.toMatchObject({ code: "space_empty" })
    closeAll(devices)
  })

  it("starts a new device from the log on a service that has no snapshots (A01)", async () => {
    const server = testServer({ withoutSnapshots: true })
    const { devices } = await syncedDevices(["a", "b"], server)
    const [a, b] = devices as [SyncDevice, SyncDevice]
    await a.db.sessions.bulkPut([session("s1"), session("s2")])
    await a.round()
    server.calls.length = 0
    expect(await b.round()).toMatchObject({ applied: 2 })
    expect(server.calls).toContain("GET /snapshots")
    expect((await b.db.sessions.toArray()).map(({ id }) => id).sort()).toEqual(["s1", "s2"])
    closeAll(devices)
  })

  it("pulls again from where the cursor went when it moved during a pull (S10)", async () => {
    // A class switched on in another window rewinds the cursor. The answer in
    // flight was pulled past the ops the rewind asked for.
    const { devices } = await syncedDevices(["a", "b"])
    const [a, b] = devices as [SyncDevice, SyncDevice]
    await a.db.sessions.put(session("passed-over"))
    await a.round()
    await b.round()
    await b.db.transaction("rw", b.db.sessions, async (tx) => {
      markRemoteTransaction(tx.idbtrans)
      await b.db.sessions.clear()
    })
    await b.db.syncFieldClocks.clear()
    await a.db.sessions.put(session("newer"))
    await a.round()

    const real = b.context.api.pullOps.bind(b.context.api)
    let rewound = false
    b.context.api.pullOps = async (...args) => {
      const view = await real(...args)
      if (!rewound) {
        rewound = true
        const cursor = (await b.db.accountSyncState.get("cursor")) as AccountSyncCursorState
        await b.db.accountSyncState.put({ ...cursor, serverSeq: 0 })
      }
      return view
    }
    await b.round({ pullOnly: true })
    expect((await b.db.sessions.toCollection().primaryKeys()).sort()).toEqual([
      "newer",
      "passed-over",
    ])
    expect(await b.db.accountSyncState.get("cursor")).toMatchObject({ serverSeq: 2 })
    closeAll(devices)
  })

  it("persists per-device lastEpoch across sync rounds to block cross-round epoch rollback", async () => {
    const { server, devices, a, b } = await pair()
    await rotateKeys(b.context, await b.keys())
    await b.db.sessions.put(session("s-e2"))
    await b.round()
    // Round 1 applies b's epoch-2 op and persists b's highest verified epoch in accountSyncState.
    expect((await a.round()).applied).toBe(1)
    const originState = await a.db.accountSyncState.get("origin")
    const bId = (await b.keys()).deviceId
    expect(originState).toMatchObject({
      id: "origin",
      spaceId: TEST_SPACE,
      lastEpochByDevice: { [bId]: server.state()!.epoch },
    })
    closeAll(devices)
  })
})

describe("making the snapshot the service asks for", () => {
  const contextOf = (device: SyncDevice) => ({
    db: device.db,
    api: device.context.api,
    vault: device.context.vault,
    spaceId: TEST_SPACE,
    now: Date.now,
  })
  const spaceOf = async (names: readonly string[]) =>
    syncedDevices(names, testServer({ snapshotTailOps: 2 }))

  it("asks a desktop at once and a browser later, only when one is due", async () => {
    // The first device is a desktop, a recovered one a browser.
    const { devices } = await spaceOf(["a", "b"])
    const [a, b] = devices as [SyncDevice, SyncDevice]
    await a.db.sessions.put(session("s1"))
    expect((await a.round()).snapshotAfterMs).toBeNull()
    await a.db.sessions.put(session("s2"))
    expect((await a.round()).snapshotAfterMs).toBe(0)
    expect((await b.round()).snapshotAfterMs).toBeGreaterThan(0)
    // A push lane never hears of it.
    expect((await a.round({ pushOnly: true })).snapshotAfterMs).toBeNull()
    closeAll(devices)
  })

  it("does not plan one on a device that lacks part of the account", async () => {
    const { devices } = await spaceOf(["a"])
    const [a] = devices as [SyncDevice]
    await a.db.sessions.bulkPut([session("s1"), session("s2")])
    const capture = (await a.db.accountSyncState.get("capture")) as AccountSyncCaptureState
    await a.db.accountSyncState.put({
      ...capture,
      classes: { ...capture.classes, settings: false },
    })
    expect((await a.round()).snapshotAfterMs).toBeNull()
    await a.db.accountSyncState.put(capture)
    expect((await a.round()).snapshotAfterMs).toBe(0)
    closeAll(devices)
  })

  it("leaves it to other devices on a phone, unless the account has only phones", async () => {
    const server = testServer({ snapshotTailOps: 2 })
    const { devices } = await syncedDevices(["a", "phone"], server, { phones: ["phone"] })
    const [a, phone] = devices as [SyncDevice, SyncDevice]
    await a.db.sessions.bulkPut([session("s1"), session("s2")])
    await a.round()
    expect((await phone.round()).snapshotAfterMs).toBeNull()
    await revokeDevice(phone.context, await phone.keys(), (await a.keys()).deviceId)
    expect((await phone.round()).snapshotAfterMs).toBe(0)
    closeAll(devices)
  })

  it("makes one, and yields quietly to a device that is making or made it", async () => {
    const { server, devices } = await spaceOf(["a", "b"])
    const [a, b] = devices as [SyncDevice, SyncDevice]
    await a.db.sessions.bulkPut([session("s1"), session("s2")])
    await settleAll(devices)
    await a.context.api.openSnapshot(await a.keys())
    await expect(runSnapshotRound(contextOf(b), await b.keys())).resolves.toBeUndefined()
    expect(server.snapshots).toEqual([])
    await runSnapshotRound(contextOf(a), await a.keys())
    expect(server.snapshots).toHaveLength(1)
    await expect(runSnapshotRound(contextOf(b), await b.keys())).resolves.toBeUndefined()
    expect(server.snapshots).toHaveLength(1)
    // Anything else is the caller's to know.
    jest
      .spyOn(a.context.api, "openSnapshot")
      .mockRejectedValueOnce(new SyncApiError("network", 0, "gone"))
    await expect(runSnapshotRound(contextOf(a), await a.keys())).rejects.toMatchObject({
      code: "network",
    })
    closeAll(devices)
  })
})
