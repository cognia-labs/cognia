"use client"

/**
 * Settings → Pet → Windows (ADR-0273 §13): the pet figure's window. Desktop
 * only: the figure is a native always-on-top window, so other profiles say
 * where it lives instead of offering switches that do nothing.
 */

import { useTranslations } from "next-intl"
import { MonitorIcon } from "lucide-react"

import { CapabilityGate } from "@/components/platform/capability-gate"
import { SettingsBlock, SettingsStack } from "@/components/settings/common/settings-block"
import { FieldDescription } from "@/components/ui/field"
import { PetDesktopControls } from "@/components/pet/settings/pet-desktop-controls"
import { usePetSettingsView } from "@/lib/pet/settings"
import { updatePetSettings } from "@/lib/pet/settings-sync"
import { DEFAULT_PET_SETTINGS, type PetSettings } from "@cognia/plugin-contract/types/pet/index"

export function PetWindowsPane() {
  const t = useTranslations("settings.pet.windows")
  const pet: PetSettings = usePetSettingsView((s) => s?.petSettings) ?? DEFAULT_PET_SETTINGS
  const patch = (next: Partial<PetSettings>) =>
    void updatePetSettings((latest) => ({ ...latest, ...next }))

  return (
    <div data-testid="pet-windows-pane">
      <SettingsStack>
        <SettingsBlock
          settingId="pet-figure"
          icon={<MonitorIcon />}
          title={t("figure.title")}
          description={t("figure.description")}
        >
          <CapabilityGate
            profiles={["desktop"]}
            fallback={<FieldDescription>{t("figure.desktopOnly")}</FieldDescription>}
          >
            <PetDesktopControls pet={pet} patch={patch} />
          </CapabilityGate>
        </SettingsBlock>
      </SettingsStack>
    </div>
  )
}
