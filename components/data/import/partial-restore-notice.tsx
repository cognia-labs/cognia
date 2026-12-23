"use client"

import { useTranslations } from "next-intl"
import { Surface } from "@/components/surface/surface"
import type { ImportSummary as Summary } from "@/lib/data/types"
import { ImportSummary } from "./import-summary"

/** What a restore had already written when it failed, and how to finish it. */
export function PartialRestoreNotice({ summary }: { summary: Summary }) {
  const t = useTranslations("settings.data")
  return (
    <Surface className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/5 p-2 text-xs">
      <p className="text-amber-700 dark:text-amber-300">{t("partialRestoreWarning")}</p>
      <ImportSummary summary={summary} partial />
    </Surface>
  )
}
