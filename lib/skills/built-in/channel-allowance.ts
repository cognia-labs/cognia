/**
 * What an IM conversation's own skill allowance lets in (ADR-0026).
 *
 * One reading of `ConversationOverrideRow.allowedBuiltInSkillIds`, shared by the
 * manifest builder (what the turn is offered) and the dispatcher (what a call
 * may run), so the two cannot disagree about a skill:
 *
 *   - `undefined` (inherit) and `"all"` — every `"always"` skill; an `"opt-in"`
 *     skill needs naming, so neither value admits one;
 *   - `[]` — no built-in skill at all;
 *   - a list — the skills it names (exact id or `family.*`), `"opt-in"` ones
 *     included, because naming one is the opt-in.
 *
 * `"blocked"` skills never reach an IM conversation. The adapter's own
 * ceiling (`channel-ceiling.ts`) is a separate gate both callers also apply.
 */

import type { ConversationOverrideRow } from "@/lib/db/connector-types"
import { matchesSkillSelector } from "./channel-ceiling"
import type { BuiltInSkill } from "./types"

export type ChannelSkillAllowance = ConversationOverrideRow["allowedBuiltInSkillIds"]

export type ChannelSkillRefusal =
  | "channel_blocks_all_builtin_skills"
  | "not_allowed_for_channel"
  | "skill_blocked_in_im"
  | "destructive_opt_in_required"

type AllowanceSkill = Pick<BuiltInSkill, "id" | "family" | "imAccess">

/**
 * Why the conversation's allowance keeps this skill out of an IM turn, or
 * `undefined` when it lets it in. The list is checked first, then the
 * skill's own IM access tier — the dispatcher reports refusals in that order.
 */
export function channelSkillRefusal(
  skill: AllowanceSkill,
  allowed: ChannelSkillAllowance
): ChannelSkillRefusal | undefined {
  if (Array.isArray(allowed)) {
    if (allowed.length === 0) return "channel_blocks_all_builtin_skills"
    if (!allowed.some((selector) => matchesSkillSelector(skill.id, skill.family, selector)))
      return "not_allowed_for_channel"
  }
  switch (skill.imAccess) {
    case "always":
      return undefined
    case "blocked":
      return "skill_blocked_in_im"
    case "opt-in":
      return Array.isArray(allowed) ? undefined : "destructive_opt_in_required"
  }
}

/**
 * The allowance that admits exactly the skills BOTH allowances admit.
 *
 * A queued IM turn runs under the intersection of what was allowed when it was
 * accepted and what is allowed now: it may lose a skill while it waits, never
 * gain one. Two lists intersect selector by selector. A list against a non-list
 * cannot: `inherit` admits every `"always"` skill and no `"opt-in"` one, while
 * the list admits the `"opt-in"` skills it names, so neither value alone is the
 * intersection (taking the list made the turn offer an opt-in skill the current
 * setting no longer admits). That case is spelled out as the concrete ids of the
 * `skills` both admit — an explicit list, which admits exactly the ids it names.
 */
export function intersectChannelSkillAllowances(
  accepted: ChannelSkillAllowance,
  current: ChannelSkillAllowance,
  skills: Iterable<AllowanceSkill>
): ChannelSkillAllowance {
  if (!Array.isArray(accepted) && !Array.isArray(current)) return current
  if (Array.isArray(accepted) && Array.isArray(current)) {
    return intersectSkillSelectors(accepted, current)
  }
  const ids: string[] = []
  for (const skill of skills) {
    if (!channelSkillRefusal(skill, accepted) && !channelSkillRefusal(skill, current)) {
      ids.push(skill.id)
    }
  }
  return ids
}

/** Intersect two selector lists, including the supported `family.*` shorthand. */
export function intersectSkillSelectors(a: readonly string[], b: readonly string[]): string[] {
  const contains = (outer: string, inner: string) =>
    outer === inner || (outer.endsWith(".*") && inner.startsWith(outer.slice(0, -1)))
  return [
    ...new Set(
      a.flatMap((left) =>
        b.flatMap((right) =>
          contains(left, right) ? [right] : contains(right, left) ? [left] : []
        )
      )
    ),
  ]
}
