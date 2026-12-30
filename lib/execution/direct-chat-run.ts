import {
  type CaptureStreamEvent,
  compactBoundaryFromInner,
} from "@/lib/ai/agent/execution/capture-types"
import type { SDKMessage } from "@cognia/agent-config-types"
import {
  adoptExecutionRun,
  createExecutionRun,
  appendRunObservation,
  getExecutionRun,
  listExecutionRuns,
  runEventJournal,
  semanticRunEvent,
} from "@/lib/db/execution-runs"
import { AgentRunEventProducer } from "@/lib/execution/sources/agent-turn"
import {
  __resetChatCanonicalSinkForTesting,
  closeChatCanonicalLog,
  openChatCanonicalLog,
  recordChatCanonicalEvents,
  recordChatSdkMessage,
} from "@/lib/chat/canonical-sink"
import { finishSharedSessionRun } from "./shared-session-access"
import { recordedRunMetadata, LOCAL_PERSON_RUN, type LocalPersonRun } from "./acting-authority"
import { isTerminalRunStatus } from "@cognia/plugin-contract/types/execution/run"
import { loadPort } from "@/lib/modules/ports"

export interface StartDirectChatExecutionRunInput {
  sessionId: string
  /** Host-captured owning run, when this conversation is an agent-created child. */
  parentRunId?: string
  runId: string
  projectId?: string
  workspaceRoot?: string
  startedAt?: number
  localAuthorization?: LocalPersonRun
  /** False while durable dispatch ownership is still being contested. */
  ownsDispatch?: boolean
  /**
   * The turn's prompt. Reaches the canonical log only while the `prompts` debug
   * tier is armed — `messages` already stores it verbatim.
   */
  prompt?: string
}

interface ActiveDirectChatRun {
  runId: string
  /** When the turn started; a plan handed off after it is not its to settle. */
  startedAt: number
  producer: AgentRunEventProducer
  toolCalls: Map<string, { name: string; input: Record<string, unknown> }>
  seenToolCalls: Set<string>
}

const activeRuns = new Map<string, ActiveDirectChatRun>()
const preparedRuns = new Map<string, string>()
const sessionCancellers = new Map<string, () => void | Promise<void>>()
/**
 * One-shot session -> delegation parent latch so a turn dispatched via the
 * composer (e.g. Live Voice PG2 delegation) is adopted by its parent
 * `kind: "delegation"` ExecutionRun as soon as the turn admits or starts.
 */
const pendingDelegationParents = new Map<string, string>()

/**
 * Register a runtime cancellation callback for the active chat stream of
 * `sessionId` (wired from the app-shell handle directory so kernel/modules can
 * abort an active delegated turn without importing shell providers).
 */
export function registerDirectChatSessionCanceller(
  sessionId: string,
  cancel: () => void | Promise<void>
): () => void {
  sessionCancellers.set(sessionId, cancel)
  return () => {
    if (sessionCancellers.get(sessionId) === cancel) {
      sessionCancellers.delete(sessionId)
    }
  }
}

/** Abort the active chat stream for `sessionId` if one is currently registered. */
export async function cancelDirectChatSession(sessionId: string): Promise<boolean> {
  const cancel = sessionCancellers.get(sessionId)
  if (!cancel) return false
  try {
    await cancel()
    return true
  } catch {
    return false
  }
}

export function registerPendingDelegationParent(sessionId: string, parentRunId: string): void {
  if (!sessionId || !parentRunId) return
  pendingDelegationParents.set(sessionId, parentRunId)
}

export function clearPendingDelegationParent(sessionId: string, parentRunId?: string): void {
  if (!sessionId) return
  if (parentRunId && pendingDelegationParents.get(sessionId) !== parentRunId) return
  pendingDelegationParents.delete(sessionId)
}

/**
 * A run this renderer is preparing or running holds a Web Lock named for it,
 * released when the run ends here or the page goes away (unload, reload,
 * crash). Every window and tab of this origin shares the run table, so the
 * boot sweep of one must not park a turn another is still running.
 */
const RUN_LOCK_PREFIX = "cognia.direct-chat-run:"
const runLockReleases = new Map<string, () => void>()

function runLocks(): Pick<LockManager, "request" | "query"> | null {
  try {
    const locks = (globalThis.navigator as Navigator | undefined)?.locks
    return locks && typeof locks.request === "function" && typeof locks.query === "function"
      ? locks
      : null
  } catch {
    return null
  }
}

/** Hold the run's lock while this renderer prepares or runs it, and only then. */
function syncRunLock(runId: string): void {
  const live =
    preparedRuns.has(runId) || [...activeRuns.values()].some((active) => active.runId === runId)
  const release = runLockReleases.get(runId)
  if (!live) {
    release?.()
    runLockReleases.delete(runId)
    return
  }
  if (release) return
  const locks = runLocks()
  if (!locks) return
  let releaseLock!: () => void
  const held = new Promise<void>((resolve) => (releaseLock = resolve))
  runLockReleases.set(runId, releaseLock)
  void locks
    .request(`${RUN_LOCK_PREFIX}${runId}`, () => held)
    .catch(() => {
      if (runLockReleases.get(runId) === releaseLock) runLockReleases.delete(runId)
    })
}

/** Run ids whose lock some renderer of this origin holds, or none when it cannot tell. */
async function runsHeldByLiveRenderers(): Promise<ReadonlySet<string>> {
  const locks = runLocks()
  if (!locks) return new Set()
  try {
    const snapshot = await locks.query()
    const held = new Set<string>()
    for (const lock of [...(snapshot.held ?? []), ...(snapshot.pending ?? [])]) {
      if (lock.name?.startsWith(RUN_LOCK_PREFIX)) held.add(lock.name.slice(RUN_LOCK_PREFIX.length))
    }
    return held
  } catch {
    return new Set()
  }
}

/** Admit the Host row before option resolution, without opening a stream or journal producer. */
export async function ensureDirectChatExecutionRun(input: StartDirectChatExecutionRunInput) {
  let run = await getExecutionRun(input.runId)
  let created = false
  const startedAt = input.startedAt ?? Date.now()
  const pendingParentId = !input.parentRunId
    ? pendingDelegationParents.get(input.sessionId)
    : undefined
  const effectiveParentRunId = input.parentRunId ?? pendingParentId
  const parent = effectiveParentRunId ? await getExecutionRun(effectiveParentRunId) : undefined
  if (!run) {
    try {
      run = await createExecutionRun({
        id: input.runId,
        ...(parent
          ? {
              parentRunId: parent.id,
              ...recordedRunMetadata("child", { runId: input.runId, parent }),
            }
          : recordedRunMetadata(
              input.localAuthorization === LOCAL_PERSON_RUN ? "local" : "external-event",
              {
                runId: input.runId,
                ...(input.localAuthorization === LOCAL_PERSON_RUN
                  ? {
                      requesters: [{ kind: "local-person" as const }],
                      actingPrincipal: { kind: "local-person" as const },
                      authorizingPrincipal: { kind: "local-person" as const },
                    }
                  : {}),
              }
            )),
        kind: "agent-turn",
        sourceId: input.runId,
        sessionId: input.sessionId,
        ...(input.projectId ? { projectId: input.projectId } : {}),
        title: "Chat run",
        status: "queued",
        currentRevision: 0,
        startedAt,
        updatedAt: startedAt,
      })
      created = true
      if (parent && pendingParentId === parent.id) {
        pendingDelegationParents.delete(input.sessionId)
      }
    } catch (error) {
      run = await getExecutionRun(input.runId)
      if (!run) throw error
    }
  }
  if (!run.parentRunId && parent && pendingParentId === parent.id) {
    const adopted = await adoptExecutionRun(run.id, parent.id).catch(() => false)
    if (adopted) {
      pendingDelegationParents.delete(input.sessionId)
      run = (await getExecutionRun(run.id)) ?? { ...run, parentRunId: parent.id }
    }
  }
  if (run.status === "queued" && (created || input.ownsDispatch !== false)) {
    preparedRuns.set(run.id, input.sessionId)
    syncRunLock(run.id)
  }
  if (input.parentRunId && !parent && !run.parentRunId) {
    await appendRunObservation(run.id, {
      operation: "coordinator_parent_unavailable",
      parentRunId: input.parentRunId,
    })
  }
  if (run.parentRunId) {
    const { resolveRunAuthority } = await import("./run-authority")
    await resolveRunAuthority({ runId: run.id, parentRunId: run.parentRunId })
  }
  return run
}

/**
 * Close an agent turn parked for a person (`recovery_required`) that nothing
 * else can continue: no handle in this process holds it, and it carries no
 * recovery anchor through which an owner (a connector's inbound job) resumes
 * it. A person's Stop ends it here, and so does their choice to continue the
 * conversation in a new turn. Returns whether this call closed it.
 */
export async function closeParkedAgentTurnRun(
  runId: string,
  summary: string,
  ts: number = Date.now()
): Promise<boolean> {
  const run = await getExecutionRun(runId)
  if (!run || run.kind !== "agent-turn" || run.status !== "recovery_required") return false
  if (preparedRuns.has(runId) || [...activeRuns.values()].some((active) => active.runId === runId))
    return false
  const { readAgentRunRecoveryAnchor } =
    await import("@/lib/ai/agent/recovery/reconcile-crashed-runs")
  const anchor = await readAgentRunRecoveryAnchor(runId)
  if (anchor) {
    // W08: an anchored run stays open only while recovery could still resume
    // it, which is the test recovery itself applies: its inbound job exists
    // and is `recovery_required`. When 30-day retention or a dismissal removed
    // the job, or no IM runtime provides inbound jobs, the person's Stop
    // closes the orphaned run cleanly.
    const inboundJobs = await loadPort("inbound-jobs")
    const job = await inboundJobs?.findJobForRun(runId).catch(() => undefined)
    if (job?.id === anchor.inboundJobId && job.status === "recovery_required") return false
  }
  await new AgentRunEventProducer(runId).finish("cancelled", ts, summary)
  return true
}

/** A durable claimant took ownership; this preparer must not settle its row. */
export function releasePreparedDirectChatExecutionRun(runId: string): void {
  preparedRuns.delete(runId)
  syncRunLock(runId)
}

/** Cancel an admitted row when send preparation returned without dispatching it. */
export async function finishUnstartedDirectChatExecutionRun(runId: string): Promise<boolean> {
  const sessionId = preparedRuns.get(runId)
  if (!sessionId) return false
  preparedRuns.delete(runId)
  syncRunLock(runId)
  if (activeRuns.get(sessionId)?.runId === runId) return false
  const run = await getExecutionRun(runId)
  if (!run || isTerminalRunStatus(run.status) || run.status !== "queued") return false
  await new AgentRunEventProducer(runId).finish(
    "cancelled",
    Date.now(),
    "Turn stopped during preparation"
  )
  return true
}

/**
 * Open the canonical execution journal for one direct-chat turn.
 *
 * Creation is idempotent because retry/fallback rails can re-enter the same
 * turn. The existing immutable row always wins; a terminal row is never
 * reopened.
 */
export async function startDirectChatExecutionRun(
  input: StartDirectChatExecutionRunInput
): Promise<void> {
  const alreadyActive = activeRuns.get(input.sessionId)
  if (alreadyActive?.runId === input.runId) return

  const run = await ensureDirectChatExecutionRun(input)
  preparedRuns.delete(input.runId)
  const startedAt = input.startedAt ?? Date.now()
  if (isTerminalRunStatus(run.status)) {
    syncRunLock(input.runId)
    return
  }

  const producer = new AgentRunEventProducer(input.runId, undefined, {
    workspaceRoot: input.workspaceRoot,
  })
  activeRuns.set(input.sessionId, {
    runId: input.runId,
    startedAt,
    producer,
    toolCalls: new Map(),
    seenToolCalls: new Set(),
  })
  syncRunLock(input.runId)
  // ADR-0090 canonical event log. Opened on the SAME run id as the execution
  // journal so a cost row, a span and an envelope for one turn share a join
  // key. Before this, a desktop chat turn produced no canonical log at all.
  openChatCanonicalLog({
    sessionId: input.sessionId,
    runId: input.runId,
    ...(input.prompt ? { prompt: input.prompt } : {}),
  })
  if (run.currentRevision === 0) {
    await producer.start(startedAt, { surface: "chat" })
  }
  if (run.parentRunId) {
    void import("./delegation-bridge")
      .then(({ syncDelegationChildren }) => syncDelegationChildren(run.parentRunId!))
      .catch(() => undefined)
  }
}

/**
 * Narrow the desktop SDK stream onto the same capture events used by headless
 * runs. Full text, thinking and tool results are deliberately discarded.
 */
export async function projectDirectChatSdkMessage(
  sessionId: string,
  message: SDKMessage,
  ts: number = Date.now()
): Promise<void> {
  const active = activeRuns.get(sessionId)
  if (!active) return

  // The canonical log takes EVERY frame, including the ones the execution
  // journal narrows away below — that narrowing is what makes the journal a
  // timeline rather than a record.
  recordChatSdkMessage(sessionId, message)

  const compact = compactBoundaryFromInner(message)
  if (compact) {
    await runEventJournal.append(
      active.runId,
      semanticRunEvent(
        "milestone.created",
        {
          milestoneId: `compact:${message.uuid}`,
          title: "Context compacted",
          safeTitle: true,
          trigger: compact.trigger,
        },
        { ts, sourceEventId: `compact:${message.uuid}` }
      )
    )
    return
  }

  if (message.type === "assistant") {
    const content = (message as { message?: { content?: unknown } }).message?.content
    if (!Array.isArray(content)) return
    for (const block of content) {
      if (!block || typeof block !== "object") continue
      const toolBlock = block as Record<string, unknown>
      if (
        toolBlock.type !== "tool_use" ||
        typeof toolBlock.id !== "string" ||
        typeof toolBlock.name !== "string" ||
        !toolBlock.input ||
        typeof toolBlock.input !== "object"
      ) {
        continue
      }
      const input = toolBlock.input as Record<string, unknown>
      active.toolCalls.set(toolBlock.id, { name: toolBlock.name, input })
      if (active.seenToolCalls.has(toolBlock.id)) continue
      active.seenToolCalls.add(toolBlock.id)
      await active.producer.onCaptureEvent(
        {
          type: "tool-call",
          id: toolBlock.id,
          toolName: toolBlock.name,
          input,
        },
        ts
      )
    }
    return
  }

  if (message.type === "user") {
    const content = (message as { message?: { content?: unknown } }).message?.content
    if (!Array.isArray(content)) return
    for (const block of content) {
      if (!block || typeof block !== "object") continue
      const resultBlock = block as Record<string, unknown>
      if (resultBlock.type !== "tool_result" || typeof resultBlock.tool_use_id !== "string") {
        continue
      }
      const call = active.toolCalls.get(resultBlock.tool_use_id)
      await active.producer.onCaptureEvent(
        {
          type: "tool-result",
          id: resultBlock.tool_use_id,
          toolName: call?.name ?? "unknown",
          ...(call?.input ? { input: call.input } : {}),
          result: undefined,
          isError: Boolean(resultBlock.is_error),
        },
        ts
      )
    }
  }
}

/** Project one already-normalized capture event without retaining raw output. */
export async function projectDirectChatCaptureEvent(
  sessionId: string,
  event: CaptureStreamEvent,
  ts: number = Date.now()
): Promise<void> {
  const active = activeRuns.get(sessionId)
  if (!active) return
  await active.producer.onCaptureEvent(event, ts)
}

/**
 * Whether a direct-chat turn for `sessionId` is open in this renderer — opened
 * by {@link startDirectChatExecutionRun} and not yet sealed. In-memory only, so
 * it is always false for a turn that started before the renderer booted.
 */
export function hasActiveDirectChatExecutionRun(sessionId: string): boolean {
  return activeRuns.has(sessionId)
}

export function activeDirectChatExecutionRunId(sessionId: string): string | undefined {
  return activeRuns.get(sessionId)?.runId
}

/** Seal the current direct-chat run exactly once. */
export async function finishDirectChatExecutionRun(
  sessionId: string,
  status: "completed" | "failed" | "cancelled",
  ts: number = Date.now(),
  summary?: string
): Promise<void> {
  await finishSharedSessionRun(sessionId, status)
  const active = activeRuns.get(sessionId)
  if (!active) return
  activeRuns.delete(sessionId)
  syncRunLock(active.runId)
  // A plan approved in chat was handed to this turn (ADR-0045): its end is the
  // plan's end too — done, or paused for a resume. Every lane's turn ends here.
  void import("@/lib/agent/plan/chat-handoff").then(({ settlePlanChatHandoffAfterTurn }) =>
    settlePlanChatHandoffAfterTurn(sessionId, status, active.startedAt, summary)
  )
  // Recorded here rather than at each of the four call sites in the chat hook:
  // every terminal path already funnels through this function, so this is the
  // one place a failed turn cannot be sealed without saying it failed.
  if (status === "failed") {
    recordChatCanonicalEvents(sessionId, [
      { kind: "failure", code: "chat_turn_failed", message: summary ?? "chat turn failed" },
    ])
  }
  // Sealed first and awaited: the flush is what makes the buffered tail
  // durable, and an early return below must not skip it.
  await closeChatCanonicalLog(sessionId, status === "cancelled" ? "interrupted" : "ended")
  await sealExecutionRun(active, status, ts, summary)
  // Every engine's turn ends here, with its conversation open or not. After the
  // seal, because a conversation whose turn still runs is not read yet.
  void loadPort("turn-memory")
    .then((memory) => memory?.turnEnded(sessionId, { outcome: status, endedAt: ts }))
    .catch((error: unknown) => console.warn("a finished turn was not handed to memory", error))
}

async function sealExecutionRun(
  active: ActiveDirectChatRun,
  status: "completed" | "failed" | "cancelled",
  ts: number,
  summary: string | undefined
): Promise<void> {
  const run = await getExecutionRun(active.runId)
  if (!run || isTerminalRunStatus(run.status)) return
  await active.producer.finish(status, ts, summary)
  if (run.parentRunId) {
    const { syncDelegationChildren, maybeSettleDelegation } = await import("./delegation-bridge")
    await syncDelegationChildren(run.parentRunId).catch(() => undefined)
    await maybeSettleDelegation(run.parentRunId).catch(() => undefined)
  }
}

/**
 * When this renderer loaded: the navigation start, else the moment this
 * module was first evaluated. A turn started after it belongs to this load.
 */
const RENDERER_LOADED_AT =
  typeof performance !== "undefined" && Number.isFinite(performance.timeOrigin)
    ? Math.floor(performance.timeOrigin)
    : Date.now()

/**
 * Runs only during renderer boot. A direct-chat turn cannot keep executing
 * across a renderer restart, so an old non-terminal row requires explicit
 * recovery instead of an invented success/failure result.
 *
 * Only a turn the previous load left behind is stale. The sweep runs a while
 * after boot (and twice), so a turn this load already started — one it holds
 * a run handle for, or any started after it loaded — is live and left alone,
 * and so is one another open window or tab holds the run lock for.
 */
export async function recoverStaleDirectChatExecutionRuns(
  ts: number = Date.now(),
  loadedAt: number = RENDERER_LOADED_AT
): Promise<number> {
  const runs = await listExecutionRuns({
    kinds: ["agent-turn"],
    statuses: ["queued", "running", "waiting"],
    limit: Number.MAX_SAFE_INTEGER,
  })
  const held = new Set<string>([
    ...[...activeRuns.values()].map((active) => active.runId),
    ...preparedRuns.keys(),
    ...(await runsHeldByLiveRenderers()),
  ])
  let recovered = 0
  for (const run of runs) {
    if (held.has(run.id) || run.startedAt >= loadedAt) continue
    await runEventJournal.append(
      run.id,
      semanticRunEvent(
        "run.recovery_required",
        { reason: "renderer-restarted" },
        { ts, sourceEventId: `recovery:${run.id}` }
      )
    )
    recovered += 1
  }
  return recovered
}

export function __resetDirectChatExecutionRunsForTesting(): void {
  activeRuns.clear()
  preparedRuns.clear()
  pendingDelegationParents.clear()
  sessionCancellers.clear()
  for (const release of runLockReleases.values()) release()
  runLockReleases.clear()
  __resetChatCanonicalSinkForTesting()
}
