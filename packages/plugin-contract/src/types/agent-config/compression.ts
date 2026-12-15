/**
 * Compression type definitions for chat context management
 *
 * Provides types for:
 * - Compression strategies (hybrid, sliding-window)
 * - Compression settings (global and per-session)
 * - Compression history (undo)
 * - Compression triggers (manual and automatic)
 *
 * Official engines (Claude Code, Codex) compact their own conversations and
 * read only the threshold; the strategy and its knobs drive Cognia's own loop.
 */

/**
 * How Cognia's own loop compacts (ADR-0268 P3):
 * - hybrid: a summary of the older history plus a sliding window over the
 *   recent tail (the default)
 * - sliding-window: keep only the most recent messages, with no model call
 */
export type CompressionStrategy = "hybrid" | "sliding-window"

/**
 * Trigger modes for automatic compression
 * - token-threshold: Trigger when total tokens exceed threshold percentage
 * - message-count: Trigger when message count exceeds threshold
 * - overflow-only: Only compact when the projected request reaches the context limit
 * - manual: Only compress when user explicitly requests
 */
export type CompressionTrigger = "token-threshold" | "message-count" | "manual" | "overflow-only"

/**
 * Model configuration for compression summarization
 */
export interface CompressionModelConfig {
  /** Provider to use for summarization (defaults to current session provider) */
  provider?: string
  /** Model to use for summarization (defaults to fast tier model) */
  model?: string
  /** Max tokens for summary output */
  maxSummaryTokens?: number
}

/**
 * Global compression settings stored in settings store
 */
export interface CompressionSettings {
  /** Enable/disable compression globally */
  enabled: boolean
  /** Compression strategy to use */
  strategy: CompressionStrategy
  /** Trigger mode for automatic compression */
  trigger: CompressionTrigger
  /** Token threshold percentage (0-100) to trigger compression */
  tokenThreshold: number
  /** Message count threshold to trigger compression */
  messageCountThreshold: number
  /** Number of recent messages to always preserve uncompressed */
  preserveRecentMessages: number
  /** Always preserve system messages */
  preserveSystemMessages: boolean
  /** Model configuration for summarization */
  compressionModel: CompressionModelConfig
  /** Optional retained research state limit; absent adapts to the selected windows. */
  checkpointTokenBudget?: number
  /** Optional complete input target after compaction, including prompt/tool overhead. */
  postCompactionTokenBudget?: number
  /** Optional background preparation override; small contexts default to synchronous compaction. */
  backgroundSummarization?: boolean
  /** Show notification when compression is triggered */
  showCompressionNotification: boolean
  /** Allow user to undo/restore compressed messages */
  enableUndo: boolean
  /** Use AI-powered summarization when provider is available */
  useAISummarization: boolean
  /** Preserve tool call metadata (name, args, status) when compressing tool results */
  preserveToolCallMetadata: boolean
  /** Maximum tokens for individual tool call results before truncation; 0 disables clipping. */
  maxToolResultTokens: number
  /** Retained threshold percentage (0-100) — the "drain line" after compression (dual-threshold) */
  retainedThreshold: number
  /** Enable prefix stability mode to preserve KV cache across turns */
  prefixStabilityMode: boolean
  /**
   * Free-form "compact instructions" (Claude Code's `# Compact instructions`
   * parity). Merged into the summarization prompt so the user can steer what a
   * compaction preserves (e.g. "focus on the API changes"). Also seeds the
   * default focus for a manual `/compact` with no explicit argument.
   */
  focus?: string
}

/**
 * Per-session compression overrides
 */
export interface SessionCompressionOverrides {
  /** Override global compression enabled setting */
  compressionEnabled?: boolean
  /** Override compression strategy for this session */
  compressionStrategy?: CompressionStrategy
  /** Override trigger mode */
  compressionTrigger?: CompressionTrigger
  /** Override token threshold */
  tokenThreshold?: number
  /** Override message count threshold */
  messageCountThreshold?: number
  /** Override preserve recent messages count */
  preserveRecentMessages?: number
}

/**
 * Compression history entry for undo support
 */
export interface CompressionHistoryEntry {
  id: string
  sessionId: string
  timestamp: Date
  /** Strategy used for this compression */
  strategy: CompressionStrategy
  /** Messages that were compressed */
  compressedMessages: Array<{
    id: string
    role: string
    content: string
    createdAt: Date
  }>
  /** Summary message ID created */
  summaryMessageId: string
  /** Token count before compression */
  tokensBefore: number
  /** Token count after compression */
  tokensAfter: number
}

/**
 * Default compression settings.
 *
 * Reconciled with the LIVE runtime: the generic (AI-SDK) path already
 * auto-compacts unconditionally at `AUTO_COMPACT_FRACTION` (0.835 ≈ 83%) and
 * keeps the last 6 turns (`sidecar/dispatch/compaction.mjs`). These defaults
 * therefore start `enabled: true` (turning it off opts into manual-only) and
 * mirror that threshold / keep-count so the settings UI reflects reality
 * instead of the earlier orphaned 70%/disabled placeholder values.
 */
export const DEFAULT_COMPRESSION_SETTINGS: CompressionSettings = {
  enabled: true,
  strategy: "hybrid",
  trigger: "token-threshold",
  tokenThreshold: 83, // ≈ AUTO_COMPACT_FRACTION (lib/usage/context-usage.ts) — keep in sync
  messageCountThreshold: 50,
  preserveRecentMessages: 6, // mirrors COMPACT_KEEP_RECENT_MESSAGES in the sidecar
  preserveSystemMessages: true,
  // Absence means adaptive. A persisted numeric value remains an explicit limit.
  compressionModel: {},
  showCompressionNotification: true,
  enableUndo: true,
  useAISummarization: true,
  preserveToolCallMetadata: true,
  maxToolResultTokens: 0,
  retainedThreshold: 40, // Compress down to 40% — creates a buffer below the trigger
  prefixStabilityMode: true, // Enable by default for cache-friendly compression
}
