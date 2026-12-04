/**
 * Host wiring for the A2A integration (`@cognia/agent-a2a`).
 *
 * The package owns the A2A protocol. The app supplies the streaming fetch
 * (the Tauri/companion transport, so a renderer request to an operator-run
 * agent host is neither blocked by `connect-src` nor routed around the
 * configured proxy), the PII gate, and the session store that lets a session
 * resume in another process (`lib/db/external-agent-a2a-sessions.ts`).
 */

import type { ProtocolAdapterFactory } from "@cognia/agent-contracts/adapter"
import type { AgentFetch } from "@cognia/agent-contracts/host"
import { A2aClientAdapter, type A2aSessionStore } from "@cognia/agent-a2a/client"
import { hasNoLeakingPiiDeep } from "@cognia/redact"
import { platformStreamingFetch } from "@/lib/network/platform-streaming-fetch"

const sessionRows = () => import("@/lib/db/external-agent-a2a-sessions")

/**
 * The account database's A2A sessions. Loaded on first use: every adapter
 * factory is registered at startup, and the database is not needed until an
 * A2A session is.
 */
export const accountA2aSessionStore: A2aSessionStore = {
  get: async (sessionId) => (await sessionRows()).getA2aSession(sessionId),
  put: async (record) => (await sessionRows()).putA2aSession(record),
  delete: async (sessionId) => (await sessionRows()).deleteA2aSession(sessionId),
}

/** The `a2a` adapter factory the manager registers. */
export function createA2aAdapterFactory(
  fetch: AgentFetch = platformStreamingFetch,
  sessions: A2aSessionStore = accountA2aSessionStore
): ProtocolAdapterFactory {
  return () => new A2aClientAdapter({ fetch, outboundGate: hasNoLeakingPiiDeep, sessions })
}
