import type { FeatureCallMessage } from "./feature-call/index.ts"
import type { SendOptions, Prompt } from "../shared/wire/inbound.ts"
import type { Emit, HostSession, Outcome } from "./sessions/types.ts"
import type { HostMessage } from "./wire.ts"
import type { SmokeState } from "./smoke.ts"
import { parseHostMessage } from "./wire.ts"
import { errorMessage } from "../shared/errors.ts"
import {
  makeWrappedEmit,
  envelopeEmitterParams,
  turnRefOf,
  restartReason,
  createSessionSendQueue,
  isTurnRunning,
  routeSendIntoLiveLoop,
  routeRestore,
  routeClose,
} from "./sessions/lifecycle.ts"
import {
  assertProviderVisibleContentSafety,
  providerVisibleSendPayloadIsSafe,
  retainedRuntimeSendIsSafe,
} from "./commands/send.ts"
import { assertSafeModelInput } from "@cognia/content-safety"
import { hasNoLeakingPiiDeep } from "@cognia/redact"
import {
  routeSetMode,
  runControlWithTimeout,
  routeSteer,
  controlPreflight,
  guardedControlParams,
  runtimeStatus,
  routeReloadExtensions,
  extensionControlPreflight,
} from "./control/handle.ts"
import { buildPermissionResult, routeCallReserveDecision } from "./commands/responses.ts"
import { dropDuplicateCommand } from "./commands/ledger.ts"
import { blockUnsupportedCommand, routeCommand } from "./router.ts"
import {
  createRetirement,
  createUncaughtErrorGuard,
  installProcessShutdownGuards,
} from "./lifecycle.ts"
import {
  SMOKE_DEFAULT_TIMEOUT_MS,
  smokeCredentialGap,
  smokeSendOptions,
  smokeObserveFrame,
  smokeOutcome,
} from "./smoke.ts"
import readline from "node:readline"
import { readVersionInfo } from "./version-info.ts"
import { dispatch, validateRuntimeFeatures } from "../runtimes/index.ts"
import { capabilityError } from "../runtimes/registry.ts"
import { createEnvelopeEmitter } from "./events/envelope.ts"
import { enginesFromEnv, loadEngines, loadedEngine } from "../runtimes/engines.ts"
import { buildSessionApiResponse } from "../shared/wire/session-api.ts"
import {
  checkpointLocation,
  recoverCheckpoint,
} from "../runtimes/claude-agent-sdk/checkpoint-recovery.ts"
import { randomUUID } from "node:crypto"
import { resetWarmPool } from "../runtimes/claude-agent-sdk/warm-pool.ts"
import { controlArgs, buildControlResponse } from "./control/control.ts"
import { createFeatureCallHandler } from "./feature-call/index.ts"
import { createHostRpc } from "../platform/host-rpc.ts"
import { pendingTelemetryConfig, setTelemetryDiagnostics } from "../platform/telemetry/index.ts"
export {
  makeWrappedEmit,
  envelopeEmitterParams,
  restartReason,
  routeSendIntoLiveLoop,
  routeRestore,
  routeClose,
} from "./sessions/lifecycle.ts"
export { providerVisibleSendPayloadIsSafe } from "./commands/send.ts"
export {
  routeSetMode,
  CONTROL_TIMEOUT_MS,
  runControlWithTimeout,
  routeSteer,
  controlPreflight,
  guardedControlParams,
} from "./control/handle.ts"
export {
  buildPermissionResult,
  persistableSuggestions,
  routeCallReserveDecision,
} from "./commands/responses.ts"
export {
  RECENT_COMMAND_SESSIONS,
  RECENT_COMMAND_IDS_PER_SESSION,
  dropDuplicateCommand,
} from "./commands/ledger.ts"
export { blockUnsupportedCommand, routeCommand } from "./router.ts"
export {
  UNCAUGHT_ERROR_BUDGET,
  UNCAUGHT_ERROR_WINDOW_MS,
  createUncaughtErrorGuard,
} from "./lifecycle.ts"
export {
  SMOKE_CREDENTIAL_ENV,
  SMOKE_DEFAULT_TIMEOUT_MS,
  smokeCredentialGap,
  smokeObserveFrame,
  smokeOutcome,
} from "./smoke.ts"
/**
 * Load the execution engines this process serves (ADR-0217): every engine
 * unless `COGNIA_SIDECAR_ENGINES` names some. Must finish before the host
 * reads its first frame; dispatch to an engine not loaded fails closed.
 */
/**
 * How long a send waits for a telemetry config the host sent before it. The
 * host sends telemetry right after spawn, so the first turn usually arrives
 * while the SDK is still loading; without this wait that turn ran untraced.
 * Bounded: a slow exporter load delays a turn, never blocks it.
 */
export const TELEMETRY_ADMISSION_WAIT_MS = 3_000

/** How long a shutdown after an uncaught exception may take. */
const SHUTDOWN_LIMIT_MS = 10_000

/** Paired turns whose device ids are kept; far more than run at one time. */
const MAX_CLIENT_TURN_IDS = 512

export async function loadConfiguredEngines(
  env: Record<string, string | undefined> = process.env
): Promise<void> {
  // Async so a bad engine list rejects like a failed load, and the entry's
  // rejection handler reports both the same way.
  await loadEngines(enginesFromEnv(env))
}

export function createAgentHost({
  shutdownHostTelemetry = async () => {},
  telemetryAdmissionWaitMs = TELEMETRY_ADMISSION_WAIT_MS,
  output = process.stdout,
}: {
  shutdownHostTelemetry?: () => Promise<unknown>
  telemetryAdmissionWaitMs?: number
  output?: NodeJS.WritableStream
} = {}) {
  const VERBOSE = (() => {
    const raw = process.env.COGNIA_SIDECAR_VERBOSE
    return raw === "1" || raw === "true"
  })()

  function logv(message: string) {
    if (!VERBOSE) return
    process.stderr.write(`[sidecar:verbose] ${message}\n`)
  }

  const emitObservers = new Set<(payload: unknown) => void>()

  function emitForTests(payload: unknown) {
    emit(payload)
  }

  // SDK, permission callbacks and Host RPC replies share one ordered pipe.
  // Pause the pump on a full pipe and queue only concurrent callbacks until
  // the reader catches up.
  let draining: Promise<void> | undefined
  let stdoutClosed = false
  function reportWriteError(err: unknown) {
    process.stderr.write(`[sidecar] failed to emit: ${errorMessage(err)}\n`)
  }
  function writeLine(line: string) {
    if (stdoutClosed || !output.writable || output.write(line) || !output.writable) return
    return new Promise<void>((resolve, reject) => {
      function done(error?: Error) {
        output.off("drain", done)
        output.off("close", done)
        output.off("finish", done)
        output.off("error", done)
        if (error) reject(error)
        else resolve()
      }
      output.once("drain", done)
      output.once("close", done)
      output.once("finish", done)
      output.once("error", done)
    })
  }

  // A paired device's turn runs under the Host's id. Its frames also carry the
  // device's own id, whichever path below emits them (loop, refusal, approval).
  const clientTurnIds = new Map<string, string>()
  function rememberClientTurnId(options: HostMessage["options"]) {
    const { turnId, clientTurnId } = options ?? {}
    if (!turnId || !clientTurnId) return
    clientTurnIds.delete(turnId)
    clientTurnIds.set(turnId, clientTurnId)
    if (clientTurnIds.size > MAX_CLIENT_TURN_IDS) {
      clientTurnIds.delete(clientTurnIds.keys().next().value!)
    }
  }
  function withClientTurnId(payload: unknown): unknown {
    if (clientTurnIds.size === 0 || !payload || typeof payload !== "object") return payload
    const frame = payload as { turnId?: unknown; envelope?: { turnId?: unknown } }
    const turnId = frame.turnId ?? frame.envelope?.turnId
    const clientTurnId = typeof turnId === "string" ? clientTurnIds.get(turnId) : undefined
    return clientTurnId ? { ...payload, clientTurnId } : payload
  }

  function emit(frame: unknown) {
    const payload = withClientTurnId(frame)
    if (emitObservers.size > 0) {
      for (const observe of emitObservers) {
        try {
          observe(payload)
        } catch {
          // An observer must never break the wire.
        }
      }
    }
    try {
      const line = JSON.stringify(payload) + "\n"
      const next = draining ? draining.then(() => writeLine(line)) : writeLine(line)
      if (next) {
        const pending = next.catch(reportWriteError).finally(() => {
          if (draining === pending) draining = undefined
        })
        draining = pending
      }
    } catch (err) {
      reportWriteError(err)
    }
  }

  function log(level: "info" | "warn" | "error", message: string) {
    emit({ type: "log", level, message })
  }

  const hostRpc = createHostRpc({ emit })

  /** Wait (bounded) until every telemetry config received so far is applied. */
  async function awaitTelemetryConfig() {
    const pending = pendingTelemetryConfig()
    if (!pending) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const ready = await Promise.race([
      pending.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), telemetryAdmissionWaitMs)
      }),
    ])
    clearTimeout(timer)
    if (!ready) {
      log(
        "warn",
        `telemetry was still being configured after ${telemetryAdmissionWaitMs}ms; this turn starts without it`
      )
    }
  }

  /** Flush telemetry on the way out. Never rejects; an incomplete flush is logged. */
  async function finishTelemetry() {
    let outcome: unknown
    try {
      outcome = await shutdownHostTelemetry()
    } catch (error) {
      outcome = { ok: false, error: errorMessage(error) }
    }
    const result = outcome as { ok?: unknown; error?: unknown } | undefined
    if (result && result.ok === false) {
      log("warn", `telemetry final flush incomplete: ${String(result.error ?? "unknown")}`)
    }
  }

  const featureCalls = createFeatureCallHandler({ emit, hostRpc })

  const sessions = new Map<string, HostSession>()
  const checkpoints = new Map<string, ReturnType<typeof checkpointLocation>>()
  const recovery = new Map<string, AbortController>()
  const closingSessions = new Set<Promise<void>>()
  let sessionCleanupFailed = false
  const commandLedger = new Map<string, Map<string, boolean>>()
  const prepareSessionSend = createSessionSendQueue()
  // A stop applies to sends already received, including those queued behind
  // another send or awaiting telemetry. A later send gets its own admission.
  const preparing = new Set<HostMessage>()
  // Conversations with a turn that has not settled. The settling comes after
  // the turn's end, once the runtime has put away what the turn had started.
  const unsettled = new Set<string>()
  function cancelPreparing(sessionId: string | undefined) {
    let cancelled = false
    for (const send of preparing) {
      if (send.sessionId === sessionId) {
        preparing.delete(send)
        cancelled = true
      }
    }
    return cancelled
  }

  function startSession(
    sessionId: string,
    firstPrompt: Prompt,
    sendOptions: SendOptions = {},
    eventStream?: "raw" | "canonical"
  ) {
    // Wired after `dispatch` returns so the wrapped emitter can verify it still
    // owns the map entry before retiring it (defends against a superseded old
    // loop evicting this replacement — see `makeWrappedEmit`).
    const ownerRef: { session: HostSession | null } = { session: null }
    // One ref per loop. `handleSend` advances it for later turns on THIS session;
    // a replacement loop gets its own, so this one keeps stamping its old id.
    const turnRef = turnRefOf(sendOptions)
    // ADR-0090: every session carries a frozen execution spec and ALSO emits
    // canonical `agent_event` envelopes alongside the raw wire messages.
    const emitterParams = envelopeEmitterParams({ sessionId, sendOptions, turnRef, emit })
    const baseEmit = emitterParams ? createEnvelopeEmitter({ ...emitterParams, eventStream }) : emit
    checkpoints.delete(sessionId)
    recovery.get(sessionId)?.abort()
    const wrappedEmit = makeWrappedEmit(
      (frame) => {
        if (
          frame.type === "sdk_session_id" &&
          typeof frame.sdkSessionId === "string" &&
          frame.runtimeAdapter === "claude-agent-sdk" &&
          sendOptions.claudeAgentSdk?.enableFileCheckpointing &&
          sessions.get(sessionId) === ownerRef.session
        ) {
          checkpoints.set(sessionId, checkpointLocation(frame.sdkSessionId, sendOptions))
        }
        if (frame.type === "turn_settled") unsettled.delete(sessionId)
        baseEmit(frame)
      },
      sessions,
      sessionId,
      () => ownerRef.session,
      turnRef,
      typeof sendOptions.transcriptInvalidationId === "string"
        ? sendOptions.transcriptInvalidationId
        : undefined
    )
    const dispatchParams = {
      sessionId,
      firstPrompt,
      sendOptions,
      emit: wrappedEmit,
      waitForOutput: () => draining,
      log,
      hostRpc,
    }
    const session: HostSession | null = dispatch(dispatchParams)
    if (!session) return null
    ownerRef.session = session
    session.turnRef = turnRef
    session.runtimeAdapterId = emitterParams?.runtime
    sessions.set(sessionId, session)
    unsettled.add(sessionId)
    return session
  }

  // `sendRefused` frames end a send this Host refused or failed before it
  // reached a live executor. The Rust supervisor releases that turn's
  // admission (wake hold, token, live id) only if no executor ever bound it.
  function handleSend(msg: HostMessage) {
    rememberClientTurnId(msg.options)
    if (!msg.sessionId) return handlePreparedSend(msg)
    const sessionId = msg.sessionId
    preparing.add(msg)
    return prepareSessionSend(sessionId, async () => {
      const owner = sessions.get(sessionId)
      try {
        await handlePreparedSend(msg)
      } catch (error) {
        // A close can replace the runtime during an awaited model switch.
        // Report this send's error without retiring the replacement by id.
        if (sessions.get(sessionId) === owner) handleClose({ sessionId })
        const reason = errorMessage(error)
        log("error", `send failed: ${reason}`)
        emit({
          type: "session_ended",
          sessionId,
          sendRefused: true,
          ...(msg.options?.turnId ? { turnId: msg.options.turnId } : {}),
          ...(msg.options?.transcriptInvalidationId
            ? { transcriptInvalidationId: msg.options.transcriptInvalidationId }
            : {}),
          error: `send failed: ${reason}`,
        })
      } finally {
        preparing.delete(msg)
      }
    })
  }

  async function handlePreparedSend(msg: HostMessage) {
    const { sessionId, prompt, options } = msg
    const eventStream =
      options?.execution?.runtimeAdapter === "claude-agent-sdk" &&
      (msg.eventStream === "raw" || msg.eventStream === "canonical")
        ? msg.eventStream
        : undefined
    if (!sessionId) {
      log("error", "send: sessionId required")
      return
    }
    const cancelled = () => {
      if (preparing.has(msg)) return false
      const params = envelopeEmitterParams({
        sessionId,
        sendOptions: options,
        turnRef: turnRefOf(options),
        emit,
      })
      const respond = params ? createEnvelopeEmitter({ ...params, eventStream }) : emit
      respond({
        type: "session_ended",
        sessionId,
        sendRefused: true,
        interrupted: true,
        turnId: options?.turnId,
        attemptId: options?.execution?.identity?.attemptId,
        transcriptInvalidationId: options?.transcriptInvalidationId,
      })
      return true
    }
    if (cancelled()) return
    if (typeof prompt !== "string" && !Array.isArray(prompt)) {
      log("error", "send: prompt must be string or content-block array")
      return
    }
    // This is the final shared boundary before provider execution. Renderer
    // callers already apply the same gate, but headless/ACP callers do not pass
    // through the renderer and must fail closed here as well.
    if (!providerVisibleSendPayloadIsSafe({ prompt, options })) {
      log("error", "send: provider-visible payload rejected by the PII gate")
      emit({
        type: "session_ended",
        sessionId,
        sendRefused: true,
        error: "provider-visible payload rejected by the PII gate",
        ...(options?.turnId ? { turnId: options.turnId } : {}),
        ...(options?.transcriptInvalidationId
          ? { transcriptInvalidationId: options.transcriptInvalidationId }
          : {}),
      })
      return
    }
    try {
      assertProviderVisibleContentSafety({ prompt, options })
      validateRuntimeFeatures({ sessionId: sessionId!, sendOptions: options ?? {}, emit })
    } catch (error) {
      emit({
        type: "session_ended",
        sessionId,
        sendRefused: true,
        error: errorMessage(error),
        ...(options?.turnId ? { turnId: options.turnId } : {}),
        ...(options?.transcriptInvalidationId
          ? { transcriptInvalidationId: options.transcriptInvalidationId }
          : {}),
      })
      return
    }
    await awaitTelemetryConfig()
    if (cancelled()) return
    const existing = sessions.get(sessionId!)
    if (!retainedRuntimeSendIsSafe(existing, options)) {
      emit({
        type: "session_ended",
        sessionId,
        sendRefused: true,
        errorCode: "RUNTIME_SESSION_NOT_RETAINED",
        error:
          "runtime_session_not_retained: retained context is unavailable; retry to restore conversation history.",
        ...(options?.turnId ? { turnId: options.turnId } : {}),
        ...(options?.transcriptInvalidationId
          ? { transcriptInvalidationId: options.transcriptInvalidationId }
          : {}),
      })
      return
    }
    if (existing) {
      // Defense-in-depth: close-and-restart any session that can't safely take a
      // new prompt in place (changed cwd, or a previous turn that never ended).
      const reason = restartReason(existing, options)
      if (reason) {
        log("warn", `send: restarting session ${sessionId} (${reason})`)
        handleClose({ sessionId })
        startSession(sessionId, prompt, options, eventStream)
        return
      }
      const admitted = await routeSendIntoLiveLoop(
        existing,
        options,
        prompt,
        () => preparing.has(msg) && sessions.get(sessionId) === existing
      )
      if (!admitted) {
        if (cancelled()) return
        emit({
          type: "session_ended",
          sessionId,
          sendRefused: true,
          errorCode: "RUNTIME_SESSION_NOT_RETAINED",
          error: "runtime_session_not_retained: runtime changed while preparing the send.",
          ...(options?.turnId ? { turnId: options.turnId } : {}),
          ...(options?.transcriptInvalidationId
            ? { transcriptInvalidationId: options.transcriptInvalidationId }
            : {}),
        })
      } else unsettled.add(sessionId)
    } else {
      startSession(sessionId, prompt, options, eventStream)
    }
  }

  async function handleInterrupt(msg: HostMessage) {
    const { sessionId } = msg
    const cancelled = cancelPreparing(sessionId)
    const s = sessions.get(sessionId!)
    if (!s) {
      if (!cancelled) log("warn", `interrupt: no session ${sessionId}`)
      return
    }
    // Record the local cause and release pending tools before the SDK can
    // report an abort, even when its interrupt RPC never acknowledges.
    try {
      s.drainPending?.("interrupted")
    } catch (err) {
      log("error", `drainPending (interrupt) failed: ${errorMessage(err)}`)
    }
    try {
      await s.q!.interrupt!()
    } catch (err) {
      log("error", `interrupt failed: ${errorMessage(err)}`)
    }
  }

  async function handleCompact(msg: HostMessage) {
    const { sessionId, focus } = msg
    const s = sessions.get(sessionId!)
    const failed = (content: string) =>
      emit({
        type: "event",
        sessionId,
        event: {
          type: "system",
          subtype: "informational",
          uuid: randomUUID(),
          session_id: s?.sdkSessionId ?? sessionId,
          level: "warning",
          content,
          compact_outcome: "failed",
        },
      })
    if (!s?.requestCompact) {
      failed("No active session to compact. Run /compact as the next message.")
      return
    }
    try {
      if (!hasNoLeakingPiiDeep(focus)) throw new Error("compact rejected by the PII gate")
      assertSafeModelInput(focus, s.sendOptions?.contentSafety?.injectionProtection === true)
      if (msg.fromTurnId !== undefined) {
        if (typeof msg.fromTurnId !== "string" || !msg.fromTurnId.trim())
          throw new Error("Invalid checkpoint turn")
        if (!s.requestCompactFrom)
          throw new Error("Checkpoint compaction requires a live AI SDK session.")
        await s.requestCompactFrom(msg.fromTurnId, typeof focus === "string" ? focus : undefined)
      } else await s.requestCompact(focus)
    } catch (err) {
      failed(errorMessage(err))
    }
  }

  function handleRestore(msg: HostMessage) {
    routeRestore(sessions, msg, log)
  }

  async function handleSetMode(msg: HostMessage) {
    const outcome = await routeSetMode(sessions, msg)
    if (!outcome.ok) log("error", `set_mode failed: ${outcome.error}`)
  }

  async function handleControl(msg: HostMessage, reply: Emit) {
    const { sessionId, requestId, method, params } = msg
    const respond = (extra: Outcome) =>
      reply(
        buildControlResponse({
          sessionId: sessionId!,
          requestId: requestId!,
          method: method!,
          ...extra,
        })
      )

    if (method === "runtimeStatus") {
      respond({ ok: true, result: runtimeStatus(sessions.get(sessionId!)) })
      return
    }

    const activeSession = sessions.get(sessionId!)
    const guardedPluginReload =
      method === "reloadPlugins" &&
      (!!activeSession?.reloadExtensions || !!activeSession?.sendOptions?.runtimeExtensions?.length)
    const rejection =
      method === "reloadExtensions" || guardedPluginReload
        ? extensionControlPreflight(
            activeSession,
            method as "reloadExtensions" | "reloadPlugins",
            params
          )
        : controlPreflight(activeSession?.runtimeAdapterId, method, params)
    if (rejection) {
      // A capability miss ALSO gets the typed `capability_error` event, because
      // that is what the canonical event stream carries; the control_response is
      // only how this particular request settles.
      if (rejection.capability) emit(capabilityError(sessionId, rejection.capability, method))
      respond({ ok: false, error: rejection.error })
      return
    }
    if (method === "setPermissionMode") {
      respond(await routeSetMode(sessions, { sessionId, mode: params?.mode }))
      return
    }
    if (method === "steer") {
      respond(routeSteer(sessions, { sessionId, ...params }))
      return
    }
    if (method === "reloadExtensions" || guardedPluginReload) {
      const outcome = await routeReloadExtensions(
        sessions,
        sessionId!,
        method === "reloadPlugins"
          ? {
              preservePromptCache: (params?.options as { holdOnCacheImpact?: boolean } | undefined)
                ?.holdOnCacheImpact,
            }
          : (params?.options as Parameters<typeof routeReloadExtensions>[2]),
        undefined,
        method as "reloadExtensions" | "reloadPlugins"
      )
      respond(
        outcome.ok && method === "reloadPlugins"
          ? { ok: true, result: (outcome.result as { details?: unknown }).details }
          : outcome
      )
      return
    }
    const s = sessions.get(sessionId!)
    const location = checkpoints.get(sessionId!)
    if (!s && method === "rewindFiles" && location) {
      if (recovery.has(sessionId!)) return respond({ ok: false, error: "checkpoint_in_progress" })
      const controller = new AbortController()
      recovery.set(sessionId!, controller)
      try {
        const dryRun = (params?.options as { dryRun?: boolean } | undefined)?.dryRun !== false
        respond(
          await runControlWithTimeout(recoverCheckpoint, undefined, [
            location,
            String(params?.userMessageId),
            dryRun,
            controller,
          ])
        )
      } finally {
        controller.abort()
        recovery.delete(sessionId!)
      }
      return
    }
    if (!s) {
      respond({ ok: false, error: "no_active_session" })
      return
    }
    const fn = s.q ? Reflect.get(s.q, method!) : undefined
    if (typeof fn !== "function") {
      respond({ ok: false, error: "unsupported_provider" })
      return
    }
    let effectiveParams
    try {
      effectiveParams = guardedControlParams(method!, params ?? {}, s.sendOptions)
    } catch (error) {
      respond({ ok: false, error: errorMessage(error) })
      return
    }
    const outcome = await runControlWithTimeout(
      fn as (...args: unknown[]) => unknown,
      s.q,
      controlArgs(method!, effectiveParams)
    )
    // Keep the shared sendOptions ref consistent so any later resolve agrees with
    // the live switch (mirrors handleSetMode's permissionMode mutation). Only on a
    // confirmed (non-timed-out) success.
    if (outcome.ok && method === "setModel" && s.sendOptions && params?.model) {
      s.sendOptions.model = params.model as string
    }
    respond(outcome)
  }

  function handlePermissionResponse(msg: HostMessage) {
    const { sessionId, requestId, decision, updatedInput, message, interrupt } = msg
    const s = sessions.get(sessionId!)
    if (!s) return
    const pending = s.pendingApprovals?.get(requestId!)
    if (!pending) return
    s.pendingApprovals!.delete(requestId!)

    pending.resolve(
      buildPermissionResult(decision, {
        updatedInput,
        message,
        input: pending.input as Record<string, unknown> | undefined,
        // The SDK's own suggestions, captured when the request was raised — not
        // anything the renderer supplied. A renderer-authored rule set would be
        // an unreviewed write into the permission store.
        suggestions: pending.suggestions,
        suppressAlwaysAllowRule: pending.suppressAlwaysAllowRule as boolean | undefined,
        requiresExplicitConsent: pending.requiresExplicitConsent === true,
        interrupt,
      })
    )
  }

  function handlePluginToolResponse(msg: HostMessage) {
    const { sessionId, toolUseId, result, error } = msg
    const s = sessions.get(sessionId!)
    if (!s || !s.pendingPluginToolCalls) return
    const pending = s.pendingPluginToolCalls.get(toolUseId!)
    if (!pending) return
    s.pendingPluginToolCalls.delete(toolUseId!)
    pending.resolve({ result, error })
  }

  function handlePluginHookResponse(msg: HostMessage) {
    const { sessionId, execId, result, error } = msg
    const s = sessions.get(sessionId!)
    if (!s || !s.pendingPluginHookCalls) return
    const pending = s.pendingPluginHookCalls.get(execId!)
    if (!pending) return
    s.pendingPluginHookCalls.delete(execId!)
    pending.resolve({ result, error })
  }

  function handleToolResultDecision(msg: HostMessage) {
    const { sessionId, reviewId, updatedToolOutput } = msg
    const s = sessions.get(sessionId!)
    if (!s || !s.pendingToolResultReviews) return
    const pending = s.pendingToolResultReviews.get(reviewId!)
    if (!pending) return
    s.pendingToolResultReviews.delete(reviewId!)
    pending.resolve(updatedToolOutput)
  }

  function handleProtocolAdapterChunk(msg: HostMessage) {
    const { sessionId, execId, chunk } = msg
    const s = sessions.get(sessionId!)
    const channel = s?.pendingProtocolExecs?.get(execId!)
    if (channel) channel.push(chunk)
  }

  function handleProtocolAdapterDone(msg: HostMessage) {
    const { sessionId, execId, usage } = msg
    const s = sessions.get(sessionId!)
    const channel = s?.pendingProtocolExecs?.get(execId!)
    if (!channel) return
    channel.finish(usage)
    s!.pendingProtocolExecs!.delete(execId!)
  }

  function handleProtocolAdapterError(msg: HostMessage) {
    const { sessionId, execId, error } = msg
    const s = sessions.get(sessionId!)
    const channel = s?.pendingProtocolExecs?.get(execId!)
    if (!channel) return
    channel.fail(error ?? "protocol adapter error")
    s!.pendingProtocolExecs!.delete(execId!)
  }

  function handleClose(msg: { sessionId?: string }) {
    checkpoints.delete(msg.sessionId!)
    recovery.get(msg.sessionId!)?.abort()
    const closed = sessions.get(msg.sessionId!)?.closed
    routeClose(sessions, msg, log)
    if (closed) {
      const cleanup = closed.catch((error) => {
        sessionCleanupFailed = true
        log("error", `session cleanup failed: ${errorMessage(error)}`)
      })
      closingSessions.add(cleanup)
      void cleanup.finally(() => closingSessions.delete(cleanup))
    }
  }

  async function smoke() {
    // Quick round-trip test invoked with `node claude-host.mjs --smoke`.
    //
    // Honest by construction. It used to exit 0 unconditionally once the
    // session map emptied, so an invalid key, a 401, or an SDK that never
    // answered all reported success. Now: no credential is exit 2 naming the
    // variables, an error frame is exit 1, the deadline is exit 3, and 0 needs
    // assistant text with no error.
    const gap = smokeCredentialGap()
    if (gap) {
      console.error(`[sidecar smoke] no credential: set one of ${gap.join(", ")}`)
      process.exit(2)
    }
    const timeoutMs = Number(process.env.COGNIA_SMOKE_TIMEOUT_MS) || SMOKE_DEFAULT_TIMEOUT_MS
    const state: SmokeState = {
      sawAssistantText: false,
      sawError: false,
      errorReason: null,
      timedOut: false,
      timeoutMs,
    }
    const observer = (payload: unknown) =>
      smokeObserveFrame(state, payload as Parameters<typeof smokeObserveFrame>[1])
    emitObservers.add(observer)
    console.error(`[sidecar smoke] starting… (deadline ${timeoutMs}ms)`)
    const deadline = Date.now() + timeoutMs
    const s = startSession("smoke-1", "Reply with the single word PONG.", smokeSendOptions())
    if (!s) {
      state.sawError = true
      state.errorReason = "startSession returned null"
    }
    while (sessions.has("smoke-1") && !state.sawError) {
      if (Date.now() >= deadline) {
        state.timedOut = true
        try {
          routeClose(sessions, { type: "close", sessionId: "smoke-1" }, log)
        } catch {
          // Best effort; the deadline already decided the outcome.
        }
        break
      }
      await new Promise((r) => setTimeout(r, 200))
    }
    emitObservers.delete(observer)
    const outcome = smokeOutcome(state)
    console.error(`[sidecar smoke] ${outcome.code === 0 ? "ok" : "FAILED"}: ${outcome.reason}`)
    await finishTelemetry()
    process.exit(outcome.code)
  }

  function installUncaughtErrorGuards() {
    const guard = createUncaughtErrorGuard({ log, exit: (code) => process.exit(code) })
    const retire = createRetirement({
      tellHost: () => emit({ type: "host_retiring" }),
      hasRunningTurns: () =>
        preparing.size > 0 ||
        unsettled.size > 0 ||
        [...sessions.values()].some(isTurnRunning) ||
        featureCalls.isBusy(),
      end: () => {
        // What threw may also keep the shutdown from finishing.
        setTimeout(() => process.exit(1), SHUTDOWN_LIMIT_MS)
        return shutdownHost("the agent process had an uncaught exception", 1)
      },
    })
    process.on("uncaughtException", (err) => {
      guard("uncaughtException", err)
      retire()
    })
    process.on("unhandledRejection", (err) => guard("unhandledRejection", err))
  }

  let activeReadline: readline.Interface | null = null
  let shutdownPromise: Promise<never> | null = null

  /** Background jobs of the conversations go on: they run in the Host, which is not asked any more. */
  function shutdownHost(reason: string, exitCode = 0): Promise<never> {
    if (shutdownPromise) return shutdownPromise
    // Assigned before anything runs: closing the reader asks for a shutdown too.
    shutdownPromise = Promise.resolve().then(async () => {
      activeReadline?.close()
      preparing.clear()
      for (const controller of recovery.values()) controller.abort()
      hostRpc.rejectAll(reason)
      await featureCalls.close()
      for (const id of Array.from(sessions.keys())) {
        handleClose({ sessionId: id })
      }
      await Promise.allSettled([...closingSessions])
      resetWarmPool()
      await finishTelemetry()
      await draining
      process.exit(sessionCleanupFailed ? 1 : exitCode)
    })
    return shutdownPromise
  }

  function startReadLoop() {
    const rl = readline.createInterface({ input: process.stdin })
    activeReadline = rl
    rl.on("line", (line) => {
      const trimmed = line.trim()
      if (!trimmed) return
      let msg
      try {
        msg = parseHostMessage(JSON.parse(trimmed) as unknown)
        if (!msg) {
          log("error", "bad JSON line: expected command frame")
          return
        }
      } catch (err) {
        log("error", `bad JSON line: ${errorMessage(err)}`)
        return
      }
      if (dropDuplicateCommand(sessions, msg, emit, commandLedger)) return
      if (blockUnsupportedCommand(sessions, msg, emit)) return
      routeCommand(msg, {
        emit,
        log,
        sessions,
        handlers: {
          send: handleSend,
          interrupt: handleInterrupt,
          compact: handleCompact,
          restore: handleRestore,
          set_mode: handleSetMode,
          control: handleControl,
          session_api: (m, reply) => {
            // Session-level reads and mutations that need no live session (list,
            // rename, fork, import, …). Separate from `control` because those
            // resolve a running query by id and these deliberately do not.
            // They are the Claude Agent SDK's session store, so a host that did
            // not load that engine answers each one with a refusal.
            const engine = loadedEngine("claude-agent-sdk")
            if (!engine) {
              const request = m as HostMessage
              reply(
                buildSessionApiResponse({
                  requestId: request.requestId,
                  method: request.method,
                  ok: false,
                  error:
                    'session API requires the "claude-agent-sdk" engine, which this host did not load',
                })
              )
              return
            }
            return engine.handleSessionApi(m as HostMessage, {
              emit: reply,
              store: engine.sessionStoreFromSendOptions(m?.sendOptions ?? {}, { hostRpc, log }),
            })
          },
          feature_call: (m) => featureCalls.call(m as unknown as FeatureCallMessage),
          feature_call_abort: (m) => featureCalls.abort((m as HostMessage).requestId),
          permission_response: handlePermissionResponse,
          plugin_tool_response: handlePluginToolResponse,
          plugin_hook_response: handlePluginHookResponse,
          // Answered by Rust directly (never by the renderer) — see src/platform/host-rpc.ts.
          host_rpc_result: (m) => hostRpc.resolveResult(m),
          tool_result_decision: handleToolResultDecision,
          call_reserve_decision: (m) => {
            routeCallReserveDecision(sessions, m)
          },
          protocol_adapter_chunk: (m) => {
            if (!featureCalls.handleProtocolAdapterMessage(m)) handleProtocolAdapterChunk(m)
          },
          protocol_adapter_done: (m) => {
            if (!featureCalls.handleProtocolAdapterMessage(m)) handleProtocolAdapterDone(m)
          },
          protocol_adapter_error: (m) => {
            if (!featureCalls.handleProtocolAdapterMessage(m)) handleProtocolAdapterError(m)
          },
          close: (m) => {
            cancelPreparing(m.sessionId)
            handleClose(m)
          },
        },
      })
    })
    rl.on("close", () => {
      // Parent closed our stdin — shut down all sessions gracefully.
      void shutdownHost("sidecar stdin closed")
    })

    const { sdkVersion, sidecarVersion } = readVersionInfo()
    emit({ type: "ready", sdkVersion, sidecarVersion })
    logv(`ready sdk=${sdkVersion ?? "?"} sidecar=${sidecarVersion ?? "?"}`)
  }

  let hostStarted = false

  function startAgentHost() {
    if (hostStarted) return
    hostStarted = true
    // Refused spans and failed exports become `log` frames the host records.
    setTelemetryDiagnostics((message) => log("warn", message))
    process.once("beforeExit", () => {
      void finishTelemetry()
      resetWarmPool()
    })
    installProcessShutdownGuards({
      output,
      onBrokenPipe: () => {
        stdoutClosed = true
        void shutdownHost("sidecar stdout closed")
      },
      onSignal: (signal) => {
        void shutdownHost(`sidecar received ${signal}`)
      },
      onUnexpectedOutputError: reportWriteError,
    })
    installUncaughtErrorGuards()
    startReadLoop()
  }
  return { startAgentHost, smoke, emitObservers, emitForTests }
}
