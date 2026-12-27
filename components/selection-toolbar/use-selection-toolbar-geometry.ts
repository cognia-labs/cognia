"use client"

/**
 * Sizes, places and shows the toolbar's native window from what is inside it.
 *
 * The page measures and Rust follows. Three things are kept apart, because
 * only the first is allowed to move the window: the box the window needs (the
 * widest state hovering can reach, so hovering never resizes it), the rects
 * that count as "inside the toolbar" when the user clicks (the state being
 * animated *to*, never a frame on the way), and the animation itself.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { usePrefersReducedMotion } from "@/hooks/ui/use-media-query"
import { useStableCallback } from "@/hooks/ui/use-stable-callback"

import {
  finishSelectionToolbar,
  resizeSelectionToolbar,
  revealSelectionToolbar,
  SELECTION_SHADOW_PAD,
  type SelectionAnchorRect,
  type SelectionToolbarPlacement,
} from "@/lib/tauri/selection-toolbar"

/**
 * How long to wait before making the window smaller. The content's own
 * collapse is still playing, and resizing first would crop it mid-flight.
 */
const SHRINK_SETTLE_MS = 220
/** Native calls fail when a display changes or the window is being rebuilt. */
const NATIVE_ATTEMPTS = 3
const NATIVE_RETRY_MS = 150

/** Marks the ghost row that shows the state the action row is in, or animating to. */
export const GHOST_CURRENT_ATTRIBUTE = "data-ghost-current"

interface WindowPlan {
  candidateId: string
  width: number
  height: number
  hitRects: SelectionAnchorRect[]
}

export interface SelectionToolbarGeometryHandles {
  /** Wraps everything the window must contain: the capsule and any open menu. */
  shellRef: React.RefObject<HTMLDivElement | null>
  /** The opaque pill, or the card shown instead of it. The primary hit target. */
  capsuleRef: React.RefObject<HTMLDivElement | null>
  /** The open menu. A sibling of the capsule, so it needs a hit rect of its own. */
  panelRef: React.RefObject<HTMLElement | null>
  /**
   * An invisible copy of the action row in every state hovering can put it in.
   * Its width is the widest of them, and the row marked with
   * {@link GHOST_CURRENT_ATTRIBUTE} is where the capsule will come to rest.
   */
  ghostRef: React.RefObject<HTMLDivElement | null>
  placement: SelectionToolbarPlacement
  /** Whether the window is on screen for this candidate. */
  shown: boolean
  remeasure: () => void
}

function toHitRect(element: HTMLElement | null): SelectionAnchorRect | null {
  const rect = element?.getBoundingClientRect()
  if (!rect || (rect.width === 0 && rect.height === 0)) return null
  // The window has no frame, so viewport and window coordinates are the same.
  return {
    x: Math.round(rect.left),
    y: Math.round(rect.top),
    width: Math.ceil(rect.width),
    height: Math.ceil(rect.height),
  }
}

function samePlan(a: WindowPlan | null, b: WindowPlan): boolean {
  return (
    a?.candidateId === b.candidateId &&
    a.width === b.width &&
    a.height === b.height &&
    a.hitRects.length === b.hitRects.length &&
    a.hitRects.every((rect, index) => {
      const other = b.hitRects[index]
      return (
        rect.x === other.x &&
        rect.y === other.y &&
        rect.width === other.width &&
        rect.height === other.height
      )
    })
  )
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * @param candidateId The selection being offered; null keeps the window hidden.
 * @param onReveal Called once per candidate, right before the window appears.
 */
export function useSelectionToolbarGeometry(
  candidateId: string | null,
  onReveal: () => void
): SelectionToolbarGeometryHandles {
  const shellRef = useRef<HTMLDivElement | null>(null)
  const capsuleRef = useRef<HTMLDivElement | null>(null)
  const panelRef = useRef<HTMLElement | null>(null)
  const ghostRef = useRef<HTMLDivElement | null>(null)
  const reduceMotion = usePrefersReducedMotion()
  const [placement, setPlacement] = useState<SelectionToolbarPlacement>("above")
  const [shownFor, setShownFor] = useState<string | null>(null)
  const [, renderAgain] = useState(0)

  const candidate = useRef<string | null>(null)
  /** What the window should look like. */
  const wanted = useRef<WindowPlan | null>(null)
  /** What Rust last confirmed, or null while that is unknown. */
  const applied = useRef<WindowPlan | null>(null)
  const applying = useRef(false)
  const revealing = useRef<string | null>(null)
  const shrink = useRef<{ plan: WindowPlan; timer: ReturnType<typeof setTimeout> } | null>(null)

  const readPlan = useCallback((id: string): WindowPlan | null => {
    const shell = shellRef.current?.getBoundingClientRect()
    const capsule = toHitRect(capsuleRef.current)
    if (!shell || !capsule) return null
    const ghost = ghostRef.current
    const resting = toHitRect(ghost?.querySelector(`[${GHOST_CURRENT_ATTRIBUTE}]`) ?? null)
    // The capsule grows from its centre, so the centre is already final.
    const pill = resting
      ? {
          ...capsule,
          x: Math.round(capsule.x + (capsule.width - resting.width) / 2),
          width: resting.width,
        }
      : capsule
    const panel = toHitRect(panelRef.current)
    return {
      candidateId: id,
      width:
        Math.ceil(Math.max(ghost?.getBoundingClientRect().width ?? 0, shell.width)) +
        SELECTION_SHADOW_PAD * 2,
      height: Math.ceil(shell.height) + SELECTION_SHADOW_PAD * 2,
      hitRects: panel ? [pill, panel] : [pill],
    }
  }, [])

  /** Show the window. A selection that cannot be shown must not stay on offer unseen. */
  const reveal = useStableCallback(async (id: string) => {
    if (revealing.current === id) return
    revealing.current = id
    onReveal()
    for (let attempt = 1; candidate.current === id; attempt += 1) {
      try {
        await revealSelectionToolbar(id)
        if (candidate.current === id) setShownFor(id)
        return
      } catch (error) {
        console.warn("selection toolbar reveal failed", error)
        if (attempt === NATIVE_ATTEMPTS) break
        await pause(NATIVE_RETRY_MS * attempt)
      }
    }
    if (candidate.current === id) void finishSelectionToolbar(id).catch(() => {})
  })

  /** Bring the native window to the wanted plan, one call at a time, newest plan first. */
  const apply = useCallback(async () => {
    if (applying.current) return
    applying.current = true
    let failures = 0
    while (wanted.current && !samePlan(applied.current, wanted.current)) {
      const plan = wanted.current
      // Even a call that fails or is overtaken may have moved the window.
      applied.current = null
      try {
        const { placement: placed } = await resizeSelectionToolbar(
          plan.candidateId,
          plan.width,
          plan.height,
          plan.hitRects
        )
        applied.current = plan
        failures = 0
        if (wanted.current?.candidateId === plan.candidateId) setPlacement(placed)
        // The page may have shifted inside the resized window; look again.
        renderAgain((count) => count + 1)
      } catch (error) {
        if (wanted.current !== plan) continue
        console.warn("selection toolbar resize failed", error)
        failures += 1
        if (failures < NATIVE_ATTEMPTS) {
          await pause(NATIVE_RETRY_MS * failures)
          continue
        }
        wanted.current = null
        if (revealing.current !== plan.candidateId) {
          void finishSelectionToolbar(plan.candidateId).catch(() => {})
        }
      }
    }
    applying.current = false
  }, [])

  const cancelShrink = useCallback(() => {
    if (shrink.current) clearTimeout(shrink.current.timer)
    shrink.current = null
  }, [])

  const measure = useStableCallback(() => {
    const id = candidate.current
    const plan = id && readPlan(id)
    if (!plan) return
    if (shrink.current && samePlan(shrink.current.plan, plan)) return
    cancelShrink()
    if (samePlan(applied.current, plan)) {
      wanted.current = plan
      void reveal(plan.candidateId)
      return
    }
    if (applying.current && samePlan(wanted.current, plan)) return
    const request = () => {
      wanted.current = plan
      void apply()
    }
    const previous = applied.current ?? wanted.current
    const shrinks =
      previous?.candidateId === plan.candidateId &&
      (plan.width < previous.width || plan.height < previous.height)
    if (!shrinks || reduceMotion) return request()
    shrink.current = {
      plan,
      timer: setTimeout(() => {
        shrink.current = null
        request()
      }, SHRINK_SETTLE_MS),
    }
  })

  const observer = useRef<ResizeObserver | null>(null)
  const observed = useRef<ReadonlySet<Element>>(new Set())

  useEffect(() => {
    window.addEventListener("resize", measure)
    return () => {
      window.removeEventListener("resize", measure)
      observer.current?.disconnect()
      observer.current = null
      observed.current = new Set()
      candidate.current = null
      wanted.current = null
      cancelShrink()
    }
  }, [cancelShrink, measure])

  // Every render can change the layout or swap an element, and reading it is
  // cheap. Nothing leaves the page unless the plan is a new one.
  useLayoutEffect(() => {
    if (candidate.current !== candidateId) {
      candidate.current = candidateId
      wanted.current = null
      revealing.current = null
      cancelShrink()
    }
    if (typeof ResizeObserver !== "undefined") {
      observer.current ??= new ResizeObserver(measure)
      const elements = new Set(
        [shellRef, capsuleRef, panelRef, ghostRef].flatMap(({ current }) => current ?? [])
      )
      for (const element of observed.current) {
        if (!elements.has(element as HTMLElement)) observer.current.unobserve(element)
      }
      for (const element of elements) {
        if (!observed.current.has(element)) observer.current.observe(element)
      }
      observed.current = elements
    }
    measure()
  })

  return {
    shellRef,
    capsuleRef,
    panelRef,
    ghostRef,
    placement,
    shown: candidateId !== null && shownFor === candidateId,
    remeasure: measure,
  }
}
