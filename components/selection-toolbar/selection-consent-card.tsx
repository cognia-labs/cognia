"use client"

import { useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import type {
  ExternalSelectionCandidate,
  SelectionConsentPayload,
} from "@/lib/tauri/selection-toolbar"
import { SelectionCard } from "./selection-card"
import { pluginActionDestination } from "./selection-toolbar-actions"
import type { SelectionToolbarGeometryHandles } from "./use-selection-toolbar-geometry"

export interface SelectionConsentCardProps {
  geometry: SelectionToolbarGeometryHandles
  consent: SelectionConsentPayload
  candidate: Pick<ExternalSelectionCandidate, "sourceApp" | "origin" | "truncated">
  /** Length of the text the plugin would get. */
  chars: number
  onAnswer: (allow: boolean, persist: boolean) => void
}

/**
 * Whether a plugin may read the selection: what it would get, what it does with
 * it, and how long the answer holds. The text itself is not repeated here; the
 * user is looking at it.
 */
export function SelectionConsentCard({
  geometry,
  consent,
  candidate,
  chars,
  onAnswer,
}: SelectionConsentCardProps) {
  const t = useTranslations("selectionToolbar")
  const facts = [
    t(`consent.reads.${candidate.origin}`, { chars, app: candidate.sourceApp }),
    ...(candidate.truncated ? [t("consent.truncated")] : []),
    `${t(`destinations.${pluginActionDestination(consent.output)}`)}`,
  ]
  const title = t("consent.title", { plugin: consent.pluginName, action: consent.actionTitle })
  return (
    <SelectionCard geometry={geometry} role="alertdialog" label={title} className="w-96">
      <p className="shrink-0 text-sm font-medium">{title}</p>
      <ul className="selection-scroll min-h-0 list-disc space-y-1 overflow-auto pl-4 text-xs text-muted-foreground">
        {facts.map((fact) => (
          <li key={fact}>{fact}</li>
        ))}
      </ul>
      <p className="shrink-0 text-[11px] text-muted-foreground">{t("consent.scope")}</p>
      <div className="flex shrink-0 flex-wrap gap-2">
        <Button
          size="sm"
          variant="outline"
          onClick={() => onAnswer(false, false)}
          data-card-focus=""
        >
          {t("consent.reject")}
        </Button>
        <Button size="sm" onClick={() => onAnswer(true, false)}>
          {t("consent.allowOnce")}
        </Button>
        <Button size="sm" variant="secondary" onClick={() => onAnswer(true, true)}>
          {t("consent.allowSession")}
        </Button>
      </div>
    </SelectionCard>
  )
}
