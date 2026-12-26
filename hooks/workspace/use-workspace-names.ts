"use client"

import { useMemo } from "react"
import { useTranslations } from "next-intl"

import { useProjectStore } from "@/stores/project/project-store"

/** What a conversation list calls each workspace. */
export interface WorkspaceNames {
  /** In the workspace store's own order — a list's groups and filter choices. */
  groups: readonly { id: string; name: string }[]
  byId: ReadonlyMap<string, string>
}

/**
 * The workspaces as a conversation list names them: an archived one says so.
 * Its conversations are still listed and searched, but they cannot be opened
 * where they are (`followSessionWorkspace`), and the name is the only thing on
 * the row that can tell the reader before they click.
 */
export function useWorkspaceNames(): WorkspaceNames {
  const t = useTranslations("workspace.switcher")
  const projects = useProjectStore((s) => s.projects)
  return useMemo(() => {
    const groups = projects.map((project) => ({
      id: project.id,
      name: project.isArchived ? t("archivedName", { name: project.name }) : project.name,
    }))
    return { groups, byId: new Map(groups.map((group) => [group.id, group.name])) }
  }, [projects, t])
}
