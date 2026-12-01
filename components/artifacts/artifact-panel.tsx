"use client"

/**
 * ArtifactPanel — the Sheet (modal/offcanvas) host for the artifacts surface.
 *
 * Used as the mobile/tablet fallback and anywhere a docked panel isn't
 * mounted. The body is the shared `<ArtifactPanelContent />`, so the Sheet and
 * the desktop dock render identically. The docked variant lives in
 * `artifact-dock.tsx` / `artifact-workspace-dock.tsx`.
 */

import { useArtifactStore } from "@/stores/artifact/artifact-store"
import { useBreakpoint } from "@/hooks/ui/use-breakpoint"
import { useCompactLayout } from "@/hooks/ui/use-compact-layout"
import { ArtifactContextWorkbench, SessionContextWorkbench } from "./artifact-dock"
import { useActiveArtifactId } from "@/hooks/artifacts/use-session-artifacts"
import { useArtifactDockLayoutStore } from "@/stores/artifact/artifact-dock-layout-store"
import { returnFocusFromDock } from "@/lib/artifacts/dock-tab-focus"
import type { ArtifactPanelMode } from "./artifact-panel-content"

export function ArtifactPanel() {
  const closePanel = useArtifactStore((state) => state.closePanel)
  const breakpoint = useBreakpoint()
  const compact = useCompactLayout()
  const panelMode: ArtifactPanelMode =
    compact || breakpoint === "mobile" ? "mobile" : breakpoint === "tablet" ? "tablet" : "desktop"
  const activeArtifactId = useActiveArtifactId()
  // Visibility belongs to `mobileSheetOpen` alone — it is the one field every
  // reveal writes and the only one that can see `userDismissed`. Reading
  // `panelOpen` here let `createArtifact` / `setActiveArtifact` raise this Sheet
  // straight from the artifact store, so a new artifact threw a 92dvh modal
  // over the conversation even right after the user swiped it away.
  const open = useArtifactDockLayoutStore((state) => state.mobileSheetOpen)
  const host = {
    open,
    // Swiping the Sheet away IS this platform's dismissal gesture, so record it
    // the same way the desktop collapse does. `closePanel` collapses the dock,
    // which lowers `mobileSheetOpen` with it and actually closes the Sheet.
    onOpenChange: (next: boolean) => {
      if (!next) closePanel()
    },
    // Back to the toggle that opened the Sheet; Radix has no trigger to aim at.
    onCloseAutoFocus: (event: Event) => {
      if (returnFocusFromDock()) event.preventDefault()
    },
    panelMode,
  }

  // One Sheet, both resources. Previously an artifact opened the workbench
  // Sheet while the empty state fell back to a plain Sheet that could only ever
  // show the artifact list — leaving the browser, comments and metadata panels
  // unreachable on a phone.
  return activeArtifactId ? (
    <ArtifactContextWorkbench artifactId={activeArtifactId} mobile={host} />
  ) : (
    <SessionContextWorkbench mobile={host} />
  )
}
