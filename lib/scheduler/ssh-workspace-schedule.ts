/**
 * No scheduled task runs in a lightweight SSH workspace (ADR-0082 D1.2,
 * amended by ADR-0235).
 *
 * Such a conversation works over a connection this desktop holds only while
 * someone is here, and nothing on that machine can run a turn unattended:
 * scheduled runs there need Cognia Host installed on it. The executor refuses
 * a run of one (`./executors/index.ts`), but a refusal only at run time lets
 * every write path store a task that can never succeed. So the task
 * scheduler's own writes ask {@link assertScheduleTargetRunsUnattended} first
 * (`TaskScheduler.createTask`, `updateTask`, `importTasks`), and so does the
 * agent's `schedule.*` preflight, before anyone is asked to confirm.
 *
 * A payload targets a conversation by naming it (`sessionId`: chat, agent,
 * skill and goal tasks append to it) or by carrying its execution context
 * (`executionContext`, which a new session for the run is created with). The
 * named conversation is read from the main database lazily and within a
 * budget, as the workspace attribution reads it (`./task-workspace-binding.ts`):
 * a write must not wait on a slow main database, and the executor still
 * refuses a run the lookup could not see.
 */

import { withTimeoutOrFallback } from "@cognia/primitives/with-timeout"
import type {
  SessionExecutionContext,
  SessionSshWorkspaceBinding,
} from "@cognia/plugin-contract/types/execution-context"

import { SchedulerError } from "./errors"

/** How long a task write waits to read the conversation a payload names. */
export const SSH_TARGET_LOOKUP_TIMEOUT_MS = 1_500

/** Why a scheduled run of a lightweight SSH workspace conversation never starts. */
export const SSH_WORKSPACE_SCHEDULE_REFUSAL =
  "This conversation works in a folder on another machine over SSH, which only runs while this desktop is connected. Scheduled runs there need Cognia Host installed on that machine."

/** The lightweight SSH workspace a task would run in, and the conversation that names it. */
export interface SshWorkspaceScheduleTarget {
  binding: SessionSshWorkspaceBinding
  /** The conversation the payload names, when it names one. */
  sessionId?: string
}

export interface SshWorkspaceScheduleDeps {
  /** A conversation's execution context; `null` when there is no such conversation. */
  sessionContext?: (sessionId: string) => Promise<SessionExecutionContext | null | undefined>
  /** How long the conversation lookup may take before the write goes ahead. */
  timeoutMs?: number
}

async function defaultSessionContext(
  sessionId: string
): Promise<SessionExecutionContext | null | undefined> {
  const { getSession } = await import("@/lib/db/sessions")
  return (await getSession(sessionId))?.executionContext
}

function sshBindingOf(context: unknown): SessionSshWorkspaceBinding | null {
  if (!context || typeof context !== "object") return null
  const binding = (context as Pick<SessionExecutionContext, "workspaceBinding">).workspaceBinding
  return binding?.kind === "ssh" ? binding : null
}

function scheduledSessionId(payload: Readonly<Record<string, unknown>>): string | undefined {
  return typeof payload.sessionId === "string" && payload.sessionId.trim()
    ? payload.sessionId
    : undefined
}

function sshTarget(context: unknown, sessionId?: string): SshWorkspaceScheduleTarget | null {
  const binding = sshBindingOf(context)
  return binding ? { binding, ...(sessionId ? { sessionId } : {}) } : null
}

export function assertResolvedScheduleTargetRunsUnattended(
  payload: Readonly<Record<string, unknown>> | null | undefined,
  sessionContext?: SessionExecutionContext | null
): void {
  if (!payload) return
  const sessionId = scheduledSessionId(payload)
  const target =
    sshTarget(payload.executionContext, sessionId) ?? sshTarget(sessionContext, sessionId)
  if (target) throw sshWorkspaceScheduleError(target)
}

/**
 * The lightweight SSH workspace `payload` would run in, or `null`. The
 * payload's own execution context is read first, as the executor reads it.
 */
export async function sshWorkspaceScheduleTarget(
  payload: Readonly<Record<string, unknown>> | null | undefined,
  deps: SshWorkspaceScheduleDeps = {}
): Promise<SshWorkspaceScheduleTarget | null> {
  if (!payload) return null
  const sessionId = scheduledSessionId(payload)
  const own = sshTarget(payload.executionContext, sessionId)
  if (own || !sessionId) return own
  const lookup = deps.sessionContext ?? defaultSessionContext
  const { value: context } = await withTimeoutOrFallback(
    () => lookup(sessionId),
    "ssh-workspace-schedule-target",
    { timeoutMs: deps.timeoutMs ?? SSH_TARGET_LOOKUP_TIMEOUT_MS, fallback: null }
  )
  return sshTarget(context, sessionId)
}

/** The refusal of a task that would run in `target`. */
export function sshWorkspaceScheduleError(target: SshWorkspaceScheduleTarget): SchedulerError {
  return new SchedulerError("SSH_WORKSPACE_UNSCHEDULABLE", SSH_WORKSPACE_SCHEDULE_REFUSAL, {
    profileId: target.binding.profileId,
    remoteRoot: target.binding.remoteRoot,
    ...(target.sessionId ? { sessionId: target.sessionId } : {}),
  })
}

/**
 * Throw {@link SSH_WORKSPACE_SCHEDULE_REFUSAL} (code
 * `SSH_WORKSPACE_UNSCHEDULABLE`) when `payload` targets a conversation in a
 * lightweight SSH workspace.
 */
export async function assertScheduleTargetRunsUnattended(
  payload: Readonly<Record<string, unknown>> | null | undefined,
  deps: SshWorkspaceScheduleDeps = {}
): Promise<void> {
  const target = await sshWorkspaceScheduleTarget(payload, deps)
  if (target) throw sshWorkspaceScheduleError(target)
}
