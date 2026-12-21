"use client"

import { memo, useEffect, useRef } from "react"
import { cn } from "@/lib/utils"
import { useThemeCssVars } from "@/lib/appearance/use-theme-css-vars"
import { usePrefersReducedMotion } from "@/hooks/ui/use-media-query"

interface CanvasSimulationRichOutputProps {
  config?: Record<string, unknown> | null
  height?: number
  className?: string
}

// Stable module-level constants so the live-reader hook never resubscribes
// across renders.
const VAR_KEYS = ["--primary"] as const
const VAR_DEFAULTS: Record<(typeof VAR_KEYS)[number], string> = {
  "--primary": "#0ea5e9",
}

export const CanvasSimulationRichOutput = memo(function CanvasSimulationRichOutput({
  config,
  height = 260,
  className,
}: CanvasSimulationRichOutputProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  // Canvas 2D needs an actual color string (oklch / hex); `canvasSafe` flips
  // the legacy-WebView fallback so old engines without oklch get hex.
  const themeVars = useThemeCssVars(VAR_KEYS, VAR_DEFAULTS, { canvasSafe: true })
  const primary = themeVars["--primary"]
  const prefersReducedMotion = usePrefersReducedMotion()

  useEffect(() => {
    const canvas = canvasRef.current
    const context = canvas?.getContext("2d")
    if (!canvas || !context) {
      return
    }

    const amplitude = Number(config?.amplitude ?? 24)
    const frequency = Number(config?.frequency ?? 2)
    let frame = 0
    let rafId: number | null = null
    let visible = typeof document === "undefined" ? true : !document.hidden
    let inViewport = true

    const drawFrame = () => {
      frame += 1
      const { width, height: canvasHeight } = canvas
      context.clearRect(0, 0, width, canvasHeight)
      // Subtle motion-trail fade — neutral overlay, not theme-coupled.
      context.fillStyle = "rgba(15, 23, 42, 0.04)"
      context.fillRect(0, 0, width, canvasHeight)

      context.beginPath()
      context.lineWidth = 3
      context.strokeStyle = primary
      for (let x = 0; x <= width; x += 4) {
        const wave = Math.sin((x / width) * Math.PI * frequency + frame * 0.06)
        const y = canvasHeight / 2 + wave * amplitude
        if (x === 0) {
          context.moveTo(x, y)
        } else {
          context.lineTo(x, y)
        }
      }
      context.stroke()
    }

    if (prefersReducedMotion) {
      drawFrame()
      return
    }

    const stop = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId)
        rafId = null
      }
    }

    const renderFrame = () => {
      if (!visible || !inViewport) {
        rafId = null
        return
      }
      drawFrame()
      rafId = window.requestAnimationFrame(renderFrame)
    }

    const start = () => {
      if (rafId === null && visible && inViewport) {
        rafId = window.requestAnimationFrame(renderFrame)
      }
    }

    const onVisibility = () => {
      visible = !document.hidden
      if (visible) start()
      else stop()
    }
    document.addEventListener("visibilitychange", onVisibility)

    let io: IntersectionObserver | null = null
    if (typeof IntersectionObserver !== "undefined") {
      io = new IntersectionObserver((entries) => {
        inViewport = entries[entries.length - 1]?.isIntersecting ?? true
        if (inViewport) start()
        else stop()
      })
      io.observe(canvas)
    }

    start()
    return () => {
      stop()
      document.removeEventListener("visibilitychange", onVisibility)
      io?.disconnect()
    }
  }, [config, prefersReducedMotion, primary])

  return (
    <div
      className={cn(
        "overflow-hidden rounded-lg border border-border/60 bg-background/70 p-3",
        className
      )}
    >
      <canvas ref={canvasRef} width={640} height={height} className="h-full w-full rounded-md" />
    </div>
  )
})
