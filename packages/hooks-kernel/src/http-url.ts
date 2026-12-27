/**
 * Pure destination rules for HTTP hooks, shared by the runner (`./http`) and
 * the settings merge (`./layers`), which renderer code imports directly. No
 * Node built-ins here: anything that touches DNS or sockets lives in `./http`.
 *
 * The Rust twin is `crates/cognia-hooks/src/webhook.rs`; keep the two in step.
 */

const STRICT_IPV4_RE = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/
/** Numeric / octal / hex IPv4 shorthand literals (e.g. 0177.0.0.1, 2130706433, 0x7f000001, 127.1). */
const AMBIGUOUS_NUMERIC_HOST_RE = /^(?:0x[0-9a-f]+|\d+)(?:\.(?:0x[0-9a-f]+|\d+)){0,3}$/i

function parseStrictIpv4(hostname: string): [number, number, number, number] | null {
  const match = STRICT_IPV4_RE.exec(hostname)
  if (!match) return null
  const a = Number(match[1])
  const b = Number(match[2])
  const c = Number(match[3])
  const d = Number(match[4])
  return a <= 255 && b <= 255 && c <= 255 && d <= 255 ? [a, b, c, d] : null
}

function isPrivateOrReservedIpv4(ip: readonly [number, number, number, number]): boolean {
  const [a, b, c] = ip
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  )
}

/** Parse a canonical or compressed IPv6 address (with optional trailing IPv4) into 8 16-bit hextets. */
function parseIpv6Hextets(raw: string): number[] | null {
  let addr = raw
  let ipv4Tail: [number, number, number, number] | null = null
  const lastColon = addr.lastIndexOf(":")
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes(".")) {
    ipv4Tail = parseStrictIpv4(addr.slice(lastColon + 1))
    if (!ipv4Tail) return null
    addr = addr.slice(0, lastColon)
  }
  const halves = addr.split("::")
  if (halves.length > 2) return null
  const parsePart = (part: string): number[] | null => {
    if (!part) return []
    const items = part.split(":")
    const nums: number[] = []
    for (const item of items) {
      if (!/^[0-9a-f]{1,4}$/i.test(item)) return null
      nums.push(parseInt(item, 16))
    }
    return nums
  }
  const left = parsePart(halves[0] ?? "")
  const right = halves.length === 2 ? parsePart(halves[1] ?? "") : []
  if (!left || !right) return null
  const tailWords = ipv4Tail
    ? [(ipv4Tail[0] << 8) | ipv4Tail[1], (ipv4Tail[2] << 8) | ipv4Tail[3]]
    : []
  const totalWords = left.length + right.length + tailWords.length
  if (halves.length === 1) {
    if (totalWords !== 8) return null
    return [...left, ...tailWords]
  }
  if (totalWords >= 8) return null
  const zeros = new Array<number>(8 - totalWords).fill(0)
  return [...left, ...zeros, ...right, ...tailWords]
}

function isPrivateOrReservedIpv6(hextets: readonly number[]): boolean {
  const [h0 = 0, h1 = 0, h2 = 0, h3 = 0, h4 = 0, h5 = 0, h6 = 0, h7 = 0] = hextets
  // ::/128 (unspecified) and ::1/128 (loopback)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0 && h6 === 0 && h7 <= 1) {
    return true
  }
  // ::/96 (deprecated IPv4-compatible IPv6, e.g. ::127.0.0.1)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    return true
  }
  // IPv4-mapped and IPv4-translated IPv6 prefixes (h4/h5 = 0:0xffff or 0xffff:0)
  if (
    h0 === 0 &&
    h1 === 0 &&
    h2 === 0 &&
    h3 === 0 &&
    ((h4 === 0 && h5 === 0xffff) || (h4 === 0xffff && h5 === 0))
  ) {
    const embedded: [number, number, number, number] = [
      (h6 >> 8) & 0xff,
      h6 & 0xff,
      (h7 >> 8) & 0xff,
      h7 & 0xff,
    ]
    return isPrivateOrReservedIpv4(embedded)
  }
  // NAT64 well-known prefix and local-use prefix (0x0064:0xff9b::)
  if (
    h0 === 0x0064 &&
    h1 === 0xff9b &&
    ((h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) || h2 === 0x0001)
  ) {
    return true
  }
  // Discard-only prefix (0x0100::/64)
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true
  // IETF protocol assignments (0x2001:0000::/23, incl. Teredo, benchmarking, ORCHID)
  if (h0 === 0x2001 && h1 <= 0x01ff) return true
  // Documentation prefix (0x2001:0db8::/32)
  if (h0 === 0x2001 && h1 === 0x0db8) return true
  // 2002::/16 (6to4 — embeds IPv4 in h1..h2)
  if (h0 === 0x2002) return true
  // fc00::/7 (unique local)
  if ((h0 & 0xfe00) === 0xfc00) return true
  // fe80::/10 (link-local) & fec0::/10 (deprecated site-local)
  if ((h0 & 0xffc0) === 0xfe80 || (h0 & 0xffc0) === 0xfec0) return true
  // ff00::/8 (multicast)
  if ((h0 & 0xff00) === 0xff00) return true
  return false
}

/**
 * Fail-closed classification of private, loopback, link-local, metadata, and
 * reserved hostnames / IP literals (including trailing dots, IPv6 zone IDs,
 * non-canonical IPv4 shorthand, and IANA reserved IPv6 prefixes).
 */
export function isPrivateOrReservedHookHost(hostname: string): boolean {
  const raw = String(hostname)
    .trim()
    .replace(/^\[|\]$/g, "")
    .toLowerCase()
  if (!raw) return true
  // Scoped IPv6 addresses (e.g. fe80::1%en0, ::1%lo0) are always non-public.
  if (raw.includes("%")) return true
  const host = raw.replace(/\.+$/, "")
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
    return true
  }
  const ipv4 = parseStrictIpv4(host)
  if (ipv4) return isPrivateOrReservedIpv4(ipv4)
  // Reject non-canonical numeric/octal/hex IPv4 forms (0177.0.0.1, 2130706433, 0x7f000001, 127.1).
  if (AMBIGUOUS_NUMERIC_HOST_RE.test(host)) return true
  if (host.includes(":")) {
    const hextets = parseIpv6Hextets(host)
    return hextets ? isPrivateOrReservedIpv6(hextets) : true
  }
  return false
}

function wildcardMatches(pattern: string, value: string): boolean {
  let pi = 0
  let vi = 0
  let starPi = -1
  let starVi = 0
  while (vi < value.length) {
    if (pi < pattern.length && pattern[pi] === value[vi]) {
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

function hostnamePatternMatches(patternHost: string, targetHost: string): boolean {
  const p = patternHost.toLowerCase().replace(/\.+$/, "")
  const t = targetHost.toLowerCase().replace(/\.+$/, "")
  if (p === t) return true
  // Support `*.example.com` matching one or more subdomains of `example.com`,
  // without letting `hooks.acme.com*` match `hooks.acme.com.evil.com`.
  if (p.startsWith("*.")) {
    const suffix = p.slice(1) // ".example.com"
    return t.endsWith(suffix) && t.length > suffix.length
  }
  return false
}

/**
 * Origin-safe check whether `url` matches any entry in `allowedHttpHookUrls`.
 * Enforces scheme + host + port boundaries before matching the path wildcard so
 * `https://hooks.acme.com/*` or `https://hooks.acme.com*` can never match
 * `https://hooks.acme.com.evil.com/` or `https://hooks.acme.com@evil.com/`.
 */
export function matchesAllowedHttpHookUrl(url: string, patterns: readonly string[]): boolean {
  let target: URL
  try {
    target = new URL(url)
  } catch {
    return false
  }
  if (target.username || target.password) return false
  const targetPath = `${target.pathname}${target.search}`
  return patterns.some((raw) => {
    const pattern = parseAllowedHttpHookUrlPattern(raw)
    return (
      pattern !== null &&
      pattern.scheme === target.protocol &&
      hostnamePatternMatches(pattern.host, target.hostname) &&
      pattern.port === target.port &&
      wildcardMatches(pattern.path, targetPath)
    )
  })
}

/**
 * Loopback destinations a hook may name: `localhost`, a 127.0.0.0/8 literal,
 * `::1`, or an IPv4-mapped 127.0.0.0/8 address. A hook server on this machine
 * is the ordinary Claude Code setup, so these are allowed over `http:` as well
 * as `https:` and are always dialled directly, never through a proxy. Every
 * other private, link-local or reserved destination stays refused.
 */
export function isLoopbackHookHost(hostname: string): boolean {
  const host = String(hostname)
    .trim()
    .replace(/^\[|\]$/g, "")
    .toLowerCase()
    .replace(/\.+$/, "")
  return host === "localhost" || isLoopbackHookAddress(host)
}

/** Whether a resolved (or literal) IP address is a loopback address. */
export function isLoopbackHookAddress(address: string): boolean {
  const bare = String(address)
    .trim()
    .replace(/^\[|\]$/g, "")
    .toLowerCase()
  if (!bare || bare.includes("%")) return false
  const ipv4 = parseStrictIpv4(bare)
  if (ipv4) return ipv4[0] === 127
  if (!bare.includes(":")) return false
  const hextets = parseIpv6Hextets(bare)
  if (!hextets) return false
  const [h0, h1, h2, h3, h4, h5, h6 = 0, h7] = hextets
  const zeroPrefix = h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0
  if (zeroPrefix && h5 === 0 && h6 === 0 && h7 === 1) return true
  // IPv4-mapped loopback (::ffff:127.0.0.0/104).
  return zeroPrefix && h5 === 0xffff && h6 >> 8 === 127
}

/**
 * Why `url` can never be a hook destination, decided from the URL alone, or
 * `null` when only DNS can tell. The runner refuses with this reason before any
 * network I/O, and the settings merge reports it as a diagnostic so a bad entry
 * shows up when the configuration is read, not only when a hook fires.
 */
export function hookUrlRefusal(url: string): string | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return "invalid hook URL"
  }
  if (parsed.username || parsed.password) return "HTTP hook URL must not embed credentials"
  const loopback = isLoopbackHookHost(parsed.hostname)
  if (loopback) {
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? null
      : "HTTP hook URL must use http or https"
  }
  if (parsed.protocol !== "https:") {
    return "HTTP hook requires HTTPS for an endpoint other than this machine"
  }
  if (isPrivateOrReservedHookHost(parsed.hostname)) {
    return "HTTP hook blocked a private or reserved host"
  }
  return null
}

/**
 * An IP literal as bytes (4 for IPv4, 16 for IPv6, an embedded IPv4 tail such
 * as `::ffff:1.2.3.4` included), or `null`.
 */
export function ipBytes(address: string): number[] | null {
  const bare = address.replace(/^\[|\]$/g, "")
  const ipv4 = parseStrictIpv4(bare)
  if (ipv4) return [...ipv4]
  if (!bare.includes(":") || bare.includes("%")) return null
  const hextets = parseIpv6Hextets(bare)
  return hextets ? hextets.flatMap((word) => [(word >> 8) & 0xff, word & 0xff]) : null
}

function cidrContains(entry: string, host: string): boolean {
  const separator = entry.lastIndexOf("/")
  if (separator <= 0) return false
  const network = ipBytes(entry.slice(0, separator))
  const target = ipBytes(host)
  const prefix = Number(entry.slice(separator + 1))
  if (!network || !target || network.length !== target.length || !Number.isInteger(prefix)) {
    return false
  }
  if (prefix < 0 || prefix > network.length * 8) return false
  const whole = Math.floor(prefix / 8)
  for (let i = 0; i < whole; i += 1) if (network[i] !== target[i]) return false
  const bits = prefix % 8
  if (bits === 0) return true
  const mask = (0xff << (8 - bits)) & 0xff
  return ((network[whole] ?? 0) & mask) === ((target[whole] ?? 0) & mask)
}

function normalizeProxyHost(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "")
}

/** Environment a hook POST reads its proxy from (`process.env` in production). */
export type HookProxyEnv = Readonly<Record<string, string | undefined>>

/** How one hook POST leaves the process. */
export type HookProxyRoute =
  | { kind: "direct" }
  /** An `http:` or `https:` proxy, through a `CONNECT` tunnel. */
  | { kind: "connect"; proxy: URL }
  | { kind: "socks5"; proxy: URL }
  | { kind: "invalid"; reason: string }

function firstEnv(env: HookProxyEnv, names: readonly string[]): string | undefined {
  for (const name of names) {
    const value = env[name]?.trim()
    if (value) return value
  }
  return undefined
}

/**
 * Whether `NO_PROXY` sends `target` direct. By convention a plain domain also
 * covers its subdomains; `COGNIA_NO_PROXY_EXACT` marks the Host's own bypass
 * list, where it is that one host. `protocol/fixtures/proxy-bypass-cases.json`
 * pins the rules for this and every other process that has the list.
 */
export function hookProxyBypassed(target: URL, env: HookProxyEnv): boolean {
  const host = normalizeProxyHost(target.hostname)
  if (!host) return false
  const address = ipBytes(host)
  const port = target.port || (target.protocol === "https:" ? "443" : "80")
  const exact = env.COGNIA_NO_PROXY_EXACT === "1"
  const entries =
    firstEnv(env, ["NO_PROXY", "no_proxy"])
      ?.toLowerCase()
      .split(/[,\s]+/) ?? []
  return entries.filter(Boolean).some((entry) => {
    if (entry === "*") return true
    if (entry.includes("/")) return cidrContains(entry, host)
    const [, name = entry, entryPort] = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(entry) ?? []
    if (entryPort !== undefined && entryPort !== port) return false
    const domain = normalizeProxyHost(name)
    const listed = ipBytes(domain)
    if (listed) {
      return address?.length === listed.length && listed.every((byte, i) => byte === address[i])
    }
    const suffix = domain.replace(/^\*?\./, "")
    if (!domain.startsWith("*.") && host === suffix) return true
    return (domain !== suffix || !exact) && host.endsWith(`.${suffix}`)
  })
}

/**
 * The route for a hook POST to `target`, from the same proxy environment the
 * Host injects into the sidecar (`proxy_config::env_vars`) and the sidecar's
 * fetch dispatcher honours. A loopback destination is always direct. A proxy
 * URL this runner cannot use is `invalid`: an enabled proxy never degrades to
 * a direct request.
 */
export function resolveHookProxyRoute(target: URL, env: HookProxyEnv): HookProxyRoute {
  if (isLoopbackHookHost(target.hostname)) return { kind: "direct" }
  const raw = firstEnv(env, [
    "HTTPS_PROXY",
    "https_proxy",
    "HTTP_PROXY",
    "http_proxy",
    "ALL_PROXY",
    "all_proxy",
  ])
  if (!raw) return { kind: "direct" }
  if (hookProxyBypassed(target, env)) return { kind: "direct" }
  let proxy: URL
  try {
    proxy = new URL(raw)
  } catch {
    return { kind: "invalid", reason: "HTTP hook proxy URL is invalid" }
  }
  if (!proxy.hostname) return { kind: "invalid", reason: "HTTP hook proxy URL has no host" }
  switch (proxy.protocol) {
    case "http:":
    case "https:":
      return { kind: "connect", proxy }
    case "socks:":
    case "socks5:":
    case "socks5h:":
      return { kind: "socks5", proxy }
    default:
      return { kind: "invalid", reason: "HTTP hook proxy URL uses an unsupported protocol" }
  }
}

interface AllowedHttpHookUrlPattern {
  scheme: string
  host: string
  port: string
  path: string
}

/** Split one `allowedHttpHookUrls` entry, or `null` when it can match nothing. */
function parseAllowedHttpHookUrlPattern(raw: string): AllowedHttpHookUrlPattern | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const schemeSep = trimmed.indexOf("://")
  if (schemeSep <= 0) return null
  const scheme = `${trimmed.slice(0, schemeSep).toLowerCase()}:`
  const afterScheme = trimmed.slice(schemeSep + 3)
  const slashIdx = afterScheme.indexOf("/")
  const authority = slashIdx === -1 ? afterScheme : afterScheme.slice(0, slashIdx)
  const path = slashIdx === -1 ? "*" : afterScheme.slice(slashIdx)
  if (!authority || authority.includes("@")) return null
  let host = authority
  let port = ""
  if (authority.startsWith("[")) {
    const close = authority.indexOf("]")
    if (close === -1) return null
    host = authority.slice(0, close + 1)
    if (authority[close + 1] === ":") port = authority.slice(close + 2)
    else if (close + 1 < authority.length) return null
  } else {
    const colon = authority.lastIndexOf(":")
    if (colon !== -1) {
      host = authority.slice(0, colon)
      port = authority.slice(colon + 1)
    }
  }
  if (host.includes("*") && !host.startsWith("*.")) return null
  return { scheme, host, port: port === (scheme === "https:" ? "443" : "80") ? "" : port, path }
}

/**
 * Whether every URL `inner` admits is also admitted by `outer`. Patterns only
 * have `*` wildcards, so `outer` covers `inner` exactly when `outer` matches the
 * text of `inner` with each of `inner`'s `*` taken literally: a literal `*` can
 * only be consumed by a wildcard of `outer`, which then absorbs whatever that
 * `*` expands to.
 */
export function allowedHttpHookUrlPatternCovers(outer: string, inner: string): boolean {
  const o = parseAllowedHttpHookUrlPattern(outer)
  const i = parseAllowedHttpHookUrlPattern(inner)
  if (!o || !i) return false
  return (
    o.scheme === i.scheme &&
    o.port === i.port &&
    hostnamePatternMatches(o.host, i.host) &&
    wildcardMatches(o.path, i.path)
  )
}

/**
 * Narrow an `allowedHttpHookUrls` ceiling by another layer's list. A URL must
 * pass both lists, so the result keeps each entry of either list that some
 * entry of the other covers: a user entry inside a managed wildcard survives,
 * and so does a managed entry inside a broader user wildcard. Two entries that
 * only partly overlap are dropped, so the result never admits a URL either
 * list refuses.
 */
export function narrowAllowedHttpHookUrls(
  current: readonly string[] | undefined,
  next: readonly string[]
): string[] {
  if (current === undefined) return [...next]
  const kept = [
    ...next.filter((entry) =>
      current.some((ceiling) => allowedHttpHookUrlPatternCovers(ceiling, entry))
    ),
    ...current.filter((entry) =>
      next.some((ceiling) => allowedHttpHookUrlPatternCovers(ceiling, entry))
    ),
  ]
  return [...new Set(kept)]
}
