let settings: Record<string, unknown> = {}
jest.mock("@/lib/db/settings", () => ({
  getSettings: async () => settings,
}))

const secrets = new Map<string, string>()
jest.mock("@/lib/keyring", () => ({
  getSecret: async (ref: { namespace: string; key: string }) =>
    secrets.get(`${ref.namespace}/${ref.key}`) ?? null,
  setSecret: async (ref: { namespace: string; key: string }, value: string) => {
    secrets.set(`${ref.namespace}/${ref.key}`, value)
  },
  clearSecret: async (ref: { namespace: string; key: string }) => {
    secrets.delete(`${ref.namespace}/${ref.key}`)
  },
}))

import { activateAccountDatabase, activeDatabaseName, captureDatabaseScope } from "@/lib/db/schema"
import { syncSecretRef } from "@/lib/keyring/sync-secrets"
import {
  clearStoredSubscriptionSyncPassphrase,
  clearSubscriptionSyncPassphrase,
  getSubscriptionSyncPassphrase,
  hasSubscriptionSyncPassphrase,
  loadPersistedSubscriptionSyncPassphrase,
  persistSubscriptionSyncPassphrase,
  setSubscriptionSyncPassphrase,
} from "./passphrase-cache"

const keyringKey = () => {
  const ref = syncSecretRef("subscription-passphrase", activeDatabaseName())
  return `${ref.namespace}/${ref.key}`
}

beforeEach(() => {
  settings = {}
  secrets.clear()
})

afterEach(() => {
  clearSubscriptionSyncPassphrase()
})

describe("session cache", () => {
  it("stores and clears", () => {
    expect(hasSubscriptionSyncPassphrase()).toBe(false)
    setSubscriptionSyncPassphrase("pw")
    expect(getSubscriptionSyncPassphrase()).toBe("pw")
    setSubscriptionSyncPassphrase(null)
    expect(hasSubscriptionSyncPassphrase()).toBe(false)
  })

  it("treats the empty string as null", () => {
    setSubscriptionSyncPassphrase("")
    expect(hasSubscriptionSyncPassphrase()).toBe(false)
  })
})

describe("persistSubscriptionSyncPassphrase", () => {
  it("writes to the keyring only when the user opted in", async () => {
    await persistSubscriptionSyncPassphrase("pw")
    expect(secrets.has(keyringKey())).toBe(false)

    settings = { webdavSync: { rememberPassphrase: true } }
    await persistSubscriptionSyncPassphrase("pw")
    expect(secrets.get(keyringKey())).toBe("pw")
  })

  it("ignores empty passphrases", async () => {
    settings = { webdavSync: { rememberPassphrase: true } }
    await persistSubscriptionSyncPassphrase("")
    expect(secrets.has(keyringKey())).toBe(false)
  })
})

describe("loadPersistedSubscriptionSyncPassphrase", () => {
  it("hydrates the cache from the keyring when opted in", async () => {
    settings = { webdavSync: { rememberPassphrase: true } }
    secrets.set(keyringKey(), "stored")
    expect(await loadPersistedSubscriptionSyncPassphrase()).toBe(true)
    expect(getSubscriptionSyncPassphrase()).toBe("stored")
  })

  it("returns false when not opted in or nothing stored", async () => {
    secrets.set(keyringKey(), "stored")
    expect(await loadPersistedSubscriptionSyncPassphrase()).toBe(false)

    settings = { webdavSync: { rememberPassphrase: true } }
    secrets.clear()
    expect(await loadPersistedSubscriptionSyncPassphrase()).toBe(false)
  })

  it("is a no-op when the cache already holds a value", async () => {
    setSubscriptionSyncPassphrase("session")
    secrets.set(keyringKey(), "stored")
    settings = { webdavSync: { rememberPassphrase: true } }
    expect(await loadPersistedSubscriptionSyncPassphrase()).toBe(true)
    expect(getSubscriptionSyncPassphrase()).toBe("session")
  })
})

describe("clearStoredSubscriptionSyncPassphrase", () => {
  it("removes the keyring copy and leaves this session unlocked", async () => {
    setSubscriptionSyncPassphrase("pw")
    secrets.set(keyringKey(), "pw")
    await clearStoredSubscriptionSyncPassphrase()
    expect(getSubscriptionSyncPassphrase()).toBe("pw")
    expect(secrets.size).toBe(0)
  })
})

describe("another account on this device", () => {
  afterEach(() => activateAccountDatabase("account-a"))

  it("starts without the passphrase of the previous one", async () => {
    activateAccountDatabase("account-a")
    settings = { webdavSync: { rememberPassphrase: true } }
    setSubscriptionSyncPassphrase("pw-a")
    await persistSubscriptionSyncPassphrase("pw-a")

    activateAccountDatabase("account-b")
    expect(hasSubscriptionSyncPassphrase()).toBe(false)
    expect(await loadPersistedSubscriptionSyncPassphrase()).toBe(false)

    activateAccountDatabase("account-a")
    expect(await loadPersistedSubscriptionSyncPassphrase()).toBe(true)
    expect(getSubscriptionSyncPassphrase()).toBe("pw-a")
  })

  it("is not unlocked by an operation started in the previous one", async () => {
    activateAccountDatabase("account-a")
    settings = { webdavSync: { rememberPassphrase: true } }
    const scope = captureDatabaseScope()
    activateAccountDatabase("account-b")
    setSubscriptionSyncPassphrase("pw-a", scope)
    await persistSubscriptionSyncPassphrase("pw-a", scope)
    expect(hasSubscriptionSyncPassphrase()).toBe(false)
    expect(secrets.size).toBe(0)
  })
})
