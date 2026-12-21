/**
 * Governance for per-(mainDatabaseName, pluginId) sibling IndexedDB databases
 * (`<mainDatabaseName>-plugin-<slug>-<hash16>-v1`).
 *
 * Each plugin that declares `manifest.dexie.tables` owns an isolated Dexie
 * database containing:
 *  - the 3 internal host stores (`pluginDexieMeta`, `pluginDataSnapshots`,
 *    `pluginDataSnapshotRows`) so ADR-0258 migrations, pre-migration snapshots,
 *    and rollbacks commit in one single-database IndexedDB transaction; and
 *  - the plugin's declared `<pluginId>:<table>` stores.
 *
 * Policies promised & enforced:
 *  - Encryption: every `<pluginId>:<table>` store and `pluginDataSnapshotRows`
 *    is `encrypted-content` via explicit `shouldEncryptTable` middleware using
 *    `AccountContentCipher.deriveSiblingCipher(pluginDbName)`.
 *  - Deletion cascade: every path that deletes a main database (account delete,
 *    runtime-target delete, storage-layout reset, StorageManager clear-all)
 *    closes live handles and deletes all sibling plugin DBs via
 *    `lib/db/plugin-databases.ts`. Uninstalling a plugin with `purgeData: true`
 *    deletes only that plugin's sibling DB (`Dexie.delete`).
 *  - Backup & Sync: `device-local`, never replicated via Account Sync or
 *    Companion Sync.
 */

import type { DataTableCatalogEntry } from "./table-catalog"

export const PLUGIN_DB_INTERNAL_TABLE_NAMES = [
  "pluginDexieMeta",
  "pluginDataSnapshots",
  "pluginDataSnapshotRows",
] as const

export type PluginDbInternalTableName = (typeof PLUGIN_DB_INTERNAL_TABLE_NAMES)[number]

export const PLUGIN_DB_INTERNAL_CATALOG: readonly DataTableCatalogEntry[] = [
  {
    name: "pluginDexieMeta",
    owner: "plugin",
    role: "authoritative",
    sensitivity: "internal",
    contentProtection: "metadata-only",
    accountScope: "plugin",
    backupPolicy: {
      mode: "device-local",
      reason: "Authoritative per-plugin schema fingerprint and ADR-0258 migration ledger.",
    },
    syncPolicy: {
      mode: "none",
      reason: "Plugin storage schemas are device-local and not Companion-synced.",
    },
    accountSync: { mode: "none", reason: "Plugin databases are not replicated by account sync." },
    retentionPolicy: {
      mode: "permanent",
      enforcement: "explicit-delete",
      reason: "Retained with the plugin database until explicit purge or account deletion.",
    },
    deleteCascade: {
      account: true,
      runtimeTarget: true,
      plugin: true,
      reason: "Deleted with the owning plugin database, account, or runtime target.",
    },
    storageCategory: "other",
    cleanupPolicy: "protected",
    expectedScale: "medium",
    queryBudget: { hotReadMaxMs: 50, pageSize: 500 },
  },
  {
    name: "pluginDataSnapshots",
    owner: "plugin",
    role: "authoritative",
    sensitivity: "internal",
    contentProtection: "metadata-only",
    accountScope: "plugin",
    backupPolicy: {
      mode: "device-local",
      reason: "ADR-0258 pre-migration rollback index scoped to local plugin data.",
    },
    syncPolicy: {
      mode: "none",
      reason: "Rollback snapshots describe local migration history only.",
    },
    accountSync: { mode: "none", reason: "Plugin snapshots are not replicated by account sync." },
    retentionPolicy: {
      mode: "cap",
      maxRows: 2,
      enforcement: "domain",
      reason: "Pruned to the two most recent snapshots per plugin by data-snapshots.ts.",
    },
    deleteCascade: {
      account: true,
      runtimeTarget: true,
      plugin: true,
      reason: "Cleared on plugin data erase and deleted on plugin/account/target purge.",
    },
    storageCategory: "other",
    cleanupPolicy: "protected",
    expectedScale: "medium",
    queryBudget: { hotReadMaxMs: 50, pageSize: 500 },
  },
  {
    name: "pluginDataSnapshotRows",
    owner: "plugin",
    role: "authoritative",
    sensitivity: "confidential",
    contentProtection: "encrypted-content",
    accountScope: "plugin",
    backupPolicy: {
      mode: "device-local",
      reason: "Encrypted ADR-0258 pre-migration copies of local plugin rows.",
    },
    syncPolicy: {
      mode: "none",
      reason: "Local rollback snapshots are never exposed to Companion sync.",
    },
    accountSync: { mode: "none", reason: "Plugin snapshots are not replicated by account sync." },
    retentionPolicy: {
      mode: "cap",
      maxRows: 2,
      enforcement: "domain",
      reason: "Pruned alongside parent pluginDataSnapshots records.",
    },
    deleteCascade: {
      account: true,
      runtimeTarget: true,
      plugin: true,
      reason: "Cleared on plugin data erase and deleted on plugin/account/target purge.",
    },
    storageCategory: "other",
    cleanupPolicy: "protected",
    expectedScale: "large",
    queryBudget: { hotReadMaxMs: 100, pageSize: 500 },
  },
]

const INTERNAL_BY_NAME = new Map(PLUGIN_DB_INTERNAL_CATALOG.map((entry) => [entry.name, entry]))

/** Governance policy for any store living inside a per-plugin sibling database. */
export function pluginDbTablePolicy(name: string): DataTableCatalogEntry | undefined {
  const internal = INTERNAL_BY_NAME.get(name)
  if (internal) return internal
  if (!name.includes(":")) return undefined
  return {
    name,
    owner: name.slice(0, name.indexOf(":")),
    role: "authoritative",
    sensitivity: "confidential",
    contentProtection: "encrypted-content",
    accountScope: "plugin",
    backupPolicy: {
      mode: "device-local",
      reason: "Dynamic plugin data requires an explicit portable exporter.",
    },
    syncPolicy: {
      mode: "none",
      reason: "Plugin tables are never exposed to Companion sync by default.",
    },
    accountSync: { mode: "none", reason: "Plugin tables are not replicated by account sync." },
    retentionPolicy: {
      mode: "permanent",
      enforcement: "explicit-delete",
      reason: "Retained until explicit plugin purge or plugin-owned cleanup.",
    },
    deleteCascade: {
      account: true,
      runtimeTarget: true,
      plugin: true,
      reason: "Deleted with the owning plugin database, account, or runtime target.",
    },
    storageCategory: "other",
    cleanupPolicy: "protected",
    expectedScale: "medium",
    queryBudget: { hotReadMaxMs: 100, pageSize: 500 },
  }
}

/** Explicit encryption predicate for `createEncryptedContentMiddleware` on any `PluginDexieDB`. */
export function shouldEncryptPluginDbTable(tableName: string): boolean {
  return pluginDbTablePolicy(tableName)?.contentProtection === "encrypted-content"
}
