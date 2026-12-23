import type { WebDavEntry } from "./types"

interface FakeClient {
  readFile: jest.Mock
  propfindList: jest.Mock
  stat?: jest.Mock
}
let fakeClient: FakeClient | null = null

jest.mock("./config", () => ({
  makeWebDavClient: async () =>
    fakeClient ? { client: fakeClient, config: { remoteDir: "/cognia-backups" } } : null,
}))

const decryptMock = jest.fn(async (..._a: unknown[]) => '{"version":"3.0"}')
const migrateMock = jest.fn(async (..._a: unknown[]) => ({ manifest: {}, payload: {} }))
const isEncryptedMock = jest.fn((..._a: unknown[]) => true)
const applyMock = jest.fn(async (..._a: unknown[]) => ({ added: {}, overwritten: {}, skipped: {} }))
const setSyncPassphraseMock = jest.fn()

jest.mock("@/lib/data/crypto", () => ({
  decryptBackupPackage: (...a: unknown[]) => decryptMock(...a),
}))
jest.mock("@/lib/data/migrate", () => ({
  migrateEnvelope: (...a: unknown[]) => migrateMock(...a),
  isEncryptedEnvelope: (...a: unknown[]) => isEncryptedMock(...a),
}))
jest.mock("@/lib/data/apply-package", () => ({
  applyBackupPackage: (...a: unknown[]) => applyMock(...a),
}))
jest.mock("./passphrase-cache", () => ({
  setSyncPassphrase: (...a: unknown[]) => setSyncPassphraseMock(...a),
  persistSyncPassphrase: jest.fn(async () => undefined),
}))
const settings = { webdavSync: { enabled: true, lastRemoteEtag: '"before"' } }
const saveSettingsMock = jest.fn(async (patch: (current: typeof settings) => object, _o: unknown) =>
  Object.assign(settings, patch(settings))
)
jest.mock("@/lib/db/settings", () => ({
  saveSettings: (...a: Parameters<typeof saveSettingsMock>) => saveSettingsMock(...a),
}))
const db = { name: "db" }
jest.mock("@/lib/db/schema", () => ({ getDb: () => db }))
let active = true
const target = {
  databaseName: "db",
  databaseEpoch: 0,
  isActive: () => active,
  assertActive: () => {
    if (!active) throw new Error("target changed")
  },
}
jest.mock("@/lib/data/restore-target", () => ({ captureRestoreTarget: () => target }))

import { listRemoteSnapshots, restoreFromWebDav, restoreBackupCiphertext } from "./restore"

function entry(name: string, lastModified?: number, isCollection = false): WebDavEntry {
  return { href: `/cognia-backups/${name}`, name, isCollection, lastModified }
}

beforeEach(() => {
  fakeClient = null
  active = true
  settings.webdavSync.lastRemoteEtag = '"before"'
  saveSettingsMock.mockClear()
  decryptMock.mockClear()
  migrateMock.mockClear()
  isEncryptedMock.mockReturnValue(true)
  applyMock.mockClear()
  setSyncPassphraseMock.mockClear()
})

describe("listRemoteSnapshots", () => {
  it("returns [] when not configured", async () => {
    expect(await listRemoteSnapshots()).toEqual([])
  })

  it("filters to snapshots + latest, newest first, flags the pointer", async () => {
    fakeClient = {
      readFile: jest.fn(),
      propfindList: jest.fn(async () => [
        entry("cognia-backups", undefined, true),
        entry("latest.enc.cbk", 50),
        entry("cognia-backup-2026-05-30T01.enc.cbk", 10),
        entry("cognia-backup-2026-05-30T09.enc.cbk", 90),
        entry("unrelated.txt", 999),
      ]),
    }
    const snaps = await listRemoteSnapshots()
    expect(snaps.map((s) => s.name)).toEqual([
      "cognia-backup-2026-05-30T09.enc.cbk",
      "latest.enc.cbk",
      "cognia-backup-2026-05-30T01.enc.cbk",
    ])
    expect(snaps.find((s) => s.name === "latest.enc.cbk")?.isLatestPointer).toBe(true)
  })
})

describe("restoreFromWebDav", () => {
  it("throws when not configured", async () => {
    await expect(restoreFromWebDav({ passphrase: "p", mergeStrategy: "skip" })).rejects.toThrow(
      /not configured/i
    )
  })

  it("downloads the latest pointer by default, applies, and caches the passphrase", async () => {
    fakeClient = {
      readFile: jest.fn(async () => ({ body: '{"version":"enc-v1"}', etag: '"v1"' })),
      propfindList: jest.fn(),
    }
    const result = await restoreFromWebDav({ passphrase: "p", mergeStrategy: "overwrite" })
    expect(fakeClient.readFile).toHaveBeenCalledWith("/cognia-backups/latest.enc.cbk")
    expect(decryptMock).toHaveBeenCalled()
    expect(applyMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ mergeStrategy: "overwrite", includeSessions: true }),
      { expectedScope: target }
    )
    expect(setSyncPassphraseMock).toHaveBeenCalledWith("p", target)
    expect(result.summary).toBeDefined()
    // No device on the envelope or the decrypted manifest in this fixture.
    expect(result.sourceDevice).toBeUndefined()
  })

  it("surfaces the producing device from the cleartext envelope manifest", async () => {
    fakeClient = {
      readFile: jest.fn(async () => ({
        body: '{"version":"enc-v1","manifest":{"device":{"id":"dev-9","label":"iOS device","platform":"ios"}}}',
        etag: '"v1"',
      })),
      propfindList: jest.fn(),
    }
    const result = await restoreFromWebDav({ passphrase: "p", mergeStrategy: "skip" })
    expect(result.sourceDevice).toEqual({ id: "dev-9", label: "iOS device", platform: "ios" })
  })

  it("rejects a non-encrypted remote file", async () => {
    isEncryptedMock.mockReturnValue(false)
    fakeClient = { readFile: jest.fn(async () => ({ body: "{}" })), propfindList: jest.fn() }
    await expect(restoreFromWebDav({ passphrase: "p", mergeStrategy: "skip" })).rejects.toThrow(
      /not an encrypted backup/i
    )
    expect(setSyncPassphraseMock).not.toHaveBeenCalled()
  })

  it("honors an explicit snapshot path", async () => {
    fakeClient = {
      readFile: jest.fn(async () => ({ body: '{"version":"enc-v1"}', etag: '"v1"' })),
      propfindList: jest.fn(),
    }
    await restoreFromWebDav({
      path: "/cognia-backups/cognia-backup-2026-05-30T01.enc.cbk",
      passphrase: "p",
      mergeStrategy: "skip",
    })
    expect(fakeClient.readFile).toHaveBeenCalledWith(
      "/cognia-backups/cognia-backup-2026-05-30T01.enc.cbk"
    )
  })
})

describe("the version this device has caught up with", () => {
  const body = '{"version":"enc-v1"}'
  const restoreLatest = () => restoreFromWebDav({ passphrase: "p", mergeStrategy: "skip" })

  it("is the one it downloaded, not one another device wrote meanwhile", async () => {
    fakeClient = {
      readFile: jest.fn(async () => ({ body, etag: '"downloaded"' })),
      propfindList: jest.fn(),
      stat: jest.fn(async () => ({ ...entry("latest.enc.cbk"), etag: '"newer"', size: 20 })),
    }
    await restoreLatest()
    expect(settings.webdavSync.lastRemoteEtag).toBe('"downloaded"')
    expect(saveSettingsMock).toHaveBeenCalledWith(expect.any(Function), {
      mirrorToHost: false,
      scope: { db, assertActive: expect.any(Function) },
    })
  })

  it("comes from a lookup only while the file still has the downloaded size", async () => {
    const stat = jest.fn(async () => ({
      ...entry("latest.enc.cbk"),
      etag: '"looked-up"',
      size: body.length + 1,
    }))
    fakeClient = { readFile: jest.fn(async () => ({ body })), propfindList: jest.fn(), stat }
    await restoreLatest()
    expect(settings.webdavSync.lastRemoteEtag).toBe('"before"')
    stat.mockResolvedValue({ ...entry("latest.enc.cbk"), etag: '"looked-up"', size: body.length })
    await restoreLatest()
    expect(settings.webdavSync.lastRemoteEtag).toBe('"looked-up"')
  })

  it("stays what it was after restoring an older snapshot", async () => {
    fakeClient = {
      readFile: jest.fn(async () => ({ body, etag: '"old-snapshot"' })),
      propfindList: jest.fn(),
    }
    await restoreFromWebDav({
      path: "/cognia-backups/cognia-backup-2026-05-30T01.enc.cbk",
      passphrase: "p",
      mergeStrategy: "skip",
    })
    expect(settings.webdavSync.lastRemoteEtag).toBe('"before"')
  })
})

it.each(["download", "decrypt", "migrate"])(
  "imports nothing when the target changes during %s",
  async (stage) => {
    fakeClient = {
      readFile: jest.fn(async () => {
        if (stage === "download") active = false
        return { body: '{"version":"enc-v1"}', etag: '"v1"' }
      }),
      propfindList: jest.fn(),
    }
    if (stage === "decrypt")
      decryptMock.mockImplementationOnce(async () => {
        active = false
        return "{}"
      })
    if (stage === "migrate")
      migrateMock.mockImplementationOnce(async () => {
        active = false
        return { manifest: {}, payload: {} }
      })
    await expect(restoreFromWebDav({ passphrase: "p", mergeStrategy: "skip" })).rejects.toThrow(
      "target changed"
    )
    expect(applyMock).not.toHaveBeenCalled()
    expect(setSyncPassphraseMock).not.toHaveBeenCalled()
    expect(saveSettingsMock).not.toHaveBeenCalled()
  }
)

it("forwards the proven passphrase for nested retrieval-key restoration", async () => {
  fakeClient = {
    readFile: jest.fn(async () => ({ body: '{"version":"enc-v1"}', etag: '"v1"' })),
    propfindList: jest.fn(),
  }
  await restoreFromWebDav({ passphrase: "portable-regression", mergeStrategy: "overwrite" })
  expect(applyMock).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ retrievalDekPassphrase: "portable-regression" }),
    { expectedScope: target }
  )
})

it("shares decrypt, validation and import for contributed ciphertext, and checks cancellation before apply", async () => {
  const options = { passphrase: "p", mergeStrategy: "skip" as const }
  await restoreBackupCiphertext('{"version":"enc-v1"}', options)
  expect(decryptMock).toHaveBeenCalledWith({ version: "enc-v1" }, "p")
  expect(migrateMock).toHaveBeenCalledWith({ version: "3.0" })
  expect(applyMock).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ mergeStrategy: "skip", retrievalDekPassphrase: "p" }),
    { expectedScope: target }
  )
  applyMock.mockClear()
  const controller = new AbortController()
  decryptMock.mockImplementationOnce(async () => {
    controller.abort()
    return "{}"
  })
  await expect(
    restoreBackupCiphertext('{"version":"enc-v1"}', options, () =>
      controller.signal.throwIfAborted()
    )
  ).rejects.toMatchObject({ name: "AbortError" })
  expect(applyMock).not.toHaveBeenCalled()
})

it("reports invalid remote and decrypted JSON before import", async () => {
  const options = { passphrase: "p", mergeStrategy: "skip" as const }
  await expect(restoreBackupCiphertext("bad", options)).rejects.toThrow("Remote snapshot")
  decryptMock.mockResolvedValueOnce("bad")
  await expect(restoreBackupCiphertext("{}", options)).rejects.toThrow("Decrypted backup")
  expect(applyMock).not.toHaveBeenCalled()
})
