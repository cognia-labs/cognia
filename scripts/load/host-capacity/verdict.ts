/**
 * The Host capacity runner's verdicts (ADR-0259 §11, §12): whether its counts
 * agree with the Host's own, and how evenly the Host served its senders.
 */
import { COUNT_FIELDS, type HostCounts } from "./metrics.ts"
import type { Quantile } from "../lib/report.ts"

/** Disagreement past this share of the larger count invalidates a run (§11). */
export const CROSS_CHECK_TOLERANCE_SHARE = 0.01

export interface CrossCheckWindow {
  name: string
  fromMs: number
  toMs: number
  runner: HostCounts
  host: HostCounts | null
  /**
   * Sends in the window whose answer never arrived and which no Host event
   * named: each may be one refusal only the Host saw.
   */
  unansweredSends: number
  agrees: boolean
  problems: string[]
}

export interface CrossCheckInput {
  name: string
  fromMs: number
  toMs: number
  runner: HostCounts
  /** Null when the Host's metrics could not be read at either end of the window. */
  host: HostCounts | null
  /** Why `host` is null, when it is. */
  hostError?: string
  toleranceShare: number
  /** The slack a stage window allows for turns that settled at its boundary; 0 for the drain and the run. */
  toleranceAbsolute: number
  /** Sends in the window that may be refusals only the Host saw (default 0). */
  unanswered?: number
}

const LABELS: Record<keyof HostCounts, string> = {
  completed: "completed turns",
  failed: "failed turns",
  cancelled: "cancelled turns",
  rateLimited: "rate-limit refusals (429)",
  quotaExceeded: "quota refusals (429)",
  capacity: "capacity refusals (503)",
}

/** The counts a lost answer can explain: the Host alone saw the refusal. */
const REFUSAL_FIELDS: ReadonlySet<keyof HostCounts> = new Set([
  "rateLimited",
  "quotaExceeded",
  "capacity",
])

/**
 * Whether one window's counts agree: every field within the larger of the
 * share (of the larger of the two counts) and the absolute slack. A refusal
 * whose answer was lost is counted by the Host alone, so the Host may count
 * more refusals than that, one per unanswered send. A send is refused for one
 * reason only, so all the refusal counts draw on the same unanswered sends. A
 * window whose Host side could not be read does not agree: the run could not
 * check itself there.
 */
export function crossCheckWindow(input: CrossCheckInput): CrossCheckWindow {
  const problems: string[] = []
  const unanswered = input.unanswered ?? 0
  if (input.host === null) {
    problems.push(`the Host's metrics could not be read (${input.hostError ?? "unknown error"})`)
  } else {
    const describe = (field: keyof HostCounts, allowed: number) =>
      `${LABELS[field]}: the runner saw ${input.runner[field]}, the Host counted ${input.host?.[field]} (allowed difference ${Number(allowed.toFixed(2))})`
    const unseen: Array<{ beyond: number; text: string }> = []
    for (const field of COUNT_FIELDS) {
      const runner = input.runner[field]
      const host = input.host[field]
      if (host < 0) {
        problems.push(`the Host's ${LABELS[field]} went down by ${-host}: its counters reset`)
        continue
      }
      const allowed = Math.max(
        input.toleranceShare * Math.max(runner, host),
        input.toleranceAbsolute
      )
      const beyond = Math.abs(host - runner) - allowed
      if (beyond <= 0) continue
      const text = describe(field, allowed)
      if (host > runner && REFUSAL_FIELDS.has(field)) unseen.push({ beyond, text })
      else problems.push(text)
    }
    const needed = unseen.reduce((sum, item) => sum + item.beyond, 0)
    if (needed > unanswered) {
      const lost = unanswered > 0 ? [`unanswered sends explain at most ${unanswered} of these`] : []
      problems.push(...unseen.map((item) => item.text), ...lost)
    }
  }
  return {
    name: input.name,
    fromMs: input.fromMs,
    toMs: input.toMs,
    runner: input.runner,
    host: input.host,
    unansweredSends: unanswered,
    agrees: problems.length === 0,
    problems,
  }
}

/** The reasons a cross-check makes the run invalid, one per disagreeing window. */
export function crossCheckInvalidReasons(windows: readonly CrossCheckWindow[]): string[] {
  return windows
    .filter((window) => !window.agrees)
    .map((window) => `cross-check ${window.name}: ${window.problems.join("; ")}`)
}

/**
 * Jain's fairness index (Σx)² / (n·Σx²) over the values: 1 when every value
 * is the same (all zero included), 1/n when one value takes everything; null
 * for no values.
 */
export function jainIndex(values: readonly number[]): number | null {
  if (values.length === 0) return null
  const sum = values.reduce((total, value) => total + value, 0)
  const squares = values.reduce((total, value) => total + value * value, 0)
  if (squares === 0) return 1
  return Math.min(1, (sum * sum) / (values.length * squares))
}

export interface SenderService {
  name: string
  group: string
  planned: number
  completed: number
  admissionWaitP95: Quantile | null
}

export interface GroupFairness {
  group: string
  senders: number
  servedShareMin: number | null
  servedShareMax: number | null
  admissionWaitP95: Quantile | null
}

export interface Fairness {
  jainIndex: number | null
  groups: GroupFairness[]
}

/** Completed over planned; null when nothing was planned for the sender. */
export function servedShare(sender: Pick<SenderService, "planned" | "completed">): number | null {
  return sender.planned > 0 ? sender.completed / sender.planned : null
}

/** The larger quantile, an at-least reading winning a tie. */
export function worseQuantile(a: Quantile | null, b: Quantile | null): Quantile | null {
  if (a === null) return b
  if (b === null) return a
  if (a.us !== b.us) return a.us > b.us ? a : b
  return a.atLeast ? a : b
}

/**
 * How evenly the Host served its senders: Jain's index over each sender's
 * served share, and per group the range of shares and the worst sender's
 * admission wait p95. Groups keep the scenario's order.
 */
export function fairnessOf(
  senders: readonly SenderService[],
  groupOrder: readonly string[]
): Fairness {
  const shares = senders.flatMap((sender) => {
    const share = servedShare(sender)
    return share === null ? [] : [share]
  })
  const groups = groupOrder.map((group) => {
    const members = senders.filter((sender) => sender.group === group)
    const groupShares = members.flatMap((sender) => {
      const share = servedShare(sender)
      return share === null ? [] : [share]
    })
    return {
      group,
      senders: members.length,
      servedShareMin: groupShares.length ? Math.min(...groupShares) : null,
      servedShareMax: groupShares.length ? Math.max(...groupShares) : null,
      admissionWaitP95: members.reduce<Quantile | null>(
        (worst, sender) => worseQuantile(worst, sender.admissionWaitP95),
        null
      ),
    }
  })
  return { jainIndex: jainIndex(shares), groups }
}
