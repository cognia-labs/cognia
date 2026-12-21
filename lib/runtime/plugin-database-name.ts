/**
 * Per-(mainDatabaseName, pluginId) sibling IndexedDB naming contract, as a
 * zero-import foundation leaf.
 *
 * Each plugin that declares `manifest.dexie.tables` owns an isolated sibling
 * IndexedDB database:
 *   `<mainDatabaseName>-plugin-<safeSlug>-<hash16>-v1`
 *
 * Placing this contract in `foundation` (beside `account-database-name.ts`)
 * lets storage layout reset, runtime-target deletion, account deletion,
 * StorageManager, SqliteIDBFactory, and the plugin Dexie manager all share one
 * canonical naming contract with zero upward `foundation -> kernel` edges
 * (ADR-0250 §14, G2).
 */

export const PLUGIN_DB_SEGMENT = "-plugin-"
export const PLUGIN_DB_SUFFIX = "-v1"

const FUSION_DB_SUFFIX = "-router-fusion-v1"
const PLUGIN_DB_TAIL = /-plugin-([a-z0-9_]+)-([0-9a-f]{16})-v1$/

const FNV_PRIME_32 = 0x01000193
const FNV_SEED_A = 0x811c9dc5
const FNV_SEED_B = 0x050c5d1f

function fnv1a32(bytes: Uint8Array, seed: number): number {
  let hash = seed >>> 0
  for (let i = 0; i < bytes.length; i += 1) {
    hash ^= bytes[i]
    hash = Math.imul(hash, FNV_PRIME_32) >>> 0
  }
  return hash >>> 0
}

/**
 * Deterministic 64-bit (16 lowercase hex chars) disambiguator computed
 * synchronously via two independent 32-bit FNV-1a passes over UTF-8 bytes.
 * Requires no async crypto or Node built-ins.
 */
export function pluginIdHash16(pluginId: string): string {
  const bytes = new TextEncoder().encode(pluginId)
  const a = fnv1a32(bytes, FNV_SEED_A).toString(16).padStart(8, "0")
  const b = fnv1a32(bytes, FNV_SEED_B).toString(16).padStart(8, "0")
  return `${a}${b}`
}

function pluginSlug(pluginId: string): string {
  const slug = pluginId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32)
  return slug || "plugin"
}

/** True when `databaseName` matches the canonical per-plugin sibling DB format. */
export function isPluginDatabaseName(databaseName: string): boolean {
  return mainDatabaseNameOfPluginDb(databaseName) !== null
}

/**
 * Deterministic, collision-free sibling IndexedDB name for one
 * `(mainDatabaseName, pluginId)` pair.
 *
 * Guarantees:
 * - Starts with `${mainDatabaseName}-plugin-` so `AccountContentCipher`'s
 *   `cognia-account-<localAccountId>` ownership guard holds automatically for
 *   both account and runtime-target databases.
 * - Never collides with `-router-fusion-v1` or another plugin ID (even across
 *   case, punctuation, or >32-char IDs).
 */
export function pluginDatabaseName(mainDatabaseName: string, pluginId: string): string {
  if (!mainDatabaseName) {
    throw new Error("pluginDatabaseName: main database name is required")
  }
  if (isPluginDatabaseName(mainDatabaseName) || mainDatabaseName.endsWith(FUSION_DB_SUFFIX)) {
    throw new Error(
      `pluginDatabaseName: "${mainDatabaseName}" is already a sibling database, not a main database`
    )
  }
  if (!pluginId) {
    throw new Error("pluginDatabaseName: plugin id is required")
  }
  return `${mainDatabaseName}${PLUGIN_DB_SEGMENT}${pluginSlug(pluginId)}-${pluginIdHash16(pluginId)}${PLUGIN_DB_SUFFIX}`
}

/** True when `databaseName` is a per-plugin sibling owned specifically by `mainDatabaseName`. */
export function isPluginDatabaseOf(databaseName: string, mainDatabaseName: string): boolean {
  if (!mainDatabaseName) return false
  return mainDatabaseNameOfPluginDb(databaseName) === mainDatabaseName
}

/** Extract the owning `mainDatabaseName` from a plugin sibling DB name, or `null`. */
export function mainDatabaseNameOfPluginDb(databaseName: string): string | null {
  if (!databaseName) return null
  const match = PLUGIN_DB_TAIL.exec(databaseName)
  if (!match || match.index <= 0) return null
  return databaseName.slice(0, match.index)
}
