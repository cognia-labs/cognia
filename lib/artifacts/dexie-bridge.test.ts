/**
 * @jest-environment jsdom
 */

import "fake-indexeddb/auto"

// The db and the store are mocked so every branch of the bridge is reachable
// without standing up Dexie or the real 2 400-line artifact store.

const fakeTable = () => {
  const records: Record<string, unknown>[] = []
  return {
    records,
    toArray: jest.fn(async () => [...records]),
    bulkGet: jest.fn(async (ids: string[]) =>
      ids.map((id) => records.find((row) => row.id === id))
    ),
    bulkPut: jest.fn(async (rows: Record<string, unknown>[]) => {
      for (const row of rows) {
        const idx = records.findIndex((r) => r.id === row.id)
        if (idx >= 0) records[idx] = row
        else records.push(row)
      }
    }),
    bulkDelete: jest.fn(async (ids: string[]) => {
      for (const id of ids) {
        const idx = records.findIndex((r) => r.id === id)
        if (idx >= 0) records.splice(idx, 1)
      }
    }),
    delete: jest.fn(async (id: string) => {
      const idx = records.findIndex((r) => r.id === id)
      if (idx >= 0) records.splice(idx, 1)
    }),
    where: jest.fn((field: string) => ({
      anyOf: (ids: string[]) => ({
        primaryKeys: async () => records.filter((r) => ids.includes(String(r.id))).map((r) => r.id),
        delete: async () => {
          for (let i = records.length - 1; i >= 0; i -= 1) {
            if (ids.includes(String(records[i][field]))) records.splice(i, 1)
          }
        },
      }),
      equals: jest.fn((value: unknown) => ({
        delete: jest.fn(async () => {
          for (let i = records.length - 1; i >= 0; i -= 1) {
            if (records[i][field] === value) records.splice(i, 1)
          }
          return 0
        }),
        toArray: jest.fn(async () => records.filter((r) => r[field] === value)),
      })),
    })),
  }
}

let artifactsTable = fakeTable()
let artifactVersionsTable = fakeTable()
let artifactPublicationsTable = fakeTable()

const fakeDb = {
  name: "cognia-db",
  projects: {
    bulkGet: jest.fn(async (ids: string[]) => ids.map((id) => ({ id }))),
  },
  sessions: {
    bulkGet: jest.fn(
      async (ids: string[]): Promise<({ id: string; projectId: string } | undefined)[]> =>
        ids.map(() => undefined)
    ),
  },
  syncTombstones: {
    bulkGet: jest.fn(async (keys: [string, string][]): Promise<({ id: string } | undefined)[]> =>
      keys.map(() => undefined)
    ),
  },
  libraryItems: {
    bulkGet: jest.fn(async (ids: string[]): Promise<({ ownedByFiles: boolean } | undefined)[]> =>
      ids.map(() => undefined)
    ),
  },
  artifactAppInstalls: {
    where: jest.fn(() => ({
      anyOf: (_ids: string[]) => ({ keys: async (): Promise<string[]> => [] }),
    })),
  },
  artifacts: artifactsTable,
  artifactVersions: artifactVersionsTable,
  artifactPublications: artifactPublicationsTable,
  transaction: jest.fn(async (...args: unknown[]) => {
    const fn = args[args.length - 1] as () => Promise<void>
    await fn()
  }),
}

let getDbImpl = () => fakeDb as unknown
let selectedDatabase: string | undefined
jest.mock("@/lib/db/schema", () => ({
  __esModule: true,
  activeDatabaseName: () => selectedDatabase ?? (getDbImpl() as typeof fakeDb).name,
  getDb: () => getDbImpl(),
}))

interface StoreShape {
  artifacts: Record<string, Artifact>
  artifactVersions: Record<string, ArtifactVersion[]>
}

function makeFakeStore(initial: StoreShape) {
  let state = initial
  const subs = new Set<(s: StoreShape) => void>()
  return {
    getState: () => state,
    setState: (updater: StoreShape | ((prev: StoreShape) => Partial<StoreShape>)) => {
      state =
        typeof updater === "function"
          ? { ...state, ...(updater as (p: StoreShape) => Partial<StoreShape>)(state) }
          : updater
      for (const fn of subs) fn(state)
    },
    subscribe: (fn: (s: StoreShape) => void) => {
      subs.add(fn)
      return () => {
        subs.delete(fn)
      }
    },
    persist: { getOptions: () => persistOptions },
    _reset: (next: StoreShape) => {
      state = next
      subs.clear()
    },
  }
}

const persistOptions = { name: "cognia-artifacts" }
const artifactStore = makeFakeStore({ artifacts: {}, artifactVersions: {} })

// A getter, not a value: `jest.mock` factories are hoisted above the `const`
// below, so reading it eagerly is a TDZ error at require time.
jest.mock("@/stores/artifact/artifact-store", () => ({
  __esModule: true,
  ARTIFACT_STORAGE_KEY: "cognia-artifacts",
  withoutArtifacts: (state: StoreShape, removed: ReadonlySet<string>) => ({
    artifacts: Object.fromEntries(
      Object.entries(state.artifacts).filter(([id]) => !removed.has(id))
    ),
    artifactVersions: Object.fromEntries(
      Object.entries(state.artifactVersions).filter(([id]) => !removed.has(id))
    ),
  }),
  get useArtifactStore() {
    return artifactStore
  },
}))

const warn = jest.fn()
jest.mock("@cognia/logging", () => ({
  __esModule: true,
  loggers: {
    canvas: {
      warn: (...a: unknown[]) => warn(...a),
      info: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
    },
    store: {
      warn: (...a: unknown[]) => warn(...a),
      info: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
    },
    app: {
      warn: jest.fn(),
      info: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
    },
  },
}))

import type { Artifact, ArtifactVersion } from "@cognia/plugin-contract/types/artifact/artifact"
import {
  ARTIFACT_SYNC_DEBOUNCE_MS,
  __resetArtifactDexieBridgeForTesting,
  diffArtifactMirror,
  loadArtifactVersions,
  startArtifactDexieBridge,
} from "./dexie-bridge"
import { flushPendingAccountWrites } from "@/lib/accounts/pending-write-flush"
import { ACCOUNT_WRITE_FLUSH_TIMEOUT_MS } from "@/lib/accounts/pending-write-flush"
import { purgeProjectBuckets, transferProjectArtifacts } from "@/lib/project/project-bucket-purge"

function artifact(id: string, overrides: Partial<Artifact> = {}): Artifact {
  return {
    id,
    sessionId: "s_1",
    projectId: "p_1",
    messageId: "m_1",
    type: "code",
    title: id,
    content: `content-${id}`,
    version: 1,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-02T00:00:00.000Z"),
    ...overrides,
  }
}

function version(id: string, artifactId: string, n = 1): ArtifactVersion {
  return {
    id,
    artifactId,
    title: artifactId,
    content: `v${n}`,
    version: n,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
  }
}

/** Let the bridge's hydrate → initial-sync promise chain settle. */
async function settle() {
  for (let i = 0; i < 40; i += 1) await Promise.resolve()
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

beforeEach(() => {
  jest.useFakeTimers()
  warn.mockClear()
  window.localStorage.clear()
  persistOptions.name = "cognia-artifacts"
  artifactsTable = fakeTable()
  artifactVersionsTable = fakeTable()
  artifactPublicationsTable = fakeTable()
  fakeDb.artifacts = artifactsTable
  fakeDb.artifactVersions = artifactVersionsTable
  fakeDb.artifactPublications = artifactPublicationsTable
  fakeDb.syncTombstones.bulkGet.mockClear()
  fakeDb.libraryItems.bulkGet.mockClear()
  fakeDb.name = "cognia-db"
  selectedDatabase = undefined
  getDbImpl = () => fakeDb as unknown
  artifactStore._reset({ artifacts: {}, artifactVersions: {} })
  __resetArtifactDexieBridgeForTesting()
})

afterEach(() => {
  jest.useRealTimers()
})

describe("account write flush", () => {
  it.each(["debounced", "failed write"])(
    "persists the latest add/edit/delete across a scope switch and restart (%s)",
    async (mode) => {
      artifactStore._reset({
        artifacts: { a: artifact("a"), b: artifact("b") },
        artifactVersions: { b: [version("v-b", "b")] },
      })
      const dispose = startArtifactDexieBridge()
      await settle()
      artifactStore.setState({
        artifacts: { a: artifact("a", { content: "latest edit" }), c: artifact("c") },
        artifactVersions: { a: [version("v-a", "a")] },
      })
      if (mode === "failed write") {
        fakeDb.transaction.mockRejectedValueOnce(new Error("temporary write failure"))
        jest.advanceTimersByTime(ARTIFACT_SYNC_DEBOUNCE_MS)
        await settle()
      }
      await flushPendingAccountWrites()
      dispose()
      getDbImpl = () => ({
        ...fakeDb,
        name: "account-b",
        artifacts: fakeTable(),
        artifactVersions: fakeTable(),
      })
      persistOptions.name = "cognia-artifacts:b"
      artifactStore._reset({ artifacts: {}, artifactVersions: {} })
      __resetArtifactDexieBridgeForTesting()
      expect(window.localStorage.length).toBe(0)

      getDbImpl = () => fakeDb
      persistOptions.name = "cognia-artifacts"
      startArtifactDexieBridge()
      await settle()
      expect(Object.keys(artifactStore.getState().artifacts).sort()).toEqual(["a", "c"])
      expect(artifactStore.getState().artifacts.a.content).toBe("latest edit")
      expect(artifactVersionsTable.toArray).not.toHaveBeenCalled()
      await loadArtifactVersions("a")
      expect(artifactStore.getState().artifactVersions.a.map((entry) => entry.id)).toEqual(["v-a"])
      expect(artifactVersionsTable.records.map((entry) => entry.id)).toEqual(["v-a"])
    }
  )

  it("waits for hydration before flushing a pending edit", async () => {
    const read = deferred<Record<string, unknown>[]>()
    artifactsTable.toArray.mockReturnValueOnce(read.promise)
    startArtifactDexieBridge()
    await settle()
    artifactStore.setState({ artifacts: { a: artifact("a") }, artifactVersions: {} })
    const flushing = flushPendingAccountWrites()
    read.resolve([])
    await flushing
    expect(artifactsTable.records.map((entry) => entry.id)).toEqual(["a"])
  })

  it("reports a failed final flush and retains the snapshot for its own scope", async () => {
    const dispose = startArtifactDexieBridge()
    await settle()
    artifactStore.setState({ artifacts: { a: artifact("a") }, artifactVersions: {} })
    fakeDb.transaction.mockRejectedValueOnce(new Error("disk full"))
    await expect(flushPendingAccountWrites()).rejects.toThrow("disk full")
    getDbImpl = () => ({ ...fakeDb, name: "account-b" })
    dispose()
    await settle()
    getDbImpl = () => fakeDb
    artifactStore._reset({ artifacts: {}, artifactVersions: {} })
    startArtifactDexieBridge()
    await settle()
    expect(artifactsTable.records.map((entry) => entry.id)).toEqual(["a"])
  })

  it("retains a timed-out hydration without writing plaintext recovery", async () => {
    const read = deferred<Record<string, unknown>[]>()
    artifactsTable.toArray.mockReturnValueOnce(read.promise)
    const dispose = startArtifactDexieBridge()
    await settle()
    artifactStore.setState({ artifacts: { a: artifact("a") }, artifactVersions: {} })
    const failed = expect(flushPendingAccountWrites()).rejects.toThrow("timed out")
    await jest.advanceTimersByTimeAsync(ACCOUNT_WRITE_FLUSH_TIMEOUT_MS)
    await failed
    dispose()
    artifactStore._reset({ artifacts: {}, artifactVersions: {} })
    startArtifactDexieBridge()
    read.resolve([])
    await settle()
    expect(artifactsTable.records.map((entry) => entry.id)).toEqual(["a"])
    expect(window.localStorage.length).toBe(0)
  })

  it.each(["same-target activation", "switch rollback"])(
    "resumes writes in order after a timeout and %s without restarting the bridge",
    async (transition) => {
      const dispose = startArtifactDexieBridge()
      await settle()
      const write = deferred<void>()
      fakeDb.transaction.mockImplementationOnce(async (...args: unknown[]) => {
        await write.promise
        await (args[args.length - 1] as () => Promise<void>)()
      })
      const pending = artifact("a", { content: "pending before timeout" })
      artifactStore.setState({ artifacts: { a: pending }, artifactVersions: {} })
      const failed = expect(flushPendingAccountWrites()).rejects.toThrow("timed out")
      await jest.advanceTimersByTimeAsync(ACCOUNT_WRITE_FLUSH_TIMEOUT_MS)
      await failed

      if (transition === "switch rollback") {
        getDbImpl = () => ({ ...fakeDb, name: "account-b" })
        persistOptions.name = "cognia-artifacts:b"
        artifactStore.setState({ artifacts: {}, artifactVersions: {} })
      }
      getDbImpl = () => ({ ...fakeDb })
      persistOptions.name = "cognia-artifacts"
      artifactStore.setState({
        artifacts: { a: artifact("a", { content: "new edit after transition" }) },
        artifactVersions: {},
      })
      await jest.advanceTimersByTimeAsync(ARTIFACT_SYNC_DEBOUNCE_MS)
      expect(artifactsTable.bulkPut).not.toHaveBeenCalled()
      write.resolve()
      await settle()
      expect(artifactsTable.bulkPut.mock.calls.map(([rows]) => rows[0].content)).toEqual([
        "pending before timeout",
        "new edit after transition",
      ])
      expect(artifactsTable.records[0].content).toBe("new edit after transition")

      // A later bridge must not replay the timed-out snapshot over the commit.
      dispose()
      artifactStore._reset({ artifacts: {}, artifactVersions: {} })
      startArtifactDexieBridge()
      await settle()
      expect(artifactStore.getState().artifacts.a.content).toBe("new edit after transition")
    }
  )

  it("resumes hydration after a timeout when the same target remains active", async () => {
    const read = deferred<Record<string, unknown>[]>()
    artifactsTable.toArray.mockReturnValueOnce(read.promise)
    startArtifactDexieBridge()
    await settle()
    artifactStore.setState({ artifacts: { a: artifact("a") }, artifactVersions: {} })
    const failed = expect(flushPendingAccountWrites()).rejects.toThrow("timed out")
    await jest.advanceTimersByTimeAsync(ACCOUNT_WRITE_FLUSH_TIMEOUT_MS)
    await failed
    getDbImpl = () => ({ ...fakeDb })
    artifactStore.setState({
      artifacts: { a: artifact("a", { content: "new edit after timeout" }) },
      artifactVersions: {},
    })
    read.resolve([])
    await settle()
    expect(artifactsTable.records[0]?.content).toBe("new edit after timeout")
    await expect(flushPendingAccountWrites()).resolves.toBeUndefined()
  })

  it("retries timed-out hydration after its read finishes during a switch that rolls back", async () => {
    const read = deferred<Record<string, unknown>[]>()
    artifactsTable.toArray.mockReturnValueOnce(read.promise)
    startArtifactDexieBridge()
    await settle()
    artifactStore.setState({ artifacts: { a: artifact("a") }, artifactVersions: {} })
    const failed = expect(flushPendingAccountWrites()).rejects.toThrow("timed out")
    await jest.advanceTimersByTimeAsync(ACCOUNT_WRITE_FLUSH_TIMEOUT_MS)
    await failed
    getDbImpl = () => ({ ...fakeDb, name: "account-b" })
    persistOptions.name = "cognia-artifacts:b"
    artifactStore.setState({ artifacts: { b: artifact("b") }, artifactVersions: {} })
    read.resolve([])
    await settle()
    expect(artifactsTable.records).toEqual([])

    getDbImpl = () => fakeDb
    persistOptions.name = "cognia-artifacts"
    artifactStore.setState({
      artifacts: { a: artifact("a", { content: "edit after rollback" }) },
      artifactVersions: {},
    })
    await flushPendingAccountWrites()
    expect(artifactsTable.records).toEqual([
      expect.objectContaining({ id: "a", content: "edit after rollback" }),
    ])
    expect(Object.keys(artifactStore.getState().artifacts)).toEqual(["a"])
  })

  it("retries the latest edit when a timed-out transaction subsequently fails", async () => {
    startArtifactDexieBridge()
    await settle()
    const write = deferred<void>()
    fakeDb.transaction.mockImplementationOnce(async () => {
      await write.promise
      throw new Error("transaction aborted after timeout")
    })
    artifactStore.setState({ artifacts: { a: artifact("a") }, artifactVersions: {} })
    const failed = expect(flushPendingAccountWrites()).rejects.toThrow("timed out")
    await jest.advanceTimersByTimeAsync(ACCOUNT_WRITE_FLUSH_TIMEOUT_MS)
    await failed
    artifactStore.setState({
      artifacts: { a: artifact("a", { content: "latest edit" }) },
      artifactVersions: {},
    })
    write.resolve()
    await settle()
    await jest.advanceTimersByTimeAsync(ARTIFACT_SYNC_DEBOUNCE_MS)
    expect(artifactsTable.records).toEqual([
      expect.objectContaining({ id: "a", content: "latest edit" }),
    ])
  })

  it.each(["hydration", "transaction"])(
    "keeps a timed-out %s detached after a real target switch",
    async (phase) => {
      const pending = deferred<Record<string, unknown>[]>()
      if (phase === "hydration") artifactsTable.toArray.mockReturnValueOnce(pending.promise)
      const dispose = startArtifactDexieBridge()
      await settle()
      if (phase === "transaction") {
        fakeDb.transaction.mockImplementationOnce(async (...args: unknown[]) => {
          await pending.promise
          await (args[args.length - 1] as () => Promise<void>)()
        })
      }
      artifactStore.setState({ artifacts: { a: artifact("a") }, artifactVersions: {} })
      const failed = expect(flushPendingAccountWrites()).rejects.toThrow("timed out")
      await jest.advanceTimersByTimeAsync(ACCOUNT_WRITE_FLUSH_TIMEOUT_MS)
      await failed
      const otherDb = {
        ...fakeDb,
        name: "account-b",
        artifacts: fakeTable(),
        artifactVersions: fakeTable(),
      }
      getDbImpl = () => otherDb
      persistOptions.name = "cognia-artifacts:b"
      artifactStore.setState({ artifacts: { b: artifact("b") }, artifactVersions: {} })
      pending.resolve([])
      await jest.advanceTimersByTimeAsync(ARTIFACT_SYNC_DEBOUNCE_MS)
      await settle()
      expect(otherDb.artifacts.records).toEqual([])
      expect(otherDb.artifacts.bulkPut).not.toHaveBeenCalled()
      expect(artifactStore.getState().artifacts).toEqual({ b: artifact("b") })
      expect(artifactsTable.records.map((row) => row.id)).not.toContain("b")

      dispose()
      getDbImpl = () => fakeDb
      persistOptions.name = "cognia-artifacts"
      artifactStore._reset({ artifacts: {}, artifactVersions: {} })
      startArtifactDexieBridge()
      await settle()
      expect(artifactStore.getState().artifacts.a.content).toBe("content-a")
    }
  )
})

describe("diffArtifactMirror", () => {
  it("upserts only the artifacts whose object identity changed", () => {
    const stable = artifact("a")
    const changed = artifact("b")
    const diff = diffArtifactMirror(
      { a: stable, b: changed },
      new Set(),
      { a: stable, b: { ...changed, content: "edited" } },
      {}
    )
    expect(diff.artifactUpserts.map((r) => r.id)).toEqual(["b"])
  })

  it("deletes an artifact that left the store", () => {
    const diff = diffArtifactMirror({ a: artifact("a") }, new Set(), {}, {})
    expect(diff.removedArtifactIds).toEqual(["a"])
  })

  it("writes a version once and never rewrites it", () => {
    const a = artifact("a")
    const v = version("v1", "a")
    const first = diffArtifactMirror({}, new Set(), { a }, { a: [v] })
    expect(first.versionUpserts.map((r) => r.id)).toEqual(["v1"])
    const second = diffArtifactMirror({ a }, first.seenVersionIds, { a }, { a: [v] })
    expect(second.versionUpserts).toEqual([])
  })

  it("relabels mirrored versions when the parent project changes", () => {
    const a = { ...artifact("a"), projectId: "old" }
    const diff = diffArtifactMirror(
      { a },
      new Set(["v1"]),
      { a: { ...a, projectId: "new" } },
      { a: [version("v1", "a")] }
    )
    expect(diff.versionUpserts).toMatchObject([{ id: "v1", projectId: "new" }])
  })

  it("removes versions that were pruned by retention", () => {
    const a = artifact("a")
    const diff = diffArtifactMirror(
      { a },
      new Set(["v1", "v2"]),
      { a },
      { a: [version("v2", "a", 2)] }
    )
    expect(diff.removedVersionIds).toEqual(["v1"])
  })

  it("drops history whose artifact is gone rather than resurrecting it", () => {
    // The store can hold `artifactVersions[id]` for a moment after the artifact
    // row itself was deleted. Writing those would leave history pointing at an
    // id that no longer resolves.
    const diff = diffArtifactMirror({}, new Set(), {}, { ghost: [version("v1", "ghost")] })
    expect(diff.versionUpserts).toEqual([])
  })

  it("stamps a version with its parent artifact's workspace", () => {
    const a = artifact("a", { projectId: "p_9" })
    const diff = diffArtifactMirror({}, new Set(), { a }, { a: [version("v1", "a")] })
    expect(diff.versionUpserts[0].projectId).toBe("p_9")
  })
})

describe("startArtifactDexieBridge", () => {
  it("preserves a deletion made while hydration is reading the database", async () => {
    const a = artifact("a")
    artifactsTable.records.push({ ...a, createdAt: 1, updatedAt: 2 })
    artifactVersionsTable.records.push({ ...version("v1", "a"), createdAt: 1 })
    const read = deferred<Record<string, unknown>[]>()
    artifactsTable.toArray.mockReturnValueOnce(read.promise)
    artifactStore._reset({ artifacts: { a }, artifactVersions: { a: [version("v1", "a")] } })
    startArtifactDexieBridge()
    await settle()
    artifactStore.setState({ artifacts: {}, artifactVersions: {} })
    read.resolve([...artifactsTable.records])
    await settle()
    expect(artifactStore.getState().artifacts).toEqual({})
    expect(artifactsTable.records).toEqual([])
    expect(artifactVersionsTable.records).toEqual([])
  })

  it("hands a failed final snapshot to the next bridge without losing deletions or edits", async () => {
    artifactStore._reset({ artifacts: { a: artifact("a") }, artifactVersions: {} })
    const dispose = startArtifactDexieBridge()
    await settle()
    artifactStore.setState({ artifacts: { b: artifact("b") }, artifactVersions: {} })
    fakeDb.transaction.mockRejectedValueOnce(new Error("temporary close failure"))
    dispose()
    await settle()
    artifactStore._reset({ artifacts: {}, artifactVersions: {} })
    startArtifactDexieBridge()
    await settle()
    expect(Object.keys(artifactStore.getState().artifacts)).toEqual(["b"])
    expect(artifactsTable.records.map((row) => row.id)).toEqual(["b"])
  })

  it("keeps failed account writes isolated until their original account is reopened", async () => {
    const disposeA = startArtifactDexieBridge()
    await settle()
    artifactStore.setState({ artifacts: { a: artifact("a") }, artifactVersions: {} })
    fakeDb.transaction.mockRejectedValueOnce(new Error("account closing"))
    disposeA()
    await settle()

    const otherDb = {
      ...fakeDb,
      name: "account-b",
      artifacts: fakeTable(),
      artifactVersions: fakeTable(),
    }
    getDbImpl = () => otherDb
    persistOptions.name = "cognia-artifacts:b"
    artifactStore._reset({ artifacts: {}, artifactVersions: {} })
    const disposeB = startArtifactDexieBridge()
    await settle()
    expect(artifactStore.getState().artifacts).toEqual({})
    expect(otherDb.artifacts.records).toEqual([])
    disposeB()

    getDbImpl = () => fakeDb
    persistOptions.name = "cognia-artifacts"
    artifactStore._reset({ artifacts: {}, artifactVersions: {} })
    startArtifactDexieBridge()
    await settle()
    expect(Object.keys(artifactStore.getState().artifacts)).toEqual(["a"])
    expect(artifactsTable.records.map((row) => row.id)).toEqual(["a"])
  })

  it("prefers a new edit made while restoring a failed snapshot", async () => {
    const dispose = startArtifactDexieBridge()
    await settle()
    artifactStore.setState({
      artifacts: { a: artifact("a", { content: "retained" }) },
      artifactVersions: {},
    })
    fakeDb.transaction.mockRejectedValueOnce(new Error("temporary"))
    dispose()
    await settle()
    artifactStore._reset({ artifacts: {}, artifactVersions: {} })
    const read = deferred<Record<string, unknown>[]>()
    artifactsTable.toArray.mockReturnValueOnce(read.promise)
    startArtifactDexieBridge()
    await settle()
    artifactStore.setState({
      artifacts: { a: artifact("a", { content: "new edit" }) },
      artifactVersions: {},
    })
    read.resolve([])
    await settle()
    expect(artifactsTable.records[0].content).toBe("new edit")
  })

  it("retains edits made before a disposed hydration completed", async () => {
    const read = deferred<Record<string, unknown>[]>()
    artifactsTable.toArray.mockReturnValueOnce(read.promise)
    const dispose = startArtifactDexieBridge()
    await settle()
    artifactStore.setState({ artifacts: { a: artifact("a") }, artifactVersions: {} })
    dispose()
    artifactStore._reset({ artifacts: {}, artifactVersions: {} })
    startArtifactDexieBridge()
    read.resolve([])
    await settle()
    expect(artifactsTable.records.map((row) => row.id)).toEqual(["a"])
  })

  it.each(["early failure", "late failure", "late commit"] as const)(
    "preserves edits, deletes and pruned history across repeated short visits (%s)",
    async (order) => {
      const keep = artifact("keep")
      artifactStore._reset({
        artifacts: { keep, gone: artifact("gone") },
        artifactVersions: { keep: [version("pruned", "keep")], gone: [version("gone1", "gone")] },
      })
      const dispose = startArtifactDexieBridge()
      await settle()
      const finish = deferred<void>()
      fakeDb.transaction.mockImplementationOnce(async (...args: unknown[]) => {
        await finish.promise
        if (order !== "late commit") throw new Error("failed final flush")
        await (args[args.length - 1] as () => Promise<void>)()
      })
      artifactStore.setState({
        artifacts: { keep, a: artifact("a"), shared: artifact("shared", { content: "old" }) },
        artifactVersions: { a: [version("a1", "a")], shared: [version("shared1", "shared")] },
      })
      dispose()
      if (order === "early failure") finish.resolve()
      await settle()

      for (const id of ["b", "c"]) {
        artifactStore._reset({ artifacts: {}, artifactVersions: {} })
        const read = deferred<Record<string, unknown>[]>()
        if (order === "early failure") artifactsTable.toArray.mockReturnValueOnce(read.promise)
        const close = startArtifactDexieBridge()
        await settle()
        artifactStore.setState({
          artifacts: { [id]: artifact(id), shared: artifact("shared", { content: id }) },
          artifactVersions: {
            [id]: [version(id + "1", id)],
            shared: [{ ...version("shared2", "shared", 2), content: id }],
          },
        })
        close()
        read.resolve([...artifactsTable.records])
        await settle()
      }

      artifactStore._reset({ artifacts: {}, artifactVersions: {} })
      startArtifactDexieBridge()
      finish.resolve()
      await flushPendingAccountWrites()
      expect(Object.keys(artifactStore.getState().artifacts).sort()).toEqual([
        "a",
        "b",
        "c",
        "keep",
        "shared",
      ])
      expect(artifactsTable.records.map((row) => row.id).sort()).toEqual([
        "a",
        "b",
        "c",
        "keep",
        "shared",
      ])
      expect(artifactsTable.records.find((row) => row.id === "shared")?.content).toBe("c")
      expect(artifactVersionsTable.records.map((row) => row.id).sort()).toEqual([
        "a1",
        "b1",
        "c1",
        "shared1",
        "shared2",
      ])
      expect((await loadArtifactVersions("shared")).map((v) => v.content)).toEqual(["v1", "c"])
      expect(window.localStorage.length).toBe(0)
    }
  )

  it("retains only changes from a partial read, including explicit deletions and pruned versions", async () => {
    const original = artifact("a")
    const history = [version("v1", "a"), version("v2", "a", 2)]
    artifactStore._reset({
      artifacts: { a: original, stale: artifact("stale") },
      artifactVersions: { a: history },
    })
    const stop = startArtifactDexieBridge()
    await settle()
    artifactStore.setState({
      artifacts: { a: artifact("a", { content: "first edit" }), gone: artifact("gone") },
      artifactVersions: { a: history, gone: [version("gone1", "gone")] },
    })
    fakeDb.transaction.mockRejectedValueOnce(new Error("failed final flush"))
    stop()
    await settle()

    const stale = artifact("stale")
    const gone = artifact("gone")
    artifactStore._reset({
      artifacts: { a: original, stale, gone },
      artifactVersions: { a: history, gone: [version("gone1", "gone")] },
    })
    const read = deferred<Record<string, unknown>[]>()
    artifactsTable.toArray.mockReturnValueOnce(read.promise)
    const close = startArtifactDexieBridge()
    await settle()
    artifactStore.setState({
      artifacts: { a: original, stale },
      artifactVersions: { a: [history[1]] },
    })
    close()
    read.resolve([...artifactsTable.records])
    artifactStore._reset({ artifacts: {}, artifactVersions: {} })
    startArtifactDexieBridge()
    await flushPendingAccountWrites()
    expect(artifactsTable.records).toMatchObject([{ id: "a", content: "first edit" }])
    expect(artifactVersionsTable.records.map((row) => row.id)).toEqual(["v2"])
  })

  it("keeps failed prunes out of a stale working copy across an interrupted account visit", async () => {
    const a = artifact("a")
    const stale = { artifacts: { a }, artifactVersions: { a: [version("v1", "a")] } }
    artifactStore._reset(stale)
    const dispose = startArtifactDexieBridge()
    await settle()
    artifactStore.setState({ artifacts: { a }, artifactVersions: {} })
    fakeDb.transaction.mockRejectedValueOnce(new Error("failed prune"))
    dispose()
    await settle()
    const read = deferred<Record<string, unknown>[]>()
    artifactsTable.toArray.mockReturnValueOnce(read.promise)
    artifactStore._reset({ artifacts: {}, artifactVersions: {} })
    const close = startArtifactDexieBridge()
    await settle()
    artifactStore.setState({ artifacts: { b: artifact("b") }, artifactVersions: {} })
    close()
    read.resolve([...artifactsTable.records])
    persistOptions.name = "cognia-artifacts:other"
    artifactStore._reset({ artifacts: {}, artifactVersions: {} })
    const other = startArtifactDexieBridge()
    await flushPendingAccountWrites()
    expect(artifactStore.getState().artifacts.b).toBeUndefined()
    expect(artifactVersionsTable.records).toHaveLength(1)
    other()
    persistOptions.name = "cognia-artifacts"
    artifactStore._reset(stale)
    startArtifactDexieBridge()
    await flushPendingAccountWrites()
    expect(artifactStore.getState().artifacts.b).toEqual(artifact("b"))
    expect(await loadArtifactVersions("a")).toEqual([])
    expect(artifactVersionsTable.records).toEqual([])
  })

  it("does not hydrate a disposed account into the next account", async () => {
    const read = deferred<Record<string, unknown>[]>()
    artifactsTable.toArray.mockReturnValueOnce(read.promise)
    const dispose = startArtifactDexieBridge()
    await settle()
    dispose()
    const otherDb = {
      ...fakeDb,
      name: "account-b",
      artifacts: fakeTable(),
      artifactVersions: fakeTable(),
    }
    getDbImpl = () => otherDb
    artifactStore._reset({ artifacts: { b: artifact("b") }, artifactVersions: {} })
    startArtifactDexieBridge()
    read.resolve([{ ...artifact("a"), createdAt: 1, updatedAt: 2 }])
    await settle()
    expect(Object.keys(artifactStore.getState().artifacts)).toEqual(["b"])
    expect(otherDb.artifacts.records.map((row) => row.id)).toEqual(["b"])
  })

  it("hydrates another account while the previous account's transaction is still pending", async () => {
    const transaction = deferred<void>()
    fakeDb.transaction.mockImplementationOnce(async (...args: unknown[]) => {
      await transaction.promise
      await (args[args.length - 1] as () => Promise<void>)()
    })
    artifactStore._reset({ artifacts: { a: artifact("a") }, artifactVersions: {} })
    const disposeA = startArtifactDexieBridge()
    await settle()
    disposeA()

    const otherDb = {
      ...fakeDb,
      name: "account-b",
      artifacts: fakeTable(),
      artifactVersions: fakeTable(),
    }
    getDbImpl = () => otherDb
    persistOptions.name = "cognia-artifacts:b"
    artifactStore._reset({ artifacts: { b: artifact("b") }, artifactVersions: {} })
    startArtifactDexieBridge()
    await settle()
    expect(otherDb.artifacts.records.map((row) => row.id)).toEqual(["b"])

    transaction.resolve()
    await settle()
    expect(Object.keys(artifactStore.getState().artifacts)).toEqual(["b"])
    expect(otherDb.artifacts.records.map((row) => row.id)).toEqual(["b"])
  })

  it("persists a deletion made while the first add transaction is pending", async () => {
    const transaction = deferred<void>()
    fakeDb.transaction.mockImplementationOnce(async (...args: unknown[]) => {
      await transaction.promise
      await (args[args.length - 1] as () => Promise<void>)()
    })
    artifactStore._reset({
      artifacts: { a: artifact("a") },
      artifactVersions: { a: [version("v1", "a")] },
    })
    startArtifactDexieBridge()
    await settle()
    artifactStore.setState({ artifacts: {}, artifactVersions: {} })
    jest.advanceTimersByTime(ARTIFACT_SYNC_DEBOUNCE_MS)
    await settle()
    transaction.resolve()
    await settle()
    expect(artifactsTable.records).toEqual([])
    expect(artifactVersionsTable.records).toEqual([])
  })

  it("drops a deleted source's publications with it (ADR-0261 §1)", async () => {
    artifactStore._reset({
      artifacts: { a: artifact("a"), b: artifact("b") },
      artifactVersions: {},
    })
    startArtifactDexieBridge()
    await settle()
    artifactPublicationsTable.records.push(
      { id: "pa", publicationId: "pa", artifactId: "a" },
      { id: "pb", publicationId: "pb", artifactId: "b" }
    )
    artifactStore.setState({ artifacts: { b: artifact("b") }, artifactVersions: {} })
    jest.advanceTimersByTime(ARTIFACT_SYNC_DEBOUNCE_MS)
    await settle()
    expect(artifactPublicationsTable.records.map((row) => row.artifactId)).toEqual(["b"])
    expect(artifactsTable.bulkDelete).toHaveBeenCalledWith(["a"])
  })

  it("retries a failed write without requiring another user edit", async () => {
    artifactStore._reset({ artifacts: { a: artifact("a") }, artifactVersions: {} })
    fakeDb.transaction.mockRejectedValueOnce(new Error("temporarily unavailable"))
    startArtifactDexieBridge()
    await settle()
    expect(artifactsTable.records).toEqual([])
    jest.advanceTimersByTime(ARTIFACT_SYNC_DEBOUNCE_MS)
    await settle()
    expect(artifactsTable.records.map((row) => row.id)).toEqual(["a"])
  })

  it("coalesces edits behind an in-flight write and retries only the newest snapshot", async () => {
    const transaction = deferred<void>()
    fakeDb.transaction.mockImplementationOnce(async () => {
      await transaction.promise
      throw new Error("temporary failure")
    })
    artifactStore._reset({ artifacts: { a: artifact("a") }, artifactVersions: {} })
    startArtifactDexieBridge()
    await settle()
    for (const content of ["second", "latest"]) {
      artifactStore.setState({ artifacts: { a: artifact("a", { content }) }, artifactVersions: {} })
      jest.advanceTimersByTime(ARTIFACT_SYNC_DEBOUNCE_MS)
      await settle()
    }
    transaction.resolve()
    await settle()
    jest.advanceTimersByTime(ARTIFACT_SYNC_DEBOUNCE_MS)
    await settle()
    expect(artifactsTable.records).toEqual([expect.objectContaining({ content: "latest" })])
  })

  it("flushes pending changes on pagehide and removes the listener on disposal", async () => {
    const dispose = startArtifactDexieBridge()
    await settle()
    artifactStore.setState({ artifacts: { a: artifact("a") }, artifactVersions: {} })
    window.dispatchEvent(new Event("pagehide"))
    await settle()
    expect(artifactsTable.records.map((row) => row.id)).toEqual(["a"])
    dispose()
    artifactStore.setState({ artifacts: { b: artifact("b") }, artifactVersions: {} })
    window.dispatchEvent(new Event("pagehide"))
    jest.advanceTimersByTime(ARTIFACT_SYNC_DEBOUNCE_MS)
    await settle()
    expect(artifactsTable.records.map((row) => row.id)).toEqual(["a"])
  })

  it("uses the committed session owner for final content and history even if the editor closes during a move", async () => {
    const dispose = startArtifactDexieBridge()
    await settle()
    const gate = deferred<void>()
    fakeDb.transaction.mockImplementationOnce(async (...args: unknown[]) => {
      await gate.promise
      await (args[args.length - 1] as () => Promise<void>)()
    })
    artifactStore.setState({
      artifacts: { a: artifact("a"), b: artifact("b") },
      artifactVersions: { a: [version("a1", "a")], b: [version("b1", "b")] },
    })
    dispose()
    await settle()
    fakeDb.sessions.bulkGet.mockResolvedValueOnce([{ id: "s_1", projectId: "moved" }])
    gate.resolve()
    await settle()
    expect(artifactsTable.records.map((row) => row.projectId)).toEqual(["moved", "moved"])
    expect(artifactVersionsTable.records.map((row) => row.projectId)).toEqual(["moved", "moved"])
    expect(fakeDb.sessions.bulkGet).toHaveBeenLastCalledWith(["s_1"])
  })

  it.each(["first write", "retry"])(
    "discards a session deleted by a peer before %s",
    async (attempt) => {
      const dispose = startArtifactDexieBridge()
      await settle()
      if (attempt === "retry") fakeDb.transaction.mockRejectedValueOnce(new Error("retry"))
      const artifacts = {
        deleted: artifact("deleted"),
        kept: artifact("kept"),
        installed: artifact("installed"),
        draft: artifact("draft", { sessionId: "pending" }),
        unbound: artifact("unbound", { sessionId: "" }),
        moved: artifact("moved", { sessionId: "s_2" }),
      }
      const artifactVersions = Object.fromEntries(
        Object.keys(artifacts).map((id) => [id, [version("v-" + id, id)]])
      )
      artifactStore.setState({ artifacts, artifactVersions })
      if (attempt === "retry") {
        jest.advanceTimersByTime(ARTIFACT_SYNC_DEBOUNCE_MS)
        await settle()
        expect(warn).toHaveBeenCalled()
        expect(artifactsTable.records).toEqual([])
      }
      fakeDb.sessions.bulkGet.mockImplementationOnce(async (ids) =>
        ids.map((id) => (id === "s_2" ? { id, projectId: "other" } : undefined))
      )
      fakeDb.syncTombstones.bulkGet.mockImplementationOnce(async (keys) =>
        keys.map(([, id]) => (id === "s_1" ? { id } : undefined))
      )
      fakeDb.libraryItems.bulkGet.mockImplementationOnce(async (keys) =>
        keys.map((key) => (key === "artifact:kept" ? { ownedByFiles: true } : undefined))
      )
      fakeDb.artifactAppInstalls.where.mockImplementationOnce(() => ({
        anyOf: () => ({ keys: async () => ["installed"] }),
      }))
      await flushPendingAccountWrites()
      const keep = ["draft", "installed", "kept", "moved", "unbound"]
      expect(artifactsTable.records.map((row) => row.id).sort()).toEqual(keep)
      expect(artifactVersionsTable.records.map((row) => row.artifactId).sort()).toEqual(keep)
      expect(artifactStore.getState().artifacts.moved.projectId).toBe("other")
      expect(Object.keys(artifactStore.getState().artifacts).sort()).toEqual(keep)
      expect(Object.keys(artifactStore.getState().artifactVersions).sort()).toEqual(keep)
      expect(fakeDb.syncTombstones.bulkGet).toHaveBeenCalledWith([
        ["sessions", "s_1"],
        ["sessions", "pending"],
      ])
      expect(artifactsTable.delete).not.toHaveBeenCalled()
      expect(artifactsTable.bulkDelete).not.toHaveBeenCalled()
      expect(artifactVersionsTable.bulkDelete).not.toHaveBeenCalled()
      expect(artifactsTable.bulkPut).toHaveBeenCalledTimes(1)
      dispose()
    }
  )

  it("never discards a live draft or a session recreated after an older removal", async () => {
    const dispose = startArtifactDexieBridge()
    await settle()
    artifactStore.setState({
      artifacts: { live: artifact("live"), new: artifact("new", { sessionId: "queued" }) },
      artifactVersions: {},
    })
    fakeDb.sessions.bulkGet.mockImplementationOnce(async (ids) =>
      ids.map((id) => (id === "s_1" ? { id, projectId: "live-project" } : undefined))
    )
    fakeDb.syncTombstones.bulkGet.mockImplementationOnce(async (keys) =>
      keys.map(([, id]) => (id === "s_1" ? { id } : undefined))
    )
    await flushPendingAccountWrites()
    expect(artifactsTable.records).toMatchObject([
      { id: "live", projectId: "live-project" },
      { id: "new", projectId: "p_1" },
    ])
    expect(fakeDb.syncTombstones.bulkGet).toHaveBeenCalledWith([["sessions", "queued"]])
    expect(fakeDb.libraryItems.bulkGet).not.toHaveBeenCalled()
    dispose()
  })

  it("does not restore a deleted workspace on the final write", async () => {
    const dispose = startArtifactDexieBridge()
    await settle()
    artifactStore.setState({ artifacts: { a: artifact("a") }, artifactVersions: {} })
    window.dispatchEvent(new Event("pagehide"))
    await settle()
    expect(artifactsTable.records).toHaveLength(1)
    const gate = deferred<void>()
    fakeDb.transaction.mockImplementationOnce(async (...args: unknown[]) => {
      await gate.promise
      await (args[args.length - 1] as () => Promise<void>)()
    })
    artifactStore.setState({
      artifacts: { a: artifact("a", { content: "edited" }) },
      artifactVersions: { a: [version("a1", "a")] },
    })
    dispose()
    await settle()
    artifactsTable.records.length = 0
    gate.resolve()
    await settle()
    expect(artifactsTable.records).toEqual([])
    expect(artifactVersionsTable.records).toEqual([])
  })

  it("uses the committed removal partition while the final write awaits its first read", async () => {
    const dispose = startArtifactDexieBridge()
    await settle()
    const read = deferred<void>()
    fakeDb.sessions.bulkGet.mockImplementationOnce(async (ids) => {
      await read.promise
      return ids.map(() => undefined)
    })
    const artifacts = {
      gone: artifact("gone"),
      detached: artifact("detached", { sessionId: "", projectId: "p_2" }),
      draft: artifact("draft", { sessionId: "unsaved" }),
    }
    const artifactVersions = {
      detached: [version("v2", "detached")],
      draft: [version("v3", "draft")],
    }
    artifactStore.setState({ artifacts, artifactVersions })
    dispose()
    await settle()
    expect(fakeDb.sessions.bulkGet).toHaveBeenLastCalledWith(["s_1", "unsaved"])
    const selection = { sessionIds: new Set(["s_1"]), artifactIds: new Set<string>() }
    purgeProjectBuckets("p_1", undefined, selection)
    transferProjectArtifacts({ ...selection, sessionIds: new Set() }, "default", "p_2")
    read.resolve()
    await settle()
    expect(fakeDb.projects.bulkGet).toHaveBeenLastCalledWith(["default", "p_1"])
    expect(artifactsTable.records).toMatchObject([
      { id: "detached", projectId: "default" },
      { id: "draft", projectId: "p_1" },
    ])
    expect(artifactVersionsTable.records).toMatchObject([
      { id: "v2", projectId: "default" },
      { id: "v3", projectId: "p_1" },
    ])
    expect(artifacts.gone).toBeDefined()
    expect(artifacts.detached.projectId).toBe("p_2")
  })

  it("isolates final snapshots from workspace changes in another account", async () => {
    const dispose = startArtifactDexieBridge()
    await settle()
    const gate = deferred<void>()
    fakeDb.transaction.mockImplementationOnce(async (...args: unknown[]) => {
      await gate.promise
      await (args[args.length - 1] as () => Promise<void>)()
    })
    artifactStore.setState({
      artifacts: { a: artifact("a") },
      artifactVersions: { a: [version("v1", "a")] },
    })
    dispose()
    await settle()
    persistOptions.name = "cognia-artifacts:other"
    const selection = { sessionIds: new Set(["s_1"]), artifactIds: new Set(["a"]) }
    transferProjectArtifacts(selection, "p_2")
    purgeProjectBuckets("p_2", undefined, selection)
    gate.resolve()
    await settle()
    expect(artifactsTable.records).toMatchObject([{ id: "a", projectId: "p_1" }])
    expect(artifactVersionsTable.records).toMatchObject([{ id: "v1", projectId: "p_1" }])
  })

  it("recovers only surviving queued edits after a final write fails during removal", async () => {
    const dispose = startArtifactDexieBridge()
    await settle()
    const gate = deferred<void>()
    fakeDb.transaction.mockImplementationOnce(async () => {
      await gate.promise
      throw new Error("write aborted")
    })
    const gone = artifact("gone")
    const keep = artifact("keep", { sessionId: "", projectId: "p_2" })
    artifactStore.setState({ artifacts: { gone, keep }, artifactVersions: {} })
    window.dispatchEvent(new Event("pagehide"))
    await settle()
    artifactStore.setState({
      artifacts: { gone, keep: { ...keep, content: "latest" } },
      artifactVersions: { gone: [version("v1", "gone")], keep: [version("v2", "keep")] },
    })
    dispose()
    purgeProjectBuckets("p_1", undefined, { sessionIds: new Set(["s_1"]), artifactIds: new Set() })
    transferProjectArtifacts({ sessionIds: new Set(), artifactIds: new Set() }, "default", "p_2")
    gate.resolve()
    await settle()
    artifactStore._reset({ artifacts: {}, artifactVersions: {} })
    startArtifactDexieBridge()
    await settle()
    expect(artifactStore.getState().artifacts.gone).toBeUndefined()
    expect(artifactsTable.records).toMatchObject([
      { id: "keep", projectId: "default", content: "latest" },
    ])
    expect(artifactVersionsTable.records).toMatchObject([{ id: "v2", projectId: "default" }])
  })

  it("waits for a disposed bridge's final write before rehydrating the same database", async () => {
    const dispose = startArtifactDexieBridge()
    await settle()
    const transaction = deferred<void>()
    fakeDb.transaction.mockImplementationOnce(async (...args: unknown[]) => {
      await transaction.promise
      await (args[args.length - 1] as () => Promise<void>)()
    })
    artifactStore.setState({ artifacts: { a: artifact("a") }, artifactVersions: {} })
    dispose()
    artifactStore._reset({ artifacts: {}, artifactVersions: {} })
    const nextDispose = startArtifactDexieBridge()
    dispose()
    await settle()
    expect(artifactStore.getState().artifacts).toEqual({})
    transaction.resolve()
    await settle()
    expect(Object.keys(artifactStore.getState().artifacts)).toEqual(["a"])
    artifactStore.setState({ artifacts: {}, artifactVersions: {} })
    nextDispose()
    await settle()
    expect(artifactsTable.records).toEqual([])
  })

  it("does not carry the next account's edits into an old account's finishing write", async () => {
    const transaction = deferred<void>()
    fakeDb.transaction.mockImplementationOnce(async (...args: unknown[]) => {
      await transaction.promise
      await (args[args.length - 1] as () => Promise<void>)()
    })
    artifactStore._reset({ artifacts: { a: artifact("a") }, artifactVersions: {} })
    startArtifactDexieBridge()
    await settle()
    persistOptions.name = "cognia-artifacts:b"
    artifactStore.setState({ artifacts: { b: artifact("b") }, artifactVersions: {} })
    transaction.resolve()
    await settle()
    expect(artifactsTable.records.map((row) => row.id)).toEqual(["a"])
  })

  it("does not open the fallback database or mirror its reset while the old writer retires", async () => {
    artifactStore._reset({ artifacts: { a: artifact("a") }, artifactVersions: {} })
    const dispose = startArtifactDexieBridge()
    await settle()
    artifactStore.setState({
      artifacts: { a: artifact("a", { content: "latest" }) },
      artifactVersions: {},
    })
    const openFallback = jest.fn(() => ({ ...fakeDb, name: "legacy" }))
    selectedDatabase = "legacy"
    getDbImpl = openFallback
    artifactStore.setState({ artifacts: {}, artifactVersions: {} })
    dispose()
    await settle()
    expect(openFallback).not.toHaveBeenCalled()
    expect(artifactsTable.records.map((row) => row.id)).toEqual(["a"])
    selectedDatabase = undefined
    getDbImpl = () => fakeDb
    startArtifactDexieBridge()
    await flushPendingAccountWrites()
    expect(artifactsTable.records).toMatchObject([{ id: "a", content: "latest" }])
  })

  it("drops a queued write when the database is no longer accessible", async () => {
    startArtifactDexieBridge()
    await settle()
    artifactStore.setState({ artifacts: { a: artifact("a") }, artifactVersions: {} })
    selectedDatabase = "legacy"
    getDbImpl = () => {
      throw new Error("account locked")
    }
    jest.advanceTimersByTime(ARTIFACT_SYNC_DEBOUNCE_MS)
    await settle()
    expect(artifactsTable.records).toEqual([])
  })

  it("backs off repeated failures and cancels retries after disposal", async () => {
    fakeDb.transaction.mockRejectedValueOnce(new Error("first"))
    fakeDb.transaction.mockRejectedValueOnce(new Error("second"))
    fakeDb.transaction.mockRejectedValueOnce(new Error("third"))
    artifactStore._reset({ artifacts: { a: artifact("a") }, artifactVersions: {} })
    const dispose = startArtifactDexieBridge()
    await settle()
    expect(warn).toHaveBeenCalledTimes(1)
    jest.advanceTimersByTime(ARTIFACT_SYNC_DEBOUNCE_MS)
    await settle()
    expect(warn).toHaveBeenCalledTimes(2)
    jest.advanceTimersByTime(ARTIFACT_SYNC_DEBOUNCE_MS)
    await settle()
    expect(warn).toHaveBeenCalledTimes(2)
    dispose()
    await settle()
    expect(warn).toHaveBeenCalledTimes(3)
    jest.advanceTimersByTime(30_000)
    await settle()
    expect(warn).toHaveBeenCalledTimes(3)
  })

  it("writes the artifacts already in memory into Dexie", async () => {
    artifactStore._reset({ artifacts: { a: artifact("a") }, artifactVersions: {} })

    startArtifactDexieBridge()
    await settle()

    expect(artifactsTable.records.map((r) => r.id)).toEqual(["a"])
  })

  it("seeds the store from Dexie on a boot with an empty blob", async () => {
    artifactsTable.records.push({
      id: "a",
      sessionId: "s_1",
      messageId: "m_1",
      type: "code",
      title: "a",
      content: "from-dexie",
      version: 1,
      createdAt: 1,
      updatedAt: 2,
    })
    artifactVersionsTable.records.push({
      id: "v1",
      artifactId: "a",
      content: "v1",
      version: 1,
      createdAt: 1,
    })

    startArtifactDexieBridge()
    await settle()

    expect(artifactStore.getState().artifacts.a.content).toBe("from-dexie")
    // Versions stay unloaded on boot until explicitly requested per artifact.
    expect(artifactVersionsTable.toArray).not.toHaveBeenCalled()
    expect(artifactStore.getState().artifactVersions.a).toBeUndefined()
    // Priming: the rows it just read must not be written straight back.
    expect(artifactsTable.bulkPut).not.toHaveBeenCalled()

    await loadArtifactVersions("a")
    expect(artifactStore.getState().artifactVersions.a).toHaveLength(1)
    jest.advanceTimersByTime(ARTIFACT_SYNC_DEBOUNCE_MS)
    await settle()
    expect(artifactVersionsTable.bulkPut).not.toHaveBeenCalled()
  })

  it("preserves unloaded artifact versions across edits and merges new versions lazily", async () => {
    artifactsTable.records.push({
      id: "a",
      sessionId: "s_1",
      messageId: "m_1",
      type: "code",
      title: "a",
      content: "v1",
      version: 1,
      createdAt: 1,
      updatedAt: 2,
    })
    artifactVersionsTable.records.push(
      { id: "v1", artifactId: "a", content: "v1", version: 1, createdAt: 1 },
      { id: "v-other", artifactId: "b", content: "other", version: 1, createdAt: 1 }
    )

    startArtifactDexieBridge()
    await settle()

    // Edit artifact a and add v2 while v1 is still unloaded on disk.
    artifactStore.setState({
      artifacts: { a: artifact("a", { content: "v2", version: 2 }) },
      artifactVersions: { a: [version("v2", "a", 2)] },
    })
    jest.advanceTimersByTime(ARTIFACT_SYNC_DEBOUNCE_MS)
    await settle()
    expect(artifactVersionsTable.bulkDelete).not.toHaveBeenCalled()
    expect(artifactVersionsTable.records.map((r) => r.id).sort()).toEqual(["v-other", "v1", "v2"])

    // Lazy load merges disk v1 + memory v2 for artifact a only.
    const loaded = await loadArtifactVersions("a")
    expect(loaded.map((v) => v.id)).toEqual(["v1", "v2"])
    expect(artifactStore.getState().artifactVersions.b).toBeUndefined()
  })

  it("lets memory win over a stale row", async () => {
    artifactsTable.records.push({
      id: "a",
      sessionId: "s_1",
      messageId: "m_1",
      type: "code",
      title: "a",
      content: "stale",
      version: 1,
      createdAt: 1,
      updatedAt: 2,
    })
    artifactStore._reset({
      artifacts: { a: artifact("a", { content: "fresh" }) },
      artifactVersions: {},
    })

    startArtifactDexieBridge()
    await settle()

    expect(artifactStore.getState().artifacts.a.content).toBe("fresh")
    expect(artifactsTable.records[0].content).toBe("fresh")
  })

  it("coalesces a burst of edits into one transaction", async () => {
    startArtifactDexieBridge()
    await settle()
    fakeDb.transaction.mockClear()

    for (let i = 0; i < 5; i += 1) {
      artifactStore.setState({
        artifacts: { a: artifact("a", { content: `edit-${i}` }) },
        artifactVersions: {},
      })
    }
    expect(fakeDb.transaction).not.toHaveBeenCalled()

    jest.advanceTimersByTime(ARTIFACT_SYNC_DEBOUNCE_MS)
    await settle()

    expect(fakeDb.transaction).toHaveBeenCalledTimes(1)
    expect(artifactsTable.records[0].content).toBe("edit-4")
  })

  it("ignores a store write that touched neither map", async () => {
    startArtifactDexieBridge()
    await settle()
    fakeDb.transaction.mockClear()

    const current = artifactStore.getState()
    artifactStore.setState({ ...current })
    jest.advanceTimersByTime(ARTIFACT_SYNC_DEBOUNCE_MS)
    await settle()

    expect(fakeDb.transaction).not.toHaveBeenCalled()
  })

  it("refuses to write into a database the mirror was not built against", async () => {
    // Locking an account clears the Dexie selection BEFORE it clears the store,
    // so a live subscription sees an empty store pointed at another database.
    // Writing there would delete every row in it.
    artifactStore._reset({ artifacts: { a: artifact("a") }, artifactVersions: {} })
    startArtifactDexieBridge()
    await settle()
    expect(artifactsTable.records).toHaveLength(1)

    const otherDb = { ...fakeDb, name: "cognia-account-acct_b" }
    getDbImpl = () => otherDb as unknown
    artifactStore.setState({ artifacts: {}, artifactVersions: {} })
    jest.advanceTimersByTime(ARTIFACT_SYNC_DEBOUNCE_MS)
    await settle()

    expect(artifactsTable.records).toHaveLength(1)
  })

  it("retains edits made after a failed initial read for their own Host", async () => {
    artifactsTable.toArray.mockRejectedValueOnce(new Error("DatabaseClosedError"))
    artifactsTable.records.push({
      id: "survivor",
      sessionId: "s",
      messageId: "m",
      type: "code",
      title: "s",
      content: "disk",
      version: 1,
      createdAt: 1,
      updatedAt: 2,
    })
    const stopA = startArtifactDexieBridge()
    await settle()
    artifactStore.setState({ artifacts: { a: artifact("a") }, artifactVersions: {} })
    artifactStore.setState({
      artifacts: { a: artifact("a", { content: "latest" }) },
      artifactVersions: { a: [version("v-a", "a")] },
    })
    await expect(flushPendingAccountWrites()).rejects.toThrow("DatabaseClosedError")
    expect(artifactsTable.toArray).toHaveBeenCalledTimes(1)
    expect(fakeDb.transaction).not.toHaveBeenCalled()
    stopA()

    const other = {
      ...fakeDb,
      name: "account-b",
      artifacts: fakeTable(),
      artifactVersions: fakeTable(),
    }
    getDbImpl = () => other
    artifactStore._reset({ artifacts: {}, artifactVersions: {} })
    const stopB = startArtifactDexieBridge()
    await settle()
    expect(artifactStore.getState().artifacts).toEqual({})
    expect(other.artifacts.records).toEqual([])
    expect(other.artifactVersions.records).toEqual([])
    stopB()

    getDbImpl = () => fakeDb
    artifactStore._reset({ artifacts: {}, artifactVersions: {} })
    startArtifactDexieBridge()
    await settle()
    await flushPendingAccountWrites()
    expect(artifactStore.getState().artifacts).toMatchObject({
      survivor: { content: "disk" },
      a: { content: "latest" },
    })
    expect(artifactsTable.records.map((row) => row.id).sort()).toEqual(["a", "survivor"])
    expect(artifactVersionsTable.records.map((row) => row.id)).toEqual(["v-a"])
  })

  it.each([new Error("DatabaseClosedError"), undefined])(
    "disables the mirror when hydration fails instead of deleting the table (%s)",
    async (failure) => {
      artifactsTable.toArray.mockRejectedValueOnce(failure)
      artifactsTable.records.push({
        id: "survivor",
        sessionId: "s",
        messageId: "m",
        type: "code",
        title: "s",
        content: "c",
        version: 1,
        createdAt: 1,
        updatedAt: 2,
      })

      startArtifactDexieBridge()
      await settle()

      artifactStore.setState({ artifacts: {}, artifactVersions: {} })
      jest.advanceTimersByTime(ARTIFACT_SYNC_DEBOUNCE_MS)
      await settle()

      await expect(flushPendingAccountWrites()).rejects.toThrow()
      expect(artifactsTable.toArray).toHaveBeenCalledTimes(1)

      expect(artifactsTable.records.map((r) => r.id)).toEqual(["survivor"])
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("mirror disabled"),
        expect.objectContaining({ err: String(failure) })
      )
    }
  )

  it("flushes a pending write when the bridge is disposed", async () => {
    const dispose = startArtifactDexieBridge()
    await settle()
    fakeDb.transaction.mockClear()

    artifactStore.setState({ artifacts: { a: artifact("a") }, artifactVersions: {} })
    dispose()
    await settle()

    expect(artifactsTable.records.map((r) => r.id)).toEqual(["a"])
  })

  it("is idempotent while running and restartable after disposal", async () => {
    const first = startArtifactDexieBridge()
    await settle()
    const second = startArtifactDexieBridge()
    expect(second()).toBeUndefined()

    first()
    artifactStore._reset({ artifacts: { later: artifact("later") }, artifactVersions: {} })
    startArtifactDexieBridge()
    await settle()

    expect(artifactsTable.records.map((r) => r.id)).toEqual(["later"])
  })
})

describe("lazy history during writes", () => {
  async function boot() {
    for (const id of ["a", "b"]) {
      artifactsTable.records.push({
        ...artifact(id, { sessionId: id }),
        createdAt: 1,
        updatedAt: 2,
      })
      artifactVersionsTable.records.push({ ...version(`${id}1`, id), createdAt: 1 })
    }
    const dispose = startArtifactDexieBridge()
    await settle()
    return dispose
  }

  function editOtherSession() {
    artifactStore.setState(({ artifacts }) => ({
      artifacts: { ...artifacts, b: { ...artifacts.b, title: "changed" } },
    }))
  }

  const savedIds = () => artifactVersionsTable.records.map((row) => row.id).sort()

  function holdHistoryRead() {
    const query = artifactVersionsTable.where("artifactId")
    const rows = query.equals("a")
    const gate = deferred<void>()
    const before = rows.toArray()
    rows.toArray.mockImplementationOnce(async () => {
      await gate.promise
      return before
    })
    query.equals.mockReturnValueOnce(rows)
    artifactVersionsTable.where.mockReturnValueOnce(query)
    return gate
  }

  it("keeps a cold restore's history through a queued edit, rejection and restart", async () => {
    const dispose = await boot()
    editOtherSession()
    const loaded = await loadArtifactVersions("a")
    expect(loaded.map((row) => row.id)).toEqual(["a1"])
    expect(artifactsTable.bulkPut).not.toHaveBeenCalled()
    jest.advanceTimersByTime(ARTIFACT_SYNC_DEBOUNCE_MS)
    await settle()
    expect(artifactsTable.records.find((row) => row.id === "b")?.title).toBe("changed")
    expect(savedIds()).toEqual(["a1", "b1"])
    expect(artifactVersionsTable.bulkPut).not.toHaveBeenCalled()
    expect(artifactVersionsTable.bulkDelete).not.toHaveBeenCalled()

    // Rejecting a review changes neither of the two maps the bridge persists.
    artifactStore.setState((state) => ({ ...state }))
    dispose()
    artifactStore._reset({ artifacts: {}, artifactVersions: {} })
    startArtifactDexieBridge()
    await settle()
    expect((await loadArtifactVersions("a")).map((row) => row.id)).toEqual(["a1"])
  })

  it.each(["commit", "retry", "move"] as const)(
    "keeps versions read while a write is in flight and applies later pruning (%s)",
    async (outcome) => {
      await boot()
      const transaction = deferred<void>()
      fakeDb.transaction.mockImplementationOnce(async (...args: unknown[]) => {
        await transaction.promise
        if (outcome === "retry") throw new Error("retry write")
        await (args[args.length - 1] as () => Promise<void>)()
      })
      editOtherSession()
      jest.advanceTimersByTime(ARTIFACT_SYNC_DEBOUNCE_MS)
      await settle()
      await loadArtifactVersions("a")
      if (outcome === "move") {
        transferProjectArtifacts({ sessionIds: new Set(["b"]), artifactIds: new Set() }, "moved")
      }
      transaction.resolve()
      await settle()
      jest.advanceTimersByTime(ARTIFACT_SYNC_DEBOUNCE_MS)
      await settle()
      expect(savedIds()).toEqual(["a1", "b1"])
      expect(artifactsTable.records.find((row) => row.id === "b")?.title).toBe("changed")
      expect(artifactVersionsTable.bulkPut).not.toHaveBeenCalled()
      expect(artifactVersionsTable.bulkDelete).not.toHaveBeenCalled()

      artifactStore.setState(() => ({ artifactVersions: { a: [version("a2", "a", 2)] } }))
      await flushPendingAccountWrites()
      expect(savedIds()).toEqual(["a2", "b1"])
      expect(artifactVersionsTable.bulkDelete).toHaveBeenCalledWith(["a1"])
    }
  )

  it("drops an outstanding read when its session is removed and keeps another session's history", async () => {
    await boot()
    const gate = holdHistoryRead()
    const loaded = loadArtifactVersions("a")
    await settle()
    artifactStore.setState(({ artifacts }) => ({
      artifacts: { b: artifacts.b },
      artifactVersions: {},
    }))
    await loadArtifactVersions("b")
    gate.resolve()
    expect(await loaded).toEqual([])
    await flushPendingAccountWrites()
    expect(savedIds()).toEqual(["b1"])
    expect(artifactsTable.records.map((row) => row.id)).toEqual(["b"])
    expect(artifactStore.getState().artifactVersions.a).toBeUndefined()
  })

  it("replays a failed final pruning without touching a session whose history was never loaded", async () => {
    const dispose = await boot()
    await loadArtifactVersions("a")
    artifactStore.setState(() => ({ artifactVersions: { a: [version("a2", "a", 2)] } }))
    fakeDb.transaction.mockRejectedValueOnce(new Error("failed final write"))
    dispose()
    await settle()
    expect(savedIds()).toEqual(["a1", "b1"])
    artifactStore._reset({ artifacts: {}, artifactVersions: {} })
    startArtifactDexieBridge()
    await settle()
    expect((await loadArtifactVersions("a")).map((row) => row.id)).toEqual(["a2"])
    expect(savedIds()).toEqual(["a2", "b1"])
  })

  it("does not revive a known version pruned while its older history is loading", async () => {
    await boot()
    artifactStore.setState(() => ({ artifactVersions: { a: [version("a2", "a", 2)] } }))
    await flushPendingAccountWrites()
    const gate = holdHistoryRead()
    const loaded = loadArtifactVersions("a")
    await settle()
    artifactStore.setState(() => ({ artifactVersions: { a: [version("a3", "a", 3)] } }))
    await flushPendingAccountWrites()
    gate.resolve()
    expect((await loaded).map((row) => row.id)).toEqual(["a1", "a3"])
    editOtherSession()
    await flushPendingAccountWrites()
    expect(savedIds()).toEqual(["a1", "a3", "b1"])
  })
})
