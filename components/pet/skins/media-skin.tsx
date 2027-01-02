"use client"

import { useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore } from "react"
import type { PetSkin, PetSkinRenderProps } from "@cognia/plugin-contract/types/pet/index"
import { useIdleQuiescence } from "@/hooks/pet/use-idle-quiescence"
import { PET_SKIN_CAPABILITIES } from "@/lib/pet/skin-governance"
import { resolveHitZone, type PetHitRegions } from "@/lib/pet/interaction/hit-zones"
import { getPetSkinRuntime } from "@/lib/pet/skin-runtime"
import {
  loadMediaSkinAsset,
  subscribeMediaMirror,
  type MediaSkinAsset,
} from "@/lib/pet/media-packs/asset-bridge"
import {
  mediaFrameAt,
  mediaDurationMs,
  mediaCapabilities,
  nextFrameTime,
  nextMediaChoice,
  planMediaMotion,
  type MediaMotionPlan,
  type MediaRotation,
} from "@/lib/pet/media-packs/playback"
import type { MediaClip, MediaFileEntry, MediaPackManifest } from "@/lib/pet/media-packs/manifest"
import { svgSkin } from "./svg-skin"

type RasterClip = Exclude<MediaClip, { kind: "video" }>
type MediaFiles = { id: string; entries: MediaFileEntry[] }
type HitProps = Pick<PetSkinRenderProps, "onHitTestChange"> & {
  mirrored?: boolean
  hitZones?: PetHitRegions
}

const MAX_DECODED_BYTES = 24 * 1024 * 1024

function imageStore(asset: MediaFiles) {
  const key = `media:${asset.id}`
  const runtime = getPetSkinRuntime()
  const files = new Map(asset.entries.map(({ path, blob }) => [path, blob]))
  const images = new Map<string, HTMLImageElement>()
  let bytes = 0
  const release = (path: string, image: HTMLImageElement) => {
    image.onload = null
    image.onerror = null
    images.delete(path)
    bytes -= image.naturalWidth * image.naturalHeight * 4
    runtime.releaseObjectUrl(key, path)
  }
  return {
    load(path: string, paint: (image: HTMLImageElement) => void, onError: () => void) {
      const cached = images.get(path)
      if (cached?.complete && cached.naturalWidth) {
        paint(cached)
        return
      }
      const blob = files.get(path)
      if (!blob) return onError()
      const image = cached ?? new Image()
      image.onload = () => {
        bytes += image.naturalWidth * image.naturalHeight * 4
        paint(image)
        // Keep the frames at the head of long clips hot instead of evicting the entire cache on every pass.
        if (images.size > 1 && bytes > MAX_DECODED_BYTES) release(path, image)
      }
      image.onerror = onError
      if (!cached) {
        images.set(path, image)
        image.src = runtime.objectUrl(key, blob, path)
      }
    },
    dispose() {
      images.forEach((image, path) => release(path, image))
      bytes = 0
    },
  }
}

export function MediaCanvas({
  asset,
  clip,
  size,
  paused,
  reducedMotion,
  lowPower,
  cycle = 0,
  onEnded,
  onError,
  onHitTestChange,
  mirrored,
  hitZones,
}: HitProps & {
  asset: MediaFiles
  clip: RasterClip
  size: number
  paused?: boolean
  reducedMotion: boolean
  lowPower?: boolean
  cycle?: number
  onEnded(): void
  onError(): void
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const images = useMemo(() => imageStore(asset), [asset])
  const clock = useRef({ clip, cycle, elapsed: 0 })
  const end = useEffectEvent(onEnded)
  const fail = useEffectEvent(onError)
  useEffect(() => () => images.dispose(), [images])
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !onHitTestChange) return
    const ctx = canvas.getContext("2d")
    if (!ctx) return
    onHitTestChange((x, y) => {
      const px = mirrored ? size - 1 - Math.floor(x * size) : Math.floor(x * size)
      const py = Math.floor(y * size)
      if (!ctx.getImageData(px, py, 1, 1).data[3]) return null
      return resolveHitZone(px, py, size, "right", hitZones)
    })
    return () => onHitTestChange(null)
  }, [onHitTestChange, mirrored, size, hitZones])
  useEffect(() => {
    const canvas = canvasRef.current
    const context = canvas?.getContext("2d")
    if (!canvas || !context) {
      fail()
      return
    }
    const runtime = getPetSkinRuntime(),
      key = `media:${asset.id}`
    if (clock.current.clip !== clip || clock.current.cycle !== cycle)
      clock.current = { clip, cycle, elapsed: 0 }
    let active = true,
      painted = -1
    const running = !paused && !reducedMotion
    const release = running ? runtime.track("tickers") : undefined
    let timer: ReturnType<typeof setTimeout>
    let start: number | undefined
    const schedule = (index: number) => {
      const now = performance.now()
      start ??= now - clock.current.elapsed
      const due = nextFrameTime(clip, index) - (now - start)
      timer = setTimeout(advance, Math.ceil(Math.max(due, lowPower ? 1000 / 12 : 1)))
    }
    const draw = (index: number) => {
      const path = clip.kind === "frames" ? clip.frames[index] : clip.file
      images.load(
        path,
        (image) => {
          if (!active) return
          const width = clip.kind === "atlas" ? clip.frameWidth : image.naturalWidth
          const height = clip.kind === "atlas" ? clip.frameHeight : image.naturalHeight
          const x = clip.kind === "atlas" ? (index % clip.columns) * width : 0
          const y = clip.kind === "atlas" ? Math.floor(index / clip.columns) * height : 0
          if (
            !width ||
            !height ||
            x + width > image.naturalWidth ||
            y + height > image.naturalHeight
          ) {
            fail()
            return
          }
          const scale = Math.min(size / width, size / height)
          context.clearRect(0, 0, size, size)
          context.drawImage(
            image,
            x,
            y,
            width,
            height,
            (size - width * scale) / 2,
            size - height * scale,
            width * scale,
            height * scale
          )
          if (painted === -1) {
            runtime.markAssetRendered(key)
            runtime.captureSnapshotOnce(key, () => canvas.toDataURL("image/png"))
          }
          painted = index
          if (running) schedule(index)
        },
        () => {
          if (active) fail()
        }
      )
    }
    function advance() {
      if (start !== undefined) clock.current.elapsed = performance.now() - start
      const frame = mediaFrameAt(clip, clock.current.elapsed)
      if (frame.index !== painted) draw(frame.index)
      else if (frame.ended) {
        release?.()
        end()
      } else schedule(frame.index)
    }
    const still = reducedMotion || (paused && !clock.current.elapsed)
    if (still) draw(clip.stillFrame ?? 0)
    else advance()
    return () => {
      active = false
      if (start !== undefined) clock.current.elapsed = performance.now() - start
      clearTimeout(timer)
      release?.()
    }
  }, [asset.id, images, clip, size, paused, reducedMotion, lowPower, cycle])
  return (
    <canvas
      ref={canvasRef}
      width={size}
      height={size}
      data-pet-skin-root="media"
      aria-hidden
      style={{ width: size, height: size }}
    />
  )
}

function VideoClip({
  asset,
  file,
  props,
  cycle,
  onEnded,
  onError,
  mirrored,
  hitZones,
}: HitProps & {
  asset: MediaFiles
  file: string
  props: PetSkinRenderProps
  cycle: number
  onEnded(): void
  onError(): void
}) {
  const ref = useRef<HTMLVideoElement>(null)
  const key = `media:${asset.id}`
  const fail = useEffectEvent(onError)
  const { paused, reducedMotion, onHitTestChange } = props
  useEffect(() => {
    const video = ref.current!
    const runtime = getPetSkinRuntime()
    const entry = asset.entries.find((e) => e.path === file)
    if (!entry) {
      fail()
      return
    }
    video.src = runtime.objectUrl(key, entry.blob, file)
    return () => {
      video.removeAttribute("src")
      runtime.releaseObjectUrl(key, file)
    }
  }, [asset, key, file])
  useEffect(() => {
    const video = ref.current!
    let active = true
    if (paused || reducedMotion) video.pause()
    else {
      if (video.ended) video.currentTime = 0
      void video.play().catch(() => {
        if (active) fail()
      })
    }
    return () => {
      active = false
    }
  }, [asset, cycle, paused, reducedMotion])
  useEffect(() => {
    if (!onHitTestChange) return
    const video = ref.current!
    const ctx = document.createElement("canvas").getContext("2d")
    onHitTestChange((x, y) => {
      if (!ctx || !video.videoWidth) return null
      const scale = 1 / Math.max(video.videoWidth, video.videoHeight)
      const px = ((mirrored ? 1 - x : x) - 0.5) / scale + video.videoWidth / 2
      const py = (y - 1) / scale + video.videoHeight
      ctx.clearRect(0, 0, 1, 1)
      ctx.drawImage(video, Math.floor(px), Math.floor(py), 1, 1, 0, 0, 1, 1)
      return ctx.getImageData(0, 0, 1, 1).data[3]
        ? resolveHitZone(x, y, 1, mirrored ? "left" : "right", hitZones)
        : null
    })
    return () => onHitTestChange(null)
  }, [onHitTestChange, mirrored, hitZones])
  return (
    <video
      ref={ref}
      muted
      playsInline
      aria-hidden
      data-pet-skin-root="media"
      preload="auto"
      onLoadedData={() => getPetSkinRuntime().markAssetRendered(key)}
      onEnded={onEnded}
      onError={onError}
      style={{
        width: props.size,
        height: props.size,
        objectFit: "contain",
        objectPosition: "center bottom",
      }}
    />
  )
}

interface Sequence {
  plan: MediaMotionPlan
  facing: string
  rotation: MediaRotation
  id: string
  cycle: number
  phase: "intro" | "main" | "ambient"
}

function chooseClip(
  manifest: MediaPackManifest,
  plan: MediaMotionPlan,
  facing: string,
  previous?: Sequence,
  extra?: string
): Sequence {
  const rotation = previous?.rotation ?? {}
  const choice =
    extra === "ambient"
      ? nextMediaChoice(rotation, extra, manifest.ambient, manifest.ambientWeights)
      : extra && manifest.states[extra]
        ? nextMediaChoice(rotation, extra, manifest.states[extra])
        : null
  const current = choice ?? nextMediaChoice(rotation, plan.pool, plan.ids)!
  return {
    plan,
    facing,
    ...current,
    cycle: (previous?.cycle ?? -1) + 1,
    phase: choice ? (extra === "ambient" ? "ambient" : "intro") : "main",
  }
}

function PlaybackSequence({
  asset,
  plan,
  props,
}: {
  asset: MediaSkinAsset
  plan: MediaMotionPlan
  props: PetSkinRenderProps
}) {
  const { manifest } = asset
  const runtime = getPetSkinRuntime()
  const key = `media:${asset.id}`
  const {
    onActionEnd,
    onCapabilitiesChange,
    onPlaybackChange,
    onHitTestChange,
    reducedMotion,
    lowPower,
    size,
  } = props
  const still = props.paused || reducedMotion
  const facing = props.locomotion?.facing ?? "right"
  const [sequence, setSequence] = useState(() =>
    chooseClip(
      manifest,
      plan,
      facing,
      undefined,
      !still && plan.state === "sleeping" ? "sleepStart" : undefined
    )
  )
  const { id, cycle, phase } = sequence
  const clip = manifest.clips[id]
  const [loaded, setLoaded] = useState<MediaFiles & { clipId: string }>()
  const [finished, setFinished] = useState(-1)
  const stopped = finished === cycle
  const switched = plan.key !== sequence.plan.key
  const turn = facing !== sequence.facing && plan.state === "idle" && manifest.states.turn
  if (switched || turn) {
    const extra = still
      ? undefined
      : plan.state === "sleeping"
        ? "sleepStart"
        : plan.state === "idle" && sequence.plan.state === "sleeping"
          ? "sleepEnd"
          : turn
            ? "turn"
            : undefined
    setSequence(chooseClip(manifest, plan, facing, sequence, extra))
  }
  const quiescent = useIdleQuiescence(
    props.state,
    props.oneShot,
    !!lowPower,
    !!(
      phase !== "main" ||
      props.speaking ||
      props.held ||
      props.previewClip ||
      plan.state === "falling" ||
      plan.state === "walking" ||
      still
    )
  )
  useEffect(() => {
    onCapabilitiesChange?.(mediaCapabilities(manifest), manifest.interactionCooldownMs)
  }, [manifest, onCapabilitiesChange])
  useEffect(() => {
    let active = true
    void asset
      .loadClip(id)
      .then((entries) => {
        if (active) setLoaded({ id: asset.id, entries, clipId: id })
      })
      .catch(() => {
        if (active) runtime.recordAssetFailure(key, "renderFailed")
      })
    return () => {
      active = false
    }
  }, [asset, id, runtime, key])
  const unsupportedTouch =
    (!!props.oneShot || plan.state === "walking") && plan.pool === "idle" && !props.previewClip
  useEffect(() => {
    if (unsupportedTouch) onActionEnd?.()
  }, [onActionEnd, unsupportedTouch])
  const substitute = plan.pool !== plan.state
  useEffect(() => {
    onPlaybackChange?.({
      clip: id,
      substitute,
      hitZones: manifest.hitZones,
      ...(clip.kind === "video"
        ? {}
        : { durationMs: mediaDurationMs(clip), stillFrame: clip.stillFrame ?? 0 }),
    })
  }, [onPlaybackChange, id, clip, substitute, manifest])
  const ambient = useEffectEvent(() =>
    setSequence((current) =>
      current.plan.key === plan.key && current.phase === "main"
        ? chooseClip(manifest, plan, facing, current, "ambient")
        : current
    )
  )
  const intervals = manifest.idleMicroIntervalsMs
  const range = lowPower
    ? intervals?.quiet
    : props.motionPreference === "full"
      ? intervals?.lively
      : undefined
  const baseIdle = manifest.clips[manifest.states.idle[0]]
  const ambientActive =
    !still &&
    plan.state === "idle" &&
    phase === "main" &&
    manifest.ambient.length > 0 &&
    (!manifest.ambientWeights || manifest.ambientWeights.some((weight) => weight > 0))
  useEffect(() => {
    if (!ambientActive) return
    const cadence = range ?? intervals?.normal
    let delay: number
    if (cadence) {
      const [min, max] = cadence
      delay = min + Math.random() * (max - min)
    } else if (baseIdle.kind === "video") {
      delay = lowPower ? 45000 + Math.random() * 45000 : 25000 + Math.random() * 20000
    } else {
      delay = mediaDurationMs(baseIdle) * (lowPower ? 8 : 4)
    }
    const timer = setTimeout(() => ambient(), delay)
    return () => clearTimeout(timer)
  }, [ambientActive, range, intervals, baseIdle, lowPower])
  const onEnded = () => {
    if (phase !== "main") {
      setSequence((current) =>
        current === sequence ? chooseClip(manifest, plan, facing, current) : current
      )
    } else if (!plan.repeat) {
      setFinished(cycle)
      if (props.oneShot || props.previewClip || plan.state === "walking") onActionEnd?.()
    } else {
      setSequence((current) =>
        current === sequence ? chooseClip(manifest, plan, facing, current) : current
      )
    }
  }
  const onError = () => runtime.recordAssetFailure(key, "renderFailed")
  if (!loaded) return <>{svgSkin.render({ ...props, oneShot: null, paused: true })}</>
  const waiting = loaded.clipId !== id
  const current = manifest.clips[loaded.clipId]
  const mirrored = !current.noMirror && facing === "left"
  const paused = props.paused || quiescent || stopped || waiting
  const hit = { mirrored, onHitTestChange, hitZones: manifest.hitZones }
  return (
    <div
      data-pet-skin="media"
      data-media-clip={loaded.clipId}
      data-pet-state={props.state}
      data-pet-substitute={substitute || undefined}
      style={{ width: size, height: size, transform: mirrored ? "scaleX(-1)" : undefined }}
    >
      {current.kind === "video" ? (
        <VideoClip
          asset={loaded}
          file={current.file}
          props={{ ...props, paused }}
          cycle={cycle}
          onEnded={onEnded}
          onError={onError}
          {...hit}
        />
      ) : (
        <MediaCanvas
          asset={loaded}
          clip={current}
          cycle={cycle}
          size={size}
          paused={paused}
          reducedMotion={reducedMotion}
          lowPower={lowPower}
          onEnded={onEnded}
          onError={onError}
          {...hit}
        />
      )}
    </div>
  )
}

function MediaSkinBoundary(props: PetSkinRenderProps) {
  const id = props.selection?.skinId === "media" ? props.selection.packId : undefined
  useEffect(() => {
    if (id) return subscribeMediaMirror()
  }, [id])
  const runtime = getPetSkinRuntime()
  useSyncExternalStore(runtime.subscribe, runtime.snapshotRevision, runtime.snapshotRevision)
  const generation = id ? runtime.retryGeneration(`media:${id}`) : 0
  const [loaded, setLoaded] = useState<{ id: string; generation: number; asset: MediaSkinAsset }>()
  useEffect(() => {
    let active = true
    if (!id) return
    void loadMediaSkinAsset(id)
      .then((asset) => {
        if (!active) return
        if (asset) setLoaded({ id, generation, asset })
        else runtime.recordAssetFailure(`media:${id}`, "modelMissing")
      })
      .catch(() => {
        if (active) runtime.recordAssetFailure(`media:${id}`, "renderFailed")
      })
    return () => {
      active = false
    }
  }, [id, generation, runtime])
  if (!id || runtime.assetDiagnostic(`media:${id}`))
    return <>{svgSkin.render({ ...props, selection: { skinId: "svg" } })}</>
  if (loaded?.id !== id || loaded.generation !== generation)
    return <>{svgSkin.render({ ...props, oneShot: null, paused: true })}</>
  const plan = planMediaMotion(loaded.asset.manifest, props)
  return (
    <PlaybackSequence key={`${id}:${generation}`} asset={loaded.asset} plan={plan} props={props} />
  )
}
export const mediaSkin: PetSkin = {
  id: "media",
  capabilities: PET_SKIN_CAPABILITIES.media,
  render: (props) => <MediaSkinBoundary {...props} />,
}
