"use client"

import { useTranslations } from "next-intl"

import { SubPageShell } from "@/components/mobile/me/sub-page-shell"
import { OrganizationWorkspacesSection } from "@/components/organization/organization-workspaces-section"

export default function MobileOrganizationWorkspacesPage() {
  const t = useTranslations("mobile.me")
  return (
    <SubPageShell
      settingsPanel
      title={t("organizationWorkspacesRow")}
      backAria={t("appearanceBackAria")}
      width="wide"
      testid="mobile-organization-workspaces-page"
    >
      <OrganizationWorkspacesSection />
    </SubPageShell>
  )
}
