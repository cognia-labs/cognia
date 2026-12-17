/**
 * Hook matcher and agent-selector evaluation utilities.
 *
 * Resolves agent identity from hook inputs and matches target strings against
 * wildcard, exact-set, or safe regular expression selectors consistently
 * across TypeScript and Rust runners.
 */

import { compileSafePattern, REGEX_INPUT_CAP, REGEX_PATTERN_CAP } from "@cognia/redact"
import type { AgentIdentity, HookInput } from "./types"

/** Only the SDK can match canonical model aliases and unknown-model fallbacks. */
export function usesSdkModelMatcher(eventName: string): boolean {
  return eventName === "PreModelSwitch" || eventName === "PostModelSwitch"
}

/** A Task subagent takes precedence over the identity of the turn that spawned it. */
export function resolveAgentIdentity(
  input: HookInput | undefined,
  session: { agentKind?: string; agentRef?: string } = {}
): AgentIdentity {
  const sdkAgentId = typeof input?.agent_id === "string" ? input.agent_id : undefined
  const sdkAgentType = typeof input?.agent_type === "string" ? input.agent_type : undefined
  const kind = sdkAgentId ? "subagent" : session.agentKind
  const agentRef = sdkAgentType ?? sdkAgentId ?? session.agentRef
  return {
    ...(kind ? { agent_kind: kind } : {}),
    ...(agentRef ? { agent_ref: agentRef } : {}),
  }
}

/**
 * Test whether a hook group's matcher applies to `target`. Pinned by
 * `hooks/matcher-conformance.json`, which the Rust runner reads too.
 *
 *   - omitted / "*" / empty → match all
 *   - `[A-Za-z0-9_-, |]` only → exact set, split on `[|,]`, trimmed
 *     (`narrowExactSet`: `[A-Za-z0-9_|]`, split on `|` only)
 *   - anything else → unanchored regex; an invalid regex matches nothing
 */
export function matcherMatches(matcher: unknown, target: string, narrowExactSet = false): boolean {
  if (matcher == null) return true
  const m = String(matcher).trim()
  if (m === "" || m === "*") return true
  const exactPattern = narrowExactSet ? /^[A-Za-z0-9_|]+$/ : /^[A-Za-z0-9_\-, |]+$/
  if (exactPattern.test(m)) {
    const separator = narrowExactSet ? /\|/ : /[|,]/
    return m.split(separator).some((alt) => alt.trim() === target)
  }
  if (m.length > REGEX_PATTERN_CAP || target.length > REGEX_INPUT_CAP) return false
  // The cross-runner contract includes anchored literal exclusions.
  const exclusion = /^\^\(\?!([A-Za-z0-9_|-]+)\$\)\.\*$/.exec(m)
  if (exclusion?.[1]) return !exclusion[1].split("|").includes(target)
  // A single word capture repeated verbatim has a bounded linear check.
  const repeat = /^\^([\w-]*)\(\\w\+\)([\w-]*)\\1\$$/.exec(m)
  if (repeat) {
    const [, prefix = "", separator = ""] = repeat
    const width = (target.length - prefix.length - separator.length) / 2
    if (!Number.isInteger(width) || width < 1) return false
    const word = target.slice(prefix.length, prefix.length + width)
    return /^\w+$/.test(word) && target === prefix + word + separator + word
  }
  return compileSafePattern(m, false)?.test(target) ?? false
}

/**
 * Test a group's `agents` selector against the event's identity. Absent
 * selector → match all, so every pre-existing config is untouched. A present
 * selector matches when it applies to EITHER `agent_kind` or `agent_ref`.
 *
 * An unidentified event never matches a present selector: a hook that asked to
 * be narrowed must not fire on a turn whose agent we cannot name.
 */
export function agentsMatch(selector: unknown, identity?: AgentIdentity): boolean {
  if (selector == null) return true
  const sel = String(selector).trim()
  if (sel === "" || sel === "*") return true
  return [identity?.agent_kind, identity?.agent_ref]
    .filter((v): v is string => typeof v === "string" && v.length > 0)
    .some((target) => matcherMatches(sel, target))
}
