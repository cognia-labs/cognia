/**
 * The twins as a `retrieval-domain` member (ADR-0115 §12.4): one corpus per
 * twin. A profile change rebuilds a twin's whole index (`rebuildTwinIndex`):
 * its old rows and vectors are dropped and one re-ingest job is queued for
 * its sources, which the twin worker runs under the current settings —
 * keyword rows always, vectors when an embedding is ready.
 */

import { getDb } from "@/lib/db/schema"
import type { RetrievalDomainPort } from "@/types/modules/ports/retrieval-domain"
import { rebuildTwinIndex } from "./lifecycle"

/** A twin's corpus; its generations are filed per source under it. */
export const TWIN_CORPUS_PREFIX = "twin:"

export function twinCorpusId(twinId: string): string {
  return `${TWIN_CORPUS_PREFIX}${twinId}`
}

/** The twin a reindex corpus names (a per-source generation id names it too). */
export function twinIdOfCorpus(corpusId: string): string | undefined {
  if (!corpusId.startsWith(TWIN_CORPUS_PREFIX)) return undefined
  const twinId = corpusId.slice(TWIN_CORPUS_PREFIX.length).split(":source:")[0]
  return twinId || undefined
}

export const port: RetrievalDomainPort = {
  domain: "twin",
  corpusPrefix: TWIN_CORPUS_PREFIX,

  async listCorpora() {
    const twinIds = await getDb().twins.toCollection().primaryKeys()
    return twinIds.map((twinId) => ({ corpusId: twinCorpusId(String(twinId)) }))
  },

  async rebuildCorpus(corpusId, signal) {
    const twinId = twinIdOfCorpus(corpusId)
    if (!twinId) return { status: "gone" }
    signal.throwIfAborted()
    const result = await rebuildTwinIndex(twinId)
    if (!result.ok) throw new Error(`Twin index rebuild failed at ${result.stage}: ${result.error}`)
    if (!result.rebuilt) return { status: "gone" }
    return { status: "queued", sources: result.value?.sourceIds.length ?? 0 }
  },
}
