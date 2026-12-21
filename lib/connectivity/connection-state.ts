/**
 * Pure connection-state folding across WebSocket, WAN relay/DataChannel tiers,
 * and the companion runtime handshake.
 *
 * Shared by headless/lib RPC clients (`lib/automation/managed-desktop-client.ts`)
 * and React UI hooks (`hooks/companion/use-connection-state.ts`) without pulling
 * React hooks into the headless runtime graph.
 */

import type { RuntimeConnectionState } from "@/lib/runtime/operation-availability"
import type { ConnectionState, TransportTier } from "@/lib/tauri/transport-companion"

/** Tiers that carry RPCs and events without the WebSocket plane (ADR-0021, ADR-0170). */
const WAN_TIERS: ReadonlySet<TransportTier> = new Set(["relay", "rtc-direct", "rtc-relay"])

/**
 * The state to show for a raw `ConnectionState`, the transport's tier, and
 * (when bound to a companion target) the runtime snapshot's Host handshake
 * state.
 *
 * `ConnectionState` describes the WebSocket events plane only. A phone that
 * cannot pin the Host's certificate never opens that socket and reaches the
 * Host over the relay or a DataChannel instead, so the raw state reads
 * `offline` on a link that is carrying every command. An open WAN tier stands
 * in for that socket — *except* while the companion runtime snapshot reports
 * that the Host RPC handshake (`host_feature_manifest` + critical sync) is
 * still connecting or offline: an open signaling relay room whose desktop peer
 * is not answering RPCs must read `reconnecting` / `offline` rather than
 * claiming "Live" alongside the "Reconnecting to Host" banner. A revoked
 * device (`unauthenticated`) always stays what it is.
 */
export function effectiveConnectionState(
  state: ConnectionState,
  tier: TransportTier | null,
  runtimeConnectionState?: RuntimeConnectionState | null
): ConnectionState {
  if (state === "unauthenticated") return "unauthenticated"
  const transportState: ConnectionState =
    (state === "offline" || state === "reconnecting") && tier !== null && WAN_TIERS.has(tier)
      ? "connected"
      : state
  if (transportState === "connected") {
    if (runtimeConnectionState === "connecting") return "reconnecting"
    if (runtimeConnectionState === "offline") return "offline"
  }
  return transportState
}
