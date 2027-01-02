import { relayHealthUrl as rootHealthUrl } from "@cognia/status-contract/relay-health"

export * from "@cognia/status-contract/relay-health"

export function relayHealthUrl(signalingUrl: string): string | null {
  const root = rootHealthUrl(signalingUrl)
  return root ? new URL("/signaling/healthz", root).href : null
}
