// What the pet looks like right now, resolved in the main window (ADR-0273):
// the bones seeded from the account and the skin the pet's Character binds
// (`petState.characterId` → `petCharacterBindings`), falling back to the
// global pick, then degraded to what can actually render (a Live2D model
// without its runtime, or a sprite pack that is gone, draws the SVG mascot).
// The figure window receives the result over its bridge, and the Settings
// preview draws the same thing, so the two never disagree.
//
// Main window only: it reads the account database.

"use client"

import { useMemo } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import type { AppSettings } from "@cognia/agent-config-types"
import {
  DEFAULT_PET_SETTINGS,
  type PetAssetDiagnostic,
  type PetCharacterBinding,
  type PetSkinId,
  type PetSkinSelection,
  type PetState,
} from "@cognia/plugin-contract/types/pet/index"
import { getPetBinding, getPetState } from "@/lib/db/pet"
import { resolvePetFigureLook, type PetFigureLook } from "@/lib/pet/figure/look"
import { resolveEffectiveSkinSelection } from "@/components/pet/skins/resolve-effective-skin"
import { hasPetMediaPack } from "@/lib/db/pet-media-packs"
import { toPetAssetDiagnostics } from "@/lib/pet/live2d/compatibility-diagnostics"
import { useActiveLive2dModel } from "./use-active-live2d-model"
import { useActiveSpritePack } from "./use-active-sprite-pack"

export interface PetLook {
  /** What to draw, or null before the settings name an account to seed from. */
  look: PetFigureLook | null
  /** The pet's own record; undefined while it loads. */
  state: PetState | undefined
  preferred: PetSkinSelection
  requestedSkinId: PetSkinId
  overridden: boolean
  diagnostics: PetAssetDiagnostic[]
}

export function usePetLook(settings: Readonly<AppSettings> | null | undefined): PetLook {
  const state = useLiveQuery(() => getPetState(), [])
  const characterId = state?.characterId ?? null
  const stored = useLiveQuery(
    async (): Promise<PetCharacterBinding | null> =>
      characterId ? ((await getPetBinding(characterId)) ?? null) : null,
    [characterId]
  )
  const binding = stored?.characterId === characterId ? stored : null
  const base = useMemo(() => resolvePetFigureLook(settings, binding ?? null), [settings, binding])
  const pet = settings?.petSettings ?? DEFAULT_PET_SETTINGS
  const preferred = base?.selection ?? { skinId: "svg" as const }
  const { modelId, row: activeModel, coreReady } = useActiveLive2dModel(pet, preferred)
  const { row: activeSpritePack } = useActiveSpritePack(pet, preferred)
  const mediaPackId = preferred.skinId === "media" ? preferred.packId : undefined
  const availableMedia = useLiveQuery(
    async () => (mediaPackId && (await hasPetMediaPack(mediaPackId)) ? mediaPackId : null),
    [mediaPackId]
  )
  const overridden = Boolean(binding?.skin || binding?.live2dModelId)
  const requestedSkinId = overridden ? preferred.skinId : (pet.skinId ?? "svg")
  const packId =
    preferred.skinId === "sprite-v2" && activeSpritePack?.id === preferred.packId
      ? preferred.packId
      : undefined
  const resolution = useMemo(
    () =>
      resolveEffectiveSkinSelection(
        requestedSkinId,
        {
          coreReady,
          hasActiveModel: Boolean(modelId && activeModel?.id === modelId),
          modelReady: activeModel?.compatibility?.status !== "invalid",
          hasActiveSpritePack: Boolean(packId),
        },
        { modelId, packId, mediaPackId: availableMedia === mediaPackId ? mediaPackId : undefined }
      ),
    [requestedSkinId, coreReady, modelId, activeModel, packId, availableMedia, mediaPackId]
  )
  const look = useMemo<PetFigureLook | null>(
    () => (base ? { bones: base.bones, selection: resolution.selection } : null),
    [base, resolution]
  )
  const diagnostics =
    activeModel?.compatibility && activeModel.id === modelId
      ? [...resolution.diagnostics, ...toPetAssetDiagnostics(activeModel.compatibility.diagnostics)]
      : resolution.diagnostics
  return { look, state, preferred, requestedSkinId, overridden, diagnostics }
}
