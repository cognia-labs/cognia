"use client"

import { useTranslations } from "next-intl"

import { SubPageShell } from "@/components/mobile/me/sub-page-shell"
import { OrganizationPeopleSection } from "@/components/organization/organization-people-section"

export default function MobileOrganizationPeoplePage() {
  const t = useTranslations("mobile.me")
  return (
    <SubPageShell
      settingsPanel
      title={t("organizationPeopleRow")}
      backAria={t("appearanceBackAria")}
      width="wide"
      testid="mobile-organization-people-page"
    >
      <OrganizationPeopleSection />
    </SubPageShell>
  )
}
