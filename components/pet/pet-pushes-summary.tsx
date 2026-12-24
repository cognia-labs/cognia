"use client"

import { useLiveQuery } from "dexie-react-hooks"
import { useLocale, useTranslations } from "next-intl"
import { useActiveDatabaseEpoch } from "@/hooks/db/use-active-database-epoch"
import { usePetDnd } from "@/hooks/pet/use-pet-dnd"
import { getPetState } from "@/lib/db/pet"
import { usePetSettingsView } from "@/lib/pet/settings"
import { DEFAULT_PET_PUSH, DEFAULT_PET_SETTINGS } from "@cognia/plugin-contract/types/pet/index"

/** What the pet says on its own, and what keeps it quiet now. */
export function PetPushesSummary() {
  const t = useTranslations("settings.pet.pushes")
  const locale = useLocale()
  const epoch = useActiveDatabaseEpoch()
  const settings = usePetSettingsView((s) => s?.petSettings) ?? DEFAULT_PET_SETTINGS
  const state = useLiveQuery(() => getPetState(), [epoch])
  const dnd = usePetDnd(state?.dndUntil)
  const { quietHours, ...sources } = settings.push ?? DEFAULT_PET_PUSH
  const on = (["greeting", "brief", "reminder"] as const).filter((source) => sources[source])

  if (!settings.enabled) return <p>{t("summary.off")}</p>
  if (on.length === 0) return <p>{t("summary.none")}</p>
  return (
    <>
      <p>
        {new Intl.ListFormat(locale, { type: "conjunction" }).format(
          on.map((source) => t(`sources.${source}.label`))
        )}
      </p>
      {dnd.active ? (
        <p>{t("summary.dnd")}</p>
      ) : quietHours.enabled ? (
        <p>{t("summary.quiet", { start: quietHours.start, end: quietHours.end })}</p>
      ) : null}
    </>
  )
}
