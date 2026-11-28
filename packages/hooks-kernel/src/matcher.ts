import type { AgentIdentity } from "./types"

/**
 * Test whether a hook group's matcher applies to `target`. Pinned by
 * `hooks/matcher-conformance.json`, which the Rust runner reads too.
 *
 *   - omitted / "*" / empty → match all
 *   - `[A-Za-z0-9_-, |]` only → exact set, split on `[|,]`, trimmed
 *     (`narrowExactSet`: `[A-Za-z0-9_|]`, split on `|` only)
 *   - anything else → unanchored regex; an invalid regex matches nothing
 */
const matcherRegexCache = new Map<string, RegExp | null>()

export function matcherMatches(matcher: unknown, target: string, narrowExactSet = false): boolean {
  if (matcher == null) return true
  const m = String(matcher).trim()
  if (m === "" || m === "*") return true
  const exactPattern = narrowExactSet ? /^[A-Za-z0-9_|]+$/ : /^[A-Za-z0-9_\-, |]+$/
  if (exactPattern.test(m)) {
    const separator = narrowExactSet ? /\|/ : /[|,]/
    return m.split(separator).some((alt) => alt.trim() === target)
  }
  // Compiled once per pattern — this runs for every tool call of a session.
  let re = matcherRegexCache.get(m)
  if (re === undefined) {
    try {
      re = new RegExp(m)
    } catch {
      re = null
    }
    matcherRegexCache.set(m, re)
  }
  return re ? re.test(target) : false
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
