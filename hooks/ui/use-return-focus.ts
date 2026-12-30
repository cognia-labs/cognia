import { useEffect, useState } from "react"

/** What opened the dialog; for a menu item, which is gone by then, the menu's button. */
function openerOf(element: Element | null): Element | null {
  const menuButton = element?.closest("[role=menu]")?.getAttribute("aria-labelledby")
  return menuButton ? document.getElementById(menuButton) : element
}

/**
 * Gives the focus back when a dialog that is mounted only while it is open goes
 * away. Radix returns it to a `DialogTrigger`; without one it is lost, and a
 * keyboard starts over at the top of the page. Call it in the component that
 * mounts with the dialog.
 */
export function useReturnFocus(): void {
  const [opener] = useState(() =>
    typeof document === "undefined" ? null : openerOf(document.activeElement)
  )
  useEffect(
    () => () => {
      // After Radix has let go of it, and only if nothing else took it.
      setTimeout(() => {
        const lost = !document.activeElement || document.activeElement === document.body
        if (lost && opener instanceof HTMLElement && opener.isConnected) opener.focus()
      })
    },
    [opener]
  )
}
