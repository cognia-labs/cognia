"use client"

import { useState, type CSSProperties } from "react"
import { usePetSkinIntent, type PetAppearancePatch } from "@/hooks/pet/use-pet-skin-intent"
import { useTranslations } from "next-intl"

import { useLiveQuery } from "dexie-react-hooks"
import { getPetSpritePack } from "@/lib/db/pet-sprite-packs"
import {
  BUILTIN_SPRITES,
  resolveSpriteProfile,
  spriteAtlasRowsFor,
  type SpriteProfile,
} from "@/lib/pet/sprite-v2/import"
import { resolveSpriteAnimation, spriteFrameDurations } from "@/lib/pet/sprite-v2/playback"
import { Check, Sparkles } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Alert, AlertDescription } from "@/components/ui/alert"
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldTitle,
} from "@/components/ui/field"
import { Switch } from "@/components/ui/switch"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { PetModelManager } from "@/components/settings/pet/pet-model-manager"
import { PetSpritePackManager } from "@/components/settings/pet/pet-sprite-pack-manager"
import { PetMediaPackManager } from "@/components/settings/pet/pet-media-pack-manager"
import { useCubismCoreAvailable } from "@/hooks/pet/use-active-live2d-model"
import { normalizePetSkinSelection } from "@/lib/pet/skin-governance"
import { installCatalogSprite } from "@/lib/pet/sprite-v2/install"
import styles from "./pet-appearance-controls.module.css"
import type {
  PetMotionPreference,
  PetSettings,
  PetSkinId,
} from "@cognia/plugin-contract/types/pet/index"

const MOTIONS: PetMotionPreference[] = ["auto", "full", "reduced"]
const SKINS: PetSkinId[] = ["svg", "live2d", "sprite-v2", "media"]

export interface PetControlsProps {
  pet: PetSettings
  patch: PetAppearancePatch
}

const PREVIEW_POSES = ["wave", "run", "work", "read", "sleep"] as const

function previewStyle(
  profile: SpriteProfile,
  scene: (typeof PREVIEW_POSES)[number],
  lowPower?: boolean
) {
  const rows = spriteAtlasRowsFor(profile.spriteVersionNumber === 1 ? 1 : 2)
  const animation = resolveSpriteAnimation(
    {
      state: scene === "sleep" ? "sleeping" : scene === "read" ? "review" : "idle",
      oneShot: scene === "wave" ? "wave" : null,
      activity: scene === "work" ? "working" : undefined,
      previewClip: scene === "run" ? "runRight" : undefined,
      reducedMotion: false,
    },
    rows,
    profile
  )
  const durations = spriteFrameDurations(animation.durations, lowPower)
  const cycle = durations.reduce((sum, ms) => sum + ms, 0)
  let elapsed = 0
  const segments = durations.map((ms, index) => {
    const start = elapsed
    elapsed += ms
    return `${(animation.frames?.[index] ?? index) / 8} ${(100 * start) / cycle}% ${(100 * elapsed) / cycle}%`
  })
  return {
    "--sheet": `url("/pets/${profile.folder}/${profile.spritesheetPath}")`,
    "--sheet-height": `${100 * rows}%`,
    "--row": `${(100 * animation.row) / (rows - 1)}%`,
    "--still-frame": `${-12.5 * (animation.stillFrame ?? animation.frames?.[0] ?? 0)}%`,
    "--cycle": `${cycle}ms`,
    "--frames": `linear(${segments.join(", ")})`,
  } as CSSProperties
}

function OfficialPet({ pet, patch }: PetControlsProps) {
  const t = useTranslations("settings.pet.catalog")
  const [chosen, setChosen] = useState<string>()
  const profile =
    BUILTIN_SPRITES.find((sprite) => sprite.id === (chosen ?? pet.activeSpritePackId)) ??
    BUILTIN_SPRITES[0]
  const label = { name: profile.displayName }
  const [pose, setPose] = useState(0)
  const [status, setStatus] = useState<
    "idle" | "installing" | "failed" | "conflict" | "applyFailed"
  >("idle")
  const selected = pet.skinId === "sprite-v2" && pet.activeSpritePackId === profile.id
  const verified = useLiveQuery(
    async () => selected && !!(await resolveSpriteProfile(await getPetSpritePack(profile.id))),
    [selected, profile.id],
    false
  )
  const active = selected && verified
  const { beginImport } = usePetSkinIntent(pet, patch)
  const pending = status === "installing"

  async function activate() {
    const intent = beginImport()
    setStatus("installing")
    try {
      const pack = await installCatalogSprite(
        profile,
        t.has(`descriptions.${profile.folder}`)
          ? t(`descriptions.${profile.folder}`)
          : profile.description
      )
      const result = await intent.apply({ skinId: "sprite-v2", activeSpritePackId: pack.id })
      setStatus(result === "applyFailed" ? "applyFailed" : "idle")
    } catch (error) {
      setStatus(
        !intent.current()
          ? "idle"
          : error instanceof Error && "code" in error && error.code === "already-installed"
            ? "conflict"
            : "failed"
      )
    }
  }

  return (
    <div className={styles.companion}>
      <button
        type="button"
        aria-label={t("preview", label)}
        className={styles.art}
        data-scene={PREVIEW_POSES[pose]}
        data-motion={pet.motion}
        onClick={() => setPose((index) => (index + 1) % PREVIEW_POSES.length)}
      >
        <span key={`trail-${profile.id}-${pose}`} aria-hidden className={styles.trail} />
        <span
          key={`${profile.id}-${pose}`}
          aria-hidden
          className={styles.sprite}
          style={previewStyle(profile, PREVIEW_POSES[pose], pet.lowPower)}
          data-pose={PREVIEW_POSES[pose]}
          data-motion={pet.motion}
        />
      </button>
      <div className={styles.copy}>
        <p className="flex items-center gap-1.5 text-xs font-medium text-cyan-200">
          <Sparkles aria-hidden className="size-3.5" />
          {t("label")}
        </p>
        <ToggleGroup
          type="single"
          value={profile.id}
          onValueChange={(id) => {
            if (id) {
              setChosen(id)
              setPose(0)
              setStatus("idle")
            }
          }}
          disabled={pending}
          aria-label={t("label")}
          className="mt-2 gap-1"
        >
          {BUILTIN_SPRITES.map((sprite) => (
            <ToggleGroupItem
              key={sprite.id}
              value={sprite.id}
              className="rounded-md px-3 text-base text-white/80 data-[state=on]:bg-cyan-100 data-[state=on]:text-slate-950"
            >
              {sprite.displayName}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        <p className="mt-1 text-sm leading-relaxed text-slate-200">{t("hint", label)}</p>
        <Button
          type="button"
          className="mt-3 bg-cyan-100 text-slate-950 hover:bg-white disabled:opacity-90"
          disabled={active || pending}
          aria-busy={pending}
          onClick={activate}
        >
          {active && <Check aria-hidden />}
          {active ? t("active", label) : pending ? t("installing", label) : t("use", label)}
        </Button>
        {status === "failed" || status === "conflict" || status === "applyFailed" ? (
          <p className="mt-2 text-sm text-amber-200" role="alert">
            {t(status, label)}
          </p>
        ) : null}
      </div>
    </div>
  )
}

export function PetAppearanceControls({ pet, patch }: PetControlsProps) {
  const t = useTranslations("settings.pet")
  const { select } = usePetSkinIntent(pet, patch)
  const skinId = pet.skinId ?? "svg"
  const coreReady = useCubismCoreAvailable(skinId === "live2d")
  const effectiveSkin = normalizePetSkinSelection(skinId, {
    modelId: pet.activeLive2dModelId,
    coreReady: coreReady === true,
    packId: pet.activeSpritePackId,
    mediaPackId: pet.activeMediaPackId,
  }).selection.skinId

  return (
    <FieldGroup>
      <OfficialPet pet={pet} patch={patch} />
      <Field orientation="responsive">
        <FieldTitle id="pet-motion-label">{t("motion.label")}</FieldTitle>
        <ToggleGroup
          id="pet-motion"
          type="single"
          value={pet.motion}
          variant="outline"
          size="sm"
          className="flex-wrap justify-start"
          aria-labelledby="pet-motion-label"
          onValueChange={(motion) =>
            motion && void select({ motion: motion as PetMotionPreference })
          }
        >
          {MOTIONS.map((motion) => (
            <ToggleGroupItem key={motion} value={motion}>
              {t(`motion.options.${motion}`)}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </Field>

      <Field orientation="responsive">
        <FieldContent>
          <FieldLabel htmlFor="pet-gaze-following">{t("gaze.label")}</FieldLabel>
          <FieldDescription>{t("gaze.description")}</FieldDescription>
        </FieldContent>
        <Switch
          id="pet-gaze-following"
          checked={pet.gazeFollowing ?? true}
          onCheckedChange={(gazeFollowing) => void select({ gazeFollowing })}
        />
      </Field>

      <Field orientation="responsive">
        <FieldContent>
          <FieldLabel htmlFor="pet-low-power">{t("lowPower.label")}</FieldLabel>
          <FieldDescription>{t("lowPower.description")}</FieldDescription>
        </FieldContent>
        <Switch
          id="pet-low-power"
          checked={pet.lowPower ?? false}
          onCheckedChange={(lowPower) => void select({ lowPower })}
        />
      </Field>

      <Field>
        <FieldTitle id="pet-skin-label">{t("skin.label")}</FieldTitle>
        <ToggleGroup
          id="pet-skin"
          type="single"
          value={skinId}
          variant="outline"
          className="flex-wrap justify-start"
          aria-labelledby="pet-skin-label"
          onValueChange={(nextSkinId) =>
            nextSkinId && void select({ skinId: nextSkinId as PetSkinId })
          }
        >
          {SKINS.map((skin) => (
            <ToggleGroupItem key={skin} value={skin}>
              {t(`skin.options.${skin}`)}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        {skinId === "live2d" && coreReady === false ? (
          <Alert variant="destructive">
            <AlertDescription>{t("live2d.coreMissing")}</AlertDescription>
          </Alert>
        ) : null}
        {skinId === "live2d" && coreReady === true && !pet.activeLive2dModelId ? (
          <Alert>
            <AlertDescription>{t("live2d.noModelHint")}</AlertDescription>
          </Alert>
        ) : null}
        <FieldDescription className="flex flex-wrap gap-x-3" data-testid="pet-effective-skin">
          <span>
            {t("skinStatus.default")} ·{" "}
            {SKINS.includes(skinId) ? t(`skin.options.${skinId}`) : skinId}
          </span>
          {effectiveSkin !== skinId && (
            <span>{t("skinStatus.effective", { skin: t(`skin.options.${effectiveSkin}`) })}</span>
          )}
        </FieldDescription>
      </Field>

      {skinId === "live2d" ? (
        <PetModelManager settings={pet} onPatch={patch} coreReady={coreReady} />
      ) : null}
      {skinId === "sprite-v2" ? <PetSpritePackManager settings={pet} onPatch={patch} /> : null}
      {skinId === "media" ? <PetMediaPackManager settings={pet} onPatch={patch} /> : null}
    </FieldGroup>
  )
}
