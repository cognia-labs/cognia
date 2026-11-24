/**
 * What every `retrieval-domain` member needs when it turns its chunks into
 * search rows: which rows have vectors. A row's collection name is recorded
 * even when its generation was indexed by keyword only (no embedding was
 * configured), so a row keeps `vectorCollection` only when its generation
 * was built with vectors. A row from before generations existed keeps it.
 */

import { getRetrievalGenerationFingerprints } from "@/lib/db/retrieval-control"
import { KEYWORD_PROFILE_FINGERPRINT } from "./fingerprint"

interface ChunkWithVectorHome {
  generationId?: string
  vectorCollection?: string
}

/** The collection to search each row's vector in, or `undefined` when it has none. */
export async function vectorCollectionResolver<T extends ChunkWithVectorHome>(
  rows: readonly T[]
): Promise<(row: T) => string | undefined> {
  const fingerprints = await getRetrievalGenerationFingerprints(
    rows.flatMap((row) => (row.generationId ? [row.generationId] : []))
  )
  return (row) =>
    row.generationId && fingerprints.get(row.generationId) === KEYWORD_PROFILE_FINGERPRINT
      ? undefined
      : row.vectorCollection || undefined
}

/** A generation key from the rows themselves: their number and the newest write. */
export function rowsGenerationKey(
  scopeKey: string,
  rows: readonly { createdAt?: number; generationId?: string }[]
): string {
  let newest = 0
  for (const row of rows) newest = Math.max(newest, row.createdAt ?? 0)
  return `${scopeKey}:${rows.length}:${newest}`
}
