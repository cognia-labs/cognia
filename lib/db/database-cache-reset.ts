// Resets of in-memory caches that a module keeps per database.
//
// The database test fixture (`lib/db/test-fixture.ts`) restores or deletes the
// database between tests, under the same name, so no account switch tells a
// module its cached rows are gone (`onActiveDatabaseChange` only fires when
// the active database changes). The fixture sits in the data layer, below the
// modules that keep such caches, so it cannot import them: a module registers
// its reset here instead, and the fixture runs every registered one.

import type { CogniaDB } from "./schema"

export type DatabaseCacheReset = (db: CogniaDB) => void

const resets = new Set<DatabaseCacheReset>()

/** Register a reset of the caches a module keeps for `db`. Returns the unregister function. */
export function registerDatabaseCacheReset(reset: DatabaseCacheReset): () => void {
  resets.add(reset)
  return () => {
    resets.delete(reset)
  }
}

/** Run every registered reset for `db`, in registration order. A reset that throws stops the rest. */
export function resetRegisteredDatabaseCaches(db: CogniaDB): void {
  for (const reset of [...resets]) reset(db)
}
