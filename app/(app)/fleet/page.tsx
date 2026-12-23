"use client"

/**
 * Agent-Fleet route — the cross-platform (mobile / companion-browser) view of
 * the desktop's live agent fleet. Reached from the mobile home quick-actions
 * and from Glance, whose counts link here with `?state=` and whose rows, when
 * no other phone page has them, with `?row=` (`mobileFleetHref`). The desktop
 * uses the frameless island window (`app/island`) instead.
 */

import { Suspense } from "react"
import { useRouter, useSearchParams } from "next/navigation"

import { MobileFleetScreen } from "@/components/mobile/fleet/mobile-fleet-screen"
import { isFleetPageFilter } from "@/lib/glance/fleet-page"
import { mobileFleetHref } from "@/lib/glance/owner-routes"

function FleetRoute() {
  const router = useRouter()
  const params = useSearchParams()
  const state = params.get("state")
  return (
    <MobileFleetScreen
      filter={isFleetPageFilter(state) ? state : undefined}
      onFilter={(filter) => router.replace(mobileFleetHref({ filter }), { scroll: false })}
      linkedRowId={params.get("row") || undefined}
    />
  )
}

export default function FleetPage() {
  return (
    // `useSearchParams` needs a boundary under a static export.
    <Suspense fallback={null}>
      <FleetRoute />
    </Suspense>
  )
}
