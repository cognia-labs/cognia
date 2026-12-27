/** CLI adapter for the promoted web_search / web_fetch executor. */
import { WEB_READER_IDS } from "@cognia/agent-config-types"
import { setWebSearchRuntimeAdapters } from "@cognia/web-search/runtime-adapters"

import type { WebToolRunDeps } from "@/lib/web/agent-tools"
import { buildUtilityLlmClient } from "@/lib/ai/generation/utility-client"
import { configuredSearchProviders } from "@/lib/chat/web-access"
import { searchWithSettings } from "@/lib/search/configured-search-core"
import { getFetchCache } from "@/lib/web/fetch-cache"
import {
  readerPolicyFromSettings,
  resolveVendorReaderCredential,
} from "@/lib/web/reader/reader-settings"
import { registerHeadlessPublicFetch } from "@/lib/router-fusion/gate/headless-public-fetch"
import { buildFetchExtractor } from "@/lib/web/web-tools-core"

import { createGuardedWebFetch } from "./guarded-web-fetch"
import type { ResolvedConfig } from "./schema"
import { toBuildContext } from "./to-build-context"

let guardedPublicSearchFetch: typeof fetch | null = null
let guardedPrivateSearchFetch: typeof fetch | null = null

function getCliPublicFetch(): typeof fetch {
  guardedPublicSearchFetch ??= createGuardedWebFetch({ allowPrivateHosts: false })
  return guardedPublicSearchFetch
}

function getCliPrivateFetch(): typeof fetch {
  guardedPrivateSearchFetch ??= createGuardedWebFetch({ allowPrivateHosts: true })
  return guardedPrivateSearchFetch
}

function getCliSearchFetch(): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit & { blockPrivateHosts?: boolean }) => {
    // Fail-closed by default: every search provider and vendor reader dials
    // through the DNS-rebinding private-host guard unless the adapter
    // explicitly passes `blockPrivateHosts: false` (e.g., SearXNG with
    // `allowPrivateEndpoint: true`). Strip the non-standard flag before
    // forwarding to undici.
    const allowPrivate = init?.blockPrivateHosts === false
    let cleanInit: RequestInit | undefined = init
    if (init && "blockPrivateHosts" in init) {
      const { blockPrivateHosts: _ignored, ...rest } = init
      cleanInit = rest
    }
    if (allowPrivate) {
      return getCliPrivateFetch()(input, cleanInit)
    }
    return getCliPublicFetch()(input, cleanInit)
  }) as typeof fetch
}

// Register the stateless, credential-free DNS-rebinding guard eagerly on CLI
// module load so headless `hostWebEvidence()` is always protected regardless
// of session lifecycle and never leaks per-session credentials.
registerHeadlessPublicFetch((input, init) => getCliPublicFetch()(input, init))

/** Resolve host policy entirely from the CLI's files/env, without renderer state. */
export function buildCliWebToolDeps(config: ResolvedConfig): WebToolRunDeps {
  // Install the CLI's DNS-rebinding-safe fetch into `@cognia/web-search` so
  // provider calls (and SearXNG with `blockPrivateHosts: true`) never bypass
  // the connection-time private-address guard.
  setWebSearchRuntimeAdapters({ proxyFetch: getCliSearchFetch() })

  // ResolvedConfig exposes the CLI home (profile identity), not a session id.
  const scope = config.cliHome ? `cli:${config.cliHome}` : "cli"
  const { appSettings: settings, session } = toBuildContext({ sessionId: scope, config })
  const client = buildUtilityLlmClient({
    session,
    appSettings: settings,
    featureId: "web_fetch_extract",
  })

  const allowPrivateHosts = settings?.webTools?.allowPrivateHosts === true

  return {
    enabled: config.webTools !== false,
    // Connection-time DNS guard: reuse the memoized guarded undici pool so
    // repeated calls do not leak connection pools or drop HTTP keep-alive.
    fetchImpl: allowPrivateHosts ? getCliPrivateFetch() : getCliPublicFetch(),
    allowPrivateHosts,
    readerPolicy: readerPolicyFromSettings(settings),
    credentialFor: (id, opts) => resolveVendorReaderCredential(settings, id, opts),
    sourceVerification: settings?.sourceVerificationSettings,
    cache: getFetchCache(),
    scope,
    activeScope: () => scope,
    hostReachable: Object.fromEntries(WEB_READER_IDS.map((id) => [id, true])),
    transportCancels: true,
    transportManualRedirects: true,
    ...(client ? { summarize: buildFetchExtractor(client) } : {}),
    // Defaults remain in the snapshot, below explicit caller options (R05).
    ...(configuredSearchProviders(settings?.searchProviders, settings?.defaultSearchProvider)
      .length > 0
      ? {
          searchExecutor: ((query, options) =>
            searchWithSettings(query, {
              settings: settings ?? undefined,
              options,
              signal: options.signal,
              scope,
              activeScope: () => scope,
              useCache: settings?.searchCacheEnabled !== false,
            })) satisfies NonNullable<WebToolRunDeps["searchExecutor"]>,
        }
      : {}),
  }
}
