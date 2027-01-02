import { CATALOG_SCHEMA_VERSION, type CatalogSnapshot } from "@cognia/provider-types/model-catalog"

import {
  activateCatalogRevision,
  DexieCatalogRepository,
  getActiveCatalogSnapshot,
  getCatalogSnapshot,
  getCatalogState,
  getConnectionInventory,
  getOperationSnapshot,
  listOperationSnapshots,
  operationSnapshotId,
  pruneCatalogDocuments,
  putConnectionInventory,
  putOperationSnapshots,
  stageCatalogRevision,
} from "./provider-catalog"
import {
  activateAccountDatabase,
  captureDatabaseScope,
  clearAccountDatabaseSelection,
  getDb,
} from "./schema"
import { createDbTestFixture } from "./test-fixture"

function snapshot(id: string, modelId = "openai:gpt-test"): CatalogSnapshot {
  return {
    revision: {
      id,
      schemaVersion: CATALOG_SCHEMA_VERSION,
      generatedAt: "2026-07-31T00:00:00.000Z",
      sources: [{ kind: "bundled", id }],
      checksum: `sha256:${id}`,
      integrity: "verified",
    },
    providers: [
      {
        id: "openai",
        name: "OpenAI",
        tier: "certified",
        source: { kind: "bundled", id },
        modalities: ["language"],
        adapterFamilies: ["openai-compatible"],
        connectionSchema: { fields: [] },
      },
    ],
    models: [
      {
        id: modelId,
        name: modelId,
        creator: "openai",
        modalities: { input: ["text"], output: ["text"] },
        capabilities: { streaming: true },
        lifecycle: "active",
        provenance: {},
      },
    ],
    offerings: [
      {
        id: `openai:${modelId}`,
        providerRef: "openai",
        modelRef: modelId,
        upstreamId: modelId,
        endpointType: "responses",
        lifecycle: "active",
        available: true,
        source: { kind: "bundled", id },
      },
    ],
    aliases: [],
  }
}

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
})
afterAll(dbFixture.dispose)

describe("provider catalog revisions", () => {
  it("stages complete rows and atomically activates a verified revision", async () => {
    await stageCatalogRevision(snapshot("r1"))
    expect(await getCatalogState()).toEqual({
      id: "singleton",
      stagedRevisionIds: ["r1"],
    })

    await activateCatalogRevision("r1")

    expect((await getCatalogState())?.activeRevisionId).toBe("r1")
    expect(await getActiveCatalogSnapshot()).toEqual(snapshot("r1"))
  })

  it("retains only active and previous revisions", async () => {
    for (const id of ["r1", "r2", "r3"]) {
      await stageCatalogRevision(snapshot(id, `openai:model-${id}`))
      await activateCatalogRevision(id)
      await pruneCatalogDocuments()
    }

    const state = await getCatalogState()
    expect(state).toMatchObject({
      activeRevisionId: "r3",
      previousRevisionId: "r2",
      stagedRevisionIds: [],
    })
    expect(await getDb().providerCatalogRevisions.toArray()).toHaveLength(2)
    expect(await getDb().providerCatalogModels.where("revisionId").equals("r1").count()).toBe(0)
  })

  it("leaves last-known-good active when staging is invalid", async () => {
    await stageCatalogRevision(snapshot("good"))
    await activateCatalogRevision("good")
    const invalid = snapshot("bad")
    invalid.offerings[0].modelRef = "missing"

    await expect(stageCatalogRevision(invalid)).rejects.toThrow(/missing model/)

    expect((await getCatalogState())?.activeRevisionId).toBe("good")
    expect(await getActiveCatalogSnapshot()).toEqual(snapshot("good"))
  })

  it("hydrates the shared synchronous repository from the active Dexie revision", async () => {
    await stageCatalogRevision(snapshot("r1"))
    await activateCatalogRevision("r1")
    const repository = new DexieCatalogRepository()

    await repository.hydrate()

    expect(repository.resolveOffering("openai", "openai:gpt-test")?.modelRef).toBe(
      "openai:gpt-test"
    )
    expect(repository.searchModels({ query: "gpt-test" })).toHaveLength(1)
  })
})

describe("large revisions", () => {
  /** By default 250 models, each with one offering: three write batches of either. */
  function largeSnapshot(id: string, count = 250): CatalogSnapshot {
    const base = snapshot(id)
    const ids = Array.from({ length: count }, (_, index) => `openai:m${index}`)
    return {
      ...base,
      models: ids.map((modelId) => ({ ...base.models[0], id: modelId, name: modelId })),
      offerings: ids.map((modelId) => ({
        ...base.offerings[0],
        id: `openai:${modelId}`,
        modelRef: modelId,
        upstreamId: modelId,
      })),
    }
  }

  const documentCount = (revisionId: string) =>
    getDb().providerCatalogModels.where("revisionId").equals(revisionId).count()

  afterEach(() => jest.restoreAllMocks())

  it("lets another write through while a revision is being staged", async () => {
    const db = getDb()
    const order: string[] = []
    const staging = stageCatalogRevision(largeSnapshot("big")).then(() => order.push("staged"))
    while ((await documentCount("big")) === 0) await new Promise((next) => setTimeout(next, 0))
    await db.providerConnectionInventory.put({
      id: "probe",
      deploymentRef: "probe",
      providerRef: "openai",
      status: "unknown",
      checkedAt: 0,
      availableUpstreamIds: [],
    })
    order.push("other write")
    await staging

    expect(order).toEqual(["other write", "staged"])
    expect(await documentCount("big")).toBe(250)
  })

  it("never writes or deletes more than one batch at a time", async () => {
    const { providerCatalogModels: models } = getDb()
    const puts = jest.spyOn(models, "bulkPut")
    const deletes = jest.spyOn(models, "bulkDelete")
    const repository = new DexieCatalogRepository()
    for (const id of ["r1", "r2", "r3"]) {
      await repository.stageRevision(largeSnapshot(id))
      await repository.activateRevision(id)
    }

    expect(puts.mock.calls.map(([rows]) => rows.length)).toEqual(
      Array.from({ length: 3 }, () => [100, 100, 50]).flat()
    )
    expect(deletes.mock.calls.map(([keys]) => keys.length)).toEqual([100, 100, 50])
    expect(await documentCount("r1")).toBe(0)
    expect(await documentCount("r2")).toBe(250)
  })

  it("pauses between batches, except in a hidden window whose timers barely run", async () => {
    const visibility = jest.fn(() => "visible")
    const original = Object.getOwnPropertyDescriptor(globalThis, "document")
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: {
        get visibilityState() {
          return visibility()
        },
      },
    })
    const timers = jest.spyOn(globalThis, "setTimeout")
    const pauses = () => timers.mock.calls.filter(([, delay]) => delay === 15).length
    try {
      await stageCatalogRevision(largeSnapshot("seen"))
      // One provider batch, three of models, three of offerings.
      expect(pauses()).toBe(7)

      timers.mockClear()
      visibility.mockReturnValue("hidden")
      await stageCatalogRevision(largeSnapshot("unseen"))
      expect(pauses()).toBe(0)
      expect(await documentCount("unseen")).toBe(250)
    } finally {
      if (original) Object.defineProperty(globalThis, "document", original)
      else Reflect.deleteProperty(globalThis, "document")
    }
  })

  it.each([499, 500, 501, 1000])("reads %i documents back in pages of 500", async (count) => {
    // Rows of a neighbouring revision must not slip into the last page.
    await stageCatalogRevision(snapshot("paged-"))
    await stageCatalogRevision(largeSnapshot("paged", count))
    const answers: number[] = []
    const { getAll } = IDBIndex.prototype
    const { getAll: getAllRows } = IDBObjectStore.prototype
    const record = <T>(request: IDBRequest<T[]>) => {
      request.addEventListener("success", () => answers.push(request.result.length))
      return request
    }
    jest.spyOn(IDBIndex.prototype, "getAll").mockImplementation(function (this: IDBIndex, ...args) {
      return record(getAll.apply(this, args))
    })
    jest.spyOn(IDBObjectStore.prototype, "getAll").mockImplementation(function (
      this: IDBObjectStore,
      ...args
    ) {
      return record(getAllRows.apply(this, args))
    })
    const read = await getCatalogSnapshot("paged")

    const byId = (left: { id: string }, right: { id: string }) => (left.id < right.id ? -1 : 1)
    const written = largeSnapshot("paged", count)
    expect(read).toEqual({
      ...written,
      models: [...written.models].sort(byId),
      offerings: [...written.offerings].sort(byId),
    })
    expect(Math.max(...answers)).toBe(Math.min(count, 500))
  })

  it("finishes when the shared connection is closed and reopened halfway", async () => {
    const db = getDb()
    const staging = stageCatalogRevision(largeSnapshot("bumped"))
    while ((await documentCount("bumped")) === 0) await new Promise((next) => setTimeout(next, 0))
    // What registering a plugin's tables does to every write in flight.
    db.close()
    await new Promise((next) => setTimeout(next, 30))
    await db.open()
    await staging

    expect(await documentCount("bumped")).toBe(250)
    expect((await getCatalogState())?.stagedRevisionIds).toContain("bumped")
  })

  it("stops when another account is opened halfway, and writes nothing there", async () => {
    const staging = stageCatalogRevision(largeSnapshot("mine"))
    while ((await documentCount("mine")) === 0) await new Promise((next) => setTimeout(next, 0))
    const scope = captureDatabaseScope()
    activateAccountDatabase("acct_catalog_other")
    try {
      await expect(staging).rejects.toMatchObject({ name: "DatabaseScopeChangedError" })
      expect(scope.isActive()).toBe(false)
      expect(await documentCount("mine")).toBe(0)
    } finally {
      await getDb().delete()
      clearAccountDatabaseSelection()
    }
  })

  it("keeps the active catalog when a write stops halfway, and clears what it left", async () => {
    const repository = new DexieCatalogRepository()
    await repository.stageRevision(snapshot("good"))
    await repository.activateRevision("good")

    const { providerCatalogOfferings: offerings } = getDb()
    jest.spyOn(offerings, "bulkPut").mockRejectedValueOnce(new Error("disk full"))
    await expect(repository.stageRevision(largeSnapshot("torn"))).rejects.toThrow("disk full")

    expect(await documentCount("torn")).toBe(250)
    expect((await getCatalogState())?.stagedRevisionIds).toEqual([])
    expect(await getActiveCatalogSnapshot()).toEqual(snapshot("good"))

    await repository.stageRevision(snapshot("next"))
    await repository.activateRevision("next")
    expect(await documentCount("torn")).toBe(0)
    expect(await documentCount("good")).toBe(1)
  })

  it("refuses to record a revision that lost rows", async () => {
    const { providerCatalogModels: models } = getDb()
    jest.spyOn(models, "bulkPut").mockResolvedValueOnce([] as never)

    await expect(stageCatalogRevision(largeSnapshot("short"))).rejects.toThrow(
      'catalog revision "short" is incomplete: 150 of 250 models'
    )
    expect(await getDb().providerCatalogRevisions.get("short")).toBeUndefined()
  })
})

describe("DexieCatalogRepository", () => {
  afterEach(() => jest.restoreAllMocks())

  it("retries a catalog read interrupted by a plugin schema reopen", async () => {
    await stageCatalogRevision(snapshot("reopened"))
    await activateCatalogRevision("reopened")
    const repository = new DexieCatalogRepository()
    const closed = Object.assign(new Error("temporarily closed"), { name: "DatabaseClosedError" })
    const read = jest.spyOn(getDb().providerCatalogState, "get").mockRejectedValueOnce(closed)
    await Promise.all([repository.hydrate(), repository.hydrate()])
    expect(read).toHaveBeenCalledTimes(2)
    expect(repository.getModel("openai:gpt-test")).toBeDefined()
  })

  it("surfaces a genuine read failure and lets a later hydration read again", async () => {
    await stageCatalogRevision(snapshot("available"))
    await activateCatalogRevision("available")
    const repository = new DexieCatalogRepository()
    const failure = new Error("unreadable catalog")
    const read = jest.spyOn(getDb().providerCatalogState, "get").mockRejectedValueOnce(failure)
    await expect(repository.hydrate()).rejects.toBe(failure)
    expect(read).toHaveBeenCalledTimes(1)
    await repository.hydrate()
    expect(read).toHaveBeenCalledTimes(2)
    expect(repository.getModel("openai:gpt-test")).toBeDefined()
  })

  it("hydrates the active target after switching away and back without recycling the first index", async () => {
    const repository = new DexieCatalogRepository()
    await repository.stageRevision(snapshot("first", "openai:first"))
    await repository.activateRevision("first")
    expect(repository.getModel("openai:first")).toBeDefined()
    activateAccountDatabase("acct_catalog_target", "paired")
    try {
      expect(repository.getModel("openai:first")).toBeUndefined()
      await stageCatalogRevision(snapshot("second", "openai:second"))
      await activateCatalogRevision("second")
      await repository.hydrate()
      expect(repository.getModel("openai:second")).toBeDefined()
    } finally {
      await getDb().delete()
      clearAccountDatabaseSelection()
    }
    await repository.hydrate()
    expect(repository.getModel("openai:first")).toBeDefined()
    expect(repository.getModel("openai:second")).toBeUndefined()
  })

  it("does not start a pending stage in a new database after hydration", async () => {
    const repository = new DexieCatalogRepository()
    await repository.hydrate()
    const staging = repository.stageRevision(snapshot("pending"))
    activateAccountDatabase("acct_catalog_late_target")
    try {
      await expect(staging).rejects.toMatchObject({ name: "DatabaseScopeChangedError" })
      expect(await getCatalogState()).toBeUndefined()
    } finally {
      await getDb().delete()
      clearAccountDatabaseSelection()
    }
  })

  it("activates what it staged without reading the revision back", async () => {
    const repository = new DexieCatalogRepository()
    await repository.stageRevision(snapshot("r1"))
    const read = jest.spyOn(getDb().providerCatalogModels, "where")
    await repository.activateRevision("r1")

    expect(read).not.toHaveBeenCalled()
    expect(repository.getModel("openai:gpt-test")).toBeDefined()
    read.mockRestore()
  })

  it("activates a revision another repository staged", async () => {
    await stageCatalogRevision(snapshot("r1"))
    const repository = new DexieCatalogRepository()
    await repository.activateRevision("r1")
    expect(repository.getModel("openai:gpt-test")).toBeDefined()
  })

  it("names the stored active revision", async () => {
    const repository = new DexieCatalogRepository()
    expect(await repository.getActiveRevision()).toBeUndefined()
    await repository.stageRevision(snapshot("r1"))
    expect(await repository.getActiveRevision()).toBeUndefined()
    await repository.activateRevision("r1")
    expect(await repository.getActiveRevision()).toMatchObject({ id: "r1", checksum: "sha256:r1" })
  })
})

describe("connection inventory", () => {
  it("stores deployment-local availability without mutating catalog certification", async () => {
    await putConnectionInventory({
      id: "deployment:openai-main",
      deploymentRef: "openai-main",
      providerRef: "openai",
      status: "healthy",
      checkedAt: 1_775_000_000_000,
      availableUpstreamIds: ["gpt-test"],
    })

    expect(await getConnectionInventory("openai-main")).toEqual({
      id: "deployment:openai-main",
      deploymentRef: "openai-main",
      providerRef: "openai",
      status: "healthy",
      checkedAt: 1_775_000_000_000,
      availableUpstreamIds: ["gpt-test"],
    })
  })

  it("keeps the listing, its provenance and the account it was taken under", async () => {
    await putConnectionInventory({
      id: "deployment:openai-main",
      deploymentRef: "openai-main",
      providerRef: "openai",
      status: "healthy",
      checkedAt: 10,
      availableUpstreamIds: ["gpt-test"],
      accountRef: "fnv-abc",
      models: [{ id: "gpt-test", name: "GPT Test", contextLength: 8_000 }],
      source: "remote-discovered",
      freshness: "fresh",
      expiresAt: 3_610,
    })
    expect(await getConnectionInventory("openai-main")).toMatchObject({
      accountRef: "fnv-abc",
      models: [{ id: "gpt-test", contextLength: 8_000 }],
      source: "remote-discovered",
      freshness: "fresh",
      expiresAt: 3_610,
    })
  })
})

describe("operation snapshots", () => {
  const cell = (operationId: "models.list" | "embeddings.create") => ({
    operationId,
    support: "native" as const,
    availability: "ready" as const,
  })

  it("keys a snapshot by deployment, account and operation, never by provider alone", async () => {
    expect(
      operationSnapshotId({ deploymentRef: "d", accountRef: "a", operationId: "models.list" })
    ).toBe("d#a#models.list")
    await putOperationSnapshots({
      providerId: "openai",
      deploymentRef: "openai-main",
      accountRef: "acct-1",
      cells: [cell("models.list")],
      computedAt: 5,
    })
    await putOperationSnapshots({
      providerId: "openai",
      deploymentRef: "openai-main",
      accountRef: "acct-2",
      cells: [cell("models.list"), cell("embeddings.create")],
      computedAt: 6,
    })
    expect(
      await getOperationSnapshot({
        deploymentRef: "openai-main",
        accountRef: "acct-1",
        operationId: "models.list",
      })
    ).toMatchObject({ providerId: "openai", computedAt: 5 })
    expect(
      (await listOperationSnapshots({ providerId: "openai" })).map((row) => row.id).sort()
    ).toEqual([
      "openai-main#acct-1#models.list",
      "openai-main#acct-2#embeddings.create",
      "openai-main#acct-2#models.list",
    ])
  })

  it("replaces one account's cells wholesale and leaves the other account alone", async () => {
    await putOperationSnapshots({
      providerId: "openai",
      deploymentRef: "openai-main",
      accountRef: "acct-1",
      cells: [cell("models.list"), cell("embeddings.create")],
      computedAt: 1,
    })
    await putOperationSnapshots({
      providerId: "openai",
      deploymentRef: "openai-main",
      accountRef: "acct-2",
      cells: [cell("models.list")],
      computedAt: 1,
    })
    await putOperationSnapshots({
      providerId: "openai",
      deploymentRef: "openai-main",
      accountRef: "acct-1",
      cells: [cell("models.list")],
      computedAt: 2,
    })
    const rows = await listOperationSnapshots({
      providerId: "openai",
      deploymentRef: "openai-main",
    })
    expect(rows.map((row) => row.id).sort()).toEqual([
      "openai-main#acct-1#models.list",
      "openai-main#acct-2#models.list",
    ])
    expect(
      await getOperationSnapshot({
        deploymentRef: "openai-main",
        accountRef: "acct-1",
        operationId: "models.list",
      })
    ).toMatchObject({ computedAt: 2 })
  })
})
