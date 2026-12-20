"use client"

import { useTranslations } from "next-intl"

import { SubPageShell } from "@/components/mobile/me/sub-page-shell"
import { UpdatesSection } from "@/components/settings/sections/updates-section"

export default function MobileUpdatesPage() {
  const t = useTranslations("mobile.me")
  return (
    <SubPageShell
      settingsPanel
      title={t("updatesRow")}
      backAria={t("aboutBackAria")}
      testid="mobile-updates-page"
    >
      <UpdatesSection />
    </SubPageShell>
  )
}
