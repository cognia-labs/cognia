"use client"

import { useMemo, useSyncExternalStore } from "react"

import { usePlatform } from "@/hooks/use-platform"
import { useRuntimeSnapshot } from "@/hooks/use-runtime-snapshot"
import {
  useSessionWorkspaceMoveMenu,
  type MovableSession,
} from "@/hooks/workspace/use-move-session-workspace"
import {
  resolveHostAvailability,
  resolveWorkspaceAvailability,
  unavailabilityKey,
  type ContextPanelUnavailability,
} from "@/lib/context-workbench/panel-availability"
import { hasWorkspaceFsBackend } from "@/lib/files/workspace-backend"
import {
  hasWorkspaceDialogHost,
  subscribeWorkspaceDialogHost,
} from "@/lib/workspace/workspace-dialog-request"
import { useProjectStore } from "@/stores/project/project-store"

export interface WorkspacePanelAvailability {
  /** Panels that only need the Host's filesystem (source control). */
  host: ContextPanelUnavailability | null
  /** The project workspace panel: the Host, then the conversation's workspace. */
  workspace: ContextPanelUnavailability | null
}

/** Stands in for "no conversation" so the move menu's hooks keep their order. */
const NO_SESSION: MovableSession = { id: "" }

/**
 * The live facts the dock's workspace panels declare their availability from.
 *
 * Read once per surface and handed to the panel catalogue, so the reason a
 * panel carries is the one its body would otherwise have discovered after the
 * click. The result keeps its identity while nothing it says changes: the
 * catalogue memoises on it, and a new object per render would rebuild every
 * panel definition on each live-query tick.
 */
export function useWorkspacePanelAvailability(
  sessionId: string | null,
  session: MovableSession | null | undefined
): WorkspacePanelAvailability {
  const snapshot = useRuntimeSnapshot()
  const platform = usePlatform()
  const projects = useProjectStore((state) => state.projects)
  const projectDialogs = useSyncExternalStore(
    subscribeWorkspaceDialogHost,
    hasWorkspaceDialogHost,
    () => false
  )
  const { canMoveWorkspace } = useSessionWorkspaceMoveMenu(session ?? NO_SESSION)
  const workspaceBackend = hasWorkspaceFsBackend()
  const targetKind = snapshot.target?.kind ?? null
  const connectionState = snapshot.connectionState

  const host = resolveHostAvailability({
    workspaceBackend,
    targetKind,
    connectionState,
    platform,
  })
  const workspace = resolveWorkspaceAvailability({
    workspaceBackend,
    targetKind,
    connectionState,
    platform,
    sessionId,
    session,
    projects,
    projectDialogs,
    canMoveToWorkspace: Boolean(session) && canMoveWorkspace,
  })
  const hostKey = unavailabilityKey(host)
  const workspaceKey = unavailabilityKey(workspace)
  // Keyed on what the answers say, not on the objects: both are rebuilt on
  // every render.
  return useMemo(
    () => ({ host, workspace }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [hostKey, workspaceKey]
  )
}
