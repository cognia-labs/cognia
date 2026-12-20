"use client"

// Full-viewport ambient seasonal particle layer (snowfall, petals, stardust,
// rain). Consumes the unified `ambient-effect-registry` (built-in `"glacier-snowfall"`
// + plugin-contributed `manifest.ambientEffects[]`) and paints through the
// shared particle primitives in `lib/appearance/cursor/effects/effect-renderer.ts`.
//
// Stands down cleanly when disabled, under High Contrast, under reduced motion
// (`useFlowMotion()`), on secondary overlay windows (pet / island), or while
// the document is hidden.

import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react"
import { useTheme } from "next-themes"
import { useFlowMotion } from "@/components/chat/motion/motion-reveal"
import { useSettingsStore } from "@/stores/settings"
import { ensureBootCapability } from "@/lib/boot/capabilities"
import { getWindowRole, isSecondaryOverlayRole } from "@/lib/platform/window-role"
import {
  listAmbientEffects,
  subscribeAmbientEffects,
} from "@/lib/appearance/ambient-effect-registry"
import {
  createAmbientSim,
  renderAmbientFrame,
  resizeAmbientSim,
  type AmbientSimConfig,
} from "@/lib/appearance/effects/ambient-particle-sim"
import {
  DEFAULT_SEASONAL_EFFECTS,
  type AmbientEffectDef,
} from "@cognia/plugin-contract/types/appearance/index"

const MAX_FRAME_SEC = 0.064
const EMPTY_EFFECTS: AmbientEffectDef[] = []
const getServerEffects = () => EMPTY_EFFECTS

export function AmbientEffectLayer() {
  const seasonal = useSettingsStore((s) => s.settings?.seasonalEffects)
  const highContrast = useSettingsStore((s) => s.settings?.a11y?.highContrast ?? "off")
  const { resolvedTheme } = useTheme()
  const { reduce } = useFlowMotion()
  const canvasRef = useRef<HTMLCanvasElement | null>(null)

  const effects = useSyncExternalStore(
    subscribeAmbientEffects,
    listAmbientEffects,
    getServerEffects
  )

  const merged = { ...DEFAULT_SEASONAL_EFFECTS, ...(seasonal ?? {}) }
  const effect = merged.ambientEffectId
    ? effects.find((item) => item.id === merged.ambientEffectId)
    : undefined

  // Request lazy plugin-runtime boot if the user persisted a plugin ambient effect.
  useEffect(() => {
    if (merged.enabled && merged.ambientEffectId?.startsWith("plugin-") && !effect) {
      void ensureBootCapability("plugin-runtime").catch(() => undefined)
    }
  }, [merged.enabled, merged.ambientEffectId, effect])

  const isSecondaryWindow = typeof window !== "undefined" && isSecondaryOverlayRole(getWindowRole())
  const isHighContrast = highContrast === "light" || highContrast === "dark"
  const active =
    merged.enabled && Boolean(effect) && !reduce && !isHighContrast && !isSecondaryWindow

  const variant: "light" | "dark" = resolvedTheme === "light" ? "light" : "dark"

  // Keep live render params in a ref so dragging the intensity slider or
  // switching light/dark mode updates particles smoothly without recreating
  // the simulation and teleporting live flakes.
  const renderParamsRef = useRef<{
    config: AmbientSimConfig
    color: string
    opacityScale: number
  } | null>(null)
  // Written after commit (not during render) and before the passive effect
  // below starts the loop; no deps so every render's params are picked up.
  useLayoutEffect(() => {
    if (!effect) return
    renderParamsRef.current = {
      config: {
        mode: "viewport-ambient",
        preset: effect.preset,
        shape: effect.shape,
        intensity: (effect.intensity ?? 1) * merged.intensity,
        centerColumnCalm: effect.centerColumnCalm ?? 0.58,
      },
      color: effect.color?.[variant] ?? (variant === "dark" ? "#dff2ff" : "#5ca5d6"),
      opacityScale: variant === "dark" ? 1 : 0.85,
    }
  })

  const effectId = effect?.id ?? null

  useEffect(() => {
    const canvas = canvasRef.current
    if (!active || !effectId || !canvas) return
    const ctx = canvas.getContext("2d")
    if (!ctx) return

    const sim = createAmbientSim(window.innerWidth || 1, window.innerHeight || 1)

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      const width = Math.max(1, window.innerWidth)
      const height = Math.max(1, window.innerHeight)
      canvas.width = Math.round(width * dpr)
      canvas.height = Math.round(height * dpr)
      canvas.style.width = `${width}px`
      canvas.style.height = `${height}px`
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      resizeAmbientSim(sim, width, height)
    }
    resize()

    let raf = 0
    let lastTime = 0

    const frame = (now: number) => {
      if (document.hidden) {
        raf = 0
        lastTime = 0
        return
      }
      const params = renderParamsRef.current
      if (!params) {
        raf = 0
        return
      }
      const dtSec = lastTime === 0 ? 0.016 : Math.min((now - lastTime) / 1000, MAX_FRAME_SEC)
      lastTime = now
      renderAmbientFrame(
        ctx,
        sim,
        params.config,
        params.color,
        dtSec,
        now / 1000,
        params.opacityScale
      )
      raf = requestAnimationFrame(frame)
    }

    const start = () => {
      if (raf !== 0 || document.hidden) return
      lastTime = 0
      raf = requestAnimationFrame(frame)
    }

    const onVisibility = () => {
      if (document.hidden) {
        if (raf !== 0) {
          cancelAnimationFrame(raf)
          raf = 0
        }
        lastTime = 0
      } else {
        start()
      }
    }

    window.addEventListener("resize", resize)
    document.addEventListener("visibilitychange", onVisibility)
    start()

    return () => {
      if (raf !== 0) cancelAnimationFrame(raf)
      window.removeEventListener("resize", resize)
      document.removeEventListener("visibilitychange", onVisibility)
      ctx.clearRect(0, 0, sim.width, sim.height)
    }
  }, [active, effectId])

  if (!active || !effect) return null

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      data-testid="ambient-effect-layer"
      data-ambient-effect={effect.id}
      className="pointer-events-none fixed inset-0 z-[5] select-none"
    />
  )
}
