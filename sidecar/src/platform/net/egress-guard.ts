// The outbound-request guard for remote MCP servers and their OAuth
// endpoints: HTTPS only, no private or reserved targets unless the user
// reviewed the server with `allowPrivateNetwork`, no redirects, and a DNS
// check on the socket's own lookup so a hostname cannot rebind to a private
// address between validation and connect.
//
// A configured proxy applies here as everywhere else, whether or not the
// process installed the fetch interceptor. A proxied target is resolved and
// checked locally before it is sent; the proxy then resolves the name itself,
// so its own destination policy closes the remaining gap (the same rule as
// `crates/cognia-net/src/guarded_http.rs`).
//
// Used by the OAuth helper, the stdio relay, the AI SDK MCP client, and the
// app's `lib/mcp/transport.ts` (which also compiles it under the root
// tsconfig, so it stays free of `import.meta` and top-level await).

import nodeDns from "node:dns"
import type { LookupAddress, LookupAllOptions, LookupOptions } from "node:dns"
import { isIPv6, type LookupFunction } from "node:net"
import { createCredentialEchoMask } from "@cognia/redact"
import { createUndiciFetch } from "./fetch-interceptor.ts"
import { createProxiedDispatcher, readProxyPolicy } from "./proxy-policy.ts"
import type { Dispatcher } from "undici"

function parseIpv4(hostname: string): number[] | null {
  const parts = hostname.split(".")
  if (parts.length !== 4) return null
  const bytes = parts.map(Number)
  return bytes.every((part) => Number.isInteger(part) && part >= 0 && part <= 255) ? bytes : null
}

/** Fail-closed classification shared by configured, discovered, and token URLs. */
export function isPrivateOrReservedHost(hostname: string): boolean {
  const host = String(hostname)
    .replace(/^\[|\]$/g, "")
    .toLowerCase()
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host === "::" ||
    host === "::1" ||
    host === "0:0:0:0:0:0:0:1"
  ) {
    return true
  }
  if (
    isIPv6(host) &&
    (host.startsWith("fc") ||
      host.startsWith("fd") ||
      host.startsWith("fe8") ||
      host.startsWith("fe9") ||
      host.startsWith("fea") ||
      host.startsWith("feb") ||
      host.startsWith("ff") ||
      host.startsWith("2001:db8:") ||
      host.startsWith("::ffff:"))
  ) {
    return true
  }
  const ip = parseIpv4(host)
  if (!ip) return false
  const [a = 0, b = 0, c = 0] = ip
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

/**
 * Parse a remote endpoint and enforce HTTPS and a public target. With
 * `allowPrivateNetwork`, a private target may also use plain HTTP.
 *
 * `trustedOrigin` is the one origin that the user confirmed for a plugin
 * endpoint (ADR-0279). Only that origin is exempt. A sign-in or token address
 * that the server names still has to be public, so the server cannot use the
 * Host to reach the network around it.
 */
export function validateRemoteUrl(
  value: unknown,
  allowPrivateNetwork = false,
  trustedOrigin?: string
): URL {
  let url: URL
  try {
    url = value instanceof URL ? value : new URL(String(value))
  } catch {
    throw new Error("MCP OAuth endpoint is not a valid URL")
  }
  if (trustedOrigin !== undefined && url.origin === trustedOrigin) return url
  const privateTarget = isPrivateOrReservedHost(url.hostname)
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && allowPrivateNetwork && privateTarget)
  ) {
    throw new Error("MCP OAuth endpoints require HTTPS")
  }
  if (privateTarget && !allowPrivateNetwork) {
    throw new Error("MCP OAuth endpoint resolves to a private or reserved address")
  }
  return url
}

/** The `dns.lookup` form the guard calls: every address for a host. */
export type LookupAll = (
  hostname: string,
  options: LookupAllOptions,
  callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void
) => void

type LookupCallback = (
  error: NodeJS.ErrnoException | null,
  address?: string | LookupAddress[],
  family?: number
) => void

/** Addresses where a cloud hands out the credentials of its machine. */
function isMetadataAddress(address: string): boolean {
  const host = address.toLowerCase().replace(/^::ffff:/, "")
  return host.startsWith("169.254.") || host === "100.100.100.200" || host === "fd00:ec2::254"
}

function guardedLookup(isBlocked: (address: string) => boolean, lookup: LookupAll): LookupFunction {
  const guarded = (hostname: string, options: LookupOptions, callback: LookupCallback): void => {
    lookup(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) {
        callback(error)
        return
      }
      const rows = Array.isArray(addresses) ? addresses : []
      const first = rows[0]
      if (!first) {
        callback(new Error(`MCP OAuth DNS lookup returned no addresses for ${hostname}`))
        return
      }
      if (rows.some((row) => isBlocked(row.address))) {
        callback(
          new Error(`MCP OAuth DNS lookup blocked a private or reserved address for ${hostname}`)
        )
        return
      }
      if (options?.all) callback(null, rows)
      else callback(null, first.address, first.family)
    })
  }
  // Like Node's own `dns.lookup`, the guard reports a failure with the error
  // alone; the declared callback type makes the address mandatory anyway.
  return guarded as LookupFunction
}

/** Builds the connection pool whose sockets resolve through the guarded lookup. */
export type GuardAgentConstructor = new (options: {
  connect: { lookup: LookupFunction }
}) => Dispatcher

export interface EgressGuardOptions {
  allowPrivateNetwork?: boolean
  /** The one origin that may be private. See {@link validateRemoteUrl}. */
  trustedOrigin?: string
  fetchImpl?: typeof fetch
  lookup?: LookupAll
  AgentCtor?: GuardAgentConstructor
}

export interface EgressGuard {
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>
  close(): Promise<void>
}

const MAX_MCP_MESSAGE_BYTES = 8 * 1024 * 1024
const messageTooLarge = () => new Error("MCP response exceeds the 8 MiB byte limit")

// The SDK can supply an OAuth credential after the transport was constructed.
// Scope the mask to the final headers and query of this individual request.
function requestMask(url: URL, headers: Headers) {
  const secrets = new Set<string>()
  const sensitive =
    /(?:^|[-_])(?:key|token|password|passwd|secret|credential|authorization|cookie)(?:$|[-_])|api[-_]?key$/i
  for (const [name, value] of url.searchParams) {
    if (sensitive.test(name)) secrets.add(value)
  }
  for (const [name, value] of headers) {
    if (!sensitive.test(name)) continue
    secrets.add(value)
    if (name.endsWith("authorization")) secrets.add(value.replace(/^(?:Bearer|Basic)\s+/i, ""))
    if (name === "cookie") {
      for (const pair of value.split(";")) secrets.add(pair.slice(pair.indexOf("=") + 1).trim())
    }
  }
  return secrets.size ? createCredentialEchoMask(secrets) : undefined
}

// A response can carry one JSON message or an unbounded sequence of SSE
// events. Limit decoded bytes per message. Buffer only the current line of
// an event so heartbeats, backpressure and cancellation reach both peers.
function guardResponse(response: Response, mask: ReturnType<typeof requestMask>): Response {
  if (!response.body && !mask) return response
  const events = /^text\/event-stream(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")
  if (
    !events &&
    response.body &&
    Number(response.headers.get("content-length")) > MAX_MCP_MESSAGE_BYTES
  ) {
    void response.body.cancel().catch(() => undefined)
    throw messageTooLarge()
  }
  const headers = new Headers()
  response.headers.forEach((value, key) => headers.append(key, mask?.hideText(value) ?? value))
  if (mask) headers.delete("content-length")
  const reader = response.body?.getReader()
  const fragments: Uint8Array[] = []
  let messageBytes = 0
  let previousCR = false
  const body =
    reader &&
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        const append = (data: Uint8Array) => {
          messageBytes += data.byteLength
          if (messageBytes > MAX_MCP_MESSAGE_BYTES) throw messageTooLarge()
          if (data.length) fragments.push(data)
        }
        const flush = () => {
          if (!fragments.length) return
          const bytes = Buffer.concat(fragments)
          fragments.length = 0
          if (!mask) return controller.enqueue(bytes)
          const line = bytes.toString("utf8")
          const prefix = events ? (/^data: ?/.exec(line)?.[0] ?? "") : ""
          controller.enqueue(Buffer.from(prefix + mask.hideText(line.slice(prefix.length))))
        }
        try {
          for (;;) {
            const { done, value } = await reader.read()
            if (done) {
              flush()
              controller.close()
              return
            }
            if (!events) {
              append(value)
              continue
            }
            let start = 0
            for (let i = 0; i < value.length; i++) {
              const byte = value[i]
              const continuation = previousCR && byte === 10
              previousCR = byte === 13
              if (byte !== 10 && byte !== 13) continue
              append(value.subarray(start, i))
              if (!continuation) {
                if (!fragments.length) messageBytes = 0
                else if (++messageBytes > MAX_MCP_MESSAGE_BYTES) throw messageTooLarge()
              }
              flush()
              controller.enqueue(value.subarray(i, i + 1))
              start = i + 1
            }
            append(value.subarray(start))
            if (start > 0) return
          }
        } catch (error) {
          controller.error(mask ? mask.hideError(error) : error)
          await reader.cancel().catch(() => undefined)
        }
      },
      cancel: (reason) => reader.cancel(reason),
    })
  const guarded = new Response(body, {
    headers,
    status: response.status,
    statusText: mask?.hideText(response.statusText) ?? response.statusText,
  })
  return Object.defineProperties(guarded, {
    url: { value: mask?.hideText(response.url) ?? response.url },
    redirected: { value: response.redirected },
    type: { value: response.type },
  })
}

/**
 * Build one fetch seam for every transport, discovery, registration, refresh,
 * and token request. The socket's actual DNS lookup is guarded by the Undici
 * dispatcher, avoiding a validate-then-resolve rebinding window.
 */
export function createEgressGuard({
  allowPrivateNetwork = false,
  trustedOrigin,
  fetchImpl = process.versions.bun ? undefined : globalThis.fetch,
  lookup = nodeDns.lookup,
  AgentCtor,
}: EgressGuardOptions = {}): EgressGuard {
  const policy = readProxyPolicy()
  const resolvePublic = guardedLookup(isPrivateOrReservedHost, lookup)
  const resolveTrusted = guardedLookup(isMetadataAddress, lookup)
  let direct: Dispatcher | undefined
  let trusted: Dispatcher | undefined
  let proxied: Dispatcher | undefined
  let initializing: Promise<typeof fetch> | undefined
  let closing: Promise<void> | undefined
  let closed = false
  const initialize = async (): Promise<typeof fetch> => {
    if (!fetchImpl || policy || (!allowPrivateNetwork && !AgentCtor)) {
      // Keep the literal npm entry for packaging and Bun's dispatcher-aware
      // fetch. Bun's built-in undici shim cannot enforce this socket guard.
      const undici = await import("undici/index.js")
      if (closed) throw new Error("MCP egress guard is closed")
      fetchImpl ??= createUndiciFetch(undici)
      AgentCtor ??= undici.Agent
      if (policy) proxied = createProxiedDispatcher(undici, policy)
    }
    if (!allowPrivateNetwork) {
      if (typeof AgentCtor !== "function") throw new Error("MCP egress dispatcher is unavailable")
      direct = new AgentCtor({ connect: { lookup: resolvePublic } })
      // A pool of its own, because the lookup only sees the name and not which
      // origin it is for.
      if (trustedOrigin !== undefined) {
        trusted = new AgentCtor({ connect: { lookup: resolveTrusted } })
      }
    }
    // The branch above supplies Bun's fetch; Node keeps its captured fetch.
    return fetchImpl!
  }
  return {
    fetch: (input, init = {}) => {
      const request = typeof Request !== "undefined" && input instanceof Request ? input : undefined
      const url = validateRemoteUrl(request?.url ?? input, allowPrivateNetwork, trustedOrigin)
      const isTrusted = trustedOrigin !== undefined && url.origin === trustedOrigin
      // URL is mutable: never pass it across the lazy-loading boundary after
      // validation. Request.url is immutable and its body must be preserved.
      const target = input instanceof URL ? url.href : input
      if (closed) return Promise.reject(new Error("MCP egress guard is closed"))
      const signal = init.signal === undefined ? request?.signal : init.signal
      if (signal?.aborted) return Promise.reject(signal.reason)
      const headers = new Headers(init.headers ?? request?.headers)
      const mask = requestMask(url, headers)
      const options = {
        ...init,
        headers,
        redirect: "error" as const,
      }
      initializing ??= initialize()
      return initializing.then(async (activeFetch) => {
        if (closed) throw new Error("MCP egress guard is closed")
        signal?.throwIfAborted()
        const dispatcher =
          policy && !policy.bypasses(url) ? proxied : isTrusted && trusted ? trusted : direct
        if (dispatcher && dispatcher === proxied && !allowPrivateNetwork) {
          await new Promise<void>((resolve, reject) =>
            (isTrusted ? resolveTrusted : resolvePublic)(
              url.hostname.replace(/^\[|\]$/g, ""),
              { all: true },
              (error) => (error ? reject(error) : resolve())
            )
          )
          signal?.throwIfAborted()
        }
        try {
          const response = await activeFetch(target, {
            ...options,
            ...(dispatcher ? { dispatcher } : {}),
          })
          return guardResponse(response, mask)
        } catch (error) {
          throw mask ? mask.hideError(error) : error
        }
      })
    },
    close: () => {
      closed = true
      closing ??= (async () => {
        // A failed import owns no pool; cleanup must not mask its fetch error.
        await initializing?.catch(() => undefined)
        await Promise.all([direct?.close?.(), trusted?.close?.(), proxied?.close?.()])
      })()
      return closing
    },
  }
}
