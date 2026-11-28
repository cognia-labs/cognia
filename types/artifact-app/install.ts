/**
 * Artifact App records (ADR-0261 §1), owned by the `artifact-app` module.
 *
 * An Install says that one Artifact is an Artifact App on this device. It is
 * device-local: it never enters a backup or a sync, because its OS entry and
 * its receipts exist only here. The app's data and its pre-publication
 * snapshots are keyed by the Artifact, not the Install, so a restored backup
 * reconnects to a fresh Install.
 *
 * No record carries a format or schema version; only the current shape exists.
 */
import type { StorageJson } from "@/lib/artifacts/runtime/storage-protocol"

/**
 * - `installing`: the user confirmed; the OS entry is being created.
 * - `installed`: the entry exists and was verified.
 * - `disabled`: the source became unreachable some way deletion protection
 *   did not cover; the app does not launch until republished or removed.
 * - `removing`: uninstall started; launching is refused until it completes.
 */
export type ArtifactAppInstallState = "installing" | "installed" | "disabled" | "removing"

/** What the OS entry's icon is drawn from. */
export type ArtifactAppIcon =
  | {
      kind: "tile"
      /** One grapheme: the name's first letter or an emoji. */
      glyph: string
      /** Background colour as `#rrggbb`. */
      background: string
    }
  | {
      kind: "image"
      /** A PNG data URL, at most 1024×1024, as the user uploaded it. */
      dataUrl: string
    }

export interface ArtifactAppInstall {
  /** Random; a reinstall gets a new one. */
  installId: string
  /** Unique: one Install per Artifact per device. */
  artifactId: string
  /** The source's project when it was installed, for deletion prompts. */
  projectId?: string
  /** The source's conversation when it was installed, for deletion prompts. */
  sessionId: string
  /** The publication the app runs. */
  publicationId: string
  /**
   * The last publication known to reach runtime ready on this device. A
   * rollback target counts: only a publication that reached ready becomes a
   * fallback.
   */
  readyPublicationId?: string
  /** The publication a rollback goes back to. */
  fallbackPublicationId?: string
  state: ArtifactAppInstallState
  /** Bumped by every operation; a late answer to an older one is ignored. */
  operationGeneration: number
  /** The name the OS entry shows. The user confirmed showing it on this desktop. */
  displayName: string
  icon: ArtifactAppIcon
  /** Epoch milliseconds. */
  createdAt: number
  updatedAt: number
}

/** One key of an app's data. */
export interface ArtifactAppDataRow {
  artifactId: string
  key: string
  value: StorageJson
  /** Epoch milliseconds. */
  updatedAt: number
}

/**
 * An app's whole data set as it was before a publication first wrote to it,
 * so a rollback can take the data back too (ADR-0261 §3).
 */
export interface ArtifactAppDataSnapshot {
  artifactId: string
  publicationId: string
  entries: Array<[key: string, value: StorageJson]>
  /** Epoch milliseconds. */
  takenAt: number
}
