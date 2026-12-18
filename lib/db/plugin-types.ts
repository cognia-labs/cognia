// Dexie row shapes for the plugin tables added in schema v15.
//
// Kept minimal here so the Dexie schema bump can land before the full
// `types/plugin/plugin.ts` port (Task #9): each row carries only the
// columns its index references plus a free-form `manifest`/`payload`
// blob for everything else. The plugin runtime treats these rows as
// authoritative; Cognia's full PluginManifest type will be re-imposed
// at the CRUD layer once it's ported, which is structurally compatible
// with these shapes.
//
// Why row types live here instead of `types/plugin/`:
//   * matches the convention set by `lib/db/canvas-types.ts` and
//     `lib/db/a2ui-types.ts` — Dexie row shapes co-locate with the
//     schema, full domain types live elsewhere
//   * keeps `lib/db/schema.ts` from depending on `types/plugin/*` until
//     those types are ported in Task #9

export type { PluginRow, PluginUserOverrides } from "@cognia/plugin-contract/lib/db/plugin-types"

/**
 * One row per added GitHub "marketplace repo" (Claude-Code-style plugin
 * dispatch). The repo ships a `marketplace.json` catalog; its listed plugins
 * surface in the browse grid. Added in Dexie v59.
 */
export interface PluginMarketplaceSourceRow {
  /** Canonical `owner/repo` (+ optional `@ref`) reference; primary key. */
  id: string
  /** The raw reference the user entered (URL or shorthand). */
  repoRef: string
  /** Catalog `name` (from marketplace.json), or the repo for display. */
  name: string
  /** Wall-clock ms the source was added. */
  addedAt: number
  /**
   * Sync health, written by `recordSourceSync` after every catalog fetch. All
   * optional and un-indexed, so rows written before these existed keep loading
   * and no Dexie version bump is needed — a row with none of them has simply
   * never synced, which is a state the UI renders rather than guesses at.
   */
  /** Entry count from the last successful catalog fetch. */
  pluginCount?: number
  /** Wall-clock ms of the last **successful** fetch. */
  lastSyncedAt?: number
  /** Failure message from the most recent fetch; cleared once one succeeds. */
  lastError?: string
}

/**
 * The tier a person chose for one plugin permission: `allow` runs without
 * asking, `ask` confirms each call, `deny` forbids it even when declared.
 * `default` leaves the host's tier (dangerous permissions ask, others allow).
 */
export type PluginPermissionDecision = "allow" | "ask" | "deny" | "default"

/**
 * One row per (plugin, permission) pair in this account: a person's standing
 * decision about it. The permission guard is rebuilt from the manifest every
 * time a plugin registers; these rows are what keeps a revocation or a tier
 * choice through reloads, restarts and version updates. Uninstalling the
 * plugin deletes them.
 */
export interface PluginPermissionRow {
  pluginId: string
  permission: string
  decision: PluginPermissionDecision
  /** The person took the permission away; it stays ungranted until they grant it again. */
  revoked?: boolean
  /** Who recorded the decision ("user", or "system" for a host restore). */
  grantedBy?: string
  /** When the decision was last recorded (ms). */
  grantedAt: number
}

/**
 * One row per user review. Mirrored from the marketplace; cached locally so
 * the marketplace tab can render offline.
 */
export interface PluginReviewRow {
  id: string
  pluginId: string
  /** 1..5 inclusive. */
  rating: number
  title?: string
  body?: string
  authorName?: string
  createdAt: number
}

/**
 * One row per (plugin, analytics-key) pair. Tracks usage counters so the
 * Health / Analytics tabs can show "X invocations this week" without a
 * separate event-log table.
 */
export interface PluginAnalyticsRow {
  pluginId: string
  key: string
  count: number
  lastEventAt: number
}

/**
 * Registry entry for a plugin's declared Dexie tables (schema v27). Written by
 * `applyPluginTables`; read on launch to restore the plugin table set.
 */
export interface PluginDexieMeta {
  /** Primary key — the plugin's id. */
  pluginId: string
  /** Namespaced table names currently registered for this plugin. */
  tableNames: string[]
  /** The Dexie db version at which these tables were last registered. */
  dexieVersion: number
  appliedAt: number
}
