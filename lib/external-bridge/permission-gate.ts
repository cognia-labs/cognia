/**
 * Permission gate for the External Bridge MCP server.
 *
 * Every handler call routes through `checkScope` before doing any work; the
 * gate's only inputs are the requested scope + the user's enabled scope
 * whitelist (sourced from `AppSettings.externalBridge.enabledScopes`).
 *
 * The whitelist is the **only** source of truth for "what the bridge can
 * see". `DEFAULT_ENABLED_SCOPES` holds only `retrieval:code` and
 * `retrieval:project`, which reach nothing until the user grants a workspace
 * root to a client; every other scope requires an explicit toggle in Settings.
 */

import type {
  BridgeScope,
  ExternalBridgeSettings,
  RetrievalBridgeDomain,
} from "@cognia/plugin-contract/types/external-bridge/index"
import {
  RETRIEVAL_SCOPE_BY_DOMAIN,
  RUNTIME_ENTITY_TO_SCOPE,
  TOOL_TO_SCOPE,
  type ScopeCheckResult,
} from "./types"

/**
 * Check whether the caller is allowed to invoke a scope right now.
 *
 * `settings` may be `undefined` when the server is freshly started before
 * the user has visited Settings — treated as "all OFF" so the gate stays
 * deny-by-default.
 */
export function checkScope(
  settings: ExternalBridgeSettings | undefined,
  scope: BridgeScope
): ScopeCheckResult {
  if (!settings) {
    return { allowed: false, reason: "external bridge not configured" }
  }
  if (!settings.enabled) {
    return { allowed: false, reason: "external bridge disabled" }
  }
  if (!settings.enabledScopes.includes(scope)) {
    return {
      allowed: false,
      reason: `scope '${scope}' not enabled — toggle it in Settings → External Bridge`,
    }
  }
  return { allowed: true }
}

/**
 * Resolve the scope a tool requires. Returns `undefined` for tools not
 * registered in `TOOL_TO_SCOPE`; callers must treat that as "unknown tool"
 * and deny.
 */
export function requiredScopeForTool(toolName: string): BridgeScope | undefined {
  return TOOL_TO_SCOPE[toolName]
}

/**
 * Resolve the scope a `runtime_query` call requires based on the
 * `entityType` argument.
 */
export function requiredScopeForRuntimeEntity(entityType: string): BridgeScope | undefined {
  return RUNTIME_ENTITY_TO_SCOPE[entityType]
}

/**
 * Convenience wrapper: check a tool call by name. For `runtime_query`,
 * caller must use `checkRuntimeCall` instead because the scope depends on
 * the entityType arg.
 */
export function checkToolCall(
  settings: ExternalBridgeSettings | undefined,
  toolName: string
): ScopeCheckResult {
  const scope = requiredScopeForTool(toolName)
  if (!scope) {
    return { allowed: false, reason: `unknown tool '${toolName}'` }
  }
  return checkScope(settings, scope)
}

/** Convenience wrapper for `runtime_query` calls. */
export function checkRuntimeCall(
  settings: ExternalBridgeSettings | undefined,
  entityType: string
): ScopeCheckResult {
  const scope = requiredScopeForRuntimeEntity(entityType)
  if (!scope) {
    return { allowed: false, reason: `unknown runtime entity '${entityType}'` }
  }
  return checkScope(settings, scope)
}

/** The domains a `retrieval_*` call asked for, split by this caller's scopes. */
export interface RetrievalScopeCheck {
  granted: RetrievalBridgeDomain[]
  notGranted: RetrievalBridgeDomain[]
  /** Allowed when at least one requested domain is granted; otherwise the first refusal. */
  check: ScopeCheckResult
  /** The scope the audit row records: the first granted domain's, else the first requested one's. */
  scope: BridgeScope
}

/**
 * Check a `retrieval_*` call by the domains it reaches (ADR-0115 §12, D27): a
 * call proceeds with the domains its scopes open and reports the rest; it is
 * refused only when none of them is open. `domains` must not be empty.
 */
export function checkRetrievalCall(
  settings: ExternalBridgeSettings | undefined,
  domains: readonly RetrievalBridgeDomain[]
): RetrievalScopeCheck {
  const granted: RetrievalBridgeDomain[] = []
  const notGranted: RetrievalBridgeDomain[] = []
  let refusal: ScopeCheckResult | undefined
  for (const domain of domains) {
    const check = checkScope(settings, RETRIEVAL_SCOPE_BY_DOMAIN[domain])
    if (check.allowed) granted.push(domain)
    else {
      notGranted.push(domain)
      refusal ??= check
    }
  }
  const first = granted[0] ?? domains[0]!
  return {
    granted,
    notGranted,
    check:
      granted.length > 0
        ? { allowed: true }
        : (refusal ?? { allowed: false, reason: "no retrieval domain requested" }),
    scope: RETRIEVAL_SCOPE_BY_DOMAIN[first],
  }
}
