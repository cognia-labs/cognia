"use client"

import { useEffect, useRef } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { captureDatabaseScope } from "@/lib/db/schema"
import type { PetSettings } from "@cognia/plugin-contract/types/pet/index"

export type PetAppearancePatch = (next: Partial<PetSettings>) => void | Promise<unknown>
export type PetInstallResult = "installed" | "stored" | "applyFailed"

// The official pet, file pickers and skin toggles all select the same default.
let latestSelection = 0

export function usePetSkinIntent(settings: PetSettings, patch: PetAppearancePatch) {
  const t = useTranslations("settings.pet.skinStatus")
  const generation = useRef(0)
  useEffect(
    () => () => {
      generation.current++
    },
    [
      settings.skinId,
      settings.activeSpritePackId,
      settings.activeLive2dModelId,
      settings.activeMediaPackId,
    ]
  )

  function beginImport() {
    const scope = captureDatabaseScope()
    const selection = ++latestSelection
    const started = generation.current
    const current = () =>
      scope.isActive() && started === generation.current && selection === latestSelection
    return {
      scope,
      current,
      async apply(next: Partial<PetSettings>): Promise<PetInstallResult> {
        if (!current()) return "stored"
        let result: PetInstallResult
        try {
          await patch(next)
          result = "installed"
        } catch {
          result = "applyFailed"
        }
        return scope.isActive() && selection === latestSelection ? result : "stored"
      },
    }
  }

  async function select(next: Partial<PetSettings>) {
    if (
      "skinId" in next ||
      "activeSpritePackId" in next ||
      "activeLive2dModelId" in next ||
      "activeMediaPackId" in next
    ) {
      latestSelection++
    }
    try {
      await patch(next)
    } catch {
      toast.error(t("saveFailed"))
    }
  }

  return { beginImport, select }
}
