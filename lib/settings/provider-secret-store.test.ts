/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import Dexie from "dexie"

import type { KeyringStore } from "@/lib/credentials/keyring-store"

import { emptySecretSet } from "./provider-secret-split"
import {
  __resetProviderSecretStoreForTesting,
  __setProviderSecretBackendForTesting,
  deleteProviderSecrets,
  deleteDatabaseAndSecrets,
  forgetProviderSecretsForDatabases,
  ProviderSecretStoreUnavailableError,
  readOwnProviderSecrets,
  releaseAdoptedProviderSecrets,
  commitStagedProviderSecrets,
  discardStagedProviderSecrets,
  resolveProviderSecrets,
  stageProviderSecrets,
  writeProviderSecrets,
} from "./provider-secret-store"

class MemoryBackend implements KeyringStore {
  readonly values = new Map<string, string>()
  loads = 0
  failing = false
  async save(key: string, value: string) {
    if (this.failing) throw new Error("down")
    this.values.set(key, value)
  }
  async load(key: string) {
    if (this.failing) throw new Error("down")
    this.loads += 1
    return this.values.get(key) ?? null
  }
  async delete(key: string) {
    if (this.failing) throw new Error("down")
    this.values.delete(key)
  }
}

const mockClearSecret = jest.fn(async (_ref: { key: string }) => undefined)
jest.mock("@/lib/keyring", () => ({
  ...jest.requireActual<typeof import("@/lib/keyring")>("@/lib/keyring"),
  clearSecret: (ref: { key: string }) => mockClearSecret(ref),
}))

const secrets = (apiKey: string) => ({ ...emptySecretSet(), apiKey })

let backend: MemoryBackend
beforeEach(() => {
  __resetProviderSecretStoreForTesting()
  backend = new MemoryBackend()
  __setProviderSecretBackendForTesting(backend)
})
afterAll(() => __resetProviderSecretStoreForTesting())

describe("provider secret store", () => {
  it("writes one blob per database and resolves it by revision", async () => {
    const ref = await writeProviderSecrets("db-a", secrets("k1"))
    expect(ref.db).toBe("db-a")
    const resolved = await resolveProviderSecrets("db-a", ref)
    expect(resolved).toMatchObject({
      status: "ok",
      blob: { rev: ref.rev, secrets: { apiKey: "k1" } },
    })
  })

  it("uses its cache while the revision matches and reloads when it does not", async () => {
    const ref = await writeProviderSecrets("db-a", secrets("k1"))
    await resolveProviderSecrets("db-a", ref)
    expect(backend.loads).toBe(0)
    await resolveProviderSecrets("db-a", { db: "db-a", rev: "elsewhere" })
    expect(backend.loads).toBe(1)
  })

  it("resolves no blob for a row without a pointer", async () => {
    await writeProviderSecrets("db-a", secrets("k1"))
    expect(await resolveProviderSecrets("db-a", undefined)).toMatchObject({ blob: null })
  })

  it("finds a copied row's blob under the source name and marks it for adoption", async () => {
    const ref = await writeProviderSecrets("source", secrets("k1"))
    __setProviderSecretBackendForTesting(backend)
    const resolved = await resolveProviderSecrets("target", ref)
    expect(resolved).toMatchObject({ status: "ok", adoptFrom: "source", blob: { db: "source" } })
  })

  it("reports an unavailable store instead of throwing", async () => {
    backend.failing = true
    const resolved = await resolveProviderSecrets("db-a", { db: "db-a", rev: "r" })
    expect(resolved.status).toBe("unavailable")
    await expect(writeProviderSecrets("db-a", secrets("k"))).rejects.toBeInstanceOf(
      ProviderSecretStoreUnavailableError
    )
    await expect(deleteProviderSecrets("db-a")).rejects.toBeInstanceOf(
      ProviderSecretStoreUnavailableError
    )
  })

  it("rejects a blob with an unknown shape as unavailable", async () => {
    backend.values.set("db-a", JSON.stringify({ v: 9 }))
    const resolved = await resolveProviderSecrets("db-a", { db: "db-a", rev: "r" })
    expect(resolved.status).toBe("unavailable")
  })

  it("forgets the blobs of deleted databases and reports failures per database", async () => {
    await writeProviderSecrets("a", secrets("1"))
    await writeProviderSecrets("b", secrets("2"))
    expect(await forgetProviderSecretsForDatabases(["a", "b", "a"])).toEqual({ failed: [] })
    expect(backend.values.size).toBe(0)
    backend.failing = true
    expect(await forgetProviderSecretsForDatabases(["c"])).toEqual({ failed: ["c"] })
  })

  it("reports secrets a deleted database leaves behind instead of failing", async () => {
    await writeProviderSecrets("gone", secrets("1"))
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
    mockClearSecret.mockRejectedValue(new Error("keyring locked"))
    try {
      await expect(deleteDatabaseAndSecrets("gone")).resolves.toBeUndefined()
      expect(backend.values.has("gone")).toBe(false)
      expect(warn).toHaveBeenCalledWith(expect.any(String), { databases: ["gone"] })
    } finally {
      mockClearSecret.mockReset().mockResolvedValue(undefined)
      warn.mockRestore()
    }
  })

  it("releases an adopted source only once its database is gone", async () => {
    const live = new Dexie("provider-secret-store-live-source")
    live.version(1).stores({ t: "id" })
    await live.open()
    try {
      await writeProviderSecrets(live.name, secrets("1"))
      await releaseAdoptedProviderSecrets(live.name)
      expect(backend.values.has(live.name)).toBe(true)
    } finally {
      live.close()
      await Dexie.delete(live.name)
    }
    await releaseAdoptedProviderSecrets(live.name)
    expect(backend.values.has(live.name)).toBe(false)
  })

  it("reads a database's own credentials fresh for restore", async () => {
    await writeProviderSecrets("db-a", secrets("k1"))
    expect(await readOwnProviderSecrets("db-a")).toMatchObject({ apiKey: "k1" })
    expect(await readOwnProviderSecrets("missing")).toBeNull()
  })

  it("stages a next revision without replacing the live committed revision until committed (F9)", async () => {
    const liveRef = await writeProviderSecrets("db-a", secrets("live-key"))
    const stagedRef = await stageProviderSecrets("db-a", secrets("backup-key"), liveRef)
    expect(stagedRef.rev).not.toBe(liveRef.rev)

    // Pointer still on liveRef -> reads live-key, never backup-key
    expect(await resolveProviderSecrets("db-a", liveRef)).toMatchObject({
      status: "ok",
      blob: { rev: liveRef.rev, secrets: { apiKey: "live-key" } },
    })
    // Unknown pointer -> reads committed live-key, never uncommitted staged backup-key
    expect(await resolveProviderSecrets("db-a", { db: "db-a", rev: "unknown" })).toMatchObject({
      status: "ok",
      blob: { rev: liveRef.rev, secrets: { apiKey: "live-key" } },
    })
    // Pointer on stagedRef (e.g. crash right after Dexie commit) -> reads backup-key
    expect(await resolveProviderSecrets("db-a", stagedRef)).toMatchObject({
      status: "ok",
      blob: { rev: stagedRef.rev, secrets: { apiKey: "backup-key" } },
    })

    // Discard drops staged while preserving live-key
    await discardStagedProviderSecrets("db-a", stagedRef.rev)
    expect(await resolveProviderSecrets("db-a", liveRef)).toMatchObject({
      status: "ok",
      blob: { rev: liveRef.rev, secrets: { apiKey: "live-key" } },
    })
    expect(backend.values.get("db-a")).not.toContain("backup-key")

    // Re-stage and commit promotes backup-key and drops live-key
    const stagedRef2 = await stageProviderSecrets("db-a", secrets("backup-key-2"), liveRef)
    await commitStagedProviderSecrets("db-a", stagedRef2.rev)
    expect(await resolveProviderSecrets("db-a", stagedRef2)).toMatchObject({
      status: "ok",
      blob: { rev: stagedRef2.rev, secrets: { apiKey: "backup-key-2" } },
    })
    expect(backend.values.get("db-a")).not.toContain("live-key")
  })

  it("deletes the store entry when discarding a staged blob with no prior committed revision (F9)", async () => {
    const stagedRef = await stageProviderSecrets("fresh-db", secrets("backup-only"), undefined)
    expect(await resolveProviderSecrets("fresh-db", undefined)).toMatchObject({ blob: null })
    expect(
      await resolveProviderSecrets("fresh-db", { db: "fresh-db", rev: "other" })
    ).toMatchObject({
      blob: null,
    })
    await discardStagedProviderSecrets("fresh-db", stagedRef.rev)
    expect(backend.values.has("fresh-db")).toBe(false)
  })

  it("keeps the credentials the row names when their commit never happened and the next save fails", async () => {
    const first = await writeProviderSecrets("db-a", secrets("old-key"))
    // The row was stored with this pointer, and the process ended before the commit.
    const row = await stageProviderSecrets("db-a", secrets("new-key"), first)
    const next = await stageProviderSecrets("db-a", secrets("newer-key"), row)
    expect(await resolveProviderSecrets("db-a", row)).toMatchObject({
      blob: { rev: row.rev, secrets: { apiKey: "new-key" } },
    })
    await discardStagedProviderSecrets("db-a", next.rev)
    expect(await resolveProviderSecrets("db-a", row)).toMatchObject({
      blob: { rev: row.rev, secrets: { apiKey: "new-key" } },
    })
    expect(backend.values.get("db-a")).not.toContain("old-key")
  })
})
