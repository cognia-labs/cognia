"use client"

/**
 * A team files place's backend around the Files page body (ADR-0262 S5): the
 * folder in view (or the workspace's Trash) and the `team` operations, through
 * the page's backend provider, so the page draws it like any library.
 */

import { FilesBackendProvider } from "@/hooks/files-library/files-backend"
import { useTeamFilesBackend } from "@/hooks/team-files/use-team-files-backend"
import type { TeamFilesLocationProps } from "@/types/modules/ports/team-files"

export function TeamFilesLocation({
  section,
  lens,
  search,
  searchScope,
  children,
}: TeamFilesLocationProps) {
  const deps =
    search !== undefined || searchScope !== undefined
      ? {
          ...(search !== undefined ? { search } : {}),
          ...(searchScope !== undefined ? { searchScope } : {}),
        }
      : undefined
  const backend = useTeamFilesBackend(section, lens, deps)
  return <FilesBackendProvider backend={backend}>{children}</FilesBackendProvider>
}
