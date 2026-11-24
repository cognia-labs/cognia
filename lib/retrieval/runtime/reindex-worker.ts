/**
 * The retrieval rebuild drain as a module runtime on the renderer hosts
 * (ADR-0250 §14 M2). It drains the `reindex` jobs a retrieval settings save
 * queues when the embedding model or the vector backend changed, so every
 * corpus is rebuilt from its originals even if the window closed mid-way.
 * With nothing queued it polls the queue and does nothing else.
 */

export async function start(): Promise<() => void> {
  const { startRetrievalReindexWorker } = await import("../reindex")
  return startRetrievalReindexWorker()
}
