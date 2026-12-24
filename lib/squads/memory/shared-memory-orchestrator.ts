/**
 * Shared-memory orchestrator — thin business logic on top of the store's
 * `writeSharedMemory` / `deleteSharedMemory` / `clearTeamSharedMemory`
 * actions.
 *
 * Adds:
 *   - `publishEntry`: builds a `SharedMemoryEntry` (id + version + writtenAt),
 *     **enforces the PII gate** via `@cognia/redact` — `hasNoLeakingPii` for
 *     string values, `hasNoLeakingPiiDeep` for object values (every string
 *     leaf is scanned) — and only then writes through to the store.
 *     Fires `onSharedMemoryWrite`.
 *   - `deleteEntry`: store delete + fires `onSharedMemoryDelete`.
 *   - `autoPublishTaskResult`: convenience helper the dispatch executor calls
 *     after a teammate completes a task — keys the entry as
 *     `task:<taskId>` and tags it with the writer + task title for the
 *     workspace's Shared Memory UI.
 *
 * The PII gate is non-negotiable for every value shape (per
 * [[feedback_reuse_existing_components]]): strings and object leaves alike are
 * scanned before the entry is written.
 */

import type {
  AgentTeam,
  AgentTeamTask,
  AgentTeammate,
  SharedMemoryEntry,
} from "@cognia/plugin-contract/types/agent/agent-team"
import { useAgentTeamStore } from "@/stores/squads/agent-team-store/store"
import { getPluginLifecycleHooks } from "@/lib/plugin/messaging/hooks-system"
import { hasNoLeakingPii, hasNoLeakingPiiDeep, redactText } from "@cognia/redact"
import { getSharedMemoryAdapter } from "@/lib/plugin/registries/shared-memory-adapter-registry"
import { loggers } from "@cognia/logging"
import { contentDigest } from "@cognia/agent"
import type { TeamRunContext } from "../team-run-context"

// Host object identity, never plugin entry fields, proves a live publication's
// source. Persisted/imported entries without that proof take the legacy rule.
const entrySources = new WeakMap<SharedMemoryEntry, string>()

// Re-exported so build-options and other consumers share one ACL predicate.
export {
  OPERATOR_READER_ID,
  isEntryReadableBy,
  selectSharedMemoryEntriesForReader,
} from "@/stores/squads/agent-team-store/selectors"

export interface PublishEntryInput {
  teamId: string
  key: string
  value: unknown
  /** Teammate writing this entry. Used for `writtenBy` + display name. */
  writer: Pick<AgentTeammate, "id" | "name">
  /** Optional expiration timestamp (ms since epoch). */
  expiresAt?: Date
  /** Optional tags for filtering in the workspace Memory section. */
  tags?: string[]
  /** Access-control allow-list (teammate ids that may read). Empty = all. */
  readableBy?: string[]
  /** The run the value came from. Without it no run is shown the entry. */
  executionRunId?: string
}

export class SharedMemoryPiiError extends Error {
  constructor(public readonly key: string) {
    super(`SharedMemory write blocked: PII detected in value for key="${key}"`)
    this.name = "SharedMemoryPiiError"
  }
}

/**
 * Publish a single shared-memory entry. String values are passed through
 * `hasNoLeakingPii`; if any PII signal fires the entry is rejected with a
 * `SharedMemoryPiiError` and the store is left untouched.
 *
 * Versioning: when an entry already exists at `key`, the new entry's
 * `version` is `existing.version + 1`; first write is `version: 1`.
 */
export function publishEntry(input: PublishEntryInput): SharedMemoryEntry {
  const store = useAgentTeamStore.getState()
  const teamMemory = store.sharedMemory[input.teamId] ?? {}
  const existing = teamMemory[input.key]

  // Deep PII gate: scans every string leaf of strings, arrays, and plain
  // objects so object-shaped values can no longer smuggle PII past the gate.
  if (!hasNoLeakingPiiDeep(input.value)) {
    throw new SharedMemoryPiiError(input.key)
  }

  const entry: SharedMemoryEntry = {
    key: input.key,
    value: input.value,
    writtenBy: input.writer.id,
    writerName: input.writer.name,
    writtenAt: new Date(),
    expiresAt: input.expiresAt,
    version: (existing?.version ?? 0) + 1,
    tags: input.tags,
    readableBy: input.readableBy,
  }
  if (input.executionRunId) entrySources.set(entry, input.executionRunId)
  store.writeSharedMemory(input.teamId, input.key, entry)
  getPluginLifecycleHooks().dispatchOnSharedMemoryWrite({
    teamId: input.teamId,
    key: input.key,
    writerId: input.writer.id,
  })
  mirrorWriteToAdapter(input.teamId, entry)
  return entry
}

/**
 * Mirror a write to the team's configured shared-memory adapter, if any.
 * Fire-and-forget: a failed mirror logs but never blocks the local write
 * (per the per-plugin isolation pattern). Skips entries that arrived *from*
 * the adapter (provenance-tagged via `:sync`) to avoid an echo loop.
 */
function mirrorWriteToAdapter(teamId: string, entry: SharedMemoryEntry): void {
  const adapterId = useAgentTeamStore.getState().teams[teamId]?.config.sharedMemoryAdapterId
  if (!adapterId) return
  if (typeof entry.writerName === "string" && entry.writerName.endsWith(":sync")) return
  const adapter = getSharedMemoryAdapter(adapterId)
  if (!adapter) return
  queueMicrotask(() => {
    adapter.write(teamId, entry).catch((err) => {
      loggers.agent.warn(`SharedMemoryAdapter ${adapterId} write failed:`, err)
    })
  })
}

/**
 * Delete a single entry. Fires `onSharedMemoryDelete` whether the entry
 * existed or not (the hook is purely informational).
 */
export function deleteEntry(teamId: string, key: string): void {
  useAgentTeamStore.getState().deleteSharedMemory(teamId, key)
  getPluginLifecycleHooks().dispatchOnSharedMemoryDelete({ teamId, key })
  const adapterId = useAgentTeamStore.getState().teams[teamId]?.config.sharedMemoryAdapterId
  if (adapterId) {
    const adapter = getSharedMemoryAdapter(adapterId)
    if (adapter) {
      queueMicrotask(() => {
        adapter.delete(teamId, key).catch((err) => {
          loggers.agent.warn(`SharedMemoryAdapter ${adapterId} delete failed:`, err)
        })
      })
    }
  }
}

/**
 * Convenience helper for the task-dispatch executor: after a teammate
 * successfully completes a task, publish the result under the canonical
 * `task:<taskId>` key. Falls through silently when the result string is
 * empty or contains PII (returns undefined), dropping what an earlier attempt
 * of the task published so nobody works from it. Logging is the caller's
 * responsibility — keeping this function pure makes it easy to mock in
 * the dispatch executor tests.
 */
export function autoPublishTaskResult(
  team: Pick<AgentTeam, "id">,
  task: Pick<AgentTeamTask, "id" | "title">,
  result: string,
  writer: Pick<AgentTeammate, "id" | "name">,
  executionRunId?: string
): SharedMemoryEntry | undefined {
  const trimmed = result.trim()
  if (trimmed.length === 0 || !hasNoLeakingPii(trimmed)) {
    const key = `task:${task.id}`
    if (useAgentTeamStore.getState().sharedMemory[team.id]?.[key]) deleteEntry(team.id, key)
    return undefined
  }
  return publishEntry({
    teamId: team.id,
    key: `task:${task.id}`,
    value: trimmed,
    writer,
    tags: [`task:${task.id}`, `taskTitle:${task.title}`],
    ...(executionRunId ? { executionRunId } : {}),
  })
}

/**
 * Put finished tasks' results back on the blackboard when it no longer holds
 * them with their source: the board is in-memory, so a restart empties it
 * while the tasks keep their results.
 *
 * The source is proven from the durable record, never assumed: the run whose
 * recorded outcome for the task is this exact text. A result no run recorded
 * (typed on the card, set by a plugin) stays off the board, because whose
 * content it carries cannot be told.
 */
export async function restoreTaskResults(
  teamId: string,
  taskIds: readonly string[]
): Promise<void> {
  for (const taskId of taskIds) {
    const state = useAgentTeamStore.getState()
    const task = state.tasks[taskId]
    const result = task?.result?.trim()
    if (task?.teamId !== teamId || !result) continue
    if (task.status !== "completed") continue
    const entry = state.sharedMemory[teamId]?.[`task:${taskId}`]
    if (entry && entrySources.has(entry)) continue
    const { findAgentTeamOutcomeRunId } = await import("@/lib/db/agent-team-runtime")
    const runId = await findAgentTeamOutcomeRunId(taskId, redactText(task.result!).redacted)
    if (!runId) continue
    const writer = task.claimedBy ? state.teammates[task.claimedBy] : undefined
    autoPublishTaskResult(
      { id: teamId },
      task,
      result,
      writer ?? { id: "system", name: "System" },
      `execution:team:${runId}`
    )
  }
}

/** One upstream dependency's result, read back off the blackboard. */
export interface DependencyResult {
  taskId: string
  /** Recovered from the `taskTitle:<title>` tag stamped by `autoPublishTaskResult`. */
  taskTitle?: string
  writerName?: string
  value: string
  /** The reader may not see this result; `value` is the notice shown instead. */
  withheld?: true
}

/**
 * Read the blackboard results published by {@link autoPublishTaskResult} for
 * the given dependency task ids. Keeps the `task:<id>` key convention
 * co-located with the writer so the format lives in exactly one module.
 *
 * Skips ids with no entry or a non-string value, and preserves the input
 * order. Used by the `action.team.task.dispatch` executor to inject upstream
 * results into a teammate's prompt so the team builds on prior work instead of
 * each teammate starting cold.
 */
export function readDependencyResults(
  teamId: string,
  depTaskIds: readonly string[]
): DependencyResult[] {
  if (depTaskIds.length === 0) return []
  const teamMemory = useAgentTeamStore.getState().sharedMemory[teamId] ?? {}
  const out: DependencyResult[] = []
  for (const depId of depTaskIds) {
    const entry = teamMemory[`task:${depId}`]
    if (!entry || typeof entry.value !== "string") continue
    const titleTag = entry.tags?.find((t) => t.startsWith("taskTitle:"))
    out.push({
      taskId: depId,
      ...(titleTag ? { taskTitle: titleTag.slice("taskTitle:".length) } : {}),
      ...(entry.writerName ? { writerName: entry.writerName } : {}),
      value: entry.value,
    })
  }
  return out
}

/** Model-facing board reads recheck each publication's source against live readers. */
export async function readDependencyResultsForRun(
  ctx: TeamRunContext,
  depTaskIds: readonly string[]
): Promise<DependencyResult[]> {
  await restoreTaskResults(ctx.teamId, depTaskIds)
  const results = readDependencyResults(ctx.teamId, depTaskIds)
  const entries = await filterSharedMemoryEntriesForRun(
    ctx.teamId,
    results.map((result) => ({ ...result, key: `task:${result.taskId}` })),
    {
      executionRunId: ctx.personalExecutionRunId ?? `execution:team:${ctx.runId}`,
    }
  )
  return entries.map((entry, index) => {
    return {
      taskId: results[index].taskId,
      value: entry.value,
      ...(entry.taskTitle ? { taskTitle: entry.taskTitle } : {}),
      ...(entry.writerName ? { writerName: entry.writerName } : {}),
      ...(entry.key === `task:${results[index].taskId}` ? {} : { withheld: true as const }),
    }
  })
}

/** The same Host entry provenance protects plugin and teammate model-facing board reads. */
export async function filterSharedMemoryEntriesForRun<T extends { key: string }>(
  teamId: string,
  entries: readonly T[],
  consumer: { sessionId?: string; executionRunId?: string }
): Promise<T[]> {
  const { preparePersonalDerivedHistory } = await import("@/lib/execution/personal-visibility")
  return Promise.all(
    entries.map(async (entry) => {
      const canonical = useAgentTeamStore.getState().sharedMemory[teamId]?.[entry.key]
      const sourceRunId = canonical && entrySources.get(canonical)
      const content = JSON.stringify(entry)
      const history = await preparePersonalDerivedHistory(
        consumer.sessionId,
        [{ id: `shared-memory:${entry.key}`, content }],
        {
          runIds: sourceRunId ? [sourceRunId] : [],
          executionRunId: consumer.executionRunId,
        }
      )
      return history.messages[0].content === content
        ? entry
        : ({
            key: `withheld:${contentDigest(entry.key)}`,
            value: history.messages[0].content,
            writtenBy: "withheld",
            version: 0,
          } as unknown as T)
    })
  )
}

/** Drop every entry for a team. Convenience wrapper around the store action. */
export function clearTeamMemory(teamId: string): void {
  useAgentTeamStore.getState().clearTeamSharedMemory(teamId)
}

/**
 * Reverse mirror: pull changes from the team's configured shared-memory
 * adapter and write back any entry the local store is missing or holds an
 * older version of. Conflict resolution is local-version-wins. Pulled entries
 * are provenance-tagged (`writerName: "<adapterId>:sync"`) and DO NOT re-fire
 * the `onSharedMemoryWrite` hook or re-mirror (the `:sync` guard in
 * `mirrorWriteToAdapter` prevents the echo). Advances the persisted cursor.
 *
 * Returns `{ pulled }` — the number of entries written back. A no-op (returns
 * `{ pulled: 0 }`) when the team has no adapter configured.
 */
export async function syncSharedMemoryFromAdapter(teamId: string): Promise<{ pulled: number }> {
  const store = useAgentTeamStore.getState()
  const adapterId = store.teams[teamId]?.config.sharedMemoryAdapterId
  if (!adapterId) return { pulled: 0 }
  const adapter = getSharedMemoryAdapter(adapterId)
  if (!adapter) return { pulled: 0 }

  const since = store.lastAdapterSyncVersion[teamId]?.[adapterId]
  const { entries, cursor } = await adapter.listChanges(teamId, since)

  let pulled = 0
  for (const remote of entries) {
    const local = useAgentTeamStore.getState().sharedMemory[teamId]?.[remote.key]
    if (local && local.version >= remote.version) continue // local wins
    useAgentTeamStore.getState().writeSharedMemory(teamId, remote.key, {
      ...remote,
      writerName: `${adapterId}:sync`,
    })
    pulled += 1
  }

  useAgentTeamStore.getState().setAdapterSyncVersion(teamId, adapterId, cursor)
  return { pulled }
}
