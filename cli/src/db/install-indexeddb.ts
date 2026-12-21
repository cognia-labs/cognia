/**
 * Side-effect preamble — MUST be imported before any `@/lib` module.
 *
 * The CLI reuses the desktop Dexie databases. Dexie 4 snapshots
 * `globalThis.indexedDB` into `Dexie.dependencies` (when the `dexie` module is
 * first evaluated) AND into each instance's private `_deps` (at *construction*
 * time). Some lib databases — notably `lib/scheduler/scheduler-db`'s eager
 * `export const schedulerDb = new SchedulerDatabase()` — are built at module
 * import.
 *
 * We install a rebindable `node:sqlite`-backed `IDBFactory` synchronously onto
 * `globalThis` and re-point `Dexie.dependencies` here. Eager singletons freeze
 * the stable rebindable proxy, which `cognia serve` (`startDurability`) or the
 * standalone CLI (`ensureCliDb`) later rebinds to the resolved on-disk SQLite
 * directory once CLI flags / `home` / `accountId` are parsed.
 *
 * It deliberately does NOT install a `window` shim — that is added later by
 * `ensureCliDb` / `installNodeIndexedDb`, so `@/lib` modules that branch on
 * `typeof window` keep their Node behavior during the import phase.
 */
import Dexie from "dexie"
import { installSqliteIndexedDb } from "@/lib/db/sqlite-indexeddb"

installSqliteIndexedDb({ mode: "memory", force: false, rebindable: true })

const g = globalThis as unknown as { indexedDB?: IDBFactory; IDBKeyRange?: typeof IDBKeyRange }
if (g.indexedDB) {
  Dexie.dependencies.indexedDB = g.indexedDB
  if (g.IDBKeyRange) Dexie.dependencies.IDBKeyRange = g.IDBKeyRange
}
