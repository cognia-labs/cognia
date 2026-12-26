/**
 * Which process runs a proxied tool call.
 *
 * The sidecar hands a tool it cannot run back over the event stream, and more
 * than one process hears the frame: the Host's own runtime hears every turn's
 * frames, a paired device's included, because it keeps the transcript of them.
 * Exactly one of them may run the call. Running it twice repeats its effect, and
 * the Host refuses an answer from anyone but the caller it is waiting for.
 *
 *   - `runsOnHost`: the tool belongs to a plugin installed on the Host. The Host
 *     put the mark there when it admitted the turn
 *     (`lib/plugin/agent-catalog/admit-host-tools.ts`), so only the Host runs it.
 *   - otherwise a call with a `remoteExecutionContext` belongs to the device the
 *     context names, which built the turn's tool list from what it can run.
 *   - a call without a context belongs to the process that owns the sidecar.
 */

import { detectHostProfile, type HostProfile } from "@/lib/platform/capabilities"
import { isRemoteHostActive } from "@/lib/tauri/transport-routing"

import type { RemoteExecutionContext } from "./remote-execution"

/**
 * The id the server Host's own runtime sends its turns under
 * (`SERVICE_DEVICE_ID` in `crates/cognia-companion-security/src/jwt.rs`).
 */
export const HOST_RUNTIME_DEVICE_ID = "brain-local"

export interface ProxiedToolCall {
  remoteExecutionContext?: Pick<RemoteExecutionContext, "originDeviceId">
  runsOnHost?: boolean
}

export interface ToolCallOwnerDeps {
  profile?: HostProfile
  /** The frame came from another Host this process is driving (ADR-0082). */
  fromRemoteHost?: boolean
}

/** Whether this process is the one that runs `call`. */
export function ownsProxiedToolCall(call: ProxiedToolCall, deps: ToolCallOwnerDeps = {}): boolean {
  const profile = deps.profile ?? detectHostProfile()
  const fromRemoteHost = deps.fromRemoteHost ?? isRemoteHostActive()
  const isHost = !fromRemoteHost && (profile === "desktop" || profile === "headless")
  if (call.runsOnHost) return isHost
  const origin = call.remoteExecutionContext?.originDeviceId
  // Without a context it is a turn of the Host's own, which its clients see too.
  if (origin === undefined)
    return !fromRemoteHost && profile !== "mobile-companion" && profile !== "cloud-companion"
  if (!isHost) return true
  return profile === "headless" && origin === HOST_RUNTIME_DEVICE_ID
}
