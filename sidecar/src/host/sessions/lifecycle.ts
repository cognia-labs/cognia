/**
 * Host session lifecycle helpers: wrapped event emission, restart detection, send queuing,
 * live-loop turn routing, session restore, and teardown.
 */

import {
  runtimeFeaturePolicyKey,
  runtimeSurfaceDigest,
} from "@cognia/agent-contracts/session-operations"
import { hasNoLeakingPiiDeep } from "@cognia/redact"
import { createHash } from "node:crypto"
import { assertSafeModelHistory } from "@cognia/content-safety"
import type { SendOptions, Prompt } from "../../shared/wire/inbound.ts"
import type { HostSession, Emit, Frame, Log, TurnRef } from "./types.ts"
import { errorMessage } from "../../shared/errors.ts"
import { sendExpectsStructuredOutput } from "../../runtimes/claude-agent-sdk/sdk-options.ts"

// ---- Session lifecycle ----------------------------------------------------

/**
 * Wrap the dispatcher's emitter so session lifecycle events retire the entry
 * from `sessions` without each dispatcher having to know about the map. The
 * deletion policy is the crux of multi-turn context retention, so it lives in
 * one tested place. Exported for the co-located lifecycle test.
 *
 * Also stamps the parent-bound event with the id and attempt of the turn this
 * loop is serving (`turnRef`). The ref is per-LOOP and is only advanced by
 * `handleSend` for the session object that is still live, so a superseded loop's
 * late events keep carrying their OWN (old) turn id rather than being stamped
 * with the replacement's — which is the whole point: the renderer discards them.
 *
 * @param {(msg: any) => void} emitFn  forward an event to the parent (stdout)
 * @param {Map<string, any>} sessionsMap
 * @param {string} sessionId
 * @param {(() => any) | undefined} getOwner
 * @param {{ id?: string } | undefined} turnRef  mutable per-loop current turn id
 */
export function makeWrappedEmit(
  emitFn: Emit,
  sessionsMap: Map<string, HostSession>,
  sessionId: string,
  getOwner?: () => HostSession | null | undefined,
  turnRef?: TurnRef,
  transcriptInvalidationId?: string
) {
  // Retire the map entry only when it still points at THIS session. After a
  // close-and-restart (see `handleSend` / `restartReason`) the OLD loop can emit
  // a late `session_ended` / `session_closed` for the same id — without this
  // identity check it would evict the freshly-registered replacement and strand
  // the new turn. `getOwner` is wired by `startSession`; when absent (unit
  // tests) or not yet resolved we fall back to the plain id match.
  const ownsEntry = () => {
    if (!getOwner) return true
    const owner = getOwner()
    return owner == null || sessionsMap.get(sessionId!) === owner
  }
  return (msg: Frame) => {
    // `session_closed` is an INTERNAL lifecycle signal from a multi-turn
    // dispatcher (ai-sdk) — its persistent loop has genuinely ended (input
    // closed or fatal error). It never goes on the wire; it just retires the
    // session entry. Intercept before forwarding.
    if (msg && msg.type === "session_closed" && msg.sessionId === sessionId) {
      if (ownsEntry()) sessionsMap.delete(sessionId!)
      return
    }
    // Stamp the turn id this loop is currently serving. Only session-scoped
    // messages carry one — `ready` / `log` go out through the raw `emit`, never
    // this wrapper. A turn-less send (older parent) leaves the field absent, and
    // the renderer treats absence as "can't tell" and keeps the event.
    const turnId = turnRef?.id
    // The attempt of the turn being served. The owner's `sendOptions` belong to
    // the send that started the loop, so they answer only for a bare ref.
    const attemptId =
      msg.attemptId ??
      (turnRef?.identity
        ? turnRef.identity.attemptId
        : getOwner?.()?.sendOptions?.execution?.identity?.attemptId)
    emitFn({
      ...msg,
      ...(turnId ? { turnId } : {}),
      ...(attemptId ? { attemptId } : {}),
      ...(transcriptInvalidationId ? { transcriptInvalidationId } : {}),
    })
    if (msg && msg.type === "session_ended" && msg.sessionId === sessionId) {
      if (ownsEntry()) {
        const owner = sessionsMap.get(sessionId!)
        if (owner) owner.turnPending = false
      }
      // A multi-turn dispatcher (ai-sdk) keeps ONE live loop across turns and
      // accumulates conversation context in-process. A per-turn `session_ended`
      // must NOT tear it down — doing so dropped history every turn for every
      // non-Anthropic provider (and orphaned the loop). Such sessions are
      // removed only on `session_closed` (above) or an explicit `handleClose`.
      // Single-turn dispatchers (Anthropic, which rebuilds context via SDK
      // `resume`) are still cleaned up on `session_ended`.
      if (ownsEntry() && !sessionsMap.get(sessionId!)?.multiTurn) {
        sessionsMap.delete(sessionId!)
      }
    }
  }
}

/** The per-turn identity a send carries, as the loop's `turnRef` holds it. */
export function turnRefOf(options: SendOptions | undefined): TurnRef {
  const identity = options?.execution?.identity
  return {
    id: options?.turnId,
    identity: {
      runId: identity?.runId,
      attemptId: identity?.attemptId,
      parentRunId: identity?.parentRunId,
    },
  }
}

/**
 * Build the `createEnvelopeEmitter` arguments for a send, or `null` when this
 * session carries no frozen execution spec.
 *
 * Split out of {@link startSession} so the mapping from send options to emitter
 * configuration is reachable by a test. It is pure, and every field it derives
 * is a defaulting decision that used to be invisible.
 *
 * The run and attempt here are the first send's; with a `turnRef` from
 * {@link turnRefOf} the emitter reads each later turn's from the ref.
 *
 * @param {{ sessionId: string, sendOptions: any, turnRef: TurnRef, emit: (msg: any) => void }} args
 */
export function envelopeEmitterParams({
  sessionId,
  sendOptions,
  turnRef,
  emit,
}: {
  sessionId: string
  sendOptions?: SendOptions
  turnRef: TurnRef
  emit: Emit
}) {
  const execution = sendOptions?.execution
  if (!execution) return null
  return {
    sessionId,
    runId: execution.identity?.runId || sessionId,
    attemptId: execution.identity?.attemptId ?? "a1",
    parentRunId: execution.identity?.parentRunId,
    hostRef: execution.hostRef ?? "desktop-sidecar",
    runtime: execution.runtimeAdapter,
    turnRef,
    // Read once per loop, unlike `turnRef` which `handleSend` advances: only
    // the Claude rail supports `outputFormat`, and that rail restarts the
    // session on every send (`session_ended` evicts a non-multiTurn session),
    // so this emitter never outlives the options it was built from. A
    // multi-turn rail that later gains structured output would need a ref.
    expectStructuredOutput: sendExpectsStructuredOutput(sendOptions),
    emit,
  }
}

// ---- Inbound command handling --------------------------------------------

/**
 * Decide whether an already-registered session must be torn down and restarted
 * for an incoming `send`, instead of pushing the prompt into the live session.
 * Returns a short reason string (for the log line) or `null` to keep the
 * session and `pushUserMessage`. Exported for the co-located unit test.
 *
 * The crux is symmetry across both dispatch paths — a `send` arriving for a
 * session whose previous turn never cleanly ended (typically a timeout whose
 * best-effort interrupt couldn't break a wedged provider stream) must NOT push
 * the prompt into a stuck session: on the ai-sdk path it would queue behind the
 * dead turn; on the Anthropic path it would push into a query the SDK has
 * already abandoned. Either way the recovery prompt ("continue") would hang and
 * the renderer would just time out again, forever.
 *
 * @param {{ q?: { active?: unknown }, multiTurn?: unknown, sendOptions?: { cwd?: string, provider?: string } }} existing
 * @param {{ cwd?: string, provider?: string } | undefined} options
 * @returns {string | null}
 */
export function restartReason(existing: HostSession, options?: SendOptions) {
  if (
    (options?.personalEgressFenced === true) !==
    (existing.sendOptions?.personalEgressFenced === true)
  )
    return "personal egress fence changed"
  // A runtime builds its worker admission once, from its first send (ADR-0244
  // WP2b). A fenced send must never be pushed into a runtime built without it.
  if (
    (options?.workerToolAdmission === true) !==
      (existing.sendOptions?.workerToolAdmission === true) ||
    options?.workerToolAdmissionSessionId !== existing.sendOptions?.workerToolAdmissionSessionId
  )
    return "worker tool admission changed"
  if (Array.isArray(options?.initialConversation)) return "transcript restored"
  if (
    options?.personalVisibilityHasWithheld === true &&
    options.personalVisibilityDigest !== existing.sendOptions?.personalVisibilityDigest
  )
    return "personal history visibility changed"
  if (
    typeof options?.transcriptInvalidationId === "string" &&
    options.transcriptInvalidationId !== existing.sendOptions?.transcriptInvalidationId
  ) {
    return "transcript changed"
  }
  if (
    options &&
    runtimeFeaturePolicyKey(options) !== runtimeFeaturePolicyKey(existing.sendOptions ?? {})
  )
    return "runtime feature policy changed"
  // A single-turn `@agent` target applies a prompt/tool/model overlay in the
  // ai-sdk runtime loop; changing or clearing `options.agent` on a subsequent
  // turn must respawn rather than keep the previous turn's agent identity.
  if (options && (options.agent ?? undefined) !== (existing.sendOptions?.agent ?? undefined)) {
    return "target agent changed"
  }
  // A live loop keeps the tool surface its first send registered (ADR-0117).
  // A turn resolved to another presentation — the user switched modes, or the
  // Host can no longer sandbox Code — must not keep a `run_code` its
  // composition no longer offers, nor miss one it now does (CM-04).
  if (
    options?.execution !== undefined &&
    presentationOf(options) !== presentationOf(existing.sendOptions ?? {})
  )
    return "tool presentation changed"
  // Working directory changed — the SDK must respawn to pick up the new cwd.
  if (options?.cwd !== undefined && options.cwd !== existing.sendOptions?.cwd) {
    return "cwd changed"
  }
  // Provider changed — the live session is on the WRONG dispatch path
  // (Anthropic single-turn `query()` vs the ai-sdk multi-turn loop), so its `q`
  // can't serve the new provider and an in-place `setModel` doesn't apply.
  // Respawn so the next turn re-dispatches on the new provider's runner. A
  // same-provider MODEL change is NOT a restart trigger — that's handled live
  // via `setModel` (Anthropic `Query.setModel` / the ai-sdk `q.setModel`),
  // which preserves the conversation. Default the provider on both sides so the
  // implicit "anthropic" never reads as a change. `options.provider` is only set
  // on a real `send` (the model picker also closes explicitly on a provider
  // switch); when absent we keep the session.
  if (
    options?.provider !== undefined &&
    (options.provider ?? "anthropic") !== (existing.sendOptions?.provider ?? "anthropic")
  ) {
    return "provider changed"
  }
  // Structural surface drift on a retained multi-turn loop (system prompt,
  // stable append head, plugin/MCP/builtin tool catalogs, allow/deny lists,
  // permission ruleset, etc.) requires a clean restart so the loop rebuilds its
  // static prefix and `toolsCache`. Volatile `dynamicSystemPrompt` and
  // `dynamicTurnContext` are excluded from the digest and delivered per turn.
  // Credentials changed or removed: a retained multi-turn loop captures
  // `sendOptions.providerCredentials` at startup. Compare a value-free SHA-256
  // digest of the credential material so rotating an API key, switching an
  // account, changing auth headers/endpoint, or deleting a sealed key forces a
  // clean respawn instead of silently sending a new turn with stale credentials.
  if (
    existing.multiTurn === true &&
    providerCredentialsDigest(options) !== providerCredentialsDigest(existing.sendOptions)
  ) {
    return "provider credentials changed"
  }
  if (
    options &&
    existing.multiTurn === true &&
    runtimeSurfaceDigest(options) !== runtimeSurfaceDigest(existing.sendOptions)
  ) {
    return "runtime surface changed"
  }
  // ai-sdk (multi-turn) exposes a live `active` getter on its `q`: when true a
  // turn is genuinely in flight (e.g. a timeout's interrupt could not stop a
  // wedged stream before the renderer reused the session).
  if (existing.turnPending || (typeof existing.q?.active === "boolean" && existing.q.active)) {
    return "turn still active"
  }
  // Single-turn (Anthropic) sessions are retired from the map on EVERY
  // `session_ended` (resume rebuilds context next turn). So finding one still
  // registered here means its previous turn never ended — a stuck turn left
  // behind by a timeout. The Anthropic SDK exposes no `active` flag, so its
  // mere lingering presence is the signal. Restart rather than push into it.
  if (existing.multiTurn !== true) {
    return "stale single-turn session"
  }
  return null
}

/** Whether a turn of `session` is under way. A single-turn runtime is one. */
export function isTurnRunning(session: HostSession): boolean {
  return session.multiTurn !== true || session.turnPending === true || session.q?.active === true
}

/**
 * Value-free digest of the turn's provider credential tuple. Returns
 * `"none"` when no credentials were supplied so dropping credentials (e.g.
 * after key deletion or revocation) is distinguishable from retaining them.
 */
export function providerCredentialsDigest(options: SendOptions | undefined): string {
  const creds = options?.providerCredentials
  if (!creds) return "none"
  const headers = creds.headers
    ? Object.entries(creds.headers).sort(([a], [b]) => a.localeCompare(b))
    : undefined
  const canonical = JSON.stringify({
    apiKey: creds.apiKey ?? null,
    baseURL: creds.baseURL ?? null,
    protocol: creds.protocol ?? null,
    apiFlavor: creds.apiFlavor ?? null,
    headers: headers ?? null,
    bedrockAuthMode: creds.bedrockAuthMode ?? null,
    region: creds.region ?? null,
    accessKeyId: creds.accessKeyId ?? null,
    secretAccessKey: creds.secretAccessKey ?? null,
    sessionToken: creds.sessionToken ?? null,
    profile: creds.profile ?? null,
    roleArn: creds.roleArn ?? null,
    roleSessionName: creds.roleSessionName ?? null,
  })
  return createHash("sha256").update(canonical).digest("hex")
}

/** The turn's tool presentation; an absent composition is `native`. */
function presentationOf(options: SendOptions): string {
  const presentation = options.execution?.composition?.toolPresentation
  return presentation === "code" || presentation === "both" ? presentation : "native"
}

/** Serialize admission only; a model's streaming response never holds this queue. */
export function createSessionSendQueue() {
  const pending = new Map<string, Promise<void>>()
  return (sessionId: string, prepare: () => Promise<void>): Promise<void> => {
    const previous = pending.get(sessionId)
    const next = previous ? previous.then(prepare) : prepare()
    const settled = next.then(
      () => {},
      () => {}
    )
    pending.set(sessionId, settled)
    void settled.then(() => {
      if (pending.get(sessionId) === settled) pending.delete(sessionId)
    })
    return next
  }
}

/**
 * Hand a prompt to a session's LIVE loop, carrying this send's per-turn
 * identity across.
 *
 * A running loop was configured by the send that started it and ignores later
 * options wholesale, so anything that is per-TURN rather than per-session has
 * to be handed over explicitly here: the turn id and run/attempt its events
 * and envelopes are stamped with, the trace context and run/turn/attempt identity its model calls are traced
 * under, and the Router + Fusion ledger stamp (ADR-0188) — whose ABSENCE matters just
 * as much, since a switched-off surface must leave the next turn unledgered —
 * together with the paired device's execution context of this send, so the
 * turn's reservations are answerable by the device that sent it and, for a
 * turn the host sent itself, by no device at all.
 * Exported for the same reason `routeSteer` and `routeClose` are: the read
 * loop's session map is module-private.
 *
 * @param {{ turnRef?: { id?: string }, setNextTurnLedger?: (ledger: unknown, remoteExecutionContext?: unknown) => void, pushUserMessage: (prompt: unknown) => void }} existing
 * @param {{ turnId?: string, ledger?: unknown } | undefined} options
 * @param {string | unknown[]} prompt
 */
export async function routeSendIntoLiveLoop(
  existing: HostSession,
  options: SendOptions | undefined,
  prompt: Prompt,
  isCurrent: () => boolean = () => true
) {
  const current = () => isCurrent() && existing.q?.closed !== true
  if (!current()) return false
  // Auto and routing fallback can pick a different model without a picker
  // control. Apply that send's choice to the retained runtime before it reads
  // the prompt, and leave the turn untouched if the runtime refuses it.
  if (options?.model && options.model !== existing.sendOptions?.model) {
    if (!existing.q?.setModel) throw new Error("live model switch is unavailable")
    try {
      await existing.q.setModel(options.model)
    } catch (error) {
      if (!current()) return false
      throw error
    }
    if (!current()) return false
    existing.sendOptions ??= {}
    existing.sendOptions.model = options.model
  }
  if (typeof options?.personalVisibilityDigest === "string") {
    existing.sendOptions ??= {}
    existing.sendOptions.personalVisibilityDigest = options.personalVisibilityDigest
    existing.sendOptions.personalVisibilityHasWithheld =
      options.personalVisibilityHasWithheld === true
  }
  // Only reached for a session we're pushing into in place; a restarted one
  // got a fresh ref, and the loop it replaced keeps its own. The turn id AND
  // the send's run/attempt: events and envelopes of this turn carry them.
  if (existing.turnRef) {
    const next = turnRefOf(options)
    existing.turnRef.id = next.id
    existing.turnRef.identity = next.identity
  }
  if (options?.permissionMode !== undefined && existing.sendOptions) {
    existing.sendOptions.permissionMode = options.permissionMode
  }
  // Provenance is per turn: the loop reads it from these options for every
  // message it is handed, so an automated follow-up into a loop a person
  // started must not inherit the person's origin, nor the reverse.
  if (existing.sendOptions) {
    const target = existing.sendOptions
    if (options?.messageOrigin) target.messageOrigin = options.messageOrigin
    else delete target.messageOrigin
    if (options?.isSynthetic === true) target.isSynthetic = true
    else delete target.isSynthetic
    if (options?.clientComposed === true) target.clientComposed = true
    else delete target.clientComposed
  }
  // The send's own trace context and execution identity: without it the
  // loop's model calls kept the first send's traceparent, run, turn and
  // attempt, and every later turn was traced as part of the first.
  existing.setNextTurnTelemetry?.(options)
  existing.setNextTurnDynamicContext?.(options)
  existing.setNextTurnLedger?.(options?.ledger, options?.remoteExecutionContext)
  existing.setNextTurnVerificationBudget?.(options?.verificationBudget)
  existing.setNextTurnSemanticInterceptors?.(options?.semanticInterceptors, options?.approvalTtlMs)
  existing.turnPending = true
  existing.pushUserMessage!(prompt)
  return true
}

// Undo a compaction: restore the pre-compaction message snapshot into the live
// AI-SDK session. Only the generic path exposes `restoreConversation`; the
// Anthropic session self-manages context and has no such hook (no-op there).
// Unknown / already-closed sessions are a no-op — restore must never fault.
// Pure routing extracted for testability; `handleRestore` binds the module map.
export function routeRestore(
  sessionsMap: Map<string, HostSession>,
  msg: { sessionId?: string; messages?: unknown },
  logFn: Log = () => {}
) {
  const { sessionId, messages } = msg
  const s = sessionsMap.get(sessionId!)
  if (!s) {
    logFn("warn", `restore: no session ${sessionId}`)
    return false
  }
  if (typeof s.restoreConversation !== "function") return false
  try {
    if (!hasNoLeakingPiiDeep(messages)) throw new Error("restore rejected by the PII gate")
    if (s.sendOptions?.contentSafety?.injectionProtection === true) {
      if (!Array.isArray(messages)) throw new Error("invalid_restore_messages")
      assertSafeModelHistory(messages)
    }
    return s.restoreConversation(messages) !== false
  } catch (err) {
    logFn("error", `restore failed: ${errorMessage(err)}`)
    return false
  }
}

/** Close a live session's input stream and underlying query handle, returning false if not found. */
export function routeClose(
  sessionsMap: Map<string, HostSession>,
  msg: { sessionId?: string; type?: string },
  logFn: Log = () => {}
) {
  const { sessionId } = msg
  const s = sessionsMap.get(sessionId!)
  if (!s) return false
  try {
    s.closeInput?.()
    if (typeof s.q?.close === "function") s.q.close()
  } catch (err) {
    logFn("error", `close failed: ${errorMessage(err)}`)
  }
  // Settle any pending tool/approval round-trips so a renderer that never
  // answers can't keep promises (and the agent loop) alive past teardown. The
  // ai-sdk session has no `drainPending` (its `closeInput` aborts the in-flight
  // request); the Anthropic session drains here.
  try {
    s.drainPending?.("session closed")
  } catch (err) {
    logFn("error", `drainPending (close) failed: ${errorMessage(err)}`)
  }
  sessionsMap.delete(sessionId!)
  return true
}
