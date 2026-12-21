// The pet card's window (ADR-0273 §4, §13): whether it stays on top, and the
// shortcut that opens it. Desktop only; the Windows pane gates it on the
// desktop profile.
//
// The shortcut has no default chord. It is recorded in Settings → Shortcuts
// with the other global chords; this row shows what is bound and leads there.

"use client"

import Link from "next/link"
import { useTranslations } from "next-intl"
import { ArrowRightIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldTitle,
} from "@/components/ui/field"
import { Kbd } from "@/components/ui/kbd"
import { Switch } from "@/components/ui/switch"
import { PET_CARD_COMMAND_ID } from "@/lib/pet/command-ids"
import { patchPetCardSettings, petCardSettingsOf } from "@/lib/pet/card/window"
import { useShortcutStore } from "@/lib/shortcuts/registry"
import { formatKeybinding } from "@/lib/shortcuts/utils"
import { isMacPlatform } from "@/lib/tauri/os"
import { setPetCardPinned } from "@/lib/tauri/pet-card-window"
import type { PetSettings } from "@cognia/plugin-contract/types/pet/index"

export interface PetCardControlsProps {
  pet: PetSettings
}

export function PetCardControls({ pet }: PetCardControlsProps) {
  const t = useTranslations("settings.pet.card")
  const card = petCardSettingsOf(pet)
  const chord = useShortcutStore((s) => s.bindings[PET_CARD_COMMAND_ID])

  const handlePinned = (pinned: boolean) => {
    void patchPetCardSettings({ pinned }).catch((error: unknown) =>
      console.warn("the pet card's pin was not saved", error)
    )
    // An open card follows at once.
    void setPetCardPinned(pinned)
  }

  return (
    <FieldGroup>
      <Field orientation="responsive">
        <FieldContent>
          <FieldLabel htmlFor="pet-card-pinned">{t("pinned.label")}</FieldLabel>
          <FieldDescription>{t("pinned.description")}</FieldDescription>
        </FieldContent>
        <Switch id="pet-card-pinned" checked={card.pinned} onCheckedChange={handlePinned} />
      </Field>

      <Field orientation="responsive">
        <FieldContent>
          <FieldTitle>{t("shortcut.label")}</FieldTitle>
          <FieldDescription>{t("shortcut.description")}</FieldDescription>
        </FieldContent>
        <div className="flex shrink-0 items-center gap-2">
          {chord ? (
            <Kbd data-testid="pet-card-shortcut">
              {formatKeybinding(chord, isMacPlatform(), "global")}
            </Kbd>
          ) : (
            <span className="text-sm text-muted-foreground" data-testid="pet-card-shortcut">
              {t("shortcut.unset")}
            </span>
          )}
          <Button asChild size="sm" variant="outline">
            <Link href="/settings?section=shortcuts">
              {chord ? t("shortcut.change") : t("shortcut.set")}
              <ArrowRightIcon className="size-3.5" aria-hidden />
            </Link>
          </Button>
        </div>
      </Field>
    </FieldGroup>
  )
}
