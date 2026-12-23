// Wraps the process-wide `globalThis.fetch` to:
//   1. Capture `anthropic-ratelimit-*` headers from any response on
//      `api.anthropic.com` (used by the subscription usage tracker).
//   2. Route all outbound fetches through the user's configured proxy when
//      `HTTPS_PROXY` / `HTTP_PROXY` is set in the sidecar's environment —
//      Tauri's `src-tauri/src/claude/sidecar.rs` injects these from
//      `proxy_config::env_vars()` whenever the user enables the proxy.
//
// The host installs it through `./install-fetch-interceptor.ts`, imported
// before `@anthropic-ai/claude-agent-sdk` so all SDK fetches go through the
// wrapper. Header capture remains best-effort, but proxy installation is
// deliberately fail-closed: an enabled proxy must never degrade to a direct
// first request.

import type { Dispatcher } from "undici"

import { createPolicyDispatcher, readProxyPolicy, validateProxyEndpoints } from "./proxy-policy.ts"

type Undici = typeof import("undici")

const ANTHROPIC_HOST_RE = /^https?:\/\/api\.anthropic\.com\//i

function redactedProxyEndpoint(value: string): string {
  try {
    const parsed = new URL(value)
    return `${parsed.protocol}//${parsed.host}`
  } catch {
    return "<invalid-proxy-url>"
  }
}

// Wire the configured proxy into undici's global dispatcher. The caller awaits
// this before the SDK can load or issue its first fetch.
async function installProxyDispatcher(): Promise<typeof fetch | undefined> {
  const policy = readProxyPolicy()
  if (!policy) return undefined
  validateProxyEndpoints(policy)

  let undici: Undici
  try {
    // The package entry bypasses Bun's built-in `undici` compatibility shim,
    // whose fetch follows Bun's own proxy environment handling.
    undici = await import("undici/index.js")
  } catch {
    throw new Error("PROXY_CONNECT_FAILED: undici proxy support is unavailable")
  }
  if (
    typeof undici.EnvHttpProxyAgent !== "function" ||
    typeof undici.Agent !== "function" ||
    typeof undici.setGlobalDispatcher !== "function"
  ) {
    throw new Error("PROXY_CONNECT_FAILED: undici proxy dispatcher is unavailable")
  }

  let dispatcher: Dispatcher
  try {
    dispatcher = createPolicyDispatcher(undici, policy)
    undici.setGlobalDispatcher(dispatcher)
  } catch {
    throw new Error("PROXY_INVALID_CONFIG: sidecar proxy dispatcher initialization failed")
  }
  try {
    process.stdout.write(
      JSON.stringify({
        type: "proxy_installed",
        target: redactedProxyEndpoint(policy.httpsProxy ?? policy.httpProxy ?? ""),
      }) + "\n"
    )
  } catch {
    // stdout is observability only; a closed pipe does not change routing.
  }
  // Use the transport that owns our proxy/IP/CIDR policy on Bun as well.
  if (process.versions.bun) return createUndiciFetch(undici, dispatcher)
  return undefined
}

/** Adapt native Request objects for the actual npm transport on Bun. */
export function createUndiciFetch(undici: Undici, dispatcher?: Dispatcher): typeof fetch {
  return ((input: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1]) => {
    // Bun and the npm transport have distinct Request classes. Preserve
    // streaming bodies and cancellation rather than stringifying a Request.
    let request: unknown = input
    let options = init
    if (input instanceof Request && !(input instanceof undici.Request)) {
      const normalized = new Request(input, init)
      request = new undici.Request(normalized.url, {
        method: normalized.method,
        headers: Array.from(normalized.headers.entries()),
        body: normalized.body,
        signal: normalized.signal,
        redirect: normalized.redirect,
        mode: normalized.mode,
        referrer: normalized.referrer,
        referrerPolicy: normalized.referrerPolicy,
        credentials: normalized.credentials,
        cache: normalized.cache,
        integrity: normalized.integrity,
        keepalive: normalized.keepalive,
        duplex: "half",
      } as ConstructorParameters<Undici["Request"]>[1])
      // Body streams have already been transferred into the normalized Request.
      options = undefined
    }
    const explicitDispatcher = (init as { dispatcher?: Dispatcher } | undefined)?.dispatcher
    return undici.fetch(
      request as Parameters<Undici["fetch"]>[0],
      {
        ...options,
        dispatcher: explicitDispatcher ?? dispatcher,
      } as Parameters<Undici["fetch"]>[1]
    )
  }) as unknown as typeof fetch
}

function emitUsageHeaders(headersBag: Record<string, string>): void {
  try {
    process.stdout.write(JSON.stringify({ type: "usage_headers", headers: headersBag }) + "\n")
  } catch {
    // stdout closed or full — drop the event.
  }
}

function extractRatelimitHeaders(headers: Headers | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  // `Headers.forEach` is available on both Node fetch and undici.
  if (typeof headers?.forEach === "function") {
    headers.forEach((value, key) => {
      const lower = key.toLowerCase()
      if (lower.startsWith("anthropic-ratelimit-")) {
        out[lower] = value
      }
    })
  }
  return out
}

function urlOfFetchArg(input: unknown): string {
  if (typeof input === "string") return input
  if (input && typeof input === "object") {
    const { url, href } = input as { url?: unknown; href?: unknown }
    if (typeof url === "string") return url
    if (typeof href === "string") return href
  }
  return ""
}

function withUsageHeaderCapture(original: typeof fetch): typeof fetch {
  return async function patchedFetch(this: unknown, ...args: Parameters<typeof fetch>) {
    const response = await original.apply(this, args)
    try {
      const url = urlOfFetchArg(args[0])
      if (ANTHROPIC_HOST_RE.test(url)) {
        const headers = extractRatelimitHeaders(response.headers)
        if (Object.keys(headers).length > 0) {
          emitUsageHeaders(headers)
        }
      }
    } catch {
      // never throw from the wrapper; fall through to return the response.
    }
    return response
  }
}

async function install(): Promise<void> {
  // Captured before the proxy dispatcher is installed, as the wrapper target.
  const original = globalThis.fetch
  const proxyFetch = await installProxyDispatcher()
  if (typeof original === "function")
    globalThis.fetch = withUsageHeaderCapture(proxyFetch ?? original)
}

const INSTALLED = Symbol.for("cognia.sidecar.fetch-interceptor")

/**
 * Install the proxy dispatcher and the header-capturing fetch wrapper once per
 * process. Later calls (a second host entry, a bundled copy of this module)
 * share the first installation instead of wrapping fetch twice. Rejects with a
 * `PROXY_*` error when an enabled proxy cannot be installed.
 */
export function installFetchInterceptor(): Promise<void> {
  const slot = globalThis as { [INSTALLED]?: Promise<void> }
  slot[INSTALLED] ??= install()
  return slot[INSTALLED]
}
