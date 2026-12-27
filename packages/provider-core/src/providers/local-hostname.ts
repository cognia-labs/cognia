const IPV4_RE = /^\d{1,3}(\.\d{1,3}){3}$/

/** Names private networks use for their machines (container, tailnet, home LAN). */
const LOCAL_NAME_SUFFIXES = [".ts.net", ".lan", ".home.arpa", ".localdomain", ".docker.internal"]

/**
 * Cloud instance metadata services. They sit on link-local / unique-local
 * addresses this check otherwise accepts, and answer with credentials.
 */
function isMetadataAddress(host: string): boolean {
  return host.startsWith("169.254.") || host === "fd00:ec2::254"
}

/** 100.64.0.0/10, the shared address space Tailscale and carrier NATs use. */
function isSharedAddressSpace(host: string): boolean {
  if (!IPV4_RE.test(host)) return false
  const [first, second] = host.split(".").map(Number)
  return first === 100 && second >= 64 && second <= 127
}

/**
 * True for loopback, private-LAN, link-local and mDNS host names. An endpoint on
 * one of them needs no key (`completeness.ts`).
 */
export function isPrivateOrLinkLocalHostname(hostname: string): boolean {
  const normalized = hostname.toLocaleLowerCase().replace(/^\[|\]$/g, "")
  if (["localhost", "::1", "0:0:0:0:0:0:0:1", "0.0.0.0", "::"].includes(normalized)) return true
  if (
    normalized.endsWith(".localhost") ||
    normalized === "local" ||
    normalized.endsWith(".local")
  ) {
    return true
  }
  // fc00::/7 unique-local IPv6.
  if (/^f[cd][0-9a-f]{0,2}:/.test(normalized) || normalized.startsWith("fe80:")) return true
  // `10.example.com` is a name anyone can register, not an address.
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(normalized)) return false
  if (/^(?:10|127|192\.168|169\.254)\./.test(normalized)) return true
  const [first, second] = normalized.split(".").map(Number)
  return first === 172 && Number.isFinite(second) && second >= 16 && second <= 31
}

/**
 * Hosts a local inference engine can be reached on from this machine. A request
 * to one stays on this network, which is what the local-only policy asks.
 *
 * Loopback, private and shared address space, mDNS and private-network names
 * (`gpu.local`, `box.tail1234.ts.net`, `host.docker.internal`), and single-label
 * names (`ollama`, `gpu-box`), which cannot name a host on the public
 * internet. Never a cloud metadata address.
 */
export function isLocalEngineHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "")
  if (!host || isMetadataAddress(host)) return false
  if (isPrivateOrLinkLocalHostname(host)) return true
  if (isSharedAddressSpace(host)) return true
  if (host.includes(":")) return false
  if (LOCAL_NAME_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true
  return !host.includes(".") && !IPV4_RE.test(host)
}

/** {@link isLocalEngineHostname} for a base URL. */
export function isLocalEngineURL(baseURL: string | undefined): boolean {
  const url = baseURL?.trim()
  return !!url && URL.canParse(url) && isLocalEngineHostname(new URL(url).hostname)
}
