// The pet figure's window (ADR-0273 §4): whether it is open, click-through,
// whether it stays over full-screen apps, its size and a way back to the
// default spot. Desktop only; the Windows pane gates it on the desktop
// profile. Linux cannot tell when an app is full screen, so there the switch
// is shown on and unavailable: the figure stays over everything.

"use client"

import { useState } from "react"
import Link from "next/link"
import { useTranslations } from "next-intl"
import { ArrowRightIcon, LocateFixedIcon } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldTitle,
} from "@/components/ui/field"
import { Slider } from "@/components/ui/slider"
import { Switch } from "@/components/ui/switch"
import { openDesktopPetWindow, resetDesktopPetPosition } from "@/lib/pet/commands"
import { isLinuxOs } from "@/lib/platform/os"
import { destroyPetWindow, setPetClickThrough } from "@/lib/tauri/pet-window"
import { updateDesktopPetSettings } from "@/lib/pet/settings-sync"
import {
  DEFAULT_PET_DESKTOP_OVERLAY,
  type PetDesktopOverlaySettings,
} from "@cognia/plugin-contract/types/pet/index"

import type { PetControlsProps } from "./pet-appearance-controls"

export function PetDesktopControls({ pet }: PetControlsProps) {
  const t = useTranslations("settings.pet")
  const desktopPet: PetDesktopOverlaySettings = {
    ...DEFAULT_PET_DESKTOP_OVERLAY,
    ...pet.desktopPet,
  }
  const [resetting, setResetting] = useState(false)
  // The size slider shows a local draft while it is dragged and persists once,
  // on release: every persisted size resizes the live desktop window natively,
  // and a drag across the range is a dozen steps.
  const [sizeDraft, setSizeDraft] = useState<number | null>(null)
  const shownSize = sizeDraft ?? desktopPet.size
  // The OS never changes under a running app.
  const [noFullscreenDetection] = useState(isLinuxOs)

  // Nested fields merge into the freshly persisted desktop record, never into
  // this render's copy: the overlay persists its resting position from its own
  // window every time it settles, and spreading `desktopPet` from props here
  // reverted it.
  const patchDesktop = (next: Partial<PetDesktopOverlaySettings>) =>
    void updateDesktopPetSettings(() => next, DEFAULT_PET_DESKTOP_OVERLAY)

  const handleDesktopEnabled = (enabled: boolean) => {
    if (enabled) {
      // The one summon path: it opens at the saved geometry, switches the pet
      // itself on, and persists both flags in a race-safe order.
      void openDesktopPetWindow()
    } else {
      patchDesktop({ enabled })
      void destroyPetWindow()
    }
  }

  const handleClickThrough = (clickThrough: boolean) => {
    patchDesktop({ clickThrough })
    void setPetClickThrough(clickThrough)
  }

  const resetPosition = async () => {
    setResetting(true)
    try {
      if (await resetDesktopPetPosition()) toast.success(t("desktopPet.resetPosition.done"))
      else toast.error(t("desktopPet.resetPosition.failed"))
    } catch {
      toast.error(t("desktopPet.resetPosition.failed"))
    } finally {
      setResetting(false)
    }
  }

  return (
    <FieldGroup>
      <Field>
        <FieldTitle>{t("desktopPet.title")}</FieldTitle>
        <FieldDescription>{t("desktopPet.description")}</FieldDescription>
      </Field>

      <Field orientation="responsive">
        <FieldContent>
          <FieldLabel htmlFor="pet-desktop-enabled">{t("desktopPet.enabled.label")}</FieldLabel>
          <FieldDescription>{t("desktopPet.enabled.description")}</FieldDescription>
        </FieldContent>
        <Switch
          id="pet-desktop-enabled"
          checked={desktopPet.enabled}
          onCheckedChange={handleDesktopEnabled}
        />
      </Field>

      <Button asChild size="sm" variant="link" className="h-auto w-fit p-0">
        <Link href="/settings?section=shortcuts">
          {t("desktopPet.hotkeyLink")}
          <ArrowRightIcon className="size-3.5" />
        </Link>
      </Button>

      <Field orientation="responsive">
        <FieldContent>
          <FieldLabel htmlFor="pet-desktop-clickthrough">
            {t("desktopPet.clickThrough.label")}
          </FieldLabel>
          <FieldDescription>
            {t("desktopPet.clickThrough.description")} {t("desktopPet.clickThroughHint")}
          </FieldDescription>
        </FieldContent>
        <Switch
          id="pet-desktop-clickthrough"
          checked={desktopPet.clickThrough}
          onCheckedChange={handleClickThrough}
        />
      </Field>

      <Field orientation="responsive" data-disabled={noFullscreenDetection || undefined}>
        <FieldContent>
          <FieldLabel htmlFor="pet-desktop-over-fullscreen">
            {t("desktopPet.overFullscreen.label")}
          </FieldLabel>
          <FieldDescription data-testid="pet-desktop-over-fullscreen-description">
            {noFullscreenDetection
              ? t("desktopPet.overFullscreen.unavailable")
              : t("desktopPet.overFullscreen.description")}
          </FieldDescription>
        </FieldContent>
        {/* `PetMount` applies a change to an open figure. */}
        <Switch
          id="pet-desktop-over-fullscreen"
          checked={noFullscreenDetection || Boolean(desktopPet.showOverFullscreen)}
          disabled={noFullscreenDetection}
          onCheckedChange={(showOverFullscreen) => patchDesktop({ showOverFullscreen })}
        />
      </Field>

      <Field>
        <FieldLabel htmlFor="pet-desktop-size">
          {t("desktopPet.size.label", { size: shownSize })}
        </FieldLabel>
        <FieldDescription>{t("desktopPet.size.description")}</FieldDescription>
        <Slider
          id="pet-desktop-size"
          min={96}
          max={512}
          step={16}
          value={[shownSize]}
          onValueChange={([size]) => setSizeDraft(size)}
          onValueCommit={([size]) => {
            setSizeDraft(null)
            if (size !== desktopPet.size) patchDesktop({ size })
          }}
        />
      </Field>

      <Field orientation="responsive">
        <FieldContent>
          <FieldLabel htmlFor="pet-desktop-reset-position">
            {t("desktopPet.resetPosition.label")}
          </FieldLabel>
          <FieldDescription>{t("desktopPet.resetPosition.description")}</FieldDescription>
        </FieldContent>
        <Button
          id="pet-desktop-reset-position"
          type="button"
          size="sm"
          variant="outline"
          disabled={resetting}
          aria-busy={resetting || undefined}
          onClick={() => void resetPosition()}
        >
          <LocateFixedIcon aria-hidden />
          {t("desktopPet.resetPosition.action")}
        </Button>
      </Field>
    </FieldGroup>
  )
}
