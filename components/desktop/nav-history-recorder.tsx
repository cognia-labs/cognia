"use client"

import { Suspense, useEffect } from "react"
import { usePathname, useSearchParams } from "next/navigation"

import { currentLocation, recordNavigation } from "@/hooks/desktop/use-nav-history"

function Recorder() {
  const pathname = usePathname()
  const search = useSearchParams().toString()
  useEffect(() => {
    // The hook values say *when* the location changed; the address bar has all
    // of it, the hash included.
    const location = currentLocation()
    if (location !== null) recordNavigation(location)
  }, [pathname, search])
  return null
}

/**
 * Feeds the title bar's back / forward history. Behind its own `<Suspense>`
 * because `useSearchParams()` opts whatever is above it out of static rendering.
 */
export function NavHistoryRecorder() {
  return (
    <Suspense fallback={null}>
      <Recorder />
    </Suspense>
  )
}
