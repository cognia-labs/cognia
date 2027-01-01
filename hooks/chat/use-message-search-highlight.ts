"use client"

/**
 * Shows the occurrence the find bar stands on: paints it, and scrolls to it.
 *
 * A row can hold many occurrences and be taller than the viewport, so bringing
 * the row into view is not enough. And the text is often not on the page at the
 * moment of the jump: the row has to be mounted by the virtualizer, a long
 * reply renders its sections as they come near, a code block swaps its text for
 * highlighted tokens. Each of those also moves what is below it. So landing is
 * a short pursuit: it corrects the position each frame until the occurrence
 * stays in the middle, and gives way at once when the reader scrolls.
 */

import { useCallback, useEffect, useRef, type RefObject } from "react"
import type { UIMessage } from "ai"

import { useStableCallback } from "@/hooks/ui/use-stable-callback"
import { findMessageAnchor } from "@/lib/chat/message-anchor"
import { messageSearchText, type MessageSearchHit } from "@/lib/chat/message-search"
import { findRenderedMatches } from "@/lib/chat/message-search-dom"
import { distanceToCentre, revealInBoxes } from "@/lib/ui/reveal-range"
import { createTextHighlighter } from "@/lib/ui/text-highlight"

const highlighter = createTextHighlighter("cognia-chat-search")

/** How long to wait for an occurrence to be rendered before leaving the reader at its row. */
const LANDING_MS = 2_000
/** Frames in a row the occurrence has to hold still to count as landed. */
const SETTLED_FRAMES = 12

const READER_INPUT = ["wheel", "touchstart", "pointerdown", "keydown"] as const

export interface UseMessageSearchHighlightArgs {
  scrollRef: RefObject<HTMLElement | null>
  hit: MessageSearchHit | null
  /** The message the hit is in, as it is drawn now. */
  message: UIMessage | undefined
  /** Move the viewport without it counting as the reader scrolling. */
  shift: (delta: number) => void
}

/** @returns scroll to a hit, which may be one the list is only about to be given. */
export function useMessageSearchHighlight({
  scrollRef,
  hit,
  message,
  shift,
}: UseMessageSearchHighlightArgs): (target: MessageSearchHit) => void {
  const shownRef = useRef<{ hit: MessageSearchHit; row: HTMLElement | null; at: Range | null }>(
    null
  )
  /** The row changed since it was painted, so the range may no longer hold the occurrence. */
  const staleRef = useRef(false)

  const paint = useStableCallback(() => {
    staleRef.current = false
    if (!hit || !message) {
      shownRef.current = null
      highlighter.clear()
      return
    }
    const row = findMessageAnchor(scrollRef.current, hit.id)
    const { active, others } = row
      ? findRenderedMatches(row, hit, messageSearchText(message))
      : { active: null, others: [] }
    shownRef.current = { hit, row, at: active }
    highlighter.paint(active, others)
  })

  useEffect(() => {
    paint()
    const scroller = scrollRef.current
    if (!hit || !scroller) return
    let frame = 0
    const observer = new MutationObserver((records) => {
      if (staleRef.current) return
      const row = findMessageAnchor(scroller, hit.id)
      const changed =
        row !== shownRef.current?.row || records.some(({ target }) => row?.contains(target))
      if (!changed) return
      staleRef.current = true
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        if (staleRef.current) paint()
      })
    })
    observer.observe(scroller, { childList: true, characterData: true, subtree: true })
    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame)
    }
  }, [hit, paint, scrollRef])

  const stopRef = useRef<() => void>(() => {})
  useEffect(
    () => () => {
      stopRef.current()
      highlighter.clear()
    },
    []
  )

  const distanceTo = useStableCallback((target: MessageSearchHit): number | null => {
    if (staleRef.current) paint()
    const scroller = scrollRef.current
    const shown = shownRef.current
    if (!scroller || !shown?.row || !message) return null
    if (shown.hit.id !== target.id || shown.hit.offset !== target.offset) return null
    if (shown.at) {
      revealInBoxes(shown.at, scroller)
      return distanceToCentre(scroller, shown.at.getBoundingClientRect())
    }
    // Not rendered yet. Going to about where it will be is what makes a long
    // reply render that part.
    const row = shown.row.getBoundingClientRect()
    const share = target.offset / Math.max(1, messageSearchText(message).length)
    return distanceToCentre(scroller, { top: row.top + row.height * share, height: 0 })
  })

  return useCallback(
    (target) => {
      stopRef.current()
      const scroller = scrollRef.current
      if (!scroller) return
      const deadline = performance.now() + LANDING_MS
      let frame = 0
      let still = 0
      const stop = () => {
        cancelAnimationFrame(frame)
        for (const type of READER_INPUT) scroller.removeEventListener(type, stop, true)
      }
      const step = () => {
        const distance = distanceTo(target)
        if (distance !== null && Math.abs(distance) > 1) {
          still = 0
          shift(distance)
        } else if (distance !== null && shownRef.current?.at) {
          still++
        }
        if (still >= SETTLED_FRAMES || performance.now() > deadline) stop()
        else frame = requestAnimationFrame(step)
      }
      for (const type of READER_INPUT) {
        scroller.addEventListener(type, stop, { capture: true, passive: true })
      }
      stopRef.current = stop
      frame = requestAnimationFrame(step)
    },
    [distanceTo, scrollRef, shift]
  )
}
