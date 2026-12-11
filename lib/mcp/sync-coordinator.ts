import type { AgentId, McpSyncJob } from "@cognia/agent-config-types"

import { syncToAgent, type SyncResult } from "@/lib/mcp/agent-config-sync"
import { getDb } from "@/lib/db/schema"

const RETRY_DELAYS_MS = [1_000, 5_000, 30_000, 120_000, 600_000] as const
const DRAIN_DEBOUNCE_MS = 100
/** Running jobs must finish or be reclaimed only once this lease expires (M02). */
export const MCP_SYNC_LEASE_TTL_MS = 30_000

/** Runtime extension of `McpSyncJob` persisted in Dexie without a schema bump. */
export interface PersistedMcpSyncJob extends McpSyncJob {
  /** Monotonic per-agent enqueue counter bumped on every mutation (M02). */
  generation?: number
  /** Active worker claim token while `status === "running"` (M02). */
  leaseToken?: string
  /** Lease expiry timestamp (ms); stale running jobs can be reclaimed after this (M02). */
  leaseExpiresAt?: number
}

let drainTimer: ReturnType<typeof setTimeout> | null = null
let drainTimerDueAt: number | null = null
let leaseCounter = 0
const inFlightAgents = new Set<AgentId>()

function nextLeaseToken(nowMs: number): string {
  leaseCounter += 1
  return `lease:${nowMs}:${leaseCounter}`
}

export function mcpSyncRetryDelay(attempts: number): number {
  return RETRY_DELAYS_MS[Math.min(Math.max(attempts - 1, 0), RETRY_DELAYS_MS.length - 1)]
}

export interface McpSyncDrainOptions {
  now?: () => number
  sync?: (agentId: AgentId, tombstones: ReadonlyArray<string>) => Promise<SyncResult>
}

function isJobClaimable(job: PersistedMcpSyncJob, nowMs: number): boolean {
  if (job.status === "pending" || job.status === "retrying") {
    return job.nextAttemptAt <= nowMs
  }
  if (job.status === "running") {
    // Reclaim orphaned running rows (e.g. after process crash or lease expiry).
    // Legacy rows without `leaseExpiresAt` have `0 <= nowMs` and recover on boot.
    return (job.leaseExpiresAt ?? 0) <= nowMs && job.nextAttemptAt <= nowMs
  }
  return false
}

function isSuperseded(
  latest: PersistedMcpSyncJob,
  claim: { leaseToken: string; generation: number; desiredRevision: number }
): boolean {
  return (
    latest.leaseToken !== claim.leaseToken ||
    (latest.generation ?? 0) !== claim.generation ||
    latest.desiredRevision > claim.desiredRevision ||
    latest.status === "pending"
  )
}

/** Drain restart-safe, per-Agent projection jobs with CAS generation & lease guards (M02). */
export async function drainMcpSyncJobs(options: McpSyncDrainOptions = {}): Promise<void> {
  const db = getDb()
  const now = options.now ?? (() => Date.now())
  const sync = options.sync ?? syncToAgent
  const candidates = (await db.mcpSyncJobs
    .filter((job) => isJobClaimable(job as PersistedMcpSyncJob, now()))
    .toArray()) as PersistedMcpSyncJob[]

  let needsImmediateFollowUp = false

  await Promise.all(
    candidates.map(async (candidate) => {
      const agentId = candidate.id
      if (inFlightAgents.has(agentId)) return
      inFlightAgents.add(agentId)
      try {
        const startedAt = now()
        const leaseToken = nextLeaseToken(startedAt)
        const claimed = await db.transaction("rw", db.mcpSyncJobs, async () => {
          const current = (await db.mcpSyncJobs.get(agentId)) as PersistedMcpSyncJob | undefined
          if (!current || !isJobClaimable(current, startedAt)) return null
          const running: PersistedMcpSyncJob = {
            ...current,
            status: "running",
            attempts: current.attempts + 1,
            leaseToken,
            leaseExpiresAt: startedAt + MCP_SYNC_LEASE_TTL_MS,
            updatedAt: startedAt,
          }
          await db.mcpSyncJobs.put(running)
          return {
            job: running,
            leaseToken,
            generation: current.generation ?? 0,
            desiredRevision: current.desiredRevision,
            tombstones: [...current.tombstones],
          }
        })
        if (!claimed) return

        try {
          const result = await sync(agentId, claimed.tombstones)
          if (result.ok || result.skipped) {
            const superseded = await commitSuccess(agentId, claimed, now())
            if (superseded) needsImmediateFollowUp = true
            return
          }
          const superseded = await persistRetry(agentId, claimed, result.error, now())
          if (superseded) needsImmediateFollowUp = true
        } catch (error) {
          const superseded = await persistRetry(
            agentId,
            claimed,
            error instanceof Error ? error.message : String(error),
            now()
          )
          if (superseded) needsImmediateFollowUp = true
        }
      } finally {
        inFlightAgents.delete(agentId)
      }
    })
  )

  if (needsImmediateFollowUp) {
    scheduleMcpSyncDrainAfter(0)
    return
  }
  await scheduleNextPersistedJob(now())
}

async function commitSuccess(
  agentId: AgentId,
  claim: {
    job: PersistedMcpSyncJob
    leaseToken: string
    generation: number
    desiredRevision: number
    tombstones: string[]
  },
  at: number
): Promise<boolean> {
  const db = getDb()
  return db.transaction("rw", db.mcpSyncJobs, async () => {
    const latest = (await db.mcpSyncJobs.get(agentId)) as PersistedMcpSyncJob | undefined
    if (!latest) return false
    // M02: If a newer mutation or delete arrived while this sync was in flight,
    // keep the newer row untouched so its revision and tombstones are never lost.
    if (isSuperseded(latest, claim)) return true
    const done: PersistedMcpSyncJob = {
      ...latest,
      status: "succeeded",
      tombstones: [],
      nextAttemptAt: 0,
      leaseToken: undefined,
      leaseExpiresAt: undefined,
      updatedAt: at,
      lastError: undefined,
    }
    await db.mcpSyncJobs.put(done)
    return false
  })
}

async function persistRetry(
  agentId: AgentId,
  claim: {
    job: PersistedMcpSyncJob
    leaseToken: string
    generation: number
    desiredRevision: number
    tombstones: string[]
  },
  error: string,
  at: number
): Promise<boolean> {
  const db = getDb()
  return db.transaction("rw", db.mcpSyncJobs, async () => {
    const latest = (await db.mcpSyncJobs.get(agentId)) as PersistedMcpSyncJob | undefined
    if (!latest) return false
    // M02: A newer enqueue supersedes this failed attempt — do not overwrite the
    // pending job with stale desiredRevision, tombstones, or backoff delay.
    if (isSuperseded(latest, claim)) return true
    const mergedTombstones = [...new Set([...latest.tombstones, ...claim.tombstones])]
    const retrying: PersistedMcpSyncJob = {
      ...latest,
      status: "retrying",
      tombstones: mergedTombstones,
      nextAttemptAt: at + mcpSyncRetryDelay(claim.job.attempts),
      leaseToken: undefined,
      leaseExpiresAt: undefined,
      updatedAt: at,
      lastError: error,
    }
    await db.mcpSyncJobs.put(retrying)
    return false
  })
}

/** Coalesce in-process wakeups; the persisted row remains authoritative. */
export function scheduleMcpSyncDrain(): void {
  scheduleMcpSyncDrainAfter(DRAIN_DEBOUNCE_MS)
}

function scheduleMcpSyncDrainAfter(delayMs: number): void {
  const clamped = Math.max(0, delayMs)
  const targetDueAt = Date.now() + clamped
  // M02: Never overwrite an earlier/immediate pending wakeup with a longer
  // lease-expiry timer scheduled from an overlapping async drain.
  if (drainTimer !== null && drainTimerDueAt !== null && targetDueAt >= drainTimerDueAt) {
    return
  }
  if (drainTimer) clearTimeout(drainTimer)
  drainTimerDueAt = targetDueAt
  drainTimer = setTimeout(() => {
    drainTimer = null
    drainTimerDueAt = null
    void drainMcpSyncJobs().catch((error) => {
      console.error("MCP sync coordinator drain failed", error)
    })
  }, clamped)
}

async function scheduleNextPersistedJob(now: number): Promise<void> {
  const jobs = (await getDb()
    .mcpSyncJobs.filter(
      (job) => job.status === "pending" || job.status === "retrying" || job.status === "running"
    )
    .toArray()) as PersistedMcpSyncJob[]
  if (jobs.length === 0) return
  const nextAttemptAt = Math.min(
    ...jobs.map((job) =>
      job.status === "running"
        ? Math.max(job.nextAttemptAt, job.leaseExpiresAt ?? now + MCP_SYNC_LEASE_TTL_MS)
        : job.nextAttemptAt
    )
  )
  scheduleMcpSyncDrainAfter(nextAttemptAt - now)
}

export function __resetMcpSyncCoordinatorForTesting(): void {
  if (drainTimer) clearTimeout(drainTimer)
  drainTimer = null
  drainTimerDueAt = null
  inFlightAgents.clear()
}

/** Startup hook: also recovers jobs left in running state after termination. */
export function startMcpSyncCoordinator(): void {
  scheduleMcpSyncDrain()
}

export async function requestMcpSync(agentIds: Iterable<AgentId>): Promise<void> {
  const db = getDb()
  const now = Date.now()
  const desiredRevision = Math.max(
    0,
    ...(await db.mcpServers.toArray()).map((server) => server.revision ?? 1)
  )
  await db.transaction("rw", db.mcpSyncJobs, async () => {
    for (const agentId of agentIds) {
      const prior = (await db.mcpSyncJobs.get(agentId)) as PersistedMcpSyncJob | undefined
      const coalescing =
        prior?.status === "pending" || prior?.status === "running" || prior?.status === "retrying"
      const next: PersistedMcpSyncJob = {
        id: agentId,
        desiredRevision: Math.max(desiredRevision, prior?.desiredRevision ?? 0),
        generation: (prior?.generation ?? 0) + 1,
        tombstones: prior?.tombstones ?? [],
        status: "pending",
        attempts: 0,
        nextAttemptAt: now,
        leaseToken: undefined,
        leaseExpiresAt: undefined,
        createdAt: coalescing ? prior!.createdAt : now,
        updatedAt: now,
      }
      await db.mcpSyncJobs.put(next)
    }
  })
  scheduleMcpSyncDrain()
}
