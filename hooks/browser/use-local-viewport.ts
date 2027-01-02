"use client"

/**
 * Keeps a local-runtime page the size of the box its screencast is drawn in.
 *
 * The page itself is resized, rather than a fixed desktop viewport letterboxed.
 * What is measured is the available box, independently of the frame's intrinsic
 * size.
 */

import { useEffect, type RefObject } from "react"

import type { FrameCanvas } from "@/components/browser/local-browser-surface"
import { localBrowser } from "@/lib/browser/local-client"
import {
  createLocalViewportScheduler,
  type LocalViewportResult,
} from "@/lib/browser/local-viewport-scheduler"

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value))

export function useLocalViewport({
  viewportRef,
  canvas: { requestViewport, applyViewport },
  sessionId,
  pageId,
  enabled,
  fitToWidth,
  onError,
}: {
  viewportRef: RefObject<HTMLElement | null>
  canvas: Pick<FrameCanvas, "requestViewport" | "applyViewport">
  sessionId: string | null
  pageId: string | null | undefined
  /** False while the page cannot answer, such as behind a native dialog. */
  enabled: boolean
  fitToWidth: boolean
  /** Must be stable: a new one starts the measuring over. */
  onError: (error: unknown) => void
}): void {
  useEffect(() => {
    const element = viewportRef.current
    if (!enabled || !sessionId || !pageId || !element) return
    const scheduler = createLocalViewportScheduler({
      sessionId,
      resize: (viewport, synchronizeFrame) =>
        localBrowser.rpc<LocalViewportResult>("browser.emulate", {
          sessionId,
          pageId,
          viewport,
          ...(synchronizeFrame ? { synchronizeFrame: true } : {}),
        }),
      onRequest: requestViewport,
      onApplied: applyViewport,
      onError,
    })
    const measure = () => {
      const { clientWidth: width, clientHeight: height } = element
      scheduler.update(
        width > 0 && height > 0
          ? {
              width: clamp(Math.round(width), 1, 8192),
              height: clamp(Math.round(height), 1, 8192),
              deviceScaleFactor: clamp(window.devicePixelRatio || 1, 0.5, 4),
              fitToWidth,
            }
          : null
      )
    }
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    // Moving the window to another display can change density without size.
    let densityQuery: MediaQueryList
    const watchDensity = () => {
      densityQuery?.removeEventListener("change", densityChanged)
      densityQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`)
      densityQuery.addEventListener("change", densityChanged)
    }
    const densityChanged = () => {
      measure()
      watchDensity()
    }
    watchDensity()
    window.addEventListener("resize", measure)
    measure()
    return () => {
      scheduler.dispose()
      observer.disconnect()
      densityQuery.removeEventListener("change", densityChanged)
      window.removeEventListener("resize", measure)
    }
  }, [viewportRef, enabled, sessionId, pageId, fitToWidth, requestViewport, applyViewport, onError])
}
