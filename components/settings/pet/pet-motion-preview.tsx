"use client"

import { useCallback, useRef, useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useTranslations } from "next-intl"
import { ChevronDown, Pause, Play } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleTrigger, CollapsibleContent } from "@/components/ui/collapsible"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { useLive2dModelRow } from "@/hooks/pet/use-active-live2d-model"
import { PetRenderer } from "@/components/pet/pet-renderer"
import { getPetMediaPackInfo } from "@/lib/db/pet-media-packs"
import type { PetFigureLook } from "@/lib/pet/figure/look"
import { isPetFigureActivity, petFigureExpressionOf } from "@/lib/pet/figure/activity"
import { reactionForZone, resolveSvgHit } from "@/lib/pet/interaction/hit-zones"
import { ONE_SHOT_KEYS, STATE_KEYS } from "@/lib/pet/live2d/state-keys"
import { mediaCoverage } from "@/lib/pet/media-packs/playback"
import { PET_SKIN_CAPABILITIES, petOneShotsFor } from "@/lib/pet/skin-governance"
import type {
  PetHitZone,
  PetHitTest,
  PetOneShot,
  PetPlaybackInfo,
  PetSkinCapabilities,
  PetVisualState,
  PetMotionPreference,
} from "@cognia/plugin-contract/types/pet/index"

const SIZE = 176
const STATES = [
  ...STATE_KEYS,
  "working",
  "searching",
  "commanding",
  "editing",
  "testing",
  "using-tool",
  "listening",
  "speaking",
  "needs-you",
  "held",
  "falling",
] as const
type Scene = (typeof STATES)[number]

function useMotionLabel() {
  const t = useTranslations("settings.pet.petStudio")
  const state = useTranslations("settings.pet.live2d.stateLabels")
  const shot = useTranslations("settings.pet.live2d.oneShotLabels")
  return (name: string) =>
    STATE_KEYS.some((id) => id === name)
      ? state(name)
      : ONE_SHOT_KEYS.some((id) => id === name)
        ? shot(name)
        : t(`other.${name}`)
}

function MediaChoices({
  packId,
  clip,
  choose,
}: {
  packId: string
  clip: string
  choose: (name: string) => void
}) {
  const t = useTranslations("settings.pet.petStudio")
  const label = useMotionLabel()
  const info = useLiveQuery(() => getPetMediaPackInfo(packId), [packId])
  if (!info) return null
  const { manifest } = info
  const coverage = mediaCoverage(manifest)
  return (
    <>
      <NativeSelect
        native
        size="sm"
        aria-label={t("clip")}
        value={clip}
        wrapperClassName="w-full"
        className="w-full"
        onChange={(e) => choose(e.target.value)}
      >
        <NativeSelectOption value="">{t("automatic")}</NativeSelectOption>
        {Object.keys(manifest.clips).map((name) => (
          <NativeSelectOption key={name} value={name}>
            {name}
          </NativeSelectOption>
        ))}
      </NativeSelect>
      <details className="text-xs text-muted-foreground">
        <summary className="cursor-pointer py-1 font-medium text-foreground">
          {t("support")}
        </summary>
        <dl className="mt-2 grid gap-1">
          {(["supported", "substituted", "missing", "unused"] as const).map((kind) => (
            <div key={kind}>
              <dt className="font-medium text-foreground">{t(kind)}</dt>
              <dd className="break-words [overflow-wrap:anywhere]">
                {(kind === "unused" ? coverage[kind] : coverage[kind].map(label)).join(" · ") ||
                  t("noItems")}
              </dd>
            </div>
          ))}
        </dl>
        {manifest.interactionCooldownMs != null && (
          <p>{t("cooldown", { ms: manifest.interactionCooldownMs })}</p>
        )}
      </details>
    </>
  )
}

function Live2DChoices({
  modelId,
  clip,
  choose,
}: {
  modelId: string
  clip: string
  choose: (name: string) => void
}) {
  const t = useTranslations("settings.pet.petStudio")
  const model = useLive2dModelRow(modelId)
  if (!model?.motionGroups.length) return null
  return (
    <NativeSelect
      native
      aria-label={t("clip")}
      size="sm"
      value={clip}
      className="w-full"
      wrapperClassName="w-full"
      onChange={(e) => choose(e.target.value)}
    >
      <NativeSelectOption value="">{t("automatic")}</NativeSelectOption>
      {model.motionGroups.map((name) => (
        <NativeSelectOption key={name} value={name}>
          {name}
        </NativeSelectOption>
      ))}
    </NativeSelect>
  )
}

interface PreviewProps {
  look: PetFigureLook
  reducedMotion: boolean
  lowPower?: boolean
  motionPreference?: PetMotionPreference
}

export function PetMotionPreview({
  look,
  reducedMotion,
  lowPower,
  motionPreference,
}: PreviewProps) {
  const t = useTranslations("settings.pet.petStudio")
  const shots = useTranslations("settings.pet.live2d.oneShotLabels")
  const label = useMotionLabel()
  const { selection, bones } = look
  const [scene, setScene] = useState<Scene>("idle")
  const [playing, setPlaying] = useState(!reducedMotion)
  const [action, setAction] = useState<PetOneShot | null>(null)
  const [clip, setClip] = useState("")
  const [playback, setPlayback] = useState<PetPlaybackInfo>()
  const [capabilities, setCapabilities] = useState<PetSkinCapabilities>()
  const [zone, setZone] = useState<PetHitZone | null>(null)
  const [showZones, setShowZones] = useState(false)
  const hitTest = useRef<PetHitTest | null>(null)
  const onHitTestChange = useCallback((probe: PetHitTest | null) => {
    hitTest.current = probe
  }, [])
  const activity = isPetFigureActivity(scene) ? scene : undefined
  const expression = activity
    ? petFigureExpressionOf({ activity, dndActive: false })
    : {
        state: (scene === "held" || scene === "falling" ? "idle" : scene) as PetVisualState,
        speaking: false,
      }
  const end = useCallback(() => {
    setAction(null)
    setClip("")
  }, [])
  const play = (shot: PetOneShot, hit: PetHitZone | null = null) => {
    setZone(hit)
    setClip("")
    setAction(shot)
  }
  const visible = playing || !!action || !!clip
  const regions = playback?.hitZones
  const atlas = selection.skinId === "sprite-v2"
  const actions = petOneShotsFor(capabilities ?? PET_SKIN_CAPABILITIES[selection.skinId])
  return (
    <div className="flex w-full min-w-0 flex-col items-center gap-3">
      <button
        type="button"
        aria-label={t("touch")}
        className="relative cursor-pointer rounded-lg focus-visible:outline-2 focus-visible:outline-ring"
        onClick={(event) => {
          const rect = event.currentTarget.getBoundingClientRect()
          const target =
            event.detail === 0
              ? "body"
              : hitTest.current
                ? hitTest.current(
                    (event.clientX - rect.left) / (rect.width || SIZE),
                    (event.clientY - rect.top) / (rect.height || SIZE)
                  )
                : resolveSvgHit(event.target as Element)
          if (!target) return
          const reaction = reactionForZone(target, actions)
          if (reaction) play(reaction, target)
          else setZone(target)
        }}
      >
        <PetRenderer
          bones={bones}
          selection={selection}
          skinId={selection.skinId}
          size={SIZE}
          renderPriority="configuration"
          state={expression.state}
          activity={activity}
          speaking={expression.speaking}
          held={scene === "held" && !action && !clip}
          locomotion={
            scene === "falling" && !action && !clip
              ? { mode: "falling", facing: "right" }
              : undefined
          }
          reducedMotion={reducedMotion && !visible}
          paused={!visible}
          lowPower={lowPower}
          motionPreference={motionPreference}
          oneShot={action}
          previewClip={clip || undefined}
          onActionEnd={end}
          onHitTestChange={onHitTestChange}
          onPlaybackChange={setPlayback}
          onCapabilitiesChange={setCapabilities}
        />
        {showZones && regions && (
          <span
            aria-hidden
            className="pointer-events-none absolute inset-y-0"
            style={{ insetInline: atlas ? "3.846%" : 0 }}
          >
            {Object.entries(regions).map(([name, [x, y, right, bottom]]) => (
              <span
                className="absolute rounded border border-dashed border-primary bg-primary/10"
                key={name}
                style={{
                  left: `${x * 100}%`,
                  top: `${y * 100}%`,
                  width: `${(right - x) * 100}%`,
                  height: `${(bottom - y) * 100}%`,
                }}
              />
            ))}
          </span>
        )}
      </button>
      <p className="text-center text-xs text-muted-foreground" aria-live="polite">
        {zone ? t("zone", { zone: t(`zones.${zone}`) }) : t("artwork")}
      </p>
      <Collapsible className="w-full min-w-0">
        <div className="flex flex-wrap items-center justify-center gap-1">
          <CollapsibleTrigger asChild>
            <Button size="sm" variant="outline" type="button">
              {t("try")}
              <ChevronDown aria-hidden />
            </Button>
          </CollapsibleTrigger>
          <Button
            size="icon-sm"
            variant="ghost"
            type="button"
            aria-label={visible ? t("pause") : t("play")}
            onClick={() => {
              setPlaying(!visible)
              end()
            }}
          >
            {visible ? <Pause aria-hidden /> : <Play aria-hidden />}
          </Button>
        </div>
        <CollapsibleContent className="mt-3 grid min-w-0 gap-2">
          <NativeSelect
            native
            aria-label={t("state")}
            wrapperClassName="w-full"
            className="w-full"
            size="sm"
            value={scene}
            onChange={(e) => {
              end()
              setZone(null)
              setScene(e.target.value as Scene)
            }}
          >
            {STATES.map((state) => (
              <NativeSelectOption key={state} value={state}>
                {label(state)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          <div className="flex flex-wrap gap-1">
            {actions.map((shot) => (
              <Button
                key={shot}
                type="button"
                variant={action === shot ? "secondary" : "outline"}
                size="xs"
                onClick={() => play(shot)}
              >
                {shots(shot)}
              </Button>
            ))}
          </div>
          {selection.skinId === "media" && (
            <MediaChoices
              packId={selection.packId}
              clip={clip}
              choose={(id) => {
                setAction(null)
                setClip(id)
              }}
            />
          )}
          {selection.skinId === "live2d" && (
            <Live2DChoices
              modelId={selection.modelId}
              clip={clip}
              choose={(id) => {
                setAction(null)
                setClip(id)
              }}
            />
          )}
          {atlas && (
            <NativeSelect
              native
              aria-label={t("clip")}
              wrapperClassName="w-full"
              size="sm"
              value={clip}
              onChange={(e) => {
                setAction(null)
                setClip(e.target.value)
              }}
            >
              <NativeSelectOption value="">{t("automatic")}</NativeSelectOption>
              {["runLeft", "runRight"].map((name) => (
                <NativeSelectOption key={name} value={name}>
                  {label(name)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          )}
          {regions && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              aria-pressed={showZones}
              onClick={() => setShowZones(!showZones)}
            >
              {showZones ? t("zonesHide") : t("zonesToggle")}
            </Button>
          )}
          {playback && (
            <div className="grid gap-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">
              <p className="font-medium text-foreground">
                {playback.atlasRow != null
                  ? t("row", { row: playback.atlasRow + 1 })
                  : t("playing", {
                      clip: playback.clipKind === "pose" ? label(playback.clip) : playback.clip,
                    })}
              </p>
              <p>
                {[
                  playback.durationMs != null
                    ? t("duration", { ms: Math.round(playback.durationMs) })
                    : null,
                  playback.stillFrame != null
                    ? t("still", { frame: playback.stillFrame + 1 })
                    : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
              {playback.substitute && <p>{t("fallback")}</p>}
            </div>
          )}
          {capabilities && (
            <p className="text-xs text-muted-foreground">
              {capabilities.gaze ? t("gaze") : t("stillGaze")}
            </p>
          )}
          <p className="text-xs text-muted-foreground">{t("settings")}</p>
        </CollapsibleContent>
      </Collapsible>
    </div>
  )
}
