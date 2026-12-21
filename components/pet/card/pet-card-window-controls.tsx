"use client"

// The pet card's window buttons (ADR-0273 §4): pin keeps it above other
// windows and on every Space, collapse hides it with its draft and scroll
// position kept (Esc does the same).

import { useTranslations } from "next-intl"
import { PinIcon, PinOffIcon, XIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { PetCardWindow } from "@/hooks/pet/use-pet-card-window"

export interface PetCardWindowControlsProps {
  window: Pick<PetCardWindow, "pinned" | "setPinned" | "collapse">
}

export function PetCardWindowControls({ window }: PetCardWindowControlsProps) {
  const t = useTranslations("pet.card.window")
  const { pinned, setPinned, collapse } = window
  return (
    <div className="flex shrink-0 items-center gap-0.5" data-testid="pet-card-window-controls">
      <Button
        size="icon"
        variant="ghost"
        className="size-7"
        aria-pressed={pinned}
        aria-label={pinned ? t("unpin") : t("pin")}
        title={pinned ? t("unpin") : t("pin")}
        onClick={() => setPinned(!pinned)}
        data-testid="pet-card-pin"
      >
        {pinned ? (
          <PinOffIcon className="size-4" aria-hidden />
        ) : (
          <PinIcon className="size-4" aria-hidden />
        )}
      </Button>
      <Button
        size="icon"
        variant="ghost"
        className="size-7"
        aria-label={t("collapse")}
        title={t("collapse")}
        onClick={collapse}
        data-testid="pet-card-collapse"
      >
        <XIcon className="size-4" aria-hidden />
      </Button>
    </div>
  )
}
