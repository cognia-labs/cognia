"use client"

import { useState } from "react"
import { useTranslations } from "next-intl"
import { PaletteIcon } from "lucide-react"
import type {
  PetBones,
  PetCharacterBinding,
  PetCosmeticOverride,
} from "@cognia/plugin-contract/types/pet/index"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { svgSkin } from "@/components/pet/skins/svg-skin"
import { applyCosmeticOverlay, resolveEffectiveBones } from "@/lib/pet/binding/resolve-bones"
import {
  PET_BODY_TYPES,
  PET_EYE_STYLES,
  availablePetHats,
  paletteFromHue,
} from "@/lib/pet/bones/generate"

const DEFAULT = "default"
const HUES = [
  ["coral", 28],
  ["amber", 78],
  ["moss", 135],
  ["lagoon", 190],
  ["sky", 240],
  ["lilac", 295],
  ["rose", 350],
] as const

const PALETTES = HUES.map(([key, hue]) => ({ key, palette: paletteFromHue(hue) }))

interface StyleProps {
  name: string
  bones: PetBones
  binding?: PetCharacterBinding
  disabled: boolean
  onSave: (override: PetCosmeticOverride) => Promise<boolean>
}

function currentStyle(binding?: PetCharacterBinding): PetCosmeticOverride {
  return {
    eyes: binding?.eyes,
    hat: binding?.hat,
    bodyType: binding?.bodyType,
    palette: binding?.palette,
  }
}

export function PetBindingStyle({ name, bones, binding, disabled, onSave }: StyleProps) {
  const t = useTranslations("pet.binding.style")
  const [draft, setDraft] = useState<PetCosmeticOverride | null>(null)
  const saved = resolveEffectiveBones(bones, binding)
  const preview = applyCosmeticOverlay({ ...bones, species: saved.species }, draft)
  const hats = availablePetHats(bones.rarity)
  if (binding?.hat && !hats.includes(binding.hat)) hats.push(binding.hat)
  const fields = [
    ["eyes", PET_EYE_STYLES],
    ["hat", hats],
    ["bodyType", PET_BODY_TYPES],
  ] as const
  const custom = binding?.palette
  const palettes =
    custom && !PALETTES.some(({ palette }) => palette.primary === custom.primary)
      ? [...PALETTES, { key: "custom" as const, palette: custom }]
      : PALETTES

  return (
    <Dialog
      open={draft !== null}
      onOpenChange={(open) => setDraft(open ? currentStyle(binding) : null)}
    >
      <DialogTrigger asChild>
        <Button variant="outline" size="sm" disabled={disabled} aria-label={t("title", { name })}>
          <PaletteIcon aria-hidden />
          {t("trigger")}
        </Button>
      </DialogTrigger>
      {draft ? (
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("title", { name })}</DialogTitle>
            <DialogDescription>{t("description")}</DialogDescription>
          </DialogHeader>
          <div className="grid grid-cols-2 gap-3">
            {(
              [
                ["saved", saved],
                ["preview", preview],
              ] as const
            ).map(([label, look]) => (
              <figure
                key={label}
                className="flex flex-col items-center gap-2 rounded-lg bg-muted/50 py-3"
              >
                <div role="img" aria-label={t(label)}>
                  <div aria-hidden>
                    {svgSkin.render({
                      bones: look,
                      state: "idle",
                      oneShot: null,
                      size: 100,
                      reducedMotion: true,
                    })}
                  </div>
                </div>
                <figcaption className="text-xs font-medium text-muted-foreground">
                  {t(label)}
                </figcaption>
              </figure>
            ))}
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            {fields.map(([field, choices]) => (
              <div key={field} className="grid gap-1.5">
                <span className="text-sm font-medium">{t(`fields.${field}`)}</span>
                <Select
                  disabled={disabled}
                  value={draft[field] ?? DEFAULT}
                  onValueChange={(value) =>
                    setDraft({ ...draft, [field]: value === DEFAULT ? undefined : value })
                  }
                >
                  <SelectTrigger className="w-full" aria-label={t(`fields.${field}`)}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={DEFAULT}>{t("default")}</SelectItem>
                    {choices.map((choice) => (
                      <SelectItem key={choice} value={choice}>
                        {t(`${field}.${choice}`)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            ))}
            <div className="grid gap-1.5">
              <span className="text-sm font-medium">{t("fields.palette")}</span>
              <Select
                disabled={disabled}
                value={draft.palette?.primary ?? DEFAULT}
                onValueChange={(value) =>
                  setDraft({
                    ...draft,
                    palette: palettes.find(({ palette }) => palette.primary === value)?.palette,
                  })
                }
              >
                <SelectTrigger className="w-full" aria-label={t("fields.palette")}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={DEFAULT}>{t("default")}</SelectItem>
                  {palettes.map(({ key, palette }) => (
                    <SelectItem key={key} value={palette.primary}>
                      <span
                        aria-hidden
                        className="size-4 rounded-full border"
                        style={{ backgroundColor: palette.primary }}
                      />
                      {t(`palette.${key}`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="outline" disabled={disabled}>
                {t("cancel")}
              </Button>
            </DialogClose>
            <Button
              disabled={disabled}
              onClick={async () => {
                if (await onSave(draft)) setDraft(null)
              }}
            >
              {t("save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      ) : null}
    </Dialog>
  )
}
