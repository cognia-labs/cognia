// The host half of the remote pet page (ADR-0273 §12): `pet_get` and
// `pet_dnd_set`, delegated from `lib/companion/desktop-write-source.ts`. The
// arms run where the account database is open, in the desktop's main window;
// a headless Node backend has no pet and refuses the write.

import { endPetDnd, startPetDnd } from "@/lib/pet/set-dnd"
import { PET_REMOTE_COMMANDS, isPetRemoteCommand } from "./commands"
import {
  buildPetRemoteSnapshot,
  resolveHostPetAvailability,
  type PetHostSnapshotDeps,
} from "./host-snapshot"
import { parsePetDndSetRequest, type PetDndSetResult, type PetRemoteSnapshot } from "./types"
import { petSettingsView } from "@/lib/pet/settings"

export interface PetHostDispatchDeps {
  snapshot?: PetHostSnapshotDeps
  startDnd?: typeof startPetDnd
  endDnd?: typeof endPetDnd
}

async function setDnd(
  payload: Record<string, unknown>,
  deps: PetHostDispatchDeps
): Promise<PetDndSetResult> {
  const request = parsePetDndSetRequest(payload)
  const snapshotDeps = deps.snapshot ?? {}
  const settings = (snapshotDeps.getSettings ?? petSettingsView.get)()
  const availability = resolveHostPetAvailability(settings, snapshotDeps)
  // Do not disturb is the pet's own state: a switched-off pet still takes it,
  // so turning the pet back on does not interrupt the person. Only a host with
  // no pet at all refuses.
  if (!availability.available && availability.reason !== "disabled") {
    return { ok: false, refusal: { code: availability.reason } }
  }
  const now = (snapshotDeps.now ?? Date.now)()
  const result =
    request.action === "start"
      ? await (deps.startDnd ?? startPetDnd)(request.durationMs, now)
      : await (deps.endDnd ?? endPetDnd)(now)
  // The parser already refused an invalid length.
  if (!result.ok) throw new Error(`pet_dnd_set: ${result.reason}`)
  return { ok: true, dndUntil: result.dndUntil }
}

export async function dispatchPetHostCommand(
  command: string,
  payload: Record<string, unknown>,
  deps: PetHostDispatchDeps = {}
): Promise<unknown> {
  if (!isPetRemoteCommand(command)) throw new Error(`unsupported pet command: ${command}`)
  switch (command) {
    case PET_REMOTE_COMMANDS.get:
      return buildPetRemoteSnapshot(deps.snapshot) satisfies Promise<PetRemoteSnapshot>
    case PET_REMOTE_COMMANDS.dndSet:
      return setDnd(payload, deps)
  }
}
