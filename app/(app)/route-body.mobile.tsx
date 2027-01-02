"use client"

import { loadedComponent } from "@/components/shared/loaded-component"
import { subscribeUnlockProgress } from "@/lib/accounts/unlock-progress"
import { RouteBodyLoading } from "./route-body-loading"

const loadShell =
  typeof window !== "undefined" &&
  (() => import("@/components/app-shell-mobile").then((module) => module.AppShellMobile))
const AppShellMobile = loadedComponent(loadShell, RouteBodyLoading)

// Fetched while the password is checked, as in route-body.tsx.
if (loadShell) {
  const stop = subscribeUnlockProgress(() => {
    stop()
    void loadShell().catch(() => undefined)
  })
}

export default function RouteBody() {
  return <AppShellMobile />
}
