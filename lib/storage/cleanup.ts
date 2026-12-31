// Category-scoped cleanup operations. The Maintenance tab's
// `StorageCleanupDialog` calls these to free space without nuking everything.
//
// Three flavors:
//   - cleanupCategories: targeted, deletes the user-selected buckets.
//   - quickCleanup: wipes catalog-declared cache/projection rows.
//   - deepCleanup: additionally removes catalog-declared audit/queue rows that
//     have a recognized lifecycle timestamp older than seven days.
//
// `previewCleanup` runs the same accounting without writing and returns the
// rows it counted as a plan. Executing that plan deletes those rows and no
// others, so what the user confirmed is what goes. A conversation that changed
// in between is kept whole and named in the result (ADR-0289).

import type { IndexableType } from "dexie"

import { preserveGeneratedVideoRecords } from "@/lib/db/files-library-items"
import {
  deleteMcpServersInTransaction,
  finishMcpServerDeletion,
  mcpServerDeletionTables,
} from "@/lib/db/mcp-servers"
import { isMediaClaimed } from "@/lib/db/message-media"
import { searchProjectionStores } from "@/lib/db/chat-search-text"
import { refreshDeletedMessageProjections } from "@/lib/db/messages"
import { memoryRevocationTables } from "@/lib/db/memory-governance"
import { getDb } from "@/lib/db/schema"
import { bulkDeleteSessions, type SessionPersistenceScope } from "@/lib/db/sessions"
import { isMessageOwnedMediaRef, type MessageMediaRefRow } from "@/lib/db/message-media-refs"
import { deleteSkillsInTransaction } from "@/lib/db/skills"
import { recordTombstones } from "@/lib/db/tombstones"
import { getRuntimeTargetScopeKey } from "@/lib/runtime/runtime-target-context"
import {
  canCleanHostSourceTables,
  getCleanupOwnership,
  cleanupDatabaseName,
  getCleanupTargetKey,
  readCleanupOwnership,
} from "./cleanup-target"
import {
  CLEANUP_OWNERSHIP_TABLES,
  attachedOwner,
  cleanupParentTable,
  cleanupSourceIsAllowed,
  readCleanupRowOwnership,
  sideChatOwner,
  tableNeedsRowOwnership,
  DIRECT_SESSION_LINK_KEYS,
  type CleanupOwnershipCandidates,
  type CleanupRowOwnership,
  type HostedMessageScans,
} from "./cleanup-ownership"
import type { CleanupOwnership } from "./cleanup-target"
export { getCleanupTargetKey } from "./cleanup-target"
import { estimateRowSize as rowSize, invalidateStorageStatsCache } from "./storage-manager"
import {
  companionSyncTablesForSources,
  policyForTable,
  type DataCleanupPolicy,
} from "@/lib/data-governance/table-catalog"
import { CATEGORY_INFO, tablesForCategory } from "./category-info"
import type {
  CleanupOptions,
  CleanupPlan,
  CleanupResult,
  StorageCategory,
  StorageCategoryInfo,
  StorageCleanupAvailability,
} from "./types"

const DEEP_CLEANUP_AGE_MS = 7 * 24 * 60 * 60 * 1000

function emptyResult(): CleanupResult {
  return { freedSpace: 0, deletedItems: 0, details: [], errors: [] }
}

const RETENTION_TIMESTAMP_FIELDS = [
  "completedAt",
  "updatedAt",
  "createdAt",
  "timestamp",
  "ts",
  "at",
  "startTime",
  "queuedAt",
  "occurredAt",
  "recordedAt",
] as const

function retentionTimestamp(row: unknown): number | undefined {
  if (!row || typeof row !== "object") return undefined
  const record = row as Record<string, unknown>
  for (const field of RETENTION_TIMESTAMP_FIELDS) {
    const value = record[field]
    if (typeof value === "number" && Number.isFinite(value)) return value
    if (typeof value === "string" && value.trim().length > 0) {
      const parsed = Date.parse(value)
      if (Number.isFinite(parsed)) return parsed
    }
  }
  return undefined
}

function isEligibleForCleanup(row: unknown, olderThan?: number): boolean {
  if (typeof olderThan !== "number") return true
  const timestamp = retentionTimestamp(row)
  // A deep cleanup must fail closed when a governed table has no recognized
  // lifecycle timestamp. Deleting undated rows would turn a missing policy
  // adapter into an unbounded purge.
  return timestamp !== undefined && timestamp <= olderThan
}

function captureScope(): SessionPersistenceScope {
  const db = getDb()
  const databaseName = cleanupDatabaseName()
  const targetKey = getRuntimeTargetScopeKey()
  const target = getCleanupTargetKey()
  return {
    db,
    assertActive() {
      if (
        !target ||
        db.name !== databaseName ||
        getDb() !== db ||
        getRuntimeTargetScopeKey() !== targetKey ||
        getCleanupTargetKey() !== target
      ) {
        throw new Error("Storage cleanup target changed")
      }
    },
  }
}

/** Catalogs seeded by the app: a deleted built-in row only comes back. */
const SEEDED_TABLES = new Set(["skills", "teams", "promptPresets"])

function ownedRow(table: string, row: unknown): boolean {
  if (SEEDED_TABLES.has(table)) return !(row as { isBuiltIn?: boolean }).isBuiltIn
  if (table === "messageMediaRefs") return isMessageOwnedMediaRef(row as MessageMediaRefRow)
  if (table === "mediaGenerationJobs") {
    const job = row as { sessionId?: string; settledAt?: number }
    // A job still running has a result on the way that nothing else would keep.
    return Boolean(job.sessionId) && typeof job.settledAt === "number"
  }
  return true
}

type CleanupDb = ReturnType<typeof getDb>
type CleanupTable = CleanupDb["tables"][number]
type CleanupRow = Record<string, unknown>

/**
 * How one table's rows are deleted. `remove` runs inside the page transaction,
 * over the table itself, `syncTombstones` and `tables`. What it returns runs
 * once the page has committed and reports what it could not finish.
 */
interface PageDeletion {
  tables?: (db: CleanupDb) => CleanupTable[]
  /** Rows deleted along with these, for the accounting. */
  dependents?: (db: CleanupDb, rows: readonly CleanupRow[]) => Promise<CleanupRow[]>
  remove: (
    db: CleanupDb,
    rows: readonly CleanupRow[]
  ) => Promise<void | (() => Promise<string[] | void>)>
}

const rowIds = (rows: readonly CleanupRow[]) => rows.map((row) => row.id as string)

/** Tables whose owner does more than drop the row when one is deleted. */
const DOMAIN_DELETIONS: Readonly<Record<string, PageDeletion>> = {
  skills: {
    tables: (db) => [db.skillResources],
    dependents: (db, rows) =>
      db.skillResources.where("skillId").anyOf(rowIds(rows)).toArray() as unknown as Promise<
        CleanupRow[]
      >,
    remove: (db, rows) => deleteSkillsInTransaction(db, rowIds(rows)),
  },
  mcpServers: {
    tables: mcpServerDeletionTables,
    async remove(db, rows) {
      const servers = rows as unknown as Parameters<typeof finishMcpServerDeletion>[0]
      const deletion = await deleteMcpServersInTransaction(db, servers)
      return async () =>
        (await finishMcpServerDeletion(servers, deletion)).servers.map(
          (server) => `${server.name}: stored credentials could not be removed`
        )
    },
  },
  mediaGenerationJobs: {
    tables: (db) => [db.libraryItems, db.messageMediaRefs],
    async remove(db, rows) {
      // A generated video kept in Files keeps the prompt and model its job recorded.
      await preserveGeneratedVideoRecords(db, [
        ...new Set(rows.map((row) => row.sessionId as string)),
      ])
      await db.mediaGenerationJobs.bulkDelete(rowIds(rows))
    },
  },
  messages: {
    tables: (db) => [
      db.sessions,
      db.sharedRunJournals,
      ...searchProjectionStores(db),
      ...memoryRevocationTables(db),
    ],
    async remove(db, rows) {
      await recordTombstones("messages", rowIds(rows), Date.now(), undefined, db)
      await db.messages.bulkDelete(rowIds(rows))
      return refreshDeletedMessageProjections(
        db,
        rows as unknown as Parameters<typeof refreshDeletedMessageProjections>[1]
      )
    },
  },
}

// Session deletion owns these cascades, including categories outside Sessions.
const SESSION_CASCADE_TABLES = [
  "sessions",
  "messages",
  "sessionState",
  "chatDrafts",
  "chatInputHistory",
  "chatTurnSummaries",
  "chatTranscriptIndexState",
  "sessionPeerMessages",
  "chatGoals",
  "chatGoalEvents",
  "agentPlans",
  "agentPlanEvents",
  "loops",
  "loopEvents",
  "mediaGenerationJobs",
  "messageMediaRefs",
  "messageMedia",
  "executionRuns",
  "executionRunEvents",
  "executionRunBindings",
  "executionRunInterrupts",
  "runResultSummaries",
]

const memberKey = (name: string, primaryKey: unknown) => JSON.stringify([name, primaryKey])

function planKey(db: CleanupDb, name: string, row: CleanupRow): string {
  const path = db.table(name).schema.primKey.keyPath
  return memberKey(name, Array.isArray(path) ? path.map((part) => row[part]) : row[path as string])
}

function markAccounted(
  scope: SessionPersistenceScope,
  name: string,
  row: CleanupRow,
  seen?: Set<string>
): boolean {
  if (!seen) return true
  const key = planKey(scope.db, name, row)
  if (seen.has(key)) return false
  seen.add(key)
  return true
}

type SessionRow = Parameters<typeof attachedOwner>[0]

/** The conversations whose deletion takes this one along. */
const cascadeOwners = (row: SessionRow) =>
  [attachedOwner(row), sideChatOwner(row)].filter((id) => id !== undefined)

/**
 * `sessions` with every attached child and side chat their deletion takes along.
 * The indexed binding key is the canonical encoded ["session", id] key.
 */
async function readSessionCascade(
  scope: SessionPersistenceScope,
  sessions: readonly SessionRow[]
): Promise<Map<string, SessionRow>> {
  const owned = new Map(sessions.map((row) => [row.id, row]))
  let frontier = [...owned.keys()]
  while (frontier.length > 0) {
    scope.assertActive()
    const children = await scope.db.sessions.where("parentSessionId").anyOf(frontier).toArray()
    const sideChats = await scope.db.sessions
      .where("surfaceBindingKey")
      .anyOf(frontier.map((id) => ["session", id].map(encodeURIComponent).join(":")))
      .toArray()
    frontier = []
    for (const row of [...children.filter(attachedOwner), ...sideChats]) {
      if (owned.has(row.id)) continue
      owned.set(row.id, row)
      frontier.push(row.id)
    }
  }
  return owned
}

/**
 * What tells that a conversation was written to when no row was added: a reply
 * that grew in place, an edit, a rename, a draft someone went on typing.
 */
async function readSessionVersions(
  db: CleanupDb,
  sessions: readonly SessionRow[]
): Promise<Map<string, string>> {
  const drafts = await db.chatDrafts.bulkGet(sessions.map((row) => row.id))
  return new Map(
    sessions.map((row, i) => [
      row.id,
      JSON.stringify([
        row.updatedAt,
        row.lastMessageAt,
        row.transcriptRevision,
        drafts[i]?.updatedAt,
      ]),
    ])
  )
}

/**
 * What a person or an agent puts into a conversation, by its session index.
 * Projections are left out: they are rebuilt at any time and prove no change.
 */
const SESSION_CONTENT: ReadonlyArray<readonly [table: string, sessionIndex: string]> = [
  ["messages", "sessionId"],
  ["messageMediaRefs", "sessionId"],
  ["chatDrafts", "sessionId"],
  ["sessionPeerMessages", "senderSessionId"],
  ["sessionPeerMessages", "receiverSessionId"],
  ["chatGoals", "sessionId"],
  ["agentPlans", "sessionId"],
  ["loops", "sessionId"],
  ["mediaGenerationJobs", "sessionId"],
]

/**
 * The conversations a confirmed preview may no longer delete, because they hold
 * something it did not count. Conversations that go together stay together: a
 * new message in an attached child also keeps its parent and its siblings.
 */
async function readChangedSessions(
  { scope, readOwnership }: Pick<CleanupRun, "scope" | "readOwnership">,
  plan: CleanupPlan,
  ids: readonly string[]
): Promise<Map<string, SessionRow>> {
  const { db } = scope
  const roots = new Map<string, SessionRow>()
  for (let frontier = [...ids]; frontier.length > 0;) {
    const rows = (await db.sessions.bulkGet(frontier)).filter((row) => row !== undefined)
    for (const row of rows) roots.set(row.id, row)
    frontier = rows
      .flatMap(cascadeOwners)
      .filter((owner) => !roots.has(owner) && plan.sessions.has(owner))
  }
  const members = await readSessionCascade(scope, [...roots.values()])
  const versions = await readSessionVersions(db, [...members.values()])
  const changed = new Set(
    [...members.keys()].filter((id) => plan.sessions.get(id) !== versions.get(id))
  )
  for (const [name, index] of SESSION_CONTENT) {
    const added: Array<{ key: IndexableType; sessionId: string }> = []
    await db
      .table(name)
      .where(index)
      .anyOf([...members.keys()])
      .eachKey((sessionId, { primaryKey: key }) => {
        if (!plan.members.has(memberKey(name, key)))
          added.push({ key, sessionId: sessionId as string })
      })
    let rows: CleanupRow[] | undefined
    if (readOwnership && added.length > 0) {
      rows = await db.table(name).bulkGet(added.map(({ key }) => key))
      await readOwnership({ table: name, rows })
    }
    added.forEach(({ sessionId }, i) => {
      // A row this device may not delete is not new: the preview left it out.
      if (!rows || scope.allowsCleanupRow!(name, rows[i]!)) changed.add(sessionId)
    })
  }
  const attachedTo = new Map([...members.keys()].map((id) => [id, [] as string[]]))
  for (const row of members.values())
    for (const owner of cascadeOwners(row)) {
      if (!members.has(owner)) continue
      attachedTo.get(owner)!.push(row.id)
      attachedTo.get(row.id)!.push(owner)
    }
  // A Set visits what is added while it is walked, so this reaches everything.
  for (const id of changed) for (const other of attachedTo.get(id)!) changed.add(other)
  return new Map([...changed].map((id) => [id, members.get(id)!]))
}

/** What deleting `sessions` removes, by the conversation it is removed with. */
async function sessionCascadeStats(
  { scope, seen, versions }: Pick<CleanupRun, "scope" | "seen" | "versions">,
  sessions: readonly SessionRow[]
): Promise<Map<string, { deletedItems: number; freedSpace: number }>> {
  const owned = await readSessionCascade(scope, sessions)
  // Before any content is read: what arrives meanwhile must count as a change.
  if (versions)
    for (const [id, version] of await readSessionVersions(scope.db, [...owned.values()]))
      versions.set(id, version)
  const ids = [...owned.keys()]
  const stats = new Map(ids.map((id) => [id, { deletedItems: 0, freedSpace: 0 }]))
  const account = (name: string, row: CleanupRow, sessionId: unknown) => {
    scope.assertActive()
    if (scope.allowsCleanupRow && !scope.allowsCleanupRow(name, row)) return
    if (!markAccounted(scope, name, row, seen)) return
    const session = stats.get(sessionId as string)!
    session.deletedItems += 1
    session.freedSpace += rowSize(row)
  }
  for (const row of owned.values()) account("sessions", row as unknown as CleanupRow, row.id)
  for (const name of SESSION_CASCADE_TABLES) {
    scope.assertActive()
    if (name === "sessions") continue
    // Shared media is released only when its last reference disappears, and
    // execution projections are deleted only for managed desktop runs. Omit
    // those conditional releases from this conservative estimate rather than
    // reading unrelated owners or counting rows the cascade may retain.
    if (name === "messageMedia" || name.startsWith("executionRun") || name === "runResultSummaries")
      continue
    const table = scope.db.tables.find((entry) => entry.name === name)
    if (!table) continue
    if (
      table.schema.primKey.keyPath === "sessionId" ||
      table.schema.indexes.some((index) => index.name === "sessionId")
    ) {
      await table
        .where("sessionId")
        .anyOf(ids)
        .each((row) => account(name, row, row.sessionId))
    } else if (name === "sessionPeerMessages") {
      await table
        .where("senderSessionId")
        .anyOf(ids)
        .or("receiverSessionId")
        .anyOf(ids)
        .each((row) =>
          account(
            name,
            row,
            owned.has(row.senderSessionId) ? row.senderSessionId : row.receiverSessionId
          )
        )
    } else {
      const owner =
        name === "chatGoalEvents"
          ? { table: scope.db.chatGoals, key: "goalId" }
          : name === "agentPlanEvents"
            ? { table: scope.db.agentPlans, key: "planId" }
            : name === "loopEvents"
              ? { table: scope.db.loops, key: "loopId" }
              : null
      if (!owner) continue // No session ownership index: leave it out of the estimate.
      const sessionOf = new Map<string, string>()
      await owner.table
        .where("sessionId")
        .anyOf(ids)
        .eachKey((sessionId, cursor) => {
          sessionOf.set(cursor.primaryKey, sessionId as string)
        })
      scope.assertActive()
      if (sessionOf.size > 0)
        await table
          .where(owner.key)
          .anyOf([...sessionOf.keys()])
          .each((row) => account(name, row, sessionOf.get(row[owner.key])))
    }
  }
  scope.assertActive()
  return stats
}

// Advance by primary key so committing a page cannot shift the next one.
async function* cleanupPages(table: ReturnType<typeof getDb>["tables"][number]) {
  const size = policyForTable(table.name)?.queryBudget.pageSize ?? 500
  const keyPath = table.schema.primKey.keyPath
  const keyOf = (row: Record<string, unknown>) =>
    Array.isArray(keyPath)
      ? keyPath.map((key) => row[key])
      : typeof keyPath === "string"
        ? row[keyPath]
        : undefined
  if (!keyPath) return
  let page = await table.limit(size).toArray()
  while (page.length) {
    const cursor = keyOf(page[page.length - 1])
    yield { page, keyOf }
    if (page.length < size) return
    page = await table.where(":id").above(cursor).limit(size).toArray()
  }
}

interface CleanupRun {
  scope: SessionPersistenceScope
  ownershipKind: CleanupOwnership["kind"]
  olderThan?: number
  allowedPolicies?: ReadonlySet<DataCleanupPolicy>
  /** Preview only: every row counted so far, which becomes the plan. */
  seen?: Set<string>
  /** Preview only: the counted conversations as they were, for the plan. */
  versions?: Map<string, string>
  /** Execution of a confirmed preview: nothing outside it may be deleted. */
  plan?: CleanupPlan
  /** Conversations that changed since that preview. No row of theirs goes. */
  kept: Map<string, SessionRow>
  /** Read who owns these rows, on a database that mixes local and Host rows. */
  readOwnership?: (candidates: CleanupOwnershipCandidates) => Promise<void>
}

async function processCategory(run: CleanupRun, category: StorageCategory): Promise<CleanupResult> {
  const { scope, seen, plan, kept } = run
  const { db } = scope
  const preview = seen !== undefined
  const result = emptyResult()
  const tables = cleanupTableNames(
    category,
    db.tables.map((table) => table.name),
    run.allowedPolicies,
    run.ownershipKind
  )
  const belongsToKept = (name: string, row: CleanupRow) =>
    kept.size > 0 &&
    (name === "sessions"
      ? kept.has(row.id as string)
      : DIRECT_SESSION_LINK_KEYS.some((key) => kept.has(row[key] as string)))
  const selected = (name: string, row: CleanupRow) =>
    ownedRow(name, row) &&
    !belongsToKept(name, row) &&
    isEligibleForCleanup(row, run.olderThan) &&
    (!plan || plan.members.has(planKey(db, name, row)))
  const eligible = (name: string, row: CleanupRow) =>
    selected(name, row) && (scope.allowsCleanupRow?.(name, row) ?? true)
  const readOwnership = async (name: string, rows: readonly CleanupRow[]) => {
    if (run.readOwnership && tableNeedsRowOwnership(name, rows))
      await run.readOwnership({ table: name, rows })
  }
  async function unreferenced(media: CleanupRow[]): Promise<CleanupRow[]> {
    const refs = await db.messageMediaRefs
      .where("hash")
      .anyOf(media.map((row) => row.hash as string))
      .toArray()
    // Counting a reference as released needs its own conversation's ownership.
    if (preview) await readOwnership("messageMediaRefs", refs as unknown as CleanupRow[])
    const kept = new Set(
      refs
        .filter(
          (ref) =>
            !preview ||
            !tables.includes("messageMediaRefs") ||
            !eligible("messageMediaRefs", ref as unknown as CleanupRow)
        )
        .map((ref) => ref.hash)
    )
    return media.filter(
      (row) =>
        !kept.has(row.hash as string) &&
        !isMediaClaimed(row as unknown as Parameters<typeof isMediaClaimed>[0])
    )
  }
  // Sessions first: they decide which conversations are kept. Then release
  // selected owners before media. Any owner left at commit protects its bytes.
  const order = ["sessions", "", "messageMediaRefs", "messageMedia"]
  const orderOf = (name: string) => (order.includes(name) ? order.indexOf(name) : 1)
  tables.sort((a, b) => orderOf(a) - orderOf(b))
  for (const tableName of tables) {
    const table = db.tables.find((entry) => entry.name === tableName)
    if (!table) continue
    const deletion = DOMAIN_DELETIONS[tableName]
    try {
      scope.assertActive()
      for await (const { page, keyOf } of cleanupPages(table)) {
        scope.assertActive()
        const wanted = page.filter((row) => selected(tableName, row) && keyOf(row) != null)
        if (wanted.length === 0) continue
        await readOwnership(tableName, wanted)
        const candidates = wanted.filter((row) => scope.allowsCleanupRow?.(tableName, row) ?? true)
        if (candidates.length === 0) continue
        let afterCommit = undefined as void | (() => Promise<string[] | void>)
        let accounted = candidates
        let dependents: CleanupRow[] = []
        const cascadeStats =
          tableName === "sessions"
            ? await sessionCascadeStats(run, candidates as unknown as SessionRow[])
            : undefined
        if (preview) {
          if (tableName === "messageMedia") accounted = await unreferenced(candidates)
          if (tableName !== "sessions")
            accounted = accounted.filter((row) => markAccounted(scope, tableName, row, seen))
          dependents = (await deletion?.dependents?.(db, accounted)) ?? []
        } else if (tableName === "sessions") {
          scope.assertActive()
          if (!plan) await bulkDeleteSessions(rowIds(candidates), scope)
          else
            await bulkDeleteSessions(rowIds(candidates), scope, {
              async select(ids) {
                const changed = await readChangedSessions(run, plan, ids)
                for (const [id, row] of changed) kept.set(id, row)
                return ids.filter((id) => !changed.has(id))
              },
            })
        } else {
          const needsOwnership =
            Boolean(run.readOwnership) && tableNeedsRowOwnership(tableName, candidates)
          const transactionTables = [
            ...new Set([
              table,
              db.syncTombstones,
              ...(deletion?.tables?.(db) ?? []),
              ...(tableName === "messageMedia" ? [db.messageMediaRefs] : []),
              ...(tableName === "messageMediaRefs" ? [db.messages] : []),
              ...(needsOwnership ? CLEANUP_OWNERSHIP_TABLES.map((name) => db.table(name)) : []),
            ]),
          ]
          await db.transaction("rw", transactionTables, async () => {
            scope.assertActive()
            if (needsOwnership) await readOwnership(tableName, candidates)
            const current = await table.bulkGet(candidates.map(keyOf))
            accounted = current.filter((row) => row !== undefined && eligible(tableName, row))
            if (tableName === "messageMediaRefs") {
              // The message may have survived a failed page or been restored
              // since the scan. Read only keys while holding both stores.
              const owners = new Set(
                await db.messages
                  .where("id")
                  .anyOf(accounted.map((row) => row.messageId as string))
                  .primaryKeys()
              )
              accounted = accounted.filter((row) => !owners.has(row.messageId as string))
            }
            if (tableName === "messageMedia") accounted = await unreferenced(accounted)
            scope.assertActive()
            if (!accounted.length) return
            if (deletion) {
              dependents = (await deletion.dependents?.(db, accounted)) ?? []
              afterCommit = await deletion.remove(db, accounted)
            } else {
              for (const protocolTable of companionSyncTablesForSources([tableName])) {
                await recordTombstones(
                  protocolTable,
                  accounted.map((row) => String(keyOf(row)))
                )
              }
              await table.bulkDelete(accounted.map(keyOf))
            }
            scope.assertActive()
          })
        }
        // Publish accounting only after the page transaction resolves.
        if (cascadeStats) {
          for (const [sessionId, stats] of cascadeStats) {
            if (kept.has(sessionId)) continue
            result.deletedItems += stats.deletedItems
            result.freedSpace += stats.freedSpace
          }
        } else {
          const removed = [...accounted, ...dependents]
          result.deletedItems += removed.length
          result.freedSpace += removed.reduce((sum, row) => sum + rowSize(row), 0)
        }
        scope.assertActive()
        for (const problem of (await afterCommit?.()) ?? [])
          result.errors.push(`${category}/${tableName}: ${problem}`)
      }
    } catch (error) {
      result.errors.push(
        `${category}/${tableName}: ${error instanceof Error ? error.message : String(error)}`
      )
      // A read/delete failure may be recoverable; a different owner never is.
      try {
        scope.assertActive()
      } catch {
        break
      }
    }
  }
  if (result.deletedItems > 0)
    result.details.push({
      category,
      deletedItems: result.deletedItems,
      freedSpace: result.freedSpace,
    })
  return result
}

function cleanupTableNames(
  category: StorageCategory,
  runtimeTableNames: readonly string[],
  allowedPolicies?: ReadonlySet<DataCleanupPolicy>,
  ownershipKind = getCleanupOwnership().kind
): string[] {
  // Policy-gated sweeps (`quickCleanup` / `deepCleanup`) may span every
  // semantic category because `allowedPolicies` already filters strictly to
  // governed `quick` / `deep` tables (never `protected` tables). Unfiltered
  // custom category wipes remain restricted to `selectableCategories()`.
  if (!allowedPolicies && !selectableCategories().includes(category)) return []
  // A paired DB is a Host mirror. Never invoke canonical deletion or evict
  // any protocol source, including from preview, Quick, Deep or direct APIs.
  const tableNames = tablesForCategory(category, runtimeTableNames).filter(
    (name) => !cleanupParentTable(name) && cleanupSourceIsAllowed(name, ownershipKind)
  )
  if (!allowedPolicies && category !== "other" && category !== "system") return tableNames
  const policies = allowedPolicies ?? new Set<DataCleanupPolicy>(["quick", "deep"])
  return tableNames.filter((name) => {
    const policy = policyForTable(name)
    return policy !== undefined && policies.has(policy.cleanupPolicy)
  })
}

export function getCleanupCategoryAvailability(
  category: StorageCategory,
  sources: readonly string[] = tablesForCategory(category)
): StorageCleanupAvailability {
  const hasHostData =
    !canCleanHostSourceTables() &&
    companionSyncTablesForSources(tablesForCategory(category, sources)).length > 0
  if (cleanupTableNames(category, sources).length > 0)
    return hasHostData ? "local-only" : "cleanable"
  return hasHostData ? "host-managed" : "protected"
}

const SUGGESTION_MIN_BYTES = 5 * 1024 * 1024
const MAX_SUGGESTIONS = 3

/** The largest categories the user could clean up themselves, largest first. */
export function suggestCleanup(categories: readonly StorageCategoryInfo[]): StorageCategoryInfo[] {
  const offered = selectableCategories()
  return categories
    .filter((entry) => {
      if (!offered.includes(entry.category) || entry.totalSize < SUGGESTION_MIN_BYTES) return false
      const availability = getCleanupCategoryAvailability(entry.category, entry.sources)
      return availability === "cleanable" || availability === "local-only"
    })
    .sort((a, b) => b.totalSize - a.totalSize)
    .slice(0, MAX_SUGGESTIONS)
}

async function runCleanup(
  opts: CleanupOptions,
  preview: boolean,
  allowedPolicies?: ReadonlySet<DataCleanupPolicy>
): Promise<CleanupResult> {
  const { plan } = opts
  const requested = plan ?? opts
  const categories = [...new Set(requested.categories ?? selectableCategories())]
  // Process the owning cascade before chat deletes recompute the parent preview.
  categories.sort((a, b) => Number(b === "session") - Number(a === "session"))
  const result = emptyResult()
  const kept: CleanupRun["kept"] = new Map()
  try {
    const expectedTarget = requested.targetKey
    const scope = captureScope()
    scope.assertActive()
    const ownership = await readCleanupOwnership(scope.db.name)
    scope.assertActive()
    // Compare with persisted ownership: a liveQuery notification may not have
    // reached React yet, or the confirmation's subscriber may have unmounted.
    const targetKey = getCleanupTargetKey(ownership)
    if (expectedTarget !== undefined && targetKey !== expectedTarget)
      throw new Error("Storage cleanup target changed")
    const run: CleanupRun = {
      scope,
      ownershipKind: ownership.kind,
      olderThan: requested.olderThan,
      allowedPolicies,
      plan,
      kept,
      ...(preview ? { seen: new Set<string>(), versions: new Map<string, string>() } : {}),
    }
    if (ownership.kind === "session-rows") {
      const messageScans: HostedMessageScans = new Map()
      let rows: CleanupRowOwnership | undefined
      run.readOwnership = async (candidates) => {
        rows = await readCleanupRowOwnership(scope.db, { candidates, messageScans })
        scope.assertActive()
      }
      scope.allowsCleanupRow = (table, row) =>
        !tableNeedsRowOwnership(table, [row]) || (rows?.allows(table, row) ?? false)
      scope.assertSessionsDeletable = async (ids) => {
        await run.readOwnership!({ table: "sessions", rows: ids.map((id) => ({ id })) })
        if (ids.some((id) => !rows!.allows("sessions", { id })))
          throw new Error("Storage cleanup session ownership changed")
      }
    }
    for (const category of categories) {
      scope.assertActive()
      const detail = await processCategory(run, category)
      result.details.push(...detail.details)
      result.errors.push(...detail.errors)
      result.deletedItems += detail.deletedItems
      result.freedSpace += detail.freedSpace
    }
    if (run.seen && result.errors.length === 0)
      result.plan = {
        targetKey,
        categories,
        olderThan: requested.olderThan,
        members: run.seen,
        sessions: run.versions!,
      }
    if (!preview && result.deletedItems > 0) {
      invalidateStorageStatsCache()
    }
  } catch (error) {
    result.errors.push(error instanceof Error ? error.message : String(error))
  }
  if (kept.size > 0)
    // An attached conversation is named by the one it belongs to.
    result.skippedSessions = [...kept.values()]
      .filter((row) => !cascadeOwners(row).some((owner) => kept.has(owner)))
      .map(({ id, title }) => ({ id, title }))
  return result
}

/** Count what a cleanup would delete. The result's `plan` executes exactly that. */
export async function previewCleanup(opts: CleanupOptions = {}): Promise<CleanupResult> {
  return runCleanup(opts, true)
}

export async function cleanupCategories(opts: CleanupOptions = {}): Promise<CleanupResult> {
  return runCleanup(opts, false)
}

export async function quickCleanup(): Promise<CleanupResult> {
  // Wipe governed `quick` cache/projection tables across every semantic bucket
  // — never authoritative user data (`cleanupPolicy: "protected"`).
  return runCleanup(
    { categories: Object.keys(CATEGORY_INFO) as StorageCategory[] },
    false,
    new Set<DataCleanupPolicy>(["quick"])
  )
}

export async function deepCleanup(): Promise<CleanupResult> {
  // Authoritative rows remain protected; a missing timestamp also fails closed.
  const cutoff = Date.now() - DEEP_CLEANUP_AGE_MS
  return runCleanup(
    {
      categories: Object.keys(CATEGORY_INFO) as StorageCategory[],
      olderThan: cutoff,
    },
    false,
    new Set<DataCleanupPolicy>(["quick", "deep"])
  )
}

/**
 * Categories the Custom cleanup tab may offer. `settings` is hidden so nobody
 * wipes their configuration by accident.
 *
 * `artifact`, `character`, `vector` and `pet` are absent on purpose, and the
 * reason is structural rather than taste: `cleanupTableNames` short-circuits
 * with `if (!allowedPolicies && category !== "other") return tableNames`, so a
 * non-`other` category offered here deletes EVERY table in it regardless of
 * `cleanupPolicy: "protected"`. Offering the pet would put "delete the pet you
 * raised, its badges and its imported models" behind a checkbox labelled
 * "Desktop pet". The pet's own destructive reset lives in Settings, behind a
 * confirmation, where it can say what it does.
 */
export function selectableCategories(): StorageCategory[] {
  return [
    "session",
    "chat",
    "skill",
    "team",
    "mcp",
    "preset",
    "canvas",
    "workspaceApproval",
    "ttsKey",
    "backupHistory",
    "system",
    "other",
  ]
}

export const __TESTING__ = {
  DEEP_CLEANUP_AGE_MS,
  rowSize,
  retentionTimestamp,
  isEligibleForCleanup,
  cleanupTableNames,
}
