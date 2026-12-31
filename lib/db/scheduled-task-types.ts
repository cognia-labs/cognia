import type { TaskMissedSummary } from "@/types/scheduler"
import type { PluginScheduleRegistration } from "@/lib/plugin/core/lifecycle-state"
import type { DBScheduledTask as ContractScheduledTaskRow } from "@cognia/plugin-contract/lib/db/scheduled-task-types"

/**
 * A stored task row: the contract's shape plus scheduler state that only this
 * host reads.
 *
 * `pendingStarts` (JSON, non-indexed) holds the starts the scheduler has
 * accepted for the task but not begun: slots claimed with their cursor and
 * retries it has scheduled (`lib/scheduler/pending-starts.ts`). It lives on the
 * task row, not in `scheduledTaskRuns`, because the task row is what every
 * host keeps across a restart (a headless Node backend does not snapshot the runs
 * table) and because a claim must commit in the same transaction as the
 * cursor it advances. `ScheduledTask` does not carry it, so a plugin and a
 * task export (`exportTasks`) never see it; a backup copies raw rows, and its
 * restore drops the column (`lib/data/apply-package.ts`).
 */
export interface DBScheduledTask extends ContractScheduledTaskRow {
  /** True for new rows and after an explicit placement (including global) or legacy backfill. */
  workspaceResolved?: true
  pendingStarts?: string
  /** Admissions holding a manual run before dispatch, including on hosts that omit run history. */
  pendingManualCharges?: string[]
  definitionRevision?: string
  processRevision?: string
  expiredFromRevision?: string | null
  alarmActivation?: string
  pluginSuspension?: string
  pluginRegistration?: PluginScheduleRegistration
  monitorRevision?: string
  intervalAnchorMs?: number
  missedSummary?: TaskMissedSummary
  consumedDependencies?: Record<string, string>
  /** The last Host counts included locally during one offline take-back. */
  takeBackLedger?: {
    operationId: string
    nextRunAtMs?: number
    runCount: number
    successCount: number
    failureCount: number
  }
  /**
   * Bounded JSON ring buffer of compact execution receipts (`id`, status,
   * terminalReason, timing, error) persisted on the task row so post-restart
   * `getExecution(id)` queries still resolve on headless Hosts where
   * `scheduledTaskRuns` is intentionally excluded from durability snapshots.
   */
  recentRunReceipts?: string
}

/** One execution attempt of a scheduled task, as persisted. */
export interface DBTaskExecution {
  runRevision?: string
  statsApplied?: true
  monitorRevision?: string
  id: string
  taskId: string
  taskName: string
  taskType: string
  status: string
  input?: string // JSON serialized
  output?: string // JSON serialized
  error?: string
  retryAttempt: number
  originExecutionId?: string
  originRunRevision?: string
  backfillBatchId?: string
  duration?: number
  scheduledFor?: string // ISO date string
  triggerSource?: string
  terminalReason?: string
  retryScheduledAt?: string // ISO date string
  startedAt: string // ISO date string
  completedAt?: string // ISO date string
  logs: string // JSON serialized TaskExecutionLog[]
  phases?: string // JSON serialized TaskExecutionPhase[] (non-indexed)
  delivery?: string // JSON serialized TaskExecutionDeliverySummary (non-indexed)
  cause?: string // JSON serialized TaskCause (non-indexed)
  acceptance?: string
  observedCommit?: string
  /**
   * `"queued"` on the placeholder row of a start an overlap policy or the
   * host cap is holding back, or `"starting"` on a row admitted before the
   * executor is actually invoked (during plugin pre-run gates, start
   * notifications, or executor chunk loading). Both are cleared when the start
   * actually dispatches to its executor (`markExecutionDispatched`) or reaches
   * a terminal state. While backed by a durable `PendingStart`, a restart
   * recovers the unstarted work instead of cancelling it as interrupted.
   */
  dispatch?: "queued" | "starting"
  startNotificationClaimed?: true
  admissionId?: string
  leaseUntil?: number
  parked?: boolean
  drainingStatus?: string
}
