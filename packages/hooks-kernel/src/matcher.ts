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

/** Simple wildcard glob matcher (`*`, `?`) without catastrophic backtracking. */
function globMatches(pattern: string, value: string): boolean {
  let pi = 0
  let vi = 0
  let starPi = -1
  let starVi = 0
  while (vi < value.length) {
    if (pi < pattern.length && (pattern[pi] === "?" || pattern[pi] === value[vi])) {
      pi += 1
      vi += 1
    } else if (pi < pattern.length && pattern[pi] === "*") {
      starPi = pi++
      starVi = vi
    } else if (starPi !== -1) {
      pi = starPi + 1
      vi = ++starVi
    } else {
      return false
    }
  }
  while (pi < pattern.length && pattern[pi] === "*") pi += 1
  return pi === pattern.length
}

function ruleToolMatches(ruleTool: string, toolName: string): boolean {
  if (ruleTool === "*" || ruleTool === toolName) return true
  if (ruleTool.includes("*") || ruleTool.includes("?")) return globMatches(ruleTool, toolName)
  if (ruleTool.startsWith("mcp__") && !ruleTool.slice(5).includes("__")) {
    return toolName.startsWith(`${ruleTool}__`)
  }
  return false
}

function primaryToolArg(toolName: string, input: Record<string, unknown> | undefined): string {
  if (!input) return ""
  const keys =
    toolName === "Bash" || toolName === "PowerShell"
      ? ["command", "cmd"]
      : toolName === "WebFetch"
        ? ["url"]
        : toolName === "WebSearch"
          ? ["query"]
          : toolName === "Glob" || toolName === "Grep"
            ? ["pattern", "path"]
            : ["file_path", "path", "notebook_path", "command", "url", "pattern", "query"]
  for (const key of keys) {
    const val = input[key]
    if (typeof val === "string") return val
  }
  return ""
}

/**
 * Evaluate a Claude Code hook `if` permission-rule condition (e.g. `"Bash(git *)"`,
 * `"Edit(*.ts)"`, `"WebFetch(domain:example.com)"`, `"mcp__github__create_pr(repo:acme*)"`).
 *
 * Absent or blank `if` matches unconditionally. When `if` is set on a fire
 * without a `toolName` (non-tool event), returns `false` so scoped tool hooks
 * never run unconditionally on unrelated events.
 */
export function ifConditionMatches(
  condition: unknown,
  toolName?: string,
  toolInput?: unknown
): boolean {
  if (condition == null) return true
  if (typeof condition !== "string") return false
  const trimmed = condition.trim()
  if (trimmed === "" || trimmed === "*") return true
  if (!toolName) return false

  const open = trimmed.indexOf("(")
  if (open === -1) return ruleToolMatches(trimmed, toolName)
  if (!trimmed.endsWith(")")) return false

  const ruleTool = trimmed.slice(0, open).trim()
  const specifier = trimmed.slice(open + 1, -1).trim()
  if (!ruleTool || !ruleToolMatches(ruleTool, toolName)) return false
  if (specifier === "" || specifier === "*") return true

  const inputRecord =
    toolInput && typeof toolInput === "object" && !Array.isArray(toolInput)
      ? (toolInput as Record<string, unknown>)
      : undefined

  // Named parameter rule: `WebFetch(domain:example.com)` or `Tool(param:glob)`.
  const colon = specifier.indexOf(":")
  if (colon > 0) {
    const param = specifier.slice(0, colon).trim()
    const pattern = specifier.slice(colon + 1).trim()
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(param)) {
      if (param === "domain") {
        const rawUrl = typeof inputRecord?.url === "string" ? inputRecord.url : ""
        try {
          const host = new URL(rawUrl).hostname.toLowerCase()
          return globMatches(pattern.toLowerCase(), host)
        } catch {
          return false
        }
      }
      if (inputRecord && Object.prototype.hasOwnProperty.call(inputRecord, param)) {
        const val = inputRecord[param]
        const text = typeof val === "string" ? val : val == null ? "" : String(val)
        return globMatches(pattern, text)
      }
    }
  }

  const target = primaryToolArg(toolName, inputRecord)
  return target.length > 0 && globMatches(specifier, target)
}
