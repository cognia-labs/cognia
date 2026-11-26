import type { HostSession, Emit, Log } from "./sessions/types.ts"
import type { HostCommand } from "../shared/wire/inbound.ts"
import { errorMessage } from "../shared/errors.ts"
import { fencePersonalEgress, personalEgressState } from "../policy/personal-egress.ts"
import { routeClose } from "./sessions/lifecycle.ts"
import { commandSupported, capabilityError } from "../runtimes/registry.ts"
import {
  configureTelemetry,
  parseTelemetryConfig,
  type TelemetryApplied,
  type TelemetryConfig,
} from "../platform/telemetry/index.ts"

/**
 * The process-level `{ type: "telemetry", revision, config }` message (F12).
 *
 * It is deliberately NOT a per-session `control`: telemetry belongs to the
 * process, it must work before any session exists (the host sends it right
 * after spawn, possibly before the ready frame), and changing it must never
 * touch a running turn. The answer is one `telemetry_applied` frame carrying the
 * same `revision`, so the host can tell which of several quick changes landed.
 */
export function routeTelemetry(
  msg: HostCommand,
  {
    emit: emitFn,
    log: logFn,
    configure = configureTelemetry,
  }: {
    emit: Emit
    log: Log
    configure?: (config: TelemetryConfig) => Promise<TelemetryApplied>
  }
) {
  const revision = typeof msg.revision === "number" ? msg.revision : null
  const parsed = parseTelemetryConfig(msg.config)
  if (!parsed.ok) {
    logFn("warn", `telemetry config refused: ${parsed.error}`)
    emitFn({ type: "telemetry_applied", revision, ok: false, error: parsed.error })
    return
  }
  configure(parsed.config).then(
    (applied) => {
      for (const { destination, error } of applied.unavailable ?? []) {
        logFn("warn", `telemetry destination ${destination} unavailable: ${error}`)
      }
      emitFn({ type: "telemetry_applied", revision, ok: true, ...applied })
    },
    (error: unknown) => {
      const reason = errorMessage(error)
      logFn("error", `telemetry config failed: ${reason}`)
      emitFn({ type: "telemetry_applied", revision, ok: false, error: reason })
    }
  )
}

/**
 * ADR-0090 Phase 3 — capability gating. A command the session's frozen
 * runtime adapter cannot serve returns a TYPED `capability_error`, never a
 * silent no-op. Legacy (spec-less) sessions are never blocked. Returns true
 * when the message was blocked. Exported for the co-located test.
 */
export function blockUnsupportedCommand(
  sessionsMap: Map<string, HostSession>,
  msg: HostCommand,
  emitFn: Emit
) {
  if (!msg?.sessionId) return false
  const session = sessionsMap.get(msg.sessionId)
  const adapterId = session?.runtimeAdapterId
  if (adapterId && !commandSupported(adapterId, msg.type)) {
    emitFn(capabilityError(msg.sessionId, msg.type, msg.type))
    return true
  }
  return false
}

/**
 * Dispatch one inbound command to its handler WITHOUT letting a throw escape
 * the stdin loop.
 *
 * Before this existed, `handleSend` ran bare inside `rl.on("line")` and the
 * async handlers were fire-and-forget promises. Either kind of failure was an
 * uncaught exception / unhandled rejection, which exits Node: every live
 * session died, Rust charged the recovery budget, and three such deaths held
 * the whole sidecar back. The trigger did not have to be exotic: `dispatch()`
 * throws by design for `runtimeAdapter: "external"`, and a HostState
 * `message.enqueue` from a phone could stamp that adapter from the host's
 * composer pick.
 *
 * Policy: a failed `send` ends THAT session with a `session_ended { error }`
 * (the renderer's terminal frame, so the turn settles instead of hanging), any
 * other failed command is logged, and the process keeps serving everyone else.
 * Exported for the co-located test.
 */
export function routeCommand(
  msg: HostCommand,
  deps: {
    emit: Emit
    log: Log
    sessions: Map<string, HostSession>
    handlers: Record<string, ((message: HostCommand) => unknown) | undefined>
    configureTelemetry?: (config: TelemetryConfig) => Promise<TelemetryApplied>
  }
) {
  const { emit: emitFn, log: logFn, sessions: sessionsMap, handlers } = deps
  if (msg.type === "telemetry") {
    routeTelemetry(msg, { emit: emitFn, log: logFn, configure: deps.configureTelemetry })
    return
  }
  // A reserved Host control carried by the existing allowlisted transport.
  // Apply synchronously before acknowledgement; never forwarded to the SDK.
  if (
    msg.type === "control" &&
    msg.method === "updateSettings" &&
    (msg.params as Record<string, unknown> | undefined)?.personalEgressFence === true
  ) {
    const session = msg.sessionId ? sessionsMap.get(msg.sessionId) : undefined
    if (session?.sendOptions) {
      fencePersonalEgress(session.sendOptions)
      const acknowledge = () => {
        emitFn({
          type: "control_response",
          sessionId: msg.sessionId,
          requestId: msg.requestId,
          method: msg.method,
          ok: true,
          result: { personalEgressFenced: true },
        })
      }
      if (session.fencePersonalEgress) {
        const raw = (msg.params as Record<string, unknown>).personalEgressExcludeToolUseIds
        const excluded = Array.isArray(raw)
          ? raw.filter((id): id is string => typeof id === "string")
          : []
        void session.fencePersonalEgress(excluded).then(acknowledge, (error) =>
          emitFn({
            type: "control_response",
            sessionId: msg.sessionId,
            requestId: msg.requestId,
            method: msg.method,
            ok: false,
            error:
              error instanceof Error ? error.message : "personal_egress_quiescence_unconfirmed",
          })
        )
      } else acknowledge()
    } else {
      emitFn({
        type: "control_response",
        sessionId: msg.sessionId,
        requestId: msg.requestId,
        method: msg.method,
        ok: false,
        error: "no_active_session",
      })
    }
    return
  }
  if (msg.type === "send" && msg.options) personalEgressState(msg.options)
  const handler = handlers[msg?.type]
  if (!handler) {
    logFn("warn", `unknown command type: ${msg?.type}`)
    return
  }
  const fail = (err: unknown) => {
    const reason = errorMessage(err)
    logFn("error", `${msg.type} failed: ${reason}`)
    if (msg.type !== "send" || !msg.sessionId) return
    // The session may be half-started (dispatch threw) or wedged (push threw):
    // retire it so the next send starts clean rather than pushing into a
    // loop that never came up.
    routeClose(sessionsMap, { sessionId: msg.sessionId }, logFn)
    emitFn({
      type: "session_ended",
      sessionId: msg.sessionId,
      sendRefused: true,
      ...(msg.options?.turnId ? { turnId: msg.options.turnId } : {}),
      error: `send failed: ${reason}`,
    })
  }
  try {
    const result = handler(msg)
    if (
      result &&
      typeof result === "object" &&
      "then" in result &&
      typeof result.then === "function"
    )
      result.then(undefined, fail)
  } catch (err) {
    fail(err)
  }
}
