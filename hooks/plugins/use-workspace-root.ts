"use client"

/**
 * The open workspace's primary folder, or null when no workspace is open.
 *
 * Project-scoped agent packages live under it: Pi's `.pi/settings.json`, the
 * other hosts' project settings files, and the folder a cogpack import installs
 * project-scope Pi packages into.
 */

import { useMemo } from "react"

import { primaryRootOf } from "@/lib/workspace/roots"
import { useProjectStore } from "@/stores/project/project-store"

export function useWorkspaceRoot(): string | null {
  const projects = useProjectStore((s) => s.projects)
  const activeProjectId = useProjectStore((s) => s.activeProjectId)
  return useMemo(() => {
    const project = projects.find((p) => p.id === activeProjectId)
    return project ? (primaryRootOf(project)?.path ?? null) : null
  }, [projects, activeProjectId])
}
