// The paired device's typed client for the remote pet page (ADR-0273 §12).

import type { Transport } from "@/lib/tauri/transport-types"
import { PET_REMOTE_COMMANDS } from "./commands"
import { isPetRemoteSnapshot, type PetDndSetResult, type PetRemoteSnapshot } from "./types"

export class PetRemoteSnapshotError extends Error {
  constructor() {
    super("host answered pet_get with something that is not a pet snapshot")
    this.name = "PetRemoteSnapshotError"
  }
}

export interface PetRemoteClient {
  getSnapshot(): Promise<PetRemoteSnapshot>
  /** Quiet the desktop pet for `durationMs`, or end its quiet stretch with `null`. */
  setDnd(durationMs: number | null): Promise<PetDndSetResult>
}

/**
 * Bind the calls to a transport. Callers pass the companion transport the
 * shell already routes through (`@/lib/tauri/transport-instance`); tests pass
 * a stub.
 */
export function createPetRemoteClient(transport: Transport): PetRemoteClient {
  return {
    async getSnapshot() {
      const snapshot = await transport.call<unknown>(PET_REMOTE_COMMANDS.get, {})
      if (!isPetRemoteSnapshot(snapshot)) throw new PetRemoteSnapshotError()
      return snapshot
    },
    setDnd(durationMs) {
      return transport.call<PetDndSetResult>(
        PET_REMOTE_COMMANDS.dndSet,
        durationMs === null ? { action: "end" } : { action: "start", durationMs }
      )
    },
  }
}
