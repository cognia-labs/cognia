/**
 * Publishing the vector of one memory.
 *
 * Embedding is slow, and a memory can be edited, archived or deleted while it
 * runs. So a vector document belongs to one WORDING: its id carries the text's
 * hash. A late task can then only ever write the document of the wording it was
 * given, never replace the document another task published, and the row is
 * pointed at a document only while it still holds that wording.
 */

import { hasNoLeakingPii } from "@cognia/redact"
import { getMemory, recordMemoryVector } from "@/lib/db/memories"
import { noteMemoryVectorFailure } from "@/lib/memory/lifecycle/enqueue-reconcile"
import type { MemoryVectorSink } from "@/lib/memory/runtime/build-deps"
import { hashContent } from "@/lib/project-knowledge/ingest/ingest-file"

/** The vector document holding `text` as said by memory `memoryId`. */
export function memoryVectorDocId(memoryId: string, text: string): string {
  return `${memoryId}:${hashContent(text)}`
}

export interface PublishMemoryVectorInput {
  memory: { id: string; text: string }
  sink: Pick<MemoryVectorSink, "upsert" | "delete">
  /** The transaction a durable worker fences its canonical writes with. */
  write?: <T>(apply: () => Promise<T>) => Promise<T>
  /** False once the account the memory belongs to is no longer open. */
  isActive?: () => boolean
}

/**
 * - `published`: the row now points at this wording's vector.
 * - `superseded`: the memory moved on while it was embedded; whoever changed it
 *   publishes the new wording.
 */
export type PublishMemoryVectorOutcome = "published" | "superseded"

/** Rejects when the embedder or the store fails; the memory itself is untouched. */
export async function publishMemoryVector(
  input: PublishMemoryVectorInput
): Promise<PublishMemoryVectorOutcome> {
  const { memory, sink } = input
  const isActive = input.isActive ?? (() => true)
  const write = input.write ?? (<T>(apply: () => Promise<T>) => apply())
  const docId = memoryVectorDocId(memory.id, memory.text)
  await sink.upsert(docId, memory.text)
  // Another account is open: its database must not be asked about this row. The
  // unreferenced document is swept by the next vector reconcile.
  if (!isActive()) return "superseded"

  const recorded = await write(() =>
    recordMemoryVector(memory.id, memory.text, {
      vectorDocId: docId,
      vectorTextHash: hashContent(memory.text),
    })
  )
  if (!recorded.recorded) {
    const live = isActive() ? await getMemory(memory.id) : undefined
    // An edit undone in the meantime points back at this very document.
    if (live?.vectorDocId !== docId) await discardDocument(sink, docId)
    return "superseded"
  }
  if (recorded.replacedDocId) await discardDocument(sink, recorded.replacedDocId)
  return "published"
}

/** Best effort: no row points at the document, and the next reconcile sweeps it. */
async function discardDocument(
  sink: PublishMemoryVectorInput["sink"],
  docId: string
): Promise<void> {
  try {
    await sink.delete([docId])
  } catch {
    // Unreachable store: the document stays unreferenced until the sweep.
  }
}

export interface SyncMemoryVectorInput extends Omit<PublishMemoryVectorInput, "memory" | "sink"> {
  /** The memory as just written. */
  memory: { id: string; text: string; vectorDocId?: string }
  /** Absent when memory embeds nothing here; the memory stays keyword-searchable. */
  sink: PublishMemoryVectorInput["sink"] | undefined
}

/**
 * Follow a canonical write with its vector. The write has already landed and
 * keyword recall finds it, so a failure is only counted towards the next vector
 * reconcile.
 */
export async function syncMemoryVector(input: SyncMemoryVectorInput): Promise<void> {
  const { memory, sink } = input
  const isActive = input.isActive ?? (() => true)
  if (!sink || !isActive()) return
  try {
    if (hasNoLeakingPii(memory.text)) {
      await publishMemoryVector({ ...input, sink })
    } else if (memory.vectorDocId) {
      // Never embed it, and drop the vector of the wording it replaced.
      await sink.delete([memory.vectorDocId])
    }
  } catch {
    if (isActive()) noteMemoryVectorFailure()
  }
}
