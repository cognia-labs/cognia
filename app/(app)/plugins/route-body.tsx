"use client"

import { Suspense } from "react"
import dynamic from "next/dynamic"

import { isPluginSectionSupported } from "@/components/plugins/plugin-nav-config"
import { usePluginsUrlSync } from "@/hooks/plugins/use-plugins-url-sync"
import { useCompactLayout } from "@/hooks/ui/use-compact-layout"

const PluginsMobileView = dynamic(
  () => import("@/components/mobile/plugins/plugins-mobile-body").then((m) => m.PluginsMobileView),
  { ssr: false }
)

const PluginPanelView = dynamic(
  () => import("@/components/plugins/plugin-panel").then((m) => m.PluginPanelView),
  { ssr: false }
)

function PluginWorkspace() {
  const compact = useCompactLayout()
  usePluginsUrlSync({ isSectionAllowed: isPluginSectionSupported })
  return compact ? <PluginsMobileView /> : <PluginPanelView />
}

export default function PluginsRoutePage() {
  return (
    <div className="h-full min-h-0 w-full flex-1">
      <Suspense fallback={null}>
        <PluginWorkspace />
      </Suspense>
    </div>
  )
}
