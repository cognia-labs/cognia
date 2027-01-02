"use client"

import { useTranslations } from "next-intl"

import { Switch } from "@/components/ui/switch"
import type { ServiceEntry } from "@/hooks/external-services/use-service-entries"
import { canToggleServiceConnection } from "@/lib/external-services/suspension"
import { ServiceDetailFrame, ServiceNote } from "./service-detail-frame"

/** A connection whose plugin is gone. It can still be paused. */
export function OrphanDetail({
  entry,
  onToggle,
}: {
  entry: Extract<ServiceEntry, { kind: "orphan" }>
  onToggle: () => void
}) {
  const t = useTranslations("settings.externalServices")
  const { connection } = entry
  return (
    <ServiceDetailFrame
      entry={entry}
      testId={`orphan-${connection.id}`}
      actions={
        <Switch
          checked={connection.status !== "suspended"}
          disabled={!canToggleServiceConnection(connection)}
          aria-label={t("detail.use", { name: entry.name })}
          onCheckedChange={onToggle}
        />
      }
    >
      <ServiceNote>{t("orphans.description")}</ServiceNote>
    </ServiceDetailFrame>
  )
}
