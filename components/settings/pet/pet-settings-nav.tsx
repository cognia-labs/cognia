"use client"

/**
 * Settings → Pet secondary nav. Binds the shared `SettingsPanelNav` to the
 * section's panes (`lib/pet/settings-panes.ts`), as `terminal-nav.tsx` does
 * for Terminal.
 */

import { useTranslations } from "next-intl"
import {
  BrushIcon,
  InboxIcon,
  MessageCircleHeartIcon,
  MonitorIcon,
  MoonIcon,
  PawPrintIcon,
} from "lucide-react"

import {
  SettingsPanelNav,
  type SettingsNavGroup,
} from "@/components/settings/common/settings-panel-nav"
import type { PetSettingsPane } from "@/lib/pet/settings-panes"

export const PET_SETTINGS_NAV_GROUPS: readonly SettingsNavGroup<PetSettingsPane, "pet">[] = [
  {
    id: "pet",
    items: [
      { id: "pet", icon: PawPrintIcon },
      { id: "appearance", icon: BrushIcon },
      { id: "windows", icon: MonitorIcon },
      { id: "pushes", icon: MessageCircleHeartIcon },
      { id: "deliveries", icon: InboxIcon },
      { id: "dnd", icon: MoonIcon },
    ],
  },
]

export interface PetSettingsNavProps {
  activeId: PetSettingsPane
  onSelect: (id: PetSettingsPane) => void
  idPrefix: string
}

export function PetSettingsNav({ activeId, onSelect, idPrefix }: PetSettingsNavProps) {
  const t = useTranslations("settings.pet.nav")
  return (
    <SettingsPanelNav<PetSettingsPane, "pet">
      groups={PET_SETTINGS_NAV_GROUPS}
      activeId={activeId}
      onSelect={onSelect}
      idPrefix={idPrefix}
      labels={{
        title: t("title"),
        group: (groupId) => t(`groups.${groupId}`),
        item: (id) => ({
          label: t(`items.${id}.label`),
          description: t(`items.${id}.description`),
        }),
      }}
    />
  )
}
