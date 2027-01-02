"use client"

/**
 * The phone's Appearance page: the desktop section inside the `/me` page shell.
 *
 * The section writes through `useSettingsStore`, which mirrors host-writable
 * keys to the paired desktop (`lib/settings/mirror-to-host.ts`), so a change
 * made here reaches it.
 */

import { useTranslations } from "next-intl"

import { AppearanceConfigMenu, AppearanceSection } from "@/components/settings/appearance"
import { SectionResetButton } from "@/components/settings/common/section-reset-button"
import { SubPageShell } from "@/components/mobile/me/sub-page-shell"

export default function MobileAppearancePage() {
  const t = useTranslations("mobile.me")

  return (
    <SubPageShell
      settingsPanel
      title={t("sectionAppearance")}
      backAria={t("appearanceBackAria")}
      width="wide"
      testid="mobile-appearance-page"
      headerAccessory={
        <div className="flex items-center">
          <SectionResetButton sectionId="appearance" />
          <AppearanceConfigMenu />
        </div>
      }
    >
      <AppearanceSection embeddedInMobileSubPage />
    </SubPageShell>
  )
}
