/**
 * Artifact Publications (ADR-0261 §1, §2): immutable, user-confirmed snapshots
 * of an Artifact source, owned by the `artifact` module.
 *
 * Publishing reads the source from the account database, never from the
 * in-memory store: the store's writes are debounced, and what the user
 * confirmed must be exactly what was committed. Pending writes are flushed
 * first, then the row is read, checked against the version the user saw, and
 * snapshotted in one transaction together with whatever the caller adds
 * (`artifact-app` moves its Install's pointer there).
 *
 * The digest is SHA-256 over a length-prefixed encoding of the identifying
 * fields and the content, so a launch can verify the bytes it is about to run.
 * It is computed outside the transaction (WebCrypto is not an IndexedDB
 * operation and would let the transaction commit early); the transaction then
 * re-checks that the source still holds exactly the hashed content.
 */
import { APP_VERSION } from "@/lib/app-version"
import type { Table } from "dexie"
import { getDb } from "@/lib/db/schema"
import { flushPendingAccountWrites } from "@/lib/accounts/pending-write-flush"
import { sha256Bytes } from "@/lib/utils/hash"
import type { ArtifactType } from "@cognia/plugin-contract/types/artifact/artifact"
import type {
  ArtifactPublication,
  ArtifactPublicationKind,
  ArtifactPublishErrorCode,
} from "@/types/artifact/publication"

/** The largest executable a publication may hold, in UTF-8 bytes. */
export const MAX_PUBLICATION_BYTES = 1024 * 1024

/** The publication kind an Artifact type publishes as, or `null`. */
export function publicationKindOf(type: ArtifactType): ArtifactPublicationKind | null {
  return type === "html" || type === "react" ? type : null
}

export class ArtifactPublishError extends Error {
  constructor(readonly code: ArtifactPublishErrorCode) {
    super(`artifact publish refused: ${code}`)
    this.name = "ArtifactPublishError"
  }
}

const encoder = new TextEncoder()

/** The fields a digest covers. */
export interface PublicationDigestInput {
  artifactId: string
  sourceVersion: number
  kind: ArtifactPublicationKind
  content: string
}

/**
 * The canonical bytes a digest is taken over: each field, in a fixed order,
 * as `<UTF-8 byte length>:<bytes>\n`. Lengths make the encoding unambiguous —
 * no field can bleed into the next.
 */
export function encodePublication(input: PublicationDigestInput): Uint8Array {
  const fields = [
    "cognia-artifact-publication",
    input.artifactId,
    String(input.sourceVersion),
    input.kind,
    input.content,
  ]
  const parts = fields.map((field) => {
    const bytes = encoder.encode(field)
    return [encoder.encode(`${bytes.length}:`), bytes, encoder.encode("\n")]
  })
  const flat = parts.flat()
  const out = new Uint8Array(flat.reduce((sum, part) => sum + part.length, 0))
  let offset = 0
  for (const part of flat) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

export function publicationDigest(input: PublicationDigestInput): Promise<string> {
  return sha256Bytes(encodePublication(input))
}

/** Whether a stored publication still hashes to its digest. */
export async function verifyPublication(publication: ArtifactPublication): Promise<boolean> {
  return (await publicationDigest(publication)) === publication.digest
}

/** The build that publishes, recorded for diagnostics only. */
export function currentHostBuild(): string {
  return APP_VERSION
}

export interface PublishArtifactInput {
  artifactId: string
  /** The source version the user confirmed; anything newer is `source_changed`. */
  expectedSourceVersion: number
  /** Tables the caller writes inside the same transaction. */
  tables?: readonly Table[]
  /**
   * Runs inside the publish transaction, after the publication is written.
   * Only Dexie operations may be awaited here. Throwing aborts the publish.
   */
  within?: (publication: ArtifactPublication) => Promise<void>
  /** Test seams. */
  now?: () => number
  newId?: () => string
}

/** Snapshot the committed source as a new publication. */
export async function publishArtifact(input: PublishArtifactInput): Promise<ArtifactPublication> {
  await flushPendingAccountWrites()
  const db = getDb()
  const row = await db.artifacts.get(input.artifactId)
  if (!row) throw new ArtifactPublishError("source_missing")
  const kind = publicationKindOf(row.type)
  if (!kind) throw new ArtifactPublishError("unsupported_kind")
  if (row.content.trim().length === 0) throw new ArtifactPublishError("empty")
  if (encoder.encode(row.content).length > MAX_PUBLICATION_BYTES) {
    throw new ArtifactPublishError("too_large")
  }
  if (row.version !== input.expectedSourceVersion) {
    throw new ArtifactPublishError("source_changed")
  }
  const content = row.content
  const digest = await publicationDigest({
    artifactId: row.id,
    sourceVersion: row.version,
    kind,
    content,
  })
  const publication: ArtifactPublication = {
    publicationId: (input.newId ?? (() => crypto.randomUUID()))(),
    artifactId: row.id,
    sourceVersion: row.version,
    kind,
    title: row.title,
    content,
    digest,
    hostBuild: currentHostBuild(),
    createdAt: (input.now ?? Date.now)(),
  }
  await db.transaction(
    "rw",
    [db.artifacts, db.artifactPublications, ...(input.tables ?? [])],
    async () => {
      const current = await db.artifacts.get(input.artifactId)
      if (!current) throw new ArtifactPublishError("source_missing")
      if (current.version !== row.version || current.content !== content) {
        throw new ArtifactPublishError("source_changed")
      }
      await db.artifactPublications.add(publication)
      await input.within?.(publication)
    }
  )
  return publication
}

/**
 * The publications table, for a caller that must include it in its own
 * transaction (a rollback retains publications while it moves its pointer).
 * Read and write it through this module's functions, never directly.
 */
export function publicationTable(): Table<ArtifactPublication, string> {
  return getDb().artifactPublications
}

export function readPublication(publicationId: string): Promise<ArtifactPublication | undefined> {
  return getDb().artifactPublications.get(publicationId)
}

/** An Artifact's publications, oldest first. */
export function listPublications(artifactId: string): Promise<ArtifactPublication[]> {
  return getDb()
    .artifactPublications.where("[artifactId+createdAt]")
    .between([artifactId, -Infinity], [artifactId, Infinity])
    .toArray()
}

/**
 * Delete an Artifact's publications that are not in `keep`. Joins the
 * caller's transaction when one is open on `artifactPublications`. Returns
 * the IDs removed.
 */
export async function retainPublications(
  artifactId: string,
  keep: ReadonlySet<string>
): Promise<string[]> {
  const db = getDb()
  const doomed = (await db.artifactPublications.where("artifactId").equals(artifactId).toArray())
    .filter((publication) => !keep.has(publication.publicationId))
    .map((publication) => publication.publicationId)
  if (doomed.length) await db.artifactPublications.bulkDelete(doomed)
  return doomed
}
