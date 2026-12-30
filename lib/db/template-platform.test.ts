import { createTemplateDefinition } from "@/lib/templates/contracts"
import { DexieTemplateRepository, type TemplateInstanceRecord } from "./template-platform"
import { getDb } from "./schema"
import { createDbTestFixture } from "./test-fixture"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
})
afterAll(dbFixture.dispose)

async function makeDraft(id = "skill.summary") {
  return createTemplateDefinition({
    id,
    domain: "skill",
    status: "draft",
    revision: 1,
    metadata: { name: "Summary" },
    payload: { content: "Summarize {{topic}}" },
    inputs: [],
    dependencies: [],
    capabilities: [],
    compatibility: { platforms: ["desktop", "web", "mobile"] },
    provenance: { source: "user" },
  })
}

describe("DexieTemplateRepository", () => {
  it("retires historical plugin templates by their saved owner after their definitions disappear", async () => {
    const repository = new DexieTemplateRepository()
    const table = getDb().templateInstances
    const draft = await makeDraft()
    const row = (id: string, definitionId: string, pluginId: string): TemplateInstanceRecord => ({
      id,
      idempotencyKey: id,
      bindingFingerprint: id,
      source: {
        definitionId,
        version: null,
        revision: 1,
        status: "draft",
        contentHash: draft.contentHash,
        snapshot: { ...draft, id: definitionId, provenance: { source: "plugin", pluginId } },
      },
      resources: [],
      baseline: null,
      createdAt: 1,
      updatedAt: 1,
    })
    const imported = row("imported", "skill.review", "reviews")
    imported.source.snapshot.provenance.source = "marketplace"
    await table.bulkPut([
      imported,
      row("dynamic", "reviews:dynamic", "reviews"),
      row("dynamic-collision", "reviews:dynamic", "other"),
      row("packaged", "skill.review", "reviews"),
      row("unlisted", "retired.v1", "reviews"),
      row("collision", "skill.review", "other"),
      { ...row("detached", "reviews:detached", "reviews"), detachedAt: 2 },
      ...Array.from({ length: 256 }, (_, i) =>
        row(`other-${i}`, `reviews-other:${i}`, "reviews-other")
      ),
    ])
    const read = new Set<string>()
    const observe = (value: TemplateInstanceRecord) => {
      read.add(value.id)
      return value
    }
    table.hook("reading", observe)
    const where = jest.spyOn(table, "where")
    try {
      expect(await repository.markPluginInstancesUnavailable("reviews", 7)).toBe(3)
      expect(await repository.markPluginInstancesUnavailable("reviews", 9)).toBe(0)
      expect(where).toHaveBeenCalledWith(
        "[source.snapshot.provenance.source+source.snapshot.provenance.pluginId]"
      )
      expect([...read].some((id) => id.startsWith("other-"))).toBe(false)
    } finally {
      where.mockRestore()
      table.hook("reading").unsubscribe(observe)
    }
    expect(await table.get("dynamic")).toMatchObject({ sourceUnavailableAt: 7, updatedAt: 7 })
    expect(await table.get("packaged")).toMatchObject({ sourceUnavailableAt: 7, updatedAt: 7 })
    expect(await table.get("unlisted")).toMatchObject({ sourceUnavailableAt: 7, updatedAt: 7 })
    expect(await table.get("imported")).toEqual(imported)
    expect((await table.get("collision"))?.sourceUnavailableAt).toBeUndefined()
    expect((await table.get("dynamic-collision"))?.sourceUnavailableAt).toBeUndefined()
    expect((await table.get("detached"))?.sourceUnavailableAt).toBeUndefined()
    expect(await table.where("updatedAt").equals(1).count()).toBe(260)

    const late = row("late", "skill.review", "reviews")
    const fresh = row("fresh", "skill.review", "reviews")
    await table.bulkPut([late, fresh])
    const beforeRebind = { ...late, source: { ...late.source, revision: 0 } }
    expect(await repository.markPluginInstancesUnavailable("reviews", 12, beforeRebind)).toBe(0)
    expect(await repository.markPluginInstancesUnavailable("other", 12, late)).toBe(0)
    expect(await repository.markPluginInstancesUnavailable("reviews", 12, late)).toBe(1)
    expect(await table.get("late")).toMatchObject({ sourceUnavailableAt: 12, updatedAt: 12 })
    expect(await table.get("fresh")).toEqual(fresh)
    const updated = { ...late, updatedAt: 14, baseline: "committed" }
    await repository.putInstance(updated, late)
    expect(await table.get("late")).toEqual({ ...updated, sourceUnavailableAt: 12 })
    await repository.putInstance({ ...fresh, detachedAt: 14 })
    await expect(repository.putInstance({ ...fresh, updatedAt: 15 }, fresh)).rejects.toThrow(
      /changed|detached/i
    )
    expect((await table.get("fresh"))?.detachedAt).toBe(14)
  })

  it("persists optimistic drafts in the account database", async () => {
    const repository = new DexieTemplateRepository()
    const first = await makeDraft()
    expect(await repository.saveDraft(first, 0)).toMatchObject({ saved: true })
    expect(await repository.saveDraft({ ...first, revision: 2 }, 0)).toMatchObject({
      saved: false,
      current: expect.objectContaining({ revision: 1 }),
    })
    expect(await repository.getDraft(first.id)).toMatchObject({
      id: first.id,
      revision: 1,
    })
  })

  it("keeps release rows immutable", async () => {
    const repository = new DexieTemplateRepository()
    const draft = await makeDraft()
    const release = await createTemplateDefinition({
      ...draft,
      status: "published",
      version: "1.0.0",
      revision: 1,
      contentHash: undefined,
    })
    await repository.putRelease(release)
    await expect(repository.putRelease(release)).rejects.toThrow(/immutable/i)
    expect(await repository.getRelease(release.id, "1.0.0")).toMatchObject({
      status: "published",
      version: "1.0.0",
    })
  })

  it("atomically reconciles package and release publisher trust", async () => {
    const repository = new DexieTemplateRepository()
    const draft = await makeDraft("skill.marketplace")
    const release = await createTemplateDefinition({
      ...draft,
      status: "published",
      version: "1.0.0",
      revision: 1,
      provenance: {
        source: "marketplace",
        packageId: "com.example.marketplace",
        trust: "verified-publisher",
      },
      contentHash: undefined,
    })
    await repository.importPackage(
      {
        key: "com.example.marketplace@1.0.0",
        manifest: {
          schemaVersion: 1,
          apiVersion: "cognia.ai/templates/v1",
          id: "com.example.marketplace",
          version: "1.0.0",
          name: "Marketplace",
          entrypoints: ["skill.marketplace@1.0.0"],
          definitions: [
            {
              id: release.id,
              version: release.version!,
              path: "definitions/skill.marketplace@1.0.0.json",
              sha256: release.contentHash,
            },
          ],
          assets: [],
        },
        fingerprint: "package-fingerprint",
        trust: "verified-publisher",
        importedAt: 1,
        source: "marketplace",
      },
      [release]
    )

    await repository.reconcilePackageTrust("com.example.marketplace@1.0.0", "signed-unknown")

    expect((await repository.listPackages())[0].trust).toBe("signed-unknown")
    expect((await repository.getRelease(release.id, release.version!))?.provenance.trust).toBe(
      "signed-unknown"
    )
  })

  it("tombstones the draft's storage key when a draft is deleted", async () => {
    const repository = new DexieTemplateRepository()
    const draft = await makeDraft("skill.doomed")
    await repository.saveDraft(draft, 0)

    await repository.deleteDraft(draft.id)

    expect(await repository.getDraft(draft.id)).toBeUndefined()
    const tombstones = await getDb()
      .syncTombstones.where("table")
      .equals("templateDefinitions")
      .toArray()
    expect(tombstones).toEqual([
      expect.objectContaining({
        table: "templateDefinitions",
        id: "draft:skill.doomed",
        deletedAt: expect.any(Number),
      }),
    ])
  })

  it("restores the remaining package release without sending a deletion to paired clients", async () => {
    const repository = new DexieTemplateRepository()
    const draft = await makeDraft("shared")
    const definition = await createTemplateDefinition({
      ...draft,
      status: "published",
      version: "1.0.0",
      revision: 1,
      provenance: { source: "plugin", packageId: "first", pluginId: "author" },
      contentHash: undefined,
    })
    for (const id of ["first", "second"]) {
      const pluginId = id === "first" ? "author" : "peer"
      await repository.importPackage(
        {
          key: id + "@1.0.0",
          source: "plugin",
          pluginId,
          fingerprint: id,
          trust: "unsigned",
          importedAt: id === "first" ? 1 : 2,
          manifest: {
            schemaVersion: 1,
            apiVersion: "cognia.ai/templates/v1",
            id,
            version: "1.0.0",
            name: id,
            entrypoints: [definition.id],
            definitions: [
              {
                id: definition.id,
                version: "1.0.0",
                path: "definitions/shared.json",
                sha256: definition.contentHash,
              },
            ],
            assets: [],
          },
        },
        [{ ...definition, provenance: { source: "plugin", packageId: id, pluginId } }]
      )
    }

    expect(await repository.removePackage("second@1.0.0", 10)).toEqual({
      definitions: 0,
      instances: 0,
    })
    expect(await repository.getRelease(definition.id, "1.0.0")).toMatchObject({
      provenance: definition.provenance,
    })
    const deletions = () =>
      getDb().syncTombstones.where("table").equals("templateDefinitions").count()
    expect(await deletions()).toBe(0)
    expect(await repository.removePackage("first@1.0.0", 12)).toEqual({
      definitions: 1,
      instances: 0,
    })
    expect(await deletions()).toBe(1)
  })

  it("tombstones the package key and every release it actually removed", async () => {
    const repository = new DexieTemplateRepository()
    const draft = await makeDraft("skill.packaged")
    const release = await createTemplateDefinition({
      ...draft,
      status: "published",
      version: "2.0.0",
      revision: 1,
      provenance: { source: "marketplace", packageId: "com.example.packaged" },
      contentHash: undefined,
    })
    await repository.importPackage(
      {
        key: "com.example.packaged@2.0.0",
        manifest: {
          schemaVersion: 1,
          apiVersion: "cognia.ai/templates/v1",
          id: "com.example.packaged",
          version: "2.0.0",
          name: "Packaged",
          entrypoints: ["skill.packaged@2.0.0"],
          definitions: [
            {
              id: release.id,
              version: release.version!,
              path: "definitions/skill.packaged@2.0.0.json",
              sha256: release.contentHash,
            },
            // Listed in the manifest but never stored: removePackage skips it,
            // so no tombstone may be written for it either.
            {
              id: "skill.missing",
              version: "2.0.0",
              path: "definitions/skill.missing@2.0.0.json",
              sha256: release.contentHash,
            },
          ],
          assets: [],
        },
        fingerprint: "packaged-fingerprint",
        trust: "verified-publisher",
        importedAt: 1,
        source: "marketplace",
      },
      [release]
    )

    const imported: TemplateInstanceRecord = {
      id: "installed",
      idempotencyKey: "operation",
      bindingFingerprint: "binding",
      source: {
        definitionId: release.id,
        version: release.version,
        revision: release.revision,
        status: release.status,
        contentHash: release.contentHash,
        snapshot: release,
      },
      baseline: null,
      resources: [],
      createdAt: 1,
      updatedAt: 1,
    }
    const peer = {
      ...imported,
      id: "plugin",
      source: {
        ...imported.source,
        snapshot: { ...release, provenance: { source: "plugin" as const, pluginId: "local" } },
      },
    }
    const detached = { ...imported, id: "detached", detachedAt: 1 }
    const alreadyScoped = { ...imported, id: "scoped", projectId: "personal" }
    await getDb().templateInstances.bulkAdd([imported, peer, detached, alreadyScoped])
    expect(await repository.removePackage("com.example.packaged@2.0.0", 12)).toEqual({
      definitions: 1,
      instances: 2,
    })
    expect(await repository.getInstance(peer.id)).toEqual(peer)
    expect(await repository.getInstance(detached.id)).toEqual(detached)
    expect(await repository.getInstance(imported.id)).toEqual({
      ...imported,
      sourceUnavailableAt: 12,
      updatedAt: 12,
    })
    expect(await repository.backfillInstanceWorkspaces("default")).toBe(3)
    expect(await repository.backfillInstanceWorkspaces("second")).toBe(0)
    expect(await repository.getInstance(alreadyScoped.id)).toEqual({
      ...alreadyScoped,
      sourceUnavailableAt: 12,
      updatedAt: 12,
    })
    await repository.putInstance({ ...peer, updatedAt: 20 }, peer)
    expect(await repository.getInstance(peer.id)).toMatchObject({
      updatedAt: 20,
      projectId: "default",
    })

    const db = getDb()
    expect(await db.templatePackages.get("com.example.packaged@2.0.0")).toBeUndefined()
    const packageTombstones = await db.syncTombstones
      .where("table")
      .equals("templatePackages")
      .toArray()
    expect(packageTombstones.map((row) => row.id)).toEqual(["com.example.packaged@2.0.0"])
    const definitionTombstones = await db.syncTombstones
      .where("table")
      .equals("templateDefinitions")
      .toArray()
    expect(definitionTombstones.map((row) => row.id)).toEqual(["release:skill.packaged@2.0.0"])
  })

  it("opens all five template platform stores with their query indexes", async () => {
    const db = getDb()
    await db.open()

    expect(db.verno).toBeGreaterThanOrEqual(132)
    expect(db.templateDefinitions.schema.indexes.map((index) => index.name)).toEqual(
      expect.arrayContaining(["id", "domain", "status", "updatedAt", "[id+status]"])
    )
    expect(db.templatePackages.schema.indexes.map((index) => index.name)).toEqual(
      expect.arrayContaining(["id", "version", "trust", "importedAt"])
    )
    expect(db.templateInstances.schema.indexes.map((index) => index.name)).toEqual(
      expect.arrayContaining(["source.definitionId", "updatedAt"])
    )
    expect(db.templateDeviceBindings.schema.indexes.map((index) => index.name)).toEqual(
      expect.arrayContaining(["definitionId", "[definitionId+slotId]", "updatedAt"])
    )
    expect(db.templateMigrationJournal.schema.indexes.map((index) => index.name)).toEqual(
      expect.arrayContaining(["domain", "status", "updatedAt"])
    )
  })
})
