"use client"

/**
 * Settings → Pet → Do not disturb (ADR-0273 §9, §13): the main window's own
 * pet, read live from `petState` and written through `lib/pet/set-dnd.ts`,
 * the one writer every other switch (the figure's menu, the tray, `/pet dnd`,
 * the shortcut, a paired phone) shares.
 */

import { useLiveQuery } from "dexie-react-hooks"
import { useTranslations } from "next-intl"
import { MoonIcon } from "lucide-react"

import { SettingsBlock, SettingsStack } from "@/components/settings/common/settings-block"
import { PetDndControls, type PetDndWriteOutcome } from "@/components/pet/settings/pet-dnd-controls"
import { getPetState } from "@/lib/db/pet"
import { endPetDnd, startPetDnd, type PetDndResult } from "@/lib/pet/set-dnd"

function toOutcome(result: PetDndResult): PetDndWriteOutcome {
  return result.ok ? { ok: true, until: result.dndUntil } : { ok: false, reason: "failed" }
}

export function PetDndPane() {
  const t = useTranslations("settings.pet.dndPane")
  const state = useLiveQuery(() => getPetState(), [])

  return (
    <div data-testid="pet-dnd-pane">
      <SettingsStack>
        <SettingsBlock
          settingId="pet-dnd"
          icon={<MoonIcon />}
          title={t("title")}
          description={t("description")}
        >
          <PetDndControls
            until={state?.dndUntil ?? null}
            disabled={state === undefined}
            onStart={async (durationMs) => toOutcome(await startPetDnd(durationMs))}
            onEnd={async () => toOutcome(await endPetDnd())}
          />
        </SettingsBlock>
      </SettingsStack>
    </div>
  )
}
