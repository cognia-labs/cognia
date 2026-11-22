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

export type NotificationCommandHandler = (
  ctx: NotificationActionContext
) => void | boolean | Promise<void | boolean>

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
