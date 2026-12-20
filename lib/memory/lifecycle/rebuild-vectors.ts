/**
 * Rebuild the memory vector collection after the retrieval profile changed
 * (ADR-0115 §12.4): the embedding model or the vector backend the retrieval
 * settings name. Vectors made under the old profile describe another space,
 * often of another dimension, so the whole `cognia_memory` collection is
 * dropped and every memory the background reconcile may embed is embedded
 * again: active, readable by the local person, and free of leaking PII.
 *
 * A memory that cannot be embedded now (memory is off, the privacy gate
 * withholds the embedder, the upsert failed) loses its text hash, so the
 * daily vector reconcile re-embeds it once it can. Another person's memories
 * are left to their owner's next write, as the reconcile leaves them.
 */

import { hasNoLeakingPii } from "@cognia/redact"
import { getMemory, listMemories, updateMemory } from "@/lib/db/memories"
import { getSettings } from "@/lib/db/settings"
import { hashContent } from "@/lib/project-knowledge/ingest/ingest-file"
import { buildRetrievalIngestDeps, ingestStoreOf } from "@/lib/retrieval/ingest/deps"
import { resolveMemoryConfig } from "@cognia/plugin-contract/types/memory/memory"
import type { RetrievalRebuildOutcome } from "@/types/modules/ports/retrieval-domain"
import {
  filterPersonalMemories,
  MEMORY_VECTOR_COLLECTION,
  tryBuildMemoryVectorSink,
} from "../runtime/build-deps"

export async function rebuildMemoryVectors(signal: AbortSignal): Promise<RetrievalRebuildOutcome> {
  const config = resolveMemoryConfig((await getSettings().catch(() => undefined))?.memory)
  signal.throwIfAborted()
  const store = ingestStoreOf(await buildRetrievalIngestDeps())
  await store?.deleteCollection(MEMORY_VECTOR_COLLECTION)
  signal.throwIfAborted()

  const sink = await tryBuildMemoryVectorSink(config)
  const readable = await filterPersonalMemories(await listMemories({ status: "active" }))
  let sources = 0
  let failed = 0
  for (const row of readable) {
    signal.throwIfAborted()
    // PII-bearing text never lives in the vector store; the reconcile skips it too.
    if (!hasNoLeakingPii(row.text)) continue
    const docId = row.vectorDocId ?? row.id
    const embedded = sink ? await embed(sink, row.id, docId, row.text) : "skipped"
    if (embedded === "embedded") sources += 1
    else {
      if (embedded === "failed") failed += 1
      // Stale or missing: the daily reconcile re-embeds a row without its hash.
      if (row.vectorTextHash) await updateMemory(row.id, { vectorTextHash: undefined })
    }
  }
  return { status: "rebuilt", sources, failed }
}

type EmbedOutcome = "embedded" | "failed" | "skipped"

async function embed(
  sink: NonNullable<Awaited<ReturnType<typeof tryBuildMemoryVectorSink>>>,
  memoryId: string,
  docId: string,
  text: string
): Promise<EmbedOutcome> {
  try {
    await sink.upsert(docId, text)
  } catch {
    return "failed"
  }
  // The memory may have changed while it was embedded: keep its vector in step.
  const live = await getMemory(memoryId)
  if (!live || live.status !== "active") {
    await sink.delete([docId]).catch(() => undefined)
    return "skipped"
  }
  if (live.text !== text) {
    if (!hasNoLeakingPii(live.text)) {
      await sink.delete([docId]).catch(() => undefined)
      return "skipped"
    }
    try {
      await sink.upsert(docId, live.text)
    } catch {
      return "failed"
    }
  }
  await updateMemory(memoryId, { vectorDocId: docId, vectorTextHash: hashContent(live.text) })
  return "embedded"
}
