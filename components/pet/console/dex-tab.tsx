// Dex (pet gallery) tab showing two sections:
// 1. User-imported Live2D models (tapping a model switches the active pet skin).
// 2. Species portraits show each design, with saved cosmetics on the owned pet.
// The Live2D query distinguishes loading (`undefined`) from empty (`[]`) to avoid
// flashing the empty state before Dexie finishes loading.

"use client"

import { useTranslations } from "next-intl"
import { useLiveQuery } from "dexie-react-hooks"
import { SparklesIcon } from "lucide-react"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription } from "@/components/ui/empty"
import { Item, ItemContent, ItemMedia, ItemTitle } from "@/components/ui/item"
import { paletteFromHue } from "@/lib/pet/bones/generate"
import { ALL_PET_SPECIES } from "@/lib/pet/skins/species-traits"
import { listPetModels } from "@/lib/db/pet-models"
import { usePetSettingsView } from "@/lib/pet/settings"
import { useActiveLive2dModel } from "@/hooks/pet/use-active-live2d-model"
import {
  DEFAULT_PET_SETTINGS,
  type PetBones,
  type PetSpecies,
} from "@cognia/plugin-contract/types/pet/index"
import { updatePetSettings } from "@/lib/pet/settings-sync"
import { PetRenderer } from "../pet-renderer"
import { PetTabSkeleton } from "./pet-console-skeleton"

// These colors are only used for the field guide. Never roll or save new bones.
const ILLUSTRATIONS: Record<PetSpecies, [hue: number, habitat: "coast" | "grove" | "sky"]> = {
  duck: [78, "coast"],
  cat: [35, "grove"],
  rabbit: [356, "grove"],
  owl: [275, "sky"],
  penguin: [230, "coast"],
  turtle: [150, "coast"],
  fox: [50, "grove"],
  dragon: [180, "sky"],
  axolotl: [6, "coast"],
  blob: [219, "sky"],
  cactus: [139, "grove"],
  mushroom: [31, "grove"],
  capybara: [61, "coast"],
  robot: [245, "sky"],
  ghost: [292, "sky"],
  octopus: [8, "coast"],
  snail: [186, "grove"],
  chonk: [80, "grove"],
}

function Habitat({ terrain }: { terrain: (typeof ILLUSTRATIONS)[PetSpecies][1] }) {
  return (
    <svg aria-hidden="true" className="absolute inset-0 size-full" viewBox="0 0 112 112">
      <circle cx="56" cy="56" r="52" fill="currentColor" opacity=".15" />
      {terrain === "coast" ? (
        <>
          <path
            fill="currentColor"
            opacity=".22"
            d="M6 68Q14 61 24 68T42 68T60 68T78 68T96 68L106 68A52 52 0 0 1 6 68"
          />
          <g stroke="currentColor" strokeWidth="1.8" opacity=".65" fill="none">
            <circle cx="16" cy="35" r="4" />
            <circle cx="94" cy="25" r="2.5" />
            <path d="M18 81q4-3 8 0t8 0M82 88q3-3 6-1" strokeLinecap="round" />
          </g>
        </>
      ) : terrain === "grove" ? (
        <g fill="currentColor">
          <path opacity=".24" d="M8 76Q19 54 54 73Q88 50 105 73A52 52 0 0 1 8 76" />
          <path
            opacity=".7"
            d="M16 76Q4 74 2 62Q14 63 16 76Q14 64 22 60Q23 70 16 76M97 64Q96 53 108 50Q107 60 97 64M19 29Q8 33 6 23Q16 21 19 29"
          />
        </g>
      ) : (
        <>
          <path d="M21 14Q14 30 30 32A11 11 0 1 1 21 14" fill="#ffbd54" />
          <path
            d="M6 68Q7 60 14 62C14 48 34 51 34 64H76Q82 49 94 59Q100 56 107 66A52 52 0 0 1 6 68"
            fill="currentColor"
            opacity=".2"
          />
          <path d="M90 28l2 5 5 2-5 2-2 5-2-5-5-2 5-2Z" fill="currentColor" />
        </>
      )}
      <path
        fill="#fff"
        d="M28 8Q31 17 37 17Q30 18 28 25Q27 18 20 17Q27 16 28 8M99 67l1.7 4 4.3 2-4.3 1.6L99 79l-1.8-4.4L93 73l4.2-2Z"
      />
    </svg>
  )
}

export function DexTab({ bones }: { bones: PetBones }) {
  const t = useTranslations("pet")
  const settings = usePetSettingsView((s) => s)
  const pet = settings?.petSettings ?? DEFAULT_PET_SETTINGS
  const models = useLiveQuery(() => listPetModels(), [])
  const { modelId: activeModelId, coreReady } = useActiveLive2dModel(pet)
  const live2dActive = pet.skinId === "live2d"

  // Tapping a model makes it the active pet — switch to the Live2D skin too, so
  // the choice takes effect immediately instead of silently staying on SVG.
  // (Named without a `use` prefix so they don't read as React hooks.)
  // Written against the persisted record (cross-window lock), so a pick never
  // reverts what another pet window saved since this one rendered.
  const pickModel = (id: string) =>
    void updatePetSettings((latest) => ({
      ...latest,
      skinId: "live2d",
      activeLive2dModelId: id,
    }))
  const pickMascot = () => void updatePetSettings((latest) => ({ ...latest, skinId: "svg" }))

  return (
    <div data-testid="pet-dex" className="space-y-6">
      <section className="space-y-3" data-testid="pet-dex-live2d">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-medium">{t("dex.live2dTitle")}</h3>
          {live2dActive && Boolean(activeModelId) && (
            <Button variant="ghost" size="sm" onClick={pickMascot}>
              {t("dex.useMascot")}
            </Button>
          )}
        </div>
        {models === undefined ? (
          <PetTabSkeleton
            testId="pet-dex-loading"
            variant="grid"
            count={6}
            className="max-w-none"
          />
        ) : models.length === 0 ? (
          <Empty className="py-8">
            <EmptyDescription>{t("dex.live2dEmpty")}</EmptyDescription>
          </Empty>
        ) : (
          <div className="grid grid-cols-3 gap-3 @sm/pet-pane:grid-cols-4 @lg/pet-pane:grid-cols-6">
            {models.map((m) => {
              const inUse = live2dActive && activeModelId === m.id
              return (
                <Button
                  key={m.id}
                  variant="ghost"
                  data-model={m.id}
                  data-in-use={inUse}
                  aria-pressed={inUse}
                  onClick={() => pickModel(m.id)}
                  className={cn(
                    "h-auto min-w-0 flex-col gap-1 p-2 text-center",
                    inUse ? "bg-primary/10 text-primary" : "opacity-80 hover:opacity-100"
                  )}
                >
                  {inUse && coreReady ? (
                    <PetRenderer
                      bones={bones}
                      stage="adult"
                      state="idle"
                      reducedMotion
                      size={56}
                      skinId="live2d"
                      selection={{ skinId: "live2d", modelId: m.id }}
                      renderPriority="console"
                    />
                  ) : (
                    <span className="flex size-14 items-center justify-center rounded-md bg-muted text-muted-foreground">
                      <SparklesIcon className="size-6" />
                    </span>
                  )}
                  <span className="w-full truncate text-[10px] text-muted-foreground">
                    {m.name}
                  </span>
                </Button>
              )
            })}
          </div>
        )}
      </section>

      <section className="space-y-3" data-testid="pet-dex-species">
        <h3 className="text-sm font-medium">{t("dex.speciesTitle")}</h3>
        <div className="grid grid-cols-3 gap-3 @sm/pet-pane:grid-cols-4 @lg/pet-pane:grid-cols-6">
          {ALL_PET_SPECIES.map((species) => {
            const owned = species === bones.species
            const inUse = owned && (pet.skinId ?? "svg") === "svg"
            const [hue, terrain] = ILLUSTRATIONS[species]
            const portrait: PetBones = owned
              ? bones
              : {
                  ...bones,
                  species,
                  palette: paletteFromHue(hue),
                  bodyType: "round",
                  eyes: "dot",
                  hat: "none",
                  rarity: "common",
                  stars: 1,
                  shiny: false,
                }
            return (
              <Item
                key={species}
                data-species={species}
                data-owned={owned}
                data-in-use={inUse}
                className={cn(
                  "min-w-0 flex-col flex-nowrap gap-1.5 px-0 py-1 text-center",
                  inUse && "bg-primary/5 ring-1 ring-primary/25"
                )}
              >
                <ItemMedia
                  className="relative aspect-square w-full max-w-24"
                  style={{ color: portrait.palette.accent }}
                >
                  <Habitat terrain={terrain} />
                  <div className="relative w-5/6 [&>svg]:size-full">
                    <PetRenderer
                      bones={portrait}
                      stage="adult"
                      state="idle"
                      reducedMotion
                      size={80}
                      renderPriority="thumbnail"
                    />
                  </div>
                </ItemMedia>
                <ItemContent className="w-full items-center">
                  <ItemTitle className="max-w-full gap-1 text-xs [overflow-wrap:anywhere]">
                    {owned && (
                      <SparklesIcon className="size-3.5 shrink-0 text-amber-500" aria-hidden />
                    )}
                    {t(`species.${species}`)}
                  </ItemTitle>
                </ItemContent>
              </Item>
            )
          })}
        </div>
      </section>
    </div>
  )
}
