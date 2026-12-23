import "fake-indexeddb/auto"

import { TEST_SPACE } from "../enrollment/test-support"
import { __clearAccountSyncKeyCache } from "../vault-store"
import {
  CursorMovedError,
  StaleBindingError,
  assertBound,
  assertCursorAt,
  isArmedFor,
} from "./binding"
import { closeAll, syncedDevices, type SyncDevice } from "./test-support"
import type { AccountSyncCaptureState } from "./types"

beforeEach(() => __clearAccountSyncKeyCache())

async function armed() {
  const { devices } = await syncedDevices(["a"])
  const a = devices[0] as SyncDevice
  const { deviceId } = await a.keys()
  return { a, devices, deviceId }
}

it("names the space and device a database is armed for", () => {
  const state = { spaceId: "s", deviceId: "d" } as AccountSyncCaptureState
  expect(isArmedFor(state, "s", "d")).toBe(true)
  expect(isArmedFor(state, "s", "other")).toBe(false)
  expect(isArmedFor(state, "other", "d")).toBe(false)
  expect(isArmedFor(undefined, "s", "d")).toBe(false)
})

it("holds only for the armed space and device, while its engine runs", async () => {
  const { a, devices, deviceId } = await armed()
  const abort = new AbortController()
  const binding = { db: a.db, spaceId: TEST_SPACE, deviceId, signal: abort.signal }
  await expect(assertBound(binding)).resolves.toBeUndefined()
  await expect(assertBound({ ...binding, spaceId: "other" })).rejects.toBeInstanceOf(
    StaleBindingError
  )
  await expect(assertBound({ ...binding, deviceId: "other" })).rejects.toBeInstanceOf(
    StaleBindingError
  )
  abort.abort()
  await expect(assertBound(binding)).rejects.toBeInstanceOf(StaleBindingError)
  await a.db.accountSyncState.delete("capture")
  await expect(assertBound({ db: a.db, spaceId: TEST_SPACE, deviceId })).rejects.toBeInstanceOf(
    StaleBindingError
  )
  closeAll(devices)
})

it("reads a missing cursor, or one of another space, as the start", async () => {
  const { a, devices } = await armed()
  await expect(assertCursorAt(a.db, TEST_SPACE, 0)).resolves.toBeUndefined()
  await a.db.accountSyncState.put({ id: "cursor", spaceId: TEST_SPACE, serverSeq: 4, deviceSeq: 1 })
  await expect(assertCursorAt(a.db, TEST_SPACE, 4)).resolves.toBeUndefined()
  await expect(assertCursorAt(a.db, TEST_SPACE, 0)).rejects.toBeInstanceOf(CursorMovedError)
  await expect(assertCursorAt(a.db, "other", 0)).resolves.toBeUndefined()
  closeAll(devices)
})
