/**
 * Top-level host command router for telemetry updates, session control, and patch recovery.
 */

import type { HostSession, Emit, Log } from "./sessions/types.ts"
import type { HostCommand } from "../shared/wire/inbound.ts"
import { errorMessage } from "../shared/errors.ts"
import { fencePersonalEgress, personalEgressState } from "../policy/personal-egress.ts"
import { routeClose } from "./sessions/lifecycle.ts"
import { commandSupported, capabilityError } from "../runtimes/registry.ts"
import {
  listPartialPatchRecoveries,
  restorePartialPatchForSession,
} from "../tools/builtin/core-files/apply-patch.ts"
import { closeConversationOutput } from "../tools/state/conversation-output.ts"
import {
  configureTelemetry,
  parseTelemetryConfig,
  type TelemetryApplied,
  type TelemetryConfig,
} from "../platform/telemetry/index.ts"

/**
 * The process-level `{ type: "telemetry", revision, config }` message.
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
 * ADR-0090 — capability gating. A command the session's frozen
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
 * The emitter for what answers `msg`. A request the Host stamped with the paired
 * device it came from is answered with that stamp, which is how the Host knows
 * to deliver the answer to that device alone.
 */
function replyTo(msg: HostCommand, emitFn: Emit): Emit {
  const { remoteExecutionContext } = msg
  return remoteExecutionContext ? (frame) => emitFn({ ...frame, remoteExecutionContext }) : emitFn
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
    /** `reply` answers the asker; a handler's own emitter reaches everyone. */
    handlers: Record<string, ((message: HostCommand, reply: Emit) => unknown) | undefined>
    configureTelemetry?: (config: TelemetryConfig) => Promise<TelemetryApplied>
  }
) {
  const { log: logFn, sessions: sessionsMap, handlers } = deps
  const emitFn = replyTo(msg, deps.emit)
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
  // Host-owned partial-patch recovery carried over the allowlisted `rewindFiles`
  // control transport (works on both AI SDK and Claude Agent SDK rails without
  // touching the SDK `Query` or changing `apply_patch`'s tool schema).
  if (
    msg.type === "control" &&
    msg.method === "rewindFiles" &&
    typeof (msg.params as Record<string, unknown> | undefined)?.patchRecovery === "string"
  ) {
    const params = msg.params as Record<string, unknown>
    const op = params.patchRecovery
    if (!msg.sessionId) {
      emitFn({
        type: "control_response",
        sessionId: msg.sessionId,
        requestId: msg.requestId,
        method: msg.method,
        ok: false,
        error: "invalid_session_id",
      })
      return
    }
    if (op === "list") {
      emitFn({
        type: "control_response",
        sessionId: msg.sessionId,
        requestId: msg.requestId,
        method: msg.method,
        ok: true,
        result: { recoveries: listPartialPatchRecoveries(msg.sessionId) },
      })
      return
    }
    if (op === "restore") {
      const recoveryId = typeof params.recoveryId === "string" ? params.recoveryId.trim() : ""
      if (!recoveryId) {
        emitFn({
          type: "control_response",
          sessionId: msg.sessionId,
          requestId: msg.requestId,
          method: msg.method,
          ok: false,
          error: "invalid_recovery_id",
        })
        return
      }
      void restorePartialPatchForSession(msg.sessionId, recoveryId).then(
        (res) => {
          if (!res.ok) {
            emitFn({
              type: "control_response",
              sessionId: msg.sessionId,
              requestId: msg.requestId,
              method: msg.method,
              ok: false,
              error: res.error ?? "not_found",
            })
            return
          }
          emitFn({
            type: "control_response",
            sessionId: msg.sessionId,
            requestId: msg.requestId,
            method: msg.method,
            ok: true,
            result: {
              recoveryId: res.recoveryId,
              outcomes: res.outcomes,
              restored: res.outcomes.filter((o) => o.status === "restored").map((o) => o.path),
              conflicts: res.outcomes.filter((o) => o.status === "conflict"),
              errors: res.outcomes.filter((o) => o.status === "error"),
            },
          })
        },
        (error) => {
          emitFn({
            type: "control_response",
            sessionId: msg.sessionId,
            requestId: msg.requestId,
            method: msg.method,
            ok: false,
            error: errorMessage(error),
          })
        }
      )
      return
    }
    emitFn({
      type: "control_response",
      sessionId: msg.sessionId,
      requestId: msg.requestId,
      method: msg.method,
      ok: false,
      error: "invalid_patch_recovery_op",
    })
    return
  }
  if (msg.type === "send" && msg.options) personalEgressState(msg.options)
  // Told here and not by the session: a Claude conversation has none between
  // two turns, and a session also closes when its runtime is only replaced.
  if (msg.type === "close" && msg.sessionId) closeConversationOutput(msg.sessionId)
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
    const result = handler(msg, emitFn)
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
