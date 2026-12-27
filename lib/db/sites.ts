/**
 * Dexie persistence layer for Cognia Sites projects, artifacts, versions,
 * environment revisions, deployments, and queued site operations.
 *
 * Handles artifact retention sweeps, operation claiming and reconciliation,
 * and tombstone recording for synced site records.
 */
import Dexie from "dexie"

import { getDb } from "./schema"
import { recordTombstones } from "./tombstones"
import type {
  SiteArtifactRow,
  SiteBuildLogRow,
  SiteBuildPhase,
  SiteClosedEntries,
  SiteDeploymentRow,
  SiteEntryVerification,
  SiteEnvironmentRevisionRow,
  SiteLifecycle,
  SiteOperationEventRow,
  SiteOperationEventType,
  SiteOperationRow,
  SiteOperationType,
  SiteProjectRow,
  SiteProviderTokenState,
  SiteResourceRow,
  SiteVersionRow,
} from "@cognia/plugin-contract/types/sites"

type CreateSiteProjectInput = Omit<
  SiteProjectRow,
  "sourceSubpath" | "executionTargetKey" | "lifecycle" | "createdAt" | "updatedAt"
> & {
  sourceSubpath: string
  now?: number
}

function normalizeSourceSubpath(value: string): string {
  const normalized = value.trim().replaceAll("\\", "/")
  if (/^(?:\/|[a-zA-Z]:\/)/.test(normalized)) {
    throw new Error("site source subpath must be relative")
  }
  const output: string[] = []
  for (const part of normalized.split("/")) {
    if (!part || part === ".") continue
    if (part === "..") {
      if (output.length === 0) throw new Error("site source subpath cannot escape its root")
      output.pop()
      continue
    }
    output.push(part)
  }
  return output.join("/")
}

function targetKey(target: SiteProjectRow["executionTarget"]): string {
  if ((target as { kind?: unknown }).kind !== "local") {
    throw new Error("Sites currently require the local desktop execution target")
  }
  return "local"
}

/** One view over the stored bytes, whichever of the two forms IndexedDB returned. */
function asBytes(value: Uint8Array | ArrayBuffer): Uint8Array {
  return ArrayBuffer.isView(value)
    ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    : new Uint8Array(value)
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}

function assertDigest(value: string): string {
  const digest = value.toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error("site artifact digest must be SHA-256 hex")
  return digest
}

function eventId(operationId: string, sequence: number): string {
  return `${operationId}:${sequence}`
}

async function appendOperationEvent(
  operationId: string,
  type: SiteOperationEventRow["type"],
  createdAt: number,
  extra: Pick<SiteOperationEventRow, "message" | "providerRequestId" | "phase"> = {}
): Promise<SiteOperationEventRow> {
  const table = getDb().siteOperationEvents
  // The numeric index, not the id: `op:9` sorts after `op:10`, so "the last
  // event by primary key" stayed at 9 and the eleventh insert collided.
  const previous = await table
    .where("[operationId+sequence]")
    .between([operationId, Dexie.minKey], [operationId, Dexie.maxKey])
    .last()
  const sequence = (previous?.sequence ?? 0) + 1
  const event: SiteOperationEventRow = {
    id: eventId(operationId, sequence),
    operationId,
    sequence,
    type,
    createdAt,
    ...extra,
  }
  await table.add(event)
  return event
}

/**
 * Refuse a Worker another Site already publishes to.
 *
 * Every resource a Site records hangs off its Worker, and purge deletes the
 * ones marked `managed`, so two Sites on one Worker delete each other's
 * production. Runs inside the caller's transaction: checked outside it, two
 * Sites created at once both saw the Worker free.
 */
async function assertWorkerUnclaimed(
  siteId: string,
  provider: SiteProjectRow["provider"],
  config: SiteProjectRow["providerConfig"]
): Promise<void> {
  const taken = await getDb()
    .siteProjects.filter(
      (site) =>
        site.id !== siteId &&
        site.lifecycle !== "deleted" &&
        site.provider === provider &&
        site.providerConfig.accountId === config.accountId &&
        site.providerConfig.workerName.toLowerCase() === config.workerName.toLowerCase()
    )
    .first()
  if (taken) throw new Error(`Site "${taken.name}" already publishes to this Cloudflare Worker`)
}

/** Trimmed target; blank optional fields are dropped rather than stored empty. */
function normalizeProviderConfig(
  config: SiteProjectRow["providerConfig"]
): SiteProjectRow["providerConfig"] {
  const accountId = config.accountId.trim()
  const workerName = config.workerName.trim()
  if (!accountId) throw new Error("Cloudflare account id is required")
  if (!workerName) throw new Error("Cloudflare Worker name is required")
  const zoneId = config.zoneId?.trim()
  const accessTeamName = config.accessTeamName?.trim()
  return {
    accountId,
    workerName,
    ...(zoneId ? { zoneId } : {}),
    ...(accessTeamName ? { accessTeamName } : {}),
  }
}

export async function createSiteProject(input: CreateSiteProjectInput): Promise<SiteProjectRow> {
  const db = getDb()
  const sourceSubpath = normalizeSourceSubpath(input.sourceSubpath)
  const executionTargetKey = targetKey(input.executionTarget)
  const now = input.now ?? Date.now()
  const row: SiteProjectRow = {
    id: input.id,
    name: input.name.trim(),
    projectId: input.projectId,
    sourceRoot: input.sourceRoot,
    sourceSubpath,
    executionTarget: input.executionTarget,
    executionTargetKey,
    provider: input.provider,
    providerConfig: normalizeProviderConfig(input.providerConfig),
    authoringPolicy: input.authoringPolicy,
    visitorPolicy: input.visitorPolicy,
    lifecycle: "active",
    createdAt: now,
    updatedAt: now,
  }
  return db.transaction("rw", db.siteProjects, async (): Promise<SiteProjectRow> => {
    const existing = await db.siteProjects
      .where("[projectId+sourceRoot+sourceSubpath+executionTargetKey]")
      .equals([input.projectId, input.sourceRoot, sourceSubpath, executionTargetKey])
      .first()
    if (existing) throw new Error("a Site already exists for this project source and target")
    await assertWorkerUnclaimed(row.id, row.provider, row.providerConfig)
    await db.siteProjects.add(row)
    return row
  })
}

export async function listSiteProjects(): Promise<SiteProjectRow[]> {
  return getDb().siteProjects.orderBy("updatedAt").reverse().toArray()
}

export async function getSiteProject(id: string): Promise<SiteProjectRow | undefined> {
  return getDb().siteProjects.get(id)
}

export async function putSiteArtifact(
  input: Omit<SiteArtifactRow, "digest" | "size" | "createdAt"> & {
    digest: string
    now?: number
  }
): Promise<SiteArtifactRow> {
  const db = getDb()
  const digest = assertDigest(input.digest)
  const existing = await db.siteArtifacts.get(digest)
  if (existing) {
    if (
      existing.mediaType !== input.mediaType ||
      existing.fileCount !== input.fileCount ||
      !bytesEqual(asBytes(existing.bytes), input.bytes)
    ) {
      throw new Error(`site artifact digest collision: ${digest}`)
    }
    return { ...existing, bytes: asBytes(existing.bytes) }
  }
  const row: SiteArtifactRow = {
    digest,
    bytes: input.bytes.slice(),
    mediaType: input.mediaType,
    size: input.bytes.byteLength,
    fileCount: input.fileCount,
    createdAt: input.now ?? Date.now(),
  }
  await db.siteArtifacts.add(row)
  return row
}

export interface SiteArtifactSweepSnapshot {
  /** Every stored digest (primary keys only — no archive bytes are read). */
  digests: string[]
  sites: Array<{
    site: SiteProjectRow
    versions: SiteVersionRow[]
    deployments: SiteDeploymentRow[]
    operations: SiteOperationRow[]
  }>
}

export interface SiteArtifactSweepPlan {
  /** Archives to delete. */
  doomed: string[]
  /** Versions to mark `artifactCollectedAt` (their bytes are gone after this). */
  collectVersionIds: string[]
}

function groupBySite<T extends { siteId: string }>(rows: readonly T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>()
  for (const row of rows) {
    const group = groups.get(row.siteId)
    if (group) group.push(row)
    else groups.set(row.siteId, [row])
  }
  return groups
}

/**
 * Decide and delete in one transaction.
 *
 * Retention used to read references, then delete, then drop build logs, then
 * mark versions, each as its own write. A deployment queued between the read
 * and the delete lost its archive; a failure after the delete left `ready`
 * versions with no bytes and no collected mark, which no later sweep could
 * repair because the digest was no longer listed. `decide` is pure and runs
 * on the snapshot taken inside the transaction, so nothing can start pinning
 * an archive between the decision and its effect, and either everything lands
 * or nothing does.
 */
export async function sweepSiteArtifacts(
  decide: (snapshot: SiteArtifactSweepSnapshot) => SiteArtifactSweepPlan,
  now = Date.now()
): Promise<{
  snapshot: SiteArtifactSweepSnapshot
  plan: SiteArtifactSweepPlan
  buildLogsDeleted: number
}> {
  const db = getDb()
  return db.transaction(
    "rw",
    [
      db.siteProjects,
      db.siteVersions,
      db.siteDeployments,
      db.siteOperations,
      db.siteArtifacts,
      db.siteBuildLogs,
    ],
    async () => {
      const digests = (await db.siteArtifacts.orderBy("createdAt").primaryKeys()) as string[]
      const [projects, versions, deployments, operations] = await Promise.all([
        db.siteProjects.toArray(),
        db.siteVersions.toArray(),
        db.siteDeployments.toArray(),
        db.siteOperations.toArray(),
      ])
      const versionsOf = groupBySite(versions)
      const deploymentsOf = groupBySite(deployments)
      const operationsOf = groupBySite(operations)
      const snapshot: SiteArtifactSweepSnapshot = {
        digests,
        sites: projects.map((site) => ({
          site,
          versions: versionsOf.get(site.id) ?? [],
          deployments: deploymentsOf.get(site.id) ?? [],
          operations: operationsOf.get(site.id) ?? [],
        })),
      }
      const plan = decide(snapshot)
      if (plan.doomed.length > 0) await db.siteArtifacts.bulkDelete([...plan.doomed])
      let buildLogsDeleted = 0
      for (const versionId of plan.collectVersionIds) {
        const keys = await db.siteBuildLogs.where("versionId").equals(versionId).primaryKeys()
        await db.siteBuildLogs.bulkDelete(keys)
        buildLogsDeleted += keys.length
        const version = await db.siteVersions.get(versionId)
        if (version && version.artifactCollectedAt === undefined) {
          await db.siteVersions.put({ ...version, artifactCollectedAt: now })
        }
      }
      return { snapshot, plan, buildLogsDeleted }
    }
  )
}

export async function getSiteArtifact(digest: string): Promise<SiteArtifactRow | undefined> {
  const row = await getDb().siteArtifacts.get(digest.toLowerCase())
  return row ? { ...row, bytes: asBytes(row.bytes) } : undefined
}

/** Whether the archive is stored, without reading its bytes. */
export async function hasSiteArtifact(digest: string): Promise<boolean> {
  return (await getDb().siteArtifacts.where("digest").equals(digest.toLowerCase()).count()) > 0
}

export async function createSiteEnvironmentRevision(
  input: Omit<SiteEnvironmentRevisionRow, "sequence" | "createdAt"> & { now?: number }
): Promise<SiteEnvironmentRevisionRow> {
  const db = getDb()
  return db.transaction(
    "rw",
    db.siteProjects,
    db.siteEnvironmentRevisions,
    async (): Promise<SiteEnvironmentRevisionRow> => {
      if (!(await db.siteProjects.get(input.siteId))) throw new Error("site project not found")
      const previous = await db.siteEnvironmentRevisions
        .where("siteId")
        .equals(input.siteId)
        .reverse()
        .sortBy("sequence")
      const row: SiteEnvironmentRevisionRow = {
        id: input.id,
        siteId: input.siteId,
        sequence: (previous[0]?.sequence ?? 0) + 1,
        variables: { ...input.variables },
        secretRefs: input.secretRefs.map((reference) => ({ ...reference })),
        createdAt: input.now ?? Date.now(),
      }
      await db.siteEnvironmentRevisions.add(row)
      return row
    }
  )
}

export async function getSiteEnvironmentRevision(
  id: string
): Promise<SiteEnvironmentRevisionRow | undefined> {
  return getDb().siteEnvironmentRevisions.get(id)
}

export async function listSiteEnvironmentRevisions(
  siteId: string
): Promise<SiteEnvironmentRevisionRow[]> {
  return getDb()
    .siteEnvironmentRevisions.where("siteId")
    .equals(siteId)
    .reverse()
    .sortBy("sequence")
}

type CreateSiteVersionDraftInput = Pick<
  SiteVersionRow,
  "id" | "siteId" | "environmentRevisionId" | "source" | "build"
> & { now?: number }

export async function createSiteVersionDraft(
  input: CreateSiteVersionDraftInput
): Promise<SiteVersionRow> {
  const db = getDb()
  return db.transaction(
    "rw",
    db.siteProjects,
    db.siteEnvironmentRevisions,
    db.siteVersions,
    async (): Promise<SiteVersionRow> => {
      if (!(await db.siteProjects.get(input.siteId))) throw new Error("site project not found")
      const environment = await db.siteEnvironmentRevisions.get(input.environmentRevisionId)
      if (!environment || environment.siteId !== input.siteId) {
        throw new Error("site environment revision not found")
      }
      const previous = await db.siteVersions
        .where("siteId")
        .equals(input.siteId)
        .reverse()
        .sortBy("sequence")
      const row: SiteVersionRow = {
        id: input.id,
        siteId: input.siteId,
        sequence: (previous[0]?.sequence ?? 0) + 1,
        status: "building",
        environmentRevisionId: input.environmentRevisionId,
        source: input.source,
        build: input.build,
        createdAt: input.now ?? Date.now(),
      }
      await db.siteVersions.add(row)
      return row
    }
  )
}

export async function completeSiteVersion(input: {
  versionId: string
  artifactDigest: string
  now?: number
}): Promise<SiteVersionRow> {
  const db = getDb()
  return db.transaction(
    "rw",
    db.siteVersions,
    db.siteArtifacts,
    async (): Promise<SiteVersionRow> => {
      const version = await db.siteVersions.get(input.versionId)
      if (!version) throw new Error("site version not found")
      if (version.status !== "building") throw new Error("completed site versions are immutable")
      const digest = assertDigest(input.artifactDigest)
      const artifact = await db.siteArtifacts.get(digest)
      if (!artifact) throw new Error("site artifact not found")
      // Denormalized here because this transaction already holds the artifact
      // row. Reading it later to recover two integers costs a structured clone
      // of the whole archive — Dexie cannot project columns.
      const ready: SiteVersionRow = {
        ...version,
        status: "ready",
        artifactDigest: digest,
        artifactSize: artifact.size,
        artifactFileCount: artifact.fileCount,
        completedAt: input.now ?? Date.now(),
      }
      await db.siteVersions.put(ready)
      return ready
    }
  )
}

export async function getSiteVersion(id: string): Promise<SiteVersionRow | undefined> {
  return getDb().siteVersions.get(id)
}

export async function listSiteVersions(siteId: string): Promise<SiteVersionRow[]> {
  return getDb().siteVersions.where("siteId").equals(siteId).reverse().sortBy("sequence")
}

/**
 * Operations that move production traffic, its entry points or who may pass
 * them.
 *
 * Each used to take a lease on its own row only, so two publishes of the same
 * Worker could interleave — Cloudflare ended on B while Cognia recorded the
 * later-committing A as live — and a takedown could finish while a domain was
 * still being attached, leaving a "taken down" Site with an open entry. The
 * provider has one traffic target per Worker, so the consistency boundary is
 * the Site, not the operation.
 */
export const SITE_PRODUCTION_OPERATION_TYPES: ReadonlySet<SiteOperationType> = new Set([
  "deploy",
  "takedown",
  "restore",
  "purge",
  "domain",
  "access",
])

/**
 * Uploads exclude each other for a different reason: removing a secret edits
 * the Worker's newest version, whichever upload created it.
 */
const EXCLUSIVE_OPERATION_GROUPS: ReadonlyArray<ReadonlySet<SiteOperationType>> = [
  SITE_PRODUCTION_OPERATION_TYPES,
  new Set(["upload"]),
]

const UNFINISHED_OPERATION_STATUSES: ReadonlySet<SiteOperationRow["status"]> = new Set([
  "queued",
  "running",
  "waiting-reconcile",
])

/**
 * The lifecycles each operation may start from.
 *
 * Checked in the transaction that records the operation. The service checked
 * the lifecycle when the button was pressed, so a deploy could switch traffic
 * on a Site that had been taken down in between and only fail afterwards, when
 * it came to mark itself active.
 */
const STARTABLE_LIFECYCLES: Record<SiteOperationType, readonly SiteLifecycle[]> = {
  build: ["active"],
  deploy: ["active"],
  takedown: ["active"],
  restore: ["taken-down"],
  purge: ["taken-down"],
  provision: ["active", "taken-down"],
  upload: ["active", "taken-down"],
  access: ["active", "taken-down"],
  environment: ["active", "taken-down"],
  domain: ["active", "taken-down"],
  reconcile: ["active", "taken-down", "deleting"],
}

function unfinishedOperationMessage(operation: SiteOperationRow): string {
  return operation.status === "waiting-reconcile"
    ? `a ${operation.type} for this Site needs reconciliation first`
    : `a ${operation.type} for this Site is still in progress`
}

/**
 * Must run inside a transaction that includes `siteOperations`.
 *
 * Purge excludes everything: it ends in a lifecycle nothing can be reconciled
 * from, so an operation still waiting there could never be settled again.
 */
async function assertNoConflictingOperation(
  siteId: string,
  type: SiteOperationType,
  operationId: string
): Promise<void> {
  const conflicts = (other: SiteOperationType) =>
    type === "purge" ||
    EXCLUSIVE_OPERATION_GROUPS.some((group) => group.has(type) && group.has(other))
  const busy = await getDb()
    .siteOperations.where("siteId")
    .equals(siteId)
    .filter(
      (operation) =>
        operation.id !== operationId &&
        UNFINISHED_OPERATION_STATUSES.has(operation.status) &&
        conflicts(operation.type)
    )
    .first()
  if (busy) throw new Error(unfinishedOperationMessage(busy))
}

function assertLease(input: { leaseOwner: string; leaseMs: number }): void {
  if (!input.leaseOwner.trim()) throw new Error("site operation lease owner is required")
  if (!Number.isFinite(input.leaseMs) || input.leaseMs <= 0) {
    throw new Error("site operation lease duration must be positive")
  }
}

/** Every table an operation's outcome may land in, so it lands whole or not at all. */
function siteStateTables() {
  const db = getDb()
  return [
    db.siteProjects,
    db.siteArtifacts,
    db.siteVersions,
    db.siteEnvironmentRevisions,
    db.siteDeployments,
    db.siteResources,
    db.siteOperations,
    db.siteOperationEvents,
  ]
}

export interface StartSiteOperationInput {
  id: string
  siteId: string
  type: SiteOperationType
  executionTargetKey: string
  idempotencyKey: string
  inputDigest: string
  inputPayload?: unknown
  leaseOwner: string
  leaseMs: number
  /** Refuse unless the Site is serving: this change would open an entry. */
  requiresActive?: boolean
  /** The draft a `build` fills in, created with it. */
  version?: CreateSiteVersionDraftInput
  /** The deployment a `deploy` drives, created with it. */
  deployment?: CreateSiteDeploymentInput
  /** The version an `upload` sends. */
  versionId?: string
  now?: number
}

export interface StartedSiteOperation {
  operation: SiteOperationRow
  /** `false` when this exact intent already succeeded, so nothing was started. */
  started: boolean
}

/**
 * Record an operation, the rows it drives and the caller's lease, in one
 * transaction.
 *
 * Queueing, claiming and creating the version or deployment used to be separate
 * writes. A host that stopped between two of them left a `pending` deployment
 * or a `building` version that no operation would ever finish.
 *
 * The idempotency key dedupes in-flight and completed work. A `failed` or
 * `cancelled` attempt is closed, so submitting the same intent again reopens
 * its row and the journal keeps one history per intent.
 */
export async function startSiteOperation(
  input: StartSiteOperationInput
): Promise<StartedSiteOperation> {
  assertLease(input)
  const db = getDb()
  return db.transaction("rw", siteStateTables(), async (): Promise<StartedSiteOperation> => {
    const now = input.now ?? Date.now()
    const duplicate = await db.siteOperations
      .where("idempotencyKey")
      .equals(input.idempotencyKey)
      .first()
    if (duplicate) {
      if (duplicate.inputDigest !== input.inputDigest || duplicate.type !== input.type) {
        throw new Error("site operation idempotency key was reused with different input")
      }
      if (duplicate.status === "succeeded") return { operation: duplicate, started: false }
      if (UNFINISHED_OPERATION_STATUSES.has(duplicate.status)) {
        throw new Error(unfinishedOperationMessage(duplicate))
      }
    }
    const site = await db.siteProjects.get(input.siteId)
    if (!site) throw new Error("site project not found")
    const allowed = input.requiresActive ? (["active"] as const) : STARTABLE_LIFECYCLES[input.type]
    if (!allowed.some((lifecycle) => lifecycle === site.lifecycle)) {
      throw new Error(`cannot start a ${input.type} while the Site is ${site.lifecycle}`)
    }
    const operation: SiteOperationRow = {
      id: duplicate?.id ?? input.id,
      siteId: input.siteId,
      type: input.type,
      executionTargetKey: input.executionTargetKey,
      idempotencyKey: input.idempotencyKey,
      inputDigest: input.inputDigest,
      inputPayload: input.inputPayload,
      versionId: input.version?.id ?? input.versionId,
      deploymentId: input.deployment?.id,
      status: "running",
      attemptCount: (duplicate?.attemptCount ?? 0) + 1,
      leaseOwner: input.leaseOwner,
      leaseExpiresAt: now + input.leaseMs,
      createdAt: duplicate?.createdAt ?? now,
      updatedAt: now,
    }
    await assertNoConflictingOperation(input.siteId, input.type, operation.id)
    if (input.version) await createSiteVersionDraft({ ...input.version, now })
    if (input.deployment) await createSiteDeployment({ ...input.deployment, now })
    if (input.type === "purge") await setSiteLifecycle(site.id, "deleting", now)
    await db.siteOperations.put(operation)
    await appendOperationEvent(
      operation.id,
      "queued",
      now,
      duplicate ? { message: "Retry requested" } : {}
    )
    await appendOperationEvent(operation.id, "claimed", now)
    return { operation, started: true }
  })
}

/** Must run inside a transaction that includes `siteOperations`. */
async function heldOperation(operationId: string, leaseOwner: string): Promise<SiteOperationRow> {
  const operation = await getDb().siteOperations.get(operationId)
  if (!operation) throw new Error("site operation not found")
  // Ownership alone decides. A lease that ran out but that nobody took over is
  // still this holder's: refusing it there turned finished provider work into
  // an operation nobody could account for.
  if (operation.status !== "running" || operation.leaseOwner !== leaseOwner) {
    throw new Error("site operation is not held by the active lease owner")
  }
  return operation
}

/**
 * Say that a provider write is about to be sent, before sending it.
 *
 * Refuses when the lease is gone, and renews it otherwise, so a long purge does
 * not outlive its own claim. What it stamps is the evidence recovery reads: an
 * interrupted operation without it never reached the provider, and one with it
 * must be reconciled, never repeated.
 */
export async function beginSiteProviderWrite(input: {
  operationId: string
  leaseOwner: string
  leaseMs: number
  /** Objects just confirmed absent that this write creates. See `SiteOperationRow.creates`. */
  creates?: readonly string[]
  now?: number
}): Promise<void> {
  assertLease(input)
  const db = getDb()
  await db.transaction("rw", db.siteOperations, async () => {
    const operation = await heldOperation(input.operationId, input.leaseOwner)
    const now = input.now ?? Date.now()
    await db.siteOperations.put({
      ...operation,
      providerWriteStartedAt: operation.providerWriteStartedAt ?? now,
      ...(input.creates?.length
        ? { creates: [...new Set([...(operation.creates ?? []), ...input.creates])] }
        : {}),
      leaseExpiresAt: now + input.leaseMs,
      updatedAt: now,
    })
  })
}

function isInterrupted(operation: SiteOperationRow, now: number): boolean {
  return (
    operation.status === "queued" ||
    (operation.status === "running" && (operation.leaseExpiresAt ?? 0) < now)
  )
}

/** Operations whose holder is gone: the host stopped before they finished. */
export async function listInterruptedSiteOperations(input: {
  executionTargetKey: string
  siteId?: string
  now?: number
}): Promise<SiteOperationRow[]> {
  const now = input.now ?? Date.now()
  return getDb()
    .siteOperations.where("[executionTargetKey+status]")
    .anyOf([
      [input.executionTargetKey, "queued"],
      [input.executionTargetKey, "running"],
    ])
    .filter(
      (operation) =>
        (!input.siteId || operation.siteId === input.siteId) && isInterrupted(operation, now)
    )
    .sortBy("createdAt")
}

/** When the next running operation's lease runs out, if any is running. */
export async function nextSiteLeaseExpiry(executionTargetKey: string): Promise<number | undefined> {
  const running = await getDb()
    .siteOperations.where("[executionTargetKey+status]")
    .equals([executionTargetKey, "running"])
    .toArray()
  const expiries = running.flatMap((operation) => operation.leaseExpiresAt ?? [])
  return expiries.length > 0 ? Math.min(...expiries) : undefined
}

/**
 * Take an operation nobody is working on: interrupted, or waiting for
 * reconciliation. `undefined` when someone else got there first.
 *
 * Reconciliation used to work from a list it had read, so two windows
 * reconciling one operation both wrote to the provider for it.
 */
export async function takeOverSiteOperation(input: {
  operationId: string
  leaseOwner: string
  leaseMs: number
  now?: number
}): Promise<SiteOperationRow | undefined> {
  assertLease(input)
  const db = getDb()
  return db.transaction(
    "rw",
    db.siteOperations,
    db.siteOperationEvents,
    async (): Promise<SiteOperationRow | undefined> => {
      const operation = await db.siteOperations.get(input.operationId)
      const now = input.now ?? Date.now()
      if (!operation) return undefined
      const waiting = operation.status === "waiting-reconcile"
      if (!waiting && !isInterrupted(operation, now)) return undefined
      const claimed: SiteOperationRow = {
        ...operation,
        status: "running",
        leaseOwner: input.leaseOwner,
        leaseExpiresAt: now + input.leaseMs,
        updatedAt: now,
      }
      await db.siteOperations.put(claimed)
      await appendOperationEvent(claimed.id, "claimed", now, {
        message: waiting ? "Checking the provider's state" : "Recovering an interrupted operation",
      })
      return claimed
    }
  )
}

/**
 * Finish an operation together with everything it changed locally.
 *
 * `apply` runs in the same transaction. Recording the result and closing the
 * operation used to be two writes: a stop between them left a `ready` version
 * whose build could never be settled, or a live deployment whose operation was
 * still "running".
 */
export async function completeSiteOperation<T = void>(input: {
  operationId: string
  leaseOwner: string
  apply?: () => Promise<T>
  now?: number
}): Promise<T> {
  const db = getDb()
  return db.transaction("rw", siteStateTables(), async (): Promise<T> => {
    const operation = await heldOperation(input.operationId, input.leaseOwner)
    const now = input.now ?? Date.now()
    const value = (await input.apply?.()) as T
    await db.siteOperations.put({
      ...operation,
      status: "succeeded",
      errorMessage: undefined,
      leaseOwner: undefined,
      leaseExpiresAt: undefined,
      updatedAt: now,
      completedAt: now,
    })
    await appendOperationEvent(operation.id, "succeeded", now)
    return value
  })
}

export async function markSiteOperationForReconcile(input: {
  operationId: string
  leaseOwner: string
  message: string
  /** Cloudflare's id for the request that answered with an error. */
  providerRequestId?: string
  now?: number
}): Promise<SiteOperationRow> {
  const db = getDb()
  return db.transaction(
    "rw",
    db.siteOperations,
    db.siteOperationEvents,
    async (): Promise<SiteOperationRow> => {
      const operation = await heldOperation(input.operationId, input.leaseOwner)
      const now = input.now ?? Date.now()
      const waiting: SiteOperationRow = {
        ...operation,
        status: "waiting-reconcile",
        // The first reason is why this needs reconciling; what later passes
        // found is in the events.
        errorMessage: operation.errorMessage ?? input.message,
        providerRequestId: input.providerRequestId,
        leaseOwner: undefined,
        leaseExpiresAt: undefined,
        updatedAt: now,
      }
      await db.siteOperations.put(waiting)
      await appendOperationEvent(waiting.id, "waiting-reconcile", now, {
        message: input.message,
        providerRequestId: input.providerRequestId,
      })
      return waiting
    }
  )
}

/**
 * What an operation was driving ends with it. Must run inside a
 * `siteStateTables` transaction.
 */
async function settleUnfinishedWork(
  operation: SiteOperationRow,
  message: string,
  now: number
): Promise<void> {
  const db = getDb()
  if (operation.type === "build" && operation.versionId) {
    const version = await db.siteVersions.get(operation.versionId)
    if (version?.status === "building") {
      await db.siteVersions.put({
        ...version,
        status: "failed",
        failureMessage: message,
        completedAt: now,
      })
    }
  }
  if (operation.deploymentId) {
    const deployment = await db.siteDeployments.get(operation.deploymentId)
    if (deployment?.status === "pending" || deployment?.status === "deploying") {
      await db.siteDeployments.put({
        ...deployment,
        status: "failed",
        failureMessage: message,
        updatedAt: now,
      })
    }
  }
  if (operation.type === "purge") {
    const site = await db.siteProjects.get(operation.siteId)
    if (site?.lifecycle === "deleting") await setSiteLifecycle(site.id, "taken-down", now)
  }
}

/**
 * End an operation that did not do what was asked, together with what it was
 * driving. `apply` records what did happen (an exposed Site was taken down).
 */
export async function failSiteOperation(input: {
  operationId: string
  leaseOwner: string
  message: string
  /** Cloudflare's id for the request that answered with an error. */
  providerRequestId?: string
  apply?: () => Promise<unknown>
  now?: number
}): Promise<SiteOperationRow> {
  const db = getDb()
  return db.transaction("rw", siteStateTables(), async (): Promise<SiteOperationRow> => {
    const operation = await heldOperation(input.operationId, input.leaseOwner)
    const now = input.now ?? Date.now()
    await input.apply?.()
    await settleUnfinishedWork(operation, input.message, now)
    // A takedown that closed nothing leaves no picture of what to reopen: by
    // the next one the entries may have changed.
    if (operation.type === "takedown") {
      const site = await db.siteProjects.get(operation.siteId)
      if (site?.lifecycle === "active" && site.closedEntries) {
        await db.siteProjects.put({ ...site, closedEntries: undefined })
      }
    }
    const failed: SiteOperationRow = {
      ...operation,
      status: "failed",
      errorMessage: input.message,
      providerRequestId: input.providerRequestId,
      leaseOwner: undefined,
      leaseExpiresAt: undefined,
      updatedAt: now,
      completedAt: now,
    }
    await db.siteOperations.put(failed)
    await appendOperationEvent(failed.id, "failed", now, {
      message: input.message,
      providerRequestId: input.providerRequestId,
    })
    return failed
  })
}

export async function getSiteOperation(id: string): Promise<SiteOperationRow | undefined> {
  return getDb().siteOperations.get(id)
}

export async function listSiteOperations(siteId: string): Promise<SiteOperationRow[]> {
  return getDb().siteOperations.where("siteId").equals(siteId).sortBy("createdAt")
}

/**
 * Operations across all Sites that the console's rail needs a signal for:
 * still moving, or stopped in a state the user must resolve. One index-backed
 * lookup on `status` feeds both the "running" and the "failed" rail hints.
 */
export async function listSiteOperationSignals(): Promise<SiteOperationRow[]> {
  return getDb()
    .siteOperations.where("status")
    .anyOf(["queued", "running", "failed", "waiting-reconcile"])
    .toArray()
}

/**
 * Abandon an operation that will never finish on its own.
 *
 * A `queued` operation whose claimant died, or a `waiting-reconcile` one whose
 * provider outcome reconciliation cannot determine, otherwise stays non-terminal
 * forever: the Site rail keeps pulsing "running" and the journal keeps showing
 * work in flight. `cancelled` is the terminal state for "the user gave up on
 * this attempt", and it is the only writer of that status.
 *
 * Deliberately does NOT require the lease owner — the whole point is that the
 * holder is gone. A LIVE lease is the opposite case: the holder is still
 * making provider calls, and clearing its lease let it finish anyway — the
 * journal said `cancelled` while the deployment became `active`, and the
 * holder then failed on "completed site deployment cannot fail". So a
 * `running` operation can only be abandoned once its lease has expired.
 *
 * Retrying the same input afterwards reopens this row (`startSiteOperation`):
 * the user who abandoned an uncertain attempt has accepted that its provider
 * outcome is unknown. Whatever the operation was driving is settled with it.
 */
export async function cancelSiteOperation(input: {
  operationId: string
  message: string
  now?: number
}): Promise<SiteOperationRow> {
  const db = getDb()
  return db.transaction("rw", siteStateTables(), async (): Promise<SiteOperationRow> => {
    const operation = await db.siteOperations.get(input.operationId)
    if (!operation) throw new Error("site operation not found")
    if (!UNFINISHED_OPERATION_STATUSES.has(operation.status)) {
      throw new Error("site operation has already reached a terminal state")
    }
    const now = input.now ?? Date.now()
    if (operation.status === "running" && (operation.leaseExpiresAt ?? 0) >= now) {
      throw new Error("site operation is still running and cannot be abandoned")
    }
    await settleUnfinishedWork(operation, input.message, now)
    const cancelled: SiteOperationRow = {
      ...operation,
      status: "cancelled",
      errorMessage: input.message,
      leaseOwner: undefined,
      leaseExpiresAt: undefined,
      updatedAt: now,
      completedAt: now,
    }
    await db.siteOperations.put(cancelled)
    await appendOperationEvent(cancelled.id, "cancelled", now, { message: input.message })
    return cancelled
  })
}

/**
 * Append a build-phase progress event.
 *
 * `appendOperationEvent` stays private — the journal is only trustworthy while
 * lifecycle transitions are the sole writers of the lifecycle types. This is
 * the one narrow opening: it accepts only the three `phase-*` types, and it
 * checks the lease, so a build whose lease has already been reclaimed cannot
 * keep writing progress into an operation someone else now owns.
 */
export async function appendSiteBuildPhaseEvent(input: {
  operationId: string
  leaseOwner: string
  phase: SiteBuildPhase
  outcome: "started" | "succeeded" | "failed"
  message?: string
  now?: number
}): Promise<SiteOperationEventRow | undefined> {
  const db = getDb()
  return db.transaction(
    "rw",
    db.siteOperations,
    db.siteOperationEvents,
    async (): Promise<SiteOperationEventRow | undefined> => {
      const operation = await db.siteOperations.get(input.operationId)
      if (!operation || operation.leaseOwner !== input.leaseOwner) return undefined
      return appendOperationEvent(
        input.operationId,
        `phase-${input.outcome}` as SiteOperationEventType,
        input.now ?? Date.now(),
        { message: input.message, phase: input.phase }
      )
    }
  )
}

export async function putSiteBuildLog(
  input: Omit<SiteBuildLogRow, "createdAt"> & { now?: number }
): Promise<SiteBuildLogRow> {
  const { now, ...rest } = input
  const row: SiteBuildLogRow = { ...rest, createdAt: now ?? Date.now() }
  await getDb().siteBuildLogs.put(row)
  return row
}

/** One row per phase for a version, install before build. */
export async function listSiteBuildLogs(versionId: string): Promise<SiteBuildLogRow[]> {
  const rows = await getDb().siteBuildLogs.where("versionId").equals(versionId).toArray()
  const order: Record<SiteBuildLogRow["phase"], number> = { install: 0, build: 1 }
  return rows.sort((left, right) => order[left.phase] - order[right.phase])
}

export async function listSiteOperationEvents(
  operationId: string
): Promise<SiteOperationEventRow[]> {
  return getDb().siteOperationEvents.where("operationId").equals(operationId).sortBy("sequence")
}

type CreateSiteDeploymentInput = Pick<
  SiteDeploymentRow,
  "id" | "siteId" | "versionId" | "environmentRevisionId"
> & { now?: number }

export async function createSiteDeployment(
  input: CreateSiteDeploymentInput
): Promise<SiteDeploymentRow> {
  const db = getDb()
  return db.transaction(
    "rw",
    db.siteProjects,
    db.siteVersions,
    db.siteEnvironmentRevisions,
    db.siteDeployments,
    async (): Promise<SiteDeploymentRow> => {
      const site = await db.siteProjects.get(input.siteId)
      if (!site || site.lifecycle === "deleted" || site.lifecycle === "deleting") {
        throw new Error("deployable site project not found")
      }
      const version = await db.siteVersions.get(input.versionId)
      if (!version || version.siteId !== input.siteId || version.status !== "ready") {
        throw new Error("site deployment requires a ready version")
      }
      const environment = await db.siteEnvironmentRevisions.get(input.environmentRevisionId)
      if (!environment || environment.siteId !== input.siteId) {
        throw new Error("site deployment environment revision not found")
      }
      const now = input.now ?? Date.now()
      const row: SiteDeploymentRow = {
        id: input.id,
        siteId: input.siteId,
        versionId: input.versionId,
        environmentRevisionId: input.environmentRevisionId,
        status: "pending",
        createdAt: now,
        updatedAt: now,
      }
      await db.siteDeployments.add(row)
      return row
    }
  )
}

/**
 * Record that Cloudflare accepted the deployment, before anything else runs.
 *
 * The provider deployment ID is the receipt. Without it a later read failing
 * (the workers.dev subdomain lookup returning 403) filed an accepted
 * deployment as `failed`, reconciliation had nothing to look at, and a retry
 * deployed the same version a second time.
 */
export async function markSiteDeploymentAccepted(input: {
  deploymentId: string
  providerDeploymentId: string
  now?: number
}): Promise<SiteDeploymentRow> {
  const db = getDb()
  return db.transaction("rw", db.siteDeployments, async (): Promise<SiteDeploymentRow> => {
    const deployment = await db.siteDeployments.get(input.deploymentId)
    if (!deployment) throw new Error("site deployment not found")
    if (deployment.status !== "pending" && deployment.status !== "deploying") {
      throw new Error("site deployment cannot be accepted from its current status")
    }
    const updated: SiteDeploymentRow = {
      ...deployment,
      status: "deploying",
      providerDeploymentId: input.providerDeploymentId,
      updatedAt: input.now ?? Date.now(),
    }
    await db.siteDeployments.put(updated)
    return updated
  })
}

export async function markSiteDeploymentActive(input: {
  deploymentId: string
  providerDeploymentId: string
  /** Absent when no entry has a URL of its own (only wildcard routes). */
  productionUrl?: string
  entryVerification?: SiteEntryVerification
  now?: number
}): Promise<SiteDeploymentRow> {
  const db = getDb()
  return db.transaction(
    "rw",
    db.siteProjects,
    db.siteDeployments,
    async (): Promise<SiteDeploymentRow> => {
      const deployment = await db.siteDeployments.get(input.deploymentId)
      if (!deployment) throw new Error("site deployment not found")
      if (!["pending", "deploying"].includes(deployment.status)) {
        throw new Error("site deployment cannot become active from its current status")
      }
      const site = await db.siteProjects.get(deployment.siteId)
      if (site?.lifecycle !== "active") {
        throw new Error("a deployment cannot become active on a Site that is not active")
      }
      const now = input.now ?? Date.now()
      await db.siteDeployments.bulkPut(
        (await activeSiteDeployments(deployment.siteId))
          .filter((candidate) => candidate.id !== deployment.id)
          .map((candidate) => ({ ...candidate, status: "superseded", updatedAt: now }))
      )
      // Entries are open again as this deployment found them; what an abandoned
      // takedown had recorded is no longer what a restore should reopen.
      if (site.closedEntries) await db.siteProjects.put({ ...site, closedEntries: undefined })
      const updated: SiteDeploymentRow = {
        ...deployment,
        status: "active",
        providerDeploymentId: input.providerDeploymentId,
        productionUrl: input.productionUrl,
        failureMessage: undefined,
        ...(input.entryVerification ? { entryVerification: input.entryVerification } : {}),
        updatedAt: now,
      }
      await db.siteDeployments.put(updated)
      return updated
    }
  )
}

/** Replace the recorded entry check of a deployment (a later "check again"). */
export async function setSiteDeploymentEntryVerification(
  deploymentId: string,
  entryVerification: SiteEntryVerification,
  now = Date.now()
): Promise<SiteDeploymentRow> {
  const db = getDb()
  const deployment = await db.siteDeployments.get(deploymentId)
  if (!deployment) throw new Error("site deployment not found")
  const updated: SiteDeploymentRow = {
    ...deployment,
    entryVerification,
    updatedAt: now,
  }
  await db.siteDeployments.put(updated)
  return updated
}

async function activeSiteDeployments(siteId: string): Promise<SiteDeploymentRow[]> {
  return getDb()
    .siteDeployments.where("siteId")
    .equals(siteId)
    .filter((row) => row.status === "active")
    .toArray()
}

/** Point the live deployment at another address after its entries changed. */
export async function setLiveSiteProductionUrl(
  siteId: string,
  productionUrl: string | undefined,
  now = Date.now()
): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.siteDeployments, async () => {
    await db.siteDeployments.bulkPut(
      (await activeSiteDeployments(siteId)).map((row) => ({
        ...row,
        productionUrl,
        updatedAt: now,
      }))
    )
  })
}

/**
 * Remember the entries a takedown is about to close.
 *
 * Merged into what an earlier attempt recorded: a retry reads entries the
 * first attempt already closed, and would otherwise record them as never open.
 */
export async function recordSiteClosedEntries(
  siteId: string,
  entries: SiteClosedEntries
): Promise<SiteClosedEntries> {
  const db = getDb()
  return db.transaction("rw", db.siteProjects, async (): Promise<SiteClosedEntries> => {
    const site = await db.siteProjects.get(siteId)
    if (!site) throw new Error("site project not found")
    const earlier = site.closedEntries
    const merged: SiteClosedEntries = earlier
      ? {
          takenAt: earlier.takenAt,
          workersDev: {
            enabled: earlier.workersDev.enabled || entries.workersDev.enabled,
            previewsEnabled:
              earlier.workersDev.previewsEnabled || entries.workersDev.previewsEnabled,
          },
          domains: [
            ...earlier.domains,
            ...entries.domains.filter(
              (domain) => !earlier.domains.some((row) => row.hostname === domain.hostname)
            ),
          ],
          routes: [
            ...earlier.routes,
            ...entries.routes.filter(
              (route) =>
                !earlier.routes.some(
                  (row) => row.zoneId === route.zoneId && row.pattern === route.pattern
                )
            ),
          ],
        }
      : entries
    await db.siteProjects.put({ ...site, closedEntries: merged })
    return merged
  })
}

/** A domain removed while the Site is down must not come back with a restore. */
export async function forgetSiteClosedDomain(siteId: string, hostname: string): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.siteProjects, async () => {
    const site = await db.siteProjects.get(siteId)
    if (!site?.closedEntries) return
    await db.siteProjects.put({
      ...site,
      closedEntries: {
        ...site.closedEntries,
        domains: site.closedEntries.domains.filter((row) => row.hostname !== hostname),
      },
    })
  })
}

/**
 * The Site no longer serves: its lifecycle and its live deployment change
 * together.
 *
 * `exposed` names the deployment whose entry check failed when that is why the
 * Site went down. It may be one that never became active locally; Cloudflare
 * still routes to it, so it is the one a restore brings back.
 */
export async function recordSiteTakedown(input: {
  siteId: string
  exposed?: { deploymentId: string; entryVerification: SiteEntryVerification; message: string }
  now?: number
}): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.siteProjects, db.siteDeployments, async () => {
    const now = input.now ?? Date.now()
    const site = await db.siteProjects.get(input.siteId)
    if (site?.lifecycle === "active") await setSiteLifecycle(site.id, "taken-down", now)
    const exposed = input.exposed
      ? await db.siteDeployments.get(input.exposed.deploymentId)
      : undefined
    await db.siteDeployments.bulkPut(
      (await activeSiteDeployments(input.siteId))
        .filter((row) => row.id !== exposed?.id)
        .map((row) => ({ ...row, status: exposed ? "superseded" : "taken-down", updatedAt: now }))
    )
    if (exposed && input.exposed) {
      await db.siteDeployments.put({
        ...exposed,
        status: "taken-down",
        entryVerification: input.exposed.entryVerification,
        failureMessage: input.exposed.message,
        updatedAt: now,
      })
    }
  })
}

/** The taken-down deployment Cloudflare still routes to, if Cognia made it. */
export async function findRestorableSiteDeployment(
  siteId: string,
  providerDeploymentId: string
): Promise<SiteDeploymentRow | undefined> {
  const rows = await getDb()
    .siteDeployments.where("siteId")
    .equals(siteId)
    .filter(
      (row) => row.status === "taken-down" && row.providerDeploymentId === providerDeploymentId
    )
    .toArray()
  return rows.sort((left, right) => right.updatedAt - left.updatedAt)[0]
}

/**
 * The Site serves again: its lifecycle, the deployment that was serving and the
 * record of what was closed change together.
 *
 * Takedown closes entry points; it never changes which version Cloudflare
 * routes to. The deployment to reactivate is the one whose receipt is the
 * provider's current deployment — if something else was deployed out of band,
 * nothing is marked live rather than the wrong thing.
 */
export async function recordSiteRestore(input: {
  siteId: string
  deploymentId?: string
  productionUrl?: string
  entryVerification?: SiteEntryVerification
  now?: number
}): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.siteProjects, db.siteDeployments, async () => {
    const now = input.now ?? Date.now()
    const site = await setSiteLifecycle(input.siteId, "active", now)
    await db.siteProjects.put({ ...site, closedEntries: undefined })
    const deployment = input.deploymentId
      ? await db.siteDeployments.get(input.deploymentId)
      : undefined
    if (!deployment) return
    await db.siteDeployments.put({
      ...deployment,
      status: "active",
      productionUrl: input.productionUrl,
      failureMessage: undefined,
      entryVerification: input.entryVerification,
      updatedAt: now,
    })
  })
}

export async function listSiteDeployments(siteId: string): Promise<SiteDeploymentRow[]> {
  return getDb().siteDeployments.where("siteId").equals(siteId).reverse().sortBy("updatedAt")
}

/**
 * Every currently-serving deployment across all Sites.
 *
 * The console's Site rail needs one signal per row — is it live, and at which
 * version — but the per-Site tables are only loaded for the selected Site.
 * Index-backed on `status`, so this stays one lookup regardless of history.
 */
export async function listActiveSiteDeployments(): Promise<SiteDeploymentRow[]> {
  return getDb().siteDeployments.where("status").equals("active").toArray()
}

export async function getSiteDeployment(id: string): Promise<SiteDeploymentRow | undefined> {
  return getDb().siteDeployments.get(id)
}

/**
 * Rows of other Sites that stand for the same provider object.
 *
 * The ledger is per Site, but one database can be `managed` by the Site that
 * created it and `shared` by another. Bucket names are only unique within an
 * account, so the account is part of the identity.
 */
async function otherSiteReferences(
  resource: Pick<SiteResourceRow, "siteId" | "provider" | "kind" | "providerResourceId">
): Promise<Array<{ site: SiteProjectRow; resource: SiteResourceRow }>> {
  const db = getDb()
  const owner = await db.siteProjects.get(resource.siteId)
  const rows = await db.siteResources
    .where("[provider+kind+providerResourceId]")
    .equals([resource.provider, resource.kind, resource.providerResourceId])
    .filter((row) => row.siteId !== resource.siteId && row.status !== "deleted")
    .toArray()
  const references: Array<{ site: SiteProjectRow; resource: SiteResourceRow }> = []
  for (const row of rows) {
    const site = await db.siteProjects.get(row.siteId)
    if (
      site &&
      site.lifecycle !== "deleted" &&
      site.providerConfig.accountId === owner?.providerConfig.accountId
    ) {
      references.push({ site, resource: row })
    }
  }
  return references
}

export async function recordSiteResource(
  input: Omit<SiteResourceRow, "status" | "createdAt" | "updatedAt"> & {
    status?: SiteResourceRow["status"]
    now?: number
  }
): Promise<SiteResourceRow> {
  const db = getDb()
  return db.transaction(
    "rw",
    db.siteProjects,
    db.siteResources,
    async (): Promise<SiteResourceRow> => {
      const now = input.now ?? Date.now()
      const existing = await db.siteResources.get(input.id)
      if (existing) {
        if (existing.ownership !== input.ownership) {
          throw new Error("site resource ownership is immutable")
        }
        if (
          existing.provider !== input.provider ||
          existing.kind !== input.kind ||
          existing.providerResourceId !== input.providerResourceId ||
          existing.siteId !== input.siteId
        ) {
          throw new Error("site resource identity is immutable")
        }
        const updated: SiteResourceRow = {
          ...existing,
          displayName: input.displayName ?? existing.displayName,
          metadata: input.metadata ? { ...input.metadata } : existing.metadata,
          dependencies: [...input.dependencies],
          status: input.status ?? existing.status,
          updatedAt: now,
        }
        await db.siteResources.put(updated)
        return updated
      }
      if (!(await db.siteProjects.get(input.siteId))) throw new Error("site project not found")
      // The other half of `claimSiteResourceDeletion`: once a purge has claimed
      // the object, no Site may start depending on it.
      const leaving = (await otherSiteReferences(input)).find(
        (reference) => reference.resource.status === "deleting"
      )
      if (leaving) throw new Error(`Site "${leaving.site.name}" is deleting this resource`)
      const row: SiteResourceRow = {
        id: input.id,
        siteId: input.siteId,
        provider: input.provider,
        kind: input.kind,
        providerResourceId: input.providerResourceId,
        displayName: input.displayName,
        metadata: input.metadata ? { ...input.metadata } : undefined,
        ownership: input.ownership,
        status: input.status ?? "active",
        dependencies: [...input.dependencies],
        createdAt: now,
        updatedAt: now,
      }
      await db.siteResources.add(row)
      return row
    }
  )
}

/**
 * Decide whether a managed resource may be deleted at the provider, and claim
 * it in the same transaction.
 *
 * Purge looked only at its own Site's ledger, so clearing the Site that created
 * a database deleted it under another Site that shared it. A resource somebody
 * else still references is handed over instead: it stays at the provider, and
 * `metadata.retainedBy` names who keeps it.
 */
export async function claimSiteResourceDeletion(
  id: string,
  now = Date.now()
): Promise<{ claimed: boolean; retainedBy: string[] }> {
  const db = getDb()
  return db.transaction("rw", db.siteProjects, db.siteResources, async () => {
    const resource = await db.siteResources.get(id)
    if (!resource) throw new Error("site resource not found")
    const retainedBy = (await otherSiteReferences(resource)).map(({ site }) => site.name)
    await db.siteResources.put(
      retainedBy.length > 0
        ? {
            ...resource,
            status: "orphaned",
            metadata: { ...resource.metadata, retainedBy: retainedBy.join(", ") },
            updatedAt: now,
          }
        : { ...resource, status: "deleting", updatedAt: now }
    )
    return { claimed: retainedBy.length === 0, retainedBy }
  })
}

/** Which other Sites keep each of this Site's managed resources alive, by resource id. */
export async function listSharedSiteResources(siteId: string): Promise<Record<string, string[]>> {
  const managed = await getDb()
    .siteResources.where("siteId")
    .equals(siteId)
    .filter((row) => row.ownership === "managed" && row.status !== "deleted")
    .toArray()
  const shared: Record<string, string[]> = {}
  for (const resource of managed) {
    const references = await otherSiteReferences(resource)
    if (references.length > 0) shared[resource.id] = references.map(({ site }) => site.name)
  }
  return shared
}

/** Drop a row for something that turned out never to exist at the provider. */
export async function forgetSiteResource(id: string): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.siteResources, db.syncTombstones, async () => {
    await recordTombstones("siteResources", [id], Date.now())
    await db.siteResources.delete(id)
  })
}

export async function getSiteResource(id: string): Promise<SiteResourceRow | undefined> {
  return getDb().siteResources.get(id)
}

export async function listSiteResources(siteId: string): Promise<SiteResourceRow[]> {
  return getDb().siteResources.where("siteId").equals(siteId).sortBy("createdAt")
}

export async function setSiteResourceStatus(
  id: string,
  status: SiteResourceRow["status"],
  now = Date.now()
): Promise<SiteResourceRow> {
  const db = getDb()
  const resource = await db.siteResources.get(id)
  if (!resource) throw new Error("site resource not found")
  const updated = { ...resource, status, updatedAt: now }
  await db.siteResources.put(updated)
  return updated
}

export async function updateSiteVisitorPolicy(
  id: string,
  visitorPolicy: SiteProjectRow["visitorPolicy"],
  now = Date.now()
): Promise<SiteProjectRow> {
  const db = getDb()
  const site = await db.siteProjects.get(id)
  if (!site || site.lifecycle === "deleted" || site.lifecycle === "deleting") {
    throw new Error("active site project not found")
  }
  const updated = { ...site, visitorPolicy, updatedAt: now }
  await db.siteProjects.put(updated)
  return updated
}

/**
 * Record what this host knows about the provider credential.
 *
 * Deliberately does not bump `updatedAt`: every other writer does, and
 * `listSiteProjects` orders the rail by it — a token verification is not a
 * change to the Site that should reorder the list.
 */
export async function setSiteProviderTokenState(
  siteId: string,
  state: SiteProviderTokenState
): Promise<void> {
  const db = getDb()
  const site = await db.siteProjects.get(siteId)
  if (!site) return
  await db.siteProjects.put({ ...site, providerTokenState: state })
}

export async function updateSiteAuthoringPolicy(
  id: string,
  actorAccountId: string,
  authoringPolicy: SiteProjectRow["authoringPolicy"],
  now = Date.now()
): Promise<SiteProjectRow> {
  const db = getDb()
  const site = await db.siteProjects.get(id)
  if (!site || site.lifecycle === "deleted" || site.lifecycle === "deleting") {
    throw new Error("active site project not found")
  }
  if (site.authoringPolicy.ownerAccountId !== actorAccountId) {
    throw new Error("only the Site owner can change authoring access")
  }
  const ownerAccountId = authoringPolicy.ownerAccountId.trim()
  if (!ownerAccountId) throw new Error("Site owner account id is required")
  const normalize = (values: string[]) => [
    ...new Set(
      values.map((value) => value.trim()).filter((value) => value && value !== ownerAccountId)
    ),
  ]
  const updated: SiteProjectRow = {
    ...site,
    authoringPolicy: {
      ownerAccountId,
      editorAccountIds: normalize(authoringPolicy.editorAccountIds),
      deployerAccountIds: normalize(authoringPolicy.deployerAccountIds),
    },
    updatedAt: now,
  }
  await db.siteProjects.put(updated)
  return updated
}

/**
 * Whether anything of this Site may exist at the provider.
 *
 * An abandoned operation counts once it had started writing: nobody confirmed
 * what became of it.
 */
export function siteHasProviderFootprint(input: {
  resources: readonly Pick<SiteResourceRow, "ownership" | "status">[]
  operations: readonly Pick<SiteOperationRow, "status" | "providerWriteStartedAt">[]
}): boolean {
  return (
    input.resources.some((row) => row.ownership === "managed" && row.status !== "deleted") ||
    input.operations.some(
      (row) => row.status === "cancelled" && row.providerWriteStartedAt !== undefined
    )
  )
}

/**
 * Edit the provider configuration.
 *
 * `zoneId` and `accessTeamName` can change at any time. The account and Worker
 * name identify every row already recorded in `siteResources`, so once anything
 * exists at the provider, rewriting them would orphan the Worker, its versions,
 * its domains and its Access application while Cognia went on reporting them as
 * managed. Until then they are only what somebody typed, and a typo used to
 * leave a draft that could be neither fixed nor removed.
 *
 * Owner-only, matching `canAuthorSite(..., "manage")`.
 */
export async function updateSiteProviderConfig(
  id: string,
  actorAccountId: string,
  patch: Partial<SiteProjectRow["providerConfig"]>,
  now = Date.now()
): Promise<SiteProjectRow> {
  const db = getDb()
  return db.transaction(
    "rw",
    db.siteProjects,
    db.siteResources,
    db.siteOperations,
    async (): Promise<SiteProjectRow> => {
      const site = await db.siteProjects.get(id)
      if (!site || site.lifecycle === "deleted" || site.lifecycle === "deleting") {
        throw new Error("active site project not found")
      }
      if (site.authoringPolicy.ownerAccountId !== actorAccountId) {
        throw new Error("only the Site owner can change provider configuration")
      }
      const providerConfig = normalizeProviderConfig({ ...site.providerConfig, ...patch })
      if (
        providerConfig.accountId !== site.providerConfig.accountId ||
        providerConfig.workerName !== site.providerConfig.workerName
      ) {
        const [resources, operations] = await Promise.all([
          db.siteResources.where("siteId").equals(id).toArray(),
          db.siteOperations.where("siteId").equals(id).toArray(),
        ])
        if (
          resources.some((row) => row.status !== "deleted") ||
          siteHasProviderFootprint({ resources, operations }) ||
          operations.some((row) => UNFINISHED_OPERATION_STATUSES.has(row.status))
        ) {
          throw new Error("the Cloudflare account and Worker cannot change once the Site uses them")
        }
        await assertWorkerUnclaimed(id, site.provider, providerConfig)
      }
      const updated: SiteProjectRow = { ...site, providerConfig, updatedAt: now }
      await db.siteProjects.put(updated)
      return updated
    }
  )
}

const LIFECYCLE_TRANSITIONS: Record<SiteLifecycle, readonly SiteLifecycle[]> = {
  active: ["taken-down"],
  "taken-down": ["active", "deleting"],
  // A definite provider failure rolls deletion back to a retryable state.
  // Uncertain mutations stay in `deleting` until reconciliation resolves them.
  deleting: ["taken-down", "deleted"],
  deleted: [],
}

export async function setSiteLifecycle(
  id: string,
  lifecycle: SiteLifecycle,
  now = Date.now()
): Promise<SiteProjectRow> {
  const db = getDb()
  const current = await db.siteProjects.get(id)
  if (!current) throw new Error("site project not found")
  if (!LIFECYCLE_TRANSITIONS[current.lifecycle].includes(lifecycle)) {
    throw new Error(`invalid site lifecycle transition: ${current.lifecycle} -> ${lifecycle}`)
  }
  const updated = { ...current, lifecycle, updatedAt: now }
  await db.siteProjects.put(updated)
  return updated
}

/**
 * Refuse to forget a Site that something still depends on. It may be one whose
 * purge finished, or a draft that never reached the provider: a draft needs no
 * token and no takedown, because there is nothing to take down.
 */
export async function assertSiteMetadataDeletable(siteId: string): Promise<void> {
  const db = getDb()
  const site = await db.siteProjects.get(siteId)
  if (!site) throw new Error("site project not found")
  const resources = await db.siteResources.where("siteId").equals(siteId).toArray()
  const operations = await db.siteOperations.where("siteId").equals(siteId).toArray()
  if (operations.some((operation) => UNFINISHED_OPERATION_STATUSES.has(operation.status))) {
    throw new Error("site metadata cannot be deleted while operations remain")
  }
  if (site.lifecycle !== "deleted") {
    if (siteHasProviderFootprint({ resources, operations })) {
      throw new Error("site must complete its deletion lifecycle")
    }
    return
  }
  // `orphaned` is what a purge handed over on purpose: a Worker that was here
  // before the Site, what lives inside it, a database another Site shares. None
  // of it is left to delete.
  if (
    resources.some(
      (row) => row.ownership === "managed" && !["deleted", "orphaned"].includes(row.status)
    )
  ) {
    throw new Error("site metadata cannot be deleted while managed resources remain")
  }
}

/** Remove every row of a Site. See {@link assertSiteMetadataDeletable}. */
export async function deleteSiteProjectMetadata(id: string): Promise<void> {
  const db = getDb()
  await db.transaction(
    "rw",
    [
      db.siteProjects,
      db.siteVersions,
      db.siteArtifacts,
      db.siteEnvironmentRevisions,
      db.siteDeployments,
      db.siteResources,
      db.siteOperations,
      db.siteOperationEvents,
      db.siteBuildLogs,
      // A paired client mirrors every table below but the logs and archives
      // (`lib/sites/sync/sync-handlers.ts`); each deletion it would otherwise
      // never learn about is tombstoned in this transaction.
      db.syncTombstones,
    ],
    async (): Promise<void> => {
      const site = await db.siteProjects.get(id)
      if (!site) return
      await assertSiteMetadataDeletable(id)
      const operations = await db.siteOperations.where("siteId").equals(id).toArray()
      const versions = await db.siteVersions.where("siteId").equals(id).toArray()
      const eventIds = (
        await Promise.all(
          operations.map(
            (row) =>
              db.siteOperationEvents.where("operationId").equals(row.id).primaryKeys() as Promise<
                string[]
              >
          )
        )
      ).flat()
      const deploymentIds = (await db.siteDeployments
        .where("siteId")
        .equals(id)
        .primaryKeys()) as string[]
      const environmentIds = (await db.siteEnvironmentRevisions
        .where("siteId")
        .equals(id)
        .primaryKeys()) as string[]
      const resourceIds = (await db.siteResources
        .where("siteId")
        .equals(id)
        .primaryKeys()) as string[]
      const at = Date.now()
      await recordTombstones("siteOperationEvents", eventIds, at)
      await recordTombstones(
        "siteOperations",
        operations.map((row) => row.id),
        at
      )
      await recordTombstones("siteDeployments", deploymentIds, at)
      await recordTombstones("siteEnvironmentRevisions", environmentIds, at)
      await recordTombstones(
        "siteVersions",
        versions.map((row) => row.id),
        at
      )
      await recordTombstones("siteResources", resourceIds, at)
      await recordTombstones("siteProjects", [id], at)
      await db.siteOperationEvents.bulkDelete(eventIds)
      await db.siteBuildLogs.where("siteId").equals(id).delete()
      await db.siteOperations.where("siteId").equals(id).delete()
      await db.siteDeployments.where("siteId").equals(id).delete()
      await db.siteEnvironmentRevisions.where("siteId").equals(id).delete()
      await db.siteVersions.where("siteId").equals(id).delete()
      await db.siteResources.where("siteId").equals(id).delete()
      for (const digest of new Set(
        versions.flatMap((row) => (row.artifactDigest ? [row.artifactDigest] : []))
      )) {
        const references = await db.siteVersions.where("artifactDigest").equals(digest).count()
        if (references === 0) await db.siteArtifacts.delete(digest)
      }
      await db.siteProjects.delete(id)
    }
  )
}

/* ------------------------------------------------------- paired overview */

/**
 * The newest operations across every Site, newest first.
 *
 * The phone's overview shows what each Site did last without loading every
 * Site's whole journal; `createdAt` is indexed, so this reads `limit` rows.
 */
export async function listRecentSiteOperations(limit: number): Promise<SiteOperationRow[]> {
  return getDb().siteOperations.orderBy("createdAt").reverse().limit(limit).toArray()
}

/** The versions with these ids that exist, in no particular order. */
export async function listSiteVersionsByIds(ids: readonly string[]): Promise<SiteVersionRow[]> {
  if (ids.length === 0) return []
  const rows = await getDb().siteVersions.bulkGet([...ids])
  return rows.filter((row): row is SiteVersionRow => row !== undefined)
}
