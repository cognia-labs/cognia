/** @jest-environment jsdom */
import {
  AccountContentCipher,
  activateAccountContentCipher,
  lockAccountContentCipher,
} from "@/lib/accounts/content-cipher"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { activateAccountDatabase, clearAccountDatabaseSelection, getDb } from "@/lib/db/schema"
import { createProfileDekStore } from "@/lib/rag/profile-dek-store"
import { attachPortableRetrievalKeys } from "@/lib/data/retrieval-key-backup"
import { decryptBackupPackage, encryptBackupPackage, sha256Hex } from "@/lib/data/crypto"
import { migrateEnvelope, canonicalStringify } from "@/lib/data/migrate"
import { getSyncPassphrase } from "@/lib/webdav/passphrase-cache"
import { restoreFromWebDav } from "@/lib/webdav/restore"
import type { BackupPackageV3, BackupPayloadV3 } from "@/lib/data/types"

// Keep the real DEK codec/importer; isolate only its persistent key store and
// vault-unlock boundary so this integration test never uses live credentials.
jest.mock("@/lib/rag/profile-dek-store", () => {
  const actual = jest.requireActual("@/lib/rag/profile-dek-store")
  const values = new Map<string, string>()
  return {
    ...actual,
    createProfileDekStore: (dependencies?: unknown) =>
      actual.createProfileDekStore(
        dependencies ?? {
          secretStore: {
            isPersistent: () => true,
            save: async (key: string, value: string) => void values.set(key, value),
            load: async (key: string) => values.get(key) ?? null,
            delete: async (key: string) => void values.delete(key),
          },
          requireUnlocked: () => true,
        }
      ),
  }
})

let remoteBody = ""
const readFile = jest.fn(async (..._args: unknown[]): Promise<{ body: string; etag?: string }> => ({
  body: remoteBody,
}))
jest.mock("@/lib/webdav/config", () => ({
  makeWebDavClient: async () => ({
    client: { readFile: (...args: unknown[]) => readFile(...args), stat: async () => null },
    config: { remoteDir: "/audit-backups" },
  }),
}))

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(fixture.restore)
afterAll(fixture.dispose)

function memoryDekStore() {
  const values = new Map<string, string>()
  return createProfileDekStore({
    secretStore: {
      isPersistent: () => true,
      save: async (key, value) => void values.set(key, value),
      load: async (key) => values.get(key) ?? null,
      delete: async (key) => void values.delete(key),
    },
    requireUnlocked: () => true,
  })
}

function makePackage(payload: BackupPayloadV3 = {}): BackupPackageV3 {
  return {
    version: "3.0",
    manifest: {
      version: "3.0",
      schemaVersion: 3,
      traceId: "audit-webdav-retrieval-restore",
      exportedAt: "2026-10-21T00:00:00.000Z",
      appVersion: "audit",
      backend: "web-dexie",
      integrity: { algorithm: "SHA-256", checksum: "recomputed-by-attachment" },
    },
    payload,
  }
}

test("WebDAV recovery restores a valid encrypted snapshot carrying portable retrieval keys", async () => {
  const passphrase = "isolated-audit-passphrase"
  const source = memoryDekStore()
  const original = await source.getOrCreate("memory-shared")
  const base = makePackage()
  const pkg = await attachPortableRetrievalKeys(base, passphrase, source)
  expect(pkg.payload.retrievalProfileDeks).toHaveLength(1)
  const envelope = await encryptBackupPackage(JSON.stringify(pkg), passphrase, pkg.manifest)
  remoteBody = JSON.stringify(envelope)

  // Prove both encryption layers and the package checksum are valid first.
  const decoded = await migrateEnvelope(
    JSON.parse(await decryptBackupPackage(envelope, passphrase))
  )
  const target = memoryDekStore()
  await target.importPortableBatch(decoded.payload.retrievalProfileDeks!, passphrase, {
    activate: "if-missing",
  })
  await expect(target.load("memory-shared", original.keyId)).resolves.toMatchObject({
    keyId: original.keyId,
  })

  const before = await getDb().sessions.count()
  const result = await restoreFromWebDav({ passphrase, mergeStrategy: "overwrite" })
  expect(result.summary.restoredRetrievalKeyProfiles).toEqual(["memory-shared"])
  await expect(
    createProfileDekStore().load("memory-shared", original.keyId)
  ).resolves.toMatchObject({ keyId: original.keyId })
  expect(readFile).toHaveBeenCalledWith("/audit-backups/latest.enc.cbk")
  expect(await getDb().sessions.count()).toBe(before)
})

test("WebDAV refuses a wrong outer passphrase without writing content", async () => {
  const base = makePackage()
  remoteBody = JSON.stringify(
    await encryptBackupPackage(JSON.stringify(base), "correct", base.manifest)
  )
  const before = await getDb().sessions.count()
  await expect(
    restoreFromWebDav({ passphrase: "wrong", mergeStrategy: "overwrite" })
  ).rejects.toThrow()
  expect(await getDb().sessions.count()).toBe(before)
})

test("a mismatched nested retrieval passphrase rejects before restoring content", async () => {
  const source = memoryDekStore()
  await source.getOrCreate("memory-wrong-nested")
  const base = makePackage({
    sessions: [
      { id: "must-not-import", kind: "direct", title: "Uncommitted", createdAt: 1, updatedAt: 1 },
    ],
  })
  const pkg = await attachPortableRetrievalKeys(base, "nested-other-passphrase", source)
  remoteBody = JSON.stringify(
    await encryptBackupPackage(JSON.stringify(pkg), "outer-passphrase", pkg.manifest)
  )
  await expect(
    restoreFromWebDav({ passphrase: "outer-passphrase", mergeStrategy: "overwrite" })
  ).rejects.toThrow()
  expect(await getDb().sessions.get("must-not-import")).toBeUndefined()
})

test("WebDAV still restores encrypted legacy packages without portable retrieval keys", async () => {
  const base = makePackage({
    sessions: [
      { id: "legacy-recovery", kind: "direct", title: "Legacy", createdAt: 1, updatedAt: 1 },
    ],
  })
  base.manifest.integrity.checksum = await sha256Hex(canonicalStringify(base.payload))
  remoteBody = JSON.stringify(
    await encryptBackupPackage(JSON.stringify(base), "legacy-passphrase", base.manifest)
  )
  const restored = await restoreFromWebDav({
    passphrase: "legacy-passphrase",
    mergeStrategy: "overwrite",
  })
  expect(restored.summary.restoredRetrievalKeyProfiles).toEqual([])
  expect(await getDb().sessions.get("legacy-recovery")).toMatchObject({ title: "Legacy" })
})

test("plugin downloads restore through the real Host decrypt, checksum validation and database apply path", async () => {
  const { registerBackupDestination } = await import("@/lib/data/destinations/registry")
  const { restoreFromBackupDestination } = await import("@/lib/data/destinations/restore")
  const pkg = makePackage({
    sessions: [
      {
        id: "plugin-recovery",
        kind: "direct",
        title: "Plugin restored",
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  })
  pkg.manifest.integrity.checksum = await sha256Hex(canonicalStringify(pkg.payload))
  const envelope = await encryptBackupPackage(JSON.stringify(pkg), "plugin-pass", pkg.manifest)
  const input = {
    id: "archive",
    label: "Archive",
    readiness: async () => ({ state: "ready" as const }),
    upload: jest.fn(),
    list: async () => [{ remoteId: "one", label: "One" }],
    download: async () => new TextEncoder().encode(JSON.stringify(envelope)),
  }
  const dispose = registerBackupDestination(input, { pluginId: "recovery", declarations: [input] })
  try {
    await expect(
      restoreFromBackupDestination("plugin:recovery/archive", "one", {
        passphrase: "wrong",
        mergeStrategy: "skip",
      })
    ).rejects.toThrow()
    expect(await getDb().sessions.get("plugin-recovery")).toBeUndefined()
    await restoreFromBackupDestination("plugin:recovery/archive", "one", {
      passphrase: "plugin-pass",
      mergeStrategy: "skip",
    })
    expect(await getDb().sessions.get("plugin-recovery")).toMatchObject({
      title: "Plugin restored",
    })
  } finally {
    dispose()
  }
})

test("an account switched to while the snapshot downloads receives nothing of it", async () => {
  const pkg = makePackage({
    sessions: [{ id: "private", kind: "direct", title: "Private", createdAt: 1, updatedAt: 1 }],
  })
  pkg.manifest.integrity.checksum = await sha256Hex(canonicalStringify(pkg.payload))
  remoteBody = JSON.stringify(
    await encryptBackupPackage(JSON.stringify(pkg), "passphrase", pkg.manifest)
  )
  const source = getDb().name
  const cipher = await AccountContentCipher.createForTesting(
    "account_other",
    "cognia-account-account_other-encrypted-v1"
  )
  readFile.mockImplementationOnce(async () => {
    activateAccountDatabase("account_other")
    activateAccountContentCipher(cipher)
    return { body: remoteBody, etag: '"v1"' }
  })
  try {
    await expect(
      restoreFromWebDav({ passphrase: "passphrase", mergeStrategy: "overwrite" })
    ).rejects.toMatchObject({ code: "database_scope_changed", expectedDatabase: source })
    expect(getDb().name).not.toBe(source)
    expect(await getDb().sessions.get("private")).toBeUndefined()
    expect((await getDb().settings.get("singleton"))?.webdavSync?.lastRemoteEtag).toBeUndefined()
    expect(getSyncPassphrase()).toBeNull()
    await getDb().delete()
  } finally {
    lockAccountContentCipher()
    clearAccountDatabaseSelection()
  }
  expect(await getDb().sessions.get("private")).toBeUndefined()
})
