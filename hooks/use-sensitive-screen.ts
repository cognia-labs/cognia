"use client"

import { useEffect } from "react"

import { sensitiveScreen } from "@/lib/capacitor/privacy-screen"

/**
 * Keep this screen out of screenshots and the app switcher while it is
 * mounted and `active`: a recovery key, a backup passphrase, provider keys,
 * the unlock screen, a pairing invite. Several screens may hold it at once;
 * the window stays protected until the last one lets go.
 *
 * Only the phone app protects anything (Android `FLAG_SECURE`, an iOS cover
 * in the app switcher). In the browser and on the desktop this is a no-op on
 * purpose; see `lib/capacitor/privacy-screen.ts`.
 */
export function useSensitiveScreen(active = true): void {
  useEffect(() => {
    if (!active) return
    return sensitiveScreen.acquire()
  }, [active])
}
