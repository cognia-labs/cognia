"use client"

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react"

/**
 * Stops a gesture meant for one prompt from answering the next.
 *
 * A prompt that follows another opens in the same place, so the second click of
 * a double-click, a repeated Enter, or a tap already on its way when another
 * device answered first would land on it. Such a prompt is `held`: it is shown,
 * and its controls stay off until the user does something that cannot belong to
 * the previous prompt. No timer is involved, so a slow double-click is covered
 * and a fast reader is not kept waiting.
 *
 * Overlays with different kinds of prompts share one corner of the window, one
 * over the other. So a prompt that leaves one of them also holds what the
 * others show, now or next.
 *
 * What ends the hold:
 * - `release()`, from a control outside the row of decisions;
 * - the mouse leaving the prompt, if the user answered the previous one;
 * - while no prompt is open, a press elsewhere or a fresh key press.
 */
export interface DecisionHold<T extends HTMLElement> {
  held: boolean
  release: () => void
  /** The box a prompt is drawn in. Needs `tabIndex={-1}` to take the focus. */
  cardRef: RefObject<T | null>
}

type Departure = "answered" | "gone"

/** The overlays on screen, for a prompt that leaves one to be known to all. */
const overlays = new Set<(how: Departure, area: DOMRect | null) => void>()

interface HoldState {
  frontId: string | undefined
  answeredId: string | undefined
  /** How the last prompt left, until a gesture shows that it is behind us. */
  after: Departure | null
  held: boolean
}

export function useDecisionHold<T extends HTMLElement = HTMLDivElement>(
  /** The prompt in front, `undefined` while there is none. */
  frontId: string | undefined,
  /** The prompt last answered from here, also while that answer is on its way. */
  answeredId: string | undefined
): DecisionHold<T> {
  const cardRef = useRef<T | null>(null)
  const areaRef = useRef<DOMRect | null>(null)
  const focusInsideRef = useRef(false)
  const [state, setState] = useState<HoldState>({ frontId, answeredId, after: null, held: false })

  if (state.frontId !== frontId || state.answeredId !== answeredId) {
    let { after, held } = state
    const left = state.frontId
    if (left !== frontId) {
      // The answer can arrive together with the prompt leaving, or before it.
      if (left !== undefined)
        after = answeredId === left || state.answeredId === left ? "answered" : "gone"
      held = frontId !== undefined && after !== null
    }
    setState({ frontId, answeredId, after, held })
  }

  const release = useCallback(() => {
    setState((prev) => (prev.after === null ? prev : { ...prev, after: null, held: false }))
  }, [])

  useLayoutEffect(() => {
    if (cardRef.current) areaRef.current = cardRef.current.getBoundingClientRect()
  })

  const heardFromOther = useCallback((how: Departure, area: DOMRect | null) => {
    // Without a card of its own, this overlay goes by where the gesture was.
    if (!cardRef.current) areaRef.current = area
    setState((prev) => ({ ...prev, after: how, held: prev.frontId !== undefined }))
  }, [])
  useLayoutEffect(() => {
    overlays.add(heardFromOther)
    return () => void overlays.delete(heardFromOther)
  }, [heardFromOther])
  const shownRef = useRef(frontId)
  const how = state.after ?? "gone"
  useLayoutEffect(() => {
    const left = shownRef.current
    shownRef.current = frontId
    if (left === undefined || left === frontId) return
    for (const tell of overlays) if (tell !== heardFromOther) tell(how, areaRef.current)
  }, [frontId, how, heardFromOther])

  const { after } = state
  const open = frontId !== undefined
  useEffect(() => {
    if (after === null) return
    const outside = (event: PointerEvent) => {
      const area = areaRef.current
      return (
        !area ||
        event.clientX < area.left ||
        event.clientX > area.right ||
        event.clientY < area.top ||
        event.clientY > area.bottom
      )
    }
    const onMove = (event: PointerEvent) => {
      if (after === "answered" && event.pointerType === "mouse" && outside(event)) release()
    }
    const onDown = (event: PointerEvent) => {
      if (!open && outside(event)) release()
    }
    const onKey = (event: KeyboardEvent) => {
      if (!open && !event.repeat) release()
    }
    window.addEventListener("pointermove", onMove, true)
    window.addEventListener("pointerdown", onDown, true)
    window.addEventListener("keydown", onKey, true)
    return () => {
      window.removeEventListener("pointermove", onMove, true)
      window.removeEventListener("pointerdown", onDown, true)
      window.removeEventListener("keydown", onKey, true)
    }
  }, [after, open, release])

  // Replacing or disabling the focused control drops the focus to the page.
  // Somebody answering by keyboard stays in the prompt, on none of its controls.
  useEffect(() => {
    if (!open) return
    const onFocus = (event: FocusEvent) => {
      focusInsideRef.current = cardRef.current?.contains(event.target as Node) ?? false
    }
    document.addEventListener("focusin", onFocus)
    return () => {
      document.removeEventListener("focusin", onFocus)
      focusInsideRef.current = false
    }
  }, [open])
  useLayoutEffect(() => {
    if (frontId !== undefined && focusInsideRef.current) cardRef.current?.focus()
  }, [frontId, state.held])

  return { held: state.held, release, cardRef }
}
