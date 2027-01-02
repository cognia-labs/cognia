import type Dexie from "dexie"

/** Dexie's own hook for add-ons that change how a schema is read. */
interface VersionParser {
  _parseStoresSpec?: (stores: Record<string, string | null>, schema: object) => void
}

/**
 * Declare a database's versions with one pass over their schemas.
 *
 * `version(n)` and its `.stores()` each parse every version declared so far.
 * Seven versions of over 400 tables came to 56 passes, about 65 ms of every
 * start and of every other connection. Only the last pass is kept, so the
 * versions are read once, after all of them are known.
 */
export function declareVersions(db: Dexie, declare: () => void): void {
  const parser = (db as unknown as { Version: { prototype: VersionParser } }).Version.prototype
  // An own property of this connection's class: the parser itself is inherited.
  parser._parseStoresSpec = () => undefined
  try {
    declare()
  } finally {
    delete parser._parseStoresSpec
  }
  db.version(db.verno).stores({})
}
