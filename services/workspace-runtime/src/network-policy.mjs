/**
 * Outbound network access policy for browser sessions: private-IP/SSRF blocking, domain allow/deny
 * rules, local loopback rules, and proxy configuration normalization.
 */

import dns from "node:dns/promises"
import net from "node:net"

/** Error raised when a browser navigation or request targets a disallowed domain or IP. */
export class DomainBlockedError extends Error {
  constructor(code, hostname) {
    super(`${code}: ${hostname}`)
    this.name = "DomainBlockedError"
    this.code = code
    this.hostname = hostname
  }
}

function normalizedHostname(value) {
  return value
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "")
}

function ipv4Number(address) {
  return (
    address
      .split(".")
      .map(Number)
      .reduce((value, octet) => (value << 8) + octet, 0) >>> 0
  )
}

function inIpv4Cidr(address, base, bits) {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0
  return (ipv4Number(address) & mask) === (ipv4Number(base) & mask)
}

function parseIpv6Hextets(ip) {
  const lower = ip.toLowerCase().split("%")[0]
  const lastColon = lower.lastIndexOf(":")
  let normalized = lower
  if (lastColon !== -1 && lower.slice(lastColon + 1).includes(".")) {
    const ipv4 = lower.slice(lastColon + 1)
    if (!net.isIPv4(ipv4)) return null
    const octets = ipv4.split(".").map(Number)
    const high = ((octets[0] << 8) | octets[1]).toString(16)
    const low = ((octets[2] << 8) | octets[3]).toString(16)
    normalized = `${lower.slice(0, lastColon)}:${high}:${low}`
  }
  const halves = normalized.split("::")
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(":") : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : []
  const missing = 8 - (left.length + right.length)
  if (halves.length === 1 ? missing !== 0 : missing < 0) return null
  const parts = [...left, ...Array(Math.max(0, missing)).fill("0"), ...right]
  if (parts.length !== 8) return null
  const hextets = parts.map((part) => (/^[0-9a-f]{1,4}$/.test(part) ? parseInt(part, 16) : NaN))
  return hextets.some(Number.isNaN) ? null : hextets
}

function ipv4FromHextets(high, low) {
  return `${(high >> 8) & 0xff}.${high & 0xff}.${(low >> 8) & 0xff}.${low & 0xff}`
}

/** Return true if an IPv4/IPv6 address falls in loopback, link-local, or private ranges. */
export function isBlockedAddress(address) {
  const ip = normalizedHostname(address)
  if (net.isIPv4(ip)) {
    return [
      ["0.0.0.0", 8],
      ["10.0.0.0", 8],
      ["100.64.0.0", 10],
      ["127.0.0.0", 8],
      ["169.254.0.0", 16],
      ["172.16.0.0", 12],
      ["192.0.0.0", 24],
      ["192.168.0.0", 16],
      ["198.18.0.0", 15],
      ["224.0.0.0", 4],
      ["240.0.0.0", 4],
    ].some(([base, bits]) => inIpv4Cidr(ip, base, bits))
  }
  if (net.isIPv6(ip)) {
    const hextets = parseIpv6Hextets(ip)
    if (!hextets) return true
    const allZeroPrefix = hextets.slice(0, 5).every((value) => value === 0)
    // Unspecified (::) and loopback (::1) in any canonical or expanded form.
    if (
      allZeroPrefix &&
      hextets[5] === 0 &&
      hextets[6] === 0 &&
      (hextets[7] === 0 || hextets[7] === 1)
    ) {
      return true
    }
    // IPv4-mapped (::ffff:0:0/96) and IPv4-compatible (::/96) addresses.
    if (allZeroPrefix && (hextets[5] === 0xffff || hextets[5] === 0)) {
      return isBlockedAddress(ipv4FromHextets(hextets[6], hextets[7]))
    }
    // NAT64 well-known prefix (64:ff9b::/96) carrying an embedded IPv4 address.
    if (
      hextets[0] === 0x0064 &&
      hextets[1] === 0xff9b &&
      hextets[2] === 0 &&
      hextets[3] === 0 &&
      hextets[4] === 0 &&
      hextets[5] === 0
    ) {
      return isBlockedAddress(ipv4FromHextets(hextets[6], hextets[7]))
    }
    const first = hextets[0]
    // Unique local (fc00::/7), link-local (fe80::/10), multicast (ff00::/8).
    return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00
  }
  return true
}

function granted(hostname, grants) {
  const host = normalizedHostname(hostname)
  return grants.some((rawGrant) => {
    const grant = normalizedHostname(rawGrant)
    return host === grant || host.endsWith(`.${grant}`)
  })
}

async function defaultResolve(hostname) {
  const records = await dns.lookup(hostname, { all: true, verbatim: true })
  return records.map(({ address }) => address)
}

const DEFAULT_DNS_CACHE_TTL_MS = 30_000

/** Remote/container outbound network policy enforcing SSRF protection and domain rules. */
export class NetworkPolicy {
  constructor({
    resolve = defaultResolve,
    cacheTtlMs = DEFAULT_DNS_CACHE_TTL_MS,
    now = () => Date.now(),
  } = {}) {
    this.resolve = resolve
    this.cacheTtlMs = cacheTtlMs
    this.now = now
    this.pins = new Map()
    this.dnsCache = new Map()
  }

  async resolveCached(hostname) {
    if (this.cacheTtlMs > 0) {
      const cached = this.dnsCache.get(hostname)
      if (cached && this.now() - cached.at < this.cacheTtlMs) return cached.addresses
    }
    const addresses = await this.resolve(hostname)
    if (this.cacheTtlMs > 0 && addresses.length > 0 && !addresses.some(isBlockedAddress)) {
      this.dnsCache.set(hostname, { addresses, at: this.now() })
    }
    return addresses
  }

  async authorize(rawUrl, grants) {
    let url
    try {
      url = new URL(rawUrl)
    } catch {
      throw new DomainBlockedError("domain_blocked", rawUrl)
    }
    if (!["http:", "https:"].includes(url.protocol)) {
      throw new DomainBlockedError("domain_blocked", url.hostname)
    }
    const hostname = normalizedHostname(url.hostname)
    if (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1") {
      return { url: url.toString(), hostname, address: hostname, loopback: true }
    }
    if (net.isIP(hostname) && isBlockedAddress(hostname)) {
      throw new DomainBlockedError("network_address_blocked", hostname)
    }
    if (!granted(hostname, grants) || (this.launchHosts && !this.launchHosts.has(hostname))) {
      throw new DomainBlockedError("domain_blocked", hostname)
    }
    const addresses = await this.resolveCached(hostname)
    if (addresses.length === 0 || addresses.some(isBlockedAddress)) {
      this.dnsCache.delete(hostname)
      throw new DomainBlockedError("network_address_blocked", hostname)
    }
    const previous = this.pins.get(hostname)
    if (previous && !addresses.includes(previous)) {
      throw new DomainBlockedError("dns_rebinding_blocked", hostname)
    }
    const address = previous ?? addresses[0]
    this.pins.set(hostname, address)
    return { url: url.toString(), hostname, address, loopback: false }
  }

  async authorizeRedirect(fromUrl, toUrl, grants) {
    const from = new URL(fromUrl)
    const to = new URL(toUrl, from)
    if (normalizedHostname(from.hostname) === normalizedHostname(to.hostname)) {
      return this.authorize(to.toString(), grants)
    }
    return this.authorize(to.toString(), grants)
  }

  async resolverRules(grants, proxy) {
    const proxyRule = await proxyResolverRule(proxy, this.resolve)
    const mappings = []
    const hosts = new Set()
    for (const grant of grants) {
      if (grant.startsWith("*.")) {
        throw new DomainBlockedError("domain_grant_invalid", grant)
      }
      const result = await this.authorize(`https://${grant}/`, grants)
      hosts.add(result.hostname)
      if (!result.loopback) mappings.push(resolverMapping(result.hostname, result.address))
    }
    // Chromium's launch rules are immutable. A subdomain is usable only
    // when granted and pinned separately before the browser launches.
    this.launchHosts = hosts
    if (proxyRule) mappings.push(proxyRule)
    return [
      ...mappings,
      "EXCLUDE localhost",
      "EXCLUDE 127.0.0.1",
      "EXCLUDE [::1]",
      "MAP * ~NOTFOUND",
    ].join(",")
  }
}

/**
 * Local-mode navigation policy (ADR-0201). The desktop user's own browser may
 * open any http(s) origin (loopback and LAN dev servers included); agent
 * domain grants are enforced by the host tool layer, not here. Only the URL
 * scheme is policed: `file:` needs the session's `allowFileUrls`, and
 * `chrome-extension:` pages (popups/options of installed extensions) need a
 * launched Chromium (`allowExtensionUrls`).
 */
export class LocalNetworkPolicy {
  constructor({ allowFileUrls = false, allowExtensionUrls = false } = {}) {
    this.allowFileUrls = allowFileUrls
    this.allowExtensionUrls = allowExtensionUrls
  }

  async authorize(rawUrl) {
    let url
    try {
      url = new URL(rawUrl)
    } catch {
      throw new DomainBlockedError("url_invalid", String(rawUrl))
    }
    const hostname = normalizedHostname(url.hostname)
    if (url.protocol === "http:" || url.protocol === "https:") {
      const loopback =
        hostname === "localhost" ||
        hostname.endsWith(".localhost") ||
        hostname === "::1" ||
        (net.isIPv4(hostname) && inIpv4Cidr(hostname, "127.0.0.0", 8))
      return { url: url.toString(), hostname, address: hostname, loopback }
    }
    if (url.href === "about:blank") {
      return { url: url.href, hostname: "", address: "", loopback: false }
    }
    if (url.protocol === "file:") {
      if (!this.allowFileUrls) throw new DomainBlockedError("file_url_blocked", url.href)
      return { url: url.href, hostname: "", address: "", loopback: true }
    }
    if (url.protocol === "chrome-extension:") {
      if (!this.allowExtensionUrls) throw new DomainBlockedError("url_scheme_blocked", url.href)
      return { url: url.href, hostname, address: "", loopback: true }
    }
    throw new DomainBlockedError("url_scheme_blocked", url.protocol)
  }

  async authorizeRedirect(fromUrl, toUrl) {
    let target
    try {
      target = new URL(toUrl, fromUrl)
    } catch {
      throw new DomainBlockedError("url_invalid", String(toUrl))
    }
    return this.authorize(target.href)
  }

  async resolverRules() {
    return ""
  }
}

const ALLOWED_PROXY_PROTOCOLS = new Set(["http:", "https:", "socks5:", "socks5h:"])
const BLOCKED_PROXY_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "instance-data",
])

function isBlockedProxyHost(hostname) {
  const host = normalizedHostname(hostname)
  if (!host || BLOCKED_PROXY_HOSTS.has(host)) return true
  if (net.isIPv4(host)) {
    return (
      inIpv4Cidr(host, "0.0.0.0", 8) ||
      inIpv4Cidr(host, "169.254.0.0", 16) ||
      host === "100.100.100.200"
    )
  }
  if (net.isIPv6(host)) {
    const hextets = parseIpv6Hextets(host)
    if (!hextets) return true
    const allZero = hextets.every((h) => h === 0)
    if (allZero) return true
    const allZeroPrefix = hextets.slice(0, 5).every((v) => v === 0)
    if (allZeroPrefix && (hextets[5] === 0xffff || hextets[5] === 0)) {
      return isBlockedProxyHost(ipv4FromHextets(hextets[6], hextets[7]))
    }
    if (
      hextets[0] === 0xfd00 &&
      hextets[1] === 0xec2 &&
      hextets.slice(2, 7).every((part) => part === 0) &&
      hextets[7] === 0x254
    )
      return true
    if (hextets[0] === 0x64 && hextets[1] === 0xff9b) {
      if (hextets[2] === 1) return true
      if (hextets.slice(2, 6).every((part) => part === 0))
        return isBlockedProxyHost(ipv4FromHextets(hextets[6], hextets[7]))
    }
    // Link-local fe80::/10.
    return (hextets[0] & 0xffc0) === 0xfe80
  }
  return false
}

/**
 * Validate and normalize an optional per-session egress proxy configuration
 * (URL string or `{ server, bypass?, username?, password? }`) for Playwright.
 * Rejects malformed URLs, unsupported schemes, and cloud metadata / link-local
 * SSRF endpoints with `browser_proxy_invalid`.
 */
export function normalizeProxyConfig(raw) {
  if (raw === undefined || raw === null || raw === "") return null
  const input = typeof raw === "string" ? { server: raw } : raw
  if (typeof input !== "object" || Array.isArray(input) || typeof input.server !== "string") {
    throw new DomainBlockedError("browser_proxy_invalid", "proxy server must be a URL string")
  }
  const serverRaw = input.server.trim()
  if (!serverRaw || /[\r\n\0]/.test(serverRaw)) {
    throw new DomainBlockedError("browser_proxy_invalid", "proxy server URL is invalid")
  }
  let parsed
  try {
    parsed = new URL(serverRaw)
  } catch {
    throw new DomainBlockedError("browser_proxy_invalid", "proxy server URL could not be parsed")
  }
  if (!ALLOWED_PROXY_PROTOCOLS.has(parsed.protocol)) {
    throw new DomainBlockedError(
      "browser_proxy_invalid",
      `unsupported proxy protocol ${parsed.protocol}`
    )
  }
  if (!parsed.hostname || isBlockedProxyHost(parsed.hostname)) {
    throw new DomainBlockedError("browser_proxy_invalid", "proxy host is not permitted")
  }
  const server = `${parsed.protocol}//${parsed.host}`
  const username =
    typeof input.username === "string" && input.username.length > 0
      ? input.username
      : parsed.username
        ? decodeURIComponent(parsed.username)
        : undefined
  const password =
    typeof input.password === "string" && input.password.length > 0
      ? input.password
      : parsed.password
        ? decodeURIComponent(parsed.password)
        : undefined
  let bypass
  if (input.bypass !== undefined && input.bypass !== null && input.bypass !== "") {
    if (
      typeof input.bypass !== "string" ||
      input.bypass.length > 1024 ||
      /[\r\n\0]/.test(input.bypass)
    ) {
      throw new DomainBlockedError("browser_proxy_invalid", "proxy bypass list is invalid")
    }
    bypass = input.bypass.trim()
  }
  return {
    server,
    ...(bypass ? { bypass } : {}),
    ...(username !== undefined ? { username } : {}),
    ...(password !== undefined ? { password } : {}),
  }
}

function resolverMapping(host, address) {
  const literal = (value) => (net.isIPv6(value) ? `[${value}]` : value)
  return `MAP ${literal(host)} ${literal(address)}`
}

/** Build a Chromium host-resolver rule string that pins a proxy hostname to its resolved IP. */
export async function proxyResolverRule(proxy, resolve = defaultResolve) {
  if (!proxy) return ""
  const host = normalizedHostname(new URL(proxy.server).hostname)
  if (net.isIP(host)) return ""
  if (!/^[a-z0-9._-]+$/.test(host)) throw new DomainBlockedError("browser_proxy_invalid", host)
  let addresses
  try {
    addresses = await resolve(host)
  } catch {
    throw new DomainBlockedError("browser_proxy_invalid", host)
  }
  if (!addresses.length || addresses.some((ip) => !net.isIP(ip) || isBlockedProxyHost(ip))) {
    throw new DomainBlockedError("browser_proxy_invalid", host)
  }
  return resolverMapping(host, addresses[0])
}

/** Return credential-free proxy metadata safe for summaries and diagnostics. */
export function redactProxyConfig(proxy) {
  if (!proxy) return null
  return {
    server: proxy.server,
    ...(proxy.bypass ? { bypass: proxy.bypass } : {}),
  }
}
