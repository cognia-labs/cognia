"use client"

import {
  useEffect,
  useMemo,
  useEffectEvent,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react"
import type { PetSkin, PetSkinRenderProps } from "@cognia/plugin-contract/types/pet/index"
import { PET_SKIN_CAPABILITIES, quantizeSpriteLookDirection } from "@/lib/pet/skin-governance"
import {
  localLook,
  resolveSpriteAnimation,
  spriteAction,
  spriteFrameDurations,
} from "@/lib/pet/sprite-v2/playback"
import {
  resolveSpriteProfile,
  spriteAtlasRowsFor,
  type SpriteAtlasRows,
  type SpriteProfile,
  type SpriteAnimation,
} from "@/lib/pet/sprite-v2/import"
import { resolveHitZone } from "@/lib/pet/interaction/hit-zones"
import { useIdleQuiescence } from "@/hooks/pet/use-idle-quiescence"
import { loadSpriteSkinAsset } from "@/lib/pet/skin-assets"
import { subscribeSpriteMirror } from "@/lib/pet/sprite-v2/asset-bridge"
import { getPetSkinRuntime } from "@/lib/pet/skin-runtime"
import { svgSkin } from "./svg-skin"

export type { SpriteAnimation }
export { resolveSpriteAnimation }

function fallback(props: PetSkinRenderProps): ReactNode {
  return svgSkin.render({ ...props, oneShot: null, paused: true })
}

function AnimatedAtlas({
  assetUrl,
  atlasRows,
  animation,
  props,
  profile,
  image,
}: {
  assetUrl: string
  atlasRows: SpriteAtlasRows
  animation: SpriteAnimation
  props: PetSkinRenderProps
  profile?: SpriteProfile
  image: HTMLImageElement
}) {
  const [frame, setFrame] = useState(0)
  const {
    oneShot,
    previewClip,
    paused,
    reducedMotion,
    lowPower,
    onHitTestChange,
    onPlaybackChange,
  } = props
  const complete = useEffectEvent(() => props.onActionEnd?.())
  const manual = !!oneShot || !!previewClip || props.locomotion?.mode === "walking"
  const quiescent = useIdleQuiescence(
    props.state,
    oneShot,
    !!lowPower,
    !!(
      paused ||
      reducedMotion ||
      props.speaking ||
      props.held ||
      previewClip ||
      props.locomotion?.mode === "falling"
    )
  )
  const { fixedFrame, durations: authored, frames, stillFrame, row } = animation
  const durations = useMemo(() => spriteFrameDurations(authored, lowPower), [authored, lowPower])
  useEffect(() => {
    if (paused || reducedMotion || quiescent || (fixedFrame !== undefined && !manual)) return
    const release = getPetSkinRuntime().track("timers")
    const timer = window.setTimeout(() => {
      if (manual && frame === durations.length - 1) {
        release()
        complete()
      } else setFrame((frame + 1) % durations.length)
    }, durations[frame])
    return () => {
      window.clearTimeout(timer)
      release()
    }
  }, [frame, durations, manual, fixedFrame, paused, reducedMotion, quiescent])

  const visibleFrame =
    fixedFrame ??
    (reducedMotion || quiescent || (paused && !frame)
      ? (stillFrame ?? frames?.[0] ?? 0)
      : (frames?.[frame] ?? frame))
  const mirrored = props.locomotion?.facing === "left" && row !== 1 && row !== 2
  const action = spriteAction(props)
  const substitute =
    !profile?.animations[action] &&
    ![
      "idle",
      "thinking",
      "review",
      "error",
      "happy",
      "waiting",
      "wave",
      "working",
      "runLeft",
      "runRight",
    ].includes(action)
  useEffect(() => {
    onPlaybackChange?.({
      clip: String(row),
      atlasRow: row,
      durationMs: fixedFrame === undefined ? durations.reduce((a, b) => a + b, 0) : undefined,
      stillFrame: fixedFrame ?? stillFrame ?? frames?.[0] ?? 0,
      substitute,
      hitZones: profile?.hitZones,
    })
  }, [onPlaybackChange, row, durations, fixedFrame, stillFrame, frames, substitute, profile])
  useEffect(() => {
    if (!onHitTestChange) return
    const sample = document.createElement("canvas")
    sample.width = sample.height = 1
    const ctx = sample.getContext("2d", { willReadFrequently: true })
    onHitTestChange((x, y) => {
      if (!ctx) return null
      const pixel = Math.floor((x - 0.5) * 208 + 96)
      const px = mirrored ? 191 - pixel : pixel
      const py = Math.floor(y * 208)
      if (px < 0 || px >= 192 || py < 0 || py >= 208) return null
      ctx.clearRect(0, 0, 1, 1)
      ctx.drawImage(image, visibleFrame * 192 + px, row * 208 + py, 1, 1, 0, 0, 1, 1)
      if (!ctx.getImageData(0, 0, 1, 1).data[3]) return null
      return resolveHitZone(px / 192, py / 208, 1, "right", profile?.hitZones)
    })
    return () => onHitTestChange(null)
  }, [onHitTestChange, profile, image, visibleFrame, row, mirrored])
  const height = props.size
  const width = (height * 192) / 208
  const filter = props.speaking ? "brightness(1.08)" : undefined
  const style: CSSProperties = {
    width,
    height,
    backgroundImage: `url(${assetUrl})`,
    backgroundRepeat: "no-repeat",
    backgroundSize: `${width * 8}px ${height * atlasRows}px`,
    backgroundPosition: `${-visibleFrame * width}px ${-animation.row * height}px`,
    filter,
    transform:
      [
        mirrored ? "scaleX(-1)" : "",
        props.held && !profile?.animations.held ? "rotate(7deg) translateY(3%)" : "",
      ]
        .filter(Boolean)
        .join(" ") || undefined,
  }

  return (
    <div
      data-pet-skin="sprite-v2"
      data-pet-state={props.state}
      data-pet-cell={`${row}:${visibleFrame}`}
      data-pet-substitute={substitute || undefined}
      data-pet-held={props.held || undefined}
      data-pet-speaking={props.speaking || undefined}
      className="flex items-center justify-center"
      style={{ width: props.size, height: props.size }}
    >
      <div data-testid="pet-sprite-v2" aria-hidden style={style} />
    </div>
  )
}

function SpriteV2Boundary(props: PetSkinRenderProps) {
  const packId = props.selection?.skinId === "sprite-v2" ? props.selection.packId : undefined
  useEffect(() => {
    if (packId) return subscribeSpriteMirror()
  }, [packId])
  const runtime = getPetSkinRuntime()
  useSyncExternalStore(runtime.subscribe, runtime.snapshotRevision, runtime.snapshotRevision)
  const assetKey = packId ? `sprite-v2:${packId}` : undefined
  const retryGeneration = assetKey ? runtime.retryGeneration(assetKey) : 0
  const [asset, setAsset] = useState<{
    packId: string
    retryGeneration: number
    url: string
    image: HTMLImageElement
    profile?: SpriteProfile
    atlasRows: SpriteAtlasRows
  } | null>(null)
  const atlasRows: SpriteAtlasRows = asset?.atlasRows ?? 11
  const gazeActive =
    atlasRows === 11 &&
    props.state === "idle" &&
    !props.held &&
    !props.oneShot &&
    !props.previewClip &&
    !props.speaking &&
    (!props.locomotion || props.locomotion.mode === "resting") &&
    Boolean(props.lookTarget) &&
    !props.reducedMotion &&
    !props.paused
  const lookSample = gazeActive
    ? `${props.lookTarget?.x}:${props.lookTarget?.y}:${props.lookTarget?.updatedAt}:${props.locomotion?.facing}`
    : ""
  const [lookState, setLookState] = useState<{
    sample: string
    index?: number
    cell?: ReturnType<typeof quantizeSpriteLookDirection>
  }>({ sample: "" })
  if (lookState.sample !== lookSample) {
    const cell = gazeActive && props.lookTarget ? localLook(props, lookState.index) : null
    setLookState({ sample: lookSample, index: cell?.index, cell })
  }
  useEffect(() => {
    let active = true
    if (!packId || !assetKey) return
    void loadSpriteSkinAsset(packId)
      .then(async (pack) => {
        if (!active) return
        if (!pack) {
          runtime.recordAssetFailure(assetKey, "modelMissing")
          return
        }
        const profile = await resolveSpriteProfile(pack)
        if (!active) return
        const url = runtime.objectUrl(assetKey, pack.spritesheet)
        const image = new Image()
        image.src = url
        await image.decode()
        if (!active) return
        setAsset({
          profile,
          packId,
          retryGeneration,
          url,
          image,
          atlasRows: spriteAtlasRowsFor(pack.spriteVersionNumber),
        })
        runtime.markAssetRendered(assetKey)
        runtime.captureSnapshotOnce(assetKey, () => {
          const canvas = document.createElement("canvas")
          canvas.width = 192
          canvas.height = 208
          const context = canvas.getContext("2d")
          if (!context) return
          context.drawImage(image, 0, 0, 192, 208, 0, 0, 192, 208)
          return canvas.toDataURL("image/png")
        })
      })
      .catch(() => {
        if (active) runtime.recordAssetFailure(assetKey, "renderFailed")
      })
    return () => {
      active = false
    }
  }, [assetKey, packId, retryGeneration, runtime])

  const { onCapabilitiesChange } = props
  const failed = !!assetKey && !!runtime.assetDiagnostic(assetKey)
  useEffect(() => {
    if (!asset || asset.packId !== packId || asset.retryGeneration !== retryGeneration || failed)
      return
    onCapabilitiesChange?.({
      ...PET_SKIN_CAPABILITIES["sprite-v2"],
      gaze: asset.atlasRows === 11,
      speaking: !!asset.profile?.animations.speaking,
      heldPose: !!asset.profile?.animations.held,
    })
  }, [asset, failed, onCapabilitiesChange, packId, retryGeneration])

  if (!packId || failed) return <>{svgSkin.render({ ...props, selection: { skinId: "svg" } })}</>
  if (asset?.packId !== packId || asset.retryGeneration !== retryGeneration)
    return <>{fallback(props)}</>
  let animation = resolveSpriteAnimation(
    { ...props, lookTarget: null },
    asset.atlasRows,
    asset.profile
  )
  const look =
    asset.atlasRows === 11 && lookState.sample === lookSample ? lookState.cell : undefined
  if (look) animation = { row: look.row, durations: [1], fixedFrame: look.frame }
  return (
    <AnimatedAtlas
      key={`${asset.url}:${spriteAction(props)}:${animation.row}:${animation.fixedFrame ?? "animated"}`}
      image={asset.image}
      profile={asset.profile}
      assetUrl={asset.url}
      atlasRows={asset.atlasRows}
      animation={animation}
      props={props}
    />
  )
}

export const spriteV2Skin: PetSkin = {
  id: "sprite-v2",
  capabilities: PET_SKIN_CAPABILITIES["sprite-v2"],
  render(props) {
    return <SpriteV2Boundary {...props} />
  },
}
