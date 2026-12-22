/**
 * The moving device's half of "pause while out of contact" (ADR-0275).
 *
 * The Host's copy of a guarded task runs only while this device keeps renewing
 * its lease (`lib/scheduler/contact-lease.ts`). What this device has to know in
 * return is when an unreachable Host has certainly stopped, so the task can
 * come back here without running twice. The placeholder's owner carries that:
 * the window, and the last moment a renewal may have left for the Host.
 *
 * Two orders make the answer safe rather than likely:
 *
 *   * the moment is recorded BEFORE the renewal is sent, in the same
 *     transaction that checks the task still belongs to the Host. A renewal
 *     whose answer was lost still counts, and none leaves after a take-back;
 *   * nothing is recorded until the Host has just answered a read. An
 *     unreachable Host does not push its own stopping time ahead.
 */

import {
  withManagementChannel,
  type ManagementChannelDeps,
} from "@/lib/remote-host/management-channel"
import type { Transport } from "@/lib/tauri/transport-types"
import type {
  ItemContactGuard,
  ItemOwner,
  ItemOwnerRemoteHost,
} from "@cognia/plugin-contract/types/placement/item-owner"
import type { ScheduledTask } from "@/types/scheduler"

/** Well inside the shortest window, so a few missed renewals pause nothing. */
export const CONTACT_RENEWAL_INTERVAL_MS = 5 * 60_000
/** Covers a renewal still on its way when its caller gave up on it. */
export const CONTACT_GUARD_MARGIN_MS = 2 * 60_000

const COMMAND = "scheduled_task_contact_lease"

export interface ContactGuardDeps {
  channel?: ManagementChannelDeps
  now?: () => number
}

/**
 * When the Host's copy has stopped starting runs even if nobody can reach it;
 * `null` when that is not promised.
 */
export function contactGuardSafeAt(owner: ItemOwner | undefined): number | null {
  if (owner?.kind !== "remote-host" || owner.contactGuard?.state !== "active") return null
  const { sentAt, windowMs } = owner.contactGuard
  return sentAt + windowMs + CONTACT_GUARD_MARGIN_MS
}

async function scheduler() {
  return (await import("@/lib/scheduler/task-scheduler")).getTaskScheduler()
}

/** Tell the Host, and record its answer. The caller has written the intent. */
async function send(
  transport: Pick<Transport, "call">,
  taskId: string,
  owner: ItemOwnerRemoteHost,
  windowMs: number | null
): Promise<void> {
  const held = await transport.call<boolean>(COMMAND, {
    taskId: owner.remoteItemId,
    operationId: owner.operationId,
    windowMs,
  })
  if (!held) throw new Error("item_not_on_host: the host no longer has this task")
  await (
    await scheduler()
  ).updateContactGuard(taskId, owner.operationId, (guard) => {
    if (!guard) return undefined
    if (windowMs === null) return guard.state === "clearing" ? undefined : guard
    // A change made while this was in flight keeps its own state.
    return guard.state === "clearing" ? guard : { ...guard, windowMs, state: "active" }
  })
}

/**
 * Turn the guard on, change its window, or turn it off (`null`).
 *
 * Throws when the Host refused or could not be reached. An intent already
 * written stays and `renewContactGuards` carries it through, except on a Host
 * too old to know the command, where it is withdrawn.
 */
export async function setContactGuard(
  taskId: string,
  windowMs: number | null,
  deps: ContactGuardDeps = {}
): Promise<void> {
  const now = deps.now ?? Date.now
  const tasks = await scheduler()
  const owner = (await tasks.getTask(taskId))?.owner
  if (owner?.kind !== "remote-host") throw new Error(`item_not_moved: ${taskId} runs here`)
  await withManagementChannel(
    owner.hostId,
    async ({ transport }) => {
      await transport.call("scheduled_task_get", { taskId: owner.remoteItemId })
      const written = await tasks.updateContactGuard(taskId, owner.operationId, (guard) =>
        nextIntent(guard, windowMs, now())
      )
      if (!written) throw new Error(`item_not_moved: ${taskId} runs here`)
      try {
        await send(transport, taskId, owner, windowMs)
      } catch (error) {
        if (isUnknownCommand(error)) {
          await tasks.updateContactGuard(taskId, owner.operationId, () => undefined)
          throw new Error("contact_guard_unsupported: update the host first")
        }
        throw error
      }
    },
    deps.channel
  )
}

function nextIntent(
  guard: ItemContactGuard | undefined,
  windowMs: number | null,
  now: number
): ItemContactGuard | undefined {
  // From here on the Host may already have dropped its lease.
  if (windowMs === null) return guard && { ...guard, state: "clearing" }
  // Until the Host answers, either window may be the one it holds.
  if (guard?.state === "active")
    return { windowMs: Math.max(guard.windowMs, windowMs), sentAt: now, state: "active" }
  return { windowMs, sentAt: now, state: "pending" }
}

function isUnknownCommand(error: unknown): boolean {
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined
  const text = error instanceof Error ? error.message : String(error)
  return (
    code === "unknown_command" ||
    /unknown[_ ]command|unsupported scheduled task command/i.test(text)
  )
}

/** Renew every guard this device holds. One unreachable Host stops only its own. */
export async function renewContactGuards(deps: ContactGuardDeps = {}): Promise<void> {
  const now = deps.now ?? Date.now
  const tasks = await scheduler()
  const byHost = new Map<string, { task: ScheduledTask; owner: ItemOwnerRemoteHost }[]>()
  for (const task of await tasks.getAllTasks()) {
    if (task.owner?.kind !== "remote-host" || !task.owner.contactGuard) continue
    const group = byHost.get(task.owner.hostId) ?? []
    group.push({ task, owner: task.owner })
    byHost.set(task.owner.hostId, group)
  }
  await Promise.allSettled(
    [...byHost].map(([hostId, guarded]) =>
      withManagementChannel(
        hostId,
        async ({ transport }) => {
          for (const { task, owner } of guarded) {
            try {
              await transport.call("scheduled_task_get", { taskId: owner.remoteItemId })
            } catch {
              return
            }
            const current = await tasks.updateContactGuard(
              task.id,
              owner.operationId,
              (guard) => guard && (guard.state === "clearing" ? guard : { ...guard, sentAt: now() })
            )
            const guard = current?.contactGuard
            if (!guard) continue
            await send(
              transport,
              task.id,
              owner,
              guard.state === "clearing" ? null : guard.windowMs
            ).catch(() => undefined)
          }
        },
        deps.channel
      )
    )
  )
}

/**
 * Renew now and every few minutes until stopped. Unlike the liveness loop this
 * does not wait for a visible window: a minimised app is still in contact.
 */
export function startContactGuardLoop(deps: ContactGuardDeps = {}): () => void {
  let running = false
  const tick = () => {
    if (running) return
    running = true
    void renewContactGuards(deps)
      .catch(() => undefined)
      .finally(() => {
        running = false
      })
  }
  tick()
  const handle = setInterval(tick, CONTACT_RENEWAL_INTERVAL_MS)
  return () => clearInterval(handle)
}
