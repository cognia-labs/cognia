/**
 * Rebuild on a profile change (ADR-0115 §12.4): when what the corpora are
 * indexed with changes (the embedding model or the vector backend), every
 * corpus is rebuilt once from its stored originals. Keyword rows are rebuilt
 * too, so a corpus never mixes generations of two profiles.
 *
 * The rebuilds are durable `reindex` jobs in the retrieval job queue
 * (`lib/db/retrieval-control.ts`), one per corpus and fingerprint, so a
 * closed window resumes them and a repeated save queues nothing twice. The
 * domains are the `retrieval-domain` port's members: each lists its corpora
 * and rebuilds one on request. A job queued for a profile the settings have
 * since left is skipped, not run.
 */

import { loadPortCollection } from "@/lib/modules/ports"
import {
  claimNextRetrievalJob,
  enqueueRetrievalJob,
  finishRetrievalJob,
  heartbeatStoredRetrievalJob,
} from "@/lib/db/retrieval-control"
import type { RetrievalJobRow } from "@/lib/db/retrieval-control-types"
import type {
  RetrievalDomainPort,
  RetrievalRebuildOutcome,
} from "@/types/modules/ports/retrieval-domain"
import { retrievalProfileFingerprint } from "./fingerprint"

const REINDEX_MAX_ATTEMPTS = 3
const LEASE_TTL_MS = 5 * 60_000
const HEARTBEAT_MS = 60_000
const IDLE_POLL_MS = 30_000
/** Retry backoff: 30 s, then 2 min. */
const RETRY_DELAYS_MS = [30_000, 120_000]

type Wake = () => void
const wakers = new Set<Wake>()

/** Queue one rebuild per corpus of every domain for `profileFingerprint`. */
export async function enqueueRetrievalReindex(input: {
  profileFingerprint: string
  now?: number
}): Promise<{ queued: number }> {
  const now = input.now ?? Date.now()
  const { members } = await loadPortCollection("retrieval-domain")
  let queued = 0
  for (const { port } of members) {
    for (const corpus of await port.listCorpora()) {
      const id = `rjob_${crypto.randomUUID()}`
      const row = await enqueueRetrievalJob({
        id,
        dedupeKey: `reindex:${corpus.corpusId}:${input.profileFingerprint}`,
        kind: "reindex",
        corpusId: corpus.corpusId,
        profileFingerprint: input.profileFingerprint,
        queuedAt: now,
        maxAttempts: REINDEX_MAX_ATTEMPTS,
      })
      // An active job for the same corpus and profile is kept, not doubled.
      if (row.id === id) queued += 1
    }
  }
  for (const wake of wakers) wake()
  return { queued }
}

export interface RetrievalReindexWorkerOptions {
  /** Defaults to the current settings' fingerprint, read per job. */
  currentFingerprint?: () => Promise<string>
  /** Defaults to the `retrieval-domain` port members. */
  domains?: () => Promise<readonly RetrievalDomainPort[]>
  now?: () => number
  idlePollMs?: number
}

/**
 * Drain the queued rebuilds one at a time until stopped. Returns the stop
 * function; stopping aborts the running rebuild, whose job the next worker
 * reclaims once its lease lapses.
 */
export function startRetrievalReindexWorker(
  options: RetrievalReindexWorkerOptions = {}
): () => void {
  const workerId = `retrieval-reindex:${crypto.randomUUID()}`
  const controller = new AbortController()
  const now = options.now ?? Date.now
  let sleeping: { timer: ReturnType<typeof setTimeout>; resolve: () => void } | undefined
  const wake: Wake = () => {
    if (!sleeping) return
    clearTimeout(sleeping.timer)
    sleeping.resolve()
  }
  wakers.add(wake)

  const idle = (ms: number) =>
    new Promise<void>((resolve) => {
      const done = () => {
        sleeping = undefined
        resolve()
      }
      sleeping = { timer: setTimeout(done, ms), resolve: done }
    })

  void (async () => {
    while (!controller.signal.aborted) {
      let job: RetrievalJobRow | undefined
      try {
        job = await claimNextRetrievalJob(workerId, now(), LEASE_TTL_MS, ["reindex"])
      } catch {
        job = undefined
      }
      if (!job) {
        await idle(options.idlePollMs ?? IDLE_POLL_MS)
        continue
      }
      await runReindexJob(job, workerId, controller.signal, options, now)
    }
  })()

  return () => {
    wakers.delete(wake)
    controller.abort()
    wake()
  }
}

/** Run one claimed rebuild to a terminal state (or a retry). Exported for tests. */
export async function runReindexJob(
  job: RetrievalJobRow,
  workerId: string,
  signal: AbortSignal,
  options: RetrievalReindexWorkerOptions = {},
  now: () => number = Date.now
): Promise<void> {
  const current = await (options.currentFingerprint ?? currentProfileFingerprint)()
  if (job.profileFingerprint !== current) {
    await finishRetrievalJob(job.id, "skipped", { resultCode: "superseded", now: now() })
    return
  }
  const domains = await (options.domains ?? domainPorts)()
  const domain = domains.find((port) => job.corpusId.startsWith(port.corpusPrefix))
  if (!domain) {
    await finishRetrievalJob(job.id, "failed", { resultCode: "domain_unavailable", now: now() })
    return
  }

  const heartbeat = setInterval(() => {
    void heartbeatStoredRetrievalJob(job.id, workerId, now(), LEASE_TTL_MS).catch(() => undefined)
  }, HEARTBEAT_MS)
  let outcome: RetrievalRebuildOutcome
  try {
    outcome = await domain.rebuildCorpus(job.corpusId, signal)
  } catch (error) {
    clearInterval(heartbeat)
    // A stopped worker leaves the job running; its lease lapses and the next
    // worker reclaims it.
    if (signal.aborted) return
    const retryable = job.attempt < job.maxAttempts
    await finishRetrievalJob(job.id, retryable ? "retry_wait" : "failed", {
      resultCode: error instanceof Error ? `rebuild_failed: ${error.message}` : "rebuild_failed",
      ...(retryable ? { nextAttemptAt: now() + retryDelay(job.attempt) } : {}),
      now: now(),
    })
    return
  }
  clearInterval(heartbeat)
  await finishRetrievalJob(job.id, outcome.status === "gone" ? "no_output" : "succeeded", {
    resultCode: resultCodeOf(outcome),
    now: now(),
  })
}

function resultCodeOf(outcome: RetrievalRebuildOutcome): string {
  if (outcome.status === "gone") return "corpus_gone"
  if (outcome.status === "queued") return `queued:${outcome.sources}`
  return outcome.failed > 0 ? `rebuilt_partial:${outcome.failed}` : `rebuilt:${outcome.sources}`
}

function retryDelay(attempt: number): number {
  return RETRY_DELAYS_MS[Math.min(attempt - 1, RETRY_DELAYS_MS.length - 1)]
}

async function currentProfileFingerprint(): Promise<string> {
  const { getRetrievalSettings } = await import("./settings-store")
  return retrievalProfileFingerprint(await getRetrievalSettings())
}

async function domainPorts(): Promise<readonly RetrievalDomainPort[]> {
  return (await loadPortCollection("retrieval-domain")).members.map((member) => member.port)
}
