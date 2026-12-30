import type {
  TemplateDefinitionEnvelope,
  TemplateJson,
  TemplateTrust,
} from "@cognia/plugin-contract/lib/templates/contracts"
import type {
  StoredTemplatePackage,
  TemplateDerivation,
  TemplateInstanceRecord,
} from "@cognia/plugin-contract/lib/templates/repository"
export type {
  StoredTemplatePackage,
  TemplateDerivation,
  TemplateInstanceRecord,
  TemplateResourceRef,
} from "@cognia/plugin-contract/lib/templates/repository"

/**
 * Facts the local library knows about a definition that the definition itself
 * must not carry. Stripped on the way out of storage, so nothing here can
 * reach an export, a package or a content hash.
 */
export interface TemplateLocalRecord {
  /**
   * The workspace that owns this definition. Absent means shared: built-ins,
   * plugin and marketplace templates, and anything the user chose not to
   * confine. Matches `byProjectId`, where an unowned row belongs to everyone.
   */
  workspaceId?: string
  derivedFrom?: TemplateDerivation
}

export interface TemplateDeviceBindingRecord {
  id: string
  definitionId: string
  slotId: string
  kind: "twin" | "credential" | "path" | "provider" | "resource"
  localResourceId: string
  updatedAt: number
}

export interface TemplateMigrationJournalRecord {
  id: string
  domain: string
  sourceKey: string
  status: "pending" | "completed" | "quarantined" | "rolled-back"
  sourceFingerprint?: string
  targetDefinitionId?: string
  rollbackSnapshot?: TemplateJson
  diagnostics?: string[]
  updatedAt: number
}

export type SaveDraftResult =
  | { saved: true; definition: TemplateDefinitionEnvelope }
  | { saved: false; current?: TemplateDefinitionEnvelope }

export function sameInstanceBinding(
  current: TemplateInstanceRecord,
  expected: TemplateInstanceRecord
): boolean {
  return (
    current.id === expected.id &&
    current.idempotencyKey === expected.idempotencyKey &&
    current.bindingFingerprint === expected.bindingFingerprint &&
    current.source.definitionId === expected.source.definitionId &&
    current.source.version === expected.source.version &&
    current.source.revision === expected.source.revision &&
    current.source.contentHash === expected.source.contentHash &&
    current.source.snapshot.provenance.source === expected.source.snapshot.provenance.source &&
    current.source.snapshot.provenance.packageId ===
      expected.source.snapshot.provenance.packageId &&
    current.source.snapshot.provenance.signatureFingerprint ===
      expected.source.snapshot.provenance.signatureFingerprint &&
    current.source.snapshot.provenance.pluginId === expected.source.snapshot.provenance.pluginId &&
    (current.updatedAt === expected.updatedAt || current.updatedAt === current.sourceUnavailableAt)
  )
}

export function resolveInstanceUpdate(
  current: TemplateInstanceRecord,
  expected: TemplateInstanceRecord,
  next: TemplateInstanceRecord
): TemplateInstanceRecord {
  if (current.detachedAt !== undefined || !sameInstanceBinding(current, expected)) {
    throw new Error(`Template instance ${expected.id} changed during update`)
  }
  return {
    ...next,
    ...(current.projectId !== undefined && { projectId: current.projectId }),
    ...(current.sourceUnavailableAt !== undefined && {
      sourceUnavailableAt: current.sourceUnavailableAt,
    }),
  }
}

export function isLinkedPluginInstance(
  instance: TemplateInstanceRecord,
  pluginId: string,
  expected?: TemplateInstanceRecord
): boolean {
  const { provenance } = instance.source.snapshot
  return (
    provenance.source === "plugin" &&
    provenance.pluginId === pluginId &&
    instance.detachedAt === undefined &&
    instance.sourceUnavailableAt === undefined &&
    (!expected || sameInstanceBinding(instance, expected))
  )
}

export interface TemplatePackageRemoval {
  definitions: number
  instances: number
}

type InstalledPackage = StoredTemplatePackage & {
  releaseSources?: Record<string, Pick<TemplateDefinitionEnvelope, "provenance" | "contentHash">>
}

export function packageWithSources(
  value: StoredTemplatePackage,
  definitions: readonly TemplateDefinitionEnvelope[]
): InstalledPackage {
  const releaseSources = Object.fromEntries(
    definitions.map(({ id, version, provenance, contentHash }) => [
      releaseKey(id, version!),
      { provenance, contentHash },
    ])
  )
  return { ...value, releaseSources }
}

export function packageOwnsRelease(
  pkg: StoredTemplatePackage,
  { provenance }: TemplateDefinitionEnvelope
): boolean {
  return (
    provenance.source === pkg.source &&
    provenance.packageId === pkg.manifest.id &&
    (pkg.pluginId === undefined || provenance.pluginId === pkg.pluginId) &&
    (provenance.signatureFingerprint === undefined ||
      provenance.signatureFingerprint === pkg.fingerprint)
  )
}

export function packageRemovalScope(
  pkg: StoredTemplatePackage,
  installed: Iterable<InstalledPackage>
) {
  const releases = new Set(
    pkg.manifest.definitions.map(({ id, version }) => releaseKey(id, version))
  )
  const shared = new Map<string, InstalledPackage>()
  for (const other of installed) {
    if (pkg.key === other.key) continue
    for (const { id, version } of other.manifest.definitions) {
      const key = releaseKey(id, version)
      if (!releases.has(key)) continue
      const previous = shared.get(key)
      if (
        !previous ||
        previous.importedAt < other.importedAt ||
        (previous.importedAt === other.importedAt && previous.key < other.key)
      ) {
        shared.set(key, other)
      }
    }
  }
  return {
    remainingSource: (release: TemplateDefinitionEnvelope) => {
      const key = releaseKey(release.id, release.version!)
      const remaining = shared.get(key)
      if (!remaining) return undefined
      const saved = remaining.releaseSources?.[key]
      if (saved && saved.contentHash !== release.contentHash) return undefined
      const provenance = saved?.provenance ?? {
        source: remaining.source,
        packageId: remaining.manifest.id,
        pluginId: remaining.pluginId,
        signatureFingerprint: remaining.fingerprint,
      }
      return { ...provenance, trust: remaining.trust }
    },
    linked: (instance: TemplateInstanceRecord) =>
      instance.detachedAt === undefined &&
      instance.sourceUnavailableAt === undefined &&
      instance.source.version !== null &&
      releases.has(releaseKey(instance.source.definitionId, instance.source.version)) &&
      packageOwnsRelease(pkg, instance.source.snapshot),
  }
}

export interface TemplateRepository {
  listDefinitions(): Promise<TemplateDefinitionEnvelope[]>
  getDraft(id: string): Promise<TemplateDefinitionEnvelope | undefined>
  deleteDraft(id: string): Promise<void>
  getRelease(id: string, version: string): Promise<TemplateDefinitionEnvelope | undefined>
  listReleases(id: string): Promise<TemplateDefinitionEnvelope[]>
  saveDraft(
    definition: TemplateDefinitionEnvelope,
    expectedRevision: number
  ): Promise<SaveDraftResult>
  putRelease(definition: TemplateDefinitionEnvelope): Promise<void>
  setReleaseStatus(
    id: string,
    version: string,
    status: "deprecated" | "yanked",
    updatedAt: number
  ): Promise<TemplateDefinitionEnvelope>
  putPackage(value: StoredTemplatePackage): Promise<void>
  importPackage(
    value: StoredTemplatePackage,
    definitions: readonly TemplateDefinitionEnvelope[]
  ): Promise<void>
  reconcilePackageTrust(key: string, trust: TemplateTrust): Promise<void>
  /**
   * Delete a package row and the releases its manifest brought in.
   *
   * Scoped to the manifest's own `{id, version}` identities rather than to
   * `provenance.packageId`, because two versions of the same package share that
   * id and removing one must not take the other's releases with it. A release
   * another package also carries stays, which is why the count comes back.
   */
  removePackage(key: string, now: number): Promise<TemplatePackageRemoval>
  backfillInstanceWorkspaces(projectId: string): Promise<number>
  listPackages(): Promise<StoredTemplatePackage[]>
  putInstance(value: TemplateInstanceRecord, expected?: TemplateInstanceRecord): Promise<void>
  modifyInstance(
    id: string,
    modify: (current: TemplateInstanceRecord) => TemplateInstanceRecord
  ): Promise<TemplateInstanceRecord>
  getInstance(id: string): Promise<TemplateInstanceRecord | undefined>
  markPluginInstancesUnavailable(
    pluginId: string,
    now: number,
    expected?: TemplateInstanceRecord
  ): Promise<number>
  /**
   * `scope` confines the read to one workspace, with unowned legacy rows
   * included so nothing disappears before the backfill runs. Omitting it reads
   * every workspace, which is what maintenance and the "all workspaces" view
   * want and what a scoped caller must not do by accident.
   */
  listInstances(scope?: { projectId: string }): Promise<TemplateInstanceRecord[]>
  /** Local-only facts for one definition id, across every one of its rows. */
  getLocal(id: string): Promise<TemplateLocalRecord | undefined>
  /** Merge a patch into those facts. An explicit `undefined` clears a field. */
  putLocal(id: string, patch: TemplateLocalRecord): Promise<void>
  listLocal(): Promise<Record<string, TemplateLocalRecord>>
}

function releaseKey(id: string, version: string): string {
  return `${id}@${version}`
}

export class InMemoryTemplateRepository implements TemplateRepository {
  private readonly drafts = new Map<string, TemplateDefinitionEnvelope>()
  private readonly releases = new Map<string, TemplateDefinitionEnvelope>()
  private readonly packages = new Map<string, StoredTemplatePackage>()
  private readonly instances = new Map<string, TemplateInstanceRecord>()
  private readonly local = new Map<string, TemplateLocalRecord>()

  async listDefinitions(): Promise<TemplateDefinitionEnvelope[]> {
    return [...this.drafts.values(), ...this.releases.values()].map((value) =>
      structuredClone(value)
    )
  }

  async getDraft(id: string): Promise<TemplateDefinitionEnvelope | undefined> {
    const value = this.drafts.get(id)
    return value ? structuredClone(value) : undefined
  }

  async deleteDraft(id: string): Promise<void> {
    this.drafts.delete(id)
  }

  async getRelease(id: string, version: string): Promise<TemplateDefinitionEnvelope | undefined> {
    const value = this.releases.get(releaseKey(id, version))
    return value ? structuredClone(value) : undefined
  }

  async listReleases(id: string): Promise<TemplateDefinitionEnvelope[]> {
    return [...this.releases.values()]
      .filter((definition) => definition.id === id)
      .map((value) => structuredClone(value))
  }

  async saveDraft(
    definition: TemplateDefinitionEnvelope,
    expectedRevision: number
  ): Promise<SaveDraftResult> {
    if (definition.version !== null || !["draft", "conflict"].includes(definition.status)) {
      throw new Error("Only mutable drafts can be saved through saveDraft")
    }
    const current = this.drafts.get(definition.id)
    if ((current?.revision ?? 0) !== expectedRevision) {
      return { saved: false, current: current ? structuredClone(current) : undefined }
    }
    this.drafts.set(definition.id, structuredClone(definition))
    return { saved: true, definition: structuredClone(definition) }
  }

  async putRelease(definition: TemplateDefinitionEnvelope): Promise<void> {
    if (!definition.version || !["published", "deprecated", "yanked"].includes(definition.status)) {
      throw new Error("Only versioned releases can be stored through putRelease")
    }
    const key = releaseKey(definition.id, definition.version)
    if (this.releases.has(key)) {
      throw new Error(`Template release ${key} is immutable and already exists`)
    }
    this.releases.set(key, structuredClone(definition))
  }

  async setReleaseStatus(
    id: string,
    version: string,
    status: "deprecated" | "yanked",
    updatedAt: number
  ): Promise<TemplateDefinitionEnvelope> {
    const key = releaseKey(id, version)
    const current = this.releases.get(key)
    if (!current) throw new Error(`Template release ${key} not found`)
    const next = { ...current, status, updatedAt }
    this.releases.set(key, structuredClone(next))
    return structuredClone(next)
  }

  async putPackage(value: StoredTemplatePackage): Promise<void> {
    const existing = this.packages.get(value.key)
    if (existing && existing.fingerprint !== value.fingerprint) {
      throw new Error(`Template package ${value.key} is immutable and already exists`)
    }
    this.packages.set(value.key, structuredClone(value))
  }

  async importPackage(
    value: StoredTemplatePackage,
    definitions: readonly TemplateDefinitionEnvelope[]
  ): Promise<void> {
    const existingPackage = this.packages.get(value.key)
    if (existingPackage && existingPackage.fingerprint !== value.fingerprint) {
      throw new Error(`Template package ${value.key} is immutable and already exists`)
    }
    for (const definition of definitions) {
      const key = releaseKey(definition.id, definition.version!)
      const existing = this.releases.get(key)
      if (existing && existing.contentHash !== definition.contentHash) {
        throw new Error(`Template release ${key} is immutable and already exists`)
      }
    }
    this.packages.set(value.key, structuredClone(packageWithSources(value, definitions)))
    for (const definition of definitions) {
      this.releases.set(releaseKey(definition.id, definition.version!), structuredClone(definition))
    }
  }

  async listPackages(): Promise<StoredTemplatePackage[]> {
    return [...this.packages.values()].map((value) => structuredClone(value))
  }

  async reconcilePackageTrust(key: string, trust: TemplateTrust): Promise<void> {
    const storedPackage = this.packages.get(key)
    if (!storedPackage) throw new Error(`Template package ${key} not found`)
    this.packages.set(key, structuredClone({ ...storedPackage, trust }))
    for (const identity of storedPackage.manifest.definitions) {
      const key = releaseKey(identity.id, identity.version)
      const definition = this.releases.get(key)
      if (
        !definition ||
        (definition.provenance.packageId && !packageOwnsRelease(storedPackage, definition))
      )
        continue
      this.releases.set(
        key,
        structuredClone({
          ...definition,
          provenance: { ...definition.provenance, trust },
        })
      )
    }
  }

  async removePackage(key: string, now = Date.now()): Promise<TemplatePackageRemoval> {
    const storedPackage = this.packages.get(key)
    if (!storedPackage) throw new Error(`Template package ${key} not found`)
    const scope = packageRemovalScope(storedPackage, this.packages.values())
    this.packages.delete(key)
    let definitions = 0
    for (const identity of storedPackage.manifest.definitions) {
      const release = releaseKey(identity.id, identity.version)
      const current = this.releases.get(release)
      if (!current || !packageOwnsRelease(storedPackage, current)) continue
      const provenance = scope.remainingSource(current)
      if (provenance) this.releases.set(release, { ...current, provenance })
      else {
        this.releases.delete(release)
        definitions++
      }
    }
    let instances = 0
    for (const instance of this.instances.values()) {
      if (!scope.linked(instance)) continue
      instance.sourceUnavailableAt = now
      instance.updatedAt = now
      instances++
    }
    return { definitions, instances }
  }

  async backfillInstanceWorkspaces(projectId: string): Promise<number> {
    let count = 0
    for (const instance of this.instances.values()) {
      if (instance.projectId !== undefined) continue
      instance.projectId = projectId
      count++
    }
    return count
  }

  async putInstance(
    value: TemplateInstanceRecord,
    expected?: TemplateInstanceRecord
  ): Promise<void> {
    if (expected) {
      await this.modifyInstance(value.id, (current) =>
        resolveInstanceUpdate(current, expected, value)
      )
    } else {
      this.instances.set(value.id, structuredClone(value))
    }
  }

  async modifyInstance(
    id: string,
    modify: (current: TemplateInstanceRecord) => TemplateInstanceRecord
  ): Promise<TemplateInstanceRecord> {
    const current = this.instances.get(id)
    if (!current) throw new Error(`Template instance ${id} changed during update`)
    const next = modify(structuredClone(current))
    this.instances.set(id, structuredClone(next))
    return next
  }

  async getInstance(id: string): Promise<TemplateInstanceRecord | undefined> {
    const value = this.instances.get(id)
    return value ? structuredClone(value) : undefined
  }

  async markPluginInstancesUnavailable(
    pluginId: string,
    now: number,
    expected?: TemplateInstanceRecord
  ): Promise<number> {
    let count = 0
    const candidates = expected ? [this.instances.get(expected.id)] : this.instances.values()
    for (const instance of candidates) {
      if (!instance || !isLinkedPluginInstance(instance, pluginId, expected)) continue
      instance.sourceUnavailableAt = now
      instance.updatedAt = now
      count++
    }
    return count
  }

  async listInstances(scope?: { projectId: string }): Promise<TemplateInstanceRecord[]> {
    return [...this.instances.values()]
      .filter(
        (value) => !scope || value.projectId === undefined || value.projectId === scope.projectId
      )
      .map((value) => structuredClone(value))
  }

  async getLocal(id: string): Promise<TemplateLocalRecord | undefined> {
    const value = this.local.get(id)
    return value ? structuredClone(value) : undefined
  }

  async putLocal(id: string, patch: TemplateLocalRecord): Promise<void> {
    const merged = { ...this.local.get(id), ...patch }
    // An explicit `undefined` is a clear, not a no-op: `detachDerivation`
    // passes one and has to actually forget the origin.
    for (const key of Object.keys(patch) as (keyof TemplateLocalRecord)[]) {
      if (patch[key] === undefined) delete merged[key]
    }
    if (Object.keys(merged).length === 0) this.local.delete(id)
    else this.local.set(id, structuredClone(merged))
  }

  async listLocal(): Promise<Record<string, TemplateLocalRecord>> {
    return Object.fromEntries(
      [...this.local.entries()].map(([id, value]) => [id, structuredClone(value)])
    )
  }
}
