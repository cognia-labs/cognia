"use client"

/**
 * `/me/join`: join an organization or workspace by pasting its invitation
 * (F41). The paste lands on `/invite`, the page a tapped invitation link opens.
 */

import { useTranslations } from "next-intl"

import { JoinInvitationForm } from "@/components/mobile/me/join-invitation-form"
import { SubPageShell } from "@/components/mobile/me/sub-page-shell"

export default function MobileJoinInvitationPage() {
  const t = useTranslations("mobile.me")
  return (
    <SubPageShell
      title={t("joinInvitationRow")}
      backAria={t("appearanceBackAria")}
      testid="mobile-join-invitation-page"
    >
      <JoinInvitationForm />
    </SubPageShell>
  )
}
