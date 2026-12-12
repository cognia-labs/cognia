/**
 * What one sandboxed run got and did (ADR-0269 C8).
 *
 * The placement (`placement-report.ts`) says where a start runs before the
 * agent does anything. The receipt closes the run: the limits that held, how
 * long the start queued for capacity, whether it started cold, what it used,
 * why it ended and what of it survives. The Host emits one per sandboxed run
 * on {@link SANDBOX_RECEIPT_CHANNEL} once the agent's process has exited; the
 * authority is `SandboxRunReceipt` in
 * `crates/cognia-external-agent/src/sandbox_receipt.rs`.
 *
 * Every usage figure carries its source: an exact counter, a sample, or
 * nothing with the reason. A reader never shows a number as exact that the
 * Host marked as sampled.
 *
 * A Host newer than this app may name an exit, a start or a file outcome this
 * app does not know; those read as `unknown` rather than dropping the whole
 * receipt, and a limit in an unknown dimension is left out.
 */

import { z } from "zod"

/** The event channel the Host reports each sandboxed run's receipt on. */
export const SANDBOX_RECEIPT_CHANNEL = "external-agent://sandbox-receipt"

const LIMIT_DIMENSIONS = ["cpuMillis", "memoryMib", "diskMib", "lifetimeSecs"] as const
export type SandboxLimitDimension = (typeof LIMIT_DIMENSIONS)[number]

export type SandboxWaitReason = "ledger" | "provider_full" | "sessions" | "unknown"
export type SandboxStartKind =
  "new" | "warm_runtime" | "resumed_runtime" | "restored_snapshot" | "unknown"
export type SandboxExitReason =
  | "completed"
  | "stopped"
  | "oom_killed"
  | "evicted"
  | "deadline"
  | "idle_reclaimed"
  | "provider_lost"
  | "unknown"
export type SandboxFilesRecovery = "kept" | "workspace_only" | "lost" | "unknown"

export interface SandboxReceiptLimit {
  dimension: SandboxLimitDimension
  /** What the admitted size class asked for. */
  requested?: number
  /** What the driver applied; absent when it applied nothing. */
  effective?: number
  /** Whether the runtime holds the run to it. */
  enforced: boolean
}

export interface SandboxReceiptWait {
  queuedMs: number
  reason: SandboxWaitReason
  band: "person" | "derived"
  /** The ledger dimension it last waited on, when it waited on one. */
  dimension?: string
}

/** One usage figure and where it came from. */
export type SandboxReading =
  | { source: "exact"; value: number }
  | { source: "sampled"; value: number; samples: number }
  | { source: "unavailable"; reason: string }

export interface SandboxRunReceipt {
  /** `local` for the Host's own driver, else the provider member's id. */
  provider: string
  driver: string
  requestedAtMs: number
  endedAtMs: number
  limits: SandboxReceiptLimit[]
  /** Absent when the start did not wait. */
  wait?: SandboxReceiptWait
  start: { kind: SandboxStartKind; prepareMs: number }
  usage: { peakMemoryMib: SandboxReading; cpuMs: SandboxReading }
  exit: { reason: SandboxExitReason; code?: number; detail?: string }
  recovery: {
    files: SandboxFilesRecovery
    /** Whether the agent's conversation resumes is the agent protocol's call. */
    agentSession: "agent_protocol" | "unknown"
    /** Whether the run's processes can continue where they stopped. */
    processes: boolean
  }
}

export interface SandboxReceiptEvent {
  agentId: string
  receipt: SandboxRunReceipt
}

const count = z.number().int().nonnegative()

function known<const T extends readonly [string, ...string[]]>(values: T) {
  return z.enum(values).catch("unknown" as T[number])
}

const reading = z
  .discriminatedUnion("source", [
    z.object({ source: z.literal("exact"), value: count }),
    z.object({ source: z.literal("sampled"), value: count, samples: count }),
    z.object({ source: z.literal("unavailable"), reason: z.string() }),
  ])
  .catch({ source: "unavailable", reason: "not_reported" })

const limit = z.object({
  dimension: z.enum(LIMIT_DIMENSIONS),
  requested: count.optional(),
  effective: count.optional(),
  enforced: z.boolean(),
})

const receipt = z.object({
  provider: z.string().min(1),
  driver: z.string().min(1),
  requestedAtMs: count,
  endedAtMs: count,
  limits: z.array(z.unknown()).transform((items) =>
    items.flatMap((item) => {
      const parsed = limit.safeParse(item)
      return parsed.success ? [parsed.data] : []
    })
  ),
  wait: z
    .object({
      queuedMs: count,
      reason: known(["ledger", "provider_full", "sessions", "unknown"] as const),
      band: z.enum(["person", "derived"]),
      dimension: z.string().optional(),
    })
    .optional(),
  start: z.object({
    kind: known([
      "new",
      "warm_runtime",
      "resumed_runtime",
      "restored_snapshot",
      "unknown",
    ] as const),
    prepareMs: count,
  }),
  usage: z.object({ peakMemoryMib: reading, cpuMs: reading }),
  exit: z.object({
    reason: known([
      "completed",
      "stopped",
      "oom_killed",
      "evicted",
      "deadline",
      "idle_reclaimed",
      "provider_lost",
      "unknown",
    ] as const),
    code: z.number().int().optional(),
    detail: z.string().optional(),
  }),
  recovery: z.object({
    files: known(["kept", "workspace_only", "lost", "unknown"] as const),
    agentSession: known(["agent_protocol", "unknown"] as const),
    processes: z.boolean(),
  }),
})

const event = z.object({ agentId: z.string().min(1), receipt })

/** Read one `{agentId, receipt}` event; `null` for anything malformed. */
export function readSandboxReceiptEvent(payload: unknown): SandboxReceiptEvent | null {
  const parsed = event.safeParse(payload)
  return parsed.success ? (parsed.data as SandboxReceiptEvent) : null
}

/** The limit in `dimension`, when the receipt names one. */
export function receiptLimit(
  receipt: SandboxRunReceipt,
  dimension: SandboxLimitDimension
): SandboxReceiptLimit | undefined {
  return receipt.limits.find((candidate) => candidate.dimension === dimension)
}
