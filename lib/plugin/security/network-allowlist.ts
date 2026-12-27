/**
 * Plugin network egress allowlist — renderer/browser-path enforcement.
 *
 * The desktop (Tauri) path already enforces a per-plugin egress allowlist in
 * Rust (`src-tauri/src/plugin_api/mod.rs:network_host_allowed`). In web and
 * mobile (Capacitor) mode there is no Rust host, so `ctx.network` fetches go
 * straight to the browser `fetch()`. This module mirrors the Rust matcher
 * exactly so the same `manifest.networkAccess.allowedDomains` clamp applies on
 * every platform, closing the web/mobile exfiltration hole.
 *
 * Keep the matching semantics in lockstep with the Rust implementation:
 *   - host is trimmed, trailing dots stripped, lowercased; empty host → deny
 *   - a plugin with no `allowedDomains` declaration is DENIED (fail-closed)
 *     under every posture — a `network:fetch` grant alone no longer implies
 *     unrestricted egress; `["*"]` is the explicit opt-in
 *   - `["*"]` allows any host, under the `balanced` posture only: under
 *     `strict` a `*` entry admits nothing (`applySecurityPostureToNetworkAccess`)
 *   - `["none"]`, `[]`, or only-blank entries deny all
 *   - otherwise the host must equal, or be a subdomain of, an entry
 */

import type {
  PersistentProcessState,
  PluginProcessAccessRule,
} from "@cognia/plugin-contract/types/plugin/plugin-persistent-process"
import { evaluateFetchTarget } from "@cognia/network-guard"

/** Host security posture (see `pluginSecurityPosture` setting). */
export type PluginSecurityPosture = "strict" | "balanced"

/** The `manifest.networkAccess` block (subset this module cares about). */
export interface NetworkAllowlist {
  allowedDomains?: string[]
  reasoning?: string
  rules?: NetworkAccessRule[]
  literalCredentials?: "observe" | "inspect"
  /** Ports of the plugin's own persistent processes ({@link reachesOwnProcess}). */
  processes?: PluginProcessAccessRule[]
}

export type NetworkHttpMethod = "GET" | "POST" | "PUT" | "DELETE" | "PATCH" | "HEAD" | "OPTIONS"

/** A least-privilege network rule declared by a plugin manifest. */
export interface NetworkAccessRule {
  /** Host suffix (`example.com` includes `api.example.com`) or `*`. */
  domain: string
  /** HTTP methods this rule admits. An empty list admits nothing. */
  methods: NetworkHttpMethod[]
  /** URL pathname globs. `*` matches within and across path segments. */
  paths: string[]
  /** Defaults to HTTPS when omitted. */
  protocols?: Array<"http" | "https">
  /** Defaults to the selected protocol's standard port when omitted. */
  ports?: number[]
}

export type EgressReason =
  | "no-declaration"
  | "strict-no-declaration"
  | "strict-wildcard"
  | "wildcard"
  | "host-match"
  | "host-denied"
  | "bad-url"
  | "bad-scheme"
  | "private-host"
  | "protocol-denied"
  | "port-denied"

export interface EgressDecision {
  allowed: boolean
  reason: EgressReason
}

/**
 * Mirror of the Rust `network_host_allowed` matcher. `host` must equal, or be a
 * subdomain of, one of the (non-blank, non-"none") `patterns`; `"*"` allows any.
 */
export function matchHost(host: string, patterns: string[]): boolean {
  const h = host.trim().replace(/\.+$/, "").toLowerCase()
  if (!h) return false
  if (patterns.some((entry) => entry.trim() === "*")) return true
  return patterns.some((entry) => {
    const e = entry.trim().replace(/^\.+/, "").toLowerCase()
    return e.length > 0 && e !== "none" && (h === e || h.endsWith(`.${e}`))
  })
}

/** Whether a pathname admitted by `next` escapes the union of `previous` globs. */
function pathScopeWidened(next: string[], previous: string[]): boolean {
  // A glob is a small NFA: '*' consumes any character or advances without
  // consuming one. Walk pairs of state sets to test language containment.
  const patterns = [...next, ...previous]
  const offsets: number[] = []
  const tokens: Array<string | undefined> = []
  for (const pattern of patterns) {
    offsets.push(tokens.length)
    tokens.push(...pattern, undefined)
  }
  const closure = (states: Iterable<number>): number[] => {
    const result = new Set(states)
    for (const state of result) if (tokens[state] === "*") result.add(state + 1)
    return [...result].sort((a, b) => a - b)
  }
  const advance = (states: number[], char: string): number[] =>
    closure(
      states.flatMap((state) =>
        tokens[state] === "*" ? [state] : tokens[state] === char ? [state + 1] : []
      )
    )
  const accepts = (states: number[]) => states.some((state) => tokens[state] === undefined)
  const alphabet = [
    ...new Set(tokens.filter((token): token is string => token !== undefined && token !== "*")),
  ]
  let other = "\u0000"
  while (alphabet.includes(other)) other += "\u0000"
  alphabet.push(other)
  // URL pathnames always begin with '/'.
  const pending = [
    [
      advance(closure(offsets.slice(0, next.length)), "/"),
      advance(closure(offsets.slice(next.length)), "/"),
    ],
  ]
  const visited = new Set<string>()
  for (const [offered, granted] of pending) {
    const key = `${offered.join(",")}|${granted.join(",")}`
    if (visited.has(key)) continue
    visited.add(key)
    if (accepts(offered) && !accepts(granted)) return true
    for (const char of alphabet) {
      const following = advance(offered, char)
      if (following.length) pending.push([following, advance(granted, char)])
    }
  }
  return false
}

interface NetworkGrant {
  domain: string
  method: NetworkHttpMethod
  protocol: "http" | "https"
  port?: number
  paths: string[]
}

function normalizeNetworkDomain(domain: string): string {
  const trimmed = domain.trim()
  const normalized = trimmed.replace(/^\.+/, "").toLowerCase()
  // Only a literal '*' grants every host; trailing-dot entries cannot
  // match a hostname after matchHost strips that hostname's trailing dots.
  return (normalized === "*" && trimmed !== "*") || normalized.endsWith(".") ? "" : normalized
}

function hostScopeWidened(current: string[] | undefined, next: string[] | undefined): boolean {
  const domains = (current ?? [])
    .map(normalizeNetworkDomain)
    .filter((domain) => domain && domain !== "none")
  return (next ?? [])
    .map(normalizeNetworkDomain)
    .some(
      (domain) =>
        domain &&
        domain !== "none" &&
        (domain === "*" ? !domains.includes("*") : !matchHost(domain, domains))
    )
}

function networkGrants(access: NetworkAllowlist | undefined): NetworkGrant[] {
  const domains = (access?.allowedDomains ?? access?.rules?.map((rule) => rule.domain) ?? [])
    .map(normalizeNetworkDomain)
    .filter((domain) => domain && domain !== "none")
  const methods: NetworkHttpMethod[] = ["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"]
  const rules: NetworkAccessRule[] =
    access?.rules ??
    domains.map((domain) => ({
      domain,
      methods,
      paths: ["*"],
      protocols: ["http", "https"],
    }))
  const grants: NetworkGrant[] = []
  for (const rule of rules) {
    const domain = normalizeNetworkDomain(rule.domain)
    if (!domain || domain === "none") continue
    for (const clamp of domains) {
      const intersection =
        domain === "*" || matchHost(clamp, [domain])
          ? clamp
          : clamp === "*" || matchHost(domain, [clamp])
            ? domain
            : undefined
      if (!intersection) continue
      for (const method of rule.methods) {
        for (const protocol of rule.protocols ?? ["https"]) {
          const ports =
            access?.rules === undefined
              ? [undefined]
              : (rule.ports ?? [protocol === "https" ? 443 : 80])
          for (const port of ports)
            grants.push({ domain: intersection, method, protocol, port, paths: rule.paths })
        }
      }
    }
  }
  return grants
}

/** Compare effective domain, method, path, protocol and port authority. */
export function hasNetworkAccessWidened(
  current: NetworkAllowlist | undefined,
  next: NetworkAllowlist | undefined
): boolean {
  if (
    current?.literalCredentials === "inspect" &&
    (next?.literalCredentials ?? "observe") === "observe"
  )
    return true
  // Host tools use the effective domain list without request rules. Webview
  // CSP uses only the explicit list, so gaining one is a separate authority.
  if (
    hostScopeWidened(current?.allowedDomains, next?.allowedDomains) ||
    hostScopeWidened(
      current?.allowedDomains ?? current?.rules?.map((rule) => rule.domain),
      next?.allowedDomains ?? next?.rules?.map((rule) => rule.domain)
    )
  )
    return true
  const granted = networkGrants(current)
  return networkGrants(next).some((offer) => {
    const covering = granted.filter(
      (prior) =>
        (prior.domain === "*" ||
          (offer.domain !== "*" && matchHost(offer.domain, [prior.domain]))) &&
        prior.method === offer.method &&
        prior.protocol === offer.protocol &&
        (prior.port === undefined || prior.port === offer.port)
    )
    return pathScopeWidened(
      offer.paths,
      covering.flatMap((prior) => prior.paths)
    )
  })
}

// =============================================================================
// The person's edits to a declared allowlist
// =============================================================================

const ALL_METHODS: NetworkHttpMethod[] = [
  "GET",
  "POST",
  "PUT",
  "DELETE",
  "PATCH",
  "HEAD",
  "OPTIONS",
]

/** One DNS label: letters, digits and inner hyphens, at most 63 characters. */
const HOST_LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/

/**
 * Normalize an allowlist entry a person typed, or null when it is not one.
 *
 * Accepted: `*` (any host), a host name (`api.example.com`, which also covers
 * its subdomains, as `matchHost` does), or a URL whose host is taken
 * (`https://api.example.com/v1` becomes `api.example.com`). Refused: ports,
 * paths without a scheme, wildcards inside a name (`*.example.com` matches
 * nothing in `matchHost`), `none`, trailing dots and anything that is not a
 * DNS name or an IPv4 address. Case and surrounding spaces are ignored.
 */
export function normalizeAllowlistDomain(input: string): string | null {
  const trimmed = input.trim()
  if (trimmed === "*") return "*"
  let host = trimmed.toLowerCase()
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(host)) {
    try {
      const url = new URL(host)
      if (url.port) return null
      host = url.hostname
    } catch {
      return null
    }
  }
  host = host.replace(/^\.+/, "")
  if (!host || host.length > 253 || host === "none" || host.endsWith(".")) return null
  const labels = host.split(".")
  if (!labels.every((label) => HOST_LABEL.test(label))) return null
  return host
}

/**
 * The domains a manifest declares, normalized as `matchHost` reads them:
 * `allowedDomains`, or the rules' domains when only rules are declared.
 * Blank and `none` entries are dropped; order is kept, duplicates removed.
 */
export function declaredNetworkDomains(networkAccess: NetworkAllowlist | undefined): string[] {
  const raw =
    networkAccess?.allowedDomains ?? networkAccess?.rules?.map((rule) => rule.domain) ?? []
  const out: string[] = []
  for (const entry of raw) {
    const domain = normalizeNetworkDomain(entry)
    if (domain && domain !== "none" && !out.includes(domain)) out.push(domain)
  }
  return out
}

/** The person's edits: domains granted beyond the declaration, declared domains taken away. */
export interface NetworkAllowlistOverrides {
  added: readonly string[]
  removed: readonly string[]
}

/**
 * The allowlist the host enforces once the person's edits apply. Every gate
 * reads this one result, so `ctx.network`, the Rust egress gate, the webview
 * CSP and promoted host tools agree:
 *
 *   - a removed domain leaves `allowedDomains` and takes its rules with it;
 *   - an added domain joins `allowedDomains` (or, for a manifest that declares
 *     only rules, becomes a rule) admitting every method and path over http
 *     and https: it is the person's explicit grant;
 *   - a plugin that declared nothing gets exactly the added domains;
 *   - removing every domain leaves an empty list, which denies all egress.
 *
 * The security posture is applied to the result afterwards, once, by
 * `effectivePluginNetworkAccess` (`applySecurityPostureToNetworkAccess`).
 * Returns `networkAccess` itself when there are no edits.
 */
export function applyNetworkAllowlistOverrides(
  networkAccess: NetworkAllowlist | undefined,
  overrides: NetworkAllowlistOverrides | undefined
): NetworkAllowlist | undefined {
  const removed = new Set(
    (overrides?.removed ?? []).map(normalizeNetworkDomain).filter((domain) => domain)
  )
  const added = (overrides?.added ?? [])
    .map((entry) => normalizeAllowlistDomain(entry))
    .filter((domain): domain is string => domain !== null)
  if (removed.size === 0 && added.length === 0) return networkAccess
  const kept = declaredNetworkDomains(networkAccess).filter((domain) => !removed.has(domain))
  const granted = added.filter((domain) => !kept.includes(domain))
  const grantRules: NetworkAccessRule[] = granted.map((domain) => ({
    domain,
    methods: [...ALL_METHODS],
    paths: ["*"],
    protocols: ["http", "https"],
  }))
  const rules = networkAccess?.rules
    ?.filter((rule) => !removed.has(normalizeNetworkDomain(rule.domain)))
    .concat(grantRules)
  const declaresDomains = networkAccess?.allowedDomains !== undefined || rules === undefined
  return {
    ...networkAccess,
    ...(declaresDomains ? { allowedDomains: [...kept, ...granted] } : {}),
    ...(rules ? { rules } : {}),
  }
}

// =============================================================================
// The security posture
// =============================================================================

function isWildcardEntry(entry: string): boolean {
  return entry.trim() === "*"
}

/** A named entry: not the wildcard, not blank, not `none`. */
function isNamedEntry(entry: string): boolean {
  const trimmed = entry.trim()
  return trimmed !== "" && trimmed !== "*" && trimmed.toLowerCase() !== "none"
}

/**
 * Whether the allowlist lets the plugin reach any host: a `*` entry that no
 * named entry on the other side narrows. That is `allowedDomains` holding `*`
 * with no rules, or with a `*` rule; or a `*` rule with no `allowedDomains`,
 * or with an `allowedDomains` that holds `*`. A `*` clamped by named entries
 * (`allowedDomains: ["*"]` over rules naming `api.a.com`, or a `*` rule under
 * `allowedDomains: ["a.com"]`) reaches only those names and is not wildcard
 * egress. Pure.
 */
export function hasWildcardEgress(networkAccess: NetworkAllowlist | undefined): boolean {
  const domains = networkAccess?.allowedDomains
  const rules = networkAccess?.rules
  const wildcardDomain = domains?.some(isWildcardEntry) ?? false
  const wildcardRule = rules?.some((rule) => isWildcardEntry(rule.domain)) ?? false
  if (domains === undefined) return wildcardRule
  if (!wildcardDomain) return false
  return rules === undefined || wildcardRule
}

/**
 * The allowlist the security posture leaves. `balanced` changes nothing.
 * Under `strict` a `*` entry admits nothing on its own; named entries keep
 * what they admit:
 *
 *   - `*` in `allowedDomains` is replaced by the domains the named rules
 *     reach (none when the manifest declares no rules), so a `*` that only
 *     clamped named rules keeps exactly their reach;
 *   - a `*` rule becomes one rule per named `allowedDomains` entry, with the
 *     rule's methods, paths, protocols and ports (none without such
 *     entries), so a `*` rule clamped to named domains keeps that reach.
 *
 * A plugin that declares nothing stays undeclared (refused under both
 * postures), and the domains a person added in the allowlist editor are
 * named entries, so they are still admitted. Every gate reads the result:
 * `ctx.network`, the native egress allowlist, the webview CSP, a Node
 * plugin's scope and promoted host tools. Idempotent; returns
 * `networkAccess` itself when nothing changes.
 */
export function applySecurityPostureToNetworkAccess<T extends NetworkAllowlist>(
  networkAccess: T | undefined,
  posture: PluginSecurityPosture
): T | undefined {
  if (posture !== "strict" || !networkAccess) return networkAccess
  const domains = networkAccess.allowedDomains
  const rules = networkAccess.rules
  const wildcardDomain = domains?.some(isWildcardEntry) ?? false
  const wildcardRule = rules?.some((rule) => isWildcardEntry(rule.domain)) ?? false
  if (!wildcardDomain && !wildcardRule) return networkAccess

  const namedDomains = (domains ?? []).filter(isNamedEntry)
  const namedRules = (rules ?? []).filter((rule) => !isWildcardEntry(rule.domain))
  const nextRules = rules?.flatMap((rule) =>
    isWildcardEntry(rule.domain) ? namedDomains.map((domain) => ({ ...rule, domain })) : [rule]
  )
  const nextDomains = wildcardDomain
    ? [...new Set([...namedDomains, ...namedRules.map((rule) => rule.domain).filter(isNamedEntry)])]
    : domains
  return {
    ...networkAccess,
    ...(nextDomains !== undefined ? { allowedDomains: nextDomains } : {}),
    ...(nextRules !== undefined ? { rules: nextRules } : {}),
  }
}

/** The domain list an allowlist admits, normalized (what the settings UI shows as effective). */
export function effectiveNetworkDomains(networkAccess: NetworkAllowlist | undefined): string[] {
  return declaredNetworkDomains(networkAccess)
}

/** Extract a hostname from a URL string; `null` when it cannot be parsed. */
export function hostFromUrl(url: string): string | null {
  try {
    return new URL(url).hostname
  } catch {
    return null
  }
}

/**
 * Decide whether `url` is a permitted egress target for a plugin whose manifest
 * declared `networkAccess`. Pure — returns a decision, never throws.
 *
 * The posture is applied here too (`applySecurityPostureToNetworkAccess`,
 * idempotent), so a caller holding a raw declaration gets the same answer as
 * one holding the effective allowlist. A host only a `*` entry would have
 * admitted is refused under `strict` with `strict-wildcard`.
 */
export function evaluateEgress(
  url: string,
  networkAccess: NetworkAllowlist | undefined,
  posture: PluginSecurityPosture = "balanced"
): EgressDecision {
  const target = evaluateFetchTarget(url)
  if (!target.allowed) return { allowed: false, reason: target.reason }
  const host = target.host!

  const declared = networkAccess?.allowedDomains ?? networkAccess?.rules?.map((rule) => rule.domain)
  if (!declared) {
    // No declaration: deny under every posture (fail-closed) — matches the
    // Rust host gate and the webview CSP. `["*"]` is the explicit opt-in to
    // unrestricted egress.
    return posture === "strict"
      ? { allowed: false, reason: "strict-no-declaration" }
      : { allowed: false, reason: "no-declaration" }
  }

  const effective = applySecurityPostureToNetworkAccess(networkAccess, posture)
  const domains = effective?.allowedDomains ?? effective?.rules?.map((rule) => rule.domain) ?? []
  if (domains.some(isWildcardEntry)) {
    return { allowed: true, reason: "wildcard" }
  }
  if (matchHost(host, domains)) return { allowed: true, reason: "host-match" }
  return effective !== networkAccess && declared.some(isWildcardEntry)
    ? { allowed: false, reason: "strict-wildcard" }
    : { allowed: false, reason: "host-denied" }
}

/**
 * Two-pointer glob matcher supporting `*` (matches zero or more characters),
 * equivalent to anchored wildcard regex matching without per-request
 * `new RegExp(...)` compilation or exponential backtracking (`O(N * M)` worst-case).
 */
function wildcardPathMatches(pathname: string, pattern: string): boolean {
  let pIdx = 0
  let sIdx = 0
  let starIdx = -1
  let matchIdx = 0
  while (sIdx < pathname.length) {
    if (pIdx < pattern.length && pattern.charCodeAt(pIdx) === 42 /* '*' */) {
      starIdx = pIdx
      matchIdx = sIdx
      pIdx += 1
    } else if (pIdx < pattern.length && pattern.charCodeAt(pIdx) === pathname.charCodeAt(sIdx)) {
      pIdx += 1
      sIdx += 1
    } else if (starIdx !== -1) {
      pIdx = starIdx + 1
      matchIdx += 1
      sIdx = matchIdx
    } else {
      return false
    }
  }
  while (pIdx < pattern.length && pattern.charCodeAt(pIdx) === 42 /* '*' */) {
    pIdx += 1
  }
  return pIdx === pattern.length
}

/**
 * Decide whether a request is admitted by the optional method/path rules.
 * Legacy manifests without `rules` retain their domain-only behavior.
 */
export function evaluateNetworkRequest(
  url: string,
  method: NetworkHttpMethod,
  networkAccess: NetworkAllowlist | undefined,
  posture: PluginSecurityPosture = "balanced"
): EgressDecision & { rule?: NetworkAccessRule } {
  const domainDecision = evaluateEgress(url, networkAccess, posture)
  if (!domainDecision.allowed) return domainDecision

  // The rules the posture leaves: under strict a `*` rule only keeps the
  // named domains it was clamped to.
  const rules = applySecurityPostureToNetworkAccess(networkAccess, posture)?.rules
  if (rules === undefined) return domainDecision

  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return { allowed: false, reason: "bad-url" }
  }

  const requestRules = rules.filter(
    (candidate) =>
      matchHost(parsed.hostname, [candidate.domain]) &&
      candidate.methods.includes(method) &&
      candidate.paths.some((pattern) => wildcardPathMatches(parsed.pathname, pattern))
  )
  if (!requestRules.length) return { allowed: false, reason: "host-denied" }
  const protocol = parsed.protocol.slice(0, -1) as "http" | "https"
  const protocolRules = requestRules.filter((candidate) =>
    (candidate.protocols ?? ["https"]).includes(protocol)
  )
  if (!protocolRules.length) return { allowed: false, reason: "protocol-denied" }
  const port = parsed.port ? Number(parsed.port) : protocol === "https" ? 443 : 80
  const rule = protocolRules.find((candidate) =>
    (candidate.ports ?? [protocol === "https" ? 443 : 80]).includes(port)
  )
  return rule
    ? { allowed: true, reason: "host-match", rule }
    : { allowed: false, reason: "port-denied" }
}

/** What {@link reachesOwnProcess} needs to know about a persistent process. */
export interface ReachableProcess {
  declarationId: string
  state: PersistentProcessState
  ports: Readonly<Record<string, number>>
}

/**
 * Whether the request goes to a port that the Host assigned to one of the
 * plugin's own persistent processes, and `networkAccess.processes` admits it
 * (ADR-0277). `processes` holds only the plugin's own instances.
 *
 * This is the one way to a loopback address, which every other rule refuses. It
 * covers exactly `http://127.0.0.1`, because the process was only shown to own
 * the port there, and only while it is up: before that, another program may be
 * listening. Mirrors `request_allowed` in
 * `crates/cognia-plugin-runtime/src/persistent_processes.rs`; both sides run
 * `protocol/persistent-process-fixtures.json`.
 */
export function reachesOwnProcess(
  url: string,
  method: string,
  networkAccess: Pick<NetworkAllowlist, "processes"> | undefined,
  processes: readonly ReachableProcess[]
): boolean {
  const rules = networkAccess?.processes
  if (!rules?.length || processes.length === 0) return false
  let target: URL
  try {
    target = new URL(url)
  } catch {
    return false
  }
  if (target.protocol !== "http:" || target.hostname !== "127.0.0.1") return false
  const port = target.port ? Number(target.port) : 80
  return rules.some(
    (rule) =>
      rule.methods.some((candidate) => candidate.toUpperCase() === method.toUpperCase()) &&
      rule.paths.some((pattern) => wildcardPathMatches(target.pathname, pattern)) &&
      processes.some(
        (process) =>
          process.declarationId === rule.process &&
          (process.state === "ready" || process.state === "unhealthy") &&
          process.ports[rule.port] === port
      )
  )
}

/** Thrown by {@link assertEgressAllowed} when an egress target is not allowed. */
export class PluginEgressError extends Error {
  readonly pluginId: string
  readonly url: string
  readonly host: string
  readonly reason: EgressReason

  constructor(pluginId: string, url: string, host: string, reason: EgressReason) {
    super(`network egress to ${host} is not in plugin ${pluginId}'s allowedDomains`)
    this.name = "PluginEgressError"
    this.pluginId = pluginId
    this.url = url
    this.host = host
    this.reason = reason
  }
}

export class PluginNetworkPolicyError extends PluginEgressError {
  readonly method: NetworkHttpMethod

  constructor(pluginId: string, url: string, method: NetworkHttpMethod, reason: EgressReason) {
    super(pluginId, url, hostFromUrl(url) ?? url, reason)
    this.name = "PluginNetworkPolicyError"
    this.method = method
    this.message = `network policy denied ${method} ${url} for plugin ${pluginId}`
  }
}

/**
 * Enforce the egress allowlist for a renderer-side plugin fetch. Throws
 * {@link PluginEgressError} when the target host is not permitted.
 */
export function assertEgressAllowed(
  pluginId: string,
  url: string,
  networkAccess: NetworkAllowlist | undefined,
  posture: PluginSecurityPosture = "balanced"
): void {
  const decision = evaluateEgress(url, networkAccess, posture)
  if (!decision.allowed) {
    throw new PluginEgressError(pluginId, url, hostFromUrl(url) ?? url, decision.reason)
  }
}

/** Enforce domain plus optional HTTP method/path rules for one request. */
export function assertNetworkRequestAllowed(
  pluginId: string,
  url: string,
  method: NetworkHttpMethod,
  networkAccess: NetworkAllowlist | undefined,
  posture: PluginSecurityPosture = "balanced"
): void {
  const decision = evaluateNetworkRequest(url, method, networkAccess, posture)
  if (!decision.allowed) {
    if (networkAccess?.rules !== undefined && evaluateEgress(url, networkAccess, posture).allowed) {
      throw new PluginNetworkPolicyError(pluginId, url, method, decision.reason)
    }
    throw new PluginEgressError(pluginId, url, hostFromUrl(url) ?? url, decision.reason)
  }
}
