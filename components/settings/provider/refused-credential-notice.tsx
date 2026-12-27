"use client"

import { KeyRound } from "lucide-react"
import { useTranslations } from "next-intl"

import { SettingsAlert } from "@/components/settings/common/settings-section"
import { useRefusedCredentials } from "@/hooks/ai/use-refused-credentials"

/** Says that the provider no longer takes its key or sign-in, and what that means for routing. */
export function RefusedCredentialNotice({ providerId }: { providerId: string }) {
  const t = useTranslations("providers.refusedCredential")
  const isRefused = useRefusedCredentials()
  if (!isRefused(providerId)) return null
  return (
    <SettingsAlert variant="destructive" icon={<KeyRound className="h-4 w-4" />} title={t("title")}>
      {t("body")}
    </SettingsAlert>
  )
}
