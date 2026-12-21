// ADR-0028 — Canvas code-execution sandbox toggle.
//
// `AppSettings.canvasCodeSandboxEnabled` is read by
// `hooks/canvas/use-code-execution.ts` to decide whether Canvas-executed code
// (Python especially) runs through the OS sandbox or as a bare host
// subprocess. It defaults to TRUE (confined out of the box) and is independent
// of `sandboxDefaultEnabled` (which gates chat Bash/Edit/Write). This card is
// the deliberate opt-out for trusted machines / platforms without a backend.

"use client"

import { useTranslations } from "next-intl"

import { SandboxToggleCard } from "./sandbox-toggle-card"

export function CanvasCodeSandboxCard() {
  const t = useTranslations("settings.sandbox.canvasSandbox")

  return (
    <SandboxToggleCard
      settingKey="canvasCodeSandboxEnabled"
      defaultEnabled={true}
      title={t("title")}
      description={t("description")}
      label={t("label")}
      note={t("note")}
      switchTestId="canvas-code-sandbox-switch"
    />
  )
}
