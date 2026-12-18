import { pollAccountSync } from "../poll"
import { RegistryIntegrityError, verifyRegistry } from "../registry-sync"
import type { RemovalDisposition, RemovalRecord } from "../vault-store"
import { createAccountSyncContext, type AccountSyncContext } from "./context"
import { revokeDevice } from "./manage"
import { recoverWithKey } from "./recover"
import {
  __resetRemovalActions,
  applyRevocation,
  handleRevokedAnswer,
  mergeRemovalDispositions,
  provenRemoval,
  secureRemovedProfile,
  type RemovedProfileHost,
} from "./revoked"
import { readEnrollmentStatus } from "./status"
import { identity, spaceWithFirstDevice, testContext, testServer, TEST_SPACE } from "./test-support"

/** The removed device's profile and a second local profile on the same device. */
const OWNER = "local_second"
const OTHER = "local_other"

async function twoDevices() {
  const server = testServer()
  const first = await spaceWithFirstDevice(server)
  const second = testContext(server, "second")
  await recoverWithKey(second, first.recoveryKeyText, identity("Second"))
  return { server, first, second, secondKeys: (await second.vault.loadDeviceKeys())! }
}

/**
 * The local account runtime of the removed device, holding two profiles.
 * `revision` moves on every lock, unlock and switch, like the account store's.
 */
function localProfiles(
  options: {
    open?: string | null
    remembered?: Record<string, boolean>
    deviceManaged?: string[]
  } = {}
) {
  const state = {
    open: options.open === undefined ? OWNER : options.open,
    revision: 1,
    remembered: { [OWNER]: true, [OTHER]: true, ...options.remembered } as Record<string, boolean>,
    deviceManaged: new Set(options.deviceManaged ?? []),
  }
  const host = {
    profile: (id: string) =>
      id in state.remembered
        ? { deviceManaged: state.deviceManaged.has(id), remembered: state.remembered[id]! }
        : null,
    withdrawRememberedUnlock: jest.fn(async (id: string) => {
      state.remembered[id] = false
    }),
    openProfile: () =>
      state.open ? { localAccountId: state.open, revision: state.revision } : null,
    lock: jest.fn(async () => {
      state.open = null
      state.revision += 1
    }),
    stopCapture: jest.fn(async (_id: string, _spaceId: string) => {}),
  } satisfies RemovedProfileHost
  const open = (id: string) => {
    state.open = id
    state.revision += 1
  }
  return { state, host, open }
}

/** Everything the acceptance compares before and after verification. */
async function snapshot(context: AccountSyncContext, profiles: ReturnType<typeof localProfiles>) {
  return {
    keys: (await context.vault.loadDeviceKeys()) !== null,
    chain: (await context.vault.loadKeyChain()) !== null,
    pin: (await context.vault.loadPin()) !== null,
    removal: await context.vault.loadRemoval(),
    open: profiles.state.open,
    rememberedOwner: profiles.state.remembered[OWNER],
    rememberedOther: profiles.state.remembered[OTHER],
  }
}

beforeEach(() => {
  __resetRemovalActions()
  jest.spyOn(console, "warn").mockImplementation(() => {})
})
afterEach(() => jest.restoreAllMocks())

describe("revocation", () => {
  it("proves nothing while the device is active", async () => {
    const { second, secondKeys } = await twoDevices()
    const registry = (await verifyRegistry(second.api, second.vault))!
    expect(provenRemoval(registry, secondKeys)).toBeNull()
    expect(await applyRevocation(second, registry, secondKeys)).toBeNull()
    expect(await handleRevokedAnswer(second, secondKeys)).toBeNull()
    expect(await second.vault.loadDeviceKeys()).not.toBeNull()
  })

  it("forgets the keys once the signed list removes the device, naming the remover", async () => {
    const { first, second, secondKeys } = await twoDevices()
    const state = await revokeDevice(first.context, first.device, secondKeys.deviceId)
    const removal = await handleRevokedAnswer(second, secondKeys)
    expect(removal).toEqual({
      at: expect.any(Number),
      seq: state.head.seq,
      by: first.device.deviceId,
      byName: "first",
    })
    expect(await second.vault.loadDeviceKeys()).toBeNull()
    expect(await second.vault.loadKeyChain()).toBeNull()
    expect(await second.vault.loadPin()).not.toBeNull()
    expect(await second.vault.loadRemoval()).toEqual(removal)
  })

  it("records no name it cannot open", async () => {
    const { first, second, secondKeys } = await twoDevices()
    await revokeDevice(first.context, first.device, secondKeys.deviceId)
    jest.spyOn(second.vault, "loadKeyChain").mockRejectedValueOnce(new Error("unreadable"))
    const removal = await handleRevokedAnswer(second, secondKeys)
    expect(removal).toEqual({
      at: expect.any(Number),
      seq: expect.any(Number),
      by: first.device.deviceId,
    })
  })

  it("does not act on a revoked entry for another key under the same id", async () => {
    const { first, second, secondKeys } = await twoDevices()
    await revokeDevice(first.context, first.device, secondKeys.deviceId)
    const registry = (await verifyRegistry(first.context.api, first.context.vault))!
    expect(
      provenRemoval(registry, { deviceId: secondKeys.deviceId, signPub: first.device.signPub })
    ).toBeNull()
    void second
  })
})

describe("an unverified refusal", () => {
  it("deletes nothing and locks nothing on a bare 403 the list does not back", async () => {
    const { server, second, secondKeys } = await twoDevices()
    // The server refuses the device, but its own list still holds it as active.
    const refusing = createAccountSyncContext(
      { ...second.session, accessToken: async () => "token" },
      {
        vault: second.vault,
        fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) =>
          String(input).includes("/requests")
            ? Response.json({ error: "device_revoked", message: "gone" }, { status: 403 })
            : server.fetch(input, init)) as typeof fetch,
      }
    )
    const profiles = localProfiles()
    const before = await snapshot(second, profiles)
    // The poll meets the 403, checks the list, finds no proof and reports the error.
    await expect(pollAccountSync(refusing)).rejects.toMatchObject({ code: "device_revoked" })
    expect(await handleRevokedAnswer(refusing, secondKeys)).toBeNull()
    expect(await readEnrollmentStatus(refusing)).toMatchObject({ kind: "enrolled" })
    expect(await snapshot(second, profiles)).toEqual(before)
    expect(before).toMatchObject({ keys: true, chain: true, removal: null, open: OWNER })
    expect(profiles.host.lock).not.toHaveBeenCalled()
    expect(profiles.host.withdrawRememberedUnlock).not.toHaveBeenCalled()
  })

  it("deletes nothing when the list cannot be verified", async () => {
    const { first, second, secondKeys } = await twoDevices()
    await revokeDevice(first.context, first.device, secondKeys.deviceId)
    const profiles = localProfiles()
    const before = await snapshot(second, profiles)
    // A server that now shows an empty list (a rollback) proves nothing.
    const wiped = createAccountSyncContext(
      { ...second.session, accessToken: async () => "token" },
      { vault: second.vault, fetchImpl: testServer().fetch }
    )
    await expect(handleRevokedAnswer(wiped, secondKeys)).rejects.toBeInstanceOf(
      RegistryIntegrityError
    )
    expect(await readEnrollmentStatus(wiped)).toMatchObject({ kind: "integrity" })
    expect(await snapshot(second, profiles)).toEqual(before)
    expect(profiles.host.lock).not.toHaveBeenCalled()
  })
})

describe("secureRemovedProfile", () => {
  async function removed() {
    const devices = await twoDevices()
    await revokeDevice(devices.first.context, devices.first.device, devices.secondKeys.deviceId)
    return devices
  }

  it("stops sync, withdraws the remembered unlock and locks the open owner, once", async () => {
    const { first, second } = await removed()
    const profiles = localProfiles()
    const before = await snapshot(second, profiles)
    expect(before).toMatchObject({
      keys: true,
      removal: null,
      open: OWNER,
      rememberedOwner: true,
      rememberedOther: true,
    })

    const status = await readEnrollmentStatus(second)
    expect(status.kind).toBe("removed")
    const removal = (status as { removal: RemovalRecord }).removal
    const shown = await secureRemovedProfile(second, removal, profiles.host, {
      opened: profiles.host.openProfile(),
      sawEnrolled: false,
    })

    const disposition = { at: expect.any(Number), profile: "locked", rememberedUnlock: "withdrawn" }
    expect(shown).toEqual({ ...removal, disposition })
    expect(profiles.host.stopCapture).toHaveBeenCalledWith(OWNER, TEST_SPACE)
    expect(profiles.host.withdrawRememberedUnlock).toHaveBeenCalledWith(OWNER)
    expect(profiles.host.lock).toHaveBeenCalledTimes(1)
    expect(await snapshot(second, profiles)).toEqual({
      keys: false,
      chain: false,
      pin: true,
      removal: { ...removal, by: first.device.deviceId, disposition },
      open: null,
      rememberedOwner: false,
      // The other profile on this device keeps its own choice.
      rememberedOther: true,
    })

    // Opened again with the password: the record is read locally, nothing locks again.
    profiles.open(OWNER)
    const pages = jest.spyOn(second.api, "registryPage")
    const full = jest.spyOn(second.api, "registry")
    expect(await readEnrollmentStatus(second)).toEqual({ kind: "removed", removal: shown })
    expect(pages).not.toHaveBeenCalled()
    expect(full).not.toHaveBeenCalled()
    expect(
      await secureRemovedProfile(second, shown!, profiles.host, {
        opened: profiles.host.openProfile(),
        sawEnrolled: false,
      })
    ).toEqual(shown)
    expect(profiles.host.lock).toHaveBeenCalledTimes(1)
    expect(profiles.state.open).toBe(OWNER)
    // Switching to the other profile and back changes nothing either.
    profiles.open(OTHER)
    profiles.open(OWNER)
    await secureRemovedProfile(second, shown!, profiles.host, {
      opened: profiles.host.openProfile(),
      sawEnrolled: false,
    })
    expect(profiles.host.lock).toHaveBeenCalledTimes(1)
  })

  it("never locks a profile that became open after the removal was seen", async () => {
    const { second } = await removed()
    const profiles = localProfiles()
    const status = await readEnrollmentStatus(second)
    const opened = profiles.host.openProfile()
    profiles.open(OTHER)
    const shown = await secureRemovedProfile(
      second,
      (status as { removal: RemovalRecord }).removal,
      profiles.host,
      { opened, sawEnrolled: false }
    )
    expect(shown?.disposition).toMatchObject({ profile: "not-open", rememberedUnlock: "withdrawn" })
    expect(profiles.host.lock).not.toHaveBeenCalled()
    expect(profiles.state).toMatchObject({
      open: OTHER,
      remembered: { [OWNER]: false, [OTHER]: true },
    })
  })

  it("locks nothing when the owner is not the open profile", async () => {
    const { second } = await removed()
    const profiles = localProfiles({ open: OTHER })
    const status = await readEnrollmentStatus(second)
    const shown = await secureRemovedProfile(
      second,
      (status as { removal: RemovalRecord }).removal,
      profiles.host,
      { opened: profiles.host.openProfile(), sawEnrolled: false }
    )
    expect(shown?.disposition).toMatchObject({ profile: "not-open", rememberedUnlock: "withdrawn" })
    expect(profiles.host.lock).not.toHaveBeenCalled()
    expect(profiles.state.open).toBe(OTHER)
  })

  it("checks again after recording, and does not lock a profile switched meanwhile", async () => {
    const { second } = await removed()
    const profiles = localProfiles()
    const status = await readEnrollmentStatus(second)
    const record = second.vault.recordRemovalDisposition.bind(second.vault)
    jest
      .spyOn(second.vault, "recordRemovalDisposition")
      .mockImplementationOnce(async (seq, disposition) => {
        const written = await record(seq, disposition)
        profiles.open(OTHER)
        return written
      })
    const shown = await secureRemovedProfile(
      second,
      (status as { removal: RemovalRecord }).removal,
      profiles.host,
      { opened: profiles.host.openProfile(), sawEnrolled: false }
    )
    expect(profiles.host.lock).not.toHaveBeenCalled()
    expect(shown?.disposition?.profile).toBe("not-open")
    expect((await second.vault.loadRemoval())?.disposition?.profile).toBe("not-open")
  })

  it("only stops sync for the device-managed workspace, which has no password to lock", async () => {
    const { second } = await removed()
    const profiles = localProfiles({ deviceManaged: [OWNER], remembered: { [OWNER]: false } })
    const status = await readEnrollmentStatus(second)
    const shown = await secureRemovedProfile(
      second,
      (status as { removal: RemovalRecord }).removal,
      profiles.host,
      { opened: profiles.host.openProfile(), sawEnrolled: false }
    )
    expect(shown?.disposition).toMatchObject({
      profile: "device-managed",
      rememberedUnlock: "not-applicable",
    })
    expect(profiles.host.stopCapture).toHaveBeenCalledWith(OWNER, TEST_SPACE)
    expect(profiles.host.lock).not.toHaveBeenCalled()
    expect(profiles.host.withdrawRememberedUnlock).not.toHaveBeenCalled()
    expect(await second.vault.loadDeviceKeys()).toBeNull()
  })

  it("says the remembered unlock was already off, and still locks", async () => {
    const { second } = await removed()
    const profiles = localProfiles({ remembered: { [OWNER]: false } })
    const status = await readEnrollmentStatus(second)
    const shown = await secureRemovedProfile(
      second,
      (status as { removal: RemovalRecord }).removal,
      profiles.host,
      { opened: profiles.host.openProfile(), sawEnrolled: false }
    )
    expect(shown?.disposition).toMatchObject({ profile: "locked", rememberedUnlock: "off" })
    expect(profiles.host.withdrawRememberedUnlock).not.toHaveBeenCalled()
  })

  it("records a withdrawal that failed and locks anyway", async () => {
    const { second } = await removed()
    const profiles = localProfiles()
    profiles.host.withdrawRememberedUnlock.mockRejectedValueOnce(new Error("keyring"))
    const status = await readEnrollmentStatus(second)
    const shown = await secureRemovedProfile(
      second,
      (status as { removal: RemovalRecord }).removal,
      profiles.host,
      { opened: profiles.host.openProfile(), sawEnrolled: false }
    )
    expect(shown?.disposition).toMatchObject({ profile: "locked", rememberedUnlock: "failed" })
    expect(profiles.host.lock).toHaveBeenCalledTimes(1)
  })

  it("locks once per process when the record cannot be written", async () => {
    const { second } = await removed()
    const profiles = localProfiles()
    jest
      .spyOn(second.vault, "recordRemovalDisposition")
      .mockRejectedValue(new Error("keyring write failed"))
    const status = await readEnrollmentStatus(second)
    const removal = (status as { removal: RemovalRecord }).removal
    const shown = await secureRemovedProfile(second, removal, profiles.host, {
      opened: profiles.host.openProfile(),
      sawEnrolled: false,
    })
    expect(shown?.disposition?.profile).toBe("locked")
    expect(profiles.host.lock).toHaveBeenCalledTimes(1)
    // Opened again: the record still has no disposition, but this process acted already.
    profiles.open(OWNER)
    await secureRemovedProfile(second, removal, profiles.host, {
      opened: profiles.host.openProfile(),
      sawEnrolled: false,
    })
    expect(profiles.host.lock).toHaveBeenCalledTimes(1)
  })

  it("locks a second runtime that saw the device enrolled, keeping the strongest record", async () => {
    const { second } = await removed()
    // Runtime A has the other profile open; runtime B (another tab) has the owner open.
    const tabA = localProfiles({ open: OTHER })
    const status = await readEnrollmentStatus(second)
    const removal = (status as { removal: RemovalRecord }).removal
    const first = await secureRemovedProfile(second, removal, tabA.host, {
      opened: tabA.host.openProfile(),
      sawEnrolled: false,
    })
    expect(first?.disposition).toMatchObject({ profile: "not-open", rememberedUnlock: "withdrawn" })

    const tabB = localProfiles({ remembered: { [OWNER]: false } })
    const shown = await secureRemovedProfile(second, first!, tabB.host, {
      opened: tabB.host.openProfile(),
      sawEnrolled: true,
    })
    expect(tabB.host.lock).toHaveBeenCalledTimes(1)
    expect(shown?.disposition).toMatchObject({ profile: "locked", rememberedUnlock: "withdrawn" })
    expect((await second.vault.loadRemoval())?.disposition).toEqual(shown?.disposition)
  })

  it("does nothing more once the device was added back", async () => {
    const { first, second } = await removed()
    const profiles = localProfiles()
    const status = await readEnrollmentStatus(second)
    const removal = (status as { removal: RemovalRecord }).removal
    await recoverWithKey(second, first.recoveryKeyText, identity("Second again"))
    expect(
      await secureRemovedProfile(second, removal, profiles.host, {
        opened: profiles.host.openProfile(),
        sawEnrolled: false,
      })
    ).toBeNull()
    expect(profiles.host.lock).not.toHaveBeenCalled()
    expect(profiles.host.withdrawRememberedUnlock).not.toHaveBeenCalled()
    expect(await second.vault.loadDeviceKeys()).not.toBeNull()
  })

  it("acts on nothing while the profile's secret store is locked", async () => {
    const { second } = await removed()
    const profiles = localProfiles()
    const status = await readEnrollmentStatus(second)
    const removal = (status as { removal: RemovalRecord }).removal
    jest.spyOn(second.vault, "loadRemoval").mockRejectedValueOnce(new Error("vault locked"))
    expect(
      await secureRemovedProfile(second, removal, profiles.host, {
        opened: profiles.host.openProfile(),
        sawEnrolled: false,
      })
    ).toBe(removal)
    expect(profiles.host.lock).not.toHaveBeenCalled()
  })

  it("keeps going when capture cannot be disarmed or the lock reports a teardown failure", async () => {
    const { second } = await removed()
    const profiles = localProfiles()
    profiles.host.stopCapture.mockRejectedValueOnce(new Error("db closed"))
    profiles.host.lock.mockRejectedValueOnce(new Error("teardown incomplete"))
    const status = await readEnrollmentStatus(second)
    const shown = await secureRemovedProfile(
      second,
      (status as { removal: RemovalRecord }).removal,
      profiles.host,
      { opened: profiles.host.openProfile(), sawEnrolled: false }
    )
    expect(shown?.disposition?.profile).toBe("locked")
    expect(profiles.host.lock).toHaveBeenCalledTimes(1)
  })
})

describe("mergeRemovalDispositions", () => {
  const at = (value: number, partial: Partial<RemovalDisposition>): RemovalDisposition => ({
    at: value,
    profile: "not-open",
    rememberedUnlock: "off",
    ...partial,
  })

  it("keeps the strongest outcome and the first time", () => {
    expect(mergeRemovalDispositions(undefined, at(5, {}))).toEqual(at(5, {}))
    expect(
      mergeRemovalDispositions(
        at(3, { profile: "not-open", rememberedUnlock: "withdrawn" }),
        at(5, { profile: "locked", rememberedUnlock: "off" })
      )
    ).toEqual({ at: 3, profile: "locked", rememberedUnlock: "withdrawn" })
    expect(
      mergeRemovalDispositions(
        at(7, { profile: "locked", rememberedUnlock: "failed" }),
        at(2, { profile: "not-open", rememberedUnlock: "withdrawn" })
      )
    ).toEqual({ at: 2, profile: "locked", rememberedUnlock: "withdrawn" })
  })
})
