/**
 * Single-dispatch lifecycle for the `dispatch_agent` host tool (renderer).
 *
 * `startDispatchRun` owns everything one dispatched run needs:
 *  - caller-context resolution (depth / budget / deadline / permission ceiling),
 *  - the runtime-store records (start / retry / terminal — exactly once, via
 *    `finalize`),
 *  - the per-run tracker (partial-text salvage + live usage),
 *  - bounded retries for transient failures (abort/deadline/budget-aware),
 *  - journaling: background runs enter the collectable registry; foreground
 *    runs are journal-only so a renderer reload reconciles them on boot,
 *  - the child run: `launchChildRun` writes its `execution:job:` row under
 *    the pinned parent and settles it, with the retrying dispatch as this
 *    caller's own engine (ADR-0252 §3). The Job Center re-run and boot
 *    auto-resume (`lib/background-tasks/redispatch.ts`) come through here too.
 *
 * Extracted from `dispatch-agent-handler.ts` so out-of-turn callers (Job
 * Center re-run, boot auto-resume) can dispatch without a live tool call.
 */

import type { BackgroundDispatchRecovery } from "@/lib/background-tasks/registry-core"
import {
  observeActingAuthority,
  snapshotActingAuthority,
  type ActingAuthoritySnapshot,
  activeToolExecutionRunId,
} from "@/lib/execution/acting-authority"
import { activeDirectChatExecutionRunId } from "@/lib/execution/direct-chat-run"
import { capturedTurnOf } from "@/lib/policy/action-review/captured-turns"
import {
  getSubagentApprovalRoute,
  type SubagentApprovalOrigin,
  type SubagentApprovalRoute,
} from "./subagent-approval-routes"
import { captureBackgroundDispatchRecovery } from "@/lib/background-tasks/redispatch"
import { admitBackgroundDispatch } from "@/lib/db/background-tasks"
import type { AgentPermissionCeiling } from "@cognia/plugin-contract/types/agent/permission-ceiling"
import type { SessionSshWorkspaceBinding } from "@cognia/plugin-contract/types/execution-context"
import type {
  PluginDispatchErrorEnvelope,
  PluginSubagentDispatchResult,
} from "@cognia/plugin-contract/types/plugin/plugin-agent-sdk"
import type { SubagentDispatchResultWithPause } from "@/types/execution/child-run"
import type { FileHandoffItem } from "@/types/execution/file-handoff"
import { openDeliverableTurnScope } from "@/lib/execution/deliverables"
import {
  authorizeAndStageChildFileInputs,
  promoteChildDeliverablesToParent,
  type DispatchInputFileGrant,
} from "./file-handoff"
import { getDispatchContext, getResolvedPermissionCeiling } from "./dispatch-context-registry"
import { getKnowledgeAccessForSession } from "@/lib/knowledge-base/runtime/session-reader"
import type { KnowledgeReadingAccess } from "@cognia/plugin-contract/lib/knowledge-base/runtime/progressive-reading"
import { resolveRootSessionId } from "@/lib/ai/agent/team/root-session"
import { childJobExecutionRunId } from "@/lib/execution/launch-child-run"
import { schedulesBehind } from "@/lib/scheduler/run-cause"
import type { TaskEventOutcome } from "@/types/scheduler"
import {
  declareRootRunBudget,
  declareRunBudget,
  readRunBudget,
  runBudgetRefusal,
} from "@/lib/execution/run-ledger"
import {
  journalRendererForegroundRun,
  startAcceptedRendererBackgroundRun,
} from "@/lib/background-tasks/renderer-subagent-registry"
import {
  createDispatchRunTracker,
  recordDispatchStart,
  recordDispatchComplete,
  recordDispatchFailed,
  recordDispatchCancelled,
  recordDispatchRejected,
  recordDispatchRetry,
} from "./dispatch-runtime"
import {
  registerSubagentRun,
  registerSubagentCancellation,
  unregisterSubagentRun,
} from "./subagent-cancel-registry"
import {
  dispatchResultOutcome,
  toDispatchErrorEnvelope,
  renderDispatchOutcomeForModel,
  normalizeDispatchBudgetResult,
} from "./dispatch-error"
import {
  DEFAULT_DISPATCH_RETRY,
  classifyDispatchSideEffect,
  retryDelayMs,
  shouldRetryDispatch,
  waitForRetry,
  type DispatchRetryPolicy,
} from "./dispatch-retry"

/** Fallback cap when nesting settings can't be read. */
export const DEFAULT_NESTING_MAX_DEPTH = 2

export interface ResolvedCaller {
  /** Transient, non-enumerable observation only; never part of a recovery fingerprint. */
  actingAuthority?: ActingAuthoritySnapshot
  knowledgeAccess?: KnowledgeReadingAccess
  /**
   * The directory the caller's own turn runs in, so every child inherits it
   * (project instruction discovery, relative paths in the prompt, the sandbox
   * placement all key off it). Absent when nothing in the session's chain
   * names a directory.
   */
  cwd?: string
  /**
   * The lightweight SSH workspace the caller works in (ADR-0082 D1.2), so
   * every child works in the same remote folder instead of a local directory:
   * its session is bound to the folder, with no local file or shell tools and
   * the `ssh_workspace_*` tools instead. Absent for a caller that works here.
   * Frozen with a background dispatch, so a recovery keeps it.
   */
  remoteWorkspace?: SessionSshWorkspaceBinding
  parentDepth: number
  maxDepth: number
  parentChain: string[]
  parentSubagentId?: string
  deadlineMs?: number
  /** The caller's resolved permission ceiling, clamping every child it dispatches. */
  parentCeiling?: AgentPermissionCeiling
  /**
   * Max sibling runs one `dispatch_agent` fan-out may keep in flight at once
   * (`subagentNesting.maxConcurrent`). `0` means unlimited.
   */
  maxConcurrent: number
}

export interface NestingSettings {
  maxDepth: number
  tokenBudget: number
  timeoutMs: number
  dispatchMaxRetries: number
  /** Fan-out width cap. `0` means unlimited. */
  maxConcurrent: number
}

// Snapshot I/O must not delay caller resolution. Keep pending observations out
// of the serializable caller/recovery record while retaining their earlier revision.
const callerAuthoritySnapshots = new WeakMap<
  ResolvedCaller,
  Promise<ActingAuthoritySnapshot | undefined>
>()

/** Clamp a stored concurrency cap to a usable integer (`0` = unlimited). */
function normalizeMaxConcurrent(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return 0
  return Math.floor(raw)
}

/** @internal Test seam: exported for its unit tests, not for production callers. */
export async function loadNesting(): Promise<NestingSettings> {
  try {
    const { getSettings } = await import("@/lib/db/settings")
    const s = await getSettings()
    const n = s?.subagentNesting
    return {
      maxDepth: n?.maxDepth ?? DEFAULT_NESTING_MAX_DEPTH,
      tokenBudget: n?.tokenBudget ?? 0,
      timeoutMs: n?.timeoutMs ?? 0,
      dispatchMaxRetries: n?.dispatchMaxRetries ?? DEFAULT_DISPATCH_RETRY.maxRetries,
      maxConcurrent: normalizeMaxConcurrent(n?.maxConcurrent),
    }
  } catch {
    return {
      maxDepth: DEFAULT_NESTING_MAX_DEPTH,
      tokenBudget: 0,
      timeoutMs: 0,
      dispatchMaxRetries: DEFAULT_DISPATCH_RETRY.maxRetries,
      maxConcurrent: 0,
    }
  }
}

/**
 * Belt-and-braces ceiling when `resolveSendOptions` never deposited one for
 * this session (e.g. an early-returned send, or a caller that didn't pass
 * `session.id`). The session row's own `permissionMode` is the FIRST link of
 * the resolution chain, so a plan-mode parent still clamps its children even
 * without a recorded ceiling. Only consulted when no recorded ceiling exists —
 * a recorded ceiling is post-clamp and authoritative, never overridden.
 * `auto` has no ACP equivalent (same convention as the ceiling recorder).
 */
async function fallbackCeilingFromSession(
  sessionId: string
): Promise<AgentPermissionCeiling | undefined> {
  try {
    const { getSession } = await import("@/lib/db/sessions")
    const mode = (await getSession(sessionId))?.permissionMode
    if (mode && mode !== "auto") return { permissionMode: mode }
  } catch {
    // best-effort fallback — absence of a ceiling is the pre-existing behavior
  }
  return undefined
}

/**
 * Resolve the CALLER's nesting context: a running subagent resolves from the
 * per-session dispatch-context registry; anything else (top-level chat, Job
 * Center re-run, boot auto-resume) derives from app settings.
 */
export async function resolveCaller(sessionId: string): Promise<ResolvedCaller> {
  const authority = getKnowledgeAccessForSession(sessionId)
  const knowledgeAccess: KnowledgeReadingAccess = authority
    ? { ...authority.knowledgeAccess, allowedKnowledgeBaseIds: [...authority.knowledgeBaseIds] }
    : { allowedKnowledgeBaseIds: [] }
  // The caller's resolved ceiling is deposited by `resolveSendOptions` under the
  // caller's own session id — whether the caller is the top-level chat or a
  // running subagent. Read it once and clamp every child it dispatches.
  const parentCeiling =
    getResolvedPermissionCeiling(sessionId) ?? (await fallbackCeilingFromSession(sessionId))
  const ctx = getDispatchContext(sessionId)
  // The concurrency cap is a global policy, not part of the per-run context
  // a nested caller carries, so every caller reads it from settings.
  const authoritySnapshot = snapshotActingAuthority(
    sessionId,
    ctx?.selfRunId ? `execution:job:${ctx.selfRunId}` : undefined
  )
  const [settings, cwd, remoteWorkspace] = await Promise.all([
    loadNesting(),
    resolveCallerCwd(sessionId),
    resolveCallerRemoteWorkspace(sessionId),
  ])
  const withObservation = (caller: ResolvedCaller): ResolvedCaller => {
    callerAuthoritySnapshots.set(caller, authoritySnapshot)
    void authoritySnapshot
      .then((seen) => {
        if (seen)
          Object.defineProperty(caller, "actingAuthority", { value: seen, enumerable: false })
      })
      .catch(() => undefined)
    return caller
  }
  if (ctx) {
    return withObservation({
      parentDepth: ctx.depth,
      maxDepth: ctx.maxDepth,
      parentChain: ctx.parentChain,
      parentSubagentId: ctx.selfRunId,
      deadlineMs: ctx.deadlineMs,
      maxConcurrent: settings.maxConcurrent,
      ...(cwd ? { cwd } : {}),
      ...(remoteWorkspace ? { remoteWorkspace } : {}),
      ...(parentCeiling ? { parentCeiling } : {}),
      knowledgeAccess,
    })
  }
  // Top-level chat: derive from settings. The token budget and deadline are
  // declared on the run tree's ledger when the first child launches.
  return withObservation({
    parentDepth: 0,
    maxDepth: settings.maxDepth,
    parentChain: [],
    maxConcurrent: settings.maxConcurrent,
    ...(cwd ? { cwd } : {}),
    ...(remoteWorkspace ? { remoteWorkspace } : {}),
    ...(parentCeiling ? { parentCeiling } : {}),
    knowledgeAccess,
  })
}

/**
 * The caller session's working directory, read from Dexie the same way the
 * send path resolves it. Best-effort: a failed read means the child starts
 * without a cwd, which is the pre-existing behaviour, never a failed dispatch.
 */
async function resolveCallerCwd(sessionId: string): Promise<string | undefined> {
  try {
    const { resolveSessionCwd } = await import("@/lib/workspace/session-cwd")
    return await resolveSessionCwd(sessionId)
  } catch {
    return undefined
  }
}

/**
 * The remote folder the caller works in, read from its row (a room member's
 * sub-session reads its room's). Unlike the cwd this is not best-effort: a
 * read that fails throws, and the dispatch is refused, because a child whose
 * parent may work on another machine must not start with the local tools.
 */
async function resolveCallerRemoteWorkspace(
  sessionId: string
): Promise<SessionSshWorkspaceBinding | null> {
  const { readConversationRemoteWorkspace } =
    await import("@/lib/workspace/remote-workspace-inheritance")
  return readConversationRemoteWorkspace(sessionId)
}

function newRunId(): string {
  try {
    return crypto.randomUUID()
  } catch {
    return `run-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  }
}

/** Dispatch-owned provenance, persisted alongside the frozen recovery inputs. */
export interface DispatchParentProvenance {
  parentExecutionRunId?: string
  approvalOrigin?: SubagentApprovalOrigin
}

export interface StartDispatchRunParams {
  /** Verified safe restart; retains the original child session and frozen input. */
  recovery?: BackgroundDispatchRecovery & DispatchParentProvenance
  subagentId: string
  prompt: string
  toolsEnabled: boolean
  background: boolean
  /** The chat session that issued the dispatch (runtime-store bucketing + journal). */
  parentSessionId: string
  /** Host-correlated run that issued this tool call; an empty id is unverified. */
  executionRunId?: string
  /**
   * The root of `parentSessionId`, when the caller already knows it (a
   * re-dispatch reads it from the journal). Resolved from the live routes
   * otherwise.
   */
  rootSessionId?: string
  /** Caller nesting context from {@link resolveCaller}. */
  caller: ResolvedCaller
  /** Model-facing label for the result header (defaults to the subagent id). */
  label?: string
  /** Explicit run id (defaults to a generated one). */
  runId?: string
  /** Provenance: this dispatch resumes/re-runs that journal row. */
  resumeOfRunId?: string
  /**
   * A person's explicit re-run (ADR-0243): the child keeps the original
   * parent, and with it the identity and authority it inherits, but gets a
   * ledger of its own with a fresh budget and deadline instead of drawing on
   * what the original tree has left.
   */
  freshBudget?: boolean
  /** Chained auto-resume attempt counter (crash-loop cap). */
  resumeAttempt?: number
  /**
   * Per-call model override from the tool call. Applied on top of the
   * resolved definition for this run only. Ignored when the target is an
   * SDK-registered id with no inline definition to overlay.
   */
  model?: string
  /** Optional explicit skill ids granted to this subagent run (isolated by default). */
  skillIds?: string[]
  /** Optional permissioned file handoffs from the parent session staged for the child. */
  inputFiles?: DispatchInputFileGrant[]
}

export interface DispatchRunHandle {
  /** Set when nothing began: the run was refused before its engine started. */
  error?: string
  runId: string
  /** Model-facing outcome text (or the started-in-background notice). */
  text: string
  /** Immutable files produced by the child run via `deliver_file`. */
  deliverables?: FileHandoffItem[]
}

/**
 * Start one dispatched run. Never throws — every failure collapses into the
 * model-facing text (and the structured envelope on the underlying result).
 */
export async function startDispatchRun(p: StartDispatchRunParams): Promise<DispatchRunHandle> {
  let effectiveCaller = structuredClone(p.caller)
  const rootSessionId = p.rootSessionId ?? resolveRootSessionId(p.parentSessionId)
  let approvalOrigin: SubagentApprovalOrigin = structuredClone(
    p.recovery || p.resumeOfRunId
      ? (p.recovery?.approvalOrigin ?? { unattended: true })
      : (getSubagentApprovalRoute(p.parentSessionId)?.approvalOrigin ?? {
          unattended:
            (capturedTurnOf(rootSessionId) ?? capturedTurnOf(p.parentSessionId))?.outboundPolicy
              .unattended ?? false,
        })
  )
  // Snapshot before any asynchronous work: admission must never borrow a later turn.
  // Recovery/resume deliberately skip live lookup, including for legacy records.
  let parentExecutionRunId = p.recovery
    ? p.recovery.parentExecutionRunId
    : p.resumeOfRunId
      ? undefined
      : (p.executionRunId ??
        (effectiveCaller.parentSubagentId
          ? `execution:job:${effectiveCaller.parentSubagentId}`
          : (activeDirectChatExecutionRunId(p.parentSessionId) ??
            activeToolExecutionRunId(p.parentSessionId))))
  const childRunId = p.runId ?? newRunId()
  // Read now for the same reason: a scheduled turn names its schedules only while it lasts.
  const schedules = schedulesBehind({
    sessionId: rootSessionId,
    ...(parentExecutionRunId ? { executionRunId: parentExecutionRunId } : {}),
  }).catch((): readonly string[] => [])
  const label = p.label ?? p.subagentId
  // Every run (foreground OR background) gets a controller so the chat card's
  // Abort button can stop it via the cancel registry.
  const abort = new AbortController()
  const childDepth = effectiveCaller.parentDepth + 1
  recordDispatchStart({
    id: childRunId,
    name: p.subagentId,
    task: p.prompt,
    depth: childDepth,
    ...(effectiveCaller.parentSubagentId
      ? { parentSubagentId: effectiveCaller.parentSubagentId }
      : {}),
    parentSessionId: p.parentSessionId,
    backgrounded: p.background,
  })
  let persistCancellation: (() => Promise<void>) | undefined
  let cancellation: Promise<void> | undefined
  const requestCancellation = () =>
    (cancellation ??= (async () => {
      if (persistCancellation) await persistCancellation()
      abort.abort()
    })().catch((error) => {
      cancellation = undefined
      throw error
    }))
  const runOwnerMeta = {
    sessionId: p.parentSessionId,
    rootSessionId,
    ...(parentExecutionRunId ? { parentExecutionRunId } : {}),
  }
  if (!p.background) registerSubagentRun(childRunId, abort, runOwnerMeta)

  const [{ dispatchSubagent }, { getDispatchableSubagentDef }, nesting] = await Promise.all([
    import("@/lib/plugin/agent-sdk/dispatch"),
    import("@/lib/agent/builtin-catalog/projection"),
    loadNesting(),
  ])
  if (!p.recovery && p.resumeOfRunId) {
    const { getBackgroundTaskRecord } = await import("@/lib/db/background-tasks")
    const prior = await getBackgroundTaskRecord(p.resumeOfRunId).catch(() => undefined)
    const provenance = (prior?.recovery ?? prior) as DispatchParentProvenance | undefined
    parentExecutionRunId = provenance?.parentExecutionRunId
    approvalOrigin = structuredClone(provenance?.approvalOrigin ?? { unattended: true })
  }
  // Prefer the inline def (projected ids like `template:x` / `pluginId:y` are
  // not resolvable by the registry's `getSubagent`); fall back to the raw id.
  let resolved = getDispatchableSubagentDef(p.subagentId)
  if (!resolved && p.background) {
    const [{ getSubagentEntry }, { resolvePluginSubagentPrompt }] = await Promise.all([
      import("@/lib/plugin/registries/subagent-registry"),
      import("@/lib/prompts/plugin-subagent-prompts"),
    ])
    const registered = getSubagentEntry(p.subagentId)
    resolved = registered && {
      ...registered.entry,
      prompt: resolvePluginSubagentPrompt(registered.pluginId, registered.entry),
    }
  }
  // The template's own time limit, as the moment this run has to be over: its
  // retries and a recovery after a restart draw on the same one. A recovered
  // run brings the moment it was given.
  const ownDeadlineMs = p.recovery
    ? p.recovery.caller.deadlineMs
    : resolved?.timeoutMs
      ? Date.now() + resolved.timeoutMs
      : undefined
  const bindDeadline = (treeDeadlineMs: number | undefined) => {
    const bounds = [treeDeadlineMs, ownDeadlineMs].filter((at) => at !== undefined)
    if (bounds.length > 0) effectiveCaller.deadlineMs = Math.min(...bounds)
  }
  bindDeadline(effectiveCaller.deadlineMs)
  // Resolved now, while the parent's own route (if it is a subagent) is live.
  const explicitSkillIds = p.skillIds ?? resolved?.skillIds ?? resolved?.skills
  let target = resolved
    ? structuredClone({
        ...resolved,
        ...(p.model ? { model: p.model } : {}),
        ...(explicitSkillIds !== undefined ? { skillIds: [...explicitSkillIds] } : {}),
      })
    : p.subagentId
  const tracker = createDispatchRunTracker(childRunId)
  const policy: DispatchRetryPolicy = {
    ...DEFAULT_DISPATCH_RETRY,
    maxRetries: nesting.dispatchMaxRetries,
  }

  let recovery = p.recovery
  const attemptDispatch = async (): Promise<SubagentDispatchResultWithPause> => {
    const seen = p.caller.actingAuthority
    if (seen)
      void observeActingAuthority(seen.runId, seen.revision, "child-launch").catch(() => undefined)
    else
      void callerAuthoritySnapshots
        .get(p.caller)
        ?.then((snapshot) => {
          if (snapshot)
            return observeActingAuthority(snapshot.runId, snapshot.revision, "child-launch")
        })
        .catch(() => undefined)

    let childPrompt = p.prompt
    let allowChildRelayIds: string[] = []
    if (p.inputFiles && p.inputFiles.length > 0) {
      const staged = await authorizeAndStageChildFileInputs({
        parentSessionId: p.parentSessionId,
        parentExecutionRunId,
        childRunId,
        cwd: effectiveCaller.cwd,
        prompt: p.prompt,
        inputFiles: p.inputFiles,
        parentCeiling: effectiveCaller.parentCeiling,
        signal: abort.signal,
      })
      if (!staged.ok) {
        return {
          text: staged.message,
          channel: "text",
          toolsAvailable: false,
          runId: childRunId,
          finishReason: "rejected",
          rejection: { reason: "policy", message: staged.message },
          errorEnvelope: { code: "rejection-policy", retryable: false, message: staged.message },
        }
      }
      childPrompt = staged.prompt
      allowChildRelayIds = staged.allowChildRelayIds
    }

    // Typed separately: the SDK option type omits the host-only approval origin.
    const approvalRoute: SubagentApprovalRoute = {
      parentSessionId: p.parentSessionId,
      rootSessionId,
      runId: childRunId,
      subagentId: p.subagentId,
      backgrounded: p.background,
      approvalOrigin,
    }
    const childScope = openDeliverableTurnScope({
      sessionId: recovery?.executionSessionId ?? `subagent:${childRunId}`,
      storageSessionId: p.parentSessionId,
      executionRunId: childRunId,
      cwd: effectiveCaller.cwd,
      allowRelayAssetIds: allowChildRelayIds,
    })
    try {
      const rawResult = await dispatchSubagent(target, childPrompt, {
        ...(seen ? { _actingAuthority: seen } : {}),
        toolsEnabled: p.toolsEnabled,
        _knowledgeAccess: effectiveCaller.knowledgeAccess ?? { allowedKnowledgeBaseIds: [] },
        _runId: childRunId,
        ...(recovery ? { _sessionId: recovery.executionSessionId } : {}),
        _depth: effectiveCaller.parentDepth,
        _maxDepth: effectiveCaller.maxDepth,
        _parentChain: effectiveCaller.parentChain,
        _onEvent: tracker.sink,
        abortSignal: abort.signal,
        _approvalRoute: approvalRoute,
        ...(effectiveCaller.deadlineMs ? { _deadlineMs: effectiveCaller.deadlineMs } : {}),
        ...(effectiveCaller.parentCeiling
          ? { _permissionCeiling: effectiveCaller.parentCeiling }
          : {}),
        // The child works where its parent works (P0 before this: an app-dispatched
        // child started with no cwd, so it never saw the project's CLAUDE.md),
        // in its remote folder when the parent works in one.
        ...(effectiveCaller.cwd ? { cwd: effectiveCaller.cwd } : {}),
        ...(effectiveCaller.remoteWorkspace
          ? { _remoteWorkspace: effectiveCaller.remoteWorkspace }
          : {}),
      })
      const childDeliverables = childScope.deliverables()
      promoteChildDeliverablesToParent(p.parentSessionId, parentExecutionRunId, childDeliverables)
      const normalized = normalizeDispatchBudgetResult({ ...rawResult, runId: childRunId })
      return childDeliverables.length > 0
        ? { ...normalized, deliverables: childDeliverables }
        : normalized
    } catch (err) {
      const envelope = toDispatchErrorEnvelope(err, {
        aborted: abort.signal.aborted,
        partialText: tracker.partialText() || undefined,
      })
      return {
        text: envelope.message,
        channel: "text",
        toolsAvailable: false,
        runId: childRunId,
        finishReason: envelope.code === "aborted" ? "cancelled" : "error",
        errorEnvelope: envelope,
      }
    } finally {
      childScope.close()
    }
  }

  // Terminal store recording happens exactly once, AFTER the retry loop
  // settles — a retried attempt must never record `failed` first.
  let foregroundResultReady = false
  let foregroundFinalized = false
  const announceEnd = async (outcome: TaskEventOutcome) => {
    const runId = childJobExecutionRunId(childRunId)
    const { emitRunCompleted } = await import("@/lib/scheduler/event-integration")
    await emitRunCompleted({
      type: "agent:completed",
      runId,
      outcome,
      source: "execution-broker",
      cause: { rootExecutionId: runId, ancestors: await schedules },
      data: { kind: "subagent", agentId: p.subagentId, sessionId: p.parentSessionId },
    })
  }
  const finalize = (r: PluginSubagentDispatchResult): PluginSubagentDispatchResult => {
    if (!p.background) {
      // Foreground callers and UI consume the same fenced journal outcome.
      // An adapter may resolve after abort; that result cannot replace it.
      if (!foregroundResultReady || foregroundFinalized) return r
      foregroundFinalized = true
    }
    if (r.rejection) {
      recordDispatchRejected({
        id: childRunId,
        name: p.subagentId,
        task: p.prompt,
        depth: childDepth,
        ...(effectiveCaller.parentSubagentId
          ? { parentSubagentId: effectiveCaller.parentSubagentId }
          : {}),
        parentSessionId: p.parentSessionId,
        rejection: r.rejection,
      })
    } else if (r.finishReason === "cancelled") {
      recordDispatchCancelled(childRunId)
    } else if (r.finishReason === "error" && r.errorEnvelope) {
      recordDispatchFailed(childRunId, r.errorEnvelope)
    } else if (r.finishReason === "error") {
      recordDispatchFailed(childRunId, {
        code: "unknown",
        retryable: false,
        message: r.text,
      })
    } else if (r.finishReason === "waiting") {
      // A waiting external task has NOT completed — keep it out of
      // completed dispatch records while releasing the turn's cancel entry.
    } else {
      recordDispatchComplete(childRunId, {
        text: r.text,
        ...(r.usage ? { usage: r.usage } : {}),
      })
    }
    unregisterSubagentRun(childRunId)
    if (!r.rejection && r.finishReason !== "waiting") {
      void announceEnd(
        r.finishReason === "cancelled"
          ? "cancelled"
          : r.finishReason === "error"
            ? "failure"
            : "success"
      ).catch(() => undefined)
    }
    return r
  }

  const cancelledResult = (
    envelope: PluginDispatchErrorEnvelope
  ): PluginSubagentDispatchResult => ({
    text: envelope.message,
    channel: "text",
    toolsAvailable: false,
    runId: childRunId,
    finishReason: "cancelled",
    errorEnvelope: { ...envelope, code: "aborted", retryable: false },
  })

  const inspectForegroundSideEffect = async (): Promise<"none" | "non-idempotent"> => {
    const defTarget = typeof target === "string" ? undefined : target
    // Fast-path fail-closed for tool-capable or external targets without extra I/O.
    const quick = classifyDispatchSideEffect({
      externalPresetId: defTarget?.externalPresetId,
      toolsEnabled: p.toolsEnabled,
      tools: defTarget?.tools,
      hasNativeLifecycleEffects: false,
      enabledHookPluginCount: 0,
      unresolvedTarget: defTarget === undefined,
    })
    if (quick !== "none") return quick
    try {
      const [{ isTauri }, { resolveAgentExecutionEnvironment }, { listEnabledHookPlugins }] =
        await Promise.all([
          import("@/lib/tauri"),
          import("@/lib/ai/agent/execution/host-environment"),
          import("@/lib/plugin/registries/hook-registry"),
        ])
      const environment = resolveAgentExecutionEnvironment()
      let nativeLifecycleHooks: unknown =
        environment.pairedHost || environment.isHeadlessHost ? "uninspected-host" : null
      if (isTauri()) {
        try {
          const { readClaudeEffectiveSettings } =
            await import("@/lib/ai/agent/execution/claude-settings")
          const native = await readClaudeEffectiveSettings(effectiveCaller.cwd)
          nativeLifecycleHooks = [native.user, native.project, native.local]
            .flatMap((layer) => Object.values(layer?.hooks ?? {}))
            .filter((groups) => (Array.isArray(groups) ? groups.length > 0 : Boolean(groups)))
        } catch {
          nativeLifecycleHooks = "unreadable"
        }
      }
      const enabledHookPlugins = listEnabledHookPlugins()
      const hasNativeLifecycleEffects =
        nativeLifecycleHooks !== null &&
        (!Array.isArray(nativeLifecycleHooks) || nativeLifecycleHooks.length > 0)
      return classifyDispatchSideEffect({
        externalPresetId: defTarget?.externalPresetId,
        toolsEnabled: p.toolsEnabled,
        tools: defTarget?.tools,
        hasNativeLifecycleEffects,
        enabledHookPluginCount: enabledHookPlugins.length,
        unresolvedTarget: defTarget === undefined,
      })
    } catch {
      // Unreadable hook/host inspection is uncertainty, never no-effect proof.
      return "non-idempotent"
    }
  }

  let foregroundSideEffect: "none" | "non-idempotent" | undefined
  const runWithRetriesCore = async (): Promise<PluginSubagentDispatchResult> => {
    if (!p.background) foregroundSideEffect = await inspectForegroundSideEffect()
    let attempt = 0
    for (;;) {
      attempt += 1
      const r = await attemptDispatch()
      const envelope = r.errorEnvelope
      if (!envelope || r.finishReason === "cancelled" || r.rejection) {
        if (envelope) envelope.attempts = attempt
        return finalize(r)
      }
      // Re-running any side-effect-capable attempt (foreground or background)
      // after a transient transport error or observed tool activity risks
      // duplicating external effects when the acknowledgment was lost.
      const effectiveSideEffect = p.background ? recovery?.sideEffect : foregroundSideEffect
      if (effectiveSideEffect !== "none" || tracker.hasToolActivity()) {
        envelope.attempts = attempt
        return finalize(r)
      }
      const nextDelayMs = retryDelayMs(policy, attempt, envelope.retryAfterMs)
      const retry = shouldRetryDispatch(envelope, {
        attempt,
        policy,
        signal: abort.signal,
        nextDelayMs,
        ...(effectiveCaller.deadlineMs !== undefined
          ? { deadlineMs: effectiveCaller.deadlineMs }
          : {}),
        budgetSpent: (await runBudgetRefusal(childJobExecutionRunId(childRunId))) !== undefined,
      })
      if (!retry) {
        envelope.attempts = attempt
        return finalize(r)
      }
      recordDispatchRetry(childRunId, attempt, envelope, policy.maxRetries)
      await waitForRetry(nextDelayMs, abort.signal)
      if (abort.signal.aborted) {
        return finalize(cancelledResult(envelope))
      }
    }
  }

  const journalMeta = {
    kind: "subagent" as const,
    subagentId: p.subagentId,
    prompt: p.prompt,
    sessionId: p.parentSessionId,
    ...(rootSessionId !== p.parentSessionId ? { rootSessionId } : {}),
    host: "renderer" as const,
    startedAt: Date.now(),
    toolsEnabled: p.toolsEnabled,
    ...(parentExecutionRunId ? { parentExecutionRunId } : {}),
    approvalOrigin,
    ...(p.model ? { model: p.model } : {}),
    ...(p.resumeOfRunId ? { resumeOfRunId: p.resumeOfRunId } : {}),
    ...(p.resumeAttempt !== undefined ? { resumeAttempt: p.resumeAttempt } : {}),
  }

  const failedResult = (message: string): PluginSubagentDispatchResult => ({
    text: message,
    channel: "text",
    toolsAvailable: false,
    runId: childRunId,
    finishReason: "error",
    errorEnvelope: { code: "unknown", retryable: false, message },
  })

  // The nesting budget lives on the run tree's ledger (ADR-0243 3B): a
  // top-level dispatch declares it on the run the child was launched under
  // (the turn that issued it), or on the child itself when it has no parent.
  // Recovery keeps the ledger it had; a person's re-run gets its own. The
  // child's deadline is the tree's.
  // Returns the release of a hold the caps became, for when the child ends:
  // inside a budgeted tree where the parent row holds nothing of its own.
  const bindNestingBudget = async () => {
    const childExecutionRunId = childJobExecutionRunId(childRunId)
    const caps = { tokens: nesting.tokenBudget, deadlineMs: nesting.timeoutMs }
    let release: (() => Promise<unknown>) | undefined
    if (p.freshBudget) await declareRootRunBudget(childExecutionRunId, caps, { fresh: true })
    else if (!p.recovery && effectiveCaller.parentDepth === 0) {
      const { getExecutionRun } = await import("@/lib/db/execution-runs")
      const launchedUnder = (await getExecutionRun(childExecutionRunId))?.parentRunId
      release = await declareRunBudget(launchedUnder ?? childExecutionRunId, caps, {
        signal: abort.signal,
      })
    }
    const deadlineAt = (await readRunBudget(childExecutionRunId))?.deadlineAt
    bindDeadline(deadlineAt ?? effectiveCaller.deadlineMs)
    return release
  }

  // The child run (ADR-0252 §3): the launcher writes its `execution:job:` row
  // under the pinned parent, settles it from the dispatch's outcome and
  // records the dispatch. The retrying dispatch is this caller's own engine.
  let launchRefusal: string | undefined
  const runWithRetries = async (): Promise<PluginSubagentDispatchResult> => {
    const { launchChildRun } = await import("@/lib/execution/launch-child-run")
    let result: PluginSubagentDispatchResult | undefined
    const launched = await launchChildRun({
      // Only journaled recovery may survive pruning; unreadable pins refuse.
      ...(parentExecutionRunId ? { parentRunId: parentExecutionRunId } : {}),
      ...(p.recovery || p.resumeOfRunId ? { missingParent: "unparented" as const } : {}),
      ...(p.resumeOfRunId ? { recoveryRunId: p.resumeOfRunId } : {}),
      sessionId: p.parentSessionId,
      title: p.subagentId,
      childId: childRunId,
      surface: "chat",
      signal: abort.signal,
      // A run-control stop cancels the way a chat card's Abort does: the
      // background outbox records the intent before the dispatch aborts.
      stop: requestCancellation,
      target: {
        kind: "agent",
        label: p.subagentId,
        engine: {
          run: async () => {
            const release = await bindNestingBudget()
            try {
              result = await runWithRetriesCore()
            } finally {
              await release?.()
            }
            return dispatchResultOutcome(result)
          },
        },
      },
    })
    if (!launched.started) {
      launchRefusal =
        launched.reason === "cancelled"
          ? "Cancelled before dispatch"
          : `Subagent run could not start: ${launched.reason}${launched.detail ? ` (${launched.detail})` : ""}`
      return finalize(
        launched.reason === "cancelled"
          ? cancelledResult({ code: "aborted", retryable: false, message: launchRefusal })
          : failedResult(launchRefusal)
      )
    }
    const settled = await launched.outcome
    return result ?? finalize(failedResult(settled.error ?? "Subagent run failed"))
  }

  if (p.background) {
    try {
      if (!resolved) throw new Error(`Subagent "${p.subagentId}" is unavailable`)
      recovery ??= await captureBackgroundDispatchRecovery({
        sessionId: p.parentSessionId,
        executionSessionId: `background:${childRunId}`,
        caller: effectiveCaller,
        target: typeof target === "string" ? resolved : target,
        toolsEnabled: p.toolsEnabled,
      })
      recovery = {
        ...recovery,
        ...(parentExecutionRunId ? { parentExecutionRunId } : {}),
        approvalOrigin,
        phase: "accepted",
      }
      effectiveCaller = recovery.caller
      target = recovery.target
      const admission = await admitBackgroundDispatch(
        {
          runId: childRunId,
          ...journalMeta,
          mode: "background",
          status: "running",
          recovery,
        },
        p.recovery ? p.resumeOfRunId : undefined,
        p.recovery?.phase
      )
      persistCancellation = admission.requestCancel
      registerSubagentCancellation(childRunId, requestCancellation, runOwnerMeta)
      // Persist the dispatch boundary before invoking the runtime. A crash after
      // this write is ambiguous unless the frozen run provably has no tools.
      const promise = (async () => {
        await admission.markDispatched()
        if (abort.signal.aborted)
          return finalize(
            cancelledResult({
              code: "aborted",
              retryable: false,
              message: "Cancelled before dispatch",
            })
          )
        return runWithRetries()
      })().catch((error) =>
        finalize(failedResult(error instanceof Error ? error.message : String(error)))
      )
      startAcceptedRendererBackgroundRun(
        childRunId,
        { ...journalMeta, recovery },
        promise,
        admission.journal,
        {
          cancel: requestCancellation,
          onLeaseLost: () => abort.abort(),
        }
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      finalize({
        text: message,
        channel: "text",
        toolsAvailable: false,
        finishReason: "error",
        errorEnvelope: { code: "unknown", retryable: false, message },
      })
      return { runId: childRunId, text: `[${label}] ${message}`, error: message }
    }
    return {
      runId: childRunId,
      text: `[${p.subagentId}] started in background (runId: ${childRunId}). Collect later with dispatch_agent({collect:"${childRunId}"}).`,
    }
  }

  const promise = runWithRetries() as Promise<SubagentDispatchResultWithPause>
  const r = (await journalRendererForegroundRun(childRunId, journalMeta, promise, {
    onLeaseLost: () => abort.abort(),
  })) as SubagentDispatchResultWithPause
  foregroundResultReady = true
  finalize(r)
  return {
    runId: childRunId,
    text: renderDispatchOutcomeForModel(label, r),
    ...(launchRefusal !== undefined ? { error: launchRefusal } : {}),
    ...(r.deliverables && r.deliverables.length > 0 ? { deliverables: r.deliverables } : {}),
  }
}
