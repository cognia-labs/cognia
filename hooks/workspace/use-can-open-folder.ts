"use client"

/**
 * Whether this device can open a folder as a workspace.
 *
 * The desktop has a native chooser. A paired phone or browser has no local
 * filesystem worth opening but CAN walk the host's, which is the machine the
 * agent will actually run on. Only an unpaired browser has neither. The
 * workspace switcher's "Open folder" and the Glance Get started module ask
 * the same question here, so neither offers a folder the other cannot open.
 */

import { useWorkspaceCommandGate } from "@/hooks/workspace/use-workspace-command-gate"
import { isTauri } from "@/lib/tauri"
import { useIsPairedWorkspaceClient } from "@/lib/workspace/project-writes"

export function useCanOpenFolder(): boolean {
  const gate = useWorkspaceCommandGate()
  const pairedClient = useIsPairedWorkspaceClient()
  return (!pairedClient && isTauri()) || gate("fs_list_workspace_dir").available
}
