"use client"

/**
 * The 404 for an address no route matches (the static export's `404.html`).
 *
 * It sits in the lean root layout, above both route groups, so it renders
 * neither group's layout. On the web it is a public document (`PublicFrame`):
 * a visitor who mistyped a share address downloads no application. Inside a
 * native shell (Tauri, Capacitor) the window may be frameless, and the
 * platform chrome is what carries its controls, so there the application
 * frame loads around it, as the 404 used to render inside the desktop shell
 * (plan docs/plans/2026-12-03-frontend-route-entry-split.md, Q2).
 * `notFound()` from an application route renders `app/(app)/not-found.tsx`
 * instead, inside the running app.
 */

import dynamic from "next/dynamic"
import { useSyncExternalStore } from "react"
import { ErrorPage } from "@/components/error/error-page"
import { isCapacitor, isTauri } from "@/lib/platform/detect"
import { PublicFrame } from "./(public)/public-frame"

function PublicNotFound() {
  return (
    <PublicFrame scope="publicDocument">
      <ErrorPage variant="not-found" />
    </PublicFrame>
  )
}

const AppFrame =
  typeof window === "undefined"
    ? PublicNotFound
    : dynamic(() => import("./(app)/app-frame").then((module) => module.AppFrame), {
        ssr: false,
        loading: PublicNotFound,
      })

const NEVER_CHANGES = () => () => {}
const inNativeShell = () => isTauri() || isCapacitor()
// The export prerenders the web page; a native shell switches after hydration.
const prerendered = () => false

export default function NotFound() {
  const native = useSyncExternalStore(NEVER_CHANGES, inNativeShell, prerendered)
  if (!native) return <PublicNotFound />
  return (
    <AppFrame>
      <ErrorPage variant="not-found" />
    </AppFrame>
  )
}
