// Which Settings → Pet this device shows (ADR-0273 §12–13).
//
// The pet runs only in the desktop app's main window. Everywhere else the
// section either shows a paired desktop's pet through the remote page or says
// what would make one reachable:
//
//   local        the desktop app's main window, configuring its own pet.
//   remote       a companion whose host answers `pet_get`, or a desktop driving
//                such a host: the figure and do not disturb, read live from
//                the host and written back through `pet_dnd_set`.
//   unavailable  nothing here reaches a pet, and the reason names the remedy.
//
// Pure: the caller supplies the facts (`hooks/pet/use-pet-settings-mode.ts`).

import type { PetAvailability } from "@/lib/pet/access/availability"
import { hostAdvertisesOperation, type RuntimeSnapshot } from "@/lib/runtime/operation-availability"

/** The host feature a paired desktop advertises when it answers the remote page. */
export const PET_REMOTE_FEATURE = "pet.remote"

/** The operation a host must list before a companion offers the remote page. */
export const PET_REMOTE_READ_OPERATION = "pet_get"

export type PetSettingsUnavailableReason =
  /** No desktop is paired with this device. Remedy: `/pair`. */
  | "unpaired"
  /** Paired, but the host does not answer the remote page (an older or a
   *  headless host). Remedy: update or open the desktop app. */
  | "host-without-feature"
  /** Paired, and the host's feature manifest has not arrived yet. */
  | "host-pending"
  /** A secondary desktop window; the section belongs to the main window. */
  | "secondary-window"

export type PetSettingsMode =
  | { mode: "local" }
  | { mode: "remote" }
  | { mode: "unavailable"; reason: PetSettingsUnavailableReason }

export interface PetSettingsModeInput {
  /** `resolvePetAvailability` for this window, asked with `enabled: true`. */
  localAvailability: PetAvailability
  /** This desktop is driving another host, whose pet the section shows. */
  remoteHostActive: boolean
  /** That driven host lists `pet.remote` with `pet_get`. */
  activeRemoteHostSupportsPet: boolean
  snapshot: RuntimeSnapshot
}

export function resolvePetSettingsMode(input: PetSettingsModeInput): PetSettingsMode {
  if (!input.remoteHostActive && input.localAvailability.available) return { mode: "local" }
  if (
    (input.remoteHostActive && input.activeRemoteHostSupportsPet) ||
    (input.snapshot.target?.kind === "companion" &&
      hostAdvertisesOperation(input.snapshot, PET_REMOTE_READ_OPERATION))
  ) {
    return { mode: "remote" }
  }
  if (input.snapshot.target?.kind === "companion") {
    return {
      mode: "unavailable",
      reason: input.snapshot.host ? "host-without-feature" : "host-pending",
    }
  }
  // A desktop driving a host without the feature: the local pet is not what
  // the section would configure, and the host is what needs updating.
  if (input.remoteHostActive) return { mode: "unavailable", reason: "host-without-feature" }
  if (!input.localAvailability.available && input.localAvailability.reason === "secondary-window") {
    return { mode: "unavailable", reason: "secondary-window" }
  }
  return { mode: "unavailable", reason: "unpaired" }
}
