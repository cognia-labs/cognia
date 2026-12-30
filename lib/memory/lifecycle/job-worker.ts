/**
 * Background worker (`drainMemoryJobs`) that claims and executes queued memory
 * extraction, consolidation, and claim-recheck jobs.
 *
 * Maintains lease heartbeats with fencing epochs, enforces PII redaction and
 * untrusted-context contamination policies, and records audit events and job
 * outcomes.
 */
import { getSettings } from "@/lib/db/settings"
import {
  appendMemoryAuditEvent,
  claimNextMemoryJob,
  finishMemoryJob,
  failMemoryJob,
  isMemoryJobClaimActive,
  requeueMemoryJob,
  MemoryJobWriteError,
} from "@/lib/db/memory-governance"
import { listMemories, listProjectClaimsNeedingRecheck } from "@/lib/db/memories"
import { resolveMemoryConfig, type MemoryConfig } from "@cognia/plugin-contract/types/memory/memory"
import type { MemoryJob } from "@cognia/memory/types"
import { MemoryExtractionError } from "@cognia/memory/write"
import {
  MemoryJobPostponedError,
  MemoryJobProcessingError,
  MemoryJobTerminalError,
} from "@/lib/memory/lifecycle/job-errors"
import { startMemoryJobHeartbeat } from "@/lib/memory/lifecycle/job-heartbeat"
import {
  processSessionDistill,
  processTurnExtraction,
} from "@/lib/memory/lifecycle/process-conversation-learning"
import {
  processProjectMining,
  projectMiningRunIdOf,
} from "@/lib/memory/lifecycle/process-project-mining"
import { publishMemoryVector, syncMemoryVector } from "@/lib/memory/runtime/vector-publication"
import { hashContent } from "@/lib/project-knowledge/ingest/ingest-file"
import { hasNoLeakingPii } from "@cognia/redact"

export interface MemoryJobWorkerDeps {
  /** Atomically claims the next runnable memory job for `workerId`, or returns `undefined` if the queue is empty. */
  claimNext: (workerId: string) => Promise<MemoryJob | undefined>
  /** Marks a claimed job completed with its final outcome, guarded by `workerId` and `fencingEpoch`. */
  finish: (
    id: string,
    outcome: MemoryJobProcessOutcome,
    workerId: string,
    fencingEpoch?: number
  ) => Promise<unknown>
  /** Records a retryable or terminal failure code for a claimed job, guarded by `workerId` and `fencingEpoch`. */
  fail: (id: string, code: string, workerId: string, fencingEpoch?: number) => Promise<unknown>
  /**
   * Restore a running job to `queued` without consuming an attempt: its
   * backfill is paused, or its conversation is busy until `nextAttemptAt`.
   */
  requeue?: (
    id: string,
    workerId: string,
    fencingEpoch?: number,
    nextAttemptAt?: number
  ) => Promise<unknown>
  /** Executes the claimed job's extraction, consolidation, or recheck work and returns its outcome. */
  process: (job: MemoryJob) => Promise<MemoryJobProcessOutcome>
  /** Keeps the lease alive while `process` runs. Returns its own stopper. */
  heartbeat?: (
    jobId: string,
    workerId: string,
    fencingEpoch: number | undefined,
    onLeaseLost: () => void
  ) => () => void
}

export interface MemoryJobProcessOutcome {
  status: "succeeded" | "no_output" | "skipped"
  resultCode: string
}

export interface DrainMemoryJobsOptions {
  workerId?: string
  maxJobs?: number
  /** Stop claiming new work; an already claimed job still finishes under its lease. */
  signal?: AbortSignal
}

export async function drainMemoryJobs(
  options: DrainMemoryJobsOptions = {},
  deps: MemoryJobWorkerDeps = defaultWorkerDeps
): Promise<number> {
  const workerId = options.workerId ?? "memory-job-worker"
  const maxJobs = options.maxJobs ?? 20
  let processed = 0
  while (processed < maxJobs && !options.signal?.aborted) {
    const job = await deps.claimNext(workerId)
    if (!job) break
    let lost = false
    const stopHeartbeat = deps.heartbeat?.(job.id, workerId, job.fencingEpoch, () => {
      lost = true
    })
    try {
      const outcome = await deps.process(job)
      // A lost lease is not an error. The extraction may already have written
      // memories, and the worker that stole the job will redo the work, which
      // the consolidator dedupes. What must NOT happen is overwriting the row
      // that the new owner (or the user's cancel) now controls — the epoch is
      // what keeps that guarantee when the same worker id reclaimed the row.
      if (!lost) await deps.finish(job.id, outcome, workerId, job.fencingEpoch)
    } catch (error) {
      const terminal = error instanceof MemoryExtractionError ? error.cause : error
      if (terminal instanceof MemoryJobWriteError && terminal.code === "run_paused") {
        // `requeueMemoryJob` atomically verifies `(workerId, fencingEpoch)`
        // and returns `"lost"` if another worker reclaimed the row, so invoke it
        // even when heartbeat reported lease expiry during a paused sleep window.
        await deps.requeue?.(job.id, workerId, job.fencingEpoch)
        processed += 1
        continue
      }
      if (terminal instanceof MemoryJobPostponedError) {
        await deps.requeue?.(job.id, workerId, job.fencingEpoch, terminal.nextAttemptAt)
        processed += 1
        continue
      }
      if (terminal instanceof MemoryJobTerminalError || terminal instanceof MemoryJobWriteError) {
        if (!lost)
          await deps.finish(
            job.id,
            { status: "skipped", resultCode: terminal.code },
            workerId,
            job.fencingEpoch
          )
        processed += 1
        continue
      }
      if (job.kind === "project-mining" && deps.requeue) {
        const pausedRunId = projectMiningRunIdOf(job.dedupeKey, job.runId, job.sessionId)
        if (pausedRunId) {
          const isPaused = await import("@/lib/db/schema")
            .then(({ getDb }) => getDb().projectMiningRuns?.get(pausedRunId))
            .then((run) => run?.status === "paused")
            .catch(() => false)
          if (isPaused) {
            await deps.requeue(job.id, workerId, job.fencingEpoch)
            processed += 1
            continue
          }
        }
      }
      const code =
        error instanceof MemoryJobProcessingError || error instanceof MemoryExtractionError
          ? error.code
          : "memory_job_processing_failed"
      if (!lost) await deps.fail(job.id, code, workerId, job.fencingEpoch)
    } finally {
      stopHeartbeat?.()
    }
    processed += 1
  }
  return processed
}

/**
 * Serialises every drain in this process.
 *
 * The interval worker and the post-turn drain both call in, and a second
 * concurrent loop would only fight the first for the same rows. Cross-window
 * and cross-process races are already handled one level down, by the
 * `db.transaction("rw")` inside `claimNextMemoryJob`: a second claimer sees a
 * `running` row with a live lease and skips it. This lock is the cheap
 * in-process half, not the correctness boundary, so nothing here needs a Web
 * Lock on top.
 */
let inFlightDrain: Promise<number> | undefined

function withDrainLock(run: () => Promise<number>): Promise<number> {
  if (inFlightDrain) return inFlightDrain
  const started = run().finally(() => {
    inFlightDrain = undefined
  })
  inFlightDrain = started
  return started
}

/**
 * Run at most one job right after a turn, so a user does not wait up to the
 * full interval to see what the turn learned.
 *
 * Bounded at one because a backlog is the interval worker's problem. In a
 * backlog this may run an OLDER job than the turn's own, since claiming is FIFO
 * by `queuedAt`. That is correct, and it is still bounded.
 */
export async function drainMemoryJobsAfterTurn(
  options: DrainMemoryJobsOptions = {},
  deps: MemoryJobWorkerDeps = defaultWorkerDeps
): Promise<number> {
  return withDrainLock(() => drainMemoryJobs({ maxJobs: 1, ...options }, deps))
}

const activeWorkerTickers = new Set<() => void>()

/** Wake any running memory job worker immediately (e.g. after backfill confirm/resume). */
export function nudgeMemoryJobWorker(): void {
  for (const trigger of activeWorkerTickers) {
    trigger()
  }
}

/** Test hook: drop the in-process drain lock between cases. */
export function __resetMemoryDrainLock(): void {
  inFlightDrain = undefined
}

export interface StartMemoryJobWorkerOptions extends DrainMemoryJobsOptions {
  intervalMs?: number
  deps?: MemoryJobWorkerDeps
  /** Escape hatch for tests and for a host that must not touch stored rows. */
  repairNamespaces?: boolean
  /** Injected repair pass; defaults to `repairWorkspaceScopedMemories`. */
  repair?: () => Promise<unknown>
  /** Whether to autonomously advance active workspace history backfills. */
  driveBackfills?: boolean
  /** Injected backfill driver; defaults to `tickActiveWorkspaceBackfills`. */
  tickBackfills?: () => Promise<number>
  /** Injected N4 crash-recovery scrub pass; defaults to `scrubPendingDeletedMemorySources`. */
  scrubDeletedSources?: () => Promise<unknown>
}

export function startMemoryJobWorker(options: StartMemoryJobWorkerOptions = {}): () => void {
  const deps = options.deps ?? defaultWorkerDeps
  const shouldDriveBackfills =
    options.driveBackfills ?? (options.tickBackfills !== undefined || options.deps === undefined)
  const shouldScrubDeletedSources =
    options.scrubDeletedSources !== undefined || options.deps === undefined
  const controller = new AbortController()
  const tick = () => {
    if (controller.signal.aborted || options.signal?.aborted) return
    void withDrainLock(async () => {
      let processed = await drainMemoryJobs({ ...options, signal: controller.signal }, deps)
      if (shouldScrubDeletedSources && !controller.signal.aborted && !options.signal?.aborted) {
        const runScrub = options.scrubDeletedSources ?? defaultScrubDeletedMemorySources
        await runScrub().catch(() => undefined)
      }
      if (!shouldDriveBackfills || controller.signal.aborted || options.signal?.aborted) {
        return processed
      }
      const runBackfillStep = options.tickBackfills ?? defaultTickBackfills
      const enqueuedRuns = await runBackfillStep().catch(() => 0)
      if (enqueuedRuns > 0 && !controller.signal.aborted && !options.signal?.aborted) {
        const extra = await drainMemoryJobs({ ...options, signal: controller.signal }, deps)
        processed += extra
        if (extra > 0 && !controller.signal.aborted && !options.signal?.aborted) {
          await runBackfillStep().catch(() => 0)
        }
      }
      return processed
    }).catch(() => {
      // Storage errors may contain transcript text or paths. Log a stable,
      // content-free diagnostic and let the next interval retry the queue.
      console.warn("Memory job worker drain failed")
    })
  }
  activeWorkerTickers.add(tick)
  // Repair unreadable `workspace` rows once per start. It hangs off the worker
  // rather than off a renderer initializer because every host that can process
  // memory at all already starts this worker, and the repair is idempotent by
  // construction, so a no-op boot costs one indexed read.
  if (options.repairNamespaces !== false) {
    void (options.repair ?? defaultRepairNamespaces)().catch(() => undefined)
  }
  const stopClaims = () => controller.abort()
  options.signal?.addEventListener("abort", stopClaims, { once: true })
  tick()
  const timer = setInterval(tick, options.intervalMs ?? 30_000)
  return () => {
    activeWorkerTickers.delete(tick)
    controller.abort()
    clearInterval(timer)
    options.signal?.removeEventListener("abort", stopClaims)
  }
}

/**
 * How many claims one sweep pass re-checks.
 *
 * The drain budget is 20 jobs per 30s tick and each claim costs a handful of
 * Dexie reads plus a redaction pass, so the sweep is deliberately shallow and
 * runs daily: it exists to catch drift the targeted triggers missed (a crash
 * between a deletion and its enqueue), not to be the primary path.
 */
const CLAIM_SWEEP_BATCH = 25

async function processClaimRevalidation(job: MemoryJob): Promise<MemoryJobProcessOutcome> {
  const { buildClaimRevalidationDeps, revalidateClaim } =
    await import("@/lib/memory/lifecycle/revalidate-claim")
  const deps = await buildClaimRevalidationDeps()

  const targets = job.memoryId
    ? [job.memoryId]
    : (await listProjectClaimsNeedingRecheck(CLAIM_SWEEP_BATCH)).map((memory) => memory.id)
  if (targets.length === 0) {
    return { status: "no_output", resultCode: "no_claims_to_recheck" }
  }

  let invalidated = 0
  let revalidated = 0
  for (const memoryId of targets) {
    const result = await revalidateClaim(memoryId, deps)
    if (result.status === "invalidated") {
      invalidated += 1
      // The console's activity view is how a user finds out a claim stopped
      // being used. An invalidation with no audit row is indistinguishable
      // from one that never happened.
      await appendMemoryAuditEvent({
        action: "invalidated",
        memoryId,
        reason: "evidence_revoked",
        metadata: { support: result.verdict?.support ?? 0 },
      }).catch(() => undefined)
    } else if (result.status === "revalidated") {
      revalidated += 1
    }
  }

  if (invalidated > 0) return { status: "succeeded", resultCode: "claims_invalidated" }
  if (revalidated > 0) return { status: "succeeded", resultCode: "claims_revalidated" }
  return { status: "no_output", resultCode: "nothing_to_recheck" }
}

/** A lazy legacy-hash backfill must not send the entire corpus in one job. */
export const MAX_VECTOR_RECONCILE_UPSERTS = 500

async function processVectorReconcile(
  job: MemoryJob,
  config: MemoryConfig
): Promise<MemoryJobProcessOutcome> {
  const cleanupOnly = !config.enabled || config.temporary
  const { tryBuildMemoryVectorSink, filterPersonalMemories } =
    await import("@/lib/memory/runtime/build-deps")
  const sink = cleanupOnly
    ? await tryBuildMemoryVectorSink(config, { cleanupOnly: true })
    : await tryBuildMemoryVectorSink(config)
  if (!sink) throw new MemoryJobProcessingError("vector_backend_unavailable")

  // Backend snapshot first (when the store can list) so both healing legs and
  // the orphan sweep work off one consistent view.
  const backendIds = sink.listIds ? new Set(await sink.listIds()) : undefined

  const rows = await listMemories({ status: "active" })
  const readableIds = new Set((await filterPersonalMemories(rows)).map((memory) => memory.id))
  const referencedDocIds = new Set<string>()
  let changes = 0
  let upserts = 0
  for (const row of rows) {
    if (!(await isMemoryJobClaimActive(job))) {
      throw new MemoryJobWriteError("job_claim_lost")
    }
    if (!readableIds.has(row.id)) {
      // Keep existing owner-scoped derived vectors; the recall boundary checks
      // their canonical provenance. This background job must not re-embed them.
      if (row.vectorDocId) referencedDocIds.add(row.vectorDocId)
      continue
    }
    // PII-bearing text must not live in the vector store; skipping the row
    // also lets the orphan sweep below remove any legacy embedding of it.
    if (!hasNoLeakingPii(row.text)) continue
    // A missing hash means the document's wording is unknown. Apply exactly the
    // same visibility/PII gates as missing ids, including during lazy backfill.
    const drift =
      !row.vectorDocId ||
      row.vectorTextHash !== hashContent(row.text) ||
      (backendIds && !backendIds.has(row.vectorDocId))
    if (!drift || cleanupOnly || upserts >= MAX_VECTOR_RECONCILE_UPSERTS) {
      if (row.vectorDocId) referencedDocIds.add(row.vectorDocId)
      continue
    }
    const outcome = await publishMemoryVector({
      memory: row,
      sink,
      write: async (apply) => {
        if (!(await isMemoryJobClaimActive(job))) {
          throw new MemoryJobWriteError("job_claim_lost")
        }
        return apply()
      },
    })
    if (outcome === "published") {
      upserts += 1
      changes += 1
    }
  }

  // Orphans: backend docs no active memory pointed at when this pass read it, nor
  // points at now (invalidated or deleted rows whose vector cleanup failed, late
  // embeddings of a wording since replaced). Only possible with a listing API.
  if (backendIds) {
    if (!(await isMemoryJobClaimActive(job))) {
      throw new MemoryJobWriteError("job_claim_lost")
    }
    const live = await listMemories({ status: "active" })
    for (const row of live) if (row.vectorDocId) referencedDocIds.add(row.vectorDocId)
    const orphans = [...backendIds].filter((id) => !referencedDocIds.has(id))
    if (orphans.length > 0) {
      await sink.delete(orphans)
      changes += orphans.length
    }
  }
  return changes > 0
    ? { status: "succeeded", resultCode: "vectors_reconciled" }
    : { status: "no_output", resultCode: "already_consistent" }
}

async function processLifecycleSweep(
  job: MemoryJob,
  config: MemoryConfig
): Promise<MemoryJobProcessOutcome> {
  if (!config.compactColdEpisodic && !config.dedupColdClusters) {
    return { status: "no_output", resultCode: "lifecycle_sweep_disabled" }
  }
  const [
    { runMemoryLifecycleSweep, retentionParamsFor },
    { isDecayable, retentionScore },
    { compactMemoryText },
    { sameMemoryNamespace },
    buildDeps,
    memDb,
    governance,
    { getDb },
  ] = await Promise.all([
    import("@/lib/memory/lifecycle/lifecycle-sweep"),
    import("@cognia/memory/lifecycle"),
    import("@cognia/memory/lifecycle"),
    import("@cognia/memory/write"),
    import("@/lib/memory/runtime/build-deps"),
    import("@/lib/db/memories"),
    import("@/lib/db/memory-governance"),
    import("@/lib/db/schema"),
  ])
  const [reader, sink] = await Promise.all([
    config.dedupColdClusters ? buildDeps.tryBuildMemoryVectorReader(config) : undefined,
    buildDeps.tryBuildMemoryVectorSink(config),
  ])
  const retentionParams = retentionParamsFor(config)
  const threshold = config.coldRetentionThreshold ?? 0.2
  const isStillColdSnapshot = (
    live: import("@cognia/plugin-contract/types/memory/memory").Memory | undefined,
    snapshot: import("@cognia/plugin-contract/types/memory/memory").Memory,
    now: number
  ): live is import("@cognia/plugin-contract/types/memory/memory").Memory =>
    Boolean(
      live &&
      live.status === "active" &&
      live.revisionOf === undefined &&
      live.version === snapshot.version &&
      live.text === snapshot.text &&
      !live.pinned &&
      isDecayable(live) &&
      live.compactedAt === undefined &&
      sameMemoryNamespace(live, snapshot) &&
      retentionScore(live, { now, params: retentionParams }) < threshold
    )

  const syncRevisedVector = async (
    memory: import("@cognia/plugin-contract/types/memory/memory").Memory,
    text: string
  ) => {
    if (!sink) return
    if (!(await buildDeps.filterPersonalMemories([memory])).length) return
    await syncMemoryVector({
      memory: { id: memory.id, text, vectorDocId: memory.vectorDocId },
      sink,
    })
  }

  const report = await runMemoryLifecycleSweep(
    { config },
    {
      listActive: () => listMemories({ status: "active" }),
      ...(reader ? { loadEmbeddings: (rows) => reader.getEmbeddings(rows) } : {}),
      reviseText: async (memory, text, reason, now) => {
        if (!(await isMemoryJobClaimActive(job))) {
          throw new MemoryJobWriteError("job_claim_lost")
        }
        const db = getDb()
        if (db.memories && typeof db.transaction === "function") {
          const applied = await db.transaction("rw", [db.memories], async () => {
            const live = await db.memories.get(memory.id)
            if (!isStillColdSnapshot(live, memory, now)) return false
            await memDb.updateMemory(memory.id, {
              text,
              bumpVersion: true,
              revisionReason: reason,
              compactedAt: now,
            })
            return true
          })
          if (!applied) return false
        } else {
          await memDb.updateMemory(memory.id, {
            text,
            bumpVersion: true,
            revisionReason: reason,
            compactedAt: now,
          })
        }
        await syncRevisedVector(memory, text)
      },
      supersede: async (loser, survivor) => {
        await memDb.invalidateMemory(loser.id, survivor.id)
        if (!sink || !loser.vectorDocId) return
        try {
          await sink.delete([loser.vectorDocId])
        } catch {
          const { noteMemoryVectorFailure } = await import("./enqueue-reconcile")
          noteMemoryVectorFailure()
        }
      },
      moveEvidence: async (loser, survivor) => {
        for (const row of await governance.listMemoryEvidence(loser.id)) {
          const { id: _id, memoryId: _memoryId, ...rest } = row
          await governance.createMemoryEvidence({ ...rest, memoryId: survivor.id })
        }
      },
      applyDedupMerge: async ({ survivor, survivorText, merged, now }) => {
        if (!(await isMemoryJobClaimActive(job))) {
          throw new MemoryJobWriteError("job_claim_lost")
        }
        const db = getDb()
        if (!db.memories || typeof db.transaction !== "function") {
          await memDb.updateMemory(survivor.id, {
            text: survivorText,
            bumpVersion: true,
            revisionReason: "dedup-merge",
            compactedAt: now,
          })
          for (const loser of merged) {
            for (const row of await governance.listMemoryEvidence(loser.id)) {
              const { id: _id, memoryId: _memoryId, ...rest } = row
              await governance.createMemoryEvidence({ ...rest, memoryId: survivor.id })
            }
            await memDb.invalidateMemory(loser.id, survivor.id)
            await appendMemoryAuditEvent({
              action: "invalidated",
              memoryId: loser.id,
              reason: "dedup_merged",
              metadata: { survivorId: survivor.id },
            })
          }
          await appendMemoryAuditEvent({
            action: "revised",
            memoryId: survivor.id,
            reason: "dedup_merge",
            metadata: { merged: merged.length },
          })
          await syncRevisedVector(survivor, survivorText)
          if (sink) {
            const loserDocs = merged
              .map((loser) => loser.vectorDocId)
              .filter((id): id is string => Boolean(id))
            if (loserDocs.length > 0) {
              await sink.delete(loserDocs).catch(async () => {
                const { noteMemoryVectorFailure } = await import("./enqueue-reconcile")
                noteMemoryVectorFailure()
              })
            }
          }
          return { applied: true, mergedIds: merged.map((loser) => loser.id) }
        }

        const outcome = await db.transaction(
          "rw",
          [db.memories, db.memoryEvidence, db.memoryAuditEvents],
          async () => {
            const liveSurvivor = await db.memories.get(survivor.id)
            if (!isStillColdSnapshot(liveSurvivor, survivor, now)) {
              return { applied: false, mergedLosers: [] as typeof merged }
            }
            const mergedLosers: Array<(typeof merged)[number]> = []
            for (const loser of merged) {
              const liveLoser = await db.memories.get(loser.id)
              if (isStillColdSnapshot(liveLoser, loser, now)) {
                mergedLosers.push(loser)
              }
            }
            if (mergedLosers.length === 0) {
              return { applied: false, mergedLosers: [] as typeof merged }
            }
            const effectiveText =
              mergedLosers.length === merged.length
                ? survivorText
                : (compactMemoryText(
                    [survivor.text, ...mergedLosers.map((loser) => loser.text)].join("\n\n"),
                    { force: true }
                  )?.text ?? survivor.text)
            await memDb.updateMemory(survivor.id, {
              text: effectiveText,
              bumpVersion: true,
              revisionReason: "dedup-merge",
              compactedAt: now,
            })
            for (const loser of mergedLosers) {
              for (const row of await governance.listMemoryEvidence(loser.id)) {
                const { id: _id, memoryId: _memoryId, ...rest } = row
                await governance.createMemoryEvidence({ ...rest, memoryId: survivor.id })
              }
              await memDb.invalidateMemory(loser.id, survivor.id)
              await appendMemoryAuditEvent({
                action: "invalidated",
                memoryId: loser.id,
                reason: "dedup_merged",
                metadata: { survivorId: survivor.id },
              })
            }
            await appendMemoryAuditEvent({
              action: "revised",
              memoryId: survivor.id,
              reason: "dedup_merge",
              metadata: { merged: mergedLosers.length },
            })
            return { applied: true, mergedLosers, effectiveText }
          }
        )
        if (!outcome.applied || outcome.mergedLosers.length === 0) {
          return { applied: false, mergedIds: [] }
        }
        await syncRevisedVector(survivor, outcome.effectiveText ?? survivorText)
        if (sink) {
          const loserDocs = outcome.mergedLosers
            .map((loser) => loser.vectorDocId)
            .filter((id): id is string => Boolean(id))
          if (loserDocs.length > 0) {
            await sink.delete(loserDocs).catch(async () => {
              const { noteMemoryVectorFailure } = await import("./enqueue-reconcile")
              noteMemoryVectorFailure()
            })
          }
        }
        return { applied: true, mergedIds: outcome.mergedLosers.map((loser) => loser.id) }
      },
      audit: (event) => appendMemoryAuditEvent(event).then(() => undefined),
    }
  )
  if (report.merges.length === 0 && report.compacted.length === 0) {
    return {
      status: "no_output",
      resultCode: report.dedupSkipped ? "lifecycle_dedup_no_vectors" : "nothing_cold",
    }
  }
  return { status: "succeeded", resultCode: "lifecycle_swept" }
}

/**
 * Dispatch one job.
 *
 * EXHAUSTIVE SWITCH, deliberately — this was an `if / if / fall through to
 * vector reconcile` chain, which meant every future job kind silently ran the
 * reconciler instead of its own handler. The `never` assignment makes a new kind
 * a compile error at exactly the place that has to handle it.
 */
export async function processMemoryJob(job: MemoryJob): Promise<MemoryJobProcessOutcome> {
  const config = resolveMemoryConfig((await getSettings())?.memory)
  // Text-writing: turn-extraction, session-distill, project-mining and
  // memory-lifecycle-sweep (compaction/dedup) require enabled && !temporary.
  // Cleanup: project-claim-revalidate revokes source support without rewriting
  // text; vector-reconcile may delete orphan/unsafe vectors under either hard
  // gate, but must not re-embed. Tombstone/deleted-data retention cleanup runs
  // outside this dispatcher and remains allowed. These are all six job kinds.
  if (job.kind !== "project-claim-revalidate" && job.kind !== "vector-reconcile") {
    if (!config.enabled) return { status: "skipped", resultCode: "memory_disabled" }
    if (config.temporary) return { status: "skipped", resultCode: "memory_temporary" }
  }
  switch (job.kind) {
    case "turn-extraction":
      return processTurnExtraction(job)
    case "session-distill":
      return processSessionDistill(job)
    case "project-mining":
      return processProjectMining(job)
    case "project-claim-revalidate":
      return processClaimRevalidation(job)
    case "vector-reconcile":
      return processVectorReconcile(job, config)
    case "memory-lifecycle-sweep":
      return processLifecycleSweep(job, config)
    default: {
      const exhaustive: never = job.kind
      throw new MemoryJobTerminalError(`unknown_job_kind:${String(exhaustive)}`)
    }
  }
}

async function defaultRepairNamespaces(): Promise<unknown> {
  const { repairWorkspaceScopedMemories } =
    await import("@/lib/memory/backfill/repair-workspace-scope")
  return repairWorkspaceScopedMemories()
}

async function defaultTickBackfills(): Promise<number> {
  const { tickActiveWorkspaceBackfills } = await import("@/lib/memory/backfill/backfill-service")
  return tickActiveWorkspaceBackfills()
}

async function defaultScrubDeletedMemorySources(): Promise<number> {
  const { scrubPendingDeletedMemorySources } = await import("@/lib/db/memories")
  return scrubPendingDeletedMemorySources()
}

const defaultWorkerDeps: MemoryJobWorkerDeps = {
  claimNext: claimNextMemoryJob,
  finish: (id, outcome, workerId, fencingEpoch) =>
    finishMemoryJob(id, outcome.status, outcome.resultCode, Date.now(), {
      workerId,
      fencingEpoch,
    }),
  fail: (id, code, workerId, fencingEpoch) =>
    failMemoryJob(id, code, Date.now(), { workerId, fencingEpoch }),
  requeue: (id, workerId, fencingEpoch, nextAttemptAt) =>
    requeueMemoryJob(id, { workerId, fencingEpoch, nextAttemptAt }),
  process: processMemoryJob,
  heartbeat: (jobId, workerId, fencingEpoch, onLeaseLost) =>
    startMemoryJobHeartbeat(jobId, workerId, { fencingEpoch, onLeaseLost }),
}
