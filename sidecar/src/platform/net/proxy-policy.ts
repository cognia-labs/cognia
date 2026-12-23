// The proxy configured in this process's environment, and which hosts skip it.
//
// `NO_PROXY` has two readings. By convention a plain domain also covers its
// subdomains. In Cognia's own bypass list it covers only itself, and a leading
// dot adds the subdomains. The Host marks the second reading with
// COGNIA_NO_PROXY_EXACT when it hands its list to a child process
// (`ProxyConfig::env_vars` in crates/cognia-net), so a request takes the same
// route here as in the Host. `protocol/fixtures/proxy-bypass-cases.json` pins
// the rules for every implementation.

import type { Dispatcher } from "undici"

import { cidrContains, parseCidr, parseIp } from "./ip.ts"

type Undici = typeof import("undici")

export const NO_PROXY_EXACT_ENV = "COGNIA_NO_PROXY_EXACT"

const PROXY_ENV_NAMES = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  NO_PROXY_EXACT_ENV,
] as const

const DEFAULT_PORTS: Record<string, string> = { "http:": "80", "https:": "443" }

export interface ProxyPolicy {
  httpProxy: string | undefined
  httpsProxy: string | undefined
  /** True when requests to this origin go direct. */
  bypasses(origin: URL): boolean
}

/** The proxy variables of `env`, for a child that must take the same route. */
export function proxyEnvironment(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of PROXY_ENV_NAMES) {
    const value = env[name]
    if (value) out[name] = value
  }
  return out
}

/** The configured proxy, or null when the environment names none. */
export function readProxyPolicy(env: NodeJS.ProcessEnv = process.env): ProxyPolicy | null {
  const httpProxy = env.HTTP_PROXY || env.http_proxy || undefined
  const httpsProxy = env.HTTPS_PROXY || env.https_proxy || undefined
  if (!httpProxy && !httpsProxy) return null
  const matchers = (env.no_proxy || env.NO_PROXY || "")
    .split(/[,\s]+/)
    .filter(Boolean)
    .map((entry) => bypassMatcher(entry.toLowerCase(), env[NO_PROXY_EXACT_ENV] === "1"))
  return {
    httpProxy,
    httpsProxy,
    bypasses: (origin) => {
      const host = normalizeHost(origin.hostname)
      const port = origin.port || DEFAULT_PORTS[origin.protocol] || ""
      return matchers.some((matches) => matches(host, port))
    },
  }
}

function normalizeHost(value: string): string {
  return value
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/(.)\.$/, "$1")
}

function bypassMatcher(entry: string, exact: boolean): (host: string, port: string) => boolean {
  const cidr = parseCidr(entry)
  if (cidr) return (host) => cidrContains(cidr, host)
  const ip = parseIp(entry.replace(/^\[|\]$/g, ""))
  if (ip) {
    return (host) => {
      const target = parseIp(host)
      return target !== null && target.bits === ip.bits && target.value === ip.value
    }
  }
  const [, name = entry, port] = /^(.+?):(\d+)$/.exec(entry) ?? []
  const suffix = normalizeHost(name.replace(/^\*?\./, ""))
  // `*.example.com` names the subdomains only.
  const apex = !name.startsWith("*.")
  const subdomains = !exact || name !== suffix
  return (host, targetPort) =>
    (!port || port === targetPort) &&
    (suffix === "*" || (apex && host === suffix) || (subdomains && host.endsWith(`.${suffix}`)))
}

/** Sends every request through the proxy; the caller decides which requests. */
export function createProxiedDispatcher(undici: Undici, policy: ProxyPolicy): Dispatcher {
  return new undici.EnvHttpProxyAgent({
    noProxy: "",
    httpProxy: policy.httpProxy,
    httpsProxy: policy.httpsProxy,
  })
}

/** Refuse an endpoint no dispatcher could use, instead of failing on the first request. */
export function validateProxyEndpoints(policy: ProxyPolicy): void {
  for (const value of [policy.httpsProxy, policy.httpProxy]) {
    if (!value) continue
    let parsed: URL
    try {
      parsed = new URL(value)
    } catch {
      throw new Error("PROXY_INVALID_CONFIG: the proxy URL is invalid")
    }
    if (!parsed.hostname || !["http:", "https:", "socks5:", "socks:"].includes(parsed.protocol)) {
      throw new Error("PROXY_INVALID_CONFIG: the proxy URL uses an unsupported endpoint")
    }
  }
}

/** The part of a Dispatcher the global slot uses, routing each request direct or via the proxy. */
interface BypassRouter {
  dispatch: Dispatcher["dispatch"]
  close(): Promise<unknown>
  destroy(error?: Error | null): Promise<unknown>
}

/** A dispatcher for undici's global slot: bypassed hosts go direct, the rest through the proxy. */
export function createPolicyDispatcher(undici: Undici, policy: ProxyPolicy): Dispatcher {
  const proxied = createProxiedDispatcher(undici, policy)
  const direct = new undici.Agent()
  const router: BypassRouter = {
    dispatch(options, handler) {
      const bypassed = policy.bypasses(new URL(String(options.origin)))
      return (bypassed ? direct : proxied).dispatch(options, handler)
    },
    close() {
      return Promise.all([direct.close(), proxied.close()])
    },
    destroy(error) {
      return Promise.all([direct.destroy(error ?? null), proxied.destroy(error ?? null)])
    },
  }
  // undici's global slot checks only `dispatch`, and fetch calls only the
  // three methods above; the rest of the Dispatcher surface is never reached.
  return router as Dispatcher
}
