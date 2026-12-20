"use client"

// Declarative composer decoration overlay mounted once inside
// `ComposerFusedWrapper` (`components/chat/composer.tsx`).
//
// Pure & store-free: reads active decoration metadata from the unified
// `composer-decoration-registry` (built-in `"glacier-frost"` + plugin
// `manifest.composerDecorations[]`) and receives the user's `seasonalEffects`
// / `highContrast` / `onToggleHideSnow` props from its host wrapper, so it
// never duplicates store subscriptions or breaks Storybook/isolation.
//
//   - Layer 1: Corner art (`corners.topRight`, `corners.bottomLeft`) clipped
//     to the composer's border radius (`pointer-events: none`).
//   - Layer 2: Top-rim cap (`topRimCap`, e.g. snowdrift) seated flush on the
//     composer's top edge, optionally scaling subtly with session context usage.
//   - Layer 3: Composer-local particle snowfall canvas (reusing
//     `ambient-particle-sim.ts` + `effect-renderer.ts`) with a hover-reveal
//     "Hide snow / Show snow" button.

import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react"
import { useTheme } from "next-themes"
import { useTranslations } from "next-intl"
import { SnowflakeIcon, SparklesIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useFlowMotion } from "@/components/chat/motion/motion-reveal"
import { ensureBootCapability } from "@/lib/boot/capabilities"
import {
  listComposerDecorations,
  subscribeComposerDecorations,
} from "@/lib/appearance/composer-decoration-registry"
import {
  computeSnowdriftScale,
  createAmbientSim,
  renderAmbientFrame,
  resizeAmbientSim,
  type AmbientSimConfig,
} from "@/lib/appearance/effects/ambient-particle-sim"
import {
  DEFAULT_SEASONAL_EFFECTS,
  type ComposerDecorationDef,
  type SeasonalEffectsSettings,
} from "@cognia/plugin-contract/types/appearance/index"

const MAX_FRAME_SEC = 0.064
const EMPTY_DECORATIONS: ComposerDecorationDef[] = []
const getServerDecorations = () => EMPTY_DECORATIONS

export interface ComposerDecorationLayerProps {
  /** User seasonal-effects preference slice from settings. */
  seasonalEffects?: Partial<SeasonalEffectsSettings> | null
  /** Current High Contrast setting (`"off" | "light" | "dark"`). */
  highContrast?: "off" | "light" | "dark"
  /** Toggle callback invoked when the user clicks the hover "Hide/Show snow" pill. */
  onToggleHideSnow?: (nextHidden: boolean) => void
  /** Outer composer corner radius in px, used to clip corner frost accurately. */
  radiusPx: number
  /** Active session context occupancy (`0..1`), when known, for `scaleWithContext`. */
  contextFraction?: number | null
  /** Suppress the top-rim cap when an explicit host deck/notice is fused above. */
  suppressTopCap?: boolean
}

/**
 * Resolve the active composer decoration's subtle focus-within halo color for
 * the current theme variant, or `undefined` when inactive / under High Contrast.
 */
export function useComposerDecorationGlow(
  seasonalEffects: Partial<SeasonalEffectsSettings> | null | undefined,
  highContrast: "off" | "light" | "dark" = "off"
): string | undefined {
  const { resolvedTheme } = useTheme()
  const decorations = useSyncExternalStore(
    subscribeComposerDecorations,
    listComposerDecorations,
    getServerDecorations
  )

  const merged = { ...DEFAULT_SEASONAL_EFFECTS, ...(seasonalEffects ?? {}) }
  if (!merged.enabled || !merged.composerDecorationId) return undefined
  if (highContrast === "light" || highContrast === "dark") return undefined

  const decoration = decorations.find((item) => item.id === merged.composerDecorationId)
  if (!decoration?.focusGlowColor) return undefined
  const variant: "light" | "dark" = resolvedTheme === "light" ? "light" : "dark"
  return decoration.focusGlowColor[variant]
}

export function ComposerDecorationLayer({
  seasonalEffects,
  highContrast = "off",
  onToggleHideSnow,
  radiusPx,
  contextFraction,
  suppressTopCap = false,
}: ComposerDecorationLayerProps) {
  const t = useTranslations("settings.appearance.seasonal")
  const { resolvedTheme } = useTheme()
  const { reduce } = useFlowMotion()
  const canvasRef = useRef<HTMLCanvasElement | null>(null)

  const decorations = useSyncExternalStore(
    subscribeComposerDecorations,
    listComposerDecorations,
    getServerDecorations
  )

  const merged = { ...DEFAULT_SEASONAL_EFFECTS, ...(seasonalEffects ?? {}) }
  const decoration = merged.composerDecorationId
    ? decorations.find((item) => item.id === merged.composerDecorationId)
    : undefined

  useEffect(() => {
    if (merged.enabled && merged.composerDecorationId?.startsWith("plugin-") && !decoration) {
      void ensureBootCapability("plugin-runtime").catch(() => undefined)
    }
  }, [merged.enabled, merged.composerDecorationId, decoration])

  const isHighContrast = highContrast === "light" || highContrast === "dark"
  const active = merged.enabled && Boolean(decoration) && !isHighContrast
  const variant: "light" | "dark" = resolvedTheme === "light" ? "light" : "dark"
  const snowVisible = active && !merged.hideComposerSnow
  const particlesActive = Boolean(snowVisible && decoration?.localParticles && !reduce)

  // Keep live render params in a ref so slider/theme updates adjust smoothly
  // without restarting the rAF loop or teleporting snowflakes.
  const renderParamsRef = useRef<{
    config: AmbientSimConfig
    color: string
    opacityScale: number
  } | null>(null)
  // Written after commit (not during render) and before the passive effect
  // below starts the loop; no deps so every render's params are picked up.
  useLayoutEffect(() => {
    if (!decoration?.localParticles) return
    const lp = decoration.localParticles
    renderParamsRef.current = {
      config: {
        mode: "composer-local",
        preset: lp.preset,
        intensity: (lp.intensity ?? 1) * merged.intensity,
        flankPx: 22,
        roofOffsetFromBottomPx: 20,
      },
      color: lp.color?.[variant] ?? (variant === "dark" ? "#e6f5ff" : "#5da8dc"),
      opacityScale: variant === "dark" ? 0.92 : 0.78,
    }
  })

  const decorationId = decoration?.id ?? null

  useEffect(() => {
    const canvas = canvasRef.current
    if (!particlesActive || !decorationId || !canvas) return
    const ctx = canvas.getContext("2d")
    if (!ctx) return

    const sim = createAmbientSim(400, 136)

    const resize = () => {
      const rect = canvas.getBoundingClientRect()
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      const width = Math.max(1, Math.round(rect.width || 400))
      const height = Math.max(1, Math.round(rect.height || 136))
      canvas.width = Math.round(width * dpr)
      canvas.height = Math.round(height * dpr)
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      resizeAmbientSim(sim, width, height)
    }
    resize()

    let ro: ResizeObserver | null = null
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(resize)
      ro.observe(canvas)
    }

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
      ro?.disconnect()
      window.removeEventListener("resize", resize)
      document.removeEventListener("visibilitychange", onVisibility)
      ctx.clearRect(0, 0, sim.width, sim.height)
    }
  }, [particlesActive, decorationId])

  if (!active || !decoration) return null

  const topCap = decoration.topRimCap
  const driftScale = topCap
    ? computeSnowdriftScale(
        contextFraction,
        Boolean(topCap.scaleWithContext && merged.scaleSnowdriftWithContext)
      )
    : 1
  const allowHoverHide = decoration.localParticles?.allowHoverHide !== false

  return (
    <>
      {/* Layer 1: Corner art clipped cleanly to the composer card radius */}
      {decoration.corners ? (
        <div
          aria-hidden="true"
          data-testid="composer-corner-frost"
          className="pointer-events-none absolute inset-0 z-[1] overflow-hidden select-none"
          style={{ borderRadius: `${radiusPx}px` }}
        >
          {decoration.corners.topRight ? (
            // eslint-disable-next-line @next/next/no-img-element -- static data URL or contained plugin asset
            <img
              src={decoration.corners.topRight[variant]}
              alt=""
              aria-hidden="true"
              className="pointer-events-none absolute top-0 right-0 select-none"
              style={{
                width: `${decoration.corners.topRight.width}px`,
                height: `${decoration.corners.topRight.height}px`,
              }}
            />
          ) : null}
          {decoration.corners.bottomLeft ? (
            // eslint-disable-next-line @next/next/no-img-element -- static data URL or contained plugin asset
            <img
              src={decoration.corners.bottomLeft[variant]}
              alt=""
              aria-hidden="true"
              className="pointer-events-none absolute bottom-0 left-0 select-none"
              style={{
                width: `${decoration.corners.bottomLeft.width}px`,
                height: `${decoration.corners.bottomLeft.height}px`,
              }}
            />
          ) : null}
        </div>
      ) : null}

      {/* Layer 2: Top-rim snowdrift / cap seated flush on the composer top edge */}
      {topCap && snowVisible && !suppressTopCap ? (
        <div
          aria-hidden="true"
          data-testid="composer-top-rim-cap"
          className="pointer-events-none absolute z-10 origin-bottom transition-transform duration-200 select-none"
          style={{
            left: `${topCap.insetPx ?? 10}px`,
            right: `${topCap.insetPx ?? 10}px`,
            top: `${-(topCap.heightPx - 6)}px`,
            height: `${topCap.heightPx}px`,
            transform: `scaleY(${driftScale})`,
          }}
        >
          {/* eslint-disable-next-line @next/next/no-img-element -- static data URL or contained plugin asset */}
          <img
            src={topCap[variant]}
            alt=""
            aria-hidden="true"
            className="h-full w-full object-fill"
          />
        </div>
      ) : null}

      {/* Layer 3: Local snowfall canvas above the composer */}
      {particlesActive ? (
        <canvas
          ref={canvasRef}
          aria-hidden="true"
          data-testid="composer-local-snow-canvas"
          className="pointer-events-none absolute -top-[116px] -right-[22px] -left-[22px] z-[9] h-[136px] w-[calc(100%+44px)] select-none"
        />
      ) : null}

      {/* Hover-reveal Hide snow / Show snow pill (Antigravity signature control).
          When hidden on fine-pointer desktops the button stays pointer-events-none
          so clicks above the composer pass through to chat messages; hover over
          the composer (or touch devices via hover:none) enables interaction cleanly. */}
      {decoration.localParticles && allowHoverHide && onToggleHideSnow ? (
        <div className="pointer-events-none absolute -top-10 right-0 z-20 flex h-10 items-start justify-end pt-1 pr-1 group-hover/composer:pointer-events-auto">
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={() => onToggleHideSnow(!merged.hideComposerSnow)}
            data-testid="composer-snow-toggle"
            aria-label={merged.hideComposerSnow ? t("showSnow") : t("hideSnow")}
            className={
              merged.hideComposerSnow
                ? "pointer-events-auto h-6 gap-1 rounded-full bg-popover/85 px-2.5 text-[11px] opacity-85 backdrop-blur-sm transition-opacity hover:opacity-100"
                : "pointer-events-none h-6 gap-1 rounded-full bg-popover/85 px-2.5 text-[11px] opacity-0 backdrop-blur-sm transition-opacity group-hover/composer:pointer-events-auto group-hover/composer:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-80"
            }
          >
            {merged.hideComposerSnow ? (
              <SparklesIcon className="size-3" aria-hidden="true" />
            ) : (
              <SnowflakeIcon className="size-3" aria-hidden="true" />
            )}
            <span>{merged.hideComposerSnow ? t("showSnow") : t("hideSnow")}</span>
          </Button>
        </div>
      ) : null}
    </>
  )
}
