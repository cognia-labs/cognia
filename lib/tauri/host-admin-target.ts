/**
 * The explicit execution context for a `host-admin` command (ADR-0082, R0).
 *
 * The desktop's routing transport refuses a host-admin command while a remote
 * Host is selected (`transport-routing.ts`): it cannot tell whether the caller
 * meant this machine or the selected one, and guessing would administer the
 * wrong Host. Every host-admin caller therefore names its target here:
 *
 * - `"self"`: the Host this app is, or is paired to. On the desktop that is its
 *   own Tauri IPC, whichever remote Host is selected (this desktop's paired
 *   devices, its own pairing invitations). Off the desktop it is the app
 *   transport, which only ever reaches the one Host the device is paired with.
 * - `"execution"`: the Host the app's work runs on. On the desktop that is the
 *   selected remote Host when one is active (the agent's tool calls run and
 *   check trust there), else this machine; off the desktop, the paired Host.
 *
 * The target is resolved once, when the call starts, so a Host switch while it
 * is in flight cannot split one operation across two Hosts. The Host itself
 * still checks `host.admin`; a device without it gets the Host's refusal.
 */
import { isTauri } from "@/lib/platform/detect"

import { localTransport, transport } from "./transport-instance"
import { getActiveRemoteTransport } from "./transport-routing"
import type { Transport, TransportCallOptions } from "./transport-types"

export type HostAdminTarget = "self" | "execution"

/** The transport a host-admin command for `target` goes over, right now. */
export function hostAdminTransport(target: HostAdminTarget): Transport {
  if (!isTauri()) return transport
  if (target === "execution") return getActiveRemoteTransport() ?? localTransport
  return localTransport
}

/** Call a host-admin command on the Host `target` names. */
export function callHostAdmin<T = unknown>(
  target: HostAdminTarget,
  name: string,
  args?: Record<string, unknown>,
  options?: TransportCallOptions
): Promise<T> {
  return hostAdminTransport(target).call<T>(name, args, options)
}
