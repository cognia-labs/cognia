import Dexie, { type Table } from "dexie"

import { loggers } from "@cognia/logging"
import {
  parseCatalogSnapshotInSteps,
  type CatalogRevision,
  type CatalogContribution,
  type CatalogSnapshot,
  type ModelAlias,
  type ModelDefinition,
  type ProviderDefinition,
  type ProviderOffering,
} from "@cognia/provider-types/model-catalog"
import type {
  ProviderModelCandidate,
  ProviderModelFreshness,
  ProviderModelSource,
  ProviderOperationCell,
  ProviderOperationId,
} from "@cognia/provider-types"
import {
  InMemoryCatalogRepository,
  type CatalogProviderFilter,
  type CatalogRepository,
  type CatalogSearchQuery,
} from "@cognia/provider-core/providers/catalog-repository"
import { withNamedLock } from "@/lib/locks/named-lock"

import {
  captureDatabaseScope,
  getDb,
  withDbReadRetry,
  withDbReopenRetry,
  type CogniaDB,
  type DatabaseScopeSnapshot,
} from "./schema"

export interface ProviderCatalogRevisionRow extends CatalogRevision {
  status: "staged" | "active" | "previous"
  providerCount: number
  modelCount: number
  offeringCount: number
  aliasCount: number
}

export type ProviderCatalogProviderRow = ProviderDefinition & { revisionId: string }
export type ProviderCatalogModelRow = ModelDefinition & { revisionId: string }
export type ProviderCatalogOfferingRow = ProviderOffering & { revisionId: string }
export type ProviderCatalogAliasRow = ModelAlias & { revisionId: string }

export interface ProviderCatalogStateRow {
  id: "singleton"
  activeRevisionId?: string
  previousRevisionId?: string
  stagedRevisionIds: string[]
}

/**
 * What one deployment × account can reach right now (ADR-0163). Keyed by
 * deployment AND account: a key rotation or an organisation switch changes
 * what is listed, so rows are never aggregated per provider.
 */
export interface ProviderConnectionInventoryRow {
  id: string
  deploymentRef: string
  providerRef: string
  status: "unknown" | "healthy" | "degraded" | "unavailable"
  checkedAt: number
  availableUpstreamIds: string[]
  normalizedError?: string
  /** Account the listing was taken under (credential affinity, never the key). */
  accountRef?: string
  /** The full listing, when a `models.list` produced one. */
  models?: ProviderModelCandidate[]
  source?: ProviderModelSource
  freshness?: ProviderModelFreshness
  /** After this instant the listing is stale and a caller should re-list. */
  expiresAt?: number
}

/** One operation cell of one deployment × account, as last computed. */
export interface ProviderOperationSnapshotRow {
  id: string
  providerId: string
  deploymentRef: string
  accountRef: string
  operationId: ProviderOperationId
  cell: ProviderOperationCell
  computedAt: number
  expiresAt?: number
}

export function operationSnapshotId(input: {
  deploymentRef: string
  accountRef: string
  operationId: string
}): string {
  return `${input.deploymentRef}#${input.accountRef}#${input.operationId}`
}

const CATALOG_STATE_ID = "singleton" as const

function withoutRevision<T extends { revisionId: string }>(document: T): Omit<T, "revisionId"> {
  const { revisionId: _revisionId, ...value } = document
  return value
}

/**
 * Rows per write transaction. A revision is about 16,000 rows, and IndexedDB
 * works through a transaction that size before any write queued behind it, so
 * writing one whole stalled every other write in the app for over a second.
 */
const CATALOG_WRITE_BATCH = 100

/**
 * Pause after each batch. Without it the next batch is queued at once, and work
 * made of many small writes, such as starting the plugins, waits for one batch
 * per write and ends no sooner than the catalog does.
 */
const CATALOG_WRITE_PAUSE_MS = 15

/** A hidden window's timers fire once a second or less, and nobody waits on it. */
function isWindowHidden(): boolean {
  return globalThis.document?.visibilityState === "hidden"
}

async function inBatches<T>(
  items: readonly T[],
  write: (batch: T[]) => Promise<unknown>
): Promise<void> {
  for (let at = 0; at < items.length; at += CATALOG_WRITE_BATCH) {
    await write(items.slice(at, at + CATALOG_WRITE_BATCH))
    if (isWindowHidden()) continue
    await new Promise((resume) => setTimeout(resume, CATALOG_WRITE_PAUSE_MS))
  }
}

/** Let input and painting through between two steps of checking a revision. */
async function pauseBetweenSteps(): Promise<void> {
  if (!isWindowHidden()) await new Promise((resume) => setTimeout(resume, 0))
}

type CatalogDocumentRow =
  | ProviderCatalogProviderRow
  | ProviderCatalogModelRow
  | ProviderCatalogOfferingRow
  | ProviderCatalogAliasRow
type CatalogDocumentTable = Table<CatalogDocumentRow, [string, string]>

function documentTables(db: CogniaDB) {
  return {
    providers: db.providerCatalogProviders as unknown as CatalogDocumentTable,
    models: db.providerCatalogModels as unknown as CatalogDocumentTable,
    offerings: db.providerCatalogOfferings as unknown as CatalogDocumentTable,
    aliases: db.providerCatalogAliases as unknown as CatalogDocumentTable,
  }
}

/** Run one step against the open database. */
type CatalogStep = <T>(step: (db: CogniaDB) => Promise<T>) => Promise<T>

/**
 * Batched writes give up the single transaction that used to keep two windows
 * apart, so a revision is staged, switched or pruned under one lock.
 *
 * They also span seconds, and registering plugin tables closes and reopens the
 * shared connection meanwhile. Each step takes a fresh handle and runs again if
 * its connection went away; a switched or locked account ends the work instead.
 */
function withCatalogLock<T>(task: (run: CatalogStep) => Promise<T>): Promise<T> {
  const scope = captureDatabaseScope()
  const run: CatalogStep = (step) =>
    withDbReopenRetry(async () => {
      scope.assertActive()
      return step(getDb())
    })
  return withNamedLock(`cognia:provider-catalog:${scope.databaseName}`, () => task(run), {
    allowInProcess: true,
    waitMs: 30_000,
  })
}

const DOCUMENT_KINDS = ["providers", "models", "offerings", "aliases"] as const

async function deleteRevisionDocuments(run: CatalogStep, revisionId: string): Promise<void> {
  for (const kind of DOCUMENT_KINDS) {
    const keys = await run((db) =>
      documentTables(db)[kind].where("revisionId").equals(revisionId).primaryKeys()
    )
    await inBatches(keys, (batch) => run((db) => documentTables(db)[kind].bulkDelete(batch)))
  }
}

/**
 * Validate and stage a complete catalog revision. Its documents are written in
 * batches and stay unreachable until the last, short transaction records the
 * revision, so an interrupted write leaves the active catalog as it was.
 */
export async function stageCatalogRevision(snapshot: CatalogSnapshot): Promise<void> {
  const parsed = await parseCatalogSnapshotInSteps(snapshot, pauseBetweenSteps)
  if (!parsed.ok) {
    throw new Error(`catalog revision failed validation: ${parsed.errors.join("; ")}`)
  }
  if (parsed.value.revision.integrity !== "verified") {
    throw new Error("catalog revision integrity must be verified before staging")
  }

  const value = parsed.value
  const revisionId = value.revision.id
  await withCatalogLock(async (run) => {
    await deleteRevisionDocuments(run, revisionId)
    for (const kind of DOCUMENT_KINDS) {
      const documents: readonly Omit<CatalogDocumentRow, "revisionId">[] = value[kind]
      await inBatches(documents, (batch) =>
        run((db) =>
          documentTables(db)[kind].bulkPut(
            batch.map((document) => ({ ...document, revisionId }) as CatalogDocumentRow)
          )
        )
      )
    }
    await run((db) => {
      const tables = documentTables(db)
      return db.transaction(
        "rw",
        [...Object.values(tables), db.providerCatalogRevisions, db.providerCatalogState],
        async () => {
          for (const kind of DOCUMENT_KINDS) {
            const written = await tables[kind].where("revisionId").equals(revisionId).count()
            if (written !== value[kind].length) {
              throw new Error(
                `catalog revision "${revisionId}" is incomplete: ${written} of ${value[kind].length} ${kind}`
              )
            }
          }
          await db.providerCatalogRevisions.put({
            ...value.revision,
            status: "staged",
            providerCount: value.providers.length,
            modelCount: value.models.length,
            offeringCount: value.offerings.length,
            aliasCount: value.aliases.length,
          })
          const state = (await db.providerCatalogState.get(CATALOG_STATE_ID)) ?? {
            id: CATALOG_STATE_ID,
            stagedRevisionIds: [],
          }
          await db.providerCatalogState.put({
            ...state,
            stagedRevisionIds: [...new Set([...state.stagedRevisionIds, revisionId])].sort(),
          })
        }
      )
    })
  })
}

/**
 * Atomically switch the active revision and retain only active + previous.
 * A failed validation/staging never reaches this path, preserving LKG. The
 * dropped revisions' documents go with {@link pruneCatalogDocuments}.
 */
export async function activateCatalogRevision(revisionId: string): Promise<void> {
  await withCatalogLock((run) =>
    run((db) =>
      db.transaction("rw", [db.providerCatalogRevisions, db.providerCatalogState], async () => {
        const next = await db.providerCatalogRevisions.get(revisionId)
        if (!next || next.status !== "staged" || next.integrity !== "verified") {
          throw new Error(`catalog revision "${revisionId}" is not verified and staged`)
        }
        const state = (await db.providerCatalogState.get(CATALOG_STATE_ID)) ?? {
          id: CATALOG_STATE_ID,
          stagedRevisionIds: [],
        }
        const previousRevisionId = state.activeRevisionId
        if (previousRevisionId) {
          await db.providerCatalogRevisions.update(previousRevisionId, { status: "previous" })
        }
        await db.providerCatalogRevisions.update(revisionId, { status: "active" })

        const retained = new Set([revisionId, previousRevisionId].filter(Boolean))
        const obsolete = (await db.providerCatalogRevisions.toArray())
          .map((revision) => revision.id)
          .filter((id) => !retained.has(id))
        await db.providerCatalogRevisions.bulkDelete(obsolete)

        await db.providerCatalogState.put({
          id: CATALOG_STATE_ID,
          activeRevisionId: revisionId,
          previousRevisionId,
          stagedRevisionIds: [],
        })
      })
    )
  )
}

/** Delete the documents no revision row names: dropped revisions and interrupted writes. */
export async function pruneCatalogDocuments(): Promise<void> {
  await withCatalogLock(async (run) => {
    const orphaned = await run(async (db) => {
      const known = new Set(await db.providerCatalogRevisions.toCollection().primaryKeys())
      const ids = new Set<string>()
      for (const table of Object.values(documentTables(db))) {
        for (const id of await table.orderBy("revisionId").uniqueKeys()) {
          if (!known.has(id as string)) ids.add(id as string)
        }
      }
      return ids
    })
    for (const id of orphaned) await deleteRevisionDocuments(run, id)
  })
}

export function getCatalogState(): Promise<ProviderCatalogStateRow | undefined> {
  return getDb().providerCatalogState.get(CATALOG_STATE_ID)
}

/**
 * Rows per read. One read of a whole table answers in a single event, which
 * unpacked thousands of rows at once and held both the page and every other
 * read behind it.
 */
const CATALOG_READ_PAGE = 500

async function readRevisionDocuments<T extends CatalogDocumentRow>(
  table: Table<T, [string, string]>,
  revisionId: string
): Promise<Omit<T, "revisionId">[]> {
  const documents: Omit<T, "revisionId">[] = []
  let after: string | typeof Dexie.minKey = Dexie.minKey
  for (;;) {
    const page: T[] = await table
      .where("[revisionId+id]")
      .between([revisionId, after], [revisionId, Dexie.maxKey], false, true)
      .limit(CATALOG_READ_PAGE)
      .toArray()
    for (const row of page) documents.push(withoutRevision(row))
    if (page.length < CATALOG_READ_PAGE) return documents
    after = page[page.length - 1].id
  }
}

export async function getCatalogSnapshot(revisionId: string): Promise<CatalogSnapshot | undefined> {
  const db = getDb()
  // One transaction, so a revision pruned by another window is read whole or not at all.
  return db.transaction(
    "r",
    [...Object.values(documentTables(db)), db.providerCatalogRevisions],
    () => readCatalogSnapshot(db, revisionId)
  )
}

async function readCatalogSnapshot(
  db: CogniaDB,
  revisionId: string
): Promise<CatalogSnapshot | undefined> {
  const revision = await db.providerCatalogRevisions.get(revisionId)
  if (!revision) return undefined
  const providers = await readRevisionDocuments(db.providerCatalogProviders, revisionId)
  const models = await readRevisionDocuments(db.providerCatalogModels, revisionId)
  const offerings = await readRevisionDocuments(db.providerCatalogOfferings, revisionId)
  const aliases = await readRevisionDocuments(db.providerCatalogAliases, revisionId)
  const {
    status: _status,
    providerCount: _providerCount,
    modelCount: _modelCount,
    offeringCount: _offeringCount,
    aliasCount: _aliasCount,
    ...catalogRevision
  } = revision
  return { revision: catalogRevision, providers, models, offerings, aliases }
}

export async function getActiveCatalogSnapshot(): Promise<CatalogSnapshot | undefined> {
  const scope = captureDatabaseScope()
  const state = await getCatalogState()
  scope.assertActive()
  return state?.activeRevisionId ? getCatalogSnapshot(state.activeRevisionId) : undefined
}

export async function putConnectionInventory(row: ProviderConnectionInventoryRow): Promise<void> {
  await getDb().providerConnectionInventory.put(row)
}

export function getConnectionInventory(
  deploymentRef: string
): Promise<ProviderConnectionInventoryRow | undefined> {
  return getDb().providerConnectionInventory.where("deploymentRef").equals(deploymentRef).first()
}

/** Replace the snapshot rows of one deployment × account with `cells`. */
export async function putOperationSnapshots(input: {
  providerId: string
  deploymentRef: string
  accountRef: string
  cells: readonly ProviderOperationCell[]
  computedAt: number
  expiresAt?: number
}): Promise<void> {
  const rows: ProviderOperationSnapshotRow[] = input.cells.map((cell) => ({
    id: operationSnapshotId({
      deploymentRef: input.deploymentRef,
      accountRef: input.accountRef,
      operationId: cell.operationId,
    }),
    providerId: input.providerId,
    deploymentRef: input.deploymentRef,
    accountRef: input.accountRef,
    operationId: cell.operationId,
    cell,
    computedAt: input.computedAt,
    ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
  }))
  const db = getDb()
  await db.transaction("rw", db.providerOperationSnapshots, async () => {
    await db.providerOperationSnapshots
      .where("deploymentRef")
      .equals(input.deploymentRef)
      .and((row) => row.accountRef === input.accountRef)
      .delete()
    await db.providerOperationSnapshots.bulkPut(rows)
  })
}

export function getOperationSnapshot(input: {
  deploymentRef: string
  accountRef: string
  operationId: string
}): Promise<ProviderOperationSnapshotRow | undefined> {
  return getDb().providerOperationSnapshots.get(operationSnapshotId(input))
}

/** Every snapshot of a provider, optionally narrowed to one deployment. */
export function listOperationSnapshots(input: {
  providerId: string
  deploymentRef?: string
}): Promise<ProviderOperationSnapshotRow[]> {
  const db = getDb()
  const query = input.deploymentRef
    ? db.providerOperationSnapshots.where("deploymentRef").equals(input.deploymentRef)
    : db.providerOperationSnapshots.where("providerId").equals(input.providerId)
  return query.and((row) => row.providerId === input.providerId).toArray()
}

/** Browser/Tauri persistence adapter for the shared synchronous read model. */
export class DexieCatalogRepository implements CatalogRepository {
  private index?: {
    scope: DatabaseScopeSnapshot
    memory: InMemoryCatalogRepository
    hydration?: Promise<void>
  }

  private get current() {
    if (!this.index?.scope.isActive()) {
      this.index = {
        scope: captureDatabaseScope(),
        memory: new InMemoryCatalogRepository(undefined, pauseBetweenSteps),
      }
    }
    return this.index
  }

  hydrate(): Promise<void> {
    const index = this.current
    index.hydration ??= (async () => {
      const snapshot = await withDbReadRetry(getActiveCatalogSnapshot)
      index.scope.assertActive()
      if (!snapshot) return
      await index.memory.stageRevision(snapshot)
      index.scope.assertActive()
      await index.memory.activateRevision(snapshot.revision.id)
    })().catch((error) => {
      index.hydration = undefined
      throw error
    })
    return index.hydration
  }

  listProviders(filter?: CatalogProviderFilter) {
    return this.current.memory.listProviders(filter)
  }

  searchModels(query?: CatalogSearchQuery) {
    return this.current.memory.searchModels(query)
  }

  getModel(modelId: string) {
    return this.current.memory.getModel(modelId)
  }

  listOfferings(modelRef?: string) {
    return this.current.memory.listOfferings(modelRef)
  }

  resolveAlias(aliasId: string) {
    return this.current.memory.resolveAlias(aliasId)
  }

  resolveOffering(providerId: string, upstreamOrAliasId: string) {
    return this.current.memory.resolveOffering(providerId, upstreamOrAliasId)
  }

  /** Read from the open account's database, which the memory model may not match yet. */
  async getActiveRevision(): Promise<CatalogRevision | undefined> {
    const { scope } = this.current
    const state = await getCatalogState()
    scope.assertActive()
    return state?.activeRevisionId
      ? getDb().providerCatalogRevisions.get(state.activeRevisionId)
      : undefined
  }

  async stageRevision(snapshot: CatalogSnapshot): Promise<void> {
    const { scope, memory } = this.current
    // Hydrating activates the stored revision, which drops anything staged before it.
    await this.hydrate()
    scope.assertActive()
    await stageCatalogRevision(snapshot)
    scope.assertActive()
    await memory.stageRevision(snapshot)
  }

  async activateRevision(revisionId: string): Promise<void> {
    const { scope, memory } = this.current
    await this.hydrate()
    scope.assertActive()
    if (!memory.getRevisionState().staged.includes(revisionId)) {
      const snapshot = await getCatalogSnapshot(revisionId)
      scope.assertActive()
      if (!snapshot) throw new Error(`catalog revision "${revisionId}" is not staged`)
      await memory.stageRevision(snapshot)
      scope.assertActive()
    }
    await activateCatalogRevision(revisionId)
    scope.assertActive()
    await memory.activateRevision(revisionId)
    scope.assertActive()
    // The new revision is live either way; the next activation prunes again.
    await pruneCatalogDocuments().catch((error) =>
      loggers.store.warn("pruning old provider catalog revisions failed", { error: String(error) })
    )
  }

  registerContribution(namespace: string, contribution: CatalogContribution): () => void {
    return this.current.memory.registerContribution(namespace, contribution)
  }
}

export const providerCatalogRepository = new DexieCatalogRepository()
