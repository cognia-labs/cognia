/**
 * An Artifact Publication (ADR-0261 §1): an immutable snapshot of an Artifact
 * source that the user chose to publish. It belongs to the source, not to any
 * install, so uninstalling and reinstalling keeps the history, and anything
 * that publishes an Artifact elsewhere can publish the same record.
 *
 * Stored in `artifactPublications` (owned by the `artifact` module). It has no
 * format or schema version: only the current shape exists. `hostBuild` is
 * provenance for diagnostics and gates nothing.
 */

/** The Artifact types that can be published: the two that run scripts. */
export type ArtifactPublicationKind = "html" | "react"

export interface ArtifactPublication {
  publicationId: string
  artifactId: string
  /** The source's `version` when it was published. */
  sourceVersion: number
  kind: ArtifactPublicationKind
  /** The source title when it was published. */
  title: string
  /** The executable content, byte-for-byte as published. */
  content: string
  /** Lower-case hex SHA-256 over the canonical encoding (`publicationDigest`). */
  digest: string
  /** The Cognia build that published it. Diagnostics only. */
  hostBuild: string
  /** Epoch milliseconds. */
  createdAt: number
}

/** Why a publish was refused. Stable codes; the UI translates them. */
export type ArtifactPublishErrorCode =
  "source_missing" | "source_changed" | "unsupported_kind" | "too_large" | "empty"
