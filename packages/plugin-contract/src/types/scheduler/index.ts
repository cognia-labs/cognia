/**
 * Scheduler Type Definitions
 * Types for scheduled tasks, cron expressions, and task execution
 */

import type {
  BuiltinToolsConfig,
  SendOptions,
} from "@cognia/plugin-contract/types/agent-config/index"
import type { AcpPermissionMode } from "../agent/external-agent"
import type { GoalConfig } from "../goal"
import type { IssuePriority } from "../issues"
import type { TaskExecutionPhase } from "./execution-phases"

// Task trigger types
export type TaskTriggerType = "cron" | "interval" | "once" | "event"

// Task types that can be scheduled. Every variant listed here either has a
// registered executor (see `lib/scheduler/executors/index.ts` and the
// subsystem executors it names) or is one of the two DEPRECATED variants that
// stay in the enum only so persisted rows keep type-checking:
//   - `sync`          → deprecated: never had a backing system in cognia-next
//   - `ai-generation` → deprecated: fully overlapped by `chat`
// Deprecated rows are auto-paused at scheduler init and cannot be created
// (`lib/scheduler/host-support.ts:DEPRECATED_TASK_TYPES`). Which types can run
// on which host is declared in `TASK_TYPE_HOST_REQUIREMENTS` in the same
// module — executors no longer branch on `isTauri()`.
export type ScheduledTaskType =
  // Runs a published visual workflow via `executeDeployedWorkflow`
  // (`lib/scheduler/executors/workflow-executor.ts`).
  | "workflow"
  | "agent"
  /** @deprecated no executor; kept for persisted rows only. */
  | "sync"
  | "backup"
  | "custom"
  | "plugin"
  | "script"
  | "background-command"
  | "monitor"
  // Diagnostic executor that echoes its payload — validates the trigger chain
  // end-to-end (`lib/scheduler/executors/test-executor.ts`).
  | "test"
  /** @deprecated no executor; use `chat`. Kept for persisted rows only. */
  | "ai-generation"
  | "chat"
  // Pushes a message into a bound IM conversation through the governed
  // outbound queue (`lib/scheduler/executors/im-push-executor.ts`).
  | "im-push"
  | "skill"
  | "external-agent"
  // Built-in multi-agent runs (ADR-0022 / 0045). Executors registered in
  // `lib/scheduler/executors/index.ts` drive a whole Agent Team run, a
  // self-driving Goal loop, or an AgentPlan execution from a schedule.
  | "agent-team"
  | "goal"
  | "plan"
  // Fires one installed Bot's timed trigger (`schedule`, `poll` or
  // `derivedState`). Registered in `lib/scheduler/executors/index.ts`; see
  // `lib/scheduler/executors/bot-executor.ts`.
  | "bot"
  // Twin subsystem registers `"twin"` via `registerTaskExecutor` in
  // `lib/scheduler/executors/twin-executor.ts`. Surfaced here so cron-
  // driven Twin ingest/distill rows are typed properly across the codebase.
  | "twin"
  // Connector subsystem registers two task-types via `registerTaskExecutor`
  // in `lib/connectors/scheduled-outbound.ts`. Listed here so connector rows
  // in the same `tasks` Dexie store are typed properly across the codebase.
  | "connection:scheduled:digest"
  | "connection:outbound:send"
  // One persisted daily clock fans out the three connector retention sweeps
  // through an event trigger. These remain scheduler task types rather than
  // growing TaskTriggerType with subsystem-specific timer variants.
  | "connection:housekeeping:clock"
  | "connection:housekeeping:outbound-retention"
  | "connection:housekeeping:connector-retention"
  | "connection:housekeeping:callback-bindings"
  | "connection:housekeeping:execution-runs"
  | "connection:housekeeping:attachment-cache"
  // Usage-presence refresh (token-usage status on IM platforms) — registered
  // in `lib/connectors/presence/usage-status-runner.ts`.
  | "connection:presence:refresh"
  // GitHub issue mirror refresh for the `/issues` board — registered in
  // `lib/scheduler/executors/github-issue-sync-executor.ts`.
  | "github-issue-sync"
  // Dormant Host subscription renewal: no shipped provider registers a renewer (ADR-0246 P8).
  | "external-sync-renewal"
  // An issue wakeup: an event / condition / timer subscription scoped to one
  // issue that delivers an ordinary issue run when it fires. Authored by the
  // issue detail panel and the `issue.wakeup_*` skills, executed by
  // `lib/issues/wakeups/executor.ts` (payload: `IssueWakeupPayload`).
  | "issue-wakeup"
  // Attention Radar report — registered in
  // `lib/scheduler/executors/radar-report-executor.ts`.
  | "radar-report"
  // Free provider reachability and configured balance refresh only. The
  // executor is forbidden from scheduling paid generation/embedding jobs.
  | "provider-diagnostics-refresh"
  // Archives conversations idle longer than
  // `AppSettings.conversationArchive.autoArchiveAfterDays`. Installed at
  // scheduler init and executed by `lib/chat/auto-archive-schedule.ts`; a
  // paired client whose Host owns the sessions skips it.
  | "conversation-auto-archive"
  // Ends Files Trash items older than the retention window (ADR-0223).
  // Installed at scheduler init and executed by
  // `lib/files-library/trash-purge-schedule.ts`; a paired client whose Host
  // owns the data skips it.
  | "files-trash-purge"
  | "attachment-upload-cleanup"
  // Launches Harness Evolution runs queued from failed turns (ADR-0237).
  // Installed at scheduler init and executed by
  // `lib/harness/runtime/background.ts`; a paired client whose Host owns the
  // conversations skips it.
  | "harness-evolution-sweep"

// Task execution status
export type TaskExecutionStatus =
  "pending" | "running" | "completed" | "failed" | "cancelled" | "skipped"

export type TaskExecutionTriggerSource =
  "schedule" | "run-now" | "retry" | "event" | "dependency" | "catch-up" | "remote" | "backfill"

/**
 * What a task notification reports. `needs-approval` is raised in place of
 * `error` when a run stopped for want of an approver: it is gated by the same
 * `notification.onError` flag, but reads as "waiting on you" rather than
 * "broken". `conditions-unreadable` says that several starts in a row were
 * skipped because the task's run conditions could not be read.
 */
export type TaskEventType =
  | "start"
  | "progress"
  | "complete"
  | "error"
  | "needs-approval"
  | "auto-paused"
  | "conditions-unreadable"

/** Aggregate delivery outcome for a run's notifications (separate from execution status). */
export const TASK_DELIVERY_STATUSES = [
  "delivered",
  "queued",
  "partial",
  "failed",
  "skipped",
  "unknown",
] as const
export type TaskDeliveryStatus = (typeof TASK_DELIVERY_STATUSES)[number]

/** Per-channel notification delivery record attached to a `TaskExecution`. */
export interface TaskChannelDeliveryRecord {
  channel: NotificationChannel
  /**
   * `queued`: handed to the connector's outbound queue, which sends it from
   * there. The platform has not confirmed it; `outboundJobId` is where its
   * answer lands.
   */
  status: Exclude<TaskDeliveryStatus, "partial">
  targetId?: string
  eventType: TaskEventType
  attempts: number
  attemptedAt: number
  deliveredAt?: number
  httpStatus?: number
  outboundJobId?: string
  error?: string
  reason?: string
}

/**
 * Structured notification delivery ledger on an execution row. Keeps
 * execution success/failure cleanly separated from notification delivery
 * success/failure (EventBridge Scheduler pattern) and enables standalone
 * notification resend without re-running the task executor.
 */
export interface TaskExecutionDeliverySummary {
  status: TaskDeliveryStatus
  eventType: TaskEventType
  updatedAt: number
  resendCount?: number
  /** The definition authorized by the original notice. Older receipts without it are read-only. */
  actionTarget?: {
    taskId: string
    createdAt: string
    definitionRevision: string | null
  }
  channels: TaskChannelDeliveryRecord[]
}

export type TaskExecutionTerminalReason =
  | "completed"
  | "executor-failure"
  | "execution-error"
  | "execution-timeout"
  // The host was already running `maxConcurrentExecutions` executions when this
  // start came due. Distinct from `overlap-skipped`, which means *this* task was
  // busy: one is answered by the task's own overlap policy, the other by the
  // user's host-wide ceiling.
  | "concurrency-blocked"
  // Somebody asked for this run to stop, from the scheduler panel or through
  // the `schedule.cancel_run` skill. Distinct from `overlap-cancelled`, which
  // the scheduler does to itself when a newer start displaces a running one.
  | "user-cancelled"
  // A process this task spawned outlived its `maxRuntimeMs` and was killed.
  // Recorded against the task rather than against the execution that started
  // it, which settled long before.
  | "runtime-exceeded"
  | "retry-chain-active"
  | "missed-run-skipped"
  | "missed-run-coalesced"
  | "once-expired"
  | "retry-scheduled"
  | "retry-unavailable"
  | "overlap-skipped"
  | "overlap-cancelled"
  | "queue-expired"
  | "catchup-window-expired"
  | "manual-review-changed"
  | "max-runs-reached"
  | "ended"
  | "auto-paused"
  | "occurrence-skipped"
  | "condition-met"
  // The app restarted while this execution was still `running`/`pending`. Its
  // in-memory controller did not survive, so a boot reconcile cancels the
  // orphaned row instead of leaving it "running" forever (see
  // `SchedulerDatabase.interruptStaleExecutions`).
  | "interrupted-on-restart"
  // The executor refused to run because the host lacks a capability the task
  // type needs (`lib/scheduler/host-support.ts`); the execution `output`
  // carries the structured `hostSupport` reason.
  | "unsupported-on-host"
  // The task type is deprecated (`DEPRECATED_TASK_TYPES`); the scheduler
  // paused the task at init and wrote this row to explain why.
  | "deprecated-type"
  // The row is a placeholder for a task that moved to a paired host
  // (ADR-0224): something asked this machine to run it anyway, and it did not.
  // The host that owns it runs it; recorded so the refusal is visible.
  | "owned-elsewhere"
  // The device this task was moved here from has not been in contact for the
  // time its owner allowed (ADR-0275). A skipped start; runs resume by
  // themselves once contact is back.
  | "contact-lost"
  // The workspace the run belongs to (the task's, its pinned execution
  // context's, or its conversation's) is archived. Recorded as a skipped
  // start, never a failure, so it counts toward no auto-pause and the task
  // runs again once the workspace is restored.
  | "workspace-archived"
  // A run condition did not hold (`TaskRunCondition`), or could not be read:
  // "nothing changed" and "could not tell" are different answers. Skipped
  // starts, which spend none of the task's runs.
  | "no-new-commits"
  | "no-matching-issues"
  | "condition-unknown"
  | "condition-timeout"
  // No executor was registered for the task type when the run was due — even
  // after the boot registration grace period.
  | "executor-not-found"
  // A turn nobody was watching stopped at a permission wall: the unattended
  // responder denied a tool, or the owning workspace is untrusted and the run
  // had Restricted Mode's tools only. The execution `status` stays `failed`;
  // `output` carries `status: "needs_approval"`, the denials
  // (`needsApproval`) and any `workspaceTrust` restriction. Never retried: a
  // retry replays the same turn into the same wall (`isRetryableTerminalReason`).
  | "needs-approval"
  // An issue wakeup stopped itself (`types/issues/wakeup.ts`): a rule revisited
  // on one chain with no person in between, an event rule over its hourly cap,
  // or its issue finished. The task is `paused` and this names why, so the
  // board and the scheduler can say more than "paused".
  | "wakeup-paused-loop"
  | "wakeup-paused-rate"
  | "wakeup-paused-issue-closed"
  // An issue wakeup fired while a run was active that could not take the
  // input; it is held on the rule and delivered when that run settles.
  | "wakeup-deferred"
  // An issue wakeup fired but the run engines refused the issue (blocked,
  // no engine for the assignee, …). The refusal is in the execution output.
  | "wakeup-refused"
  // An agent task's turn ended without finishing its work: a turn or budget
  // ceiling, a reply cut at the token limit or refused, or a stop
  // (`classifyTurnResult`). `output.turnOutcome` names which. Never retried: a
  // retry replays the same turn into the same ceiling.
  | "turn-incomplete"
  // The run finished its work and a person turned the result down (ADR-0288).
  // What follows the run is told it failed, for this reason.
  | "result-rejected"
  // The downstream agent timed out or lost control after the prompt may
  // already have been accepted. Never retried automatically: re-dispatching
  // risks running side effects twice on the target agent. A restart that
  // interrupted a run whose instruction was sent ends it with this too.
  | "delivery-uncertain"
  // The agent finished its work, and saving the result or settling its
  // workspace failed until the retries of that step ran out (ADR-0288). Never
  // retried: a retry would do the work a second time.
  | "result-not-saved"

/**
 * Terminal reasons an executor returns for a run whose retry would only
 * replay the same outcome, paying for it again.
 */
const NON_RETRYABLE_TERMINAL_REASONS: ReadonlySet<string> = new Set<TaskExecutionTerminalReason>([
  "retry-unavailable",
  "needs-approval",
  // A retry of a wakeup pause would pause again, and a retried refusal would
  // meet the same verdict; both only spend the fire budget.
  "wakeup-paused-loop",
  "wakeup-paused-rate",
  "wakeup-paused-issue-closed",
  "wakeup-refused",
  "turn-incomplete",
  "delivery-uncertain",
  "result-not-saved",
])

/**
 * Whether a failed run with this executor-supplied reason may spend the task's
 * `maxRetries` budget. A reason the executor did not supply (`undefined`, the
 * generic `executor-failure` path) stays retryable.
 */
export function isRetryableTerminalReason(
  reason: TaskExecutionTerminalReason | string | undefined
): boolean {
  return reason === undefined || !NON_RETRYABLE_TERMINAL_REASONS.has(reason)
}

/**
 * How a due fire interacts with an already-running execution of the same task.
 * Mirrors Temporal Schedule overlap policies:
 * - `allow`           start regardless (ALLOW_ALL)
 * - `skip`            drop the new start (SKIP)
 * - `queue-one`       keep at most one pending start, newest wins (BUFFER_ONE)
 * - `queue-all`       FIFO-buffer starts up to `maxQueueSize` (BUFFER_ALL)
 * - `cancel-previous` abort the running execution, then start (CANCEL_OTHER)
 */
export type TaskOverlapPolicy = "allow" | "skip" | "queue-one" | "queue-all" | "cancel-previous"

/**
 * How recurring slots missed during downtime or sleep are handled (mirrors
 * Temporal Schedule catch-up policies):
 * - `skip`        drop missed slots and advance directly to the next future slot
 * - `latest`      coalesce fresh missed slots inside `catchupWindowMs` to the newest single slot
 * - `bounded-all` replay fresh missed slots oldest-first up to `maxMissedRuns`
 */
export type TaskMissedRunPolicy = "skip" | "latest" | "bounded-all"

export interface TaskMissedSummary {
  startAt?: number
  endAt?: number
  at: number
  policy: TaskMissedRunPolicy
  missedCount: number
  /** The count stopped at its cap: at least this many slots were missed. */
  missedCountIsLowerBound?: boolean
  replayedCount: number
  expiredCount: number
  skippedCount: number
  reason?: "missed-run-skipped" | "catchup-window-expired" | "missed-run-coalesced"
}

// Task status
export type ScheduledTaskStatus = "active" | "paused" | "disabled" | "expired"

/** Provenance used to scope agent/plugin mutations to tasks they created. */
export interface ScheduledTaskCreator {
  kind: "user" | "agent" | "plugin"
  /** Required for agent-authored tasks; identifies the owning chat session. */
  sessionId?: string
  /** Optional plugin id for plugin-authored tasks. */
  pluginId?: string
}

/**
 * Notification channels a task can request.
 *
 * `desktop` / `toast` / `im` are all delivered by the Unified Notification
 * Center (ADR-0042) — this union is the scheduler's own vocabulary and MUST stay
 * mappable onto `types/notifications`'s `NotificationChannel`. `im` was missing
 * for a long time even though the center, the delivery implementation
 * (`lib/notifications/im-deliver.ts`) and the per-conversation opt-in all
 * existed: the narrower union here was the only thing blocking it, so a task
 * result could not reach a chat window without authoring a second
 * `connection:*` task by hand.
 *
 * `webhook` is different — a scheduler-owned outbound HTTP integration, not a
 * user-facing notification, dispatched directly.
 */
export type NotificationChannel = "desktop" | "toast" | "webhook" | "im" | "none"

export type BackupTaskType = "full" | "sessions" | "settings" | "plugins" | "all"

/**
 * Backup targets. `local` / `webdav` / `github` / `googledrive` have wired
 * uploaders (`lib/data/destinations/`); `all` = local + every remote.
 * `convex` is DEPRECATED — kept only so persisted rows keep type-checking;
 * the executor refuses it with a clear message and the UI never offers it.
 */
/** Plugin destinations require an active frontend/hybrid runtime; P9 exposes the runtime matrix. */
export type BackupDestination =
  "local" | "webdav" | "github" | "googledrive" | "convex" | "all" | `plugin:${string}/${string}`

export interface BackupSelectionOptions {
  includeSessions?: boolean
  includeSettings?: boolean
  includeArtifacts?: boolean
  includeIndexedDB?: boolean
}

export interface BackupTaskPayload extends Record<string, unknown> {
  backupType?: BackupTaskType
  destination?: BackupDestination
  options?: BackupSelectionOptions
}

/**
 * Payload for `workflow` tasks — runs a published visual workflow through the
 * canonical admission ingress (`executeDeployedWorkflow`,
 * `lib/workflow/runtime/execution-authority.ts`) with
 * `entrypoint: "schedule"` / `triggeredBy.source: "schedule"`. The workflow
 * must have an active deployment in `environment` (default `production`).
 */
export interface WorkflowTaskPayload extends Record<string, unknown> {
  /** Required. Id of the workflow (`workflows` table). */
  workflowId: string
  /** Deployment environment; defaults to `production`. */
  environment?: string
  /** Trigger input handed to the run as its payload. */
  inputs?: unknown
  /**
   * Trigger node to enter through. When set, the run is admitted with
   * `triggerKind: "trigger.cron"` bound to this node; when omitted the run
   * enters through the manual trigger.
   */
  triggerId?: string
  /**
   * Names the work, so a slot reached twice joins its run instead of starting
   * a second one. Scoped to the slot for a recurring task and used as it is for
   * a `once` task. Defaults to the task itself. A retry is a new run.
   */
  idempotencyKey?: string
}

/**
 * Payload for `im-push` tasks — pushes a message into an already-bound IM
 * conversation through the governed outbound queue
 * (`lib/scheduler/executors/im-push-executor.ts`). Exactly one of `text` /
 * `segments` is required; `text` is wrapped as a single text segment.
 * `adapterId` is derived from the persisted conversation delivery target, so
 * the payload only names the conversation.
 */
export interface ImPushTaskPayload extends Record<string, unknown> {
  /** Required. Canonical connector conversation key. */
  conversationKey: string
  /** Plain-text body (wrapped into one text segment). */
  text?: string
  /** Pre-built rich segments; takes precedence over `text` when both are set. */
  segments?: import("../connectors/segment").MessageSegment[]
  /**
   * Names the message, so a retry never sends it twice. Scoped to the occurrence
   * for a recurring task and used as it is for a `once` task. Defaults to the task.
   */
  idempotencyKey?: string
}

/**
 * Payload for `test` tasks — a diagnostic executor that proves the trigger →
 * execution → notification chain without side effects. `echo` is copied into
 * the execution output, `delayMs` sleeps (abortable) before completing, and
 * `failWith` makes the run fail with that message so error notifications and
 * retry policies can be exercised deliberately.
 */
export interface TestTaskPayload extends Record<string, unknown> {
  echo?: unknown
  delayMs?: number
  failWith?: string
}

/**
 * Result contract every task executor returns. `terminalReason` is optional
 * and lets an executor override the scheduler's default mapping
 * (`completed` / `executor-failure`) with a structured reason — used by the
 * host gate (`unsupported-on-host`) and by unattended turns that stopped for
 * want of an approver (`needs-approval`, which the scheduler never retries).
 */
export interface TaskExecutorResult {
  success: boolean
  /** The work is done and a person decides about it: what follows waits for that. */
  acceptance?: "pending"
  output?: Record<string, unknown>
  error?: string
  terminalReason?: TaskExecutionTerminalReason
  /** False when the work must not be done a second time, whatever retries the task has left. */
  retryable?: boolean
  /** What became of a notice the executor sent itself, kept on the execution. */
  delivery?: TaskExecutionDeliverySummary
}

export type ScheduledTaskPayload =
  | Record<string, unknown>
  | BackupTaskPayload
  | TestTaskPayload
  | WorkflowTaskPayload
  | ImPushTaskPayload
  | BackgroundCommandTaskPayload
  | MonitorTaskPayload
  | ChatLikeTaskPayload
  | AgentTaskPayload
  | SkillTaskPayload
  | ExternalAgentTaskPayload
  | AgentTeamTaskPayload
  | GoalTaskPayload
  | PlanTaskPayload

export interface BackgroundCommandTaskPayload extends Record<string, unknown> {
  command: string
  cwd: string
  label?: string
  /**
   * Kill the spawned process once it has run this long.
   *
   * Opt-in, with no default. The point of `background-command` is work that
   * outlives its execution, so a scheduler that killed a long job at some
   * invented hour would be worse than the runaway it prevents. The Host gets
   * the limit with the start and stops the process itself, within seconds of
   * it, also after the task was deleted or its limit raised. The execution
   * timeout does not apply: it bounds a run that has already finished by the
   * time the command is still going.
   */
  maxRuntimeMs?: number
}

export interface MonitorTaskPayload extends Record<string, unknown> {
  condition: import("../../lib/jobs/background-jobs").BackgroundMonitorCondition
  /** ISO date or epoch milliseconds. Omit to keep the watch until it settles. */
  expiresAt?: string | number
  label?: string
}

/**
 * Common payload shape for any task that drives a Claude turn through the
 * sidecar (chat / agent / skill). Mirrors the knobs `resolveSendOptions`
 * already understands so a scheduled run reaches feature parity with an
 * interactive turn (character / agent mode / skills / tools / MCP / built-in
 * tools / permission mode / additional dirs / max turns / effort / resume).
 *
 * The executor hands the capability knobs to `resolveSendOptions` as one
 * capability grant (`buildSchedulerCapabilityGrant` in
 * `lib/scheduler/executors/index.ts`), so the tool filter, Restricted Mode and
 * the finalizer clamp them like the agent's own settings. Additions join the
 * resolved sets; denials and `permissionMode` only ever narrow. Leave a field
 * undefined to defer to the resolved value.
 */
export interface ChatLikeTaskPayload extends Record<string, unknown> {
  /** Required. The user-turn content sent to the sidecar. */
  prompt: string
  /** Append to an existing session instead of creating a new one. */
  sessionId?: string
  /** Title used when the executor creates a new session for this run. */
  sessionTitle?: string
  /** When set, the scheduler creates a `kind: "team"` session bound to this team. */
  teamId?: string
  /**
   * Uses the same durable execution identity as an interactive chat. A
   * managed-worktree request is mandatory for unattended setup: scheduled
   * runs may retry initialization, but never bypass a failed setup script.
   */
  executionContext?: import("../execution-context").SessionExecutionContext

  /**
   * Model for this run. Heads the model chain. Without `provider` one is
   * derived for it rather than kept from the character.
   */
  model?: string
  /** The provider that serves `model`. */
  provider?: string
  /**
   * Apply a specific built-in or custom agent mode to this run.
   * - undefined → fall through to `useAgentRuntimeStore.modeId` at run time
   * - null      → opt OUT of mode application entirely (raw character + skills)
   * - string    → look up by id in built-in then custom mode registries
   */
  agentModeId?: string | null
  /**
   * Permission cap for this run. It can lower the mode the character / session
   * / app chain resolved, never raise it.
   */
  permissionMode?: SendOptions["permissionMode"]
  /** Tools to UNION onto the resolved allowedTools whitelist (still clamped). */
  allowedTools?: string[]
  /** Tools to ADD to the resolved deny list. Never replaces the resolved denials. */
  disallowedTools?: string[]
  /**
   * Exactly these MCP servers, drawn from the ones enabled in the task's
   * workspace (an id that is not enabled is ignored). `[]` means none.
   */
  mcpServerIds?: string[]
  /** Extra directories the SDK may read from (UNIONED with resolved value). */
  additionalDirectories?: string[]
  /** Patches `appSettings.builtinTools` for this run only. */
  builtinTools?: Partial<BuiltinToolsConfig>
  /** Appended to the system prompt (sidecar `appendSystemPrompt`). */
  appendSystemPrompt?: string
  /** Hard cap on agentic turns inside the SDK invocation. */
  maxTurns?: number
  /** SDK effort level. */
  effort?: SendOptions["effort"]
  /** Skill ids to disable for this run, in addition to `session.disabledSkillIds`. */
  disabledSkillIds?: string[]
  /**
   * What this unattended run may do without a person (ADR-0224 A7). Each class
   * can only be lowered from the host's ceiling: sandboxed workspace work runs,
   * outbound messages, secret use and host configuration ask a person (and
   * park the run until someone answers). Absent means the ceiling.
   */
  permissionProfile?: import("@cognia/plugin-contract/types/agent-config/index").UnattendedPermissionProfileV1
}

/** Payload for `agent` task type — a chat-like turn bound to a specific character. */
export interface AgentTaskPayload extends ChatLikeTaskPayload {
  /** Required. The character (a.k.a. agent persona) that drives the reply. */
  characterId: string
  /** Optional durable single-Agent board card owning this execution attempt. */
  agentTaskId?: string
  /**
   * The execution run each attempt runs under (ADR-0264 §5). Set, an attempt
   * is a child run of it: the parent's stop and authority reach the turn, and
   * an attempt whose parent ended does not start.
   */
  parentRunId?: string
}

/**
 * Payload for `skill` task type — a chat-like turn that activates one
 * additional skill for the run. The character's own `skillIds` still apply.
 */
export interface SkillTaskPayload extends ChatLikeTaskPayload {
  /** Required. Skill to enable on top of the character's skill set. */
  skillId: string
}

/**
 * Payload for `external-agent` task type — drives an ACP agent (Claude
 * Desktop / Cursor / Codex / Gemini / …). Uses
 * `lib/ai/agent/external/manager.ts:executeOnExternalAgent` under the hood.
 */
export interface ExternalAgentTaskPayload extends Record<string, unknown> {
  /** Required. The user-turn content sent to the external agent. */
  prompt: string
  /** Required. ExternalAgentConfig.id of the configured ACP agent. */
  agentId: string
  /** ACP permission mode override (defaults to the agent's configured mode). */
  permissionMode?: AcpPermissionMode
  /** Working directory for the ACP session. */
  cwd?: string
  /** Per-task timeout (ms). When omitted, falls back to task.config.timeout. */
  timeoutMs?: number
}

/**
 * Payload for `agent-team` task type — runs a whole Agent Team to its end
 * through the one launch seam, `startSquadRun` (ADR-0022, ADR-0252 §5). The
 * team must already exist in the team store (live teams are not persisted
 * across an app restart — schedule a team only within a running session, or
 * persist its definition first).
 */
export interface AgentTeamTaskPayload extends Record<string, unknown> {
  /** Required. The id of an existing AgentTeam to run. */
  teamId: string
  /** Force ultracode orchestration for this run (defaults to the team's autoMode). */
  ultracode?: boolean
}

/**
 * Payload for `goal` task type — creates a self-driving `/goal` in a fresh (or
 * supplied) background session and drives its turn loop to terminal headlessly
 * (ADR-0019). Bounded by the goal's own exit conditions (turns / budget /
 * timeout / judge). The objective is PII-redacted before it reaches the model.
 */
export interface GoalTaskPayload extends Record<string, unknown> {
  /** Required. The objective the goal pursues (redacted before model use). */
  objective: string
  /** Character (agent persona) that drives the loop. */
  characterId?: string
  /** Append to an existing session instead of creating a fresh background one. */
  sessionId?: string
  /** Title used when the executor creates a new session for this run. */
  sessionTitle?: string
  /** Per-goal config overrides (maxTurns / maxTokens / timeoutMs / judge…). */
  config?: Partial<GoalConfig>
  /** What the goal's unattended turns may do without a person (ADR-0224 A7). */
  permissionProfile?: import("@cognia/plugin-contract/types/agent-config/index").UnattendedPermissionProfileV1
}

/**
 * Payload for `plan` task type — executes an existing AgentPlan via
 * `getPlanRuntime().runPlan` (ADR-0045). Plans persist in Dexie, so `planId`
 * survives an app restart.
 */
export interface PlanTaskPayload extends Record<string, unknown> {
  /** Required. The id of an approved/paused AgentPlan to run. */
  planId: string
  /** When true, a step failure triggers a capped auto-replan (needs an LLM client). */
  replanOnFailure?: boolean
}

/**
 * Cron expression parts for validation and display.
 *
 * `seconds` is optional and only populated for 6-field expressions (the
 * OCPS/`cron-parser@5` "seconds minute hour dom month dow" form). 5-field
 * expressions leave it `undefined`, so existing 5-field round-trips through
 * `parseCronExpression` → `formatCronExpression` stay byte-identical.
 */
export interface CronParts {
  /** Optional leading seconds field (6-field expressions only). */
  seconds?: string
  minute: string
  hour: string
  dayOfMonth: string
  month: string
  dayOfWeek: string
}

/**
 * Cron preset for quick selection
 */
export interface CronPreset {
  id: string
  label: string
  labelZh: string
  expression: string
  description: string
}

/** One-shot override for the next scheduled occurrence only (never mutates the recurring cadence). */
export interface TaskNextRunOverride {
  /** The overridden instant to run instead of the regular next slot. */
  runAt: Date
  /** The original recurring slot this override replaced, so regular cadence resumes after it. */
  replacesSlot?: Date
}

/** How the work a completion event tells about ended. */
export const TASK_EVENT_OUTCOMES = ["success", "failure", "cancelled"] as const
export type TaskEventOutcome = (typeof TASK_EVENT_OUTCOMES)[number]

/**
 * Task trigger configuration
 */
export interface TaskTrigger {
  type: TaskTriggerType
  /** Cron expression (for 'cron' type) */
  cronExpression?: string
  /** Interval in milliseconds (for 'interval' type) */
  intervalMs?: number
  /** Specific time to run (for 'once' type) */
  runAt?: Date
  /** Event type to listen for (for 'event' type) */
  eventType?: string
  /** Event source filter */
  eventSource?: string
  /**
   * Which outcomes of a completion event run the task (for 'event' type).
   * Absent: only a success. An event that tells no outcome is not filtered.
   */
  outcomes?: TaskEventOutcome[]
  /** Timezone for cron expressions */
  timezone?: string
  /** Task IDs that must complete successfully before this task runs */
  dependsOn?: string[]
  /**
   * Max random delay (ms) added to the *armed* fire time of cron/interval
   * triggers to avoid thundering herds. The canonical slot (`nextRunAt`,
   * `scheduledFor`, missed-run math) is never jittered.
   */
  jitterMs?: number
  /**
   * Calendar dates (`YYYY-MM-DD`, evaluated in `timezone` or host local zone)
   * on which recurring cron/interval occurrences are skipped (holidays / blackouts).
   */
  excludedDates?: string[]
  /** One-shot rescheduled next occurrence; cleared automatically once that occurrence runs or is skipped. */
  nextRunOverride?: TaskNextRunOverride
}

/**
 * Task notification configuration
 */
export interface TaskNotificationConfig {
  /** Notify when task starts */
  onStart: boolean
  /** Notify when task completes successfully */
  onComplete: boolean
  /** Notify when task fails */
  onError: boolean
  /**
   * Notify while the run is still going. Raised by
   * `lib/scheduler/execution-progress.ts` when an executor reports mid-run
   * progress — today only `plugin` tasks have a reporter
   * (`PluginTaskContext.reportProgress`), so a type with no reporter simply
   * never fires it. Rate-limited per execution (see
   * `PROGRESS_NOTIFY_INTERVAL_MS`).
   */
  onProgress?: boolean
  /** Notification channels to use */
  channels?: NotificationChannel[]
  /** Webhook URL for webhook notifications */
  webhookUrl?: string
  /**
   * Where the `im` channel delivers. Layer 1 of two: when unset (or when the
   * conversation no longer resolves) delivery falls back to the global ops
   * channel in `AppSettings.schedulerNotifications.fallbackConversationKey`, so
   * a failing task can still reach someone after its original chat is gone.
   *
   * Only the conversation key is stored. The adapter is derived from the bound
   * session's `platformBinding` at delivery time (`im-deliver.ts`) — persisting
   * it here too would be a second source of truth that goes stale when a
   * conversation is re-bound to another bot.
   *
   * Tasks authored from IM get this filled in with their originating
   * conversation. Serialized inside the task's `notification` JSON blob, so
   * adding it needs no Dexie version.
   */
  imTarget?: { conversationKey: string }
  /**
   * When `true`, successful runs whose normalized output matches the previous
   * successful run's digest suppress their completion notification (recording
   * delivery status `"skipped"` with reason `"unchanged"`). Errors still notify.
   */
  notifyOnlyOnChange?: boolean
  /**
   * The pet's "task is due" reminder (Notification Center + functional toast +
   * OS, plus the one-shot flourish). `false` mutes it for this task — the run
   * still happens and the `onStart`/`onComplete`/`onError` notifications are
   * unaffected. Absent means on, so rows that predate the flag keep reminding.
   * Only meaningful for due-time triggers (`cron`/`interval`/`once`); `event`
   * tasks never become due.
   */
  dueReminder?: boolean
}

/**
 * Declarative stop condition for condition-monitoring schedules: automatically
 * pauses the task with terminal reason `"condition-met"` once satisfied.
 */
export interface TaskStopCondition {
  /**
   * - `output-matches`: pause once serialized output matches `pattern` (substring or `/regex/flags`)
   * - `output-changed`: pause once output differs from the previous successful baseline
   * - `on-success`: pause after `matchCount` successful runs
   */
  mode: "output-matches" | "output-changed" | "on-success"
  /** Substring or `/regex/flags` tested against execution output (for `output-matches`). */
  pattern?: string
  /** Number of matching checks required before stopping (defaults to 1). */
  matchCount?: number
}

/**
 * Which issues a `matching-issues` condition counts: the filter a view had
 * when it was picked, copied so that the condition reads the same on every
 * device the task may run on. An absent or empty field keeps every issue.
 */
export interface TaskIssueFilter {
  /** Text in the identifier, title or description. */
  query?: string
  labelIds?: string[]
  priorities?: IssuePriority[]
  /** `human:self`, `agent:<characterId>`, `team:<squadId>` and the like. */
  assignees?: string[]
  /** Where the issue comes from: `local`, `github`, `collab` and so on. */
  sources?: string[]
  issueProjectIds?: string[]
  cycleIds?: string[]
}

/**
 * Asked before an automatic start takes a workspace or reaches a model
 * (ADR-0288 §16). Reads only what is on this device. When several are set, all
 * must hold.
 *
 * - `new-commits`: the workspace's current branch has a commit the last
 *   successful run did not see. The first run has nothing to compare and starts.
 * - `matching-issues`: an open issue of the workspace is in this view.
 */
export type TaskRunCondition =
  | { kind: "new-commits" }
  | {
      kind: "matching-issues"
      /** `all`, `assigned`, `created` or `my-agents`. */
      viewId: string
      filter?: TaskIssueFilter
    }

/** What a task's run conditions remember between starts. */
export interface TaskConditionState {
  /** The newest commit the last successful run saw. */
  seenCommit?: string
  /** Starts in a row whose conditions could not be read. */
  undecided?: number
}

/** Last-known condition-monitoring state persisted on the task row. */
export interface TaskMonitorState {
  lastOutputDigest?: string
  lastOutputPreview?: string
  lastChanged?: boolean
  lastChangedAt?: number
  lastCheckedAt?: number
  stopConditionMatches?: number
}

/**
 * Task execution configuration
 */
export interface TaskExecutionConfig {
  /** Maximum execution time in milliseconds */
  timeout: number
  /** Number of retry attempts on failure */
  maxRetries: number
  /** Base delay between retries in milliseconds (used with exponential backoff) */
  retryDelay: number
  /** Maximum retry delay in milliseconds (caps exponential backoff) */
  maxRetryDelay?: number
  /**
   * Whether to run missed executions on startup.
   * Kept in sync with `missedRunPolicy` (`"skip"` → `false`, `"latest"` /
   * `"bounded-all"` → `true`) for persisted-task backwards compatibility.
   */
  runMissedOnStartup: boolean
  /** Explicit catch-up strategy applied to missed recurring slots. */
  missedRunPolicy?: TaskMissedRunPolicy
  /** Maximum number of missed executions to run */
  maxMissedRuns?: number
  /**
   * Whether to allow concurrent executions.
   * @deprecated Superseded by `overlapPolicy`; kept for persisted-task
   * back-compat (`true` → "allow", `false` → "skip"). The scheduler reads
   * `overlapPolicy` first.
   */
  allowConcurrent?: boolean
  /** Overlap policy applied when a fire collides with a running execution. */
  overlapPolicy?: TaskOverlapPolicy
  /** Max buffered starts for `queue-all` (overflow is dropped as "overlap-skipped"). */
  maxQueueSize?: number
  /**
   * Max age (ms) a durably queued start remains eligible to run after a restart.
   * Defaults to 1 hour (`DEFAULT_QUEUED_START_TTL_MS`); older queued starts
   * settle as `skipped` with terminal reason `queue-expired`.
   */
  queueRetentionMs?: number
  /** Auto-expire the task after this many total runs (failures count). */
  maxRuns?: number
  /** Auto-pause the task after this many consecutive terminal failures. */
  pauseAfterConsecutiveFailures?: number
  /**
   * Time window (ms) for catch-up: missed slots older than this are skipped
   * with reason "catchup-window-expired" instead of being re-run.
   */
  catchupWindowMs?: number
  /** Auto-pause the task with `condition-met` once this monitoring condition holds. */
  stopCondition?: TaskStopCondition
  /**
   * An automatic start runs only while all of these hold, and is recorded as
   * skipped otherwise. A person's own start, a backfill and a retry go ahead.
   */
  conditions?: TaskRunCondition[]
}

/**
 * OS-level promotion record (desktop only). While present, the app scheduler
 * does NOT arm this task itself: the OS scheduler (launchd / Task Scheduler /
 * systemd) fires an `open_url` action for `cognia://scheduler/task/<id>?run=<token>`,
 * the desktop deep-link handler verifies `token` and runs the task through
 * the normal execution path (`triggerSource: "run-now"`). Un-promoting deletes
 * the OS task and re-arms the app trigger. Serialized inside the task row as
 * JSON, so it needs no SchedulerDB version bump.
 */
export interface ScheduledTaskPromotion {
  registrationIdentity?: string
  /** Native registration a pending pause or resume was authorized to change. */
  pendingRegistrationRevision?: string
  desiredEnabled?: boolean
  confirmedEnabled?: boolean
  syncError?: string
  /** OS scheduler task id (`SystemTaskId`). */
  systemTaskId: string
  /**
   * Random secret embedded in the wake-up deep link. Only a link carrying this
   * exact token may run the task; a plain `cognia://scheduler/task/<id>` link
   * (e.g. from a web page) only navigates. Never shown in the UI.
   */
  token: string
  promotedAt: Date
  /** OS backend that holds the task (`launchd` / `Task Scheduler` / `systemd`). */
  backend?: string
}

/**
 * Scheduled task definition
 */
/**
 * Where a task came from when it was not authored on this machine.
 *
 * An import used to leave no trace: a task that arrived from a file or from
 * another device looked exactly like one written here, so nobody could tell
 * why it existed or which migration created it (ADR-0224).
 */
export type ScheduledTaskProvenance = import("../placement/item-owner").ItemProvenance

export interface ScheduledTaskContactLease {
  /** `null` once the device turned the pause off: nothing lapses. */
  windowMs: number | null
  /** Epoch ms on the host's own clock. */
  renewedAt: number
  /**
   * When the device wrote the change this answers, on the device's clock. It
   * only orders that device's own requests: one that arrives after a newer one
   * was applied is answered and ignored.
   */
  sentAt?: number
}

export interface ScheduledTask {
  definitionRevision?: string
  processRevision?: string
  intervalAnchorMs?: number
  missedSummary?: TaskMissedSummary
  id: string
  name: string
  description?: string
  type: ScheduledTaskType
  trigger: TaskTrigger
  payload?: ScheduledTaskPayload
  config: TaskExecutionConfig
  notification: TaskNotificationConfig
  status: ScheduledTaskStatus
  /**
   * Who authored this task. Rows created before scheduler schema v3 are
   * backfilled to `{ kind: "user" }`.
   */
  createdBy?: ScheduledTaskCreator
  /**
   * Owning workspace — a SOFT foreign key onto the main database's `projects`
   * table, which this database cannot reference (the scheduler has its own
   * Dexie instance on purpose).
   *
   * A schedule belongs to the work it was set up for. Without this it had only
   * a free-text `cwd` in its payload, so it could not be listed per workspace,
   * could not resolve its execution root the way an interactive turn does, and
   * fired against whatever directory the string happened to name.
   *
   * Undefined on rows that predate scheduler schema v5 and have no owning
   * session to inherit from — treated as "belongs to every workspace" rather
   * than guessed at, since a guess would silently rebind someone's schedule.
   */
  projectId?: string
  /** Tags for categorization */
  tags?: string[]
  /** Auto-expire the task once this instant passes (checked lazily at arm/fire). */
  endAt?: Date
  /** Present while the task is promoted to the OS scheduler (desktop only). */
  promotion?: ScheduledTaskPromotion
  /**
   * Which machine arms and fires it (ADR-0224). Absent defers to the global
   * timing authority; `remote-host` marks a disabled placeholder for a task
   * that moved to a paired host. Written only by the ownership paths
   * (`lib/scheduler/task-ownership.ts`), never by a plain update.
   */
  owner?: import("../placement/item-owner").ItemOwner
  /** Set when the task arrived from elsewhere instead of being authored here. */
  provenance?: ScheduledTaskProvenance
  /**
   * On a host, for a task moved to it: starts nothing once the device it came
   * from has not renewed this for `windowMs` (ADR-0275).
   */
  contactLease?: ScheduledTaskContactLease
  /** Forward chain: tasks fired (fire-and-forget) after a successful run. */
  onSuccessTaskIds?: string[]
  /** Forward chain: tasks fired (fire-and-forget) after a terminal failure. */
  onFailureTaskIds?: string[]
  /** Consecutive terminal failures since the last success (drives auto-pause). */
  consecutiveFailures?: number
  /** Last-known output digest and match count for change-notification / stop conditions. */
  monitorState?: TaskMonitorState
  monitorRevision?: string
  /** What `config.conditions` remembers. Written by the scheduler only. */
  conditionState?: TaskConditionState
  /**
   * How many times a person has edited this task (`updateTask` with
   * `source: "user"`). Agent, plugin and system writes leave it alone. It is
   * the instruction epoch of the task's unattended runs for the outbound
   * policy engine (ADR-0239): a person's edit is a new instruction, an
   * agent's is not. Absent means 0.
   */
  humanRevision?: number
  /**
   * The Host's record that the local person created, edited or turned on this
   * task (ADR-0243): its runs act for them. Absent when nobody proved it, and
   * withdrawn when anyone else changes what the task does. `createdBy` is only
   * a label. Written by `lib/scheduler/local-authorization.ts`.
   */
  authorizedBy?: { kind: "local-person" }
  /** Last execution time */
  lastRunAt?: Date
  /** Next scheduled execution time */
  nextRunAt?: Date
  /** Total number of executions */
  runCount: number
  /** Number of successful executions */
  successCount: number
  /** Number of failed executions */
  failureCount: number
  /** Last error message */
  lastError?: string
  /** Most recent terminal outcome reason */
  lastTerminalReason?: TaskExecutionTerminalReason | string
  /** Timestamp of most recent terminal outcome */
  lastTerminalAt?: Date
  createdAt: Date
  updatedAt: Date
}

/** The chain a run belongs to: the execution it began with and every task in it, this one last. */
export interface TaskCause {
  rootExecutionId: string
  ancestors: readonly string[]
}

/** What a person decided about the work of a run, where one is asked. */
export type TaskExecutionAcceptance = "pending" | "accepted" | "rejected"

/**
 * Task execution record
 */
export interface TaskExecution {
  /** What led to this run. Absent on runs from before it was recorded. */
  cause?: TaskCause
  /**
   * Whether the work this run did waits for a person (ADR-0288 §9). While
   * `pending`, nothing that follows the run has been told that it ended.
   */
  acceptance?: TaskExecutionAcceptance
  runRevision?: string
  monitorRevision?: string
  id: string
  taskId: string
  taskName: string
  taskType: ScheduledTaskType
  status: TaskExecutionStatus
  input?: ScheduledTaskPayload
  output?: Record<string, unknown>
  error?: string
  /** Retry attempt number (0 = first attempt) */
  retryAttempt: number
  /** Execution id of attempt 0 in this logical occurrence / retry chain */
  originExecutionId?: string
  originRunRevision?: string
  backfillBatchId?: string
  /** Execution duration in milliseconds */
  duration?: number
  /** Scheduled execution slot (if execution was schedule-bound) */
  scheduledFor?: Date
  /** What initiated this execution */
  triggerSource?: TaskExecutionTriggerSource
  /** Structured terminal outcome reason */
  terminalReason?: TaskExecutionTerminalReason | string
  /** Notification delivery outcome, tracked separately from execution status. */
  delivery?: TaskExecutionDeliverySummary
  /** Timestamp when a retry attempt was scheduled */
  retryScheduledAt?: Date
  /**
   * The workspace's newest commit when this run began, read for a
   * `new-commits` condition. The task remembers it once the run succeeds.
   */
  observedCommit?: string
  startedAt: Date
  completedAt?: Date
  /** Logs from execution */
  logs: TaskExecutionLog[]
  /** Where the run's time went, in start order. Absent on runs that predate it. */
  phases?: TaskExecutionPhase[]
}

/**
 * Task execution log entry
 */
export interface TaskExecutionLog {
  id: string
  timestamp: Date
  level: "debug" | "info" | "warn" | "error"
  message: string
  data?: unknown
}

/**
 * Input for creating a scheduled task
 */
export interface CreateScheduledTaskInput {
  status?: ScheduledTaskStatus
  /** Stable identity for subsystem-owned singleton schedules. Duplicate IDs fail; never overwrite. */
  id?: string
  name: string
  description?: string
  type: ScheduledTaskType
  trigger: TaskTrigger
  payload?: ScheduledTaskPayload
  config?: Partial<TaskExecutionConfig>
  notification?: Partial<TaskNotificationConfig>
  createdBy?: ScheduledTaskCreator
  /**
   * Owning workspace. Omitted, it is resolved at creation — from the creating
   * conversation's workspace when `createdBy.sessionId` names one, otherwise
   * from the active workspace.
   */
  projectId?: string
  /**
   * "Attribution was already attempted; an absent `projectId` is the answer."
   *
   * `SchedulerDataSource` resolves the workspace at the UI boundary, where the
   * active workspace is a legitimate fallback. Without this, a resolution that
   * legitimately came back empty made the scheduler run the same
   * main-database lookup a second time under the same timeout budget — up to
   * twice `WORKSPACE_LOOKUP_TIMEOUT_MS` before task creation returned.
   *
   * Transient: consumed at creation, never stored on the task.
   */
  workspaceResolved?: boolean
  tags?: string[]
  endAt?: Date
  onSuccessTaskIds?: string[]
  onFailureTaskIds?: string[]
}

/**
 * Input for updating a scheduled task
 */
type OptionalKeys<T> = { [P in keyof T]-?: undefined extends T[P] ? P : never }[keyof T]

export type TaskClearField =
  | "description"
  | "tags"
  | "onSuccessTaskIds"
  | "onFailureTaskIds"
  | `trigger.${OptionalKeys<TaskTrigger>}`
  | `config.${OptionalKeys<TaskExecutionConfig>}`
  | `notification.${OptionalKeys<TaskNotificationConfig>}`

export interface UpdateScheduledTaskInput {
  clearFields?: TaskClearField[]
  name?: string
  description?: string
  /**
   * Re-bind the owning workspace. `null` clears the binding (the schedule
   * belongs to every workspace again), `undefined` leaves it untouched, the
   * same convention `endAt` uses.
   *
   * Creation resolved this automatically and nothing could change it
   * afterwards, so a schedule attributed to the wrong workspace was invisible
   * from every other one and uncorrectable from the one that owned it.
   */
  projectId?: string | null
  trigger?: Partial<TaskTrigger>
  payload?: ScheduledTaskPayload
  config?: Partial<TaskExecutionConfig>
  notification?: Partial<TaskNotificationConfig>
  status?: ScheduledTaskStatus
  tags?: string[]
  endAt?: Date | null
  onSuccessTaskIds?: string[]
  onFailureTaskIds?: string[]
}

/**
 * Task filter options
 */
export interface TaskFilter {
  types?: ScheduledTaskType[]
  statuses?: ScheduledTaskStatus[]
  /** Single status shorthand filter */
  status?: ScheduledTaskStatus
  tags?: string[]
  search?: string
  /**
   * Restrict to one workspace. Rows with NO workspace always pass — they are
   * unattributed rather than foreign, and hiding them would make a schedule
   * that predates the column invisible everywhere at once.
   */
  projectId?: string
}

/**
 * Task statistics
 */
export interface TaskStatistics {
  totalTasks: number
  activeTasks: number
  pausedTasks: number
  totalExecutions: number
  successfulExecutions: number
  failedExecutions: number
  averageDuration: number
  upcomingExecutions: number
}

/**
 * Default execution configuration
 */
export const DEFAULT_EXECUTION_CONFIG: TaskExecutionConfig = {
  timeout: 300000, // 5 minutes
  maxRetries: 3,
  retryDelay: 5000, // 5 seconds base delay
  maxRetryDelay: 60000, // 1 minute cap for exponential backoff
  runMissedOnStartup: false,
  missedRunPolicy: "skip",
  maxMissedRuns: 1,
  allowConcurrent: false,
  overlapPolicy: "skip",
  maxQueueSize: 10,
}

/**
 * Default notification configuration
 */
export const DEFAULT_NOTIFICATION_CONFIG: TaskNotificationConfig = {
  onStart: false,
  onComplete: true,
  onError: true,
  onProgress: false,
  channels: ["toast"],
}

/**
 * Common cron presets
 */
export const CRON_PRESETS: CronPreset[] = [
  {
    id: "every-minute",
    label: "Every minute",
    labelZh: "每分钟",
    expression: "* * * * *",
    description: "Runs every minute",
  },
  {
    id: "every-5-minutes",
    label: "Every 5 minutes",
    labelZh: "每5分钟",
    expression: "*/5 * * * *",
    description: "Runs every 5 minutes",
  },
  {
    id: "every-15-minutes",
    label: "Every 15 minutes",
    labelZh: "每15分钟",
    expression: "*/15 * * * *",
    description: "Runs every 15 minutes",
  },
  {
    id: "every-30-minutes",
    label: "Every 30 minutes",
    labelZh: "每30分钟",
    expression: "*/30 * * * *",
    description: "Runs every 30 minutes",
  },
  {
    id: "every-hour",
    label: "Every hour",
    labelZh: "每小时",
    expression: "0 * * * *",
    description: "Runs at the start of every hour",
  },
  {
    id: "every-2-hours",
    label: "Every 2 hours",
    labelZh: "每2小时",
    expression: "0 */2 * * *",
    description: "Runs every 2 hours",
  },
  {
    id: "every-6-hours",
    label: "Every 6 hours",
    labelZh: "每6小时",
    expression: "0 */6 * * *",
    description: "Runs every 6 hours",
  },
  {
    id: "every-12-hours",
    label: "Every 12 hours",
    labelZh: "每12小时",
    expression: "0 */12 * * *",
    description: "Runs every 12 hours",
  },
  {
    id: "daily-midnight",
    label: "Daily at midnight",
    labelZh: "每天午夜",
    expression: "0 0 * * *",
    description: "Runs daily at 00:00",
  },
  {
    id: "daily-6am",
    label: "Daily at 6am",
    labelZh: "每天早上6点",
    expression: "0 6 * * *",
    description: "Runs daily at 06:00",
  },
  {
    id: "daily-9am",
    label: "Daily at 9am",
    labelZh: "每天早上9点",
    expression: "0 9 * * *",
    description: "Runs daily at 09:00",
  },
  {
    id: "daily-noon",
    label: "Daily at noon",
    labelZh: "每天中午",
    expression: "0 12 * * *",
    description: "Runs daily at 12:00",
  },
  {
    id: "daily-6pm",
    label: "Daily at 6pm",
    labelZh: "每天下午6点",
    expression: "0 18 * * *",
    description: "Runs daily at 18:00",
  },
  {
    id: "weekdays-9am",
    label: "Weekdays at 9am",
    labelZh: "工作日早上9点",
    expression: "0 9 * * 1-5",
    description: "Runs Monday to Friday at 09:00",
  },
  {
    id: "weekly-monday",
    label: "Every Monday at 9am",
    labelZh: "每周一早上9点",
    expression: "0 9 * * 1",
    description: "Runs every Monday at 09:00",
  },
  {
    id: "weekly-sunday",
    label: "Every Sunday at midnight",
    labelZh: "每周日午夜",
    expression: "0 0 * * 0",
    description: "Runs every Sunday at 00:00",
  },
  {
    id: "monthly-first",
    label: "First day of month",
    labelZh: "每月第一天",
    expression: "0 0 1 * *",
    description: "Runs on the 1st of every month at 00:00",
  },
  {
    id: "monthly-15th",
    label: "15th of month",
    labelZh: "每月15日",
    expression: "0 0 15 * *",
    description: "Runs on the 15th of every month at 00:00",
  },
]

/**
 * Timezone options
 */
export const TIMEZONE_OPTIONS = [
  { value: "UTC", label: "UTC", offset: "+00:00" },
  { value: "Asia/Shanghai", label: "China Standard Time (Shanghai)", offset: "+08:00" },
  { value: "Asia/Tokyo", label: "Japan Standard Time (Tokyo)", offset: "+09:00" },
  { value: "Asia/Seoul", label: "Korea Standard Time (Seoul)", offset: "+09:00" },
  { value: "Asia/Singapore", label: "Singapore Time", offset: "+08:00" },
  { value: "America/New_York", label: "Eastern Time (New York)", offset: "-05:00" },
  { value: "America/Chicago", label: "Central Time (Chicago)", offset: "-06:00" },
  { value: "America/Denver", label: "Mountain Time (Denver)", offset: "-07:00" },
  { value: "America/Los_Angeles", label: "Pacific Time (Los Angeles)", offset: "-08:00" },
  { value: "Europe/London", label: "British Time (London)", offset: "+00:00" },
  { value: "Europe/Paris", label: "Central European Time (Paris)", offset: "+01:00" },
  { value: "Europe/Berlin", label: "Central European Time (Berlin)", offset: "+01:00" },
  { value: "Australia/Sydney", label: "Australian Eastern Time (Sydney)", offset: "+10:00" },
]

// ============================================================================
// Permission types
// ============================================================================

/** Source that initiated task creation */
export type TaskCreationSource = "user" | "agent" | "plugin" | "system"

/**
 * App-wide defaults applied when a new scheduled task is created without
 * a per-task override. Stored on the policy so users can configure
 * "what every new task should look like by default" in the settings UI.
 */
export interface TaskDefaults {
  /** Default IANA timezone applied to new tasks. */
  timezone?: string
  /** Default notification settings (channels, webhook, etc.). */
  notification?: Partial<TaskNotificationConfig>
  /** Default execution settings (timeout, retries, concurrency). */
  execution?: Partial<TaskExecutionConfig>
}

/**
 * Permission policy for the app-level scheduler.
 * Controls what agents and plugins can do with scheduled tasks.
 */
export interface SchedulerPermissionPolicy {
  /**
   * Whether the assistant may manage the schedule at all: the `schedule.*`
   * tools are offered to interactive desktop chat while this is on, and every
   * agent write is refused while it is off (`write-authority.ts`). Optional so
   * a policy persisted before it existed reads as the default, `true`.
   */
  agentToolsEnabled?: boolean
  /**
   * Whether agents may write to the schedule UNATTENDED. A write a person
   * approved in the confirm dialog is attended and is not subject to this.
   */
  agentAutoCreate: boolean
  /** Task types that always require explicit user confirmation before creation */
  confirmationRequired: ScheduledTaskType[]
  /** Whether script-type tasks are allowed at all */
  scriptTasksEnabled: boolean
  /** Maximum number of tasks that can exist per creation source */
  maxTasksPerSource: number
  /** Maximum number of concurrent task executions globally */
  maxConcurrentExecutions: number
  /** Defaults applied when creating new tasks; per-task settings override. */
  taskDefaults?: TaskDefaults
}

export const DEFAULT_PERMISSION_POLICY: SchedulerPermissionPolicy = {
  agentToolsEnabled: true,
  agentAutoCreate: false,
  confirmationRequired: ["script", "agent", "goal", "agent-team"],
  scriptTasksEnabled: true,
  maxTasksPerSource: 50,
  maxConcurrentExecutions: 5,
}

// Re-export system scheduler types with aliased names to avoid conflicts
export {
  // Types
  type SystemTaskId,
  type RunLevel,
  type SystemTaskStatus,
  type RiskLevel,
  type TaskOperation,
  type CronTrigger as SystemCronTrigger,
  type IntervalTrigger as SystemIntervalTrigger,
  type OnceTrigger as SystemOnceTrigger,
  type OnBootTrigger,
  type OnLogonTrigger,
  type OnEventTrigger,
  type SystemTaskTrigger,
  type ExecuteScriptAction,
  type RunCommandAction,
  type LaunchAppAction,
  type SystemTaskAction,
  type TaskRunResult,
  type SystemTask,
  type CreateSystemTaskInput,
  type TaskConfirmationDetails,
  type TaskConfirmationRequest,
  type SchedulerCapabilities,
  type ValidationResult,
  type TaskOperationResponse,
  // Constants
  DEFAULT_SCRIPT_SETTINGS,
  SCRIPT_LANGUAGES,
  RISK_LEVEL_INFO,
  // Functions
  isTaskOperationSuccess,
  isConfirmationRequired,
  isTaskOperationError,
} from "./system-scheduler"

// Task dependency graph model (derived from `trigger.dependsOn[]`).
export type { DependencyNode, DependencyEdge, DependencyGraph } from "./dependency"

// Per-execution latency breakdown.
export type {
  TaskExecutionPhase,
  TaskExecutionPhaseName,
  TaskExecutionPhaseOutcome,
} from "./execution-phases"
export { TASK_EXECUTION_PHASE_NAMES, isTaskExecutionPhaseName } from "./execution-phases"

// Pluggable timing-source contracts (Rust alarm daemon vs renderer timers).
export type {
  SchedulerTimingDriver,
  LeaderAwareTimingDriver,
  TaskDueCallback,
  DaemonTaskDueEvent,
} from "./daemon"
