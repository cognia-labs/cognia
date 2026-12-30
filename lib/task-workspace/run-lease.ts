import { captureDatabaseScope } from "@/lib/db/schema"
import { abortBundleTurnIfUndriven, releaseOpenBundleTurn } from "./abandoned-turns"
import {
  abortWorkspaceBundleTurn,
  acquireWorkspaceBundle,
  beginWorkspaceBundleTurn,
  getWorkspaceBundleTurn,
  isWorkspaceBusyRefusal,
  settleWorkspaceBundleTurn,
  type BeginTaskWorkspaceTurn,
} from "./client"
import { isHeadlessHost, isTauri } from "@/lib/platform/detect"
import { loadCompanionConfig } from "@/lib/tauri/transport-companion"
import { bundleRootsForPath, RUN_PRIMARY_ROOT_ID } from "./workspace-provisioning"
import {
  bindApprovalScopeToTurn,
  closeApprovalScopeForTurn,
  openWorkspaceApprovalScope,
  runWorkspaceUserAction,
} from "./user-action"
import { captureTaskWorkspaceOrigin } from "./origin"
import type {
  ResourceChange,
  TaskRun,
  WorkspaceBundle,
  TaskWorkspaceOrigin,
  WorkspaceBundleTurnLease as HostWorkspaceBundleTurnLease,
} from "./types"

export interface TaskWorkspaceRunLease {
  run: TaskRun
  settle: (
    finalState?: "ready" | "failed" | "cancelled",
    executorStop?: Promise<void>
  ) => Promise<ResourceChange[]>
}

export interface WorkspaceBundleTurnRun {
  run: TaskRun
  workspaceId: string
  logicalRootIds: string[]
}

export interface WorkspaceBundleTurnLease extends TaskWorkspaceRunLease {
  bundleTurnId: string
  bundleId: string
  runs: WorkspaceBundleTurnRun[]
  primaryAlias: string
  additionalAliases: string[]
  abort: (executorStop?: Promise<void>) => Promise<ResourceChange[]>
}

/** Bounds UI settlement, not the actual executor's lifetime. */
export const EXECUTOR_STOP_WAIT_MS = 2000

/**
 * Opens one persisted turn spanning every distinct physical workspace in a
 * Registry Bundle while keeping its logical aliases as the execution surface.
 */
export async function openWorkspaceBundleTurnLease(
  bundle: Pick<WorkspaceBundle, "bundleId" | "leases">,
  primaryLogicalRootId: string,
  input: BeginTaskWorkspaceTurn & { executorStopRequired?: boolean },
  origin: TaskWorkspaceOrigin = captureTaskWorkspaceOrigin()
): Promise<WorkspaceBundleTurnLease | null> {
  // A turn's whole workspace lifecycle is `approval: "interactive"` — begin,
  // every tool event, settle. From a companion each was refused with "a current
  // device-bound approval lease is required", so no managed turn could run at
  // all. One standing approval covers the turn and is dropped the moment it
  // settles: this is the seam every caller already funnels through, so the
  // lifetime of the approval is exactly the lifetime of the working copy.
  const scope = captureDatabaseScope()
  const approval = await openWorkspaceApprovalScope(undefined, origin)
  if (!scope.isActive()) {
    approval?.close()
    return null
  }
  const { executorStopRequired, ...runInput } = input
  let lease: Awaited<ReturnType<typeof beginWorkspaceBundleTurn>>
  try {
    lease = await beginWorkspaceBundleTurn(
      bundle.bundleId,
      {
        primaryLogicalRootId,
        run: runInput,
      },
      origin,
      ...(executorStopRequired === undefined ? ([] as const) : ([executorStopRequired] as const))
    )
  } catch (error) {
    // Reconciled while the approval scope is still open: the abort it may
    // issue is an interactive workspace command like the begin itself.
    await reconcileUnansweredBegin(
      bundle.bundleId,
      primaryLogicalRootId,
      input,
      error,
      origin
    ).catch(() => undefined)
    approval?.close()
    throw error
  }
  if (!lease) {
    approval?.close()
    return null
  }
  // The scope belongs to the turn from here on, not to this lease object. A
  // chat turn settles from the status edge, which never sees the lease, so
  // binding by turn id is what lets that path close the scope instead of
  // leaving a step-up token alive for its full 15-minute TTL. Bound before the
  // first failure exit below, so even those close it.
  bindApprovalScopeToTurn(lease.bundleTurnId, approval)
  const primaryRun = lease.runs.find(({ logicalRootIds }) =>
    logicalRootIds.includes(primaryLogicalRootId)
  )?.run
  if (!primaryRun) {
    await abortWorkspaceBundleTurn(lease.bundleTurnId, origin).catch(() => undefined)
    closeApprovalScopeForTurn(lease.bundleTurnId, origin)
    return null
  }

  // The settled outcome, kept once it lands. A settle or abort that fails is
  // not cached: the next call tries again (postfix review P08), so a caller's
  // retry does not keep answering with the first transport failure.
  let completion: Promise<ResourceChange[]> | null = null
  let attempts = 0
  // Closed on settle AND on abort, and on the failure of either: a scope that
  // outlives its turn is a step-up token available to work nobody approved.
  // `closeApprovalScopeForTurn` is idempotent, so a settle path that already
  // closed it costs nothing here.
  //
  // A settle that FAILS also hands the turn to the reclaim path. Every caller
  // that settles through this lease rather than through `settleTaskWorkspaceTurn`
  // — the scheduler, the connector AI loop, agent execution, the team registry
  // controller — never reaches `forgetOpenBundleTurn`, so without this the
  // document keeps claiming a turn it can no longer end, answers its own later
  // poll with "I do", and that conversation is refused for good. The rejection
  // is rethrown: this hands the turn on, it does not absorb the failure.
  const once = (
    command: "task_workspace_bundle_turn_settle" | "task_workspace_bundle_turn_abort",
    operation: () => Promise<ResourceChange[]>
  ): Promise<ResourceChange[]> => {
    if (completion) return completion
    // The first attempt runs under the turn's own approval scope; that scope
    // closes with any failure, so a retry asks for its approval again.
    const attempt = (
      attempts++ === 0 ? operation() : runWorkspaceUserAction(command, operation, origin)
    )
      .catch((error: unknown) => {
        releaseOpenBundleTurn(lease.bundleTurnId, origin)
        if (completion === attempt) completion = null
        throw error
      })
      .finally(() => closeApprovalScopeForTurn(lease.bundleTurnId, origin))
    completion = attempt
    return attempt
  }
  // A genuine stop that lands after a settle recorded it unproven clears the
  // Host's potential writer (never the historical irreversible patch). It is
  // registered before that settle is awaited, so a settle that fails cannot
  // drop it, and once per stop promise, however many times the settle retries.
  const confirming = new WeakSet<Promise<void>>()
  const confirmLateStop = (
    executorStop: Promise<void>,
    proof: Promise<boolean>,
    finalState: "ready" | "failed" | "cancelled"
  ) => {
    if (confirming.has(executorStop)) return
    confirming.add(executorStop)
    void proof
      .then(async (confirmed) => {
        if (!confirmed) return
        // After the unproven settle in flight, whatever it answered.
        await completion?.catch(() => undefined)
        await runWorkspaceUserAction(
          "task_workspace_bundle_turn_settle",
          () => settleWorkspaceBundleTurn(lease.bundleTurnId, finalState, origin, false),
          origin
        )
      })
      .catch(() => undefined)
  }
  const settle = (
    finalState: "ready" | "failed" | "cancelled" = "ready",
    executorStop?: Promise<void>
  ) => {
    if (executorStop) {
      return once("task_workspace_bundle_turn_settle", async () => {
        // Rejection/lost transport is not positive evidence. Observe it now,
        // so a rejected stop does not become an unhandled rejection.
        const proof = executorStop.then(
          () => true,
          () => false
        )
        let timer: ReturnType<typeof setTimeout> | undefined
        const stopped = await Promise.race([
          proof,
          new Promise<false>((resolve) => {
            timer = setTimeout(() => resolve(false), EXECUTOR_STOP_WAIT_MS)
          }),
        ])
        if (timer !== undefined) clearTimeout(timer)
        // No directory hold while unproven; a later genuine stop confirms.
        if (!stopped) confirmLateStop(executorStop, proof, finalState)
        const outcome = await settleWorkspaceBundleTurn(
          lease.bundleTurnId,
          finalState,
          origin,
          !stopped
        )
        return outcome.resources
      })
    }
    return once("task_workspace_bundle_turn_settle", () =>
      settleWorkspaceBundleTurn(
        lease.bundleTurnId,
        finalState,
        origin,
        ...(executorStopRequired ? ([false] as const) : ([] as const))
      ).then((outcome) => outcome.resources)
    )
  }
  const abort = (executorStop?: Promise<void>) => {
    if (executorStop || executorStopRequired) return settle("cancelled", executorStop)
    return once("task_workspace_bundle_turn_abort", () =>
      abortWorkspaceBundleTurn(lease.bundleTurnId, origin).then((outcome) => outcome.resources)
    )
  }

  return {
    bundleTurnId: lease.bundleTurnId,
    bundleId: lease.bundleId,
    run: primaryRun,
    runs: lease.runs,
    primaryAlias: lease.primaryAlias,
    additionalAliases: lease.additionalAliases,
    settle,
    abort,
  }
}

/**
 * The host's refusal to reuse a turn id for a different request. Definitive:
 * the turn under that id belongs to someone else and must never be cleaned up.
 */
const TURN_IDENTITY_CONFLICT = /bundleTurnId is already owned by another workspace bundle/i

/** Backoff between attempts to read back a turn whose begin answer was lost. */
const RECONCILE_READ_RETRY_DELAYS_MS = [250, 1000] as const

let waitBeforeReconcileRead = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

/** Test seam, so a suite does not wait out the real backoff. */
export function __setReconcileReadWaitForTests(next: (ms: number) => Promise<void>): () => void {
  const previous = waitBeforeReconcileRead
  waitBeforeReconcileRead = next
  return () => {
    waitBeforeReconcileRead = previous
  }
}

/**
 * End a turn whose begin may have committed even though its answer was lost.
 *
 * A begin that fails in transport (a dropped companion request, a brain that
 * restarted mid-call) says nothing about the host: it may well have opened the
 * turn and be holding the conversation's working copy for it. The client never
 * learned the turn existed, so nothing would settle it, and the host's own
 * init recovery only runs when the host restarts. Every later turn in that
 * conversation was refused with `pipeline workspace is already active`.
 *
 * The host keys a bundle turn by the caller's `turnId`, so that id is enough to
 * find it, but not to own it: the same id can name another task's live turn,
 * which is exactly what the host's identity-conflict refusal reports. So a turn
 * is aborted only when all of these hold:
 *
 *   - the begin failed for a reason other than a busy or identity refusal;
 *   - the host reports the turn open, and it is this request by the host's own
 *     reuse rule ({@link isThisBeginRequest});
 *   - no document of this browser claims to drive it.
 *
 * A turn that cannot be read back is left alone; the host's restart recovery
 * remains its backstop. Cleaning up something whose owner cannot be proven is
 * how a live run gets killed.
 */
async function reconcileUnansweredBegin(
  bundleId: string,
  primaryLogicalRootId: string,
  input: BeginTaskWorkspaceTurn,
  error: unknown,
  origin: TaskWorkspaceOrigin
): Promise<void> {
  const turnId = input.turnId?.trim()
  if (!turnId || isWorkspaceBusyRefusal(error)) return
  const message = error instanceof Error ? error.message : String(error)
  if (TURN_IDENTITY_CONFLICT.test(message)) return
  const turn = await readTurnBack(turnId, origin)
  if (!turn || turn.settledAt !== null) return
  if (!(await isThisBeginRequest(turn, bundleId, primaryLogicalRootId, input, turnId))) return
  await abortBundleTurnIfUndriven(turnId, origin)
}

async function readTurnBack(
  turnId: string,
  origin: TaskWorkspaceOrigin
): Promise<HostWorkspaceBundleTurnLease | null> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await getWorkspaceBundleTurn(turnId, origin)
    } catch {
      const delay = RECONCILE_READ_RETRY_DELAYS_MS[attempt]
      if (delay === undefined) return null
      await waitBeforeReconcileRead(delay)
    }
  }
}

/**
 * Whether the host would answer this begin with `turn` — the rule
 * `begin_workspace_bundle_turn` uses to return an existing turn instead of
 * refusing: same bundle, same primary root, and every run's task and run ids
 * are this request's, scoped to that run's workspace. The fields the host
 * copies from the request verbatim are compared too.
 */
async function isThisBeginRequest(
  turn: HostWorkspaceBundleTurnLease,
  bundleId: string,
  primaryLogicalRootId: string,
  input: BeginTaskWorkspaceTurn,
  turnId: string
): Promise<boolean> {
  if (turn.bundleTurnId !== turnId || turn.bundleId !== bundleId) return false
  if (turn.primaryLogicalRootId !== primaryLogicalRootId || turn.runs.length === 0) return false
  for (const { workspaceId, run } of turn.runs) {
    const suffix = await workspaceRunSuffix(workspaceId)
    if (!suffix) return false
    if (run.taskId !== scopedRunId(input.taskId, suffix)) return false
    if (run.runId !== scopedRunId(input.runId, suffix)) return false
    if (run.turnId !== turnId) return false
    if (run.agentId !== input.agentId || run.agentKind !== input.agentKind) return false
    if ((run.executionRunId ?? undefined) !== input.executionRunId) return false
    if ((run.attemptId ?? undefined) !== input.attemptId) return false
  }
  return true
}

/** `storage_key(workspace_id)[..12]`: the first 12 hex digits of its SHA-256. */
async function workspaceRunSuffix(workspaceId: string): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) return null
  const digest = await subtle.digest("SHA-256", new TextEncoder().encode(workspaceId))
  return Array.from(new Uint8Array(digest).slice(0, 6), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("")
}

/** Mirrors the host's `scoped_run_id`: the id, byte-capped to fit 128 with `:suffix`. */
function scopedRunId(base: string, suffix: string): string {
  const keep = Math.max(0, 128 - 1 - suffix.length)
  const bytes = new TextEncoder().encode(base)
  let prefix = base
  if (bytes.length > keep) {
    try {
      prefix = new TextDecoder("utf-8", { fatal: true }).decode(bytes.slice(0, keep))
    } catch {
      // The host falls back to the whole id when the cut splits a character.
      prefix = base
    }
  }
  return `${prefix}:${suffix}`
}

export interface WritableTurnSendOptions {
  cwd?: string
  additionalDirectories?: string[]
  confinement?: { roots: string[]; [key: string]: unknown }
  trustedWorkspaceRoots?: string[]
  sandboxRuntimeRef?: unknown
  taskWorkspace?: {
    taskId: string
    runId: string
    workspaceRoot: string
    agentId: string
    agentKind: string
  }
  turnId?: string
}

export interface SendOptionsWorkspaceTurn<T extends WritableTurnSendOptions> {
  lease: WorkspaceBundleTurnLease
  options: T
  executorStop: Promise<void>
  confirmStop: () => void
}

function remapRootPaths(roots: readonly string[], aliases: ReadonlyMap<string, string>): string[] {
  return roots.map((root) => aliases.get(root) ?? root)
}

function boundaryId(prefix: string, value: string): string {
  return `${prefix}${value.replace(/[^a-zA-Z0-9_.:-]/g, "_")}`.slice(0, 128)
}

/**
 * Open a single Host-managed workspace bundle turn lease for a writable
 * background send (Plugin `agent.turn`, Bot, Scheduled Goal — F05).
 *
 * Guarantees at most one lease per turn: returns `null` if the send options
 * already carry a `taskWorkspace` lease, are governed by a `sandboxRuntimeRef`,
 * have no `cwd`, or have no reachable Task Workspace Host.
 */
export async function openSendOptionsWorkspaceTurn<T extends WritableTurnSendOptions>(
  options: T,
  meta: {
    sessionId: string
    turnId: string
    attemptId?: string
    executionRunId?: string
    surface: string
    agentId: string
    agentKind: string
    signal?: AbortSignal
  }
): Promise<SendOptionsWorkspaceTurn<T> | null> {
  const cwd = options.cwd?.trim()
  if (!cwd) return null
  if (options.taskWorkspace || options.sandboxRuntimeRef) return null
  if (!isTauri() && !isHeadlessHost() && loadCompanionConfig() == null) return null

  const uniqueAdditional: string[] = []
  const seen = new Set<string>([cwd])
  for (const dir of options.additionalDirectories ?? []) {
    const trimmed = dir.trim()
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed)
      uniqueAdditional.push(trimmed)
    }
  }

  const provisioned = await bundleRootsForPath(cwd).catch(() => ({
    roots: [{ logicalRootId: RUN_PRIMARY_ROOT_ID, role: "primary" as const, sourceRoot: cwd }],
  }))
  const roots = [
    ...provisioned.roots,
    ...uniqueAdditional
      .filter((sourceRoot) => !provisioned.roots.some((r) => r.sourceRoot === sourceRoot))
      .map((sourceRoot, index) => ({
        logicalRootId: `extra-root-${index}`,
        role: "additional" as const,
        sourceRoot,
      })),
  ]
  const { roots: _discardedRoots, ...provisioning } = provisioned
  const base = { kind: "workingState" } as const
  const bundle = await acquireWorkspaceBundle(
    {
      ownerType: "session",
      ownerRef: meta.sessionId,
      environmentKind: "managed",
      base,
      roots,
      ...provisioning,
    },
    meta.signal ? { signal: meta.signal } : {}
  )
  const taskId = boundaryId(`task:${meta.surface}:`, meta.sessionId)
  const runId = boundaryId(`run:${meta.surface}:`, `${meta.sessionId}:${meta.turnId}`)
  const lease = await openWorkspaceBundleTurnLease(bundle, RUN_PRIMARY_ROOT_ID, {
    executorStopRequired: true,
    taskId,
    sessionId: meta.sessionId,
    runId,
    executionRunId: meta.executionRunId ?? runId,
    turnId: meta.turnId,
    attemptId: meta.attemptId ?? "a1",
    surface: meta.surface,
    agentId: meta.agentId,
    agentKind: meta.agentKind,
    workspaceRoot: cwd,
    base,
  })
  if (!lease) return null

  const aliasesBySource = new Map<string, string>()
  const aliasByLogicalId = new Map(
    (bundle.leases ?? []).map((entry) => [entry.logicalRootId, entry.aliasPath] as const)
  )
  if (!lease.primaryAlias) {
    await lease.abort().catch(() => undefined)
    throw new Error("Workspace Bundle Turn returned no primary alias")
  }
  const primaryEntry = roots.find((r) => r.logicalRootId === RUN_PRIMARY_ROOT_ID) ?? roots[0]
  aliasesBySource.set(primaryEntry.sourceRoot, lease.primaryAlias)
  const extraRoots = roots.filter((r) => r !== primaryEntry)
  if (aliasByLogicalId.size > 0) {
    // R3-10: match aliases by `logicalRootId` from `bundle.leases` rather than
    // positional indexing into `additionalAliases` when reusing a session bundle.
    for (const root of extraRoots) {
      const alias = aliasByLogicalId.get(root.logicalRootId)
      if (alias) aliasesBySource.set(root.sourceRoot, alias)
    }
  } else {
    extraRoots.forEach((root, index) => {
      const alias = lease.additionalAliases[index]
      if (alias) aliasesBySource.set(root.sourceRoot, alias)
    })
  }
  if (aliasesBySource.size !== roots.length) {
    await lease.abort().catch(() => undefined)
    throw new Error("Workspace Bundle Turn returned an incomplete root alias mapping")
  }
  const remappedAdditional =
    options.additionalDirectories !== undefined
      ? remapRootPaths(options.additionalDirectories, aliasesBySource)
      : undefined
  const nextOptions: T = {
    ...options,
    cwd: lease.primaryAlias,
    ...(remappedAdditional !== undefined ? { additionalDirectories: remappedAdditional } : {}),
    ...(options.confinement
      ? {
          confinement: {
            ...options.confinement,
            roots: remapRootPaths(options.confinement.roots, aliasesBySource),
          },
        }
      : {}),
    ...(options.trustedWorkspaceRoots
      ? {
          trustedWorkspaceRoots: remapRootPaths(options.trustedWorkspaceRoots, aliasesBySource),
        }
      : {}),
    taskWorkspace: {
      taskId,
      runId: lease.run.runId,
      workspaceRoot: cwd,
      agentId: meta.agentId,
      agentKind: meta.agentKind,
    },
  }
  let confirmStop!: () => void
  const executorStop = new Promise<void>((resolve) => {
    confirmStop = resolve
  })
  return { lease, options: nextOptions, executorStop, confirmStop }
}
