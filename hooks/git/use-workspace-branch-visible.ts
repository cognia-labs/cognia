"use client"

import { isSourceControlUiAvailable } from "@/lib/git/commands"
import { useGitStore } from "@/stores/git/git-store"

/**
 * Whether the workspace has a branch to show: Source Control runs here and a
 * repository is bound and read. The branch chip draws nothing otherwise, and
 * the title bar asks the same question before it keeps room for the chip.
 */
export function useWorkspaceBranchVisible(): boolean {
  const bound = useGitStore((s) => !!s.rootDir && !!s.status)
  return bound && isSourceControlUiAvailable()
}
