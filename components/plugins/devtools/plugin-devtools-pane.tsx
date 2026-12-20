"use client"

// Devtools section content: a four-view workbench. The active view comes from
// `usePluginsStore.devtoolsView`, which the segmented picker in
// `PluginDevtoolsHeader` writes and `?dev=` deep-links to.
//
//   - session      the dev session (CLI, activation pipeline, runtime logs)
//                  with hot reload and the file watcher beside it
//   - manifest     manifest validation, scaffolding a plugin through
//                  `cognia plugin new`, and loading an unpacked folder
//   - managed-ide  Managed IDE Dev Mode (broker trace, permission
//                  simulation, trusted plugin folders)
//   - diagnostics  host API calls, lifecycle generations, trigger dispatches
//                  and extension-point diagnostics
//
// No view nests a tab bar: each is one job, laid out by this pane's own width
// (an anonymous `@container`), so a narrow pane stacks it into one column
// instead of scrolling it sideways.
//
// `HotReloadDiagnostics` (in the session view) reads `hot-reload-history-store`,
// which is written by exactly two production paths: `use-cli-bridge-events`
// (install / uninstall the CLI bridge reports) and the `plugin_dev_reload` arm
// of `renderer-request-source` (the attempt, then its verified outcome). Until
// those writers existed the panel was mounted here and could never show
// anything, so any change that drops one of them puts it back to blank.

import { useTranslations } from "next-intl"

import { usePluginsStore } from "@/stores/plugins"
import { PluginPointDiagnosticsPanel } from "../plugin-point-diagnostics-panel"
import { ApiAuditPane } from "./api-audit-pane"
import { LifecyclePane } from "./lifecycle-pane"
import { LocalPluginDropzone } from "./local-plugin-dropzone"
import { ManagedIdeDevModeCard } from "./managed-ide/managed-ide-dev-mode-card"
import { ManifestValidator } from "./manifest-validator"
import { PluginDevSessionWorkbench } from "./plugin-dev-session-workbench"
import { PluginScaffoldCard } from "./plugin-scaffold-card"
import { TriggersPane } from "./triggers-pane"

export function PluginDevtoolsPane() {
  const t = useTranslations("plugins.sections.devtoolsSub")
  const view = usePluginsStore((s) => s.devtoolsView)

  return (
    // No visible heading: the active view's name is the selected segment in
    // the header. It stays available to assistive tech as the region's name.
    <div
      className="@container h-full min-h-0 min-w-0 overflow-y-auto overflow-x-clip"
      data-testid="plugin-devtools-pane"
      data-view={view}
      role="region"
      aria-label={t(view)}
    >
      <div className="mx-auto flex w-full min-w-0 max-w-[1440px] flex-col gap-4 p-3 @lg:p-4 @5xl:p-5">
        {view === "session" && <PluginDevSessionWorkbench />}
        {view === "manifest" && <ManifestScaffoldView />}
        {view === "managed-ide" && <ManagedIdeDevModeCard />}
        {view === "diagnostics" && <DiagnosticsView />}
      </div>
    </div>
  )
}

function ManifestScaffoldView() {
  return (
    <div
      className="grid min-w-0 grid-cols-1 items-start gap-4 @4xl:grid-cols-2"
      data-testid="devtools-manifest-view"
    >
      <ManifestValidator className="min-w-0" />
      <div className="flex min-w-0 flex-col gap-4">
        <PluginScaffoldCard />
        <LocalPluginDropzone />
      </div>
    </div>
  )
}

function DiagnosticsView() {
  return (
    <div className="flex min-w-0 flex-col gap-4" data-testid="devtools-diagnostics-view">
      {/* Nothing else mounts the API audit reader: without it the audit ring
          goes back to having only the sampled trace bridge. */}
      <ApiAuditPane className="min-w-0" />
      <LifecyclePane />
      <div className="grid min-w-0 grid-cols-1 items-start gap-4 @5xl:grid-cols-2">
        <TriggersPane />
        <PluginPointDiagnosticsPanel />
      </div>
    </div>
  )
}
