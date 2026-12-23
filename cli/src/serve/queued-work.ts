/**
 * How much work the operator brain has accepted and not started. Every pong
 * carries it, and the server keeps the last count in its run history, so an
 * outage can say how much was waiting. Counts only: no ids, no task content.
 */

/** Reads are on every pong; the store is asked at most this often. */
const REFRESH_MS = 5_000

/** Chat messages waiting for their conversation, and runs waiting to start. */
export async function countQueuedWork(): Promise<number> {
  const { getDb } = await import("@/lib/db/schema")
  const db = getDb()
  const [messages, runs] = await Promise.all([
    db.connectorInboundJobs.where("status").anyOf("queued", "steering").count(),
    db.executionRuns.where("status").equals("queued").count(),
  ])
  return messages + runs
}

/**
 * The latest count, asked for synchronously. A read starts a new count when
 * the last one has aged; `undefined` until the first one finished. A failed
 * count keeps the last good one.
 */
export function createQueuedWorkGauge(
  count: () => Promise<number> = countQueuedWork,
  now: () => number = Date.now
): () => number | undefined {
  let latest: number | undefined
  let countedAt = Number.NEGATIVE_INFINITY
  let counting = false
  return () => {
    if (!counting && now() - countedAt >= REFRESH_MS) {
      counting = true
      countedAt = now()
      void count()
        .then((value) => {
          latest = value
        })
        .catch(() => undefined)
        .finally(() => {
          counting = false
        })
    }
    return latest
  }
}
