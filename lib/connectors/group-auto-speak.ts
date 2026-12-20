/**
 * Platform-neutral per-group auto-speak policy evaluator (QQ-08).
 *
 * Enforces fine-grained speaking gates for unmentioned messages in groups
 * where `inboundActivationPolicy === "always"` (such as QQ full-group rooms,
 * Lark/Telegram/Discord/Slack auto-reply rooms):
 *   - Direct `@mention` or reply to the bot ALWAYS bypasses auto-speak gates
 *     and does NOT consume an unmentioned cooldown/rate-limit slot.
 *   - Bot-authored messages are skipped by default (`ignoreBots !== false`).
 *   - Minimum character length (`minChars`), blocklist (`blockKeywords`), and
 *     allowlist (`allowKeywords`) filter noise deterministically.
 *   - Per-group cooldown (`cooldownSecs`) and rolling 60 s cap (`maxPerMinute`)
 *     bound chatter independently of other conversations.
 *   - Optional `selectiveAbstention` delegates to an injected `judge` callback
 *     and fails closed (abstains) if no judge is installed, returns false, or throws.
 */

import type { GroupAutoSpeakPolicy } from "@/lib/db/connector-types"
import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import { addressesUs } from "./conversation-admission"

export type GroupAutoSpeakReason =
  | "direct_address"
  | "bot_sender"
  | "too_short"
  | "blocked_keyword"
  | "allow_keyword_missed"
  | "cooldown"
  | "rate_limit"
  | "judge_abstained"
  | "judge_unavailable"
  | "judge_error"

export type GroupAutoSpeakJudge = (input: {
  event: NormalizedInboundEvent
  policy: GroupAutoSpeakPolicy
  conversationKey: string
}) => Promise<{ speak: boolean; reason?: string }> | { speak: boolean; reason?: string }

export interface GroupAutoSpeakState {
  /** Epoch ms timestamps of recent unmentioned auto-replies in one group. */
  recentSpeakAt: number[]
}

export interface GroupAutoSpeakDecision {
  speak: boolean
  reason?: GroupAutoSpeakReason
  /** True when direct `@mention` / reply-to-bot bypassed auto-speak filters. */
  directAddress?: boolean
  /** True when the turn consumes an unmentioned auto-speak rate/cooldown slot. */
  consumesAutoSpeakSlot?: boolean
}

const MINUTE_MS = 60_000
const MAX_RECENT_TIMESTAMPS = 128

function normalizeKeywords(values: readonly string[] | undefined): string[] {
  if (!Array.isArray(values)) return []
  return values.map((v) => v.trim().toLowerCase()).filter(Boolean)
}

export function groupAutoSpeakRetentionMs(policy: GroupAutoSpeakPolicy): number {
  const cooldownMs =
    typeof policy.cooldownSecs === "number" && policy.cooldownSecs > 0
      ? policy.cooldownSecs * 1_000
      : 0
  return Math.max(MINUTE_MS, cooldownMs)
}

/**
 * Evaluate whether an inbound group message should trigger an unmentioned
 * auto-reply. Pure over `state` — callers commit the speak slot with
 * {@link recordGroupAutoSpeak} only after routing confirms a reply turn.
 */
export async function evaluateGroupAutoSpeak(input: {
  policy: GroupAutoSpeakPolicy
  event: NormalizedInboundEvent
  state: GroupAutoSpeakState
  now?: number
  judge?: GroupAutoSpeakJudge | null
}): Promise<GroupAutoSpeakDecision> {
  const { policy, event, state, judge } = input
  const now = input.now ?? Date.now()

  if (addressesUs(event)) {
    return { speak: true, reason: "direct_address", directAddress: true }
  }

  if (policy.ignoreBots !== false && event.sender.kind === "bot") {
    return { speak: false, reason: "bot_sender" }
  }

  const trimmed = event.plainText.trim()
  if (
    typeof policy.minChars === "number" &&
    policy.minChars > 0 &&
    [...trimmed].length < policy.minChars
  ) {
    return { speak: false, reason: "too_short" }
  }

  const lower = trimmed.toLowerCase()
  const blocked = normalizeKeywords(policy.blockKeywords)
  if (blocked.some((kw) => lower.includes(kw))) {
    return { speak: false, reason: "blocked_keyword" }
  }

  const allowed = normalizeKeywords(policy.allowKeywords)
  if (allowed.length > 0 && !allowed.some((kw) => lower.includes(kw))) {
    return { speak: false, reason: "allow_keyword_missed" }
  }

  const retentionMs = groupAutoSpeakRetentionMs(policy)
  const recent = state.recentSpeakAt.filter((t) => now - t < retentionMs)
  const lastSpeakAt = recent[recent.length - 1]
  if (
    typeof policy.cooldownSecs === "number" &&
    policy.cooldownSecs > 0 &&
    lastSpeakAt !== undefined &&
    now - lastSpeakAt < policy.cooldownSecs * 1_000
  ) {
    return { speak: false, reason: "cooldown" }
  }

  if (typeof policy.maxPerMinute === "number" && policy.maxPerMinute > 0) {
    const recentMinute = recent.filter((t) => now - t < MINUTE_MS)
    if (recentMinute.length >= policy.maxPerMinute) {
      return { speak: false, reason: "rate_limit" }
    }
  }

  if (policy.selectiveAbstention === true) {
    if (!judge) {
      return { speak: false, reason: "judge_unavailable" }
    }
    try {
      const verdict = await judge({
        event,
        policy,
        conversationKey: event.conversationKey,
      })
      if (!verdict?.speak) {
        return { speak: false, reason: "judge_abstained" }
      }
    } catch {
      return { speak: false, reason: "judge_error" }
    }
  }

  return { speak: true, consumesAutoSpeakSlot: true }
}

/** Record an unmentioned auto-speak timestamp while keeping history bounded. */
export function recordGroupAutoSpeak(
  state: GroupAutoSpeakState,
  now: number,
  retentionMs: number = MINUTE_MS
): void {
  const cutoff = now - Math.max(MINUTE_MS, retentionMs)
  const kept = state.recentSpeakAt.filter((t) => t > cutoff)
  kept.push(now)
  state.recentSpeakAt = kept.slice(-MAX_RECENT_TIMESTAMPS)
}
