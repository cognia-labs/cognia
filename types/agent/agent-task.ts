import type { ResultVerdict, WorkContinuation } from "@cognia/plugin-contract/types/issues/index"

export type AgentTaskStatus =
  "pending" | "blocked" | "in_progress" | "review" | "paused" | "completed" | "failed" | "cancelled"

export type AgentTaskPriority = "low" | "normal" | "high" | "critical"
export type AgentTaskApprovalPolicy = "auto" | "on-risk" | "manual"

export interface AgentTaskComment {
  id: string
  author: "user" | "agent" | "system"
  text: string
  /**
   * What was asked of it (ADR-0288 §14). Absent: a note for people, which no
   * agent is sent. `agent`: said to the agent while it was working. `next`: an
   * instruction the next attempt starts with.
   */
  sentTo?: "agent" | "next"
  /** The attempt it reached. Absent on a `next` instruction still waiting for one. */
  attemptId?: string
  createdAt: number
}

/** What a run reported that a person should look at before its result counts (ADR-0288 §5). */
export type AttemptRisk =
  "unfinished" | "check-failed" | "sent-outside" | "desktop-used" | "files-changed"

/**
 * Whether a person was asked about an attempt's result, and why, or why not.
 * Asked: `always` (the task is set so), `issue` (an issue gets the result), a
 * risk, or `no-record` (nothing tells what the attempt did). Not asked:
 * `never` (set so), `delivery` (accepted with its delivery) or `no-risk`.
 * Passing without a question is not an acceptance.
 */
export type AttemptReview =
  | { asked: true; reasons: readonly ("always" | "issue" | "no-record" | AttemptRisk)[] }
  | { asked: false; reasons: readonly ("never" | "delivery" | "no-risk")[] }

/**
 * The `agentId` of work handed over in a conversation that has no agent of its
 * own: the plain assistant does it. No Character has this id.
 */
export const PLAIN_ASSISTANT_ID = "assistant"

/** The assistant's conversation that started a task, and the run it did that in. */
export interface AgentTaskDispatcher {
  sessionId: string
  runId?: string
  /** The live voice call in which the person asked for it (ADR-0290 §2). */
  callId?: string
}

/** The attempt another one goes on from, in the same conversation (ADR-0288 §4, §8). */
export interface AgentTaskContinuation extends WorkContinuation {
  attemptId: string
}

export interface AgentTask {
  id: string
  agentId: string
  projectId?: string
  title: string
  description: string
  status: AgentTaskStatus
  priority: AgentTaskPriority
  dependencies: string[]
  tags: string[]
  order: number
  approvalPolicy: AgentTaskApprovalPolicy
  scheduledFor?: number
  scheduledTaskId?: string
  /**
   * The execution run every attempt runs under as a child (ADR-0264 §5): a
   * delivery's root. Unindexed.
   */
  parentRunId?: string
  /**
   * Where the attempts run: a delivery's isolated workspace. Absent, each
   * attempt runs where the scheduler places an agent task. Unindexed.
   */
  executionContext?: import("@cognia/plugin-contract/types/execution-context").SessionExecutionContext
  /**
   * The conversation made for the first attempt, which holds what the work runs
   * as and with: agent, engine, model, permissions and place (ADR-0290 §3).
   * Absent, the first attempt opens a conversation of its own. Unindexed.
   */
  conversationId?: string
  /**
   * The assistant that started it, which may stop, steer, retry and rework it
   * without asking (ADR-0288 §13). Absent on a task a person made. Unindexed.
   */
  dispatchedBy?: AgentTaskDispatcher
  activeAttemptId?: string
  /**
   * When a person asked the running attempt to pause. Kept until that attempt
   * has stopped, so a pause that is not confirmed yet does not read as paused.
   */
  pauseRequestedAt?: number
  /** What the next attempt goes on from. That attempt takes it over when it begins. */
  nextAttempt?: AgentTaskContinuation
  latestAttemptNo: number
  /** Absent on tasks whose latest attempt began before it was recorded. Unindexed. */
  latestAttemptId?: string
  /** Why the latest attempt failed, as `AgentTaskAttempt.errorCode` says it. */
  lastErrorCode?: string
  /**
   * The start of the latest result, so a folded card shows it without reading
   * the attempts. Absent on tasks settled before it was recorded. Unindexed.
   */
  resultPreview?: string
  /** The latest attempt's `review`, for a folded card. Unindexed. */
  review?: AttemptReview
  comments: AgentTaskComment[]
  createdAt: number
  updatedAt: number
  revision: number
}

export type AgentTaskAttemptStatus =
  "queued" | "running" | "paused" | "review" | "completed" | "failed" | "cancelled" | "interrupted"

export interface AgentTaskAttempt {
  id: string
  taskId: string
  agentId: string
  attemptNo: number
  status: AgentTaskAttemptStatus
  sessionId?: string
  /** The model the turn was sent to, with the provider that served it. */
  model?: string
  providerId?: string
  schedulerExecutionId?: string
  /**
   * The execution run the attempt runs as (ADR-0288 §1), written with the
   * attempt. The run itself is missing when the attempt never got to start.
   * Absent on attempts from before every attempt had one.
   */
  executionRunId?: string
  result?: string
  errorCode?: string
  errorMessage?: string
  /**
   * How the attempt's agent turn ended (ADR-0264 §5): `completed`, or the
   * ceiling, stop or failure reason `classifyTurnResult` names
   * (`error_max_turns`, `max_tokens`, `api_error`, …). Only `completed` makes
   * the attempt a success. Absent when the turn never produced a result
   * (it failed to start, or was cancelled) and on attempts settled before it
   * was recorded.
   */
  finishReason?: string
  /** The attempt ended before any agent was sent anything. */
  unsent?: true
  /** Set when the attempt handed a result over. Absent on attempts from before it was recorded. */
  review?: AttemptReview
  /** What was decided about this attempt's result (ADR-0288 §3). */
  verdict?: ResultVerdict
  /**
   * The earlier attempt this one goes on from. `newConversation`: that
   * attempt's conversation had been deleted, so this one opened another.
   */
  continues?: AgentTaskContinuation & { newConversation?: true }
  createdAt: number
  startedAt?: number
  completedAt?: number
  updatedAt: number
}
