// Notification action registry (ADR-0042). Notification actions persist to
// Dexie, so they can't carry closures — they reference a registered `command`
// key resolved here at click time. Mirrors the existing plugin
// `onAction(id, action: string)` string-command convention.

import { loggers } from "@cognia/logging"

const log = loggers.ui

export interface NotificationActionContext {
  notificationId: string
  command: string
  args?: Record<string, unknown>
}

/**
 * Why a command took no effect, when the command knows. A handler answers with
 * a refusal instead of returning quietly, so a surface never shows success
 * (and marks the notification read) for a click that changed nothing:
 *
 *   - `already-handled` — someone decided it first (another device, the cockpit);
 *   - `expired` — the question timed out before the click arrived;
 *   - `gone` — what the notification points at no longer exists.
 */
export type NotificationCommandRefusalReason = "already-handled" | "expired" | "gone"

export interface NotificationCommandRefusal {
  ok: false
  reason: NotificationCommandRefusalReason
}

type NotificationCommandOutcome = void | boolean | NotificationCommandRefusal

export type NotificationCommandHandler = (
  ctx: NotificationActionContext
) => NotificationCommandOutcome | Promise<NotificationCommandOutcome>

const handlers = new Map<string, NotificationCommandHandler>()

/** Register a command handler. Returns an unregister function. */
export function registerNotificationCommand(
  command: string,
  handler: NotificationCommandHandler
): () => void {
  handlers.set(command, handler)
  return () => {
    if (handlers.get(command) === handler) handlers.delete(command)
  }
}

export function hasNotificationCommand(command: string): boolean {
  return handlers.has(command)
}

export interface NotificationCommandDispatchResult {
  ok: boolean
  error?: string
  /** Set when the handler said why the command took no effect. */
  reason?: NotificationCommandRefusalReason
}

/**
 * The `notificationCenter.center` message a surface shows for a dispatch that
 * did not succeed: the handler's own reason when it gave one, otherwise the
 * generic failure.
 */
export function notificationActionFailureMessageKey(
  result: Pick<NotificationCommandDispatchResult, "reason">
): "actionAlreadyHandled" | "actionExpired" | "actionGone" | "actionFailed" {
  switch (result.reason) {
    case "already-handled":
      return "actionAlreadyHandled"
    case "expired":
      return "actionExpired"
    case "gone":
      return "actionGone"
    default:
      return "actionFailed"
  }
}

/**
 * Dispatch a registered command. Unknown or throwing commands log and return
 * `{ ok: false, error }` so UI surfaces do not mark failed actions read (F20).
 */
export async function dispatchNotificationCommand(
  ctx: NotificationActionContext
): Promise<NotificationCommandDispatchResult> {
  const handler = handlers.get(ctx.command)
  if (!handler) {
    log.warn("notification command has no handler", { command: ctx.command })
    return { ok: false, error: `No handler registered for "${ctx.command}"` }
  }
  try {
    const out = await handler(ctx)
    if (out === false) {
      return { ok: false, error: `Command "${ctx.command}" returned false` }
    }
    if (typeof out === "object" && out !== null && out.ok === false) {
      return {
        ok: false,
        reason: out.reason,
        error: `Command "${ctx.command}" took no effect: ${out.reason}`,
      }
    }
    return { ok: true }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    log.error("notification command handler threw", {
      command: ctx.command,
      error: message,
    })
    return { ok: false, error: message }
  }
}

/** Test-only: clear all registered handlers. */
export function __resetNotificationCommandsForTesting(): void {
  handlers.clear()
}
