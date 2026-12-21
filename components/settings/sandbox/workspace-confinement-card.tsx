// ADR-0028 "lite" — workspace confinement toggle.
//
// `AppSettings.workspaceConfinementEnabled` is read by
// `lib/claude/build-options.ts:resolveSendOptions` to decide whether the
// sidecar built-in file/bash tools are confined to the active workspace roots.
// It defaults to TRUE (confined out of the box): out-of-root mutator calls
// escalate to approval and credential paths hard-deny. This card is the
// deliberate opt-out. Independent of the heavy OS sandbox (`sandboxDefaultEnabled`)
// — when that is active it takes over and this layer steps aside.

"use client"

import { useTranslations } from "next-intl"

import { SandboxToggleCard } from "./sandbox-toggle-card"

export function WorkspaceConfinementCard() {
  const t = useTranslations("settings.sandbox.workspaceConfinement")

  return (
    <SandboxToggleCard
      settingKey="workspaceConfinementEnabled"
      defaultEnabled={true}
      title={t("title")}
      description={t("description")}
      label={t("label")}
      note={t("note")}
      switchTestId="workspace-confinement-switch"
    />
  )
}
