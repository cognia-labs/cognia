// Public render entry for the pet. Presentational and pure-ish: pick a skin and
// draw the given bones in the given visual state. Reduced motion resolves from
// the explicit prop when provided, otherwise from the OS preference — so the
// renderer honors `prefers-reduced-motion` even when a caller forgets to pass it.

"use client"

import { memo, useCallback, useEffect, useId, useState, useSyncExternalStore } from "react"
import { usePrefersReducedMotion } from "@/hooks/ui/use-media-query"
import Image from "next/image"
import {
  AlertTriangle,
  BookOpen,
  CircleHelp,
  Ear,
  Hourglass,
  Moon,
  Search,
  SquareTerminal,
  Volume2,
  Wrench,
} from "lucide-react"
import type {
  PetBones,
  PetLocomotion,
  PetOneShot,
  PetLookTarget,
  PetSkinSelection,
  PetSkinRenderProps,
  PetPlaybackInfo,
  PetVisualState,
} from "@cognia/plugin-contract/types/pet/index"
import { getSkin } from "./skins/registry"
import { svgSkin } from "./skins/svg-skin"
import {
  getPetSkinRuntime,
  type PetRenderPriority,
  type PetRuntimeLease,
} from "@/lib/pet/skin-runtime"
import {
  PET_SKIN_CAPABILITIES,
  petSkinAssetKey,
  resolvePetBehaviorLayer,
} from "@/lib/pet/skin-governance"

const CUES = {
  waiting: CircleHelp,
  "needs-you": CircleHelp,
  error: AlertTriangle,
  review: BookOpen,
  sleeping: Moon,
  thinking: Hourglass,
  searching: Search,
  commanding: SquareTerminal,
  editing: Wrench,
  testing: SquareTerminal,
  "using-tool": Wrench,
  listening: Ear,
  speaking: Volume2,
  working: Wrench,
}

export interface PetRendererProps extends Pick<
  PetSkinRenderProps,
  | "activity"
  | "motionPreference"
  | "onPlaybackChange"
  | "onHitTestChange"
  | "onActionEnd"
  | "onCapabilitiesChange"
  | "previewClip"
> {
  bones: PetBones
  state: PetVisualState
  oneShot?: PetOneShot | null
  /** Force reduced motion. When undefined, falls back to the OS preference. */
  reducedMotion?: boolean
  size?: number
  skinId?: string
  /** Typed asset selection; preferred over the legacy `skinId` prop. */
  selection?: PetSkinSelection
  /** Resource-budget priority for this surface. */
  renderPriority?: PetRenderPriority
  /** Normalized local/screen pointer target. */
  lookTarget?: PetLookTarget | null
  /** Explicit low-power mode, never read by a skin from global settings. */
  lowPower?: boolean
  /** Walking completes a single step. Falling follows a throw. Defaults to resting facing right. */
  locomotion?: PetLocomotion | null
  /** Render a still frame (window hidden / widget minimized). */
  paused?: boolean
  /** A reply is streaming — skins may lip-flap. */
  speaking?: boolean
  /** The user is holding/dragging the pet — dangle pose. */
  held?: boolean
}

export const PetRenderer = memo(function PetRenderer({
  bones,
  state,
  activity,
  motionPreference,
  onActionEnd,
  onHitTestChange,
  onPlaybackChange,
  onCapabilitiesChange,
  previewClip,
  oneShot = null,
  reducedMotion,
  size = 96,
  skinId,
  selection,
  renderPriority = "interactive",
  lookTarget,
  lowPower,
  locomotion,
  paused,
  speaking,
  held,
}: PetRendererProps) {
  const osReduced = usePrefersReducedMotion()
  const reduced = Boolean(reducedMotion ?? osReduced)
  const resolvedSelection: PetSkinSelection = selection ?? { skinId: "svg" }
  // Durable settings use the closed PetSkinSelection union. Keep the legacy
  // registry seam for in-memory/custom renderers, but never treat an unknown
  // string as a durable asset selection.
  const skin = selection ? getSkin(selection.skinId) : getSkin(skinId)
  const runtime = getPetSkinRuntime()
  const ownerId = useId()
  const assetKey = petSkinAssetKey(resolvedSelection)
  const [lease, setLease] = useState<PetRuntimeLease | null>(null)
  useSyncExternalStore(runtime.subscribe, runtime.snapshotRevision, runtime.snapshotRevision)
  useEffect(() => {
    const next = runtime.acquireLease(ownerId, renderPriority, assetKey)
    setLease(next)
    return () => next.release()
  }, [assetKey, ownerId, renderPriority, runtime])
  const renderMode = lease?.mode() ?? "placeholder"
  const snapshot = renderMode === "snapshot" ? lease?.snapshot() : undefined
  const behaviorLayer = resolvePetBehaviorLayer({
    suspended: Boolean(paused || renderMode !== "live"),
    reduced,
    held,
    oneShot: oneShot !== null,
    locomotion: Boolean(locomotion && locomotion.mode !== "resting"),
    semanticState: state !== "idle",
    gaze: Boolean(lookTarget),
  })

  const [substitute, setSubstitute] = useState(false)
  const report = useCallback(
    (info: PetPlaybackInfo) => {
      setSubstitute(!!info.substitute)
      onPlaybackChange?.(info)
    },
    [onPlaybackChange]
  )
  const failed = Boolean(runtime.assetDiagnostic(assetKey))
  const capabilities = (!failed && skin.capabilities) || PET_SKIN_CAPABILITIES.svg
  useEffect(() => {
    if ((failed && previewClip) || (oneShot && !capabilities.oneShots)) onActionEnd?.()
  }, [failed, capabilities.oneShots, oneShot, previewClip, onActionEnd])
  useEffect(() => {
    if (resolvedSelection.skinId === "svg" || failed)
      onCapabilitiesChange?.(PET_SKIN_CAPABILITIES.svg)
  }, [resolvedSelection.skinId, failed, onCapabilitiesChange])

  const renderProps: PetSkinRenderProps = {
    bones,
    state,
    activity,
    motionPreference,
    onActionEnd,
    onHitTestChange,
    onPlaybackChange: report,
    onCapabilitiesChange,
    previewClip,
    oneShot: behaviorLayer === "oneShot" && capabilities.oneShots ? oneShot : null,
    reducedMotion: reduced,
    size,
    locomotion:
      locomotion && capabilities.facing
        ? !held && !oneShot && capabilities.locomotion
          ? locomotion
          : { mode: "resting", facing: locomotion.facing }
        : undefined,
    paused: Boolean(paused || (resolvedSelection.skinId === "svg" && renderMode !== "live")),
    speaking: capabilities.speaking ? speaking : false,
    held: behaviorLayer === "held" && capabilities.heldPose ? held : false,
    selection: resolvedSelection,
    renderMode,
    lookTarget: behaviorLayer === "gaze" && capabilities.gaze ? lookTarget : null,
    lowPower,
  }
  if (snapshot) {
    return (
      <Image
        src={snapshot}
        width={size}
        height={size}
        alt=""
        aria-hidden
        data-pet-render-mode="snapshot"
      />
    )
  }
  if (renderMode === "placeholder" && resolvedSelection.skinId !== "svg") {
    return <>{svgSkin.render({ ...renderProps, selection: { skinId: "svg" }, paused: true })}</>
  }
  const cue = activity ?? (speaking ? "speaking" : state)
  const Icon = Object.hasOwn(CUES, cue) ? CUES[cue as keyof typeof CUES] : undefined
  return (
    <div className="relative shrink-0" style={{ width: size, height: size }}>
      {skin.render(renderProps)}
      {Icon && !oneShot && !previewClip && (substitute || reduced || paused) && (
        <span
          aria-hidden
          data-pet-cue={cue}
          className="pointer-events-none absolute bottom-1 left-1 grid place-items-center rounded-full border bg-background text-foreground shadow-sm"
          style={{ width: "22%", height: "22%" }}
        >
          <Icon className="size-2/3" />
        </span>
      )}
    </div>
  )
})
