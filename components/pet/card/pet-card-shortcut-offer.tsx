"use client"

// The card's one-time offer to set a shortcut for it (ADR-0273 §4): the card
// toggle has no default chord, so the first card offers one. Taking it opens
// Settings → Pet → Windows in the main window; either answer ends the offer.

import { useTranslations } from "next-intl"
import { KeyboardIcon } from "lucide-react"
import { Button } from "@/components/ui/button"

export interface PetCardShortcutOfferProps {
  onAnswer: (take: boolean) => void
}

export function PetCardShortcutOffer({ onAnswer }: PetCardShortcutOfferProps) {
  const t = useTranslations("pet.card.shortcutOffer")
  return (
    <div
      role="note"
      className="mx-3 mt-2 flex items-center gap-2 rounded-lg border border-border/60 bg-muted/60 px-3 py-2 text-xs"
      data-testid="pet-card-shortcut-offer"
    >
      <KeyboardIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <p className="min-w-0 flex-1 text-pretty">{t("text")}</p>
      <Button
        size="sm"
        variant="outline"
        className="h-7 px-2 text-xs"
        onClick={() => onAnswer(true)}
        data-testid="pet-card-shortcut-offer-take"
      >
        {t("take")}
      </Button>
      <Button
        size="sm"
        variant="ghost"
        className="h-7 px-2 text-xs"
        onClick={() => onAnswer(false)}
        data-testid="pet-card-shortcut-offer-dismiss"
      >
        {t("dismiss")}
      </Button>
    </div>
  )
}
