"use client"

// Header controls for the Devtools section — the workbench view picker
// (Session & hot reload / Manifest & scaffold / Managed IDE / API & lifecycle).
//
// The workbench used to stack every tool in one long pane and then nest tab
// bars inside its cards (the session's Activity / Diagnostics / Advanced
// tabs, Managed IDE's Trace / Permissions / Folders tabs) while the header's
// second tier sat empty. The views are now segments in the shared
// `PluginSectionToolbar`, the same tier and control Governance uses for its
// aggregate views, and no view nests a tab bar of its own. Views are not
// countable, so every segment is always rendered (see `visibleSegments`).

import { useTranslations } from "next-intl"

import { usePluginsStore, type PluginDevtoolsView } from "@/stores/plugins"
import { PLUGIN_DEVTOOLS_VIEWS } from "../plugin-nav-config"
import { PluginSectionToolbar, type PluginSectionToolbarProps } from "../plugin-section-toolbar"

export interface PluginDevtoolsHeaderProps {
  /** Forwarded to `PluginSectionToolbar`; the phone body passes "stacked". */
  layout?: PluginSectionToolbarProps["layout"]
}

export function PluginDevtoolsHeader({ layout }: PluginDevtoolsHeaderProps = {}) {
  const t = useTranslations("plugins.sections.devtoolsSub")
  const tSections = useTranslations("plugins.sections")
  const view = usePluginsStore((s) => s.devtoolsView)
  const setView = usePluginsStore((s) => s.setDevtoolsView)

  return (
    <PluginSectionToolbar
      layout={layout}
      testId="plugin-devtools-toolbar"
      segments={{
        ariaLabel: tSections("devtools"),
        items: PLUGIN_DEVTOOLS_VIEWS.map((item) => ({
          value: item.value,
          label: t(item.labelKey),
        })),
        value: view,
        onSelect: (value) => setView(value as PluginDevtoolsView),
        testId: "plugin-devtools-view",
      }}
    />
  )
}
