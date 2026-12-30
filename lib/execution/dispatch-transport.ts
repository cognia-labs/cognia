import { detectHostProfile, type HostProfile } from "@/lib/platform/capabilities"
import { getCompanionConfigGeneration } from "@/lib/tauri/transport-companion"
import { transport } from "@/lib/tauri/transport-instance"
import { getActiveRemoteTransport } from "@/lib/tauri/transport-routing"
import type { Transport } from "@/lib/tauri/transport-types"

export interface DispatchTransport {
  /** The Host this gesture is for. */
  target: Transport
  /** Whether the work runs on another machine than this one. */
  remoteHost: boolean
  /** False once the person switched Hosts: the gesture must not reach the new one. */
  sameHost: () => boolean
}

/** Whether what this device shows lives on another machine, which alone may settle it. */
export function isHostCopy(hostProfile: HostProfile = detectHostProfile()): boolean {
  return (
    hostProfile === "mobile-companion" ||
    hostProfile === "cloud-companion" ||
    getActiveRemoteTransport() !== null
  )
}

/** Pin one person's gesture to the Host that was active when they made it. */
export function captureDispatchTransport(hostProfile: HostProfile): DispatchTransport {
  const initialTransport = transport
  const initialRemote = getActiveRemoteTransport()
  const configGeneration = getCompanionConfigGeneration()
  return {
    target: initialRemote ?? initialTransport,
    remoteHost: isHostCopy(hostProfile),
    sameHost: () =>
      transport === initialTransport &&
      getActiveRemoteTransport() === initialRemote &&
      getCompanionConfigGeneration() === configGeneration,
  }
}
