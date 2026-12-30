import type { AppSettings } from "@cognia/agent-config-types"

let settings: Partial<AppSettings> = {}
let duringSettingsRead: (() => void) | undefined
const secrets = new Map<string, string>()

jest.mock("@/lib/db/settings", () => ({
  getSettings: async () => {
    duringSettingsRead?.()
    return settings
  },
}))

jest.mock("@/lib/keyring", () => ({
  getSecret: async (ref: { namespace: string; key: string }) =>
    secrets.get(`${ref.namespace}:${ref.key}`) ?? null,
  setSecret: async (ref: { namespace: string; key: string }, value: string) => {
    secrets.set(`${ref.namespace}:${ref.key}`, value)
  },
  clearSecret: async (ref: { namespace: string; key: string }) => {
    secrets.delete(`${ref.namespace}:${ref.key}`)
  },
}))

const createWebDavClientMock = jest.fn((..._args: unknown[]) => ({ marker: "client" }))
jest.mock("./client", () => ({
  createWebDavClient: (...args: unknown[]) => createWebDavClientMock(...args),
}))

import { activateAccountDatabase } from "@/lib/db/schema"
import {
  resolveWebDavConfig,
  setWebDavPassword,
  hasWebDavPassword,
  makeWebDavClient,
  setStoredSyncPassphrase,
  getStoredSyncPassphrase,
  clearStoredSyncPassphrase,
  webDavPasswordRef,
  DEFAULT_WEBDAV_REMOTE_DIR,
} from "./config"

let PWD_KEY = ""
beforeEach(() => {
  settings = {}
  duringSettingsRead = undefined
  activateAccountDatabase("account_a")
  PWD_KEY = `${webDavPasswordRef().namespace}:${webDavPasswordRef().key}`
  secrets.clear()
  createWebDavClientMock.mockClear()
})

describe("resolveWebDavConfig", () => {
  it("validates the same WebDAV settings used to resolve the client", async () => {
    settings = {
      webdavSync: { enabled: true, baseUrl: "https://d", username: "u", remoteDir: "/replacement" },
    }
    secrets.set(PWD_KEY, "p")
    await expect(
      makeWebDavClient({ permit: (s) => s.webdavSync?.remoteDir === "/original" })
    ).resolves.toBeNull()
    expect(createWebDavClientMock).not.toHaveBeenCalled()
  })

  it("returns null when disabled", async () => {
    settings = { webdavSync: { enabled: false, baseUrl: "https://d", username: "u" } }
    secrets.set(PWD_KEY, "p")
    expect(await resolveWebDavConfig()).toBeNull()
  })

  it("returns null when url/username/password incomplete", async () => {
    settings = { webdavSync: { enabled: true, baseUrl: "https://d" } }
    expect(await resolveWebDavConfig()).toBeNull()

    settings = { webdavSync: { enabled: true, baseUrl: "https://d", username: "u" } }
    expect(await resolveWebDavConfig()).toBeNull() // no password
  })

  it("normalizes base url + dir and includes the password", async () => {
    settings = {
      webdavSync: {
        enabled: true,
        baseUrl: "https://d.example.com/",
        username: "u",
        remoteDir: "backups/",
      },
    }
    secrets.set(PWD_KEY, "p")
    const cfg = await resolveWebDavConfig()
    expect(cfg).toEqual({
      baseUrl: "https://d.example.com",
      username: "u",
      remoteDir: "/backups",
      password: "p",
      allowInvalidCertificates: false,
    })
  })

  it("defaults remoteDir when unset", async () => {
    settings = { webdavSync: { enabled: true, baseUrl: "https://d", username: "u" } }
    secrets.set(PWD_KEY, "p")
    const cfg = await resolveWebDavConfig()
    expect(cfg?.remoteDir).toBe(DEFAULT_WEBDAV_REMOTE_DIR)
  })
})

describe("password helpers", () => {
  it("sets, reports, and clears the keyring password", async () => {
    expect(await hasWebDavPassword()).toBe(false)
    await setWebDavPassword("p")
    expect(await hasWebDavPassword()).toBe(true)
    await setWebDavPassword("")
    expect(await hasWebDavPassword()).toBe(false)
  })
})

describe("stored sync passphrase helpers", () => {
  it("sets, reads, and clears the persisted passphrase", async () => {
    expect(await getStoredSyncPassphrase()).toBeNull()
    await setStoredSyncPassphrase("correct horse")
    expect(await getStoredSyncPassphrase()).toBe("correct horse")
    await clearStoredSyncPassphrase()
    expect(await getStoredSyncPassphrase()).toBeNull()
  })

  it("setStoredSyncPassphrase('') clears instead of storing empty", async () => {
    await setStoredSyncPassphrase("x")
    await setStoredSyncPassphrase("")
    expect(await getStoredSyncPassphrase()).toBeNull()
  })

  it("does not collide with the server password slot", async () => {
    await setWebDavPassword("server-pwd")
    await setStoredSyncPassphrase("sync-pass")
    expect(await getStoredSyncPassphrase()).toBe("sync-pass")
    expect(secrets.get(PWD_KEY)).toBe("server-pwd")
  })
})

describe("another account on the same device", () => {
  it("finds neither the password nor the passphrase of the first", async () => {
    settings = { webdavSync: { enabled: true, baseUrl: "https://d", username: "u" } }
    await setWebDavPassword("server-pwd")
    await setStoredSyncPassphrase("sync-pass")
    expect((await resolveWebDavConfig())?.password).toBe("server-pwd")

    activateAccountDatabase("account_b")
    expect(await getStoredSyncPassphrase()).toBeNull()
    expect(await hasWebDavPassword()).toBe(false)
    expect(await resolveWebDavConfig()).toBeNull()

    activateAccountDatabase("account_a")
    expect(await getStoredSyncPassphrase()).toBe("sync-pass")
  })

  it("never pairs one account's server with another's password", async () => {
    settings = { webdavSync: { enabled: true, baseUrl: "https://d", username: "u" } }
    activateAccountDatabase("account_b")
    await setWebDavPassword("password-b")
    activateAccountDatabase("account_a")
    duringSettingsRead = () => activateAccountDatabase("account_b")
    await expect(resolveWebDavConfig()).rejects.toThrow("database scope changed")
  })
})

describe("makeWebDavClient", () => {
  it("returns null when not configured", async () => {
    expect(await makeWebDavClient()).toBeNull()
  })

  it("builds a client + config when configured", async () => {
    settings = { webdavSync: { enabled: true, baseUrl: "https://d", username: "u" } }
    secrets.set(PWD_KEY, "p")
    const made = await makeWebDavClient()
    expect(made?.config.baseUrl).toBe("https://d")
    expect(createWebDavClientMock).toHaveBeenCalledWith(
      { baseUrl: "https://d", username: "u", password: "p" },
      { trustSelfSigned: false }
    )
  })

  it("accepts a self-signed certificate only after explicit opt-in", async () => {
    settings = {
      webdavSync: {
        enabled: true,
        baseUrl: "https://nas.example",
        username: "u",
        allowInvalidCertificates: true,
      },
    }
    secrets.set(PWD_KEY, "p")

    await makeWebDavClient()

    expect(createWebDavClientMock).toHaveBeenCalledWith(
      { baseUrl: "https://nas.example", username: "u", password: "p" },
      { trustSelfSigned: true }
    )
  })
})
