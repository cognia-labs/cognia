// Care pause (ADR-0058): before a break, the person pauses care so needs
// hold, the pet never falls unwell and the daily streak survives; care
// resumes on its own when the pause ends, or at once from here. Desktop-only
// like the rest of this workspace (`care.pause` in the console capability
// table); a paired device only shows the pause (`PetCarePauseNotice`).

"use client"

import { useState } from "react"
import { useFormatter, useTranslations } from "next-intl"
import { toast } from "sonner"
import { Surface } from "@/components/surface/surface"
import { Button } from "@/components/ui/button"
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { usePetNow } from "@/hooks/pet/use-pet-now"
import {
  activeCarePause,
  carePauseEdges,
  carePausesOf,
  MAX_CARE_PAUSE_MS,
} from "@/lib/pet/care/pause"
import { pausePetCare, resumePetCare, type CarePauseResult } from "@/lib/pet/care/set-care-pause"
import type { PetProfile } from "@cognia/plugin-contract/types/pet/index"

const DAY_MS = 86_400_000

/** One-tap lengths; each starts a pause now, or moves an active pause's end. */
export const CARE_PAUSE_PRESETS = [
  { key: "day", ms: DAY_MS },
  { key: "threeDays", ms: 3 * DAY_MS },
  { key: "week", ms: 7 * DAY_MS },
  { key: "twoWeeks", ms: 14 * DAY_MS },
] as const

function localDateValue(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
}

/** A picked date pauses care through the end of that local day. */
export function carePauseUntilForDate(value: string): number | null {
  const day = new Date(`${value}T00:00:00`)
  if (!Number.isFinite(day.getTime())) return null
  day.setDate(day.getDate() + 1)
  return day.getTime()
}

export function PetCarePauseControls({ profile }: { profile: PetProfile | undefined }) {
  const t = useTranslations("settings.pet.carePause")
  const format = useFormatter()
  const [busy, setBusy] = useState(false)
  const [date, setDate] = useState("")
  // The workspace re-renders on every profile write; a pause that lapses
  // without one still has to read as ended.
  const pauses = carePausesOf(profile)
  const now = usePetNow(carePauseEdges(pauses))
  const pause = activeCarePause(pauses, now)
  const until = pause ? Date.parse(pause.until) : null
  const active = pause !== null

  const formatUntil = (ms: number) =>
    format.dateTime(new Date(ms), { dateStyle: "medium", timeStyle: "short" })

  const run = async (
    write: () => Promise<CarePauseResult>,
    success: (r: CarePauseResult) => void
  ) => {
    setBusy(true)
    try {
      const result = await write()
      if (result.ok) success(result)
      else toast.error(t(result.reason === "invalid-until" ? "invalid" : "noPet"))
    } catch {
      toast.error(t("failed"))
    } finally {
      setBusy(false)
    }
  }

  const pauseUntil = (target: number | null) => {
    if (target === null) {
      toast.error(t("invalid"))
      return
    }
    void run(
      () => pausePetCare(target),
      (result) => {
        const end = result.ok && result.active ? Date.parse(result.active.until) : target
        toast.success(t("started", { until: formatUntil(end) }))
        setDate("")
      }
    )
  }

  return (
    <FieldGroup data-testid="pet-care-pause">
      <Field>
        <FieldContent>
          <FieldLabel>{t("label")}</FieldLabel>
          <FieldDescription>{t("description")}</FieldDescription>
        </FieldContent>
        {active && until !== null ? (
          <Surface
            data-testid="pet-care-pause-active"
            role="status"
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/40 px-3 py-2 text-sm"
          >
            <span>{t("activeUntil", { until: formatUntil(until) })}</span>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() =>
                void run(
                  () => resumePetCare(),
                  () => toast.success(t("resumed"))
                )
              }
            >
              {t("resume")}
            </Button>
          </Surface>
        ) : null}
        <div
          className="flex flex-wrap gap-2"
          role="group"
          aria-label={t(active ? "change" : "start")}
        >
          {CARE_PAUSE_PRESETS.map((preset) => (
            <Button
              key={preset.key}
              type="button"
              size="sm"
              variant="outline"
              disabled={busy || !profile}
              data-testid={`pet-care-pause-preset-${preset.key}`}
              onClick={() => pauseUntil(Date.now() + preset.ms)}
            >
              {t(`presets.${preset.key}`)}
            </Button>
          ))}
        </div>
      </Field>
      <Field orientation="responsive">
        <FieldContent>
          <FieldLabel htmlFor="pet-care-pause-date">{t("untilDate")}</FieldLabel>
        </FieldContent>
        <div className="flex items-center gap-2">
          <Input
            id="pet-care-pause-date"
            type="date"
            value={date}
            min={localDateValue(now)}
            max={localDateValue(now + MAX_CARE_PAUSE_MS - DAY_MS)}
            disabled={busy || !profile}
            onChange={(event) => setDate(event.target.value)}
            className="w-auto"
          />
          <Button
            type="button"
            size="sm"
            disabled={busy || !profile || !date}
            onClick={() => pauseUntil(carePauseUntilForDate(date))}
          >
            {t(active ? "change" : "start")}
          </Button>
        </div>
      </Field>
    </FieldGroup>
  )
}
