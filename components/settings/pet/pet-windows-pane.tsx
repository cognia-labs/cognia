"use client"

/**
 * Settings → Pet → Windows (ADR-0273 §13): the pet figure's window (full
 * screen and click-through among it) and the pet card's (its pin and its
 * shortcut). Desktop only: both are native windows, so other profiles say
 * where they live instead of offering switches that do nothing.
 */

import { useTranslations } from "next-intl"
import { MessageSquareIcon, MonitorIcon } from "lucide-react"

import { CapabilityGate } from "@/components/platform/capability-gate"
import { SettingsBlock, SettingsStack } from "@/components/settings/common/settings-block"
import { FieldDescription } from "@/components/ui/field"
import { PetCardControls } from "@/components/pet/settings/pet-card-controls"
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
        <SettingsBlock
          settingId="pet-card"
          icon={<MessageSquareIcon />}
          title={t("card.title")}
          description={t("card.description")}
        >
          <CapabilityGate
            profiles={["desktop"]}
            fallback={<FieldDescription>{t("card.desktopOnly")}</FieldDescription>}
          >
            <PetCardControls pet={pet} />
          </CapabilityGate>
        </SettingsBlock>
      </SettingsStack>
    </div>
  )
}
