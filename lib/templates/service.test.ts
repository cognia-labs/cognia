import JSZip from "jszip"
import { generateKeyPairSync, sign } from "node:crypto"

import { APP_VERSION } from "@/lib/app-version"
import { TemplateCatalog } from "./catalog"
import {
  createTemplateDefinition,
  verifyTemplateDefinitionHash,
  TEMPLATE_API_VERSION,
  type TemplateDefinitionEnvelope,
} from "./contracts"
import {
  exportTemplatePackage,
  templatePackageSignaturePayload,
  type TemplatePackageManifest,
} from "./package"
import { InMemoryTemplateRepository } from "./repository"
import { TemplateService, type TemplateDomainAdapter } from "./service"

const skillAdapter: TemplateDomainAdapter = {
  domain: "skill",
  project: async (resource) => resource as never,
  validate: () => [],
  preflight: async ({ definition }) => ({
    definitionId: definition.id,
    definitionHash: definition.contentHash,
    status: "ready",
    bindings: [],
    issues: [],
    operations: [{ id: "create", kind: "create", domain: "skill", summary: "Create skill" }],
    requiresConfirmation: false,
  }),
  instantiate: async ({ definition }) => ({
    resources: [{ domain: "skill", id: `created:${definition.id}` }],
    rollbackToken: null,
  }),
  snapshot: async () => ({ content: "snapshot" }),
  diff: () => ({ changes: [], conflicts: [] }),
  update: async () => ({ resources: [] }),
}

const plainSkill = {
  id: "skill.plain",
  domain: "skill" as const,
  metadata: { name: "Plain" },
  payload: { content: "plain" },
  inputs: [],
  dependencies: [],
  capabilities: [],
  compatibility: { platforms: ["desktop" as const] },
}

function makeService(options?: { isPublisherTrusted?: (publicKey: string) => Promise<boolean> }) {
  const repository = new InMemoryTemplateRepository()
  const catalog = new TemplateCatalog()
  const service = new TemplateService({
    repository,
    catalog,
    adapters: [skillAdapter],
    now: () => 1_000,
    id: () => "generated",
    isPublisherTrusted: options?.isPublisherTrusted,
  })
  return { repository, catalog, service }
}

async function createSignedPackage(): Promise<{ bytes: Uint8Array; publicKey: string }> {
  const definition = await createTemplateDefinition({
    id: "skill.marketplace",
    domain: "skill",
    status: "published",
    revision: 1,
    version: "1.0.0",
    metadata: { name: "Marketplace skill" },
    payload: { content: "signed" },
    inputs: [],
    dependencies: [],
    capabilities: [],
    compatibility: { platforms: ["desktop", "web", "mobile"] },
    provenance: { source: "user", trust: "unsigned" },
  })
  const packaged = await exportTemplatePackage({
    id: "com.example.marketplace",
    version: "1.0.0",
    name: "Marketplace package",
    entrypoints: [definition.id],
    definitions: [definition],
  })
  const zip = await JSZip.loadAsync(packaged.bytes)
  const manifest = JSON.parse(
    await zip.file("manifest.json")!.async("string")
  ) as TemplatePackageManifest
  const { publicKey, privateKey } = generateKeyPairSync("ed25519")
  const encodedPublicKey = publicKey
    .export({ type: "spki", format: "der" })
    .subarray(-32)
    .toString("base64")
  manifest.signature = {
    algorithm: "ed25519",
    publisher: "example",
    publicKey: encodedPublicKey,
    signature: sign(null, templatePackageSignaturePayload(manifest), privateKey).toString("base64"),
  }
  zip.file("manifest.json", JSON.stringify(manifest))
  return { bytes: await zip.generateAsync({ type: "uint8array" }), publicKey: encodedPublicKey }
}

describe("plugin template retirement", () => {
  async function prepare() {
    const repository = new InMemoryTemplateRepository()
    const catalog = new TemplateCatalog()
    const instantiate = jest.fn(skillAdapter.instantiate)
    const update = jest.fn(skillAdapter.update)
    const snapshot = jest.fn(skillAdapter.snapshot)
    const rollback = jest.fn(async () => {})
    const service = new TemplateService({
      repository,
      catalog,
      adapters: [{ ...skillAdapter, instantiate, update, snapshot, rollback }],
      now: () => 1_000,
    })
    const definition = await createTemplateDefinition({
      id: "review:summary",
      domain: "skill",
      status: "published",
      revision: 1,
      version: "1.0.0",
      metadata: { name: "Review" },
      payload: { content: "Review this draft" },
      inputs: [],
      dependencies: [],
      capabilities: [],
      compatibility: { platforms: ["desktop"] },
      provenance: { source: "plugin", pluginId: "review" },
    })
    const successor = await createTemplateDefinition({
      ...definition,
      contentHash: undefined,
      version: "2.0.0",
      payload: { content: "More detailed review" },
    })
    catalog.replaceSource("plugin:review", [definition])
    const plan = await service.preflight({
      definitionId: definition.id,
      version: definition.version!,
      platform: "desktop",
      bindings: {},
    })
    const retire = () => service.tombstoneCatalogSource("plugin:review")
    const create = () => service.instantiate({ plan, confirmed: true })
    const saved = async () => (await repository.listInstances())[0]
    return {
      catalog,
      repository,
      definition,
      successor,
      service,
      instantiate,
      update,
      snapshot,
      rollback,
      retire,
      create,
      saved,
    }
  }

  it.each(["retire", "replace", "remove", "edit"] as const)(
    "refuses a stale preflight before creating resources (%s)",
    async (change) => {
      const { catalog, definition, instantiate, create, retire, repository } = await prepare()
      if (change === "retire") await retire()
      else {
        catalog.removeSource("plugin:review")
        if (change === "replace") {
          const other = {
            ...definition,
            provenance: { ...definition.provenance, pluginId: "other" },
          }
          catalog.replaceSource("plugin:other", [other])
        } else if (change === "edit") {
          const edited = await createTemplateDefinition({
            ...definition,
            payload: { content: "Changed after planning" },
            contentHash: undefined,
          })
          catalog.replaceSource("plugin:review", [edited])
        }
      }
      await expect(create()).rejects.toThrow(/source.*unavailable|source.*changed/i)
      expect(instantiate).not.toHaveBeenCalled()
      expect(await repository.listInstances()).toEqual([])
    }
  )

  it("preserves a completed result and its unavailable status when a request is repeated", async () => {
    const { instantiate, retire, create, saved } = await prepare()
    const result = await create()
    await retire()
    expect((await create()).resources).toEqual(result.resources)
    expect(instantiate).toHaveBeenCalledTimes(1)
    expect((await saved()).sourceUnavailableAt).toBe(1_000)
  })

  it("retains the resources but marks a new instance when its owner retires during creation", async () => {
    const { create, snapshot, retire, saved } = await prepare()
    snapshot.mockImplementationOnce(async () => {
      await retire()
      return { content: "already created" }
    })
    const result = await create()
    expect(await saved()).toMatchObject({
      sourceUnavailableAt: 1_000,
      resources: result.resources,
      baseline: { content: "already created" },
    })
  })

  it.each(["before planning", "after planning", "before dispatch"] as const)(
    "stops an uncommitted update if the source retires %s",
    async (when) => {
      const { service, successor, repository, create, saved, update, retire, snapshot } =
        await prepare()
      await create()
      await repository.putRelease(successor)
      const before = await saved()
      if (when === "before planning") await retire()
      const pending = service.planUpdate(before.id, successor.version!)
      if (when === "before planning") await expect(pending).rejects.toThrow(/unavailable/i)
      else {
        const plan = await pending
        if (when === "after planning") await retire()
        else {
          snapshot.mockImplementationOnce(async () => {
            await retire()
            return { content: "local" }
          })
        }
        await expect(service.applyUpdate(plan, { confirmed: true })).rejects.toThrow(/unavailable/i)
      }
      expect(update).not.toHaveBeenCalled()
      expect(await saved()).toEqual({ ...before, sourceUnavailableAt: 1_000 })
    }
  )

  it("requires explicit rebind to switch the source plugin even when the id is unchanged", async () => {
    const { repository, service, successor, create, saved, update } = await prepare()
    await create()
    const before = await saved()
    const other = { ...successor, provenance: { ...successor.provenance, pluginId: "other" } }
    await repository.putRelease(other)
    await expect(service.planUpdate(before.id, other.version!)).rejects.toThrow(/source|rebind/i)
    expect(update).not.toHaveBeenCalled()
    expect(await saved()).toEqual(before)
    const rebound = await service.rebindSource(before.id, other.id, other.version!)
    expect(rebound.source.snapshot.provenance.pluginId).toBe("other")
  })

  it("rejects a previously valid update after an explicit rebind to an equal-content release", async () => {
    const { repository, service, definition, successor, create, saved, update } = await prepare()
    await create()
    await repository.putRelease(successor)
    const before = await saved()
    const plan = await service.planUpdate(before.id, successor.version!)
    const other = { ...definition, provenance: { ...definition.provenance, pluginId: "other" } }
    await repository.putRelease(other)
    const rebound = await service.rebindSource(before.id, other.id, other.version!)
    await expect(service.applyUpdate(plan, { confirmed: true })).rejects.toThrow(/source/i)
    expect(update).not.toHaveBeenCalled()
    expect(await saved()).toEqual(rebound)
  })

  it.each(["detach", "rebind"] as const)(
    "honors a %s while the adapter reads the local baseline",
    async (action) => {
      const { repository, service, definition, successor, create, saved, update, snapshot } =
        await prepare()
      await create()
      await repository.putRelease(successor)
      const before = await saved()
      const plan = await service.planUpdate(before.id, successor.version!)
      const other = { ...definition, provenance: { ...definition.provenance, pluginId: "other" } }
      await repository.putRelease(other)
      snapshot.mockImplementationOnce(async () => {
        if (action === "rebind") await service.rebindSource(before.id, other.id, other.version!)
        else await service.detachInstance(before.id)
        return { content: "local" }
      })
      await expect(service.applyUpdate(plan, { confirmed: true })).rejects.toThrow(
        /source|unavailable/i
      )
      expect(update).not.toHaveBeenCalled()
      const current = await saved()
      if (action === "rebind") expect(current.source.snapshot.provenance.pluginId).toBe("other")
      else expect(current.detachedAt).toBe(1_000)
    }
  )

  it.each(["snapshot", "update"] as const)(
    "preserves a newly bound plugin while a user release waits for %s",
    async (phase) => {
      const { service, repository, create, saved, definition, successor, update, snapshot } =
        await prepare()
      await create()
      const user = { ...definition, provenance: { source: "user" as const } }
      await repository.putRelease(user)
      await repository.putRelease({ ...successor, provenance: user.provenance })
      const instance = await service.rebindSource((await saved()).id, user.id, user.version!)
      const plan = await service.planUpdate(instance.id, successor.version!)
      const plugin = await createTemplateDefinition({
        ...successor,
        version: "3.0.0",
        contentHash: undefined,
        provenance: { source: "plugin", pluginId: "other" },
      })
      await repository.putRelease(plugin)
      const changeOwner = async () => {
        await service.rebindSource(instance.id, plugin.id, plugin.version!)
        await service.tombstoneCatalogSource("plugin:other")
      }
      if (phase === "snapshot") {
        snapshot.mockImplementationOnce(async () => {
          await changeOwner()
          return { content: "local" }
        })
      } else {
        update.mockImplementationOnce(async () => {
          await changeOwner()
          return { resources: [] }
        })
      }
      await expect(service.applyUpdate(plan, { confirmed: true })).rejects.toThrow(
        /unavailable|changed/i
      )
      expect(update).toHaveBeenCalledTimes(phase === "snapshot" ? 0 : 1)
      expect(await saved()).toMatchObject({
        source: { snapshot: plugin },
        sourceUnavailableAt: 1_000,
      })
    }
  )

  it("preserves a concurrent workspace assignment when the plugin update commits", async () => {
    const { service, repository, create, saved, successor, update } = await prepare()
    await create()
    await repository.putRelease(successor)
    const plan = await service.planUpdate((await saved()).id, successor.version!)
    update.mockImplementationOnce(async () => {
      expect(await service.backfillInstanceWorkspaces("home")).toBe(1)
      return { resources: [] }
    })
    await service.applyUpdate(plan, { confirmed: true })
    expect(await saved()).toMatchObject({ projectId: "home", source: { snapshot: successor } })
  })

  it("assigns a workspace without overwriting a retirement committed by another writer", async () => {
    const { service, repository, create, saved, retire } = await prepare()
    await create()
    const backfill = service.backfillInstanceWorkspaces("home")
    const retiring = retire()
    expect(await backfill).toBe(1)
    await retiring
    const [instance] = await repository.listInstances()
    expect(instance).toMatchObject({ projectId: "home", sourceUnavailableAt: 1_000 })
    expect(await service.backfillInstanceWorkspaces("other")).toBe(0)
    expect((await saved()).projectId).toBe("home")
  })

  it("does not let a retiring registration remove the replacement installed during the write", async () => {
    const { catalog, repository, definition, retire } = await prepare()
    const register = jest.spyOn(repository, "markPluginInstancesUnavailable")
    register.mockImplementationOnce(async () => {
      catalog.replaceSource("plugin:review", [definition])
      return 0
    })
    await retire()
    expect(catalog.get(definition.id, definition.version)).toEqual(definition)
  })

  it.each(["create", "update"] as const)(
    "marks a late %s without retiring a newer registration",
    async (operation) => {
      const { repository, service, saved, retire, create, successor } = await prepare()
      await repository.putRelease(successor)
      let commit = create
      if (operation === "update") {
        await create()
        const plan = await service.planUpdate((await saved()).id, successor.version!)
        commit = () => service.applyUpdate(plan, { confirmed: true })
      }
      const save = repository.putInstance.bind(repository)
      jest.spyOn(repository, "putInstance").mockImplementationOnce(async (instance, expected) => {
        await retire()
        await save(instance, expected)
        await save({ ...instance, id: "fresh", idempotencyKey: "fresh" })
      })
      await commit()
      expect((await saved()).sourceUnavailableAt).toBe(1_000)
      expect((await repository.getInstance("fresh"))?.sourceUnavailableAt).toBeUndefined()
    }
  )

  it.each(["detach", "rebind"] as const)(
    "preserves a %s made while the adapter commits an update",
    async (action) => {
      const { repository, service, definition, successor, create, saved, update, retire } =
        await prepare()
      await create()
      await repository.putRelease(successor)
      const before = await saved()
      const plan = await service.planUpdate(before.id, successor.version!)
      const other = { ...definition, provenance: { ...definition.provenance, pluginId: "other" } }
      await repository.putRelease(other)
      update.mockImplementationOnce(async () => {
        await retire()
        if (action === "rebind") await service.rebindSource(before.id, other.id, other.version!)
        else await service.detachInstance(before.id)
        return { resources: [] }
      })
      await expect(service.applyUpdate(plan, { confirmed: true })).rejects.toThrow(
        /changed|detached/i
      )
      const current = await saved()
      if (action === "rebind") {
        expect(current.source.snapshot).toEqual(other)
        expect(current.sourceUnavailableAt).toBeUndefined()
      } else {
        expect(current.detachedAt).toBe(1_000)
        expect(current.source.snapshot).toEqual(definition)
      }
    }
  )

  it("respects a same-owner rebind after a late write commits", async () => {
    const { repository, service, saved, retire, create, successor } = await prepare()
    await repository.putRelease(successor)
    const save = repository.putInstance.bind(repository)
    jest.spyOn(repository, "putInstance").mockImplementationOnce(async (instance) => {
      await retire()
      await save(instance)
      await service.rebindSource(instance.id, successor.id, successor.version!)
    })
    await create()
    expect((await saved()).source.snapshot).toEqual(successor)
    expect((await saved()).sourceUnavailableAt).toBeUndefined()
  })

  it.each(["detach", "rebind"] as const)(
    "keeps a workspace assigned during explicit %s",
    async (action) => {
      const { service, repository, create, saved, successor } = await prepare()
      await create()
      await repository.putRelease(successor)
      const id = (await saved()).id
      const operation =
        action === "detach"
          ? service.detachInstance(id)
          : service.rebindSource(id, successor.id, successor.version!)
      expect(await service.backfillInstanceWorkspaces("home")).toBe(1)
      const result = await operation
      expect(result.projectId).toBe("home")
      expect(await saved()).toEqual(result)
      if (action === "detach") expect(result.detachedAt).toBe(1_000)
      else expect(result.source.snapshot).toEqual(successor)
    }
  )

  it("settles unfinished retirement before planning an update to an installed release", async () => {
    const { repository, service, saved, retire, create, successor, update } = await prepare()
    await repository.putRelease(successor)
    const save = repository.putInstance.bind(repository)
    jest.spyOn(repository, "putInstance").mockImplementationOnce(async (instance) => {
      await retire()
      await save(instance)
      jest
        .spyOn(repository, "markPluginInstancesUnavailable")
        .mockRejectedValueOnce(new Error("write unavailable"))
    })
    await expect(create()).rejects.toThrow("write unavailable")
    await expect(service.planUpdate((await saved()).id, successor.version!)).rejects.toThrow(
      /source is unavailable/
    )
    expect((await saved()).sourceUnavailableAt).toBe(1_000)
    expect(update).not.toHaveBeenCalled()
  })

  it("never rolls back committed resources if marking a late write fails", async () => {
    const { repository, saved, retire, create, instantiate, rollback } = await prepare()
    const resources = [{ domain: "skill" as const, id: "created" }]
    instantiate.mockResolvedValueOnce({ resources, rollbackToken: { id: "created" } })
    const save = repository.putInstance.bind(repository)
    jest.spyOn(repository, "putInstance").mockImplementationOnce(async (instance) => {
      await retire()
      await save(instance)
      jest
        .spyOn(repository, "markPluginInstancesUnavailable")
        .mockRejectedValueOnce(new Error("mark failed"))
    })
    await expect(create()).rejects.toThrow("mark failed")
    expect((await saved()).resources).toEqual(resources)
    expect(rollback).not.toHaveBeenCalled()
    expect((await create()).resources).toEqual(resources)
    expect((await saved()).sourceUnavailableAt).toBe(1_000)
    expect(instantiate).toHaveBeenCalledTimes(1)
    expect(rollback).not.toHaveBeenCalled()
  })

  it.each(["active", "retiring"] as const)(
    "records a completed same-plugin update with the current owner status (%s)",
    async (state) => {
      const { repository, service, successor, create, saved, update, retire } = await prepare()
      await create()
      await repository.putRelease(successor)
      const plan = await service.planUpdate((await saved()).id, successor.version!)
      if (state === "retiring") {
        update.mockImplementationOnce(async () => {
          await retire()
          return { resources: [{ domain: "skill", id: "new" }] }
        })
      }
      await service.applyUpdate(plan, { confirmed: true })
      const instance = await saved()
      expect(instance.source.snapshot).toEqual(successor)
      expect(update).toHaveBeenCalledTimes(1)
      if (state === "retiring") {
        expect(instance.sourceUnavailableAt).toBe(1_000)
        expect(instance.resources).toEqual([{ domain: "skill", id: "new" }])
      } else expect(instance.sourceUnavailableAt).toBeUndefined()
    }
  )
})

describe("TemplateService lifecycle", () => {
  it("does not elevate a signed marketplace package without a trusted publisher key", async () => {
    const { bytes } = await createSignedPackage()
    const { repository, service } = makeService()

    await service.importPackage(bytes, { source: "marketplace", confirmed: true })

    expect((await repository.listPackages())[0].trust).toBe("signed-unknown")
    expect((await repository.getRelease("skill.marketplace", "1.0.0"))?.provenance.trust).toBe(
      "signed-unknown"
    )
  })

  it("uses the publisher ledger for verification and downgrades revoked keys without deletion", async () => {
    const { bytes, publicKey } = await createSignedPackage()
    let trusted = true
    const { repository, service } = makeService({
      isPublisherTrusted: async (candidate) => trusted && candidate === publicKey,
    })

    await service.importPackage(bytes, { source: "marketplace", confirmed: true })
    expect((await repository.listPackages())[0].trust).toBe("verified-publisher")

    trusted = false
    await service.hydrateCatalog()

    expect((await repository.listPackages())[0].trust).toBe("signed-unknown")
    expect((await repository.getRelease("skill.marketplace", "1.0.0"))?.provenance.trust).toBe(
      "signed-unknown"
    )
    expect(await repository.listDefinitions()).toHaveLength(1)
  })

  it("keeps both edits when an optimistic draft save conflicts", async () => {
    const { repository, catalog, service } = makeService()
    const original = await service.createDraft({
      id: "skill.summary",
      domain: "skill",
      metadata: { name: "Summary" },
      payload: { content: "v1" },
      inputs: [],
      dependencies: [],
      capabilities: [],
      compatibility: { platforms: ["desktop", "web", "mobile"] },
    })
    await service.saveDraft({ ...original, payload: { content: "remote" } }, original.revision)
    const conflict = await service.saveDraft(
      { ...original, payload: { content: "local" } },
      original.revision
    )

    expect(conflict.status).toBe("conflict")
    expect(conflict.id).toBe("skill.summary.conflict.generated")
    expect((await repository.getDraft("skill.summary"))?.payload).toEqual({ content: "remote" })
    expect((await repository.getDraft(conflict.id))?.payload).toEqual({ content: "local" })
    expect(catalog.query({ status: "conflict" })).toHaveLength(1)
  })

  it("publishes an immutable version and rejects overwrite", async () => {
    const { repository, service } = makeService()
    await service.createDraft({
      id: "skill.summary",
      domain: "skill",
      metadata: { name: "Summary" },
      payload: { content: "v1" },
      inputs: [],
      dependencies: [],
      capabilities: [],
      compatibility: { platforms: ["desktop", "web", "mobile"] },
    })
    const published = await service.publish("skill.summary", {
      expectedRevision: 1,
      confirmedBump: "minor",
    })

    expect(published.status).toBe("published")
    expect(published.version).toBe("0.1.0")
    await expect(
      repository.putRelease({ ...published, metadata: { name: "Overwrite" } })
    ).rejects.toThrow(/immutable/i)
  })

  it.each(["live", "unloaded", "manifest", "retired-definition"] as const)(
    "marks only saved instances whose plugin source retires (%s)",
    async (state) => {
      const { service, repository, catalog } = makeService()
      const definition = await createTemplateDefinition({
        id:
          state === "manifest" || state === "retired-definition"
            ? "library.review"
            : "review:summary",
        domain: "skill",
        status: "published",
        revision: 1,
        version: "1.0.0",
        metadata: { name: "Review" },
        payload: { content: "Review this draft" },
        inputs: [],
        dependencies: [],
        capabilities: [],
        compatibility: { platforms: ["desktop"] },
        provenance: { source: "plugin", pluginId: "review" },
      })
      catalog.replaceSource("plugin:review", [definition])
      const plan = await service.preflight({
        definitionId: definition.id,
        version: definition.version!,
        platform: "desktop",
        bindings: {},
      })
      await service.instantiate({ plan, confirmed: true })
      const [saved] = await repository.listInstances()
      const other = {
        ...saved,
        id: "other",
        source: {
          ...saved.source,
          snapshot: {
            ...definition,
            provenance: { source: "plugin" as const, pluginId: "another" },
          },
        },
      }
      await repository.putInstance(other)
      if (state === "retired-definition")
        catalog.replaceSource("plugin:review", [{ ...definition, id: "library.successor" }])
      else if (state !== "live") catalog.removeSource("plugin:review")
      expect((await repository.getInstance(saved.id))?.sourceUnavailableAt).toBeUndefined()
      const listAll = jest.spyOn(repository, "listInstances")
      const count = await service.tombstoneCatalogSource("plugin:review")
      expect(count).toBe(state === "live" || state === "retired-definition" ? 1 : 0)
      expect(await repository.getInstance(saved.id)).toEqual({
        ...saved,
        sourceUnavailableAt: 1_000,
      })
      expect(await repository.getInstance(other.id)).toEqual(other)
      expect(listAll).not.toHaveBeenCalled()
      if (state === "live") {
        expect(catalog.get(definition.id, definition.version)?.status).toBe("tombstone")
        catalog.replaceSource("plugin:review", [definition])
        expect(catalog.get(definition.id, definition.version)).toEqual(definition)
        expect(await service.tombstoneCatalogSource("plugin:review")).toBe(1)
        expect(catalog.query({ status: "tombstone" })).toHaveLength(1)
      }
    }
  )

  it("preflights before instantiation and records immutable provenance", async () => {
    const { repository, service } = makeService()
    const draft = await service.createDraft({
      id: "skill.summary",
      domain: "skill",
      metadata: { name: "Summary" },
      payload: { content: "v1" },
      inputs: [],
      dependencies: [],
      capabilities: [],
      compatibility: { platforms: ["desktop", "web", "mobile"] },
    })
    const plan = await service.preflight({
      definitionId: draft.id,
      platform: "desktop",
      bindings: {},
    })
    const result = await service.instantiate({ plan, confirmed: true })
    const repeated = await service.instantiate({ plan, confirmed: true })

    expect(result.resources).toEqual([{ domain: "skill", id: "created:skill.summary" }])
    expect(repeated.resources).toEqual(result.resources)
    expect(await repository.listInstances()).toHaveLength(1)
    const instance = (await repository.listInstances())[0]
    expect(instance.source.contentHash).toBe(draft.contentHash)
    expect(instance.source.status).toBe("draft")
    expect(instance.resources).toEqual(result.resources)
  })

  it("blocks templates outside the host SemVer compatibility range", async () => {
    const repository = new InMemoryTemplateRepository()
    const catalog = new TemplateCatalog()
    const service = new TemplateService({
      repository,
      catalog,
      adapters: [skillAdapter],
      hostVersion: "1.4.0",
    })
    const draft = await service.createDraft({
      id: "skill.future",
      domain: "skill",
      metadata: { name: "Future skill" },
      payload: { content: "future" },
      inputs: [],
      dependencies: [],
      capabilities: [],
      compatibility: { platforms: ["desktop"], minHostVersion: "2.0.0" },
    })

    const plan = await service.preflight({
      definitionId: draft.id,
      platform: "desktop",
      bindings: {},
    })

    expect(plan.status).toBe("blocked")
    expect(plan.issues).toEqual([
      expect.objectContaining({ code: "host-version.unsupported", severity: "blocker" }),
    ])
  })

  it.each([
    { hostVersion: "2.0.0-beta.1", minHostVersion: "2.0.0", status: "blocked" },
    { hostVersion: "2.0.0-beta.10", minHostVersion: "2.0.0-beta.9", status: "ready" },
    { hostVersion: "2.0.0", minHostVersion: "2.0.0", status: "ready" },
    { hostVersion: "2.0.0", maxHostVersion: "2.0.0-beta.1", status: "blocked" },
  ])(
    "orders host $hostVersion against $minHostVersion to $maxHostVersion as SemVer does",
    async ({ hostVersion, status, ...range }) => {
      const service = new TemplateService({
        repository: new InMemoryTemplateRepository(),
        catalog: new TemplateCatalog(),
        adapters: [skillAdapter],
        hostVersion,
      })
      const draft = await service.createDraft({
        ...plainSkill,
        compatibility: { platforms: ["desktop"], ...range },
      })
      const plan = await service.preflight({
        definitionId: draft.id,
        platform: "desktop",
        bindings: {},
      })
      expect(plan.status).toBe(status)
    }
  )

  it("checks a template against the version of this app", async () => {
    const { service } = makeService()
    const draft = await service.createDraft({
      ...plainSkill,
      compatibility: { platforms: ["desktop"], minHostVersion: "9999.0.0" },
    })
    const plan = await service.preflight({
      definitionId: draft.id,
      platform: "desktop",
      bindings: {},
    })
    expect(plan.issues[0]?.message).toContain(`current host is ${APP_VERSION}`)
  })

  it("publishes any step from the smallest the change needs, and nothing smaller", async () => {
    const { service } = makeService()
    const draft = await service.createDraft(plainSkill)
    expect(await service.getPublishSuggestion(draft.id)).toEqual({
      bump: "minor",
      reasons: [{ code: "initial-release" }],
      currentVersion: null,
      choices: [
        { bump: "minor", version: "0.1.0" },
        { bump: "major", version: "1.0.0" },
      ],
    })
    await expect(
      service.publish(draft.id, { expectedRevision: draft.revision, confirmedBump: "patch" })
    ).rejects.toThrow(/at least a minor version, not patch: initial-release/)
    const first = await service.publish(draft.id, {
      expectedRevision: draft.revision,
      confirmedBump: "major",
    })
    expect(first.version).toBe("1.0.0")

    const reworded = await service.saveDraft(
      { ...draft, payload: { content: "reworded" } },
      draft.revision
    )
    const suggestion = await service.getPublishSuggestion(draft.id)
    expect(suggestion).toMatchObject({ bump: "patch", currentVersion: "1.0.0" })
    expect(suggestion.choices.map(({ version }) => version)).toEqual(["1.0.1", "1.1.0", "2.0.0"])
    const second = await service.publish(draft.id, {
      expectedRevision: reworded.revision,
      confirmedBump: "minor",
    })
    expect(second.version).toBe("1.1.0")

    const breaking = await service.saveDraft(
      { ...reworded, inputs: [{ id: "topic", kind: "string", label: "Topic", required: true }] },
      reworded.revision
    )
    expect((await service.getPublishSuggestion(draft.id)).choices).toEqual([
      { bump: "major", version: "2.0.0" },
    ])
    for (const confirmedBump of ["patch", "minor", "huge" as "major"] as const) {
      await expect(
        service.publish(draft.id, { expectedRevision: breaking.revision, confirmedBump })
      ).rejects.toThrow(/at least a major version.*input-added-without-default \(topic\)/)
    }
  })

  it("exposes migration rollback through the service boundary", async () => {
    const rollbackMigration = jest.fn(async () => 3)
    const service = new TemplateService({
      repository: new InMemoryTemplateRepository(),
      catalog: new TemplateCatalog(),
      adapters: [skillAdapter],
      rollbackMigration,
    })

    await expect(service.rollbackMigration("skill")).resolves.toBe(3)
    expect(rollbackMigration).toHaveBeenCalledWith("skill")
  })

  it("deprecates releases without mutating their immutable content", async () => {
    const { repository, service } = makeService()
    await service.createDraft({
      id: "skill.summary",
      domain: "skill",
      metadata: { name: "Summary" },
      payload: { content: "v1" },
      inputs: [],
      dependencies: [],
      capabilities: [],
      compatibility: { platforms: ["desktop", "web", "mobile"] },
    })
    const published = await service.publish("skill.summary", {
      expectedRevision: 1,
      confirmedBump: "minor",
    })

    const deprecated = await service.deprecate("skill.summary", published.version!)

    expect(deprecated.status).toBe("deprecated")
    expect(deprecated.contentHash).toBe(published.contentHash)
    expect((await repository.getRelease("skill.summary", published.version!))?.status).toBe(
      "deprecated"
    )
  })

  it("blocks missing required dependencies and applies optional omit fallback", async () => {
    const { service } = makeService()
    await service.createDraft({
      id: "skill.dependencies",
      domain: "skill",
      metadata: { name: "Dependencies" },
      payload: { content: "x" },
      inputs: [],
      dependencies: [
        {
          id: "plugin.required",
          kind: "plugin",
          requirement: "required",
        },
        {
          id: "plugin.optional",
          kind: "plugin",
          requirement: "optional",
          fallback: "omit",
        },
      ],
      capabilities: [],
      compatibility: { platforms: ["desktop"] },
    })

    const plan = await service.preflight({
      definitionId: "skill.dependencies",
      platform: "desktop",
      bindings: {},
    })

    expect(plan.status).toBe("blocked")
    expect(plan.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "dependency.required-missing",
          severity: "blocker",
        }),
        expect.objectContaining({
          code: "dependency.optional-fallback",
          severity: "warning",
        }),
      ])
    )
  })

  it("plans a three-way update, resolves conflicts, and preserves detached instances", async () => {
    const repository = new InMemoryTemplateRepository()
    const catalog = new TemplateCatalog()
    const adapter: TemplateDomainAdapter = {
      ...skillAdapter,
      snapshot: async () => ({ content: "local edit" }),
      diff: () => ({
        changes: [],
        conflicts: [
          {
            path: "$.content",
            baseline: "v1",
            local: "local edit",
            next: "v2",
          },
        ],
      }),
    }
    const service = new TemplateService({
      repository,
      catalog,
      adapters: [adapter],
      now: () => 1_000,
      id: () => "generated",
    })
    const draft = await service.createDraft({
      id: "skill.summary",
      domain: "skill",
      metadata: { name: "Summary" },
      payload: { content: "v1" },
      inputs: [],
      dependencies: [],
      capabilities: [],
      compatibility: { platforms: ["desktop"] },
    })
    const first = await service.publish(draft.id, {
      expectedRevision: 1,
      confirmedBump: "minor",
    })
    const plan = await service.preflight({
      definitionId: first.id,
      version: first.version!,
      platform: "desktop",
      bindings: {},
    })
    await service.instantiate({ plan, confirmed: true })
    const instance = (await repository.listInstances())[0]
    const edited = await service.saveDraft({ ...draft, payload: { content: "v2" } }, draft.revision)
    const second = await service.publish(edited.id, {
      expectedRevision: edited.revision,
      confirmedBump: "patch",
    })

    const update = await service.planUpdate(instance.id, second.version!)

    // A conflict is answerable, not fatal: the plan proceeds, but every
    // conflicting path has to be resolved before the write is allowed.
    expect(update.status).toBe("needs-confirmation")
    expect(update.diff.conflicts).toHaveLength(1)
    const conflictPath = update.diff.conflicts[0]!.path
    await expect(service.applyUpdate(update, { confirmed: true })).rejects.toThrow(
      /unresolved conflicts/i
    )
    await expect(
      service.applyUpdate(update, {
        confirmed: true,
        resolutions: { [conflictPath]: "upstream" },
      })
    ).resolves.toBeDefined()

    const detached = await service.detachInstance(instance.id)
    expect(detached.detachedAt).toBe(1_000)
    await expect(service.planUpdate(instance.id, second.version!)).rejects.toThrow(/detached/i)
  })
})

describe("TemplateService package maintenance", () => {
  async function importedPackage(trusted = false) {
    const { bytes, publicKey } = await createSignedPackage()
    const { repository, catalog, service } = makeService({
      isPublisherTrusted: async (key) => trusted && key === publicKey,
    })
    const inspected = await service.importPackage(bytes, { source: "file", confirmed: true })
    return {
      repository,
      catalog,
      service,
      key: `${inspected.manifest.id}@${inspected.manifest.version}`,
    }
  }

  it("records the address a link import came from, and nothing when there is none", async () => {
    const { bytes } = await createSignedPackage()
    const { repository, service } = makeService()
    await service.importPackage(bytes, {
      source: "link",
      confirmed: true,
      sourceUrl: "https://share.example/share/view?c=abc",
    })
    const linked = await repository.getRelease("skill.marketplace", "1.0.0")
    expect(linked?.provenance).toMatchObject({
      source: "link",
      sourceUrl: "https://share.example/share/view?c=abc",
    })

    const plain = makeService()
    await plain.service.importPackage(bytes, { source: "file", confirmed: true })
    const filed = await plain.repository.getRelease("skill.marketplace", "1.0.0")
    expect(filed?.provenance.source).toBe("file")
    expect(filed?.provenance.sourceUrl).toBeUndefined()
  })

  it("stamps the IMPORTING plugin on a plugin import, leaving the content hash alone", async () => {
    const authored = await createTemplateDefinition({
      id: "skill.authored",
      domain: "skill",
      status: "published",
      revision: 1,
      version: "1.0.0",
      metadata: { name: "Authored skill" },
      payload: { content: "authored" },
      inputs: [],
      dependencies: [],
      capabilities: [],
      compatibility: { platforms: ["desktop", "web", "mobile"] },
      provenance: { source: "plugin", pluginId: "author.plugin", trust: "unsigned" },
    })
    const packaged = await exportTemplatePackage({
      id: "com.example.authored",
      version: "1.0.0",
      name: "Authored package",
      entrypoints: [authored.id],
      definitions: [authored],
    })

    const { repository, service } = makeService()
    await service.importPackage(packaged.bytes, {
      source: "plugin",
      confirmed: true,
      importedBy: { pluginId: "importer.plugin" },
    })

    const release = await repository.getRelease("skill.authored", "1.0.0")
    // The importer owns what it installed, so the library-write checks in
    // `lib/plugin/api/templates-api.ts` let it publish/deprecate/delete it.
    expect(release?.provenance).toMatchObject({ source: "plugin", pluginId: "importer.plugin" })
    expect((await repository.listPackages())[0].pluginId).toBe("importer.plugin")
    // Provenance is outside the hash, so the bytes still verify as shipped.
    expect(release?.contentHash).toBe(authored.contentHash)
    expect(await verifyTemplateDefinitionHash(release!)).toBe(true)

    // Any other source keeps the author's stamp, even if a caller passes one.
    const filed = makeService()
    await filed.service.importPackage(packaged.bytes, {
      source: "file",
      confirmed: true,
      importedBy: { pluginId: "importer.plugin" },
    })
    expect(
      (await filed.repository.getRelease("skill.authored", "1.0.0"))?.provenance.pluginId
    ).toBe("author.plugin")
    expect((await filed.repository.listPackages())[0].pluginId).toBeUndefined()
  })

  it("re-resolves publisher trust and confirms each release still hashes to its claim", async () => {
    const { service } = await importedPackage(true)

    const report = await service.verifyPackage("com.example.marketplace@1.0.0")

    expect(report.signed).toBe(true)
    expect(report.trust).toBe("verified-publisher")
    expect(report.definitions).toEqual([
      { id: "skill.marketplace", version: "1.0.0", state: "verified" },
    ])
  })

  it("reports a release the repository no longer holds rather than claiming it is fine", async () => {
    const { repository, service, key } = await importedPackage()
    await repository.removePackage(key)
    // The package row is gone with it, so re-import the manifest half only:
    // what matters is that a manifest identity with no release reads "missing".
    await repository.putPackage({
      key,
      manifest: {
        schemaVersion: 1,
        apiVersion: TEMPLATE_API_VERSION,
        id: "com.example.marketplace",
        version: "1.0.0",
        name: "Marketplace package",
        entrypoints: ["skill.marketplace"],
        definitions: [
          {
            path: "definitions/skill.marketplace.json",
            sha256: "0".repeat(64),
            id: "skill.marketplace",
            version: "1.0.0",
          },
        ],
        assets: [],
      },
      fingerprint: "fingerprint",
      trust: "unsigned",
      importedAt: 1,
      source: "file",
    })

    const report = await service.verifyPackage(key)

    expect(report.definitions).toEqual([
      { id: "skill.marketplace", version: "1.0.0", state: "missing" },
    ])
  })

  it("marks a package yanked and takes the mark off again", async () => {
    const { repository, service, key } = await importedPackage()

    // `yankedAt` has been on the record type since the table existed and
    // nothing ever wrote it.
    expect((await service.yankPackage(key, true)).yankedAt).toBe(1_000)
    expect((await repository.listPackages())[0].yankedAt).toBe(1_000)

    expect((await service.yankPackage(key, false)).yankedAt).toBeUndefined()
    expect((await repository.listPackages())[0].yankedAt).toBeUndefined()
  })

  it("removes a package and leaves its instances rebindable rather than mysterious", async () => {
    const { repository, service, key } = await importedPackage()
    const plan = await service.preflight({
      definitionId: "skill.marketplace",
      version: "1.0.0",
      platform: "desktop",
      bindings: {},
    })
    await service.instantiate({ plan, confirmed: true })

    const removed = await service.removePackage(key)

    expect(removed).toEqual({ definitions: 1, instances: 1 })
    expect(await repository.listPackages()).toEqual([])
    expect(await repository.getRelease("skill.marketplace", "1.0.0")).toBeUndefined()
    // Not destroyed, just orphaned, so the instance card can offer to rebind.
    expect((await repository.listInstances())[0].sourceUnavailableAt).toBe(1_000)
  })

  it.each(["first", "last"] as const)(
    "keeps a shared release and the surviving provenance when removing the %s importer",
    async (order) => {
      const { repository, service } = makeService()
      const { bytes } = await createSignedPackage()
      const a = await service.importPackage(bytes, {
        source: "link",
        sourceUrl: "https://example.test/first",
        confirmed: true,
      })
      const definition = a.definitions[0]
      const original = await repository.getRelease(definition.id, definition.version!)
      const b = await exportTemplatePackage({
        id: "com.example.peer",
        version: "1.0.0",
        name: "Peer",
        entrypoints: [definition.id],
        definitions: [definition],
      })
      await service.importPackage(b.bytes, {
        source: "plugin",
        importedBy: { pluginId: "peer" },
        confirmed: true,
      })
      const current = await repository.getRelease(definition.id, definition.version!)
      const first = "com.example.marketplace@1.0.0"
      const last = "com.example.peer@1.0.0"
      expect(current?.provenance.pluginId).toBe("peer")
      const removed = await service.removePackage(order === "first" ? first : last)
      expect(removed).toEqual({ definitions: 0, instances: 0 })
      expect(await repository.getRelease(definition.id, definition.version!)).toMatchObject({
        contentHash: definition.contentHash,
        provenance: order === "first" ? current!.provenance : original!.provenance,
      })
      expect(await service.removePackage(order === "first" ? last : first)).toEqual({
        definitions: 1,
        instances: 0,
      })
      expect(await repository.getRelease(definition.id, definition.version!)).toBeUndefined()
    }
  )

  it("retires only linked instances of the exact removed package release", async () => {
    const { repository, service, key } = await importedPackage()
    const plan = await service.preflight({
      definitionId: "skill.marketplace",
      version: "1.0.0",
      platform: "desktop",
      bindings: {},
    })
    await service.instantiate({ plan, confirmed: true })
    const [created] = await repository.listInstances()
    const makeRow = async (id: string, change: Partial<TemplateDefinitionEnvelope>) => {
      const snapshot = await createTemplateDefinition({
        ...created.source.snapshot,
        ...change,
        contentHash: undefined,
      })
      return {
        ...created,
        id,
        source: {
          ...created.source,
          version: snapshot.version,
          contentHash: snapshot.contentHash,
          snapshot,
        },
      }
    }
    const untouched = [
      { ...created, id: "detached", detachedAt: 2 },
      { ...created, id: "already retired", sourceUnavailableAt: 3 },
      await makeRow("another plugin", { provenance: { source: "plugin", pluginId: "another" } }),
      await makeRow("next version", { version: "2.0.0" }),
      await makeRow("other package", {
        provenance: { source: "marketplace", packageId: "another.package" },
      }),
    ]
    for (const row of untouched) await repository.putInstance(row)

    expect(await service.removePackage(key)).toEqual({ definitions: 1, instances: 1 })
    expect((await repository.getInstance(created.id))?.sourceUnavailableAt).toBe(1_000)
    for (const row of untouched) expect(await repository.getInstance(row.id)).toEqual(row)
  })

  it("rebuilds the package bytes without the signature it can no longer produce", async () => {
    const { service, key } = await importedPackage()

    const reexported = await service.reexportPackage(key)

    expect(reexported.manifest.id).toBe("com.example.marketplace")
    expect(reexported.manifest.definitions).toHaveLength(1)
    // The private key never entered this app, so a re-export is always
    // unsigned even though the original arrived signed.
    expect(reexported.manifest.signature).toBeUndefined()
  })

  it("carries the description and compatibility the manifest format allows", async () => {
    const { service } = makeService()
    await service.createDraft({
      id: "user.skill.exported",
      domain: "skill",
      metadata: { name: "Exported" },
      payload: { content: "x" },
      inputs: [],
      dependencies: [],
      capabilities: [],
      compatibility: { platforms: ["desktop"] },
    })
    const released = await service.publish("user.skill.exported", {
      expectedRevision: 1,
      confirmedBump: "minor",
    })

    const exported = await service.exportPackage({
      id: "com.example.bundle",
      version: "1.0.0",
      name: "Bundle",
      description: "Two of ours",
      compatibility: { platforms: ["desktop"], minHostVersion: "2.0.0" },
      definitionIds: [{ id: released.id, version: released.version! }],
    })

    expect(exported.manifest.description).toBe("Two of ours")
    expect(exported.manifest.compatibility).toEqual({
      platforms: ["desktop"],
      minHostVersion: "2.0.0",
    })
  })

  it("refuses an export with nothing in it", async () => {
    const { service } = makeService()
    await expect(
      service.exportPackage({ id: "a", version: "1.0.0", name: "A", definitionIds: [] })
    ).rejects.toThrow(/at least one release/)
  })

  it("signs the manifest when a signer is supplied, and the signature verifies", async () => {
    const { service } = makeService()
    await service.createDraft({
      id: "user.skill.signed",
      domain: "skill",
      metadata: { name: "Signed" },
      payload: { content: "x" },
      inputs: [],
      dependencies: [],
      capabilities: [],
      compatibility: { platforms: ["desktop"] },
    })
    const released = await service.publish("user.skill.signed", {
      expectedRevision: 1,
      confirmedBump: "minor",
    })

    const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])
    const rawPublic = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))
    const exported = await service.exportPackage({
      id: "com.example.signed",
      version: "1.0.0",
      name: "Signed bundle",
      definitionIds: [{ id: released.id, version: released.version! }],
      signer: {
        publisher: "Acme",
        publicKey: Buffer.from(rawPublic).toString("base64"),
        sign: async (payload: Uint8Array) =>
          new Uint8Array(
            await crypto.subtle.sign(
              "Ed25519",
              pair.privateKey,
              Uint8Array.from(payload) as unknown as BufferSource
            )
          ),
      },
    })

    expect(exported.manifest.signature).toMatchObject({ algorithm: "ed25519", publisher: "Acme" })
    // `inspectTemplatePackage` verifies the Ed25519 signature over the manifest
    // minus its own `signature` field, so a package it accepts is proof the
    // second build signed exactly what shipped.
    const inspected = await service.inspectPackage(exported.bytes)
    expect(inspected.trust).toBe("signed-unknown")
  })

  it("exports unsigned when no signer is supplied", async () => {
    const { service } = makeService()
    await service.createDraft({
      id: "user.skill.unsigned",
      domain: "skill",
      metadata: { name: "Unsigned" },
      payload: { content: "x" },
      inputs: [],
      dependencies: [],
      capabilities: [],
      compatibility: { platforms: ["desktop"] },
    })
    const released = await service.publish("user.skill.unsigned", {
      expectedRevision: 1,
      confirmedBump: "minor",
    })
    const exported = await service.exportPackage({
      id: "com.example.plain",
      version: "1.0.0",
      name: "Plain",
      definitionIds: [{ id: released.id, version: released.version! }],
    })
    expect(exported.manifest.signature).toBeUndefined()
  })

  it("deletes a draft and leaves published releases alone", async () => {
    const { repository, service } = makeService()
    await service.createDraft({
      id: "user.skill.scratch",
      domain: "skill",
      metadata: { name: "Scratch" },
      payload: { content: "x" },
      inputs: [],
      dependencies: [],
      capabilities: [],
      compatibility: { platforms: ["desktop"] },
    })

    await service.deleteDraft("user.skill.scratch")

    expect(await repository.getDraft("user.skill.scratch")).toBeUndefined()
    await expect(service.deleteDraft("user.skill.scratch")).rejects.toThrow(/not found/)
  })
})

describe("TemplateService derivation", () => {
  async function upstream(payload: Record<string, unknown> = { content: "v1", tone: "plain" }) {
    const { repository, service, catalog } = makeService()
    const draft = await service.createDraft({
      id: "skill.origin",
      domain: "skill",
      metadata: { name: "Origin" },
      payload: payload as never,
      inputs: [],
      dependencies: [],
      capabilities: [],
      compatibility: { platforms: ["desktop"] },
    })
    const release = await service.publish(draft.id, {
      expectedRevision: 1,
      confirmedBump: "minor",
    })
    return { repository, service, catalog, draft, release }
  }

  it("records where a fork came from, which a copy never did", async () => {
    const { service, release } = await upstream()
    const fork = await service.fork(release.id, { version: release.version!, newId: "skill.mine" })

    const derivation = await service.getDerivation(fork.id)
    expect(derivation).toMatchObject({
      definitionId: release.id,
      version: release.version,
      contentHash: release.contentHash,
    })
  })

  /**
   * Lineage is local, never portable. Carrying it in the envelope would put a
   * forgeable origin claim (provenance is outside `contentHash`) into every
   * export, and turn one machine's history into another's publisher metadata.
   */
  it("keeps the lineage out of the definition the catalog and exports see", async () => {
    const { service, repository, release } = await upstream()
    const fork = await service.fork(release.id, { version: release.version!, newId: "skill.mine" })

    const stored = await repository.getDraft(fork.id)
    expect(stored).toBeDefined()
    expect(stored).not.toHaveProperty("derivedFrom")
    expect(stored).not.toHaveProperty("workspaceId")
  })

  it("offers a newer upstream release and ignores anything at or below the fork", async () => {
    const { service, draft, release } = await upstream()
    const fork = await service.fork(release.id, { version: release.version!, newId: "skill.mine" })
    expect(await service.findUpstreamUpdate(fork.id)).toBeUndefined()

    const edited = await service.saveDraft(
      { ...draft, payload: { content: "v2", tone: "plain" } },
      draft.revision
    )
    const second = await service.publish(edited.id, {
      expectedRevision: edited.revision,
      confirmedBump: "patch",
    })
    expect((await service.findUpstreamUpdate(fork.id))?.version).toBe(second.version)
  })

  it("does not offer a yanked release, which the update path would refuse anyway", async () => {
    const { service, draft, release } = await upstream()
    const fork = await service.fork(release.id, { version: release.version!, newId: "skill.mine" })
    const edited = await service.saveDraft(
      { ...draft, payload: { content: "v2", tone: "plain" } },
      draft.revision
    )
    const second = await service.publish(edited.id, {
      expectedRevision: edited.revision,
      confirmedBump: "patch",
    })
    await service.deprecate(second.id, second.version!, "yanked")
    expect(await service.findUpstreamUpdate(fork.id)).toBeUndefined()
  })

  it("keeps the local edit and takes the disjoint upstream one", async () => {
    const { service, draft, release } = await upstream()
    const fork = await service.fork(release.id, { version: release.version!, newId: "skill.mine" })
    await service.saveDraft({ ...fork, payload: { content: "v1", tone: "mine" } }, fork.revision)
    const edited = await service.saveDraft(
      { ...draft, payload: { content: "v2", tone: "plain" } },
      draft.revision
    )
    const second = await service.publish(edited.id, {
      expectedRevision: edited.revision,
      confirmedBump: "patch",
    })

    const plan = await service.planDerivedUpdate(fork.id)
    expect(plan.diff.conflicts).toEqual([])
    const merged = await service.applyDerivedUpdate(plan, { confirmed: true })
    expect(merged.payload).toEqual({ content: "v2", tone: "mine" })
    // Lineage advances to what was taken, so the next check is against it.
    expect((await service.getDerivation(fork.id))?.version).toBe(second.version)
  })

  it("refuses a conflicting merge until each clashing path is answered", async () => {
    const { service, draft, release } = await upstream()
    const fork = await service.fork(release.id, { version: release.version!, newId: "skill.mine" })
    await service.saveDraft({ ...fork, payload: { content: "mine", tone: "plain" } }, fork.revision)
    const edited = await service.saveDraft(
      { ...draft, payload: { content: "theirs", tone: "plain" } },
      draft.revision
    )
    await service.publish(edited.id, { expectedRevision: edited.revision, confirmedBump: "patch" })

    const plan = await service.planDerivedUpdate(fork.id)
    expect(plan.diff.conflicts.map((c) => c.path)).toEqual(["$/content"])
    await expect(service.applyDerivedUpdate(plan, { confirmed: true })).rejects.toThrow(
      /unresolved conflicts/i
    )
    const merged = await service.applyDerivedUpdate(plan, {
      confirmed: true,
      resolutions: { "$/content": "local" },
    })
    expect(merged.payload).toEqual({ content: "mine", tone: "plain" })
  })

  /**
   * `fork()` may derive from a DRAFT, which is mutable. Re-reading the origin
   * at merge time would use the overwritten draft as the common ancestor and
   * report every field as agreed, silently taking upstream wholesale. The
   * snapshot taken at fork time is what makes the three-way merge honest.
   */
  it("merges against the snapshot taken at fork time, not the overwritten origin", async () => {
    const { service } = makeService()
    const origin = await service.createDraft({
      id: "skill.origin",
      domain: "skill",
      metadata: { name: "Origin" },
      payload: { content: "v1", tone: "plain" },
      inputs: [],
      dependencies: [],
      capabilities: [],
      compatibility: { platforms: ["desktop"] },
    })
    const fork = await service.fork(origin.id, { newId: "skill.mine" })
    await service.saveDraft({ ...fork, payload: { content: "v1", tone: "mine" } }, fork.revision)

    // The origin draft moves on and is then published.
    const moved = await service.saveDraft(
      { ...origin, payload: { content: "v2", tone: "plain" } },
      origin.revision
    )
    const released = await service.publish(moved.id, {
      expectedRevision: moved.revision,
      confirmedBump: "minor",
    })

    const plan = await service.planDerivedUpdate(fork.id, released.version!)
    expect(plan.diff.conflicts).toEqual([])
    const merged = await service.applyDerivedUpdate(plan, { confirmed: true })
    expect(merged.payload).toEqual({ content: "v2", tone: "mine" })
  })

  it("stops offering upstream once the fork is detached", async () => {
    const { service, release } = await upstream()
    const fork = await service.fork(release.id, { version: release.version!, newId: "skill.mine" })
    await service.detachDerivation(fork.id)
    expect(await service.getDerivation(fork.id)).toBeUndefined()
    await expect(service.planDerivedUpdate(fork.id)).rejects.toThrow(/not derived/i)
  })

  it("confines a fork to one workspace and shares it again", async () => {
    const { service, repository, release } = await upstream()
    const fork = await service.fork(release.id, {
      version: release.version!,
      newId: "skill.mine",
      workspaceId: "ws_1",
    })
    expect((await repository.getLocal(fork.id))?.workspaceId).toBe("ws_1")
    await service.setDefinitionWorkspace(fork.id, null)
    expect((await repository.getLocal(fork.id))?.workspaceId).toBeUndefined()
  })
})

describe("TemplateService workspace isolation", () => {
  async function instantiated(workspaceId?: string) {
    const repository = new InMemoryTemplateRepository()
    const catalog = new TemplateCatalog()
    let scope = workspaceId
    const service = new TemplateService({
      repository,
      catalog,
      adapters: [skillAdapter],
      now: () => 1_000,
      id: () => `id_${Math.random().toString(36).slice(2)}`,
      resolveWorkspaceId: async () => scope,
    })
    const draft = await service.createDraft({
      id: "skill.scoped",
      domain: "skill",
      metadata: { name: "Scoped" },
      payload: { content: "v1" },
      inputs: [],
      dependencies: [],
      capabilities: [],
      compatibility: { platforms: ["desktop"] },
    })
    const release = await service.publish(draft.id, {
      expectedRevision: 1,
      confirmedBump: "minor",
    })
    const plan = await service.preflight({
      definitionId: release.id,
      version: release.version!,
      platform: "desktop",
      bindings: {},
    })
    await service.instantiate({ plan, confirmed: true })
    return { repository, service, setScope: (next?: string) => (scope = next) }
  }

  it("stamps the workspace the instance was created in", async () => {
    const { repository } = await instantiated("ws_1")
    expect((await repository.listInstances())[0]?.projectId).toBe("ws_1")
  })

  it("hides another workspace's instances from a scoped list", async () => {
    const { repository } = await instantiated("ws_1")
    expect(await repository.listInstances({ projectId: "ws_2" })).toHaveLength(0)
    expect(await repository.listInstances({ projectId: "ws_1" })).toHaveLength(1)
  })

  /**
   * A `projectId` column on its own is not isolation: every one of these
   * operations takes an id, so a leaked id would still reach across.
   */
  it("refuses to touch an instance from another workspace by id", async () => {
    const { repository, service, setScope } = await instantiated("ws_1")
    const instance = (await repository.listInstances())[0]!
    setScope("ws_2")
    await expect(service.detachInstance(instance.id)).rejects.toThrow(/another workspace/i)
    await expect(service.planUpdate(instance.id, "0.2.0")).rejects.toThrow(/another workspace/i)
    await expect(service.rebindSource(instance.id, "skill.scoped", "0.1.0")).rejects.toThrow(
      /another workspace/i
    )
  })

  /**
   * Rows written before the column existed must not disappear the moment the
   * filter lands, which would read as data loss rather than as isolation.
   */
  it("keeps pre-isolation instances visible and backfills them", async () => {
    const { repository, service } = await instantiated(undefined)
    expect((await repository.listInstances())[0]?.projectId).toBeUndefined()
    expect(await repository.listInstances({ projectId: "ws_1" })).toHaveLength(1)

    expect(await service.backfillInstanceWorkspaces("ws_1")).toBe(1)
    expect((await repository.listInstances())[0]?.projectId).toBe("ws_1")
    expect(await service.backfillInstanceWorkspaces("ws_1")).toBe(0)
  })
})

describe("TemplateService instantiation rollback", () => {
  /**
   * `rollbackToken` and `adapter.rollback` shipped together and were never
   * connected, so a failure AFTER the resources were created left them behind
   * with no instance record pointing at them: invisible to update, detach and
   * rebind, and impossible to find again.
   */
  async function attempt(options: {
    failSnapshot?: boolean
    rollback?: jest.Mock
    omitRollbackToken?: boolean
  }) {
    const repository = new InMemoryTemplateRepository()
    const rollback = options.rollback ?? jest.fn(async () => {})
    const adapter: TemplateDomainAdapter = {
      ...skillAdapter,
      instantiate: async ({ definition }) => ({
        resources: [{ domain: "skill", id: `created:${definition.id}` }],
        ...(options.omitRollbackToken ? {} : { rollbackToken: { skillId: "created" } }),
      }),
      snapshot: options.failSnapshot
        ? async () => {
            throw new Error("snapshot unavailable")
          }
        : skillAdapter.snapshot,
      rollback,
    }
    const service = new TemplateService({
      repository,
      catalog: new TemplateCatalog(),
      adapters: [adapter],
      now: () => 1_000,
      id: () => "generated",
    })
    const draft = await service.createDraft({
      id: "skill.rollback",
      domain: "skill",
      metadata: { name: "Rollback" },
      payload: { content: "v1" },
      inputs: [],
      dependencies: [],
      capabilities: [],
      compatibility: { platforms: ["desktop"] },
    })
    const release = await service.publish(draft.id, {
      expectedRevision: 1,
      confirmedBump: "minor",
    })
    const plan = await service.preflight({
      definitionId: release.id,
      version: release.version!,
      platform: "desktop",
      bindings: {},
    })
    return { repository, rollback, run: () => service.instantiate({ plan, confirmed: true }) }
  }

  it("rolls back resources when recording the instance fails", async () => {
    const { repository, rollback, run } = await attempt({ failSnapshot: true })
    await expect(run()).rejects.toThrow(/snapshot unavailable/i)
    expect(rollback).toHaveBeenCalledWith({ skillId: "created" })
    // Nothing half-written left behind either.
    expect(await repository.listInstances()).toEqual([])
  })

  it("preserves the recording error without rolling back when the adapter returned no token", async () => {
    const { repository, rollback, run } = await attempt({
      failSnapshot: true,
      omitRollbackToken: true,
    })
    await expect(run()).rejects.toThrow(/snapshot unavailable/i)
    expect(rollback).not.toHaveBeenCalled()
    expect(await repository.listInstances()).toEqual([])
  })

  it("leaves a successful instantiation alone", async () => {
    const { rollback, run } = await attempt({})
    await expect(run()).resolves.toBeDefined()
    expect(rollback).not.toHaveBeenCalled()
  })

  /** The original failure is the one worth reporting. */
  it("reports the real failure even when the rollback also fails", async () => {
    const rollback = jest.fn(async () => {
      throw new Error("rollback also failed")
    })
    const { run } = await attempt({ failSnapshot: true, rollback })
    await expect(run()).rejects.toThrow(/snapshot unavailable/i)
  })
})
