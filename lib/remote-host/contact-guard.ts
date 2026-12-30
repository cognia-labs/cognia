/**
 * The moving device's half of "pause while out of contact" (ADR-0275).
 *
 * The Host's copy of a guarded task runs only while this device keeps renewing
 * its lease (`lib/scheduler/contact-lease.ts`). What this device has to know in
 * return is when an unreachable Host has certainly stopped, so the task can
 * come back here without running twice. The placeholder's owner carries that:
 * the window, and the last moment a renewal may have left for the Host.
 *
 * Three rules make the answer safe rather than likely:
 *
 *   * the moment is recorded BEFORE the renewal is sent, in the same
 *     transaction that checks the task still belongs to the Host. A renewal
 *     whose answer was lost still counts, and none leaves after a take-back;
 *   * nothing is recorded until the Host has just answered a read. An
 *     unreachable Host does not push its own stopping time ahead;
 *   * the moment is also the order. Each request carries it, the Host ignores
 *     one that arrives after a newer one, and only the answer to the newest
 *     counts here. A late renewal cannot put an old window back on either side.
 */

import { captureDatabaseScope } from "@/lib/db/schema"
import { withNamedLock } from "@/lib/locks/named-lock"
import { isHostUnreachableError } from "@/lib/remote-host/host-unreachable"
import {
  withManagementChannel,
  type ManagementChannelDeps,
} from "@/lib/remote-host/management-channel"
import { isLeaseStamp } from "@/lib/scheduler/contact-lease"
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

async function contactSession() {
  const scope = captureDatabaseScope()
  const { getTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
  scope.assertActive()
  const tasks = getTaskScheduler()
  return {
    tasks,
    assertActive: scope.assertActive,
    update(...args: Parameters<typeof tasks.updateContactGuard>) {
      scope.assertActive()
      return tasks.updateContactGuard(...args)
    },
  }
}

/**
 * The same for a task as it is stored now. A panel holds the owner it read when
 * it opened, and every renewal since has moved the promise later.
 */
export async function readContactGuardSafeAt(taskId: string): Promise<number | null> {
  const session = await contactSession()
  const task = await session.tasks.getTask(taskId)
  session.assertActive()
  return contactGuardSafeAt(task?.owner)
}

/**
 * One writer per task, across windows: from recording an intent until the Host
 * answered it. A renewal that started in between would read the window a change
 * is about to replace and send it after the change.
 */
function withGuardLock<T>(taskId: string, work: () => Promise<T>): Promise<T> {
  return withNamedLock(`contact-guard:${taskId}`, work, { allowInProcess: true, waitMs: 60_000 })
}

/** The stamp the Host last accepted, from its copy of the task. */
function hostStamp(task: unknown): number {
  const sentAt = (task as { contactLease?: { sentAt?: unknown } } | null)?.contactLease?.sentAt
  return isLeaseStamp(sentAt) ? sentAt : 0
}

/** The next stamp: now, or just past every earlier one when a clock was set back. */
function nextStamp(guard: ItemContactGuard | undefined, onHost: number, now: number): number {
  return Math.max(now, (guard?.sentAt ?? 0) + 1, onHost + 1)
}

/**
 * Tell the Host, and record its answer. The caller has written the intent,
 * stamped `sentAt`. An answer to an intent a newer one replaced says nothing
 * about what the Host holds now, so it changes nothing.
 */
async function send(
  session: Awaited<ReturnType<typeof contactSession>>,
  transport: Pick<Transport, "call">,
  taskId: string,
  owner: ItemOwnerRemoteHost,
  windowMs: number | null,
  sentAt: number
): Promise<void> {
  session.assertActive()
  const held = await transport.call<boolean>(COMMAND, {
    taskId: owner.remoteItemId,
    operationId: owner.operationId,
    windowMs,
    sentAt,
  })
  if (!held) throw new Error("item_not_on_host: the host no longer has this task")
  await session.update(taskId, owner.operationId, (guard) => {
    if (!guard || guard.sentAt !== sentAt) return guard
    return windowMs === null ? undefined : { ...guard, windowMs, state: "active" }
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
  const session = await contactSession()
  const owner = (await session.tasks.getTask(taskId))?.owner
  session.assertActive()
  if (owner?.kind !== "remote-host") throw new Error(`item_not_moved: ${taskId} runs here`)
  await withManagementChannel(
    owner.hostId,
    ({ transport }) =>
      withGuardLock(taskId, async () => {
        session.assertActive()
        const onHost = hostStamp(
          await transport.call("scheduled_task_get", { taskId: owner.remoteItemId })
        )
        let sentAt = 0
        const written = await session.update(taskId, owner.operationId, (guard) => {
          sentAt = nextStamp(guard, onHost, now())
          return nextIntent(guard, windowMs, sentAt)
        })
        if (!written) throw new Error(`item_not_moved: ${taskId} runs here`)
        try {
          await send(session, transport, taskId, owner, windowMs, sentAt)
        } catch (error) {
          if (isUnknownCommand(error)) {
            await session.update(taskId, owner.operationId, (guard) =>
              guard?.sentAt === sentAt ? undefined : guard
            )
            throw new Error("contact_guard_unsupported: update the host first")
          }
          throw error
        }
      }),
    deps.channel
  )
}

function nextIntent(
  guard: ItemContactGuard | undefined,
  windowMs: number | null,
  sentAt: number
): ItemContactGuard | undefined {
  // From here on the Host may already have dropped its lease.
  if (windowMs === null) return guard && { ...guard, sentAt, state: "clearing" }
  // Until the Host answers, either window may be the one it holds.
  if (guard?.state === "active")
    return { windowMs: Math.max(guard.windowMs, windowMs), sentAt, state: "active" }
  return { windowMs, sentAt, state: "pending" }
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
  const session = await contactSession()
  const tasks = await session.tasks.getAllTasks()
  session.assertActive()
  const byHost = new Map<string, { task: ScheduledTask; owner: ItemOwnerRemoteHost }[]>()
  for (const task of tasks) {
    if (task.owner?.kind !== "remote-host" || !task.owner.contactGuard) continue
    const group = byHost.get(task.owner.hostId) ?? []
    group.push({ task, owner: task.owner })
    byHost.set(task.owner.hostId, group)
  }

  /** `false` when the Host could not be reached, so asking about the rest is pointless. */
  const renew = async (
    transport: Pick<Transport, "call">,
    taskId: string,
    owner: ItemOwnerRemoteHost
  ): Promise<boolean> => {
    session.assertActive()
    let onHost = 0
    try {
      onHost = hostStamp(await transport.call("scheduled_task_get", { taskId: owner.remoteItemId }))
    } catch (error) {
      if (isHostUnreachableError(error)) return false
      // The Host answered, only not about this task. That is contact enough for
      // its lease, and says nothing about the tasks after it.
    }
    const current = await session.update(
      taskId,
      owner.operationId,
      (guard) => guard && { ...guard, sentAt: nextStamp(guard, onHost, now()) }
    )
    const guard = current?.contactGuard
    if (guard) {
      const windowMs = guard.state === "clearing" ? null : guard.windowMs
      await send(session, transport, taskId, owner, windowMs, guard.sentAt).catch(() => undefined)
    }
    return true
  }

  await Promise.allSettled(
    [...byHost].map(([hostId, guarded]) =>
      withManagementChannel(
        hostId,
        async ({ transport }) => {
          for (const { task, owner } of guarded) {
            const answered = await withGuardLock(task.id, () =>
              renew(transport, task.id, owner)
            ).catch(() => true)
            if (!answered) return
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
