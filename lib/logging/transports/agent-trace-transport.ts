/**
 * Agent-trace transport.
 *
 * Detects span-shaped `StructuredLogEntry`s (those produced by
 * `lib/agent-trace/span-to-log-entry.ts:spanToLogEntry`) and persists the
 * embedded `AgentTraceSpan` rows to the Dexie `agentTraces` table. Other
 * entries are ignored — this transport is span-only, not a generic log
 * sink.
 *
 * Mirrors the buffer / flushTimer pattern from the IndexedDB transport so
 * the same operational shape (batch size, flush interval) is available
 * without re-inventing the lifecycle. It does NOT prune: the table has one
 * retention rule, the central sweeper's (`lib/storage/retention.ts`, Settings
 * → Data), which deletes whole traces. A second, span-wise window here
 * deleted past "keep forever" and cut traces apart (audit A15).
 *
 * Privacy: every span is projected through the shared content contract
 * (`@cognia/agent-trace/content-projection`) *before* anything is buffered.
 *  - Event attributes, metadata, the error message and a handoff reason are
 *    projected fail-closed whatever the consent: codes, ids, counts and flags
 *    survive, prose and nested text do not, and free diagnostic text passes
 *    `packages/redact/src/index.ts:hasNoLeakingPii` and a length cap.
 *  - `captureContent: false` (default) additionally drops `inputPreview` /
 *    `outputPreview`, so opt-in content never lands on disk.
 *  - `captureContent: true` truncates each preview to `maxPreviewBytes` and
 *    PII-gates it; a preview that leaks has that single field dropped.
 */

import type { StructuredLogEntry, Transport, TransportHealthSnapshot } from "@/types/logging"
import { recordDrop, type LogDropCounts, type LogDropReason } from "@cognia/logging/types/transport"
import type { AgentTraceSpan } from "@cognia/plugin-contract/types/agent-trace/span"
import { AGENT_TRACE_SPAN_KIND } from "@cognia/plugin-contract/types/agent-trace/span"
import { bulkInsertSpans } from "@/lib/db/agent-traces"
import { hasNoLeakingPii } from "@cognia/redact"
import { projectSpanContent } from "@cognia/agent-trace/content-projection"

const consoleApi = globalThis.console

export interface AgentTraceTransportOptions {
  /** Buffer threshold before an auto-flush is triggered. */
  bufferSize?: number
  /** Background flush interval in ms. */
  flushInterval?: number
  /** Capture `inputPreview` / `outputPreview` payloads. Default false. */
  captureContent?: boolean
  /** Per-field byte cap when content capture is on. Default 4096. */
  maxPreviewBytes?: number
  /** Optional sink override (used in tests to avoid Dexie). */
  writer?: (spans: AgentTraceSpan[]) => Promise<void>
  /**
   * Told about every batch AFTER it committed — the persistence receipt online
   * evaluation waits for, because its worker reads the trace back out of the
   * table (audit A12). Never awaited; a throwing listener cannot fail a flush.
   */
  onPersisted?: (spans: readonly AgentTraceSpan[]) => void
}

const DEFAULT_OPTIONS: Required<Omit<AgentTraceTransportOptions, "writer" | "onPersisted">> = {
  bufferSize: 32,
  flushInterval: 1_000,
  captureContent: false,
  maxPreviewBytes: 4096,
}

export class AgentTraceTransport implements Transport {
  name = "agent-trace"
  private options: Required<Omit<AgentTraceTransportOptions, "writer" | "onPersisted">>
  private onPersisted: AgentTraceTransportOptions["onPersisted"]
  private buffer: AgentTraceSpan[] = []
  private flushTimer: ReturnType<typeof setInterval> | null = null
  private writer: (spans: AgentTraceSpan[]) => Promise<void>
  private lastSuccessAt: string | undefined
  private lastFailureAt: string | undefined
  private lastError: string | undefined
  private droppedEntries = 0
  /** The same losses, attributed — see `LOG_DROP_REASONS`. */
  private droppedByReason: LogDropCounts = {}

  /**
   * The ONLY way this transport loses an entry. Keeping the total and the
   * per-reason breakdown in one place is what makes them agree — two
   * separate `+=` sites is how they drift.
   */
  private recordDropped(reason: LogDropReason, count: number): void {
    if (!Number.isFinite(count) || count <= 0) return
    this.droppedEntries += count
    recordDrop(this.droppedByReason, reason, count)
  }

  private flushChain: Promise<void> = Promise.resolve()

  constructor(options?: AgentTraceTransportOptions) {
    this.options = {
      bufferSize: options?.bufferSize ?? DEFAULT_OPTIONS.bufferSize,
      flushInterval: options?.flushInterval ?? DEFAULT_OPTIONS.flushInterval,
      captureContent: options?.captureContent ?? DEFAULT_OPTIONS.captureContent,
      maxPreviewBytes: options?.maxPreviewBytes ?? DEFAULT_OPTIONS.maxPreviewBytes,
    }
    this.writer = options?.writer ?? bulkInsertSpans
    this.onPersisted = options?.onPersisted
    this.startFlushTimer()
  }

  /** Runtime option updates. Buffer is preserved across calls. */
  updateOptions(options: Partial<AgentTraceTransportOptions>): void {
    if (typeof options.bufferSize === "number") this.options.bufferSize = options.bufferSize
    if (typeof options.flushInterval === "number") {
      this.options.flushInterval = options.flushInterval
      this.startFlushTimer()
    }
    if (typeof options.captureContent === "boolean")
      this.options.captureContent = options.captureContent
    if (typeof options.maxPreviewBytes === "number")
      this.options.maxPreviewBytes = options.maxPreviewBytes
    if (options.writer) this.writer = options.writer
    if ("onPersisted" in options) this.onPersisted = options.onPersisted
  }

  log(entry: StructuredLogEntry): void {
    const span = extractSpanFromEntry(entry)
    if (!span) return
    const sanitized = this.sanitizeSpan(span)
    this.buffer.push(sanitized)
    if (this.buffer.length >= this.options.bufferSize) {
      void this.flush()
    }
  }

  async flush(): Promise<void> {
    const next = this.flushChain.then(() => this.flushBuffered())
    this.flushChain = next.catch(() => {})
    await next
  }

  private async flushBuffered(): Promise<void> {
    if (this.buffer.length === 0) return
    const batch = this.buffer
    this.buffer = []
    try {
      await this.writer(batch)
      this.lastSuccessAt = new Date().toISOString()
      this.lastError = undefined
      try {
        this.onPersisted?.(batch)
      } catch (err) {
        consoleApi.warn("agent-trace persistence listener failed", err)
      }
    } catch (err) {
      this.lastFailureAt = new Date().toISOString()
      this.lastError = err instanceof Error ? err.message : String(err)
      this.recordDropped("ship-failed", batch.length)
      consoleApi.error("agent-trace flush failed", err)
    }
  }

  getPendingCount(): number {
    return this.buffer.length
  }

  getHealth(): TransportHealthSnapshot {
    const status = this.lastError ? "degraded" : "healthy"
    return {
      transport: this.name,
      status,
      queueDepth: this.buffer.length,
      retryCount: 0,
      droppedEntries: this.droppedEntries,
      droppedByReason: { ...this.droppedByReason },
      lastSuccessAt: this.lastSuccessAt,
      lastFailureAt: this.lastFailureAt,
      lastError: this.lastError,
      updatedAt: new Date().toISOString(),
    }
  }

  async close(): Promise<void> {
    if (this.flushTimer) {
      clearInterval(this.flushTimer)
      this.flushTimer = null
    }
    await this.flush()
  }

  /** The shared content contract: previews by consent, everything else fail-closed. */
  private sanitizeSpan(span: AgentTraceSpan): AgentTraceSpan {
    return projectSpanContent(span, {
      previews: this.options.captureContent,
      maxPreviewChars: this.options.maxPreviewBytes,
      isSafeText: hasNoLeakingPii,
      keepLocalScoringMetadata: true,
    })
  }

  private startFlushTimer(): void {
    if (this.flushTimer) clearInterval(this.flushTimer)
    if (this.options.flushInterval <= 0) {
      this.flushTimer = null
      return
    }
    this.flushTimer = setInterval(() => {
      void this.flush()
    }, this.options.flushInterval)
  }
}

/** Pull the embedded `AgentTraceSpan` out of a span-shaped log entry. */
export function extractSpanFromEntry(entry: StructuredLogEntry): AgentTraceSpan | null {
  const data = entry.data as Record<string, unknown> | undefined
  if (!data || data.kind !== AGENT_TRACE_SPAN_KIND) return null
  const span = data.span
  if (
    !span ||
    typeof span !== "object" ||
    typeof (span as Record<string, unknown>).id !== "string"
  ) {
    return null
  }
  return span as AgentTraceSpan
}

export function createAgentTraceTransport(
  options?: AgentTraceTransportOptions
): AgentTraceTransport {
  return new AgentTraceTransport(options)
}
