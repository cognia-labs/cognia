// The host's answer to `pet_get` (ADR-0273 §12): whether the pet is there, the
// figure as a phone draws it, do not disturb, and the pet's conversation. Built from the live settings
// the renderer already holds, the pet's one state row and the pet Agent's
// binding, through the same look resolver the figure window and the Settings
// preview use, so a phone never draws a different pet.

import type { AppSettings } from "@cognia/agent-config-types"
import {
  DEFAULT_PET_DESKTOP_OVERLAY,
  DEFAULT_PET_SETTINGS,
  type PetCharacterBinding,
  type PetState,
} from "@cognia/plugin-contract/types/pet/index"
import { getPetBinding, getPetState } from "@/lib/db/pet"
import { resolveLivePetAvailability } from "@/lib/pet/access/availability"
import { isPetDndActive } from "@/lib/pet/dnd"
import { resolvePetFigureLook } from "@/lib/pet/figure/look"
import { petSettingsView } from "@/lib/pet/settings"
import type { Platform } from "@/lib/platform/detect"
import { detectPlatform } from "@/lib/platform/detect"
import type { WindowRole } from "@/lib/platform/window-role"
import type { PetRemoteAvailability, PetRemoteSnapshot } from "./types"

export interface PetHostSnapshotDeps {
  now?: () => number
  platform?: Platform
  role?: WindowRole
  getSettings?: () => Readonly<AppSettings> | null
  getState?: () => Promise<PetState>
  getBinding?: (characterId: string) => Promise<PetCharacterBinding | undefined>
}

/** Whether the host pet is there, the way `PetMount` and the commands decide it. */
export function resolveHostPetAvailability(
  settings: Readonly<AppSettings> | null,
  deps: Pick<PetHostSnapshotDeps, "platform" | "role"> = {}
): PetRemoteAvailability {
  const platform = deps.platform ?? detectPlatform()
  if (platform === "headless") return { available: false, reason: "headless-host" }
  const enabled = (settings?.petSettings ?? DEFAULT_PET_SETTINGS).enabled
  return resolveLivePetAvailability(enabled, {
    platform,
    ...(deps.role ? { role: deps.role } : {}),
  })
}

export async function buildPetRemoteSnapshot(
  deps: PetHostSnapshotDeps = {}
): Promise<PetRemoteSnapshot> {
  const now = (deps.now ?? Date.now)()
  const platform = deps.platform ?? detectPlatform()
  if (platform === "headless") {
    return {
      availability: { available: false, reason: "headless-host" },
      figure: null,
      dndUntil: null,
      hostTime: now,
      conversationId: null,
    }
  }
  const settings = (deps.getSettings ?? petSettingsView.get)()
  const state = await (deps.getState ?? getPetState)()
  const pet = settings?.petSettings ?? DEFAULT_PET_SETTINGS
  const binding = state.characterId
    ? ((await (deps.getBinding ?? getPetBinding)(state.characterId)) ?? null)
    : null
  const look = resolvePetFigureLook(settings, binding)
  return {
    availability: resolveHostPetAvailability(settings, { ...deps, platform }),
    figure: look
      ? {
          visible: pet.enabled && (pet.desktopPet ?? DEFAULT_PET_DESKTOP_OVERLAY).enabled,
          bones: look.bones,
        }
      : null,
    dndUntil: isPetDndActive(state.dndUntil, now) ? state.dndUntil : null,
    hostTime: now,
    // What the desktop's own lists treat as the pet's (the `pet.conversation`
    // topic): only while the pet is on and has an agent.
    conversationId:
      pet.enabled && state.characterId && state.conversationId ? state.conversationId : null,
  }
}
