"use client"

/**
 * One person's gesture on a board task, carried out where the task runs.
 *
 * On the computer that owns the board the runtime is called directly. A phone,
 * a browser paired with a Host and a desktop driving another Host hold a copy
 * of that board, so their gesture goes to the Host and nothing is written
 * here: the copy changes when the Host's rows arrive.
 *
 * A gesture is not queued for later. The Host accepts it only with an approval
 * that expires within minutes, and a start that arrives an hour after the
 * press is not what the person asked for.
 */

import type {
  IssueActor,
  ResultVerdictOutcome,
  WorkContinuationKind,
} from "@cognia/plugin-contract/types/issues/index"
import { captureDispatchTransport } from "@/lib/execution/dispatch-transport"
import type { AgentTaskCommandResult } from "@/lib/companion/agent-task-write-handlers"
import type { JudgeResultDenial, JudgeResultOutcome } from "@/lib/issues/verdict"
import type { HostProfile } from "@/lib/platform/capabilities"
import { HostConsentRequiredError, issueHostAdminLease } from "@/lib/tauri/admin-lease"
import type { AgentTask, AgentTaskComment, AgentTaskStatus } from "@/types/agent/agent-task"
import type { AgentTaskMessageDenial, ContinueAgentTaskDenial } from "./runtime"
import type { AgentTaskMoveDenial } from "./state-machine"

export type AgentTaskGesture =
  | { kind: "start" }
  | { kind: "move"; to: AgentTaskStatus; targetIndex?: number }
  /** Without `sendTo` it is a note, which no agent is sent. */
  | { kind: "comment"; text: string; sendTo?: AgentTaskComment["sentTo"] }
  | {
      kind: "judge"
      attemptId: string
      outcome: Exclude<ResultVerdictOutcome, "rework">
      reason?: string
    }
  /** Another attempt that goes on from this one: unfinished, sent back or opened again. */
  | { kind: "continue"; as: WorkContinuationKind; attemptId: string; reason?: string }

export type AgentTaskGestureDenial =
  | AgentTaskMoveDenial
  | Exclude<JudgeResultDenial | ContinueAgentTaskDenial, "not-found">
  | AgentTaskMessageDenial
  /** The task is gone. */
  | "task-not-found"
  /** The task cannot start from its status, named in `status`. */
  | "not-startable"
  /** The Scheduler did not take the start. */
  | "start-refused"
  /** The same, on this computer. */
  | "did-not-start"
  /** Its issue's run has ended, so only the issue can start the work again. */
  | "issue-owned"
  /** The work ended before the stop reached it. */
  | "ended-first"
  /** The agent was told to stop and has not yet. */
  | "still-running"
  /** The task's schedule could not be paused, continued or removed. */
  | "schedule-refused"
  /** The Host refused a move without saying which rule. */
  | "transition-denied"
  /** Somebody has to allow this device on the Host. `consentCode` is what to enter. */
  | "consent"
  | "permission-denied"
  | "offline"
  /** The Host may or may not have done it. */
  | "unanswered"
  /** The person switched to another Host before the gesture was sent. */
  | "host-changed"
  | "failed"

export type AgentTaskGestureOutcome =
  | {
      ok: true
      /** `queued`: accepted, and waiting behind another run. */
      start?: "running" | "queued"
      /** Present when a judged result belongs to an issue on this computer. */
      issue?: Extract<JudgeResultOutcome, { ok: true }>["issue"]
      /** The Host did it. This device shows it once the Host's rows arrive. */
      remote?: true
    }
  | {
      ok: false
      reason: AgentTaskGestureDenial
      status?: AgentTaskStatus
      consentCode?: string
      /**
       * With `desktop-busy`, the title of the task in the way. With
       * `window-gone`, the application that window belonged to.
       */
      message?: string
    }

export async function dispatchAgentTaskGesture(input: {
  task: Pick<AgentTask, "id" | "agentId">
  gesture: AgentTaskGesture
  hostProfile: HostProfile
}): Promise<AgentTaskGestureOutcome> {
  const { target, remoteHost, sameHost } = captureDispatchTransport(input.hostProfile)
  if (!remoteHost) return runHere(input.task.id, input.gesture, { by: { kind: "human" } })
  const { command, payload } = hostCommand(input.gesture)
  let sent = false
  try {
    // The press is the explicit act the approval stands for: asked for here,
    // used once, never ahead of time.
    const lease = await issueHostAdminLease([command], 120, target)
    if (!sameHost()) return { ok: false, reason: "host-changed" }
    sent = true
    const answer = await target.call<AgentTaskCommandResult | null>(command, {
      agentId: input.task.agentId,
      taskId: input.task.id,
      ...payload,
      adminLease: lease.token,
    })
    return readAnswer(answer)
  } catch (error) {
    return hostRefusal(error, sent)
  }
}

/**
 * The same gesture when an assistant asks for it (ADR-0288 §13), on the
 * computer that owns the board. The caller has settled that it may:
 * `confirmed` says a person agreed to this very one. Deciding on a result is
 * not among them.
 */
export function performAssistantGesture(input: {
  taskId: string
  gesture: Exclude<AgentTaskGesture, { kind: "judge" }>
  by: IssueActor
  confirmed?: boolean
}): Promise<AgentTaskGestureOutcome> {
  return runHere(input.taskId, input.gesture, {
    by: input.by,
    ...(input.confirmed ? { confirmed: true } : {}),
  })
}

async function runHere(
  taskId: string,
  gesture: AgentTaskGesture,
  asked: { by: IssueActor; confirmed?: true }
): Promise<AgentTaskGestureOutcome> {
  const [runtime, { AgentTaskDesktopError }] = await Promise.all([
    import("./runtime"),
    import("./desktop"),
  ])
  try {
    switch (gesture.kind) {
      case "start":
        return { ok: true, start: (await runtime.startAgentTaskNow(taskId)).status }
      case "move": {
        const now = await runtime.applyAgentTaskMove(
          taskId,
          gesture.to,
          undefined,
          gesture.targetIndex
        )
        return now === gesture.to ? { ok: true } : { ok: false, reason: "ended-first" }
      }
      case "comment": {
        if (gesture.sendTo === "agent") {
          return runtime.messageAgentTask(taskId, gesture.text, asked.by)
        }
        const { addAgentTaskComment } = await import("@/lib/db/agent-tasks")
        await addAgentTaskComment(taskId, {
          id: crypto.randomUUID(),
          author: asked.by.kind === "agent" ? "agent" : "user",
          text: gesture.text,
          ...(gesture.sendTo ? { sentTo: gesture.sendTo } : {}),
        })
        return { ok: true }
      }
      case "continue": {
        const next = await runtime.continueAgentTask({
          taskId,
          attemptId: gesture.attemptId,
          kind: gesture.as,
          ...asked,
          ...(gesture.reason ? { reason: gesture.reason } : {}),
        })
        if (next.ok) return next
        return {
          ok: false,
          reason: next.reason === "not-found" ? "task-not-found" : next.reason,
          ...(next.message ? { message: next.message } : {}),
        }
      }
      case "judge": {
        const judged = await runtime.judgeAgentTaskResult({
          taskId,
          attemptId: gesture.attemptId,
          outcome: gesture.outcome,
          by: asked.by,
          ...(gesture.reason ? { reason: gesture.reason } : {}),
        })
        if (judged.ok) return { ok: true, ...(judged.issue ? { issue: judged.issue } : {}) }
        return {
          ok: false,
          reason: judged.reason === "not-found" ? "task-not-found" : judged.reason,
        }
      }
    }
  } catch (error) {
    if (error instanceof runtime.AgentTaskMoveDeniedError) {
      return { ok: false, reason: error.reason }
    }
    if (error instanceof runtime.AgentTaskStartDeniedError) {
      return { ok: false, reason: "not-startable", status: error.status }
    }
    if (error instanceof runtime.AgentTaskNotStartedError) {
      return { ok: false, reason: "did-not-start" }
    }
    if (error instanceof runtime.AgentTaskIssueOwnedError) {
      return { ok: false, reason: "issue-owned" }
    }
    if (error instanceof AgentTaskDesktopError) {
      return { ok: false, reason: error.reason, message: error.what }
    }
    if (error instanceof runtime.AgentTaskStillRunningError) {
      return { ok: false, reason: "still-running" }
    }
    if (error instanceof runtime.AgentTaskScheduleActionError) {
      return { ok: false, reason: "schedule-refused" }
    }
    return {
      ok: false,
      reason: "failed",
      message: error instanceof Error ? error.message : String(error),
    }
  }
}

function hostCommand(gesture: AgentTaskGesture): {
  command: string
  payload: Record<string, unknown>
} {
  switch (gesture.kind) {
    case "start":
      return { command: "agent_task_start", payload: {} }
    case "comment":
      return {
        command: "agent_task_comment",
        payload: { text: gesture.text, ...(gesture.sendTo ? { sendTo: gesture.sendTo } : {}) },
      }
    case "move":
      // Where the card lands in its column is the Host's to decide.
      return { command: "agent_task_move", payload: { to: gesture.to } }
    case "continue":
      return {
        command: "agent_task_move",
        payload: {
          to: "in_progress",
          attemptId: gesture.attemptId,
          continuation: gesture.as,
          ...(gesture.reason ? { reason: gesture.reason } : {}),
        },
      }
    case "judge":
      return {
        command: "agent_task_move",
        payload: {
          to: gesture.outcome === "accepted" ? "completed" : "failed",
          attemptId: gesture.attemptId,
          ...(gesture.reason ? { reason: gesture.reason } : {}),
        },
      }
  }
}

function readAnswer(answer: AgentTaskCommandResult | null): AgentTaskGestureOutcome {
  if (answer?.ok) {
    return { ok: true, remote: true, ...(answer.start ? { start: answer.start } : {}) }
  }
  const reason = answer?.reason
  switch (reason) {
    case undefined:
    case "invalid-payload":
    case "invalid-status":
      return { ok: false, reason: "failed" }
    case "not-found":
      return { ok: false, reason: "task-not-found" }
    // The Host moved on to a result this device has not received yet.
    case "attempt-required":
      return { ok: false, reason: "expired" }
    default:
      return { ok: false, reason, ...(answer?.status ? { status: answer.status } : {}) }
  }
}

/** Codes of a call that broke off: the Host may have done what it was asked. */
const UNANSWERED_CODES: ReadonlySet<unknown> = new Set(["network", "timeout", "server_error"])

/** `sent`: the command was on its way, so only an answer proves it did nothing. */
function hostRefusal(error: unknown, sent: boolean): AgentTaskGestureOutcome {
  if (error instanceof HostConsentRequiredError) {
    return {
      ok: false,
      reason: "consent",
      ...(error.consentCode ? { consentCode: error.consentCode } : {}),
    }
  }
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined
  if (code === "permission_denied" || code === "forbidden") {
    return { ok: false, reason: "permission-denied" }
  }
  const offline = typeof navigator !== "undefined" && navigator.onLine === false
  if (sent && (offline || code === undefined || UNANSWERED_CODES.has(code))) {
    return { ok: false, reason: "unanswered" }
  }
  if (offline || code === "network") return { ok: false, reason: "offline" }
  if (code === "timeout") return { ok: false, reason: "unanswered" }
  return {
    ok: false,
    reason: "failed",
    message: error instanceof Error ? error.message : String(error),
  }
}
