// The live facts behind `resolvePetSettingsMode`: this window's platform and
// role, the runtime snapshot (what a paired host advertises) and the
// remote-host store (what a host this desktop drives advertises). Re-resolves
// whenever any of them changes, so pairing or a host's manifest arriving flips
// Settings → Pet without a reload.

"use client"

import { useMemo } from "react"
import { usePlatform } from "@/hooks/use-platform"
import { useRuntimeSnapshot } from "@/hooks/use-runtime-snapshot"
import { resolvePetAvailability } from "@/lib/pet/access/availability"
import {
  PET_REMOTE_FEATURE,
  PET_REMOTE_READ_OPERATION,
  resolvePetSettingsMode,
  type PetSettingsMode,
} from "@/lib/pet/settings-mode"
import { getWindowRole } from "@/lib/platform/window-role"
import {
  useActiveHostSupportsFeature,
  useRemoteHostStore,
} from "@/stores/remote-host/remote-host-store"

export function usePetSettingsMode(): PetSettingsMode {
  const platform = usePlatform()
  const snapshot = useRuntimeSnapshot()
  const activeRemoteHostSupportsPet = useActiveHostSupportsFeature(
    PET_REMOTE_FEATURE,
    PET_REMOTE_READ_OPERATION
  )
  // Subscribed rather than read from the routing transport: activating a host
  // sets this id and installs its transport in the same store action, and a
  // render-time read of the transport would not re-render on that change.
  const remoteHostActive = useRemoteHostStore((state) => state.activeHostId !== null)
  return useMemo(
    () =>
      resolvePetSettingsMode({
        // The structural question only: whether the user has the pet switched
        // off is not asked, since the section is where it is switched back on.
        localAvailability: resolvePetAvailability({
          enabled: true,
          role: getWindowRole(),
          platform,
        }),
        remoteHostActive,
        activeRemoteHostSupportsPet,
        snapshot,
      }),
    [platform, snapshot, activeRemoteHostSupportsPet, remoteHostActive]
  )
}
