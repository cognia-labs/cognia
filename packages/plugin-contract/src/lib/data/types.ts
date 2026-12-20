/**
 * The plugin contract's share of `lib/data/types.ts`, which re-exports these:
 * the backup manifest, the package envelope and what an import reports. The
 * payload's shape, every host table's rows, stays in the host.
 */
import type { MissingPetAsset } from "../../types/pet/assets-backup"

export type BackupPersistenceBackend = "web-dexie" | "tauri-dexie"

/**
 * The header attached to every plaintext or encrypted backup. Covers what,
 * when, and from where; the integrity block is a SHA-256 of the serialized
 * payload, recomputed on import to detect tampering or truncation.
 */
export interface BackupManifestV3 {
  version: "3.0"
  schemaVersion: 3
  /** Stable UUID per export — useful for cross-correlating logs. */
  traceId: string
  /** ISO 8601 timestamp at export time. */
  exportedAt: string
  /** App version that wrote the file, free-form. */
  appVersion: string
  backend: BackupPersistenceBackend
  integrity: { algorithm: "SHA-256"; checksum: string }
  /** Present only when the file is wrapped in `EncryptedEnvelopeV1`. */
  encryption?: { enabled: true; format: "encrypted-envelope-v1" }
  /**
   * Provenance of the device that produced the snapshot (added 2026-06,
   * OPTIONAL — older files restore unchanged, no `schemaVersion` bump). The
   * label is a generic platform string ("Windows desktop"), never the raw
   * user agent: the manifest rides cleartext in the encrypted envelope.
   * See `lib/device/device-identity.ts`.
   */
  device?: { id: string; label?: string; platform?: string }
}

/**
 * A backup package outside the host: what `ctx.backup.create` and
 * `ctx.backup.validate` return and `ctx.backup.serialize` writes. The payload
 * is the host's data model (`BackupPackageV3` in `lib/data/types.ts` types
 * it), which the contract does not carry, so a plugin passes it on to
 * `serialize`, `restore` or a destination without reading it.
 */
export interface OpaqueBackupPackage {
  version: "3.0"
  manifest: BackupManifestV3
  payload: unknown
}

/** Strategy used by the importer when an incoming row's id collides locally. */
export type ImportMergeStrategy = "skip" | "overwrite" | "duplicate"

/**
 * Per-table counters reported back to the UI after an import. The UI shows
 * this in the confirmation dialog so the user sees the blast radius before
 * committing — and after, as a receipt.
 */
export interface ImportSummary {
  added: Record<string, number>
  overwritten: Record<string, number>
  skipped: Record<string, number>
  /** Imported rows whose id matched a local built-in row (always preserved). */
  builtInsSkipped: Record<string, number>
  /**
   * Per-snapshot outcome for the `localStorage` face (external agents,
   * custom modes, …). Absent when the package didn't carry any snapshots.
   */
  localStorage?: LocalStorageImportReport
  /**
   * Tauri-only: result of replaying `syncToAgent()` for each known external
   * agent after the Dexie + localStorage faces were applied. Lets the UI
   * tell the user which agents were re-projected to disk and which were
   * skipped (e.g. read-only adapter, agent not installed).
   */
  syncResults?: SyncProjectionReport[]
  /** Profile ids whose wrapped DEKs were restored before ciphertext rows. */
  restoredRetrievalKeyProfiles?: string[]
  /**
   * Set when the package carried a DIFFERENT pet than the one on this machine.
   *
   * A pet is a singular thing. None of the three generic merge strategies is
   * right for it: `duplicate` would mint a second row that `getPetProfile()`
   * can never read, `overwrite` would silently delete a pet someone has raised
   * for months, and `skip` would tell the user their pet was restored when it
   * was not. So the import keeps the local pet, reports the collision, and
   * lets the user decide.
   */
  petProfileConflict?: {
    localName: string | null
    localLevel: number
    incomingName: string | null
    incomingLevel: number
  }
  /**
   * Pet appearance assets this device lacks after the restore (ADR-0058):
   * a Live2D model whose files did not arrive, or a skin a setting or binding
   * selects that is not installed. The receipt names each with re-import as
   * the recovery. Absent when the backup carried no pet appearance data.
   */
  missingPetAssets?: MissingPetAsset[]
}

export interface LocalStorageImportReport {
  /** Persist keys that were applied. */
  written: string[]
  /** Persist keys present in the package that no module knows how to apply. */
  skipped: string[]
  /** Persist keys whose write threw — the rollback path will list them. */
  errors: { key: string; error: string }[]
  /** Persist keys that we restored from `preSnap` after a failure. */
  restoredFromPreSnap?: string[]
}

export interface SyncProjectionReport {
  agentId: string
  ok: boolean
  /** A short reason string when `ok=false`; `undefined` on success. */
  reason?: string
  /** When `ok=true`, the count of servers projected. */
  count?: number
}
