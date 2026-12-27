export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

/**
 * Stateless, credential-free public-only fetch installed by headless Node hosts
 * (such as the CLI's DNS-rebinding-safe `createGuardedWebFetch({ allowPrivateHosts: false })`)
 * so `hostWebEvidence()` never depends on per-session state or bare `fetch`.
 */
let headlessPublicFetch: FetchLike | null = null

export function registerHeadlessPublicFetch(transport: FetchLike | null): void {
  headlessPublicFetch = transport
}

export function getHeadlessPublicFetch(): FetchLike | null {
  return headlessPublicFetch
}
