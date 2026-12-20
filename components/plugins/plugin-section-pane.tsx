"use client"

// The center content and the header controls for each /plugins section, in
// one place.
//
// Both the desktop 3-pane shell (`plugin-panel.tsx`) and the phone body
// (`components/mobile/plugins/plugins-mobile-body.tsx`) show the same five
// sections. Keeping the mapping here means a new section, or a section that
// grows a controls row, arrives on both shells at once instead of on whichever
// one someone remembered.

import dynamic from "next/dynamic"
import { PerfBoundary } from "@/lib/perf/profiler-boundary"
import type { PluginNavSection } from "@/stores/plugins"

import { PluginDevtoolsHeader } from "./devtools/plugin-devtools-header"
import { PluginDiscoverHeader } from "./discover/plugin-discover-header"
import { PluginGovernanceHeader } from "./governance/plugin-governance-header"
import { PluginLibraryHeader } from "./library/plugin-library-header"
import { PluginLibraryPane } from "./library/plugin-library-pane"
import type { PluginSectionToolbarProps } from "./plugin-section-toolbar"

// Non-default section panes are loaded on demand so opening /plugins on the
// default Library tab never pulls marketplace, governance, agent-packages
// (charts/graphs), or devtools bundles into the initial route chunk.
const PluginDiscoverPane = dynamic(
  () => import("./discover/plugin-discover-pane").then((m) => m.PluginDiscoverPane),
  { ssr: false }
)
const AgentPackagesPane = dynamic(
  () => import("./agent-packages/agent-packages-pane").then((m) => m.AgentPackagesPane),
  { ssr: false }
)
const PluginGovernancePane = dynamic(
  () => import("./governance/plugin-governance-pane").then((m) => m.PluginGovernancePane),
  { ssr: false }
)
const PluginDevtoolsPane = dynamic(
  () => import("./devtools/plugin-devtools-pane").then((m) => m.PluginDevtoolsPane),
  { ssr: false }
)

// Lives in its own leaf module so the nav rail can use it without importing
// every section pane (and, through them, half the app).
export { useVisiblePluginSection } from "./plugin-visible-section"

export function PluginSectionPane({ section }: { section: PluginNavSection }) {
  const pane = (() => {
    switch (section) {
      case "discover":
        return <PluginDiscoverPane />
      case "agent-packages":
        return <AgentPackagesPane />
      case "governance":
        return <PluginGovernancePane />
      case "devtools":
        return <PluginDevtoolsPane />
      default:
        return <PluginLibraryPane />
    }
  })()
  return <PerfBoundary id={`plugins:${section}`}>{pane}</PerfBoundary>
}

export interface PluginSectionControlsProps {
  section: PluginNavSection
  layout?: PluginSectionToolbarProps["layout"]
}

/**
 * The section's second-tier controls, or nothing when the section has none.
 * Agent Packages carries its own controls inside its pane.
 */
export function PluginSectionControls({ section, layout }: PluginSectionControlsProps) {
  if (section === "library") return <PluginLibraryHeader layout={layout} />
  if (section === "discover") return <PluginDiscoverHeader layout={layout} />
  if (section === "governance") return <PluginGovernanceHeader layout={layout} />
  if (section === "devtools") return <PluginDevtoolsHeader layout={layout} />
  return null
}

export function pluginSectionHasControls(section: PluginNavSection): boolean {
  return (
    section === "library" ||
    section === "discover" ||
    section === "governance" ||
    section === "devtools"
  )
}
