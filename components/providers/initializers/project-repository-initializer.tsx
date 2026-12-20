"use client"

import { useEffect } from "react"

import { isTauri } from "@/lib/platform/detect"
import { captureProjectRepository } from "@/lib/workspace/project-repository"
import { primaryRootOf } from "@/lib/workspace/roots"
import { useProjectStore } from "@/stores/project/project-store"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"

/** Waits for boot to settle before reading every workspace's checkout. */
export const PROJECT_REPOSITORY_SCAN_DELAY_MS = 5_000

type Capture = typeof captureProjectRepository

/**
 * Every live workspace's primary folder, `""` for one with none. A workspace
 * whose last folder was removed is in the map too, so the change is seen and
 * the repository it no longer has is cleared.
 */
function primaryPaths(projects: readonly Project[]): Map<string, string> {
  const paths = new Map<string, string>()
  for (const project of projects) {
    if (project.isArchived) continue
    paths.set(project.id, primaryRootOf(project)?.path?.trim() ?? "")
  }
  return paths
}

/**
 * Record each workspace's repository from its checkout (ADR-0224), so an
 * always-on host that lacks the folder can clone it: once after boot for
 * every workspace, then whenever a workspace's primary folder changes.
 * Desktop only, the shell that has the folders and git.
 *
 * A reading lands only while it is still the newest one for its workspace and
 * the workspace's folder is still the one that was read: a slow read of the
 * old folder must not overwrite the repository a newer folder recorded.
 */
export function ProjectRepositoryInitializer({
  capture = captureProjectRepository,
}: {
  capture?: Capture
}) {
  useEffect(() => {
    if (!isTauri()) return
    let cancelled = false
    let known = new Map<string, string>()
    const generations = new Map<string, number>()

    const currentPath = (id: string) => {
      const project = useProjectStore.getState().projects.find((item) => item.id === id)
      return project ? (primaryRootOf(project)?.path?.trim() ?? "") : undefined
    }

    const read = async (ids: readonly string[]) => {
      for (const id of ids) {
        if (cancelled) return
        const project = useProjectStore.getState().projects.find((item) => item.id === id)
        if (!project) continue
        const generation = (generations.get(id) ?? 0) + 1
        generations.set(id, generation)
        const readPath = primaryRootOf(project)?.path?.trim() ?? ""
        await capture(project, {
          update: (projectId, repository) => {
            if (cancelled || generations.get(projectId) !== generation) return
            if (currentPath(projectId) !== readPath) return
            useProjectStore.getState().updateProject(projectId, { repository })
          },
        }).catch(() => undefined)
      }
    }

    const scanAll = () => {
      const { projects, loaded } = useProjectStore.getState()
      if (!loaded) return false
      known = primaryPaths(projects)
      // A folderless workspace only needs reading to clear what it recorded.
      const ids = projects
        .filter((project) => known.has(project.id))
        .filter((project) => known.get(project.id) || project.repository)
        .map((project) => project.id)
      void read(ids)
      return true
    }

    // The first scan waits for the delay and for the list to load, whichever
    // comes last; after it, only workspaces whose primary folder changed.
    let scanned = false
    let delayElapsed = false
    const timer = setTimeout(() => {
      delayElapsed = true
      scanned = scanAll()
    }, PROJECT_REPOSITORY_SCAN_DELAY_MS)

    const unsubscribe = useProjectStore.subscribe((next, previous) => {
      if (!scanned) {
        if (delayElapsed && next.loaded && !previous.loaded) scanned = scanAll()
        return
      }
      if (next.projects === previous.projects) return
      const current = primaryPaths(next.projects)
      const moved = [...current]
        .filter(([id, path]) => (known.has(id) ? known.get(id) !== path : path !== ""))
        .map(([id]) => id)
      known = current
      if (moved.length > 0) void read(moved)
    })

    return () => {
      cancelled = true
      clearTimeout(timer)
      unsubscribe()
    }
  }, [capture])

  return null
}

export default ProjectRepositoryInitializer
