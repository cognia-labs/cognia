/**
 * Which hosts skip the configured proxy.
 *
 * One implementation for every TypeScript process that has the list: the
 * renderer and the settings page, `cognia-agent x`, and the web page fetcher.
 * The rules are the native policy's (`matches_bypass` in `crates/cognia-net`).
 * `protocol/fixtures/proxy-bypass-cases.json` pins them for these, for Rust and
 * for the sidecar, which runs its own source (`proxy-policy.ts`).
 */

/**
 * Strip the brackets `URL.hostname` keeps on an IPv6 literal.
 *
 * `new URL("http://[::1]/").hostname` is `"[::1]"`, so comparing it against a
 * bypass entry of `::1` never matched — and `::1` is in the DEFAULT bypass
 * list, which meant loopback IPv6 was silently proxied.
 */
export function normalizeProxyHostForMatch(hostname: string): string {
  return stripBrackets(hostname.trim().toLowerCase())
}

export function stripBrackets(value: string): string {
  return value.startsWith("[") && value.endsWith("]") ? value.slice(1, -1) : value
}

/** True for an IPv6 address, without brackets. */
export function isIpv6(value: string): boolean {
  return parseIpv6(value) !== null
}

/** True for a usable TCP port. `0` is "unset", not "pick one for me". */
export function validateProxyPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535
}

type ParsedIp = { bits: 32 | 128; bytes: number[] }

function parseIpv4(input: string): ParsedIp | null {
  const parts = input.split(".")
  if (parts.length !== 4) return null
  const bytes: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const octet = Number(part)
    if (octet > 255) return null
    bytes.push(octet)
  }
  return { bits: 32, bytes }
}

function ipv6Words(part: string): number[] | null {
  if (!part) return []
  const words: number[] = []
  for (const token of part.split(":")) {
    if (!token) return null
    if (token.includes(".")) {
      const ipv4 = parseIpv4(token)
      if (!ipv4) return null
      words.push(ipv4.bytes[0] * 256 + ipv4.bytes[1], ipv4.bytes[2] * 256 + ipv4.bytes[3])
      continue
    }
    if (!/^[0-9a-f]{1,4}$/i.test(token)) return null
    words.push(Number.parseInt(token, 16))
  }
  return words
}

function parseIpv6(input: string): ParsedIp | null {
  const normalized = input.replace(/^\[|\]$/g, "")
  const halves = normalized.split("::")
  if (halves.length > 2) return null
  const left = ipv6Words(halves[0] ?? "")
  const right = ipv6Words(halves[1] ?? "")
  if (!left || !right) return null
  const omitted = 8 - left.length - right.length
  if (halves.length === 1 ? omitted !== 0 : omitted < 1) return null
  const words = [...left, ...Array.from({ length: omitted }, () => 0), ...right]
  if (words.length !== 8) return null
  return {
    bits: 128,
    bytes: words.flatMap((word) => [word >> 8, word & 0xff]),
  }
}

function parseIp(input: string): ParsedIp | null {
  return parseIpv4(input) ?? parseIpv6(input)
}

function cidrMatches(host: string, entry: string): boolean {
  const separator = entry.lastIndexOf("/")
  if (separator <= 0) return false
  const network = parseIp(entry.slice(0, separator))
  const target = parseIp(host)
  const prefix = Number(entry.slice(separator + 1))
  if (!network || !target || network.bits !== target.bits || !Number.isInteger(prefix)) return false
  if (prefix < 0 || prefix > network.bits) return false
  const wholeBytes = Math.floor(prefix / 8)
  for (let index = 0; index < wholeBytes; index += 1) {
    if (network.bytes[index] !== target.bytes[index]) return false
  }
  const remainingBits = prefix % 8
  if (remainingBits === 0) return true
  const mask = (0xff << (8 - remainingBits)) & 0xff
  return (network.bytes[wholeBytes] & mask) === (target.bytes[wholeBytes] & mask)
}

/** Split `host:port` and `[ipv6]:port`. A bare IPv6 address has no port. */
function splitBypassPort(entry: string): { name: string; port?: string } {
  const [, bracketed, bracketedPort] = /^\[([^\]]+)\](?::(\d+))?$/.exec(entry) ?? []
  if (bracketed) return { name: bracketed, port: bracketedPort }
  const [, name, port] = /^([^:]+):(\d+)$/.exec(entry) ?? []
  return name ? { name, port } : { name: entry }
}

function sameIp(a: ParsedIp, b: ParsedIp): boolean {
  return a.bits === b.bits && a.bytes.every((byte, index) => byte === b.bytes[index])
}

const DEFAULT_PORTS: Record<string, string> = {
  "http:": "80",
  "ws:": "80",
  "https:": "443",
  "wss:": "443",
}

/**
 * Whether a request to `targetUrl` skips the proxy:
 *
 *   "127.0.0.1", "api.test" → only that address or host, on any port
 *   ".internal"             → internal and its subdomains
 *   "*.internal"            → its subdomains only
 *   "10.0.0.0/8"            → an address range
 *   "*"                     → everything
 *
 * A host may end in `:port`, which then has to match as well. Anything we
 * cannot parse falls back to "do not bypass" — a proxied request is safer than
 * one that silently went around the proxy.
 */
export function shouldBypass(targetUrl: string, bypass: string[]): boolean {
  if (bypass.length === 0) return false
  let target: URL
  try {
    target = new URL(targetUrl)
  } catch {
    return false
  }
  // `URL.hostname` keeps the brackets on an IPv6 literal, and `example.com.`
  // is the same name as `example.com`.
  const host = normalizeProxyHostForMatch(target.hostname).replace(/(.)\.$/, "$1")
  if (!host) return false
  const ip = parseIp(host)
  const targetPort = target.port || DEFAULT_PORTS[target.protocol]
  return bypass.some((raw) => {
    const entry = raw.trim().toLowerCase()
    if (!entry) return false
    if (entry === "*") return true
    if (entry.includes("/")) return cidrMatches(host, entry)
    const { name: rawName, port } = splitBypassPort(entry)
    if (port !== undefined && port !== targetPort) return false
    const name = rawName.replace(/(.)\.$/, "$1")
    const address = parseIp(name)
    if (address) return ip !== null && sameIp(ip, address)
    if (name.startsWith("*.")) return name.length > 2 && host.endsWith(name.slice(1))
    if (name.startsWith(".")) return host === name.slice(1) || host.endsWith(name)
    return host === name
  })
}

export interface ImportedBypassEntries {
  /** Entries in the terms of the bypass list, ready to store. */
  entries: string[]
  /** Rules with no equivalent there, or only a partial one, as they were written. */
  unsupported: string[]
}

/**
 * What a domain in a rule covers, which depends on where the rule was written:
 *
 *   exact     macOS, Windows and this app: `a.test` is that one host
 *   no-proxy  `NO_PROXY`: `a.test` covers its subdomains, `*.a.test` only them
 *   glib      GLib's `ignore-hosts`: both cover the domain and its subdomains
 */
export type BypassReading = "exact" | "no-proxy" | "glib"

/**
 * Translate bypass rules written for an operating system, or typed by the
 * user, into entries the app's own list understands:
 *
 *   "169.254/16"          → "169.254.0.0/16"
 *   "127.*", "192.168.*"  → "127.0.0.0/8", "192.168.0.0/16"
 *   "<local>"             → "localhost", and reported: every other dotless name
 *                           it stands for has no equivalent
 *
 * A rule that cannot be translated is reported instead of stored, where it
 * would look active and never match.
 */
export function importBypassEntries(
  raw: readonly string[],
  reading: BypassReading = "exact"
): ImportedBypassEntries {
  const entries = new Set<string>()
  const unsupported = new Set<string>()
  for (const item of raw) {
    const rule = item.trim()
    if (!rule) continue
    if (rule.toLowerCase() === "<local>") {
      entries.add("localhost")
      unsupported.add(rule)
      continue
    }
    const entry = translateBypassRule(rule.toLowerCase(), reading)
    if (entry) entries.add(entry)
    else unsupported.add(rule)
  }
  return { entries: [...entries], unsupported: [...unsupported] }
}

function translateBypassRule(rule: string, reading: BypassReading): string | null {
  if (rule === "*") return rule
  const range = expandAddressRange(rule)
  if (range) return range
  if (rule.includes("/")) return null
  const { name, port } = splitBypassPort(rule)
  if (parseIp(name)) return rule
  const domain = name.replace(/^\*?\./, "")
  if (!/^[a-z0-9_](?:[a-z0-9._-]*[a-z0-9_])?\.?$/.test(domain) || domain.includes("..")) return null
  if (port !== undefined && !validateProxyPort(Number(port))) return null
  if (reading === "exact" || domain === "localhost") return rule
  if (reading === "no-proxy" && name.startsWith("*.")) return rule
  return `.${domain}${port === undefined ? "" : `:${port}`}`
}

/** `169.254/16`, `192.168.*` and complete ranges, as a complete CIDR range. */
function expandAddressRange(rule: string): string | null {
  const [, shortened, prefix] = /^([\d.]+)\/(\d+)$/.exec(rule) ?? []
  const [, leading] = /^(\d+(?:\.\d+){0,2})(?:\.\*)+$/.exec(rule) ?? []
  const octets = (shortened ?? leading)?.replace(/\.$/, "").split(".")
  const range = octets
    ? `${[...octets, "0", "0", "0"].slice(0, Math.max(4, octets.length)).join(".")}/${prefix ?? octets.length * 8}`
    : rule
  const separator = range.lastIndexOf("/")
  if (separator <= 0) return null
  const network = parseIp(range.slice(0, separator))
  const bits = range.slice(separator + 1)
  return network && /^\d+$/.test(bits) && Number(bits) <= network.bits ? range : null
}

/**
 * Set by the Host beside `NO_PROXY` when that holds its own bypass list, where a
 * plain domain is that one host. Without it `NO_PROXY` has its conventional
 * reading, where a plain domain covers its subdomains too.
 */
export const NO_PROXY_EXACT_ENV = "COGNIA_NO_PROXY_EXACT"

/** The hosts `env` sends direct, in the terms of the bypass list. */
export function readNoProxy(env: Record<string, string | undefined>): ImportedBypassEntries {
  const entries = (env.NO_PROXY?.trim() || env.no_proxy?.trim() || "")
    .split(/[,\s]+/)
    .filter(Boolean)
  if (env[NO_PROXY_EXACT_ENV] === "1") return { entries, unsupported: [] }
  return importBypassEntries(entries, "no-proxy")
}
