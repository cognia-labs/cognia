/**
 * PII-aware wrapper around `runAndCaptureAssistantReply` used by the
 * connector subsystem when it drives an auto-mode AI turn on behalf of
 * an inbound IM message.
 *
 * Why the wrapper exists: the same red-line that `lib/twin/ingest/` and
 * `lib/goal/` enforce — "raw user-supplied text MUST be checked by
 * `hasNoLeakingPii` before it leaves the device" — also applies to
 * auto-mode IM replies. The renderer-side chat composer is reviewed by
 * a human; the IM-driven loop is not. So this wrapper:
 *
 *   1. Walks every text-bearing block of the inbound `SendContent` plus
 *      any `appendSystemPrompt` injected by build-options.
 *   2. Calls `hasNoLeakingPii` on each.
 *   3. If anything leaks, aborts before calling the model and writes a
 *      `connector.error` audit row tagged `reason: "pii_blocked"` so the
 *      operator can see why the auto reply did not fire.
 *
 * Returns the same shape as `runAndCaptureAssistantReply` so callers can
 * substitute one for the other without code-path changes.
 */

import { hasNoLeakingPii } from "@cognia/redact"
import { runAndCaptureAssistantReply } from "@/lib/ai/agent/execution/run-and-capture"
import {
  RunAndCaptureError,
  type RunAndCaptureOptions,
  type RunAndCaptureResult,
} from "@/lib/ai/agent/execution/capture-types"
import type { Character, SendContent, SendOptions } from "@cognia/agent-config-types"
import { ProviderResolutionError } from "@/lib/ai/provider-resolution-error"
import { appendAudit } from "@/lib/connectors/audit"
import { recordConnectorUsage, swallowUsageWrite } from "@/lib/db/session-usage"
import type { UsageInfo } from "@/lib/chat/sdk-message-adapter"
import { claimTurnUsage, trackCaptureUsage } from "@/lib/usage/claimed-turn-usage"
import { groundSendOptionsAnswer } from "@/lib/rag/chat-grounding"
import {
  acquireWorkspaceBundle,
  ensureSessionScratchWorkspaceBundle,
} from "@/lib/task-workspace/client"
import { isHeadlessHost } from "@/lib/platform/detect"
import { resolveCharacterById } from "@/lib/db/characters"
import { getSession } from "@/lib/db/sessions"
import { getSettings } from "@/lib/db/settings"
import { decodeSubSession } from "@/lib/ai/agent/team/session-id"
import { isSessionScratchWorkspace } from "@/lib/task-workspace/managed-workspace"
import { validateSessionScratchBundle } from "@/lib/task-workspace/session-bundle"
import { rebindSendOptionsWorkspace } from "@/lib/sandbox/session-runtime"
import { turnCostAuthority } from "@/lib/usage/turn-cost-authority"
import {
  bundleProvisioningForPath,
  provisioningForWorkspaceRoot,
  withRootProvisioning,
  type BundleProvisioning,
} from "@/lib/task-workspace/workspace-provisioning"
import {
  openWorkspaceBundleTurnLease,
  type WorkspaceBundleTurnLease,
} from "@/lib/task-workspace/run-lease"
import { remapExactRoots } from "@/lib/task-workspace/root-aliases"
import type { AcquireWorkspaceBundle, BeginTaskWorkspaceTurn } from "@/lib/task-workspace/types"
import { openDeliverableTurnScope } from "@/lib/execution/deliverables"
import { stageConnectorInboundFiles } from "@/lib/connectors/inbound-file-inputs"
import type { FileHandoffItem } from "@/types/execution/file-handoff"

export interface SafeSendPromptOptions extends RunAndCaptureOptions {
  /**
   * The adapter the auto-mode call originated from. Used as the
   * `adapterId` of the audit row when PII gating aborts the call.
   */
  adapterId: string
  /**
   * The conversation key on the adapter side — surfaced in the audit
   * row so the operator can jump straight to the offending thread.
   */
  conversationKey: string
  /** Persisted inbound originals to stage into this run's working directory. */
  inboundFileInputs?: readonly FileHandoffItem[]
  /** Host execution run id for scoping staged inputs and registered deliverables. */
  executionRunId?: string
  /** Who answers, when the conversation names somebody other than its session does. */
  character?: Character
  /** The options of each attempt, before it is sent. The last ones are of the turn's end. */
  onAttempt?: (options: SendOptions) => void
}

/**
 * Bounded memo for the *system-prompt* PII scan. The `appendSystemPrompt`
 * build-options injects (character prompt + twin/memory/skills/capability
 * sections) is large and largely stable across a conversation's turns, so the
 * same string is otherwise rescanned (≈12 regex sweeps) every turn. Caching the
 * boolean by exact content skips the sweep on a repeat.
 *
 * This does NOT weaken the gate: `hasNoLeakingPii` is a pure, stateless function
 * of its text (redact.ts:388), so a cached `true` is permanently valid for that
 * exact string. A never-seen OR PII-leaking prompt is a cache miss that runs the
 * real scan and still throws. The inbound user prompt (line ~78) is intentionally
 * NOT cached — it changes every turn, so a cache would only add overhead.
 */
const SYSTEM_PROMPT_PII_CACHE_CAP = 64
const systemPromptPiiCache = new Map<string, boolean>()

export function hasNoLeakingPiiCached(text: string): boolean {
  const hit = systemPromptPiiCache.get(text)
  if (hit !== undefined) {
    // Refresh LRU recency (delete + re-set moves the key to the newest slot).
    systemPromptPiiCache.delete(text)
    systemPromptPiiCache.set(text, hit)
    return hit
  }
  const result = hasNoLeakingPii(text)
  if (systemPromptPiiCache.size >= SYSTEM_PROMPT_PII_CACHE_CAP) {
    const oldest = systemPromptPiiCache.keys().next().value
    if (oldest !== undefined) systemPromptPiiCache.delete(oldest)
  }
  systemPromptPiiCache.set(text, result)
  return result
}

/** Test-only — clear the system-prompt PII memo between cases. */
export function _resetSystemPromptPiiCacheForTest(): void {
  systemPromptPiiCache.clear()
}

export class PiiGateBlocked extends Error {
  constructor(
    readonly source: "prompt" | "appendSystemPrompt",
    readonly adapterId: string,
    readonly conversationKey: string
  ) {
    super(`PII gate blocked auto-mode send (${source}) on ${adapterId}/${conversationKey}`)
    this.name = "PiiGateBlocked"
  }
}

export class GroundingGateBlocked extends Error {
  readonly code = "grounding_below_threshold"

  constructor(
    readonly adapterId: string,
    readonly conversationKey: string,
    readonly supportRatio: number
  ) {
    super(`Grounding gate blocked auto-mode reply on ${adapterId}/${conversationKey}`)
    this.name = "GroundingGateBlocked"
  }
}

interface ConnectorWritableRoot {
  logicalRootId: string
  role: "primary" | "additional"
  sourceRoot: string
}

interface ConnectorWorkspaceTurn {
  lease: WorkspaceBundleTurnLease
  options: SendOptions
}

let connectorTurnSequence = 0

function compareRootPaths(left: string, right: string): number {
  return right.length - left.length || (left < right ? -1 : left > right ? 1 : 0)
}

function connectorWritableRoots(options: SendOptions | undefined): ConnectorWritableRoot[] {
  const cwd = options?.cwd?.trim()
  const unique = new Set<string>()
  if (cwd) unique.add(cwd)
  for (const value of options?.additionalDirectories ?? []) {
    const path = value.trim()
    if (path) unique.add(path)
  }
  if (unique.size === 0) return []

  const sorted = [...unique].sort(compareRootPaths)
  const primaryPath = cwd ?? sorted[0]
  const ordered = [primaryPath, ...sorted.filter((path) => path !== primaryPath)]
  return ordered.map((sourceRoot, index) => ({
    logicalRootId: `connector-root-${index}`,
    role: index === 0 ? "primary" : "additional",
    sourceRoot,
  }))
}

function connectorBoundaryId(prefix: string, value: string): string {
  return `${prefix}${value.replace(/[^a-zA-Z0-9_.:-]/g, "_")}`.slice(0, 128)
}

async function openConnectorWorkspaceTurn(
  sessionId: string,
  options: SendOptions | undefined,
  opts: SafeSendPromptOptions
): Promise<ConnectorWorkspaceTurn | null> {
  // An IM room member runs under a sub-session of the room (ADR-0177 batch
  // 4); its workspace is the room's, so the room's scratch bundle and owner
  // apply to every member.
  const ownerSessionId = decodeSubSession(sessionId)?.teamSessionId ?? sessionId
  const session = isHeadlessHost() ? await getSession(ownerSessionId) : undefined
  const scratch = session && isSessionScratchWorkspace(session)
  const knownBundleId = scratch ? session.executionContext?.execution?.bundleId : undefined
  if (scratch && !knownBundleId) {
    throw new Error("Connector scratch workspace has no persisted bundle")
  }
  // Revalidate the canonical owner through the service, without acquiring a
  // second bundle around its alias. This must precede the sandbox early exit.
  const scratchBundle = scratch
    ? await ensureSessionScratchWorkspaceBundle(ownerSessionId, knownBundleId)
    : undefined
  const scratchPrimary = scratchBundle
    ? validateSessionScratchBundle(ownerSessionId, scratchBundle, knownBundleId)
    : undefined
  const roots = scratchPrimary
    ? [
        {
          logicalRootId: "primary",
          role: "primary" as const,
          sourceRoot: options?.cwd ?? scratchPrimary.aliasPath,
        },
      ]
    : connectorWritableRoots(options)
  if (roots.length === 0) return null

  // Same provisioning a chat turn in this workspace would get. An IM-driven
  // turn runs the same agent against the same repository; the only difference
  // is who asked.
  // Each repository brings its own declaration (ADR-0147, 2026-11-08
  // amendment), so the other roots are provisioned from their own files.
  const primarySource = roots.find((root) => root.role === "primary")?.sourceRoot
  const bundleProvisioning: BundleProvisioning = scratch
    ? {}
    : await bundleProvisioningForPath(primarySource ?? roots[0]?.sourceRoot).catch(() => ({}))
  const provisionedRoots = scratch
    ? roots
    : await withRootProvisioning(
        roots,
        (sourceRoot) => provisioningForWorkspaceRoot(sourceRoot),
        bundleProvisioning.provisioningSource
      )
  const acquire: AcquireWorkspaceBundle = {
    ownerType: "session",
    ownerRef: ownerSessionId,
    environmentKind: "managed",
    base: { kind: "remoteDefault" },
    roots: provisionedRoots,
    ...bundleProvisioning,
  }
  // The turn's own stop cancels the checkout, which the host keys by its
  // owner. A room member's owner is the room, so its signal would also cancel
  // a sibling member's checkout in flight under the same key; those stay
  // bounded by the host's acquisition deadline instead.
  const acquireOptions: [] | [{ signal: AbortSignal }] =
    opts.signal && ownerSessionId === sessionId ? [{ signal: opts.signal }] : []
  const bundle = scratchBundle ?? (await acquireWorkspaceBundle(acquire, ...acquireOptions))
  const turnId =
    options?.turnId?.trim() || `connector-${Date.now()}-${(connectorTurnSequence += 1)}`
  const taskId = connectorBoundaryId("task:connector:", ownerSessionId)
  const runId = connectorBoundaryId("run:connector:", `${ownerSessionId}:${turnId}`)
  const primaryRoot = roots[0]
  const run: BeginTaskWorkspaceTurn & { executorStopRequired?: boolean } = {
    executorStopRequired: true,
    taskId,
    sessionId: ownerSessionId,
    runId,
    executionRunId: runId,
    turnId,
    attemptId: "a1",
    surface: "connector",
    agentId: opts.adapterId,
    agentKind: "connector",
    workspaceRoot: primaryRoot.sourceRoot,
  }
  const lease = await openWorkspaceBundleTurnLease(bundle, primaryRoot.logicalRootId, run)
  if (!lease) {
    // AGT10: when a sandbox runtime is already bound and Bundle Turn is
    // unavailable on this host, stand down gracefully instead of failing the
    // turn; when Bundle Turn IS available, acquire it and rebind below.
    if (options?.sandboxRuntimeRef && !scratch) return null
    throw new Error("Connector workspace Bundle Turn is unavailable")
  }
  const aliases = [lease.primaryAlias, ...lease.additionalAliases]
  if (aliases.length !== roots.length) {
    await lease.abort().catch(() => undefined)
    throw new Error("Connector workspace Bundle Turn returned an incomplete root alias mapping")
  }
  const aliasesBySource = new Map(
    roots.map((root, index) => [root.sourceRoot, aliases[index]] as const)
  )

  const nextOptions: SendOptions = {
    ...options,
    cwd: lease.primaryAlias,
    additionalDirectories: lease.additionalAliases,
    ...(options?.confinement
      ? {
          confinement: {
            ...options.confinement,
            roots: remapExactRoots(options.confinement.roots, aliasesBySource),
          },
        }
      : {}),
    ...(options?.trustedWorkspaceRoots
      ? {
          trustedWorkspaceRoots: remapExactRoots(options.trustedWorkspaceRoots, aliasesBySource),
        }
      : {}),
    taskWorkspace: {
      taskId,
      runId: lease.run.runId,
      workspaceRoot: primaryRoot.sourceRoot,
      agentId: opts.adapterId,
      agentKind: "connector",
    },
  }
  try {
    // AGT10: always rebind `sandboxRuntimeRef` onto the acquired worktree
    // alias so sandboxed Connector/IM sessions get BOTH worktree isolation and
    // aligned sandbox roots.
    return {
      lease,
      options:
        scratch || nextOptions.sandboxRuntimeRef
          ? await rebindSendOptionsWorkspace(nextOptions)
          : nextOptions,
    }
  } catch (error) {
    await lease.abort().catch(() => undefined)
    throw error
  }
}

/** What a routing fallback follows: the user's settings, and whose account choices. */
async function routingContextOf(sessionId: string, character: Character | undefined) {
  const ownerSessionId = decodeSubSession(sessionId)?.teamSessionId ?? sessionId
  const [settings, session] = await Promise.all([getSettings(), getSession(ownerSessionId)])
  return {
    settings,
    session,
    character:
      character ??
      (session?.characterId ? await resolveCharacterById(session.characterId) : undefined),
  }
}

/**
 * Drive a Claude turn for the connector auto-mode loop, gating on the
 * PII red-line first.
 *
 * Throws `PiiGateBlocked` when the prompt OR the appendSystemPrompt
 * carries leakable PII; the audit row is written before the throw so
 * the caller can simply propagate.
 *
 * Throws `RunAndCaptureError` on the same conditions as the underlying
 * `runAndCaptureAssistantReply` — the wrapper is transparent past the
 * PII gate.
 */
export async function safeSendPrompt(
  sessionId: string,
  prompt: SendContent,
  options: SendOptions | undefined,
  opts: SafeSendPromptOptions
): Promise<RunAndCaptureResult> {
  // ── 1. Walk prompt content for PII ─────────────────────────────────
  if (!isPiiSafeSendContent(prompt)) {
    await appendAudit({
      adapterId: opts.adapterId,
      kind: "adapter.error",
      at: Date.now(),
      conversationKey: opts.conversationKey,
      reason: "pii_blocked",
      message: "auto-mode prompt rejected by PII gate before sendPrompt",
    })
    throw new PiiGateBlocked("prompt", opts.adapterId, opts.conversationKey)
  }

  // ── 2. Walk the model-side system-prompt tail (build-options may
  //     inject capability context, twin runtime hints, etc.). We don't
  //     redact — we abort, because the auto-mode loop has no human to
  //     decide what to redact.
  if (options?.appendSystemPrompt && !hasNoLeakingPiiCached(options.appendSystemPrompt)) {
    await appendAudit({
      adapterId: opts.adapterId,
      kind: "adapter.error",
      at: Date.now(),
      conversationKey: opts.conversationKey,
      reason: "pii_blocked",
      message: "auto-mode appendSystemPrompt rejected by PII gate",
    })
    throw new PiiGateBlocked("appendSystemPrompt", opts.adapterId, opts.conversationKey)
  }

  const workspaceTurn = await openConnectorWorkspaceTurn(sessionId, options, opts)
  const sendOptions = workspaceTurn?.options ?? options

  const books = Boolean(opts.adapterId && opts.conversationKey)
  const turnOptions: SendOptions & { turnId: string } = {
    ...sendOptions,
    turnId: sendOptions?.turnId ?? crypto.randomUUID(),
  }
  const scopeRunId = opts.executionRunId ?? workspaceTurn?.lease.run.runId ?? turnOptions.turnId

  // Stage persisted inbound file originals into the turn's final working
  // directory (after workspace bundle alias resolution) before starting the
  // agent, and prepend the verified relative paths to the prompt.
  let effectivePrompt: SendContent = prompt
  if (opts.inboundFileInputs && opts.inboundFileInputs.length > 0) {
    try {
      const staged = await stageConnectorInboundFiles({
        runId: scopeRunId,
        root: sendOptions?.cwd,
        inputs: opts.inboundFileInputs,
        prompt,
        signal: opts.signal,
      })
      effectivePrompt = staged.prompt
    } catch (stageError) {
      if (workspaceTurn) await workspaceTurn.lease.abort().catch(() => undefined)
      throw stageError
    }
  }

  // Open a turn-scoped deliverable collector bound to the real `cwd` so
  // `deliver_file` freezes immutable snapshots BEFORE `workspaceTurn.lease.settle`.
  const deliverableScope = openDeliverableTurnScope({
    sessionId,
    executionRunId: scopeRunId,
    cwd: sendOptions?.cwd,
    originConversationKey: opts.conversationKey,
  })

  // ── 3. Delegate to the existing capture wrapper ────────────────────
  // Forward the FULL capture surface, not just signal/timeout/onPartial:
  // the primary inbound ai-run wires `onPermissionRequest` (IM tool-approval
  // HITL) and `onEvent` (live-activity card). Dropping them here would
  // silently disable both when the inbound turn is routed through this gate.
  //
  // This call books the turn's usage itself, naming the provider, model and
  // workspace. The desktop chat runtime books every `result` it sees as a
  // `chat` row naming none of them, so the turn is claimed and counts once
  //. Only a call that will book claims (an unnamed adapter writes no
  // row).
  if (books) claimTurnUsage(sessionId, turnOptions.turnId)
  const bookUsage = (served: SendOptions, usage: UsageInfo | undefined) => {
    if (!books || !usage) return
    swallowUsageWrite(
      (async () => {
        let projectId: string | undefined
        try {
          projectId = (await getSession(sessionId))?.projectId
        } catch {
          // Booked without a workspace rather than not at all.
        }
        return recordConnectorUsage({
          adapterId: opts.adapterId,
          conversationKey: opts.conversationKey,
          usage,
          ...(served.provider ? { providerId: served.provider } : {}),
          ...(served.model ? { model: served.model } : {}),
          ...(projectId ? { projectId } : {}),
          costAuthority: turnCostAuthority(served),
        })
      })()
    )
  }
  const carriesMedia =
    Array.isArray(effectivePrompt) && effectivePrompt.some((block) => block.type !== "text")
  const send = async (
    attempt: SendOptions,
    capture: RunAndCaptureOptions
  ): Promise<RunAndCaptureResult> => {
    // The conversation lets one provider see its raw media, by name.
    if (carriesMedia && attempt.provider !== turnOptions.provider) {
      throw new ProviderResolutionError({
        reason: `The media of this message may not be sent to ${attempt.provider}.`,
        code: "policy_blocked",
        providerId: attempt.provider,
      })
    }
    opts.onAttempt?.(attempt)
    const usageTracker = trackCaptureUsage()
    let reply: RunAndCaptureResult | undefined
    try {
      reply = await runAndCaptureAssistantReply(sessionId, effectivePrompt, attempt, {
        ...capture,
        onEvent: (event) => {
          usageTracker.observe(event)
          capture.onEvent?.(event)
        },
      })
      return reply
    } finally {
      // Also for an attempt that failed, timed out or was blocked: its calls were billed.
      bookUsage(attempt, usageTracker.resolve(reply?.usage))
    }
  }
  let confirmExecutorStop!: () => void
  const executorStop = new Promise<void>((resolve) => {
    confirmExecutorStop = resolve
  })
  let result: RunAndCaptureResult
  let settledSuccess = false
  try {
    const capture: RunAndCaptureOptions = {
      beforeSend: opts.beforeSend,
      signal: opts.signal,
      timeoutMs: opts.timeoutMs,
      idleTimeoutMs: opts.idleTimeoutMs,
      onPartial: opts.onPartial,
      onPermissionRequest: opts.onPermissionRequest,
      // Who answers those requests decides how outbound calls are planned
      // (ADR-0239), and a request parked for a person stops the clock.
      ...(opts.outboundPolicy ? { outboundPolicy: opts.outboundPolicy } : {}),
      ...(opts.pauseTimeoutWhileAwaitingPermission
        ? { pauseTimeoutWhileAwaitingPermission: true }
        : {}),
      // A person's own message keeps its sandbox start in their band (ADR-0269 §4).
      ...(opts.executionOrigin ? { executionOrigin: opts.executionOrigin } : {}),
      onEvent: opts.onEvent,
      onSdkSessionId: opts.onSdkSessionId,
      execution: {
        kind: "connector",
        label: `${opts.adapterId} · ${opts.conversationKey}`,
      },
    }
    if (turnOptions.routingPlan) {
      const { runRoutedCapture } = await import("@/lib/ai/routing/run-attempts")
      const routed = await runRoutedCapture({
        sessionId,
        options: turnOptions,
        surface: "connector",
        ...(await routingContextOf(sessionId, opts.character)),
        capture,
        send,
      })
      result = routed.result
    } else {
      result = await send(turnOptions, capture)
    }
    const registeredDeliverables = deliverableScope.deliverables()
    if (registeredDeliverables.length > 0) {
      result = { ...result, deliverables: registeredDeliverables }
    }
    deliverableScope.close()
    confirmExecutorStop()
    const grounding = groundSendOptionsAnswer(result.text, sendOptions, "external_send")
    if (grounding?.blocked) {
      await appendAudit({
        adapterId: opts.adapterId,
        kind: "adapter.error",
        at: Date.now(),
        conversationKey: opts.conversationKey,
        reason: "grounding_below_threshold",
        message: "auto-mode reply blocked before outbound delivery",
        fields: {
          supportedClaims: grounding.claims.length - grounding.unsupportedClaimIds.length,
          unsupportedClaims: grounding.unsupportedClaimIds.length,
        },
      })
      throw new GroundingGateBlocked(opts.adapterId, opts.conversationKey, grounding.supportRatio)
    }
    settledSuccess = true
    if (workspaceTurn) await workspaceTurn.lease.settle("ready", executorStop)
  } catch (error) {
    deliverableScope.close()
    // R2B-1: never re-settle an already-attempted post-success `settle("ready")`;
    // classify timeouts & aborts as "cancelled" (keeping stop unproven), and
    // confirm stop on deterministic non-timeout errors so roots are not tainted.
    if (workspaceTurn && !settledSuccess) {
      const isAbortOrTimeout =
        Boolean(opts.signal?.aborted) ||
        (error instanceof RunAndCaptureError &&
          (error.code === "aborted" || error.timedOut === true))
      const isDeterministicStop =
        !isAbortOrTimeout &&
        error instanceof RunAndCaptureError &&
        !error.timedOut &&
        error.code !== "aborted" &&
        error.code !== "control_lost"
      if (isDeterministicStop) confirmExecutorStop()
      await workspaceTurn.lease
        .settle(isAbortOrTimeout ? "cancelled" : "failed", executorStop)
        .catch(() => undefined)
    }
    throw error
  }
  return result
}

/**
 * Walk every text-bearing block of a `SendContent` value and return true
 * iff every one passes the PII gate. Image / file blocks are skipped —
 * the gate is about leakable text; binary attachments are out of scope
 * (the attachment pipeline encrypts them on disk via attachments.rs).
 *
 * Matches the actual `SendContent` union (`string | SendContentBlock[]`)
 * defined in `lib/claude/types.ts`. SendContentBlock is a discriminated
 * union with `type: "text" | "image" | …` — we only need the `"text"`
 * branch.
 */
export function isPiiSafeSendContent(content: SendContent): boolean {
  if (typeof content === "string") {
    return hasNoLeakingPii(content)
  }
  if (!Array.isArray(content)) return true
  for (const block of content) {
    if (block && typeof block === "object" && block.type === "text") {
      if (!hasNoLeakingPii(block.text)) return false
    }
  }
  return true
}

// Re-export the wrapped error for callers that want to discriminate.
export { RunAndCaptureError }
