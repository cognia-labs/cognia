// Storage stats / health / cleanup contract types. The breakdown surface in
// `components/data/storage/*` reads this shape directly; the back-end is
// `lib/storage/storage-manager.ts`.
//
// Adapted from D:\Project\Cognia\lib\storage\types.ts. Cognia tracks 16
// categories spanning subsystems (`agent`, `media`, `workflow`, `vector`, …)
// that don't have backing Dexie tables in cognia-next. This file lists only
// the categories we can populate from the v11 schema.

/** Logical buckets we group Dexie tables into for the breakdown UI. */
export type StorageCategory =
  | "settings"
  | "session"
  | "chat"
  | "character"
  | "skill"
  | "team"
  | "mcp"
  | "preset"
  | "artifact"
  | "canvas"
  | "workflow"
  | "memory"
  | "knowledge"
  | "issue"
  | "connector"
  | "telemetry"
  | "site"
  | "plugin"
  | "workspaceApproval"
  | "ttsKey"
  | "backupHistory"
  | "vector"
  | "pet"
  | "system"
  | "other"

export interface StorageCategoryInfo {
  category: StorageCategory
  /** Human-readable label, resolved through i18n at render time. */
  displayName: string
  /** Number of rows aggregated across the underlying tables. */
  itemCount: number
  /** Bytes summed across rows: a row's own `totalBytes` when it declares one
   *  (binaries JSON cannot see), else its JSON as UTF-8. */
  totalSize: number
  /** Names of the underlying Dexie tables (for tooltips / debug). */
  sources: string[]
  /** Extrapolated from a sample of rows: show it as approximate. */
  estimated?: boolean
  /** At least one source could not be measured. */
  incomplete?: boolean
}

export interface StorageQuotaSnapshot {
  /** Bytes currently used by the origin (navigator.storage.estimate().usage). */
  used: number
  /** Bytes the origin can grow to (navigator.storage.estimate().quota). */
  quota: number
  /** `used / quota * 100` clamped to [0, 100]. */
  usagePercent: number
}

export interface StorageStats {
  /** Total used / quota across all storage backends. */
  total: StorageQuotaSnapshot
  /** Per-category breakdown, sorted descending by `totalSize`. */
  byCategory: StorageCategoryInfo[]
  /** localStorage usage estimate (bytes) — chars * 2 since UTF-16. */
  localStorage: { used: number }
  /** IndexedDB usage estimate (bytes). Identical to `total.used` on browsers
   *  that scope quota to IDB; we surface it separately so the overview can
   *  display a dedicated tile. */
  indexedDB: { used: number }
  /** When the breakdown was measured, epoch ms. Older than the read on a cache hit. */
  generatedAt: number
}

export type StorageHealthStatus = "unknown" | "healthy" | "warning" | "critical"

export interface StorageHealth {
  status: StorageHealthStatus
  /** `total.used / total.quota * 100` — convenience copy from stats. */
  usagePercent: number
}

export interface CleanupDetail {
  category: StorageCategory
  /** Rows actually deleted (or estimated for `previewCleanup`). */
  deletedItems: number
  /** Bytes freed (or estimated). */
  freedSpace: number
}

/** A conversation a confirmed cleanup kept, with everything attached to it. */
export interface CleanupSkippedSession {
  id: string
  title?: string
}

export interface CleanupResult {
  /** Total bytes freed across all categories. */
  freedSpace: number
  /** Total rows deleted across all categories. */
  deletedItems: number
  /** Per-category contribution. */
  details: CleanupDetail[]
  /** Errors collected during the run; empty when clean. */
  errors: string[]
  /** Conversations that changed after the preview and were kept. Absent when none was. */
  skippedSessions?: CleanupSkippedSession[]
  /** A clean preview's counted rows. Pass it back to delete exactly those. */
  plan?: CleanupPlan
}

/** A preview the user can confirm: its target, its selection and its rows. */
export interface CleanupPlan {
  readonly targetKey: string
  readonly categories: readonly StorageCategory[]
  readonly olderThan?: number
  /** Encoded `[table, primary key]` of every counted row. */
  readonly members: ReadonlySet<string>
  /** Each counted conversation, attached ones included, as the preview saw it. */
  readonly sessions: ReadonlyMap<string, string>
}

export interface CleanupOptions {
  /** Execute a confirmed preview. Its own target, categories and age apply. */
  plan?: CleanupPlan
  /** Preview target binding. A different runtime scope or DB activation refuses deletion. */
  targetKey?: string
  /** Restrict cleanup to these categories. Undefined = defaults; empty = none. */
  categories?: StorageCategory[]
  /** Only delete rows older than this epoch ms. */
  olderThan?: number
}

/**
 * Paired mirrors are Host-authoritative: synced source tables cannot be
 * cleaned here. `host-managed` is inert; `local-only` can clean only the
 * category's unsynced tables. Both have explicit Host labels in the UI.
 */
export type StorageCleanupAvailability = "cleanable" | "local-only" | "host-managed" | "protected"

/** Backend identifier used by `LocalPersistenceVisibilityPanel`. */
export interface LocalPersistenceVisibilityProjection {
  /** "Web (Dexie)" / "Desktop (Dexie)" / "Desktop (SQLite)" — for display. */
  modeLabel: string
  /** Short backend slug, e.g. `web-dexie` or `desktop-dexie`. */
  activeBackendLabel: string
  /** True when a backend is in a known-bad state. */
  isDegraded: boolean
  /** One-line description shown under the mode label. */
  summary: string
  /** Optional warnings / status messages. */
  diagnosticMessages: string[]
  /** Per-domain mirror status (chat / settings / canvas / …). */
  mirroredDomains: Array<{
    id: string
    label: string
    status: "completed" | "pending" | "degraded" | "unavailable"
  }>
  /** "Reconciled (12 domains)" / "Reconciliation pending" — under domains. */
  reconciliationLabel: string
  /** Optional recovery note (e.g. after a failed import). */
  recovery?: {
    headline: string
    detail: string
    warnings: string[]
  } | null
}
