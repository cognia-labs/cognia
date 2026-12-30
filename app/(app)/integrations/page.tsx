"use client"

import { Suspense, useCallback } from "react"
import { useRouter, useSearchParams } from "next/navigation"

import {
  INTEGRATION_TABS,
  IntegrationsConsole,
  type IntegrationsPlace,
} from "@/components/integrations/integrations-console"

/**
 * `/integrations`. The route owns only the deep link, `?tab=` and `?account=`,
 * because a dynamic segment breaks in the static export. `useSearchParams`
 * needs the Suspense boundary to be prerendered.
 */
function IntegrationsRoute() {
  const router = useRouter()
  const params = useSearchParams()

  const navigate = useCallback(
    ({ tab, integrationAccountId }: IntegrationsPlace) => {
      const query = new URLSearchParams({
        ...(tab === "accounts" ? {} : { tab }),
        ...(integrationAccountId ? { account: integrationAccountId } : {}),
      }).toString()
      router.replace(query ? `/integrations?${query}` : "/integrations")
    },
    [router]
  )

  return (
    <IntegrationsConsole
      tab={INTEGRATION_TABS.find((name) => name === params.get("tab")) ?? "accounts"}
      integrationAccountId={params.get("account") ?? undefined}
      onNavigate={navigate}
    />
  )
}

export default function IntegrationsPage() {
  return (
    <Suspense fallback={null}>
      <IntegrationsRoute />
    </Suspense>
  )
}
