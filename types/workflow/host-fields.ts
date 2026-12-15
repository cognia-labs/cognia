/**
 * Host-owned operational workflow settings and additive run fields. They
 * augment the frozen plugin contract's `WorkflowSettings` and `WorkflowRunRow`
 * without changing its ABI, and they stay out of `./visual` because that file
 * is in the plugin SDK's declaration graph: rollup-dts keeps every
 * `declare module` block it sees, and the SDK refuses declarations with host
 * paths. Import from here only in host code.
 */
import type {} from "@cognia/plugin-contract/types/workflow/visual"

/** Policy governing runs admitted while the workflow is at its concurrency cap. */
export interface WorkflowOverflowPolicy {
  mode: "reject" | "queue"
  /** Maximum queued runs waiting for a concurrency slot (default 20, max 100). */
  maxQueueDepth?: number
}

/** Per-workflow tiered run-history detail retention policy. */
export interface WorkflowRetentionPolicy {
  /** Days to retain detailed step events for succeeded runs before pruning to summary. */
  successSummaryDays?: number
  /** Days to retain detailed step events for failed/cancelled runs before pruning. */
  failureDetailDays?: number
}

/** Pre-promotion validation gate applied when promoting staging → production. */
export interface WorkflowPromotionGatePolicy {
  requireEval?: boolean
  evalDatasetId?: string
  /** Omit to require the entire dataset. */
  evalSplit?: string
  minPassRate?: number
  maxAvgLatencyMs?: number
  maxRunAgeMs?: number
  requireHostReady?: boolean
  requireCredentialsReady?: boolean
}

export type WorkflowRunPrunedTier = "success-summary" | "failure-detail"

declare module "@cognia/plugin-contract/types/workflow/visual" {
  interface WorkflowSettings {
    overflow?: WorkflowOverflowPolicy
    retention?: WorkflowRetentionPolicy
    promotionGate?: WorkflowPromotionGatePolicy
  }

  interface WorkflowRunRow {
    /** Epoch ms when the run entered the durable capacity queue; cleared once promoted to execute. */
    queuedAt?: number
    /** Epoch ms when detailed step events were pruned by tiered retention. */
    prunedAt?: number
    /** Which retention tier pruned this run's detailed step events. */
    prunedTier?: WorkflowRunPrunedTier
    /** Number of workflowRunEvents deleted when this run was pruned. */
    prunedEventCount?: number
  }
}
