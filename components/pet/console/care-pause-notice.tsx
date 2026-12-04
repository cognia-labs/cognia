// The console Home's note while care is paused (ADR-0058 D17): needs, the
// unwell timer and the streak stand still until the pause ends. On the desktop
// it can be ended here; a paired device reads the pause from its mirror and
// says where to end it, because no `pet_*` RPC carries pause writes
// (`care.pause` is desktop-only in `lib/pet/console/action-capabilities.ts`).

"use client"

import { useState } from "react"
import { useFormatter, useTranslations } from "next-intl"
import { PauseCircleIcon } from "lucide-react"
import { toast } from "sonner"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { usePetNow } from "@/hooks/pet/use-pet-now"
import { activeCarePause, carePauseEdges, carePausesOf } from "@/lib/pet/care/pause"
import { petConsoleCapability, type PetConsoleMode } from "@/lib/pet/console/action-capabilities"
import { resumePetCare } from "@/lib/pet/care/set-care-pause"
import type { PetProfile } from "@/types/pet"

export function PetCarePauseNotice({
  profile,
  mode,
}: {
  profile: PetProfile
  mode: PetConsoleMode
}) {
  const t = useTranslations("pet.carePause")
  const format = useFormatter()
  const [busy, setBusy] = useState(false)
  const pauses = carePausesOf(profile)
  const now = usePetNow(carePauseEdges(pauses))
  const pause = activeCarePause(pauses, now)
  if (!pause) return null
  const until = Date.parse(pause.until)

  const canResume = petConsoleCapability(mode, "care.pause") === "available"
  const untilLabel = format.dateTime(new Date(until), { dateStyle: "medium", timeStyle: "short" })

  return (
    <Alert data-testid="pet-care-pause-notice" data-mode={mode}>
      <PauseCircleIcon aria-hidden />
      <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
        <span>{t(canResume ? "active" : "remote", { until: untilLabel })}</span>
        {canResume ? (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => {
              setBusy(true)
              void resumePetCare()
                .then((result) =>
                  result.ok ? toast.success(t("resumed")) : toast.error(t("resumeFailed"))
                )
                .catch(() => toast.error(t("resumeFailed")))
                .finally(() => setBusy(false))
            }}
          >
            {t("resume")}
          </Button>
        ) : (
          <Badge variant="outline">{t("desktopBadge")}</Badge>
        )}
      </AlertDescription>
    </Alert>
  )
}
