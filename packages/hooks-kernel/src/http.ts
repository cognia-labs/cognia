/**
 * HTTP hook handler runner: a DNS-pinned SSRF guard that honours the user's
 * proxy, PII gating, a bounded response body, no redirects, an origin-safe URL
 * allowlist, allowlisted env interpolation, timeout, and abort support.
 *
 * Posts serialized hook event payloads and translates 2xx JSON responses or
 * transport failures into `HookOutcome` values. A public endpoint must be
 * HTTPS; an endpoint on this machine (`isLoopbackHookHost`) may be `http:` or
 * `https:` and is dialled directly. Security boundaries mirror
 * `crates/cognia-hooks/src/webhook.rs`; the pure destination rules live in
 * `./http-url`.
 *
 * Every request connects to an address this module resolved and checked
 * itself: directly, through a `CONNECT` tunnel to the configured HTTP(S)
 * proxy, or through a SOCKS5 tunnel, in each case to the pinned IP, never to a
 * name the proxy would resolve again. TLS then runs over that socket against
 * the URL's host name.
 */

// static-export-exempt: CLI and sidecar HTTP hook runner. Renderer adapters import the leaf modules directly.
import nodeDns from "node:dns"
import type { LookupAddress, LookupAllOptions } from "node:dns"
// static-export-exempt: CLI and sidecar HTTP hook runner. Renderer adapters import the leaf modules directly.
import nodeHttp from "node:http"
// static-export-exempt: CLI and sidecar HTTP hook runner. Renderer adapters import the leaf modules directly.
import nodeNet, { isIP, type Socket } from "node:net"
// static-export-exempt: CLI and sidecar HTTP hook runner. Renderer adapters import the leaf modules directly.
import nodeTls from "node:tls"

import { parseZeroExitOutput } from "./decision"
import { hookTimeoutMs } from "./command"
import { hookFailure } from "./failure"
import {
  hookUrlRefusal,
  ipBytes,
  isLoopbackHookAddress,
  isLoopbackHookHost,
  isPrivateOrReservedHookHost,
  matchesAllowedHttpHookUrl,
  resolveHookProxyRoute,
  type HookProxyEnv,
  type HookProxyRoute,
} from "./http-url"
import { gateHookPayload } from "./outbound"
import { errorMessage, type HookOutcome } from "./types"

export {
  allowedHttpHookUrlPatternCovers,
  hookProxyBypassed,
  hookUrlRefusal,
  isLoopbackHookAddress,
  isLoopbackHookHost,
  isPrivateOrReservedHookHost,
  matchesAllowedHttpHookUrl,
  narrowAllowedHttpHookUrls,
  resolveHookProxyRoute,
  type HookProxyEnv,
  type HookProxyRoute,
} from "./http-url"

/** Hard response body cap (1 MiB), matching `crates/cognia-hooks/src/webhook.rs`. */
export const MAX_HTTP_HOOK_RESPONSE_BYTES = 1024 * 1024

/** Largest proxy handshake reply read before the tunnel is refused. */
const MAX_PROXY_HANDSHAKE_BYTES = 16 * 1024

/** DNS lookup function used to verify resolved IPs against private/reserved ranges. */
export type HookDnsLookup = (
  hostname: string,
  options: LookupAllOptions
) => Promise<readonly LookupAddress[]>

const defaultDnsLookup: HookDnsLookup = (hostname, options) =>
  nodeDns.promises.lookup(hostname, options)

const VALID_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const ENV_REF_RE = /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g

/**
 * Interpolate `$VAR` / `${VAR}` references in HTTP hook headers using ONLY
 * variables explicitly listed in `allowedEnvVars`. Any unlisted variable stays
 * literal; interpolated header values containing CR/LF/NUL are rejected.
 * Deduplicates `content-type` case-insensitively before setting the JSON default.
 */
export function interpolateHookHeaders(
  headers: Record<string, string> | undefined,
  allowedEnvVars: readonly string[] | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env
): { headers: Record<string, string> } | { error: string } {
  const allowed = new Set(
    (allowedEnvVars ?? []).filter(
      (name): name is string => typeof name === "string" && VALID_ENV_NAME.test(name)
    )
  )
  const out: Record<string, string> = {}
  const seenLower = new Set<string>()
  for (const [key, rawValue] of Object.entries(headers ?? {})) {
    if (/[\r\n\0]/.test(key)) {
      return { error: `invalid header name "${key}"` }
    }
    const lower = key.toLowerCase()
    if (seenLower.has(lower)) {
      return { error: `duplicate header "${key}"` }
    }
    seenLower.add(lower)
    const value =
      allowed.size === 0
        ? String(rawValue)
        : String(rawValue).replace(ENV_REF_RE, (match, braced?: string, bare?: string) => {
            const name = braced ?? bare ?? ""
            return allowed.has(name) ? (env[name] ?? "") : match
          })
    if (/[\r\n\0]/.test(value)) {
      return { error: `header "${key}" contains forbidden control characters` }
    }
    out[key] = value
  }
  return { headers: out }
}

function withDefaultContentType(headers: Record<string, string>): Record<string, string> {
  const hasContentType = Object.keys(headers).some((k) => k.toLowerCase() === "content-type")
  return hasContentType ? headers : { "content-type": "application/json", ...headers }
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) {
    const text = await res.text()
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`response body exceeds ${maxBytes} byte limit`)
    }
    return text
  }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new Error(`response body exceeds ${maxBytes} byte limit`)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks, total).toString("utf8")
}

/** The runner sets `Host` from the URL; a configured one would change the TLS name. */
function withoutHostHeader(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).filter(([key]) => key.toLowerCase() !== "host"))
}

function bareHost(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, "")
}

/**
 * Resolve `hostname` and check EVERY address it resolves to, returning the
 * one to connect to. A loopback name must resolve only to loopback addresses;
 * any other name only to public ones, so a name rebound to a private address is
 * refused even when the URL looked public.
 */
async function resolvePinnedAddress(
  hostname: string,
  lookup: HookDnsLookup
): Promise<LookupAddress> {
  const host = bareHost(hostname)
  const loopback = isLoopbackHookHost(hostname)
  const family = isIP(host)
  // A literal was already classified from the URL; there is nothing to resolve.
  if (family) return { address: host, family }
  const addresses = await lookup(host, { all: true })
  if (!addresses.length) throw new Error(`DNS lookup returned no addresses for ${hostname}`)
  if (loopback) {
    if (addresses.some((entry) => !isLoopbackHookAddress(entry.address))) {
      throw new Error(`HTTP hook host ${hostname} did not resolve to a loopback address`)
    }
  } else if (addresses.some((entry) => isPrivateOrReservedHookHost(entry.address))) {
    throw new Error(`HTTP hook DNS lookup blocked a private or reserved address for ${hostname}`)
  }
  return addresses[0]!
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("aborted")
}

/** Settle with `promise`, or reject as soon as `signal` aborts. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortReason(signal))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal))
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort)
        reject(error)
      }
    )
  })
}

function waitForSocket(
  socket: Socket,
  event: "connect" | "secureConnect",
  signal: AbortSignal
): Promise<void> {
  return untilAborted(
    new Promise<void>((resolve, reject) => {
      socket.once(event, () => {
        socket.off("error", reject)
        resolve()
      })
      socket.once("error", reject)
    }),
    signal
  )
}

/**
 * Read one handshake reply off `socket`. `frameLength` returns the reply's
 * length once the buffered bytes hold all of it. A proxy may not send anything
 * past its reply before the client speaks, so trailing bytes refuse the tunnel.
 */
function readHandshake(
  socket: Socket,
  frameLength: (buffered: Buffer) => number | null,
  signal: AbortSignal
): Promise<Buffer> {
  return untilAborted(
    new Promise<Buffer>((resolve, reject) => {
      let buffered = Buffer.alloc(0)
      const done = (error: Error | null, frame?: Buffer) => {
        socket.off("data", onData)
        socket.off("error", onError)
        socket.off("end", onEnd)
        socket.pause()
        if (error) reject(error)
        else resolve(frame!)
      }
      const onData = (chunk: Buffer) => {
        buffered = Buffer.concat([buffered, chunk])
        const length = frameLength(buffered)
        if (length === null) {
          if (buffered.length > MAX_PROXY_HANDSHAKE_BYTES) {
            done(new Error("HTTP hook proxy handshake reply is too large"))
          }
          return
        }
        if (buffered.length > length) {
          done(new Error("HTTP hook proxy sent data before the tunnel was used"))
          return
        }
        done(null, buffered)
      }
      const onError = (error: Error) => done(error)
      const onEnd = () => done(new Error("HTTP hook proxy closed the connection"))
      socket.on("data", onData)
      socket.once("error", onError)
      socket.once("end", onEnd)
      // The previous step paused the socket between replies; a new `data`
      // listener alone does not restart a paused stream.
      socket.resume()
    }),
    signal
  )
}

function proxyCredentials(proxy: URL): { user: string; pass: string } | null {
  if (!proxy.username && !proxy.password) return null
  return { user: decodeURIComponent(proxy.username), pass: decodeURIComponent(proxy.password) }
}

async function openDirect(
  target: LookupAddress,
  port: number,
  signal: AbortSignal
): Promise<Socket> {
  const socket = nodeNet.connect({ host: target.address, port, family: target.family })
  try {
    await waitForSocket(socket, "connect", signal)
    return socket
  } catch (error) {
    socket.destroy()
    throw error
  }
}

/** A `CONNECT` tunnel through an `http:` or `https:` proxy to the pinned address. */
async function openConnectTunnel(
  proxy: URL,
  target: LookupAddress,
  port: number,
  signal: AbortSignal
): Promise<Socket> {
  const proxyHost = bareHost(proxy.hostname)
  const secureProxy = proxy.protocol === "https:"
  const proxyPort = Number(proxy.port) || (secureProxy ? 443 : 80)
  const socket: Socket = secureProxy
    ? nodeTls.connect({
        host: proxyHost,
        port: proxyPort,
        ...(isIP(proxyHost) ? {} : { servername: proxyHost }),
        ALPNProtocols: ["http/1.1"],
      })
    : nodeNet.connect({ host: proxyHost, port: proxyPort })
  try {
    await waitForSocket(socket, secureProxy ? "secureConnect" : "connect", signal)
    const authority =
      target.family === 6 ? `[${target.address}]:${port}` : `${target.address}:${port}`
    const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`]
    const credentials = proxyCredentials(proxy)
    if (credentials) {
      const token = Buffer.from(`${credentials.user}:${credentials.pass}`, "utf8").toString(
        "base64"
      )
      lines.push(`Proxy-Authorization: Basic ${token}`)
    }
    socket.write(`${lines.join("\r\n")}\r\n\r\n`)
    const reply = await readHandshake(
      socket,
      (buffered) => {
        const end = buffered.indexOf("\r\n\r\n")
        return end === -1 ? null : end + 4
      },
      signal
    )
    const status = /^HTTP\/1\.[01] (\d{3})/.exec(reply.toString("latin1"))
    const code = status ? Number(status[1]) : 0
    if (code < 200 || code >= 300) {
      throw new Error(`HTTP hook proxy refused the tunnel${status ? ` (status ${status[1]})` : ""}`)
    }
    return socket
  } catch (error) {
    socket.destroy()
    throw error
  }
}

function addressBytes(target: LookupAddress): Buffer {
  const bytes = ipBytes(target.address)
  if (!bytes) throw new Error(`HTTP hook resolved an unusable address ${target.address}`)
  return Buffer.from(bytes)
}

/** A SOCKS5 tunnel (RFC 1928, RFC 1929 credentials) to the pinned address. */
async function openSocks5Tunnel(
  proxy: URL,
  target: LookupAddress,
  port: number,
  signal: AbortSignal
): Promise<Socket> {
  const proxyHost = bareHost(proxy.hostname)
  const socket = nodeNet.connect({ host: proxyHost, port: Number(proxy.port) || 1080 })
  const fixed = (length: number) => (buffered: Buffer) =>
    buffered.length >= length ? length : null
  try {
    await waitForSocket(socket, "connect", signal)
    const credentials = proxyCredentials(proxy)
    socket.write(Buffer.from(credentials ? [5, 2, 0, 2] : [5, 1, 0]))
    const choice = await readHandshake(socket, fixed(2), signal)
    if (choice[0] !== 5) throw new Error("HTTP hook proxy is not a SOCKS5 proxy")
    if (choice[1] === 2 && credentials) {
      const user = Buffer.from(credentials.user, "utf8")
      const pass = Buffer.from(credentials.pass, "utf8")
      if (user.length > 255 || pass.length > 255) {
        throw new Error("HTTP hook SOCKS credentials are too long")
      }
      socket.write(
        Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([pass.length]), pass])
      )
      const auth = await readHandshake(socket, fixed(2), signal)
      if (auth[1] !== 0) throw new Error("HTTP hook SOCKS proxy rejected the credentials")
    } else if (choice[1] !== 0) {
      throw new Error("HTTP hook SOCKS proxy offered no usable authentication method")
    }
    const address = addressBytes(target)
    socket.write(
      Buffer.concat([
        Buffer.from([5, 1, 0, address.length === 16 ? 4 : 1]),
        address,
        Buffer.from([(port >> 8) & 0xff, port & 0xff]),
      ])
    )
    const reply = await readHandshake(
      socket,
      (buffered) => {
        if (buffered.length < 5) return null
        const kind = buffered[3]
        const addressLength = kind === 1 ? 4 : kind === 4 ? 16 : kind === 3 ? 1 + buffered[4]! : -1
        if (addressLength < 0) return buffered.length
        const total = 4 + addressLength + 2
        return buffered.length >= total ? total : null
      },
      signal
    )
    if (reply[0] !== 5 || reply[1] !== 0 || ![1, 3, 4].includes(reply[3] ?? 0)) {
      throw new Error(`HTTP hook SOCKS proxy refused the connection (reply ${reply[1] ?? "?"})`)
    }
    return socket
  } catch (error) {
    socket.destroy()
    throw error
  }
}

function openRoute(
  route: Exclude<HookProxyRoute, { kind: "invalid" }>,
  target: LookupAddress,
  port: number,
  signal: AbortSignal
): Promise<Socket> {
  switch (route.kind) {
    case "direct":
      return openDirect(target, port, signal)
    case "connect":
      return openConnectTunnel(route.proxy, target, port, signal)
    case "socks5":
      return openSocks5Tunnel(route.proxy, target, port, signal)
  }
}

/** Why the exchange failed with a hook outcome rather than a transport error. */
class HookResponseFailure extends Error {
  readonly outcome: HookOutcome

  constructor(outcome: HookOutcome) {
    super("hook response failure")
    this.outcome = outcome
  }
}

/** POST over an established socket, with TLS for `https:`, and read a bounded reply. */
function exchange(
  socket: Socket,
  parsed: URL,
  headers: Record<string, string>,
  body: Buffer,
  opts: { maxBytes: number; signal: AbortSignal; ca?: string | Buffer }
): Promise<HookOutcome> {
  const host = bareHost(parsed.hostname)
  const transport: Socket =
    parsed.protocol === "https:"
      ? nodeTls.connect({
          socket,
          host,
          ...(isIP(host) ? {} : { servername: host }),
          ALPNProtocols: ["http/1.1"],
          ...(opts.ca ? { ca: opts.ca } : {}),
        })
      : socket
  return untilAborted(
    new Promise<HookOutcome>((resolve, reject) => {
      const req = nodeHttp.request(
        {
          method: "POST",
          path: `${parsed.pathname}${parsed.search}`,
          headers: { ...headers, host: parsed.host, "content-length": String(body.byteLength) },
          createConnection: () => transport,
        },
        (res) => {
          const status = res.statusCode ?? 0
          if (status >= 300 && status < 400) {
            res.destroy()
            reject(
              new HookResponseFailure(hookFailure.network("HTTP hook redirects are not allowed"))
            )
            return
          }
          if (status < 200 || status >= 300) {
            // The status is final even when the server stalls on its error body.
            res.destroy()
            reject(new HookResponseFailure(hookFailure.httpStatus(status)))
            return
          }
          const chunks: Buffer[] = []
          let total = 0
          res.on("data", (chunk: Buffer | string) => {
            const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk
            total += buf.byteLength
            if (total > opts.maxBytes) {
              res.destroy()
              reject(
                new HookResponseFailure(
                  hookFailure.network(`response body exceeds ${opts.maxBytes} byte limit`)
                )
              )
              return
            }
            chunks.push(buf)
          })
          res.on("end", () =>
            resolve(parseZeroExitOutput(Buffer.concat(chunks, total).toString("utf8")))
          )
          res.on("error", reject)
        }
      )
      req.on("error", reject)
      req.end(body)
    }),
    opts.signal
  ).finally(() => transport.destroy())
}

/**
 * Send one POST to the pinned address of `parsed` along `route`, within
 * `timeoutMs` and the caller's cancellation. Never rejects.
 */
async function postPinned(
  parsed: URL,
  headers: Record<string, string>,
  body: string,
  opts: {
    route: Exclude<HookProxyRoute, { kind: "invalid" }>
    lookup: HookDnsLookup
    timeoutMs: number
    maxBytes: number
    outerSignal?: AbortSignal
    ca?: string | Buffer
  }
): Promise<HookOutcome> {
  if (opts.outerSignal?.aborted) return hookFailure.aborted()
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, opts.timeoutMs)
  const onOuterAbort = () => controller.abort()
  opts.outerSignal?.addEventListener?.("abort", onOuterAbort, { once: true })
  let socket: Socket | undefined
  try {
    const target = await untilAborted(
      resolvePinnedAddress(parsed.hostname, opts.lookup),
      controller.signal
    )
    const port = Number(parsed.port) || (parsed.protocol === "https:" ? 443 : 80)
    socket = await openRoute(opts.route, target, port, controller.signal)
    return await exchange(socket, parsed, headers, Buffer.from(body, "utf8"), {
      maxBytes: opts.maxBytes,
      signal: controller.signal,
      ...(opts.ca ? { ca: opts.ca } : {}),
    })
  } catch (error) {
    if (error instanceof HookResponseFailure) return error.outcome
    if (opts.outerSignal?.aborted) return hookFailure.aborted()
    if (timedOut) return hookFailure.timeout(opts.timeoutMs)
    return hookFailure.network(errorMessage(error))
  } finally {
    clearTimeout(timer)
    opts.outerSignal?.removeEventListener?.("abort", onOuterAbort)
    socket?.destroy()
  }
}

/** Execution options passed to {@link runHttpHandler}. */
export interface RunHttpOptions {
  headers?: Record<string, string>
  /** Env variable names allowed for `$VAR` / `${VAR}` interpolation inside `headers`. */
  allowedEnvVars?: readonly string[]
  /** Optional URL allowlist (`allowedHttpHookUrls`); when provided, URL must match an entry. */
  allowedHttpHookUrls?: readonly string[]
  /**
   * The process environment (defaults to `process.env`): the source for
   * `allowedEnvVars` interpolation and for the proxy (`HTTPS_PROXY`,
   * `HTTP_PROXY`, `ALL_PROXY`, `NO_PROXY`, any case).
   */
  env?: HookProxyEnv
  /** The handler's configured `timeout`, in seconds. */
  timeout?: unknown
  payloadJson: string
  signal?: AbortSignal
  /**
   * Injectable test fetch; production uses the pinned socket transport. The
   * URL refusal and the DNS check ({@link lookup}) still run before it.
   */
  fetch?: typeof fetch
  /** Injectable DNS resolver for tests; the system resolver otherwise. Runs on every call. */
  lookup?: HookDnsLookup
  /** Hard response byte cap; defaults to {@link MAX_HTTP_HOOK_RESPONSE_BYTES} (1 MiB). */
  maxResponseBytes?: number
  /** Extra trusted certificate authority for the endpoint's TLS (tests only). */
  trustedCa?: string | Buffer
}

/**
 * Run one `http` (or legacy `webhook`) handler: refuse a destination the URL
 * alone rules out ({@link hookUrlRefusal}) or `allowedHttpHookUrls` does not
 * admit, POST the payload through the outbound PII gate ({@link gateHookPayload})
 * to the pinned, checked address along the configured proxy route, with no
 * redirects and a 1 MiB response cap, and read a 2xx body through the same
 * decision contract as a command's stdout. Never rejects.
 */
export async function runHttpHandler(url: string, opts: RunHttpOptions): Promise<HookOutcome> {
  if (opts.signal?.aborted) return hookFailure.aborted()

  const refusal = hookUrlRefusal(url)
  if (refusal) return hookFailure.network(refusal)
  const parsed = new URL(url)
  if (opts.allowedHttpHookUrls !== undefined) {
    if (!matchesAllowedHttpHookUrl(url, opts.allowedHttpHookUrls)) {
      return hookFailure.network("URL is not permitted by allowedHttpHookUrls")
    }
  }

  const env = opts.env ?? process.env
  const interpolated = interpolateHookHeaders(opts.headers, opts.allowedEnvVars, env)
  if ("error" in interpolated) {
    return hookFailure.network(interpolated.error)
  }

  const gated = gateHookPayload(opts.payloadJson)
  if ("block" in gated) return { block: gated.block }

  const timeoutMs = hookTimeoutMs(opts.timeout)
  const maxBytes = opts.maxResponseBytes ?? MAX_HTTP_HOOK_RESPONSE_BYTES
  const finalHeaders = withoutHostHeader(withDefaultContentType(interpolated.headers))

  if (!opts.fetch) {
    const route = resolveHookProxyRoute(parsed, env)
    if (route.kind === "invalid") return hookFailure.network(route.reason)
    return postPinned(parsed, finalHeaders, gated.body, {
      route,
      lookup: opts.lookup ?? defaultDnsLookup,
      timeoutMs,
      maxBytes,
      ...(opts.signal ? { outerSignal: opts.signal } : {}),
      ...(opts.trustedCa ? { ca: opts.trustedCa } : {}),
    })
  }

  // An injected fetch still passes the DNS check: the private-address guard
  // must not depend on which transport sends the request.
  try {
    await resolvePinnedAddress(parsed.hostname, opts.lookup ?? defaultDnsLookup)
  } catch (e) {
    return hookFailure.network(errorMessage(e))
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const outer = opts.signal
  const onOuterAbort = () => controller.abort()
  outer?.addEventListener?.("abort", onOuterAbort, { once: true })
  try {
    if (outer?.aborted) return hookFailure.aborted()
    const init: RequestInit = {
      method: "POST",
      redirect: "error",
      headers: finalHeaders,
      body: gated.body,
      signal: controller.signal,
    }
    const res = await opts.fetch(url, init)
    if (res.status >= 300 && res.status < 400) {
      void res.body?.cancel().catch(() => {})
      return hookFailure.network("HTTP hook redirects are not allowed")
    }
    if (!res.ok) {
      // The status is final even when the server stalls or drops its error body.
      void res.body?.cancel().catch(() => {})
      return hookFailure.httpStatus(res.status)
    }
    return parseZeroExitOutput(await readBoundedText(res, maxBytes))
  } catch (e) {
    if (outer?.aborted) return hookFailure.aborted()
    if (controller.signal.aborted) return hookFailure.timeout(timeoutMs)
    return hookFailure.network(errorMessage(e))
  } finally {
    clearTimeout(timer)
    outer?.removeEventListener?.("abort", onOuterAbort)
  }
}
