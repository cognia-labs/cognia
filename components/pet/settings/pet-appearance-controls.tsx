"use client"

import { useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"

import { useLiveQuery } from "dexie-react-hooks"
import { getPetSpritePack } from "@/lib/db/pet-sprite-packs"
import { isNiaAtlas } from "@/lib/pet/sprite-v2/import"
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
import { installNia } from "@/lib/pet/sprite-v2/install"
import nia from "@/public/pets/nia/pet.json"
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
  patch: (next: Partial<PetSettings>) => void
}

const PREVIEW_POSES = ["wave", "run", "work", "read", "sleep"] as const

function OfficialPet({ pet, patch }: PetControlsProps) {
  const t = useTranslations("settings.pet.nia")
  const [pose, setPose] = useState(0)
  const [status, setStatus] = useState<"idle" | "installing" | "failed" | "conflict">("idle")
  const selected = pet.skinId === "sprite-v2" && pet.activeSpritePackId === nia.id
  const verified = useLiveQuery(
    () => (selected ? getPetSpritePack(nia.id).then(isNiaAtlas) : false),
    [selected],
    false
  )
  const active = selected && verified
  // Installing stores the pack, but a later skin choice owns the selection.
  const revision = useRef(0)
  useEffect(
    () => () => {
      revision.current++
    },
    [pet.skinId, pet.activeSpritePackId, pet.activeLive2dModelId, pet.activeMediaPackId]
  )
  const pending = status === "installing"

  async function activate() {
    const started = revision.current
    setStatus("installing")
    try {
      const pack = await installNia(t("description"))
      if (started === revision.current) patch({ skinId: "sprite-v2", activeSpritePackId: pack.id })
      setStatus("idle")
    } catch (error) {
      setStatus(
        started !== revision.current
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
        aria-label={t("preview")}
        className={styles.art}
        data-scene={PREVIEW_POSES[pose]}
        data-motion={pet.motion}
        onClick={() => setPose((index) => (index + 1) % PREVIEW_POSES.length)}
      >
        <span key={`trail-${pose}`} aria-hidden className={styles.trail} />
        <span
          key={pose}
          aria-hidden
          className={styles.sprite}
          data-pose={PREVIEW_POSES[pose]}
          data-motion={pet.motion}
        />
      </button>
      <div className={styles.copy}>
        <p className="flex items-center gap-1.5 text-xs font-medium text-cyan-200">
          <Sparkles aria-hidden className="size-3.5" />
          {t("label")}
        </p>
        <p className="mt-1 text-2xl font-semibold tracking-tight">{nia.displayName}</p>
        <p className="mt-1 text-sm leading-relaxed text-slate-200">{t("hint")}</p>
        <Button
          type="button"
          className="mt-3 bg-cyan-100 text-slate-950 hover:bg-white disabled:opacity-90"
          disabled={active || pending}
          aria-busy={pending}
          onClick={activate}
        >
          {active && <Check aria-hidden />}
          {active ? t("active") : pending ? t("installing") : t("use")}
        </Button>
        {status === "failed" || status === "conflict" ? (
          <p className="mt-2 text-sm text-amber-200" role="alert">
            {t(status)}
          </p>
        ) : null}
      </div>
    </div>
  )
}

export function PetAppearanceControls({ pet, patch }: PetControlsProps) {
  const t = useTranslations("settings.pet")
  const skinId = pet.skinId ?? "svg"
  const coreReady = useCubismCoreAvailable(skinId === "live2d")
  const effectiveSkin =
    skinId === "live2d"
      ? coreReady === true && pet.activeLive2dModelId
        ? "live2d"
        : "svg"
      : skinId === "sprite-v2" && !pet.activeSpritePackId
        ? "svg"
        : skinId === "media" && !pet.activeMediaPackId
          ? "svg"
          : skinId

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
          onValueChange={(motion) => motion && patch({ motion: motion as PetMotionPreference })}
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
          onCheckedChange={(gazeFollowing) => patch({ gazeFollowing })}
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
          onCheckedChange={(lowPower) => patch({ lowPower })}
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
          onValueChange={(nextSkinId) => nextSkinId && patch({ skinId: nextSkinId as PetSkinId })}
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
          <span>{t("skinStatus.requested", { skin: t(`skin.options.${skinId}`) })}</span>
          <span>{t("skinStatus.effective", { skin: t(`skin.options.${effectiveSkin}`) })}</span>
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
