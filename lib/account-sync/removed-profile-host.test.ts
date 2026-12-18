jest.mock("@/stores/account/account-store", () => ({ useAccountStore: { getState: jest.fn() } }))
jest.mock("./data/join", () => ({ disarm: jest.fn(async () => {}) }))
jest.mock("./data/own-database", () => ({ ownAccountDatabase: jest.fn(() => null) }))

import type { LocalAccountRecord } from "@/lib/accounts/account-types"
import { DESKTOP_LOCAL_ACCOUNT_ID } from "@/lib/accounts/desktop-local-account"
import type { CogniaDB } from "@/lib/db/schema"
import type { AccountStoreState } from "@/stores/account/account-store"

import { disarm } from "./data/join"
import { appRemovedProfileHost } from "./removed-profile-host"

const SPACE = "s".repeat(43)

function account(id: string, extra: Partial<LocalAccountRecord> = {}): LocalAccountRecord {
  return {
    id,
    displayName: id,
    passwordVerifier: {} as LocalAccountRecord["passwordVerifier"],
    createdAt: 1,
    updatedAt: 1,
    protection: "password",
    ...extra,
  }
}

function storeWith(state: Partial<AccountStoreState>) {
  const full = {
    accounts: [],
    activeAccountId: null,
    unlockedAccountId: null,
    locked: false,
    accountRevision: 4,
    setRememberOnDevice: jest.fn(async () => account("x")),
    lock: jest.fn(async () => {}),
    ...state,
  } as unknown as AccountStoreState
  return { getState: () => full, state: full }
}

function dbWithCapture(capture: unknown) {
  return {
    accountSyncState: { get: jest.fn(async () => capture) },
  } as unknown as CogniaDB
}

beforeEach(() => jest.clearAllMocks())

describe("appRemovedProfileHost", () => {
  it("describes a remembered password profile, a plain one and the device-managed workspace", () => {
    const store = storeWith({
      accounts: [
        account("acct_a", { rememberOnDevice: true }),
        account("acct_b"),
        account(DESKTOP_LOCAL_ACCOUNT_ID, { protection: "device", rememberOnDevice: true }),
      ],
    })
    const host = appRemovedProfileHost({ store })
    expect(host.profile("acct_a")).toEqual({ deviceManaged: false, remembered: true })
    expect(host.profile("acct_b")).toEqual({ deviceManaged: false, remembered: false })
    // The device-managed workspace has no password to remember or lock.
    expect(host.profile(DESKTOP_LOCAL_ACCOUNT_ID)).toEqual({
      deviceManaged: true,
      remembered: false,
    })
    expect(host.profile("acct_gone")).toBeNull()
  })

  it("withdraws the remembered unlock through the account store", async () => {
    const store = storeWith({})
    await appRemovedProfileHost({ store }).withdrawRememberedUnlock("acct_a")
    expect(store.state.setRememberOnDevice).toHaveBeenCalledWith("acct_a", false)
  })

  it("names the open profile and its revision only while it is unlocked and active", () => {
    const open = storeWith({ activeAccountId: "acct_a", unlockedAccountId: "acct_a" })
    expect(appRemovedProfileHost({ store: open }).openProfile()).toEqual({
      localAccountId: "acct_a",
      revision: 4,
    })
    for (const state of [
      { activeAccountId: "acct_a", unlockedAccountId: null },
      { activeAccountId: "acct_b", unlockedAccountId: "acct_a" },
      { activeAccountId: "acct_a", unlockedAccountId: "acct_a", locked: true },
    ]) {
      expect(appRemovedProfileHost({ store: storeWith(state) }).openProfile()).toBeNull()
    }
  })

  it("locks through the account store", async () => {
    const store = storeWith({})
    await appRemovedProfileHost({ store }).lock()
    expect(store.state.lock).toHaveBeenCalledTimes(1)
  })

  it("disarms capture for the removed space on the profile's own database only", async () => {
    const store = storeWith({})
    const armed = dbWithCapture({ id: "capture", spaceId: SPACE, deviceId: "dev_a" })
    const ownDatabase = jest.fn(() => armed)
    await appRemovedProfileHost({ store, ownDatabase }).stopCapture("acct_a", SPACE)
    expect(ownDatabase).toHaveBeenCalledWith("acct_a")
    expect(disarm).toHaveBeenCalledWith(armed)

    jest.mocked(disarm).mockClear()
    // Armed for another space, not armed, or not this profile's database: untouched.
    await appRemovedProfileHost({
      store,
      ownDatabase: () => dbWithCapture({ id: "capture", spaceId: "t".repeat(43) }),
    }).stopCapture("acct_a", SPACE)
    await appRemovedProfileHost({
      store,
      ownDatabase: () => dbWithCapture(undefined),
    }).stopCapture("acct_a", SPACE)
    await appRemovedProfileHost({ store, ownDatabase: () => null }).stopCapture("acct_a", SPACE)
    expect(disarm).not.toHaveBeenCalled()
  })

  it("defaults to the app's account store and own database", async () => {
    const { useAccountStore } = jest.requireMock("@/stores/account/account-store") as {
      useAccountStore: { getState: jest.Mock }
    }
    useAccountStore.getState.mockReturnValue(
      storeWith({ activeAccountId: "acct_z", unlockedAccountId: "acct_z" }).state
    )
    const host = appRemovedProfileHost()
    expect(host.openProfile()).toEqual({ localAccountId: "acct_z", revision: 4 })
    await host.stopCapture("acct_z", SPACE)
    expect(disarm).not.toHaveBeenCalled()
  })
})
