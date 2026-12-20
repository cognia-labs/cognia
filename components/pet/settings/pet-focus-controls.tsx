// Pet focus (ADR-0058): one timed switch that quiets the desktop pet —
// no ambient bubbles, voice, sound effects, wandering or idle motion — while
// what a run is waiting on still shows. It lifts on its own when the session
// ends, or at once from here. The same toggle is in the pet's quick menu and
// bindable as the `pet.toggle-focus` shortcut.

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
import { usePetFocus } from "@/hooks/pet/use-pet-focus"
import { PET_FOCUS_PRESETS } from "@/lib/pet/focus/focus"
import { endPetFocus, startPetFocus, type PetFocusResult } from "@/lib/pet/focus/set-focus"
import type { PetProfile } from "@cognia/plugin-contract/types/pet/index"

export function PetFocusControls({ profile }: { profile: PetProfile | undefined }) {
  const t = useTranslations("settings.pet.focus")
  const format = useFormatter()
  const [busy, setBusy] = useState(false)
  const { focusing, focusUntil } = usePetFocus(profile)

  const formatUntil = (ms: number) => format.dateTime(new Date(ms), { timeStyle: "short" })

  const run = async (
    write: () => Promise<PetFocusResult>,
    success: (r: PetFocusResult) => void
  ) => {
    setBusy(true)
    try {
      const result = await write()
      if (result.ok) success(result)
      else toast.error(t(result.reason === "invalid-duration" ? "failed" : "noPet"))
    } catch {
      toast.error(t("failed"))
    } finally {
      setBusy(false)
    }
  }

  return (
    <FieldGroup data-testid="pet-focus">
      <Field>
        <FieldContent>
          <FieldLabel>{t("label")}</FieldLabel>
          <FieldDescription>{t("description")}</FieldDescription>
        </FieldContent>
        {focusing && focusUntil !== null ? (
          <Surface
            data-testid="pet-focus-active"
            role="status"
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/40 px-3 py-2 text-sm"
          >
            <span>{t("activeUntil", { until: formatUntil(focusUntil) })}</span>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() =>
                void run(
                  () => endPetFocus(),
                  () => toast.success(t("ended"))
                )
              }
            >
              {t("end")}
            </Button>
          </Surface>
        ) : null}
        <div
          className="flex flex-wrap gap-2"
          role="group"
          aria-label={t(focusing ? "extend" : "start")}
        >
          {PET_FOCUS_PRESETS.map((preset) => (
            <Button
              key={preset.key}
              type="button"
              size="sm"
              variant="outline"
              disabled={busy || !profile}
              data-testid={`pet-focus-preset-${preset.key}`}
              onClick={() =>
                void run(
                  () => startPetFocus(preset.ms),
                  (result) => {
                    if (result.ok && result.focusUntil !== null) {
                      toast.success(t("started", { until: formatUntil(result.focusUntil) }))
                    }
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
