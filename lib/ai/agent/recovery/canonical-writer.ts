import type { AgentEventEnvelope } from "@cognia/agent-config-types/agent-execution"
import { appendCanonicalEnvelopes } from "@/lib/ai/agent/recovery/canonical-log"

/** Past this many envelopes waiting for the store, the producer waits with them. */
const MAX_WAITING_ENVELOPES = 256

export interface CanonicalEnvelopeWriter {
  /**
   * Queue one envelope. Resolves at once while the store keeps up; throws what
   * an earlier append failed with, so a broken log is never written past.
   */
  push(envelope: AgentEventEnvelope): Promise<void>
  /** Resolves once everything queued so far is durable. */
  flush(): Promise<void>
}

/**
 * Append one run's envelopes in order without a transaction per event.
 *
 * Whatever is queued while an append runs goes out together as the next one:
 * a slow store makes the batches bigger, not the stream slower, and nothing
 * waits on a timer. The producer calls `flush` before it lets anyone act on an
 * event that must not be lost (a tool call, a permission request, the end of
 * the turn).
 */
export function createCanonicalEnvelopeWriter(runId: string): CanonicalEnvelopeWriter {
  let waiting: AgentEventEnvelope[] = []
  let writing: Promise<void> | undefined
  let failure: { error: unknown } | undefined

  const write = async () => {
    try {
      while (waiting.length > 0) {
        const batch = waiting
        waiting = []
        await appendCanonicalEnvelopes(runId, batch)
      }
    } catch (error) {
      failure = { error }
    } finally {
      writing = undefined
    }
  }
  const flush = async () => {
    if (waiting.length > 0 && !failure) writing ??= write()
    await writing
    if (failure) throw failure.error
  }

  return {
    async push(envelope) {
      if (failure) throw failure.error
      waiting.push(envelope)
      if (waiting.length >= MAX_WAITING_ENVELOPES) return flush()
      writing ??= write()
    },
    flush,
  }
}
