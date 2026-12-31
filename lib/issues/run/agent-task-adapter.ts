/**
 * `agent` assignee → AgentTask (`lib/agent-tasks/runtime.ts`).
 *
 * The issue's `agent` assignee id is a `Character` id (see `IssueActor`), which
 * is exactly what `createAgentTask` needs. The adapter creates one AgentTask
 * per Run, tags it `issue:<id>` for the human eye, and hands it to the
 * scheduler-backed runtime. Completion is observed off the AgentTask row
 * (`review` / `completed` / `failed` / `cancelled`) — there is no agent-task
 * completion event bus, so `poll` is the truth and `install.ts` re-polls when
 * the `agentTasks` table changes.
 *
 * Each attempt runs as an execution run of its own (ADR-0288 §1). `poll`
 * reports the latest attempt's, which the bridge records on the issue run.
 *
 * Run trees (ADR-0264 §5): given a parent run, the AgentTask carries it and
 * each attempt's run is its child; given a workspace bundle, every attempt runs
 * in that bundle, so a delivery's runs build on one another and the result
 * can be captured as a changeset.
 *
 * Every dependency is injectable so the adapter is unit-testable without the
 * scheduler.
 */

import type { AgentTask, AgentTaskAttempt } from "@/types/agent/agent-task"
import type { IssueRun, IssueRunArtifact } from "@cognia/plugin-contract/types/issues/index"
import type { WorkspaceBundle } from "@/lib/task-workspace/types"
import {
  bundleExecutionContext,
  usableBundlePrimary,
} from "@/lib/task-workspace/session-execution-context"
import { resolveCharacterById } from "@/lib/db/characters"
import { createAgentTask, getAgentTask, listAgentTaskAttempts } from "@/lib/db/agent-tasks"
import type {
  IssueRunAdapter,
  IssueRunDispatch,
  IssueRunPollResult,
  IssueRunStartContext,
  IssueRunTarget,
  IssueRunVerdict,
} from "./types"
import { issuePriorityToAgentTaskPriority } from "@/lib/issues/sources/agent-status-map"
import { readAttemptResult } from "@/lib/agent-tasks/attempt-result"
import { IssueRunStopUnconfirmedError, withRunBrief } from "./types"

export const AGENT_TASK_RUN_ADAPTER_ID = "agent-task"

/** Chat session deep link — same query shape as `lib/chat/message-permalink.ts`. */
export function sessionHref(sessionId: string): string {
  return `/?session=${encodeURIComponent(sessionId)}`
}

export interface AgentTaskRunAdapterDeps {
  resolveCharacter: (id: string) => Promise<{ id: string; name: string } | undefined>
  createTask: typeof createAgentTask
  /** Resolves once the Scheduler accepted the start (`dispatchAgentTask`), not when it settles. */
  startTaskNow: (taskId: string) => Promise<{ status: "running" | "queued" }>
  cancelTask: (taskId: string) => Promise<void>
  /** Whether a start of the task still waits for a slot, or has just begun. */
  hasStart: (task: AgentTask) => Promise<boolean>
  getTask: (taskId: string) => Promise<AgentTask | undefined>
  listAttempts: (taskId: string) => Promise<AgentTaskAttempt[]>
  /** The workspace bundle a run was given, on the execution Host. */
  getBundle: (bundleId: string) => Promise<WorkspaceBundle | null>
  now: () => number
}

/**
 * `lib/agent-tasks/runtime.ts` pulls the scheduler (and its own Dexie
 * database) in at import time, so it is loaded lazily — the tracker must not
 * pay for the scheduler graph until someone actually presses Run.
 */
async function loadRuntime() {
  return import("@/lib/agent-tasks/runtime")
}

function defaultDeps(): AgentTaskRunAdapterDeps {
  return {
    resolveCharacter: resolveCharacterById,
    createTask: createAgentTask,
    startTaskNow: async (taskId) => (await loadRuntime()).dispatchAgentTask(taskId),
    cancelTask: async (taskId) => {
      await (await loadRuntime()).cancelAgentTask(taskId)
    },
    hasStart: async (task) => (await loadRuntime()).hasOutstandingStart(task),
    getTask: getAgentTask,
    listAttempts: listAgentTaskAttempts,
    getBundle: async (bundleId) =>
      (await import("@/lib/task-workspace/client")).getWorkspaceBundle(bundleId),
    now: Date.now,
  }
}

/** The prompt an AgentTask carries: identifier + title, then the description. */
export function buildAgentTaskDescription(target: IssueRunTarget): string {
  const { issue, project } = target
  const lines = [`Issue ${issue.identifier}: ${issue.title}`]
  if (project?.description) lines.push("", `Project context: ${project.description}`)
  if (issue.description) lines.push("", issue.description)
  return lines.join("\n")
}

/** Artifacts an AgentTask attempt exposes: its chat session, if any. */
export function agentTaskArtifacts(attempts: readonly AgentTaskAttempt[]): IssueRunArtifact[] {
  const artifacts: IssueRunArtifact[] = []
  // Attempts that went on from one another share a conversation.
  const last = new Map(attempts.map((attempt) => [attempt.sessionId, attempt.id]))
  for (const attempt of attempts) {
    if (!attempt.sessionId || last.get(attempt.sessionId) !== attempt.id) continue
    artifacts.push({
      label: `Session (attempt ${attempt.attemptNo})`,
      href: sessionHref(attempt.sessionId),
    })
  }
  return artifacts
}

export function createAgentTaskRunAdapter(
  overrides: Partial<AgentTaskRunAdapterDeps> = {}
): IssueRunAdapter {
  const deps: AgentTaskRunAdapterDeps = { ...defaultDeps(), ...overrides }

  async function canRun(target: IssueRunTarget): Promise<IssueRunVerdict> {
    const assignee = target.issue.assignee
    if (!assignee || assignee.kind !== "agent" || !assignee.id) {
      return { ok: false, reason: "assignee-kind-mismatch" }
    }
    const character = await deps.resolveCharacter(assignee.id)
    if (!character) return { ok: false, reason: "assignee-not-found", detail: assignee.id }
    return { ok: true }
  }

  return {
    id: AGENT_TASK_RUN_ADAPTER_ID,
    kind: "agent-task",
    runTree: { parent: true, workspace: true },
    canRun,
    async canContinue(target, run): Promise<boolean> {
      const task = await deps.getTask(run.targetId)
      return !task || task.agentId === target.issue.assignee?.id
    },
    async checkRunTree(_target, tree): Promise<IssueRunVerdict> {
      if (!tree.workspace) return { ok: true }
      const { bundleId } = tree.workspace
      const bundle = await deps.getBundle(bundleId)
      if (!bundle) return { ok: false, reason: "workspace-unavailable", detail: bundleId }
      try {
        usableBundlePrimary(bundle)
      } catch (error) {
        return {
          ok: false,
          reason: "workspace-unavailable",
          detail: error instanceof Error ? error.message : String(error),
        }
      }
      return { ok: true }
    },
    async start(target: IssueRunTarget, context: IssueRunStartContext): Promise<IssueRunDispatch> {
      // The claim made that run's task ready for another attempt. A start that
      // is refused leaves it so, for the person to press again.
      if (context.continues) {
        const taskId = context.continues.targetId
        return { targetId: taskId, status: (await deps.startTaskNow(taskId)).status }
      }
      const verdict = await canRun(target)
      if (!verdict.ok) throw new Error(`agent-task adapter refused: ${verdict.reason}`)
      const { issue } = target
      const agentId = issue.assignee!.id!
      // A workspace that cannot take a turn fails the dispatch here, before
      // a task exists that would run somewhere else.
      let executionContext: AgentTask["executionContext"]
      if (context.workspace) {
        const bundle = await deps.getBundle(context.workspace.bundleId)
        if (!bundle) throw new Error(`Workspace bundle ${context.workspace.bundleId} not found`)
        executionContext = bundleExecutionContext(bundle, {
          projectId: issue.projectId,
          now: deps.now(),
        })
      }
      const task = await deps.createTask({
        agentId,
        projectId: issue.projectId,
        title: `${issue.identifier}: ${issue.title}`,
        description: withRunBrief(buildAgentTaskDescription(target), context.brief),
        priority: issuePriorityToAgentTaskPriority(issue.priority),
        tags: ["issue", `issue:${issue.id}`, issue.identifier],
        ...(context.parentRunId ? { parentRunId: context.parentRunId } : {}),
        ...(executionContext ? { executionContext } : {}),
        ...(context.dispatchedBy ? { dispatchedBy: context.dispatchedBy } : {}),
        now: deps.now(),
      })
      // The scheduler accepting the task is the engine accepting the run. A
      // refusal throws through to the bridge, which settles the claim as
      // failed; the task it created is cancelled so it cannot start later on
      // its own and run with no issue run watching it.
      let accepted: { status: "running" | "queued" }
      try {
        accepted = await deps.startTaskNow(task.id)
      } catch (error) {
        try {
          await deps.cancelTask(task.id)
        } catch (stopError) {
          throw new IssueRunStopUnconfirmedError(
            { targetId: task.id, status: "queued" },
            error,
            stopError
          )
        }
        throw error
      }
      return { targetId: task.id, status: accepted.status }
    },
    async poll(run: IssueRun): Promise<IssueRunPollResult> {
      const task = await deps.getTask(run.targetId)
      if (!task) return { status: "failed", error: "agent task no longer exists" }
      const attempts = await deps.listAttempts(task.id)
      const latest = attempts.at(-1)
      const executionRunId = latest?.executionRunId
      const withRun = executionRunId ? { executionRunId } : {}
      switch (task.status) {
        case "completed":
        case "review": {
          const summary = readAttemptResult(latest?.result).text?.slice(0, 500)
          return {
            status: "succeeded",
            ...(summary ? { summary } : {}),
            artifacts: agentTaskArtifacts(attempts),
            ...withRun,
          }
        }
        case "failed":
          return {
            status: "failed",
            error: latest?.errorMessage ?? latest?.errorCode ?? "agent task failed",
            artifacts: agentTaskArtifacts(attempts),
            ...withRun,
          }
        case "cancelled":
          return { status: "cancelled", ...withRun }
        case "in_progress":
          if (run.status === "queued") return { status: "running", ...withRun }
          // A new attempt runs as a run the row does not name yet.
          return executionRunId && executionRunId !== run.executionRunId
            ? { status: "running", executionRunId }
            : null
        case "pending":
          if (run.status !== "queued" || (await deps.hasStart(task))) return null
          // Nothing will start it any more, and the issue must not wait for it.
          await deps.cancelTask(task.id)
          return {
            status: "failed",
            error: "The start was withdrawn or expired before a slot was free",
          }
        default:
          return null
      }
    },
    // Resolves only once the attempt has exited (`cancelAgentTask`), so the next
    // run of the issue cannot start beside one still winding down.
    async cancel(run: IssueRun): Promise<void> {
      await deps.cancelTask(run.targetId)
    },
    // Every attempt runs in a chat session of its own. Only the ones still
    // executing can take a steer or be the caller of a check-in.
    async sessionIds(run: IssueRun): Promise<string[]> {
      const attempts = await deps.listAttempts(run.targetId)
      return attempts
        .filter((attempt) => attempt.sessionId && LIVE_ATTEMPT_STATUSES.has(attempt.status))
        .sort((a, b) => b.attemptNo - a.attemptNo)
        .map((attempt) => attempt.sessionId!)
    },
  }
}

/** Attempt states whose chat session is still executing. */
const LIVE_ATTEMPT_STATUSES: ReadonlySet<AgentTaskAttempt["status"]> = new Set([
  "queued",
  "running",
])
