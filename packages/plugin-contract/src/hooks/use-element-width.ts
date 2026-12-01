"use client"

import { useEffect, useRef, useState, type RefObject } from "react"
import { useIsomorphicLayoutEffect } from "./use-isomorphic-layout-effect"

interface Binding {
  el: HTMLElement
  layoutKey: unknown
  measure: () => void
  release: () => void
}

/**
 * Tracks the rendered width (in px) of the element behind `ref`. Measures
 * synchronously on mount (before paint, so callers can pick a layout without
 * a visible flash) and again on every ResizeObserver tick.
 *
 * Returns `0` until the ref is attached — callers should treat `0` as
 * "not yet measured" and avoid switching layouts on it.
 *
 * The ref is re-checked after every commit, not only on mount: a component
 * that renders `null` first (`if (!mounted) return null`, a loading branch, a
 * media-query fork) has a `null` ref at its first commit, and a one-shot
 * mount effect would then never observe the element that shows up on the
 * next render. The title bar sized its column outlets from exactly such refs
 * and came up 16px–256px wrong after a hard reload until something happened
 * to remount. Re-checking is one identity comparison per render; the
 * observer is only rebuilt when the element actually changes.
 * An optional layout key requests a synchronous remeasurement when a known
 * layout change must settle before ResizeObserver's next delivery.
 */
export function useElementWidth(
  ref: RefObject<HTMLElement | null>,
  layoutKey?: unknown,
  quantize?: (width: number) => number
): number {
  const [width, setWidth] = useState(0)
  const lastWidthRef = useRef(0)
  const bound = useRef<Binding | null>(null)
  const quantizeRef = useRef(quantize)

  useIsomorphicLayoutEffect(() => {
    quantizeRef.current = quantize
    const el = ref.current
    if ((bound.current?.el ?? null) === el) {
      // A known layout commit can resize the element before ResizeObserver
      // delivers. Resolve responsive branches in that commit, before capture.
      if (bound.current && !Object.is(bound.current.layoutKey, layoutKey)) {
        bound.current.layoutKey = layoutKey
        bound.current.measure()
      }
      return
    }

    bound.current?.release()
    bound.current = null

    if (!el) {
      if (lastWidthRef.current !== 0) {
        lastWidthRef.current = 0
        setWidth(0)
      }
      return
    }

    const measure = () => {
      const raw = el.getBoundingClientRect().width
      const next = quantizeRef.current ? quantizeRef.current(raw) : raw
      if (Math.abs(lastWidthRef.current - next) < 0.5) return
      lastWidthRef.current = next
      setWidth(next)
    }

    measure()

    let observer: ResizeObserver | undefined
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(measure)
      observer.observe(el)
    } else {
      window.addEventListener("resize", measure)
    }

    bound.current = {
      el,
      layoutKey,
      measure,
      release: () => {
        if (observer) observer.disconnect()
        else window.removeEventListener("resize", measure)
      },
    }
  })

  useEffect(
    () => () => {
      bound.current?.release()
      bound.current = null
    },
    []
  )

  return width
}
