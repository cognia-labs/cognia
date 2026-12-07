// Strategy planner for the generic-path compactor.
//
// Pure decomposition of "what to compact and how" for each CompressionStrategy
// (`@cognia/agent-config-types` compression). The LLM round-trip + final
// assembly stay in `runtimes/ai-sdk/compaction.ts` (it owns the protocol
// adapter). `planStrategy` returns a structured plan; the orchestrator runs at
// most one summary call.
//
// Plan kinds:
//   none    — nothing old enough to compact.
//   rebuild — no LLM; `rebuilt` is the final conversation (sliding-window, or
//             hybrid with nothing left to summarize).
//   single  — summarize `middle` into ONE summary (hybrid).
// Common assembly pieces (systemHead, frozen, keep, tail) are reused by the
// orchestrator as `[...systemHead, ...frozen, ...keep, <summary>, ...tail]`.

import { planCompaction, estimateTokens, getContextWindow } from "./compaction.ts"
import type { ConversationMessage } from "./compaction.ts"
import { pairSafeSplitAfter } from "./tool-message-pairing.ts"

/**
 * The strategies Cognia's own loop compacts with: a summary of the older
 * history plus a sliding window over the recent tail (`hybrid`, the default),
 * or the window alone with no model call (`sliding-window`). Official engines
 * compact natively and receive only the threshold.
 */
export type CompressionStrategy = "hybrid" | "sliding-window"

type Messages = ConversationMessage[]

/** What to compact and how; the orchestrator runs the summary call. */
export type StrategyPlan =
  | { kind: "none" }
  | { kind: "rebuild"; rebuilt: Messages }
  | {
      kind: "single"
      systemHead: Messages
      frozen: Messages
      keep: Messages
      middle: Messages
      tail: Messages
    }

export interface PlanStrategyOptions {
  /** Anything but `sliding-window` plans as `hybrid`. */
  strategy?: CompressionStrategy | (string & {})
  conversation: readonly ConversationMessage[]
  keepRecent?: number
  keepRecentTokens?: number
  preserveSystemMessages?: boolean
  retainedFraction?: unknown
  /** Already excludes provider framing and the replacement summary budget. */
  retainedTokenBudget?: number
  /** The old checkpoint is replaced rather than retained beside the new one. */
  replacesFrozen?: boolean
  contextWindow?: unknown
  modelId?: string | null
}

/** Floor on the verbatim tail — the drain-line never evicts below this. */
export const MIN_TAIL = 2

/** Drain-line fraction "hybrid" defaults to when the caller sets none — this is
 * what makes hybrid ("sliding window for recent + summary for older") a
 * distinct strategy instead of silently degrading to plain "summary". */
export const HYBRID_DEFAULT_RETAINED_FRACTION = 0.5

export function planStrategy({
  strategy = "hybrid",
  conversation,
  keepRecent = 6,
  keepRecentTokens,
  preserveSystemMessages = false,
  retainedFraction,
  retainedTokenBudget,
  replacesFrozen = false,
  contextWindow,
  modelId,
}: PlanStrategyOptions): StrategyPlan {
  const base = planCompaction({ conversation, keepRecentMessages: keepRecent, keepRecentTokens })
  if (!base) return { kind: "none" }
  const { systemHead, frozen } = base
  const middle = [...base.middle]
  const tail = [...base.tail]

  const slidingWindow = strategy === "sliding-window"
  // Hybrid = summary of the old middle PLUS an always-active sliding-window
  // drain of the tail. Without a caller-set fraction the drain still engages
  // at a sane default; the plain window keeps its drain opt-in.
  const effectiveRetained =
    !slidingWindow && typeof retainedFraction !== "number"
      ? HYBRID_DEFAULT_RETAINED_FRACTION
      : retainedFraction

  // Drain-line: evict the oldest tail messages into the summarize region until
  // the RETAINED content (head + frozen + tail; the new summary is bounded
  // separately) fits under retainedFraction*window. Floors at MIN_TAIL.
  if (
    retainedTokenBudget !== undefined ||
    (typeof effectiveRetained === "number" && effectiveRetained > 0 && effectiveRetained < 1)
  ) {
    // Prefer the caller's authoritative (catalog-resolved) window — the regex
    // table in `getContextWindow` drifts and floors unknown models at 128k,
    // which over-evicts the tail on large-window models.
    const windowTokens =
      typeof contextWindow === "number" && contextWindow > 0
        ? contextWindow
        : getContextWindow(modelId)
    const budget = retainedTokenBudget ?? (effectiveRetained as number) * windowTokens
    // Incremental accounting: the head+frozen cost is fixed; each eviction only
    // removes one message's tokens, so re-scanning the whole retained set per
    // iteration (O(n²)) is unnecessary.
    const fixedCost = estimateTokens([...systemHead, ...(replacesFrozen ? [] : frozen)])
    let tailCost = estimateTokens(tail)
    while (tail.length > MIN_TAIL && fixedCost + tailCost > budget) {
      const evicted = tail.shift()!
      tailCost -= estimateTokens([evicted])
      middle.push(evicted)
    }
    // Evicting one message at a time can take a tool call and leave its
    // results behind: carry those results over with it.
    const all = [...middle, ...tail]
    const split = pairSafeSplitAfter(all, middle.length)
    middle.splice(0, middle.length, ...all.slice(0, split))
    tail.splice(0, tail.length, ...all.slice(split))
  }

  const protectedSystems = () =>
    preserveSystemMessages ? middle.filter((m) => m.role === "system") : []

  if (slidingWindow) {
    // No LLM: drop the summarizable middle, keep recent + protected systems.
    return { kind: "rebuild", rebuilt: [...systemHead, ...frozen, ...protectedSystems(), ...tail] }
  }

  // Hybrid → a single summary of the middle.
  const keep = protectedSystems()
  const summarizeSet = preserveSystemMessages ? middle.filter((m) => m.role !== "system") : middle
  if (summarizeSet.length === 0) {
    return { kind: "rebuild", rebuilt: [...systemHead, ...frozen, ...keep, ...tail] }
  }
  return { kind: "single", systemHead, frozen, keep, middle: summarizeSet, tail }
}
