// The remote pet client over whichever companion transport is installed when a
// call is made, so a host switch reaches the next call without a remount.

import { transport } from "@/lib/tauri/transport-instance"
import { createPetRemoteClient, type PetRemoteClient } from "./client"

/** A client whose every call goes to the transport installed at that moment. */
export function livePetRemoteClient(): PetRemoteClient {
  return {
    getSnapshot: () => createPetRemoteClient(transport).getSnapshot(),
    setDnd: (durationMs) => createPetRemoteClient(transport).setDnd(durationMs),
  }
}
