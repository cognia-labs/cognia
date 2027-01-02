// Renders a stored Live2D model onto a pixi.js canvas. Heavy deps (pixi.js + the
// Cubism engine) are never statically imported here — pixi is `await import`ed
// and the engine import lives inside `createLive2dLoader`, so this module stays
// out of the main bundle until the live2d skin actually renders.
//
// Lifecycle: a strict-mode-safe rAF ready gate (mirrors persona.tsx) defers init
// one frame so React's double-mount never spins up two WebGL contexts. The async
// init is guarded by a cancelled flag re-checked after every await; any failure
// reports a typed code via `onError` and renders nothing. Cleanup disposes the
// model (revoking object URLs via the loader) and destroys the pixi app.

"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import type { PetModelRow } from "@/lib/db/pet-models"
import { useLive2dModelRow } from "@/hooks/pet/use-active-live2d-model"
import { createLive2dLoader } from "@/lib/pet/live2d/loader"
import { ensureCubismCore } from "@/lib/pet/live2d/core-loader"
import { ONE_SHOT_KEYS } from "@/lib/pet/live2d/state-keys"
import { resolveLive2dFigureGroups, resolveLive2dPlan } from "@/lib/pet/live2d/state-mapping"
import { stillEmotionParams } from "@/lib/pet/live2d/param-emotion"
import { loadLive2dSkinAsset } from "@/lib/pet/skin-assets"
import { PET_SKIN_CAPABILITIES } from "@/lib/pet/skin-governance"
import { getPetSkinRuntime } from "@/lib/pet/skin-runtime"
import { extractMotionGroupCounts } from "@/lib/pet/live2d/manifest"
import { readBlobText } from "@/lib/pet/live2d/read-blob-text"
import type { Live2DManifest, Live2dCapabilities } from "@/lib/pet/live2d/types"
import {
  DEFAULT_LIVE2D_TRANSFORM,
  type Live2dMotionOverrides,
  type Live2dTransform,
  type PetSkinRenderProps,
} from "@cognia/plugin-contract/types/pet/index"
import { ensureLive2dPluginRegistered } from "@/lib/pet/live2d/register-plugin"
import { useIdleQuiescence } from "@/hooks/pet/use-idle-quiescence"
import { useLive2dMotion, type Live2dModelLike } from "./use-live2d-motion"
import { useLive2dLipSync, type Live2dLipSyncModel } from "./use-live2d-lip-sync"
import { useLive2dParamEmotion } from "./use-live2d-param-emotion"
import { useLive2dGaze } from "./use-live2d-gaze"
import {
  readLive2dParameterIds,
  live2dParameterRoleOf,
  resolveLive2dParameterMapping,
  type Live2dCoreParameterReader,
} from "@/lib/pet/live2d/parameter-mapping"
import type { Live2dParameterMapping } from "@cognia/plugin-contract/types/pet/index"

export interface Live2dCanvasProps extends PetSkinRenderProps {
  modelId: string
  previewStateOnce?: boolean
  /** Low-power mode: 30fps ticker cap (update + render) plus init-time
   * antialias off, `powerPreference: "low-power"`, and low-precision masks. */
  lowPower?: boolean
  /** Per-model user transform applied on top of the fit (normalized). */
  transform?: Live2dTransform
  /** Per-model state→motion/expression overrides. */
  motionOverrides?: Live2dMotionOverrides
  /** Draft per-model parameter mappings used by the configuration preview. */
  parameterMappingOverrides?: Live2dParameterMapping
  /** True while a reply is arriving — drives the lip-sync mouth flap. */
  speaking?: boolean
  /** Reports a typed failure so the boundary can degrade to the SVG skin. */
  onError?: (code: string) => void
}

/** A loaded pixi model exposing the bits the canvas positions + drives. */
interface PixiModelLike extends Live2dModelLike {
  width: number
  height: number
  anchor?: { set: (x: number, y: number) => void }
  position?: { set: (x: number, y: number) => void }
  scale?: { set: (x: number, y?: number) => void }
  hitTest?: (x: number, y: number) => string[]
  internalModel?: Live2dModelLike["internalModel"] &
    Live2dLipSyncModel["internalModel"] & {
      coreModel?: Live2dCoreParameterReader & {
        setParameterValueByIndex?: (index: number, value: number) => void
        getParameterValueByIndex?: (index: number) => number
        update?: () => void
      }
    }
}

interface PixiAppLike {
  stage: { addChild: (child: unknown) => void }
  renderer: { resize: (w: number, h: number) => void; gl?: WebGLRenderingContext }
  ticker: {
    stop: () => void
    start: () => void
    add: (fn: () => void, context?: unknown, priority?: number) => void
    remove: (fn: () => void, context?: unknown) => void
    maxFPS?: number
  }
  init: (opts: Record<string, unknown>) => Promise<void>
  render: () => void
  destroy: (removeView?: boolean, opts?: Record<string, unknown>) => void
}

/** Ticker caps: 60fps default, 30fps in low-power mode. */
const MAX_FPS_DEFAULT = 60
const MAX_FPS_LOW_POWER = 30
/** Deep-idle cap: after a quiet stretch of plain idle, breathing still reads
 * as alive at 12fps while the SVG skin's quiescence has long since hit zero
 * rAF — this is the Live2D equivalent (the ticker never quiesced before). */
const MAX_FPS_QUIESCENT = 12

/**
 * Cap the render resolution: past 2x the extra pixels are invisible on a
 * ~100-400px pet but quadruple the fill-rate on 200%-scaled Windows displays.
 */
const MAX_RESOLUTION = 2

/** pixi's UPDATE_PRIORITY.LOW — keeps the guarded render AFTER the model's
 * ticker update (the Automator adds at NORMAL), same slot pixi's own
 * auto-render uses. Mirrored numerically so pixi stays out of this module's
 * static graph. */
const RENDER_PRIORITY_LOW = -25

const useStrictModeSafeInit = () => {
  const [ready, setReady] = useState(false)
  useEffect(() => {
    const id = requestAnimationFrame(() => setReady(true))
    return () => {
      cancelAnimationFrame(id)
      setReady(false)
    }
  }, [])
  return ready
}

/**
 * Fit a model into a square box of `size` px, centered, then apply the user's
 * per-model transform (scale multiplier + offsets as canvas-size fractions).
 * Facing left mirrors the model by negating the X scale (the canvas buffer
 * stays untouched).
 * NOTE: `model.width/height` reflect the CURRENT scale, so the fit scale must
 * be derived from the unscaled bounds — read them with scale reset to 1.
 */
function fitModel(
  model: PixiModelLike,
  size: number,
  facing: "left" | "right" = "right",
  transform: Live2dTransform = DEFAULT_LIVE2D_TRANSFORM
): void {
  model.anchor?.set(0.5, 0.5)
  model.scale?.set(1, 1)
  const largest = Math.max(model.width, model.height)
  const scale = (largest > 0 ? size / largest : 1) * transform.scale
  model.scale?.set(facing === "left" ? -scale : scale, scale)
  model.position?.set(size / 2 + transform.offsetX * size, size / 2 + transform.offsetY * size)
}

export default function Live2dCanvas({
  modelId,
  state,
  oneShot,
  reducedMotion,
  size,
  locomotion,
  paused,
  lowPower = false,
  transform,
  motionOverrides,
  parameterMappingOverrides,
  speaking = false,
  lookTarget,
  held,
  previewClip,
  previewStateOnce,
  activity,
  onActionEnd,
  onHitTestChange,
  onCapabilitiesChange,
  onPlaybackChange,
  onError,
}: Live2dCanvasProps) {
  const ready = useStrictModeSafeInit()
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const appRef = useRef<PixiAppLike | null>(null)
  const drawRef = useRef<(() => boolean) | null>(null)
  const [model, setModel] = useState<PixiModelLike | null>(null)
  const [caps, setCaps] = useState<Live2dCapabilities>({
    motionGroups: [],
    expressionIds: [],
  })
  const figureGroups = useMemo(() => resolveLive2dFigureGroups(caps.motionGroups), [caps])
  // Account metadata reaches secondary windows through the pet asset projection.
  // Keep the loaded row only as the initial fallback; drafts still take priority.
  const savedModel = useLive2dModelRow(modelId)
  const [loadedModelRow, setLoadedModelRow] = useState<PetModelRow>()
  const customization = savedModel ?? loadedModelRow
  const assetTransform = customization?.transform
  const assetMotionOverrides = customization?.motionOverrides
  const activeMotions = motionOverrides ?? assetMotionOverrides
  const [parameterIds, setParameterIds] = useState<string[]>([])
  const assetParameterMapping = customization?.parameterMapping
  const parameterMapping = useMemo(
    () =>
      resolveLive2dParameterMapping(
        parameterIds,
        parameterMappingOverrides ?? assetParameterMapping
      ),
    [assetParameterMapping, parameterIds, parameterMappingOverrides]
  )

  const indices = useMemo(
    () => new Map(parameterIds.map((id, index) => [id, index])),
    [parameterIds]
  )
  const parameterModel = useMemo<Live2dLipSyncModel | null>(() => {
    const internal = model?.internalModel
    const core = internal?.coreModel
    if (!internal || !core?.setParameterValueByIndex) return model
    // Cubism resolves an ID by object identity. A string passed as an ID
    // creates a synthetic parameter that never affects a drawable.
    const write = core.setParameterValueByIndex.bind(core)
    return {
      internalModel: {
        on: internal.on?.bind(internal),
        off: internal.off?.bind(internal),
        coreModel: {
          setParameterValueById(id, value) {
            const index = indices.get(id)
            if (index !== undefined) write(index, value)
          },
        },
      },
    }
  }, [model, indices])

  useEffect(() => {
    if (!model || !onCapabilitiesChange) return
    const mapped =
      parameterIds.length > 0 && !!parameterModel?.internalModel?.coreModel?.setParameterValueById
    const actions = ONE_SHOT_KEYS.filter((shot) => {
      const plan = resolveLive2dPlan("idle", shot, caps, false, activeMotions)
      return plan.motionGroup !== undefined || plan.expressionId !== undefined
    })
    onCapabilitiesChange({
      ...PET_SKIN_CAPABILITIES.live2d,
      heldPose: !!figureGroups.held,
      locomotion: !!(figureGroups.falling || figureGroups.walking),
      walking: !!figureGroups.walking,
      gaze: mapped && Object.keys(parameterMapping).some((role) => role !== "mouthOpen"),
      speaking: mapped && !!parameterMapping.mouthOpen,
      oneShots: actions.length > 0,
      actions,
    })
  }, [
    model,
    onCapabilitiesChange,
    parameterIds,
    parameterModel,
    parameterMapping,
    caps,
    figureGroups,
    activeMotions,
  ])

  // Report errors through a ref so the async init closure doesn't capture a
  // stale callback and so changing `onError` never re-runs the heavy effect.
  const onErrorRef = useRef(onError)
  useEffect(() => {
    onErrorRef.current = onError
  }, [onError])

  // Same ref treatment for the antialias knob: only the value at init matters.
  const lowPowerRef = useRef(lowPower)
  useEffect(() => {
    lowPowerRef.current = lowPower
  }, [lowPower])

  useEffect(() => {
    if (!ready) return
    const canvas = canvasRef.current
    if (!canvas) return
    let cancelled = false
    let app: PixiAppLike | null = null
    let dispose: (() => void) | null = null
    let releaseContext: (() => void) | null = null
    const onContextLost = (event: Event) => {
      event.preventDefault()
      app?.ticker.stop()
      onErrorRef.current?.("contextLost")
    }
    canvas.addEventListener("webglcontextlost", onContextLost)

    async function init() {
      try {
        const asset = await loadLive2dSkinAsset(modelId)
        if (cancelled) return
        if (!asset) {
          onErrorRef.current?.("modelMissing")
          return
        }
        const { row, entries } = asset

        const coreReady = await ensureCubismCore()
        if (cancelled) return
        if (!coreReady) {
          onErrorRef.current?.("coreMissing")
          return
        }

        const { Application } = (await import("pixi.js")) as unknown as {
          Application: new () => PixiAppLike
        }
        if (cancelled) return
        // Register the Live2D render pipe with pixi BEFORE the renderer is built
        // by `init()`, so the engine doesn't lazily self-register and warn every
        // frame — under `next dev` that per-frame warning floods the forwarded
        // console buffer until the dev server OOMs. Best-effort: a registration
        // hiccup must not break rendering (the engine still lazy-registers).
        await ensureLive2dPluginRegistered().catch(() => {})
        if (cancelled) return
        // High-DPI: render at the device pixel ratio with autoDensity keeping
        // the CSS size logical. Antialias is an init-time-only knob — low-power
        // mode trades it away (a runtime toggle would rebuild the WebGL context).
        const instance = new Application()
        await instance.init({
          canvas,
          autoStart: false,
          width: size,
          height: size,
          backgroundAlpha: 0,
          antialias: !lowPowerRef.current,
          resolution:
            typeof window !== "undefined"
              ? Math.min(window.devicePixelRatio || 1, MAX_RESOLUTION)
              : 1,
          autoDensity: true,
          // Dual-GPU machines otherwise route the transparent-window WebGL
          // context to whatever the OS default is; be explicit both ways.
          powerPreference: lowPowerRef.current ? "low-power" : "high-performance",
        })
        if (cancelled) {
          instance.destroy(true, { children: true })
          return
        }
        app = instance
        appRef.current = app
        releaseContext = getPetSkinRuntime().track("webglContexts")

        // pixi auto-renders by adding `app.render` to the ticker (TickerPlugin,
        // LOW priority). Swap it for a guarded render: a throw inside the Live2D
        // engine's render loop — e.g. a texture whose GPU source was invalidated
        // by WebGL context loss ("null is not an object (evaluating
        // 'texture.source')") — fires every frame inside the ticker's rAF
        // callback, which neither the React error boundary (sync renders only)
        // nor the async-load `onError` path can catch. Catching it here halts the
        // runaway crash loop and degrades to the SVG skin via the same typed-code
        // channel as load failures.
        const draw = () => {
          try {
            instance.render()
            return true
          } catch {
            instance.ticker.stop()
            drawRef.current = null
            onErrorRef.current?.("renderFailed")
            return false
          }
        }
        drawRef.current = draw
        instance.ticker.remove(instance.render, instance)
        instance.ticker.add(draw, undefined, RENDER_PRIORITY_LOW)

        // The loader only reads `settingsPath` off the manifest; the remaining
        // resource paths are resolved from the entries at replace time, so a
        // minimal manifest reconstructed from the row is sufficient.
        const manifest: Live2DManifest = {
          kind: "modern",
          settingsPath: row.settingsPath,
          mocPath: "",
          texturePaths: [],
          motionGroups: row.motionGroups,
          expressionIds: row.expressionIds,
          motionPaths: [],
          expressionPaths: [],
          soundPaths: [],
          metadataPaths: [],
        }

        const loader = createLive2dLoader()
        const result = await loader.load({
          manifest,
          entries,
          modelOptions: {
            // Drive the Cubism update off the APP ticker instead of the
            // engine's default `Ticker.shared`: paused/reducedMotion (ticker
            // stop) and the low-power 30fps cap then govern the per-frame
            // CPU work (physics, deformers, parameters) too — on the shared
            // ticker that work runs uncapped forever, even hidden — and
            // update+render collapse into a single rAF loop.
            ticker: app.ticker,
            // The pet has its own hit-zone system (resolveHitZone); the
            // engine's global pointer listeners (hit-test per tap, focus
            // smoothing per pointermove) are pure overhead here.
            autoHitTest: false,
            autoFocus: false,
            // The pet draws at ~100-400px; sample a downscaled atlas instead
            // of the full-resolution art every frame. Threshold lowered from
            // the 4096 default so common 2048px atlases benefit too.
            textureOptions: { lod: "single-auto", lodTextureSizeThreshold: 1024 },
            // Low-power additionally skips the high-precision mask path
            // ('auto' can enable it on complex models); artifacts are
            // invisible at pet size.
            ...(lowPowerRef.current ? { useHighPrecisionMask: false } : {}),
          },
        })
        if (cancelled) {
          if (result.ok) result.dispose()
          return
        }
        if (!result.ok) {
          onErrorRef.current?.(result.code)
          return
        }

        dispose = result.dispose
        const loaded = result.model as PixiModelLike
        app.stage.addChild(loaded)
        // Motion counts per group power the "random index" override option;
        // read from the stored settings blob so legacy rows work too.
        let motionGroupCounts: Record<string, number> = {}
        try {
          const settingsEntry = entries.find((e) => e.path === row.settingsPath)
          if (settingsEntry) {
            motionGroupCounts = extractMotionGroupCounts(await readBlobText(settingsEntry.blob))
          }
        } catch {
          // Counts are best-effort — the hook falls back to index 0.
        }
        if (cancelled) {
          // The cleanup already ran: it disposed `dispose`/destroyed the app,
          // but this load finished after — drop the late state writes.
          return
        }
        setCaps({
          motionGroups: row.motionGroups.filter((group) => motionGroupCounts[group] !== 0),
          expressionIds: row.expressionIds,
          motionGroupCounts,
        })
        setLoadedModelRow(row)
        setParameterIds(readLive2dParameterIds(loaded.internalModel?.coreModel))
        setModel(loaded)
      } catch {
        if (!cancelled) onErrorRef.current?.("modelFailed")
      }
    }

    void init()

    return () => {
      cancelled = true
      setModel(null)
      canvas.removeEventListener("webglcontextlost", onContextLost)
      drawRef.current = null
      try {
        dispose?.()
      } catch {
        // Best-effort — disposing a half-built model must never throw on unmount.
      }
      try {
        app?.destroy(true, { children: true })
      } catch {
        // Same: pixi teardown is best-effort.
      }
      appRef.current = null
      releaseContext?.()
    }
    // `size` is intentionally omitted — resizing is handled by the resize effect
    // below so a slider drag doesn't tear down and rebuild the whole model.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, modelId])

  const facing = locomotion?.facing ?? "right"
  const movement = !oneShot && locomotion?.mode !== "resting" ? locomotion?.mode : undefined
  const figureMode = previewClip ? undefined : held ? "held" : movement
  const figureGroup = figureMode && figureGroups[figureMode]
  const substitute = !!figureMode && !figureGroup
  const still = reducedMotion || Boolean(paused) || substitute
  const stillState = still ? state : null

  // Resize + re-fit on size/facing/transform change without rebuilding the
  // model — this is what makes the transform editor's live preview cheap.
  useEffect(() => {
    const app = appRef.current
    if (!app || !model) return
    app.renderer.resize(size, size)
    fitModel(model, size, facing, transform ?? assetTransform)
    const core = model.internalModel?.coreModel
    if (
      stillState &&
      core?.update &&
      core.getParameterValueByIndex &&
      core.setParameterValueByIndex
    ) {
      const previous = new Map<number, number>()
      for (const write of stillEmotionParams(stillState)) {
        const role = live2dParameterRoleOf(write.id)
        const index = indices.get(role ? parameterMapping[role] : write.id)
        if (index === undefined) continue
        if (!previous.has(index)) previous.set(index, core.getParameterValueByIndex(index))
        core.setParameterValueByIndex(index, write.value)
      }
      // Commit the pose to the drawable vertices, then restore the rig that
      // the next motion will start from, just as Cubism does on a live frame.
      core.update()
      for (const [index, value] of previous) core.setParameterValueByIndex(index, value)
    }
    const canvas = canvasRef.current
    if (!canvas || !drawRef.current?.()) return
    getPetSkinRuntime().markAssetRendered(`live2d:${modelId}`)
    // WebGL can discard its drawing buffer as soon as this frame is presented.
    try {
      getPetSkinRuntime().publishSnapshot(`live2d:${modelId}`, canvas.toDataURL("image/png"))
    } catch {
      // A snapshot is an optimization; rendering remains live if capture fails.
    }
  }, [
    size,
    model,
    modelId,
    facing,
    transform,
    assetTransform,
    stillState,
    indices,
    parameterMapping,
  ])

  useEffect(() => {
    const gl = appRef.current?.renderer.gl
    if (!model || !gl || !onHitTestChange) return
    const pixel = new Uint8Array(4)
    onHitTestChange((x, y) => {
      if (x < 0 || y < 0 || x >= 1 || y >= 1 || !drawRef.current?.()) return null
      gl.readPixels(
        Math.floor(x * gl.drawingBufferWidth),
        gl.drawingBufferHeight - 1 - Math.floor(y * gl.drawingBufferHeight),
        1,
        1,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        pixel
      )
      if (pixel[3] === 0) return null
      const areas = model.hitTest?.(x * size, y * size).join(" ") ?? ""
      if (/head|face|eye|ear|hair/i.test(areas)) return "head"
      if (/tail/i.test(areas)) return "tail"
      if (/belly|tummy|abdomen/i.test(areas)) return "belly"
      return "body"
    })
    return () => onHitTestChange(null)
  }, [model, size, onHitTestChange])

  // Reduced motion / paused (hidden window, minimized widget) stops the ticker.
  useEffect(() => {
    const app = appRef.current
    if (!app || !model || !drawRef.current) return
    if (still) app.ticker.stop()
    else app.ticker.start()
  }, [still, model])

  useEffect(() => {
    if (!model || still) return
    return getPetSkinRuntime().track("tickers")
  }, [model, still])

  // FPS cap follows the low-power setting live (unlike antialias), dropping
  // further after a quiet idle stretch (same trigger as the SVG skin's
  // quiescence) — the Cubism update + render both ride this ticker. Speaking
  // keeps the full rate: the lip sync rides the same ticker.
  const quiescent = useIdleQuiescence(
    state,
    oneShot,
    lowPower,
    speaking || Boolean(previewClip || figureGroup)
  )
  useEffect(() => {
    const app = appRef.current
    if (!app) return
    app.ticker.maxFPS = quiescent
      ? MAX_FPS_QUIESCENT
      : lowPower
        ? MAX_FPS_LOW_POWER
        : MAX_FPS_DEFAULT
  }, [lowPower, quiescent, model])

  useLive2dMotion(model, state, oneShot, caps, still, activeMotions, {
    onActionEnd,
    onPlaybackChange,
    previewClip,
    previewStateOnce,
    activity,
    figureMode,
    figureGroup,
    onFigureGroupUnavailable(group) {
      setCaps((current) => ({
        ...current,
        motionGroups: current.motionGroups.filter((name) => name !== group),
      }))
    },
  })

  // Ambient head/eye envelopes for the idle-collapsed AI states
  // (thinking/waiting/review) — skipped while paused (no frames fire).
  useLive2dParamEmotion(
    parameterModel,
    state,
    oneShot,
    still || Boolean(previewClip || figureGroup),
    parameterMapping
  )

  // Mouth flap while a reply arrives. Skip when paused (ticker stopped → no frames)
  // so we don't register a handler that can never fire.
  useLive2dLipSync(
    parameterModel,
    speaking && !previewClip && !figureGroup,
    still,
    undefined,
    parameterMapping.mouthOpen ?? null
  )

  const modelLookTarget = useMemo(
    () => (facing === "left" && lookTarget ? { ...lookTarget, x: -lookTarget.x } : lookTarget),
    [facing, lookTarget]
  )
  useLive2dGaze(
    parameterModel,
    modelLookTarget,
    parameterMapping,
    state === "idle" &&
      oneShot === null &&
      !previewClip &&
      (locomotion?.mode ?? "resting") === "resting" &&
      !held &&
      !reducedMotion &&
      !paused
  )

  return (
    <canvas
      ref={canvasRef}
      data-pet-skin-root="live2d"
      style={{
        width: size,
        height: size,
        transform: substitute && figureMode === "held" ? "rotate(7deg) translateY(3%)" : undefined,
      }}
    />
  )
}
