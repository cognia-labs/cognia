/**
 * One-way import of `~/.ssh/config` into saved SSH host profiles.
 *
 * Import, not sync. Nothing here writes back to the file and nothing watches
 * it: the config is read once, turned into a plan the user approves, and then
 * the profiles are theirs. A two-way binding would have to reconcile a format
 * far richer than this app's model, and would silently lose whatever it could
 * not represent on the next write.
 *
 * That richness is the reason for [`SshConfigNotice`]. OpenSSH configs are full
 * of things a host list cannot hold — `Match` blocks, `Host *` defaults,
 * `Include`, `ProxyCommand` — and quietly dropping them would leave the user
 * believing an alias was imported faithfully when its most important line was
 * discarded. Everything skipped or narrowed is named, with the line it came
 * from.
 *
 * Secrets are not imported because there are none to import: `~/.ssh/config`
 * holds key *paths*, never passphrases.
 */

import {
  nextSshHostId,
  type DynamicForward,
  type LocalForward,
  type RemoteForward,
  type SshHostProfile,
} from "./ssh-profiles"

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

export interface ParsedForward {
  /** Present only when the config named one; always narrowed on import. */
  bindAddress?: string
  listenPort: number
  destinationHost: string
  destinationPort: number
}

export interface ParsedDynamicForward {
  bindAddress?: string
  localPort: number
}

export interface SshConfigHostEntry {
  /** Literal aliases from the `Host` line(s). Patterns are reported, not kept. */
  aliases: string[]
  hostName?: string
  user?: string
  port?: number
  identityFile?: string
  /** All `IdentityFile` values matched in OpenSSH order (first is imported). */
  identityFiles?: string[]
  /** Raw `ProxyJump` value, resolved into hops by the planner. */
  proxyJump?: string
  /** Raw `ProxyCommand` template (`%h`, `%p`, `%r`) imported for stdio tunneling. */
  proxyCommand?: string
  localForwards: ParsedForward[]
  remoteForwards: ParsedForward[]
  dynamicForwards: ParsedDynamicForward[]
  /** 1-based line of the `Host` line this block opened with. */
  line: number
}

export type SshConfigNoticeKind =
  | "wildcardHost"
  | "matchBlock"
  | "include"
  | "proxyCommand"
  | "malformedForward"
  | "malformedPort"
  | "missingHostName"
  | "unsupportedDirective"

export interface SshConfigNotice {
  kind: SshConfigNoticeKind
  /** 1-based line in the source file. */
  line: number
  /** The alias or directive the notice is about. */
  subject: string
}

export interface SshConfigDocument {
  entries: SshConfigHostEntry[]
  notices: SshConfigNotice[]
}

/** Directives this app models. Everything else is reported, not guessed at. */
const SUPPORTED = new Set([
  "host",
  "hostname",
  "user",
  "port",
  "identityfile",
  "proxyjump",
  "proxycommand",
  "localforward",
  "remoteforward",
  "dynamicforward",
])

/**
 * Directives that are common, harmless, and genuinely irrelevant here.
 *
 * Reporting these would bury the notices that matter under a wall of
 * `StrictHostKeyChecking` — this app's TOFU store answers that question, and
 * `Compression` has no surface to land on.
 */
const IGNORABLE = new Set([
  "addkeystoagent",
  "compression",
  "controlmaster",
  "controlpath",
  "controlpersist",
  "forwardagent",
  "forwardx11",
  "forwardx11trusted",
  "hostkeyalgorithms",
  "identitiesonly",
  "loglevel",
  "pubkeyauthentication",
  "serveralivecountmax",
  "serveraliveinterval",
  "sethostkeyalgorithmstoavoid",
  "stricthostkeychecking",
  "tcpkeepalive",
  "userknownhostsfile",
])

function isPattern(alias: string): boolean {
  return alias.includes("*") || alias.includes("?") || alias.startsWith("!")
}

function unquote(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

/** Strip an unquoted trailing `# comment` token while preserving quoted `#` values (A22). */
function stripInlineComment(raw: string): string {
  let inQuotes = false
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (ch === '"') {
      inQuotes = !inQuotes
    } else if (ch === "#" && !inQuotes && (i === 0 || /\s/.test(raw[i - 1]!))) {
      return raw.slice(0, i).trimEnd()
    }
  }
  return raw.trimEnd()
}

/** Split a config line into its keyword and the rest, honouring `key = value` and `key=value`. */
function splitDirective(line: string): { keyword: string; value: string } | null {
  const trimmed = stripInlineComment(line.trim())
  if (!trimmed || trimmed.startsWith("#")) return null
  const match = /^([^\s=]+)(?:\s*=\s*|\s+)(.*)$/.exec(trimmed)
  if (!match) return { keyword: trimmed.toLowerCase(), value: "" }
  return {
    keyword: match[1]!.toLowerCase(),
    value: match[2]!.trim(),
  }
}

/**
 * `host:port`, `[v6]:port`, or a bare port.
 *
 * IPv6 needs the bracket form to be unambiguous at all, so it is handled first
 * rather than left to the generic last-colon rule.
 */
function splitHostPort(token: string): { host?: string; port: number } | null {
  const bracketed = /^\[([^\]]+)\]:(\d+)$/.exec(token)
  if (bracketed) {
    return { host: bracketed[1], port: Number(bracketed[2]) }
  }
  const lastColon = token.lastIndexOf(":")
  if (lastColon < 0) {
    const port = Number(token)
    return Number.isInteger(port) && port > 0 ? { port } : null
  }
  const host = token.slice(0, lastColon)
  const port = Number(token.slice(lastColon + 1))
  if (!host || !Number.isInteger(port) || port < 1 || port > 65_535) return null
  return { host, port }
}

function parseForward(value: string): ParsedForward | null {
  const tokens = value.split(/\s+/).filter(Boolean)
  if (tokens.length !== 2) return null
  const listen = splitHostPort(tokens[0])
  const destination = splitHostPort(tokens[1])
  if (!listen || !destination?.host) return null
  if (listen.port < 1 || listen.port > 65_535) return null
  return {
    ...(listen.host ? { bindAddress: listen.host } : {}),
    listenPort: listen.port,
    destinationHost: destination.host,
    destinationPort: destination.port,
  }
}

function globMatches(pattern: string, target: string): boolean {
  // A star consumes as little as possible. Only the latest star can
  // extend the current match, so adjacent stars never multiply the search.
  let cursor = 0,
    index = 0,
    star = -1,
    start = 0
  while (index < target.length) {
    if (pattern[cursor] === "*") {
      star = cursor++
      start = index
    } else if (pattern[cursor] === "?" || pattern[cursor] === target[index]) {
      cursor++
      index++
    } else if (star >= 0) {
      cursor = star + 1
      index = ++start
    } else return false
  }
  while (pattern[cursor] === "*") cursor++
  return cursor === pattern.length
}

/**
 * OpenSSH `Host` pattern-list evaluation: matches when at least one positive
 * token matches `alias` and no `!negated` token matches `alias`.
 */
function matchesHostPatterns(alias: string, patterns: readonly string[]): boolean {
  let matchedPositive = false
  for (const token of patterns) {
    if (token.startsWith("!")) {
      const inner = token.slice(1)
      if (inner && globMatches(inner, alias)) return false
      continue
    }
    if (globMatches(token, alias)) matchedPositive = true
  }
  return matchedPositive
}

function parseDynamicForward(value: string): ParsedDynamicForward | null {
  const tokens = value.split(/\s+/).filter(Boolean)
  if (tokens.length !== 1) return null
  const listen = splitHostPort(tokens[0]!)
  if (!listen || listen.port < 1 || listen.port > 65_535) return null
  return {
    ...(listen.host ? { bindAddress: listen.host } : {}),
    localPort: listen.port,
  }
}

interface RawHostBlock {
  patterns: string[]
  literals: string[]
  line: number
  implicitGlobal?: boolean
  hostName?: string
  user?: string
  port?: number
  identityFiles: string[]
  proxyJump?: string
  proxyCommand?: string
  proxyCommandLines: number[]
  localForwards: ParsedForward[]
  remoteForwards: ParsedForward[]
  dynamicForwards: ParsedDynamicForward[]
}

export function parseSshConfig(text: string): SshConfigDocument {
  const notices: SshConfigNotice[] = []
  const globalBlock: RawHostBlock = {
    patterns: ["*"],
    literals: [],
    line: 1,
    implicitGlobal: true,
    identityFiles: [],
    proxyCommandLines: [],
    localForwards: [],
    remoteForwards: [],
    dynamicForwards: [],
  }
  const blocks: RawHostBlock[] = [globalBlock]
  let current: RawHostBlock | null = globalBlock
  // A `Match` block runs until the next `Host`/`Match`, and nothing inside it
  // can be attributed to a specific host — so its body is skipped wholesale
  // rather than leaking onto whichever alias happened to precede it.
  let inMatch = false

  text.split(/\r?\n/).forEach((raw, index) => {
    const line = index + 1
    const directive = splitDirective(raw)
    if (!directive) return
    const { keyword, value } = directive

    if (keyword === "match") {
      current = null
      inMatch = true
      notices.push({ kind: "matchBlock", line, subject: value || "Match" })
      return
    }

    if (keyword === "host") {
      inMatch = false
      const tokens = value.split(/\s+/).map(unquote).filter(Boolean)
      const literals = tokens.filter((alias) => !isPattern(alias))
      for (const pattern of tokens.filter(isPattern)) {
        notices.push({ kind: "wildcardHost", line, subject: pattern })
      }
      if (tokens.length === 0) {
        current = null
        return
      }
      current = {
        patterns: tokens,
        literals,
        line,
        identityFiles: [],
        proxyCommandLines: [],
        localForwards: [],
        remoteForwards: [],
        dynamicForwards: [],
      }
      blocks.push(current)
      return
    }

    if (keyword === "include") {
      notices.push({ kind: "include", line, subject: value })
      return
    }

    if (inMatch || !current) {
      return
    }

    // OpenSSH uses first-match-wins even within a single block (`??=`).
    switch (keyword) {
      case "hostname": {
        const parsed = unquote(value)
        if (parsed) current.hostName ??= parsed
        return
      }
      case "user": {
        const parsed = unquote(value)
        if (parsed) current.user ??= parsed
        return
      }
      case "port": {
        const rawPort = unquote(value)
        const port = Number(rawPort)
        if (Number.isInteger(port) && port >= 1 && port <= 65_535) {
          current.port ??= port
        } else {
          notices.push({ kind: "malformedPort", line, subject: rawPort || value })
        }
        return
      }
      case "identityfile": {
        const keyPath = unquote(value)
        if (keyPath) current.identityFiles.push(keyPath)
        return
      }
      case "proxyjump": {
        const parsed = unquote(value)
        if (parsed) current.proxyJump ??= parsed
        return
      }
      case "proxycommand": {
        const parsed = unquote(value)
        if (parsed && parsed.toLowerCase() !== "none") {
          current.proxyCommand ??= parsed
        }
        if (current.literals.length > 0) {
          notices.push({ kind: "proxyCommand", line, subject: current.literals[0]! })
        } else {
          current.proxyCommandLines.push(line)
        }
        return
      }
      case "dynamicforward": {
        const dynamic = parseDynamicForward(value)
        if (!dynamic) {
          notices.push({ kind: "malformedForward", line, subject: value })
          return
        }
        current.dynamicForwards.push(dynamic)
        return
      }
      case "localforward":
      case "remoteforward": {
        const forward = parseForward(value)
        if (!forward) {
          notices.push({ kind: "malformedForward", line, subject: value })
          return
        }
        if (keyword === "localforward") current.localForwards.push(forward)
        else current.remoteForwards.push(forward)
        return
      }
      default:
        if (!SUPPORTED.has(keyword) && !IGNORABLE.has(keyword)) {
          notices.push({ kind: "unsupportedDirective", line, subject: keyword })
        }
    }
  })

  // Materialize literal aliases in file order. When a multi-alias `Host a b`
  // block shares a single `HostName`, treat the extra names as secondary
  // aliases for the primary host (unless a later block defines them as primary
  // hosts of their own). When a multi-alias `Host a b` block sets no `HostName`,
  // OpenSSH connects to each literal name directly, so materialize every alias
  // instead of silently dropping `b..N`.
  const entriesByPrimary = new Map<string, SshConfigHostEntry>()
  for (const block of blocks) {
    if (block.literals.length === 0) continue
    const expandAllLiterals = block.hostName === undefined && block.literals.length > 1
    if (expandAllLiterals) {
      for (const alias of block.literals) {
        if (!entriesByPrimary.has(alias)) {
          entriesByPrimary.set(alias, {
            aliases: [alias],
            identityFiles: [],
            localForwards: [],
            remoteForwards: [],
            dynamicForwards: [],
            line: block.line,
          })
        }
      }
      continue
    }
    const primary = block.literals[0]!
    const existing = entriesByPrimary.get(primary)
    if (existing) {
      for (const alias of block.literals) {
        if (!existing.aliases.includes(alias)) existing.aliases.push(alias)
      }
    } else {
      entriesByPrimary.set(primary, {
        aliases: [...block.literals],
        identityFiles: [],
        localForwards: [],
        remoteForwards: [],
        dynamicForwards: [],
        line: block.line,
      })
    }
  }
  for (const [primary, entry] of entriesByPrimary.entries()) {
    entry.aliases = entry.aliases.filter(
      (alias) => alias === primary || !entriesByPrimary.has(alias)
    )
  }

  const entries = [...entriesByPrimary.values()]
  for (const entry of entries) {
    const primary = entry.aliases[0]!
    const identityFiles: string[] = []
    for (const block of blocks) {
      // A22: match OpenSSH's primary alias evaluation so negated patterns
      // (`Host * !prod`) still exclude `prod` instead of matching a sibling alias.
      if (!matchesHostPatterns(primary, block.patterns)) continue
      if (block.hostName !== undefined) entry.hostName ??= block.hostName
      if (block.user !== undefined) entry.user ??= block.user
      if (block.port !== undefined) entry.port ??= block.port
      if (block.proxyJump !== undefined) entry.proxyJump ??= block.proxyJump
      if (block.proxyCommand !== undefined) entry.proxyCommand ??= block.proxyCommand
      for (const keyPath of block.identityFiles) {
        if (!identityFiles.includes(keyPath)) identityFiles.push(keyPath)
      }
      entry.localForwards.push(...block.localForwards)
      entry.remoteForwards.push(...block.remoteForwards)
      entry.dynamicForwards.push(...block.dynamicForwards)
      for (const proxyLine of block.proxyCommandLines) {
        const alreadyNoted = notices.some(
          (n) => n.kind === "proxyCommand" && n.line === proxyLine && n.subject === primary
        )
        if (!alreadyNoted) {
          notices.push({ kind: "proxyCommand", line: proxyLine, subject: primary })
        }
      }
    }
    // A22: OpenSSH expands only %h, %n, %% in HostName, and %h, %n, %p, %r, %%
    // in IdentityFile (keeping literal %r when User is not configured).
    const expandHostNameTokens = (raw: string): string =>
      raw.replace(/%([%hn])/g, (_match, token: string) => {
        if (token === "%") return "%"
        return primary
      })
    const expandIdentityTokens = (raw: string, resolvedHost: string): string =>
      raw.replace(/%([%hnpr])/g, (_match, token: string) => {
        switch (token) {
          case "%":
            return "%"
          case "n":
            return primary
          case "h":
            return resolvedHost
          case "p":
            return String(entry.port ?? 22)
          case "r":
            return entry.user && entry.user.trim().length > 0 ? entry.user : "%r"
          default:
            return `%${token}`
        }
      })
    if (entry.hostName) {
      entry.hostName = expandHostNameTokens(entry.hostName)
    }
    const effectiveHost = entry.hostName ?? primary
    const expandedIdentityFiles = identityFiles.map((keyPath) =>
      expandIdentityTokens(keyPath, effectiveHost)
    )
    entry.identityFiles = expandedIdentityFiles
    if (expandedIdentityFiles.length > 0) {
      entry.identityFile = expandedIdentityFiles[0]
    }
    // `Host foo` with no `HostName` means "connect to literally `foo`", which
    // only works if `foo` resolves. It usually does — that is the point of the
    // shorthand — so this is a note, not a rejection.
    if (!entry.hostName) {
      notices.push({ kind: "missingHostName", line: entry.line, subject: primary })
    }
  }

  return { entries, notices }
}

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

export type SshImportAdjustment =
  | "bindNarrowedToLoopback"
  | "remoteForwardDisabled"
  | "extraAliasesDropped"
  | "extraIdentityFilesDropped"
  | "missingUsername"
  | "rsaKeyMayRequireAgentOrOpenSsh"

export type SshImportResolution = "create" | "overwrite" | "skip"

export interface SshImportEntry {
  /** Stable within one plan; how entries reference each other's jump hosts. */
  key: string
  /** Display name and, for a conflict, the name that already exists. */
  name: string
  host: string
  username: string
  port: number
  privateKeyPath?: string
  proxyCommand?: string
  localForwards: LocalForward[]
  remoteForwards: RemoteForward[]
  dynamicForwards: DynamicForward[]
  /** Key of the entry this one jumps through, resolved to an id on apply. */
  jumpKey?: string
  /** Id of the saved profile this would replace, when one already exists. */
  existingId?: string
  /**
   * Invented to satisfy a `ProxyJump` that named a host with no `Host` block
   * of its own. Surfaced so the user is not surprised by a profile they never
   * wrote down.
   */
  synthesized: boolean
  adjustments: SshImportAdjustment[]
  /** Default the UI starts on: replace a match, otherwise create. */
  defaultResolution: SshImportResolution
}

export interface SshImportPlan {
  entries: SshImportEntry[]
  notices: SshConfigNotice[]
}

/** `user@host:port`, as `ProxyJump` and `-J` both spell it. */
function parseJumpSpec(spec: string): { user?: string; host: string; port?: number } | null {
  const at = spec.lastIndexOf("@")
  const user = at >= 0 ? spec.slice(0, at) : undefined
  const rest = at >= 0 ? spec.slice(at + 1) : spec
  if (!rest) return null
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(rest)
  if (bracketed) {
    return { user, host: bracketed[1], ...(bracketed[2] ? { port: Number(bracketed[2]) } : {}) }
  }
  const colon = rest.lastIndexOf(":")
  if (colon < 0) return { user, host: rest }
  const port = Number(rest.slice(colon + 1))
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return null
  return { user, host: rest.slice(0, colon), port }
}

function toLocalForward(forward: ParsedForward, index: number): LocalForward {
  return {
    id: `lfwd-${index + 1}`,
    localPort: forward.listenPort,
    remoteHost: forward.destinationHost,
    remotePort: forward.destinationPort,
    enabled: true,
  }
}

function toRemoteForward(forward: ParsedForward, index: number): RemoteForward {
  return {
    id: `rfwd-${index + 1}`,
    remotePort: forward.listenPort,
    localHost: forward.destinationHost,
    localPort: forward.destinationPort,
    // Imported inert. The file may say this forward was in use, but turning it
    // on opens a listening socket on a remote machine, and that is a decision
    // the user makes here rather than one inherited from a file.
    enabled: false,
  }
}

function toDynamicForward(forward: ParsedDynamicForward, index: number): DynamicForward {
  return {
    id: `dfwd-${index + 1}`,
    localPort: forward.localPort,
    enabled: true,
  }
}

function isWiderThanLoopback(bind: string | undefined): boolean {
  return bind !== undefined && bind !== "127.0.0.1" && bind !== "localhost" && bind !== "::1"
}

function looksLikeRsaKeyPath(path: string | undefined): boolean {
  if (!path) return false
  const base = path.split(/[/\\]/).pop()?.toLowerCase() ?? ""
  return (
    base === "id_rsa" || base.endsWith("_rsa") || base.endsWith("-rsa") || base.endsWith(".pem")
  )
}

function adjustmentsFor(entry: SshConfigHostEntry): SshImportAdjustment[] {
  const adjustments: SshImportAdjustment[] = []
  const widened = [...entry.localForwards, ...entry.remoteForwards, ...entry.dynamicForwards].some(
    (forward) => isWiderThanLoopback(forward.bindAddress)
  )
  if (widened) adjustments.push("bindNarrowedToLoopback")
  if (entry.remoteForwards.length > 0) adjustments.push("remoteForwardDisabled")
  if (entry.aliases.length > 1) adjustments.push("extraAliasesDropped")
  if ((entry.identityFiles?.length ?? 0) > 1) adjustments.push("extraIdentityFilesDropped")
  if (!entry.user || entry.user.trim().length === 0) adjustments.push("missingUsername")
  if (looksLikeRsaKeyPath(entry.identityFile)) adjustments.push("rsaKeyMayRequireAgentOrOpenSsh")
  return adjustments
}

/**
 * Turn a parsed config into the set of profiles an import would produce.
 *
 * Nothing is written here. The plan is what the preview renders and what the
 * user resolves conflicts against; [`applySshConfigImport`] consumes it.
 */
export function planSshConfigImport(
  document: SshConfigDocument,
  existing: readonly SshHostProfile[]
): SshImportPlan {
  const notices = [...document.notices]
  const entries: SshImportEntry[] = []
  const byAlias = new Map<string, SshImportEntry>()

  const findExisting = (name: string): SshHostProfile | undefined =>
    existing.find((profile) => profile.name === name)

  for (const parsed of document.entries) {
    const name = parsed.aliases[0]
    const match = findExisting(name)
    const entry: SshImportEntry = {
      key: `alias:${name}`,
      name,
      // A `Host` block with no `HostName` connects to the alias itself.
      host: parsed.hostName ?? name,
      username: parsed.user ?? "",
      port: parsed.port ?? 22,
      ...(parsed.identityFile ? { privateKeyPath: parsed.identityFile } : {}),
      ...(parsed.proxyCommand ? { proxyCommand: parsed.proxyCommand } : {}),
      localForwards: parsed.localForwards.map(toLocalForward),
      remoteForwards: parsed.remoteForwards.map(toRemoteForward),
      dynamicForwards: parsed.dynamicForwards.map(toDynamicForward),
      ...(match ? { existingId: match.id } : {}),
      synthesized: false,
      adjustments: adjustmentsFor(parsed),
      defaultResolution: match ? "overwrite" : "create",
    }
    entries.push(entry)
    // Register primary names first so a secondary alias on another block can
    // never shadow an entry's own primary alias.
    byAlias.set(name, entry)
    for (const alias of parsed.aliases) {
      if (!byAlias.has(alias)) byAlias.set(alias, entry)
    }
  }

  // Second pass: `ProxyJump` can name an alias defined further down the file,
  // so resolve each referenced alias's own `ProxyJump` first (cycle-guarded)
  // before inspecting its `jumpKey` — ensuring declaration order never creates
  // duplicate synthesized nodes (A23).
  const indexByKey = new Map<string, number>()
  for (let i = 0; i < document.entries.length; i++) {
    indexByKey.set(entries[i]!.key, i)
  }
  const resolvedIndices = new Set<number>()
  const visitingIndices = new Set<number>()

  const resolveProxyJumpForIndex = (index: number): void => {
    if (resolvedIndices.has(index) || visitingIndices.has(index)) return
    visitingIndices.add(index)
    const parsed = document.entries[index]!
    const jump = parsed.proxyJump?.trim()
    if (!jump || jump.toLowerCase() === "none") {
      visitingIndices.delete(index)
      resolvedIndices.add(index)
      return
    }
    const hops = jump
      .split(",")
      .map((hop) => hop.trim())
      .filter(Boolean)
    // OpenSSH orders `ProxyJump a,b` outermost-first, and each hop is reached
    // through the one before it — the same chain this app stores as a linked
    // list of `jumpHostId`s.
    let previousKey: string | undefined
    for (const hop of hops) {
      const known = byAlias.get(hop)
      if (known) {
        const knownIndex = indexByKey.get(known.key)
        if (knownIndex !== undefined) resolveProxyJumpForIndex(knownIndex)
        // A23: never mutate a shared alias's own `jumpKey` in place — doing so
        // would silently force direct connections or other ProxyJump chains
        // that share this bastion through an unrelated predecessor hop.
        if (!previousKey || known.jumpKey === previousKey || previousKey === known.key) {
          previousKey = known.key
          continue
        }
        // Synthesize a chain-scoped intermediate hop referencing `previousKey`.
        const chainKey = `jump:${previousKey}->${hop}`
        let chained = entries.find((candidate) => candidate.key === chainKey)
        if (!chained) {
          const chainedName = `${known.name} (via ${entries.find((e) => e.key === previousKey)?.name ?? previousKey})`
          const match = findExisting(chainedName)
          chained = {
            key: chainKey,
            name: chainedName,
            host: known.host,
            username: known.username,
            port: known.port,
            ...(known.privateKeyPath ? { privateKeyPath: known.privateKeyPath } : {}),
            ...(known.proxyCommand ? { proxyCommand: known.proxyCommand } : {}),
            localForwards: [],
            remoteForwards: [],
            dynamicForwards: [],
            jumpKey: previousKey,
            ...(match ? { existingId: match.id } : {}),
            synthesized: true,
            adjustments: looksLikeRsaKeyPath(known.privateKeyPath)
              ? ["rsaKeyMayRequireAgentOrOpenSsh"]
              : [],
            defaultResolution: match ? "skip" : "create",
          }
          entries.push(chained)
        }
        previousKey = chained.key
        continue
      }
      const spec = parseJumpSpec(hop)
      if (!spec) {
        notices.push({ kind: "malformedForward", line: parsed.line, subject: hop })
        previousKey = undefined
        continue
      }
      // `ProxyJump user@alias:port` references a Host alias with overridden
      // user/port: reuse the alias when nothing is overridden, or inherit its
      // resolved HostName/key/chain/proxyCommand instead of the literal alias.
      const aliased = byAlias.get(spec.host)
      if (aliased) {
        const aliasedIndex = indexByKey.get(aliased.key)
        if (aliasedIndex !== undefined) resolveProxyJumpForIndex(aliasedIndex)
      }
      if (aliased && spec.user === undefined && spec.port === undefined) {
        if (!previousKey || aliased.jumpKey === previousKey || previousKey === aliased.key) {
          previousKey = aliased.key
          continue
        }
      }
      // A23: include `previousKey` in the synthesized key so two different
      // jump chains sharing the same hop never collide on one synthesized node.
      const key = previousKey ? `jump:${previousKey}->${hop}` : `jump:${hop}`
      let synthesized = entries.find((candidate) => candidate.key === key)
      if (!synthesized) {
        const resolvedHost = aliased?.host ?? spec.host
        const baseName = aliased
          ? `${spec.user ? `${spec.user}@` : ""}${aliased.name}${spec.port ? `:${spec.port}` : ""}`
          : spec.host
        const nameTaken = entries.some((candidate) => candidate.name === baseName)
        const resolvedName =
          previousKey && nameTaken
            ? `${baseName} (via ${entries.find((e) => e.key === previousKey)?.name ?? previousKey})`
            : baseName
        const match = findExisting(resolvedName)
        synthesized = {
          key,
          name: resolvedName,
          host: resolvedHost,
          username: spec.user ?? aliased?.username ?? "",
          port: spec.port ?? aliased?.port ?? 22,
          ...(aliased?.privateKeyPath ? { privateKeyPath: aliased.privateKeyPath } : {}),
          ...(aliased?.proxyCommand ? { proxyCommand: aliased.proxyCommand } : {}),
          localForwards: [],
          remoteForwards: [],
          dynamicForwards: [],
          ...(match ? { existingId: match.id } : {}),
          synthesized: true,
          adjustments: looksLikeRsaKeyPath(aliased?.privateKeyPath)
            ? ["rsaKeyMayRequireAgentOrOpenSsh"]
            : [],
          defaultResolution: match ? "skip" : "create",
        }
        if (previousKey) synthesized.jumpKey = previousKey
        else if (aliased?.jumpKey) synthesized.jumpKey = aliased.jumpKey
        entries.push(synthesized)
      }
      previousKey = synthesized.key
    }
    if (previousKey) entries[index]!.jumpKey = previousKey
    visitingIndices.delete(index)
    resolvedIndices.add(index)
  }

  for (let index = 0; index < document.entries.length; index++) {
    resolveProxyJumpForIndex(index)
  }

  return { entries, notices }
}

// ---------------------------------------------------------------------------
// Applying
// ---------------------------------------------------------------------------

export interface SshImportResult {
  profiles: SshHostProfile[]
  created: number
  replaced: number
  /**
   * Entries whose jump host was not imported, so they connect direct.
   *
   * Reported rather than silently dropped: connecting direct reaches a
   * different machine than the user's config described.
   */
  droppedJumps: string[]
}

/**
 * Merge an approved plan into the saved host list.
 *
 * Pure: it returns the next list rather than persisting, so the caller owns the
 * single `save` and the terminal-host profile sync that follows it.
 */
export function applySshConfigImport(
  existing: readonly SshHostProfile[],
  plan: SshImportPlan,
  resolutions: Readonly<Record<string, SshImportResolution>>
): SshImportResult {
  const resolutionFor = (entry: SshImportEntry): SshImportResolution =>
    resolutions[entry.key] ?? entry.defaultResolution

  // Ids first, so a jump reference can point at a profile created later in the
  // same pass.
  const idByKey = new Map<string, string>()
  let allocated: SshHostProfile[] = [...existing]
  for (const entry of plan.entries) {
    const resolution = resolutionFor(entry)
    if (resolution === "overwrite" && entry.existingId) {
      idByKey.set(entry.key, entry.existingId)
      continue
    }
    if (resolution === "skip") {
      // A skipped entry that matches a saved profile is still a usable jump
      // target — the user declined to change it, not to reference it.
      if (entry.existingId) idByKey.set(entry.key, entry.existingId)
      continue
    }
    const id = nextSshHostId(allocated)
    idByKey.set(entry.key, id)
    allocated = [...allocated, { ...blankProfile(id) }]
  }

  const droppedJumps: string[] = []
  const next = new Map(existing.map((profile) => [profile.id, profile]))
  let created = 0
  let replaced = 0

  for (const entry of plan.entries) {
    const resolution = resolutionFor(entry)
    if (resolution === "skip") continue
    const id = idByKey.get(entry.key)
    if (!id) continue

    let jumpHostId: string | null = null
    if (entry.jumpKey) {
      jumpHostId = idByKey.get(entry.jumpKey) ?? null
      if (!jumpHostId) droppedJumps.push(entry.name)
    }

    const previous = next.get(id)
    // A08: route changes (`jumpHostId` / `proxyCommand`) also change the
    // endpoint reached, so never carry an existing keyring reference across them.
    const sameEndpoint =
      previous !== undefined &&
      previous.host === entry.host &&
      previous.port === entry.port &&
      previous.username === entry.username &&
      (previous.jumpHostId ?? null) === jumpHostId &&
      (previous.proxyCommand ?? undefined) === (entry.proxyCommand ?? undefined)
    const nextAuthMethod = entry.privateKeyPath
      ? "privateKey"
      : sameEndpoint && previous?.authMethod
        ? previous.authMethod
        : "agent"
    const canKeepCredentialRef =
      sameEndpoint &&
      previous?.credentialRef !== undefined &&
      nextAuthMethod === previous.authMethod &&
      (nextAuthMethod !== "privateKey" || previous.privateKeyPath === entry.privateKeyPath)
    const profile: SshHostProfile = {
      id,
      name: entry.name,
      host: entry.host,
      username: entry.username,
      port: entry.port,
      // A key path means key auth; omitting IdentityFile in OpenSSH config
      // normally relies on ssh-agent (or preserves the saved auth method when
      // overwriting the exact same host/port/user).
      authMethod: nextAuthMethod,
      ...(entry.privateKeyPath ? { privateKeyPath: entry.privateKeyPath } : {}),
      // Never carry a keyring reference across a host, port, username, auth
      // method, or key-path change — doing so could send an existing secret to
      // a completely different machine.
      ...(canKeepCredentialRef ? { credentialRef: previous.credentialRef } : {}),
      jumpHostId,
      ...(entry.proxyCommand ? { proxyCommand: entry.proxyCommand } : {}),
      localForwards: entry.localForwards,
      remoteForwards: entry.remoteForwards,
      ...(entry.dynamicForwards.length > 0 ? { dynamicForwards: entry.dynamicForwards } : {}),
    }
    if (previous) replaced += 1
    else created += 1
    next.set(id, profile)
  }

  return { profiles: [...next.values()], created, replaced, droppedJumps }
}

/** Placeholder used only to reserve an id while the plan is being laid out. */
function blankProfile(id: string): SshHostProfile {
  return { id, name: id, host: "", port: 22, username: "", authMethod: "password" }
}

// ---------------------------------------------------------------------------
// Reading the file
// ---------------------------------------------------------------------------

export interface ReadSshConfigDeps {
  home?: () => Promise<string | null>
  exists?: (path: string) => Promise<boolean>
  readTextFile?: (path: string) => Promise<string>
  readNative?: () => Promise<SshConfigSource>
  isDesktop?: () => boolean
}

export type SshConfigSource =
  { kind: "found"; path: string; text: string } | { kind: "absent"; path: string | null }

/**
 * Read `~/.ssh/config` if it is there.
 *
 * On desktop Tauri, reads through the narrow client-local `ssh_read_local_config`
 * command instead of `@tauri-apps/plugin-fs` (whose capability scope deliberately
 * excludes `$HOME/.ssh/**`). Off desktop, returns `{ kind: "absent", path: null }`.
 *
 * A missing file is the common case on a fresh machine and is not an error;
 * only an unreadable one throws, because that is something the user can act on.
 */
export async function readSshConfigFile(deps?: ReadSshConfigDeps): Promise<SshConfigSource> {
  if (deps?.home && deps.exists && deps.readTextFile) {
    const home = await deps.home()
    if (!home) return { kind: "absent", path: null }
    const path = `${home.replace(/[/\\]+$/, "")}/.ssh/config`
    if (!(await deps.exists(path))) return { kind: "absent", path }
    return { kind: "found", path, text: await deps.readTextFile(path) }
  }
  if (deps?.readNative) {
    return deps.readNative()
  }
  const [{ isTauri, localTransport }] = await Promise.all([import("@/lib/tauri")])
  const desktop = deps?.isDesktop ? deps.isDesktop() : isTauri()
  if (!desktop) return { kind: "absent", path: null }
  return localTransport.call<SshConfigSource>("ssh_read_local_config")
}
