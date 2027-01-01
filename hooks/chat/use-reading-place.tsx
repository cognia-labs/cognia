"use client"

/**
 * Keeps a reader where they are when a branch switch replaces rows on screen.
 *
 * The rows have to be measured before the switch is drawn, which is a moment
 * React offers class components only (`getSnapshotBeforeUpdate`), hence the
 * `probe` element the list renders. A virtualized list then needs more than
 * one commit to settle: it places the new rows by estimate, measures them, and
 * places them again. The held edge is put back after each of those commits
 * until two frames have gone by, so none of the steps is ever painted.
 */

import { Component, useCallback, useEffect, useRef, type ReactNode, type RefObject } from "react"

import { useIsomorphicLayoutEffect } from "@/hooks/use-isomorphic-layout-effect"
import { findMessageAnchor } from "@/lib/chat/message-anchor"
import { anchorAfterSwitch, type PlacedRow, type ReadingAnchor } from "@/lib/chat/transcript-change"

class BeforeCommit extends Component<{ token: unknown; read: () => void }> {
  getSnapshotBeforeUpdate(previous: { token: unknown }) {
    if (previous.token !== this.props.token) this.props.read()
    return null
  }
  // React requires the pair; the list's own layout effects do the rest.
  componentDidUpdate() {}
  render() {
    return null
  }
}

function rowsInView(scroller: HTMLElement): PlacedRow[] {
  const viewport = scroller.getBoundingClientRect()
  const rows: PlacedRow[] = []
  for (const row of scroller.querySelectorAll<HTMLElement>("[data-msg-id]")) {
    const box = row.getBoundingClientRect()
    if (box.bottom <= viewport.top || box.top >= viewport.bottom) continue
    rows.push({
      id: row.dataset.msgId!,
      top: box.top - viewport.top,
      bottom: box.bottom - viewport.top,
    })
  }
  // The live tail is drawn after rows it can sit above, so sort by place.
  return rows.sort((left, right) => left.top - right.top)
}

export interface UseReadingPlaceArgs {
  scrollRef: RefObject<HTMLElement | null>
  /** The rows being drawn. Measured each time this changes, before the change is drawn. */
  ids: readonly string[]
  /** Moves the viewport by this much without it counting as the reader scrolling. */
  shift: (delta: number) => void
}

export interface ReadingPlace {
  /** Render it anywhere inside the list. Draws nothing. */
  probe: ReactNode
  /** Hold the reader's place across the switch that was just committed. Call from a layout effect. */
  holdAcrossSwitch: (previousIds: readonly string[]) => void
}

/** Call after the list's virtualizer hook: the corrections must follow its own. */
export function useReadingPlace({ scrollRef, ids, shift }: UseReadingPlaceArgs): ReadingPlace {
  const placedRef = useRef<PlacedRow[]>([])
  const heldRef = useRef<ReadingAnchor | null>(null)
  const frameRef = useRef(0)

  const read = useCallback(() => {
    placedRef.current = scrollRef.current ? rowsInView(scrollRef.current) : []
  }, [scrollRef])

  const settle = useCallback(() => {
    const held = heldRef.current
    const scroller = scrollRef.current
    if (!held || !scroller) return
    const row = findMessageAnchor(scroller, held.id)
    if (!row) return
    const at = row.getBoundingClientRect()[held.edge] - scroller.getBoundingClientRect().top
    shift(at - held.at)
  }, [scrollRef, shift])
  useIsomorphicLayoutEffect(settle)

  const holdAcrossSwitch = useCallback(
    (previousIds: readonly string[]) => {
      heldRef.current = anchorAfterSwitch(
        placedRef.current,
        previousIds,
        ids,
        scrollRef.current?.clientHeight ?? 0
      )
      settle()
      cancelAnimationFrame(frameRef.current)
      frameRef.current = requestAnimationFrame(() => {
        frameRef.current = requestAnimationFrame(() => {
          heldRef.current = null
        })
      })
    },
    [ids, scrollRef, settle]
  )
  useEffect(() => () => cancelAnimationFrame(frameRef.current), [])

  return { probe: <BeforeCommit token={ids} read={read} />, holdAcrossSwitch }
}
