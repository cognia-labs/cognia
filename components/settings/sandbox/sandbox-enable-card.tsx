// ADR-0028 — app-level "enable sandbox by default" toggle.
//
// `AppSettings.sandboxDefaultEnabled` is read by
// `lib/claude/build-options.ts:resolveSendOptions` as the final fallback in
// the sandbox precedence chain (session → character → app default). It had no
// UI, so the whole sandbox layer could only be turned on per-character — this
// card exposes the global switch. Persists through the same store + saveSettings
// path the tier card uses.

"use client"

import { useTranslations } from "next-intl"

import { SandboxToggleCard } from "./sandbox-toggle-card"

export function SandboxEnableCard() {
  const t = useTranslations("settings.sandbox.enable")

  return (
    <SandboxToggleCard
      settingKey="sandboxDefaultEnabled"
      defaultEnabled={false}
      title={t("title")}
      description={t("description")}
      label={t("label")}
      note={t("note")}
      switchTestId="sandbox-default-enabled-switch"
    />
  )
}
