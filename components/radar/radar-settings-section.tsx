"use client"

// Settings → Attention Radar: the radar module's own section
// (`./module.ui.ts`). The report and the capture sources it reads used to live
// in the pet console (its Extensions and Insights tabs); ADR-0273 deleted that
// console, so the radar contributes a section of its own instead of riding on
// the pet, and holds the capture settings beside the report they feed.

import { useTranslations } from "next-intl"

import { CaptureSettingsPanel } from "@/components/capture/capture-settings-panel"
import { RadarPanel } from "./radar-panel"

export default function RadarSettingsSection() {
  const t = useTranslations("radar.captureSources")
  return (
    <div
      data-testid="radar-settings-section"
      className="mx-auto flex w-full max-w-3xl flex-col gap-6"
    >
      <RadarPanel />
      <section
        aria-labelledby="radar-capture-sources-heading"
        data-testid="radar-capture-sources"
        className="flex flex-col gap-4"
      >
        <div className="flex flex-col gap-1">
          <h2 id="radar-capture-sources-heading" className="text-base font-semibold">
            {t("title")}
          </h2>
          <p className="text-sm text-pretty text-muted-foreground">{t("description")}</p>
        </div>
        <CaptureSettingsPanel />
      </section>
    </div>
  )
}
