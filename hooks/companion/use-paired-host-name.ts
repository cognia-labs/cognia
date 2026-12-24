"use client"

import { useCompanionConfig } from "@/hooks/companion/use-companion-config"
import { useRemoteHostStore } from "@/stores/remote-host/remote-host-store"

/** The Host this device is paired with or drives, by the name the person knows. */
export function usePairedHostName(): string | undefined {
  const driven = useRemoteHostStore(
    (state) => state.hosts.find((host) => host.id === state.activeHostId)?.label
  )
  const { config } = useCompanionConfig()
  return driven || config?.hostName || undefined
}
