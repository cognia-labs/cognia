/**
 * Memory maintenance: episodic distillation, then capacity and idle eviction.
 *
 * Runs once a conversation has been quiet for a while (`enqueueTurnMemory`
 * queues it, `job-worker` runs it), because an episode is only complete when
 * nobody is adding to it. Pure: every backend is injected.
 */

import type {
  MemoryConfig,
  MemoryProvenance,
  MemoryScope,
} from "@cognia/plugin-contract/types/memory/memory"
import {
  runEpisodicDistill,
  type DistillMessage,
  type RunEpisodicDistillDeps,
} from "@/lib/memory/write/run-episodic-distill"
import { evictOverflow, expireStale, type DecayDeps } from "@cognia/memory/lifecycle"
import type { ConsolidationOp } from "@cognia/memory/write"
import { retentionParamsFor } from "@/lib/memory/lifecycle/lifecycle-sweep"

export interface MemoryMaintenanceInput {
  /** What was said since the last time. Empty when only decay is left to do. */
  transcript: readonly DistillMessage[]
  scope: MemoryScope
  characterId?: string
  projectId?: string
  agentId?: string
  branch?: string
  pathPattern?: string
  provenance: MemoryProvenance
  source?: { sessionId?: string }
  config: MemoryConfig
  /** Clock injection for `expireStale` (tests); defaults to `Date.now()`. */
  now?: number
}

/** What a decay pass invalidated, for the audit trail. */
export interface MemoryDecayRecord {
  /** `capacity` = over `maxActivePerScope`; `idle` = untouched past `maxIdleDays`. */
  reason: "capacity" | "idle"
  memoryIds: string[]
  sessionId?: string
}

export interface MemoryMaintenanceDeps {
  distillDeps: RunEpisodicDistillDeps
  decayDeps: DecayDeps
  recordDistillation?: (operations: ConsolidationOp[]) => Promise<void>
  /**
   * The transcript is done with. Called before decay, so a decay that fails and
   * is retried does not distill the same conversation again.
   */
  markDistilled?: () => Promise<void>
  /**
   * Audit what decay removed. Without this, eviction and idle-expiry are
   * invisible: `deps.invalidate` writes no audit event, so a user who set
   * `maxIdleDays` has no way to tell whether it ever fired.
   */
  recordDecay?: (record: MemoryDecayRecord) => Promise<void>
}

/**
 * Distill the conversation's episodes, then evict scope overflow. Returns what
 * the episodes changed.
 */
export async function runMemoryMaintenance(
  input: MemoryMaintenanceInput,
  deps: MemoryMaintenanceDeps
): Promise<ConsolidationOp[]> {
  const result = await runEpisodicDistill(
    {
      transcript: input.transcript,
      scope: input.scope,
      characterId: input.characterId,
      projectId: input.projectId,
      agentId: input.agentId,
      branch: input.branch,
      pathPattern: input.pathPattern,
      provenance: input.provenance,
      source: input.source,
      config: input.config,
    },
    deps.distillDeps
  )
  await deps.recordDistillation?.(result.applied)
  await deps.markDistilled?.()
  // Global-scope memories are persisted with `characterId: undefined` (see
  // `Memory.characterId` — "Set iff scope === character"). The decay queries
  // filter rows by characterId, so passing a session's characterId while the
  // active scope is global matches *nothing*: eviction/expiry silently no-op and
  // `maxActivePerScope` is never enforced. Drop characterId for non-character
  // scopes, mirroring how the write path nulls it for global memories.
  const decayNamespace = {
    characterId: input.scope === "character" ? input.characterId : undefined,
    projectId: input.projectId,
    agentId: input.scope === "agent" ? input.agentId : undefined,
    branch: input.branch,
    pathPattern: input.pathPattern,
  }
  const { evicted } = await evictOverflow(
    {
      scope: input.scope,
      ...decayNamespace,
      maxActivePerScope: input.config.maxActivePerScope,
      now: input.now,
      // Memory the user keeps recalling decays slower (σ of the access term).
      retention: retentionParamsFor(input.config),
    },
    deps.decayDeps
  )
  if (evicted.length > 0) {
    await deps.recordDecay?.({
      reason: "capacity",
      memoryIds: evicted,
      sessionId: input.source?.sessionId,
    })
  }
  // Access-time forgetting (opt-in via `maxIdleDays > 0`; a no-op otherwise).
  // Runs on the same scope as eviction, so it forgets stale memories across the
  // active scope whenever maintenance fires.
  const { expired } = await expireStale(
    {
      scope: input.scope,
      ...decayNamespace,
      maxIdleDays: input.config.maxIdleDays ?? 0,
      now: input.now,
    },
    deps.decayDeps
  )
  if (expired.length > 0) {
    await deps.recordDecay?.({
      reason: "idle",
      memoryIds: expired,
      sessionId: input.source?.sessionId,
    })
  }
  return result.applied
}
