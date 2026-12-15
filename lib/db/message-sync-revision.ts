import Dexie, {
  type DBCore,
  type DBCoreTransaction,
  type Middleware,
  type Transaction,
} from "dexie"

export type SyncRevisionClockId =
  | "singleton"
  | "sessionUsage"
  | "sessions"
  | "characters"
  | "skills"
  | "memories"
  | "projects"
  | "sessionFolders"
  | "promptPresets"
  | "promptOverrides"
  | "chatTemplates"
  | "executionRuns"
  | "syncTombstones"

export interface MessageSyncClock {
  /** `singleton` counts message changes; other keys count per-table changes. */
  id: SyncRevisionClockId
  revision: number
}

/** The clock each revision-stamped table claims its revisions from. */
export const SYNC_REVISION_CLOCK_OF: Readonly<Record<string, SyncRevisionClockId>> = {
  messages: "singleton",
  sessionUsage: "sessionUsage",
  sessions: "sessions",
  characters: "characters",
  skills: "skills",
  memories: "memories",
  projects: "projects",
  sessionFolders: "sessionFolders",
  promptPresets: "promptPresets",
  promptOverrides: "promptOverrides",
  chatTemplates: "chatTemplates",
  executionRuns: "executionRuns",
  syncTombstones: "syncTombstones",
}

const CLOCK_OF = SYNC_REVISION_CLOCK_OF

/**
 * Tables where `syncRevision` is indexed in IndexedDB for monotonic Companion
 * cursors but kept non-enumerable on JS reads so domain row equality checks and
 * JSON/backup serialization never observe an internal sync-bookkeeping field.
 */
const HIDDEN_SYNC_REVISION_TABLES: ReadonlySet<string> = new Set([
  "sessions",
  "characters",
  "skills",
  "memories",
  "projects",
  "sessionFolders",
  "promptPresets",
  "promptOverrides",
  "chatTemplates",
  "executionRuns",
  "syncTombstones",
])

function hideSyncRevision(value: unknown): unknown {
  if (!value || typeof value !== "object") return value
  const record = value as Record<string, unknown>
  if (!Object.prototype.hasOwnProperty.call(record, "syncRevision")) return value
  const rev = record.syncRevision
  delete record.syncRevision
  Object.defineProperty(record, "syncRevision", {
    value: rev,
    enumerable: false,
    configurable: true,
    writable: true,
  })
  return record
}

/**
 * Whether a usage row reaches paired clients (`syncsSessionUsage` in
 * `lib/sync/desktop-sync-source.ts`): an imported external-agent scan stays
 * local, so it carries no revision and stays out of the revision index.
 */
function usageRowSyncs(row: { sourceId?: unknown }): boolean {
  return !row.sourceId
}

/**
 * Stamp every message write, including imports and streaming updates, and
 * every write of a usage row that syncs (a late row, a re-priced one). The
 * durable clock shares the write's transaction, so rollbacks, concurrent tabs,
 * equal wall-clock timestamps and deleting the newest row cannot lose changes.
 * Runs below content encryption: syncRevision is indexed, non-content metadata.
 */
export function createMessageSyncRevisionMiddleware(): Middleware<DBCore> {
  return {
    stack: "dbcore",
    name: "MessageSyncRevision",
    level: 1,
    create(down) {
      // Dexie also builds a stack for the old schema while opening an upgrade.
      if (!down.schema.tables.some((table) => table.name === "messageSyncClock")) return down
      const writes = new WeakMap<DBCoreTransaction, Promise<unknown>>()
      return {
        ...down,
        transaction(stores, mode, options) {
          return down.transaction(
            mode === "readwrite" &&
              stores.some((store) => store in CLOCK_OF) &&
              !stores.includes("messageSyncClock")
              ? [...stores, "messageSyncClock"]
              : stores,
            mode,
            options
          )
        },
        table(name) {
          const table = down.table(name)
          if (name === "workflowRuns")
            return {
              ...table,
              mutate(request) {
                if (request.type !== "put" && request.type !== "add") return table.mutate(request)
                const forwarded = {
                  ...request,
                  values: request.values.map((row) => ({
                    ...row,
                    syncActivityAt: Math.max(row.startedAt ?? 0, row.completedAt ?? 0),
                  })),
                }
                if (forwarded.type === "put") {
                  delete forwarded.changeSpec
                  delete forwarded.updates
                }
                return table.mutate(forwarded)
              },
            }
          const clockId = CLOCK_OF[name]
          if (!clockId) return table
          const clock = down.table("messageSyncClock")
          const hideOnRead = HIDDEN_SYNC_REVISION_TABLES.has(name)
          return {
            ...table,
            ...(hideOnRead
              ? {
                  get(request) {
                    return table.get(request).then(hideSyncRevision)
                  },
                  getMany(request) {
                    return table
                      .getMany(request)
                      .then((rows) => rows.map((row) => hideSyncRevision(row)))
                  },
                  query(request) {
                    return table.query(request).then((response) => ({
                      ...response,
                      result:
                        request.values === false
                          ? response.result
                          : response.result.map((row) => hideSyncRevision(row)),
                    }))
                  },
                }
              : {}),
            mutate(request) {
              if ((request.type !== "put" && request.type !== "add") || request.values.length === 0)
                return table.mutate(request)
              // Two bulk writes may be started concurrently inside ONE IDB
              // transaction. Serialize only this transaction's clock claims.
              const previous = writes.get(request.trans) ?? Dexie.Promise.resolve()
              const work = previous.then(async () => {
                const saved = (await clock.get({ trans: request.trans, key: clockId })) as
                  MessageSyncClock | undefined
                let revision = saved?.revision ?? 0
                const values = request.values.map((row) => {
                  if (name === "sessionUsage" && !usageRowSyncs(row)) {
                    const { syncRevision: _local, ...unstamped } = row
                    return unstamped
                  }
                  return { ...row, syncRevision: ++revision }
                })
                const forwarded = { ...request, values }
                if (forwarded.type === "put") {
                  delete forwarded.changeSpec
                  delete forwarded.updates
                }
                const result = await table.mutate(forwarded)
                const persisted = await clock.mutate({
                  type: "put",
                  trans: request.trans,
                  values: [{ id: clockId, revision }],
                })
                if (persisted.numFailures > 0) {
                  request.trans.abort()
                  throw persisted.failures[0]
                }
                return result
              })
              writes.set(request.trans, work)
              return work
            },
          }
        },
      }
    },
  }
}

/** v226: add only metadata to raw rows; encrypted content stays byte-identical. */
export function backfillMessageSyncRevision(transaction: Transaction): Promise<void> {
  return new Dexie.Promise<void>((resolve, reject) => {
    let revision = 0
    const tables = ["messages", "workflowRuns"].filter((name) =>
      transaction.idbtrans.objectStoreNames.contains(name)
    )
    const visit = (index: number) => {
      if (index === tables.length) {
        const clock = transaction.idbtrans
          .objectStore("messageSyncClock")
          .put({ id: "singleton", revision })
        clock.onerror = () => reject(clock.error)
        clock.onsuccess = () => resolve()
        return
      }
      const name = tables[index]
      const request = transaction.idbtrans.objectStore(name).openCursor()
      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        const cursor = request.result
        if (!cursor) {
          visit(index + 1)
          return
        }
        const row = cursor.value
        // Old mirrors can contain foreign or duplicate revisions. Allocate
        // every row from the durable LOCAL clock; replay only moves forward.
        const metadata =
          name === "messages"
            ? { syncRevision: ++revision }
            : { syncActivityAt: Math.max(row.startedAt ?? 0, row.completedAt ?? 0) }
        const update = cursor.update({ ...row, ...metadata })
        update.onerror = () => reject(update.error)
        update.onsuccess = () => cursor.continue()
      }
    }
    const clock = transaction.idbtrans.objectStore("messageSyncClock").get("singleton")
    clock.onerror = () => reject(clock.error)
    clock.onsuccess = () => {
      revision = clock.result?.revision ?? 0
      visit(0)
    }
  })
}
