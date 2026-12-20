// The pet's do not disturb (ADR-0273 §9): a timed quiet stretch, started from
// a preset and ended at once from here. The same switch is in the figure's
// right-click menu, the tray, `/pet dnd` and the bindable `pet.toggle-dnd`
// shortcut. Presentational: the Settings pane writes the main window's
// `petState`, and the paired phone's remote pane writes the desktop's through
// `pet_dnd_set`, so the writes come in as callbacks.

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
import { usePetDnd } from "@/hooks/pet/use-pet-dnd"
import { PET_DND_PRESETS } from "@/lib/pet/dnd"

/**
 * What a write answered: the stretch's end on this device's clock, or why it
 * did not happen. `refused` is the desktop turning a paired device away.
 */
export type PetDndWriteOutcome =
  { ok: true; until: number | null } | { ok: false; reason: "failed" | "refused" }

export interface PetDndControlsProps {
  /** When the running stretch ends on this device's clock, or null when off. */
  until: number | null
  onStart: (durationMs: number) => Promise<PetDndWriteOutcome>
  onEnd: () => Promise<PetDndWriteOutcome>
  /** No write can run yet (the record or the desktop has not answered). */
  disabled?: boolean
}

export function PetDndControls({ until, onStart, onEnd, disabled = false }: PetDndControlsProps) {
  const t = useTranslations("settings.pet.dnd")
  const format = useFormatter()
  const [busy, setBusy] = useState(false)
  const dnd = usePetDnd(until)

  const formatUntil = (ms: number) => format.dateTime(new Date(ms), { timeStyle: "short" })

  const run = async (
    write: () => Promise<PetDndWriteOutcome>,
    success: (until: number | null) => void
  ) => {
    setBusy(true)
    try {
      const outcome = await write()
      if (outcome.ok) success(outcome.until)
      else toast.error(t(outcome.reason))
    } catch {
      toast.error(t("failed"))
    } finally {
      setBusy(false)
    }
  }

  return (
    <FieldGroup data-testid="pet-dnd">
      <Field>
        <FieldContent>
          <FieldLabel>{t("label")}</FieldLabel>
          <FieldDescription>{t("description")}</FieldDescription>
        </FieldContent>
        {dnd.active && dnd.until !== null ? (
          <Surface
            data-testid="pet-dnd-active"
            role="status"
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/40 px-3 py-2 text-sm"
          >
            <span>{t("activeUntil", { until: formatUntil(dnd.until) })}</span>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={busy || disabled}
              onClick={() => void run(onEnd, () => toast.success(t("ended")))}
            >
              {t("end")}
            </Button>
          </Surface>
        ) : null}
        <div
          className="flex flex-wrap gap-2"
          role="group"
          aria-label={t(dnd.active ? "extend" : "start")}
        >
          {PET_DND_PRESETS.map((preset) => (
            <Button
              key={preset.key}
              type="button"
              size="sm"
              variant="outline"
              disabled={busy || disabled}
              data-testid={`pet-dnd-preset-${preset.key}`}
              onClick={() =>
                void run(
                  () => onStart(preset.ms),
                  (next) => {
                    if (next !== null) toast.success(t("started", { until: formatUntil(next) }))
                  }
                )
              }
            >
              {t(`presets.${preset.key}`)}
            </Button>
          ))}
        </div>
      </Field>
    </FieldGroup>
  )
}
