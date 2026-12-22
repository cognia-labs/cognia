/**
 * Admission rules for creating and starting project coordinator threads.
 *
 * Enforces hard limits (disabled, paused, daily cap) for all callers and soft
 * limits (propose-first, concurrency cap) for coordinator-initiated starts
 * while letting explicit user starts proceed immediately.
 */

import type { ChatSession } from "@cognia/agent-config-types"
import { withNamedLock, type NamedLockOptions } from "@/lib/locks/named-lock"
import type { ResolvedCoordinatorConfig } from "./config"

/** Reason a thread creation or start request was hard-refused. */
export type ThreadRefusal = "disabled" | "paused" | "daily-cap"
/** Reason a coordinator-initiated thread start was staged for user approval. */
export type ThreadStaging = "propose-first" | "over-concurrency"

/** Decision returned by {@link admitThreadStart}. */
export type ThreadAdmission =
  | { kind: "start" }
  | { kind: "stage"; reason: ThreadStaging }
  | { kind: "refuse"; reason: ThreadRefusal }

export interface ThreadCreationInput {
  config: ResolvedCoordinatorConfig
  /** Threads this workspace created since local midnight. */
  createdToday: number
}

/** May a new thread be created at all? */
export function admitThreadCreation(
  input: ThreadCreationInput
): { kind: "allow" } | { kind: "refuse"; reason: ThreadRefusal } {
  if (!input.config.enabled) return { kind: "refuse", reason: "disabled" }
  if (input.config.paused) return { kind: "refuse", reason: "paused" }
  if (input.createdToday >= input.config.preferences.dailyThreadCap) {
    return { kind: "refuse", reason: "daily-cap" }
  }
  return { kind: "allow" }
}

/** A headless host has no Web Locks; waiting behind one creation is not an error. */
const CREATION_LOCK: NamedLockOptions = { allowInProcess: true, waitMs: 60_000 }

export type AdmittedThreadCreation =
  { kind: "created"; thread: ChatSession } | { kind: "refuse"; reason: ThreadRefusal }

/**
 * Check the hard limits and create, one creation per coordinator at a time:
 * two spawns that each counted before the other's row existed would both pass
 * the daily limit.
 */
export function createAdmittedThread(
  coordinatorSessionId: string,
  check: () => Promise<ReturnType<typeof admitThreadCreation>>,
  create: () => Promise<ChatSession>
): Promise<AdmittedThreadCreation> {
  return withNamedLock(
    `project-thread-create:${coordinatorSessionId}`,
    async () => {
      const admission = await check()
      if (admission.kind === "refuse") return admission
      return { kind: "created", thread: await create() }
    },
    CREATION_LOCK
  )
}

export interface ThreadStartInput {
  config: ResolvedCoordinatorConfig
  /** Threads of this workspace with a turn in flight right now. */
  running: number
  requestedBy: "coordinator" | "user"
}

/** Start a created thread now, stage it for the user, or refuse. */
export function admitThreadStart(input: ThreadStartInput): ThreadAdmission {
  if (!input.config.enabled) return { kind: "refuse", reason: "disabled" }
  if (input.config.paused) return { kind: "refuse", reason: "paused" }
  if (input.requestedBy === "user") return { kind: "start" }
  const { proposeBeforeStart, maxConcurrentThreads } = input.config.preferences
  if (proposeBeforeStart) return { kind: "stage", reason: "propose-first" }
  if (maxConcurrentThreads !== undefined && input.running >= maxConcurrentThreads) {
    return { kind: "stage", reason: "over-concurrency" }
  }
  return { kind: "start" }
}

/** Local midnight of the day containing `now` — the daily cap's window start. */
export function startOfLocalDay(now: number): number {
  const day = new Date(now)
  day.setHours(0, 0, 0, 0)
  return day.getTime()
}
