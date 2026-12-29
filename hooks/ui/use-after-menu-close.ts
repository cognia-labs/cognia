"use client"

import { useCallback, useRef } from "react"

/**
 * Run what a menu item started once its menu has closed.
 *
 * A menu keeps the focus while it is up and hands it back as it unmounts, after
 * its exit animation. A name field an item opened before that loses the focus
 * again, and a rename field takes the blur for "done": the rename ended before
 * anything could be typed.
 *
 * Give `onCloseAutoFocus` to the menu's content. The action receives that event:
 * it prevents the default when the field it opens is there at once and must keep
 * the focus. Without that the focus goes back to the trigger first, which is
 * right for anything that opens later or restores the focus itself.
 */
export function useAfterMenuClose() {
  const pending = useRef<((event: Event) => void) | null>(null)
  const afterMenuClose = useCallback((action: (event: Event) => void) => {
    pending.current = action
  }, [])
  const onCloseAutoFocus = useCallback((event: Event) => {
    const action = pending.current
    pending.current = null
    action?.(event)
  }, [])
  return { afterMenuClose, onCloseAutoFocus }
}
