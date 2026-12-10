import { open as openDialog } from "@tauri-apps/plugin-dialog"
import { nanoid } from "nanoid"
import type { Project } from "@/types"
import { isTauri } from "@/lib/tauri"
import { useProjectStore } from "@/stores/project/project-store"
import { isPairedWorkspaceClient } from "@/lib/workspace/project-writes"
import { primaryRootOf } from "@/lib/workspace/roots"

/** Last path segment, for the default workspace name. */
function basename(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? path
}

/**
 * Create-or-activate a single-root workspace for `path`, then activate it.
 *
 * Dedupes: if a workspace already has `path` as its primary root, that
 * workspace is re-activated instead of creating a duplicate. This is the
 * shared sink for every "open" entry point (menu / Cmd+O / title-bar / deep
 * link / Source Control / New workspace), so re-opening a folder never piles up
 * workspaces. A live match wins; an ARCHIVED one is restored rather than
 * cloned, because the clone would start with none of the conversations,
 * knowledge or instructions the archived row still holds.
 *
 * `name` overrides the folder-derived default; only creation passes it.
 */
export function openPathAsWorkspace(path: string, name?: string): Project | null {
  const trimmed = path.trim()
  if (!trimmed) return null
  const { projects, createProject, setActiveProject, unarchiveProject } = useProjectStore.getState()
  const matching = projects.filter((p) => primaryRootOf(p)?.path === trimmed)
  const existing = matching.find((p) => !p.isArchived) ?? matching[0]
  if (isPairedWorkspaceClient()) {
    // Paired clients mirror the Host's `projects` rows (F13): switching to an
    // already-live Host workspace is safe, but creating an orphan row or
    // locally unarchiving an archived Host workspace would diverge from Host.
    if (existing && !existing.isArchived) {
      setActiveProject(existing.id)
      return existing
    }
    return null
  }
  if (existing) {
    if (existing.isArchived) unarchiveProject(existing.id)
    setActiveProject(existing.id)
    return useProjectStore.getState().projects.find((p) => p.id === existing.id) ?? existing
  }
  const created = createProject({
    // "New workspace" passes the name the user typed, which the folder name is
    // only a sanitized derivative of ("My App: v2" becomes `My App- v2` on
    // disk). Opening an existing folder passes nothing and keeps the basename.
    name: name?.trim() || basename(trimmed),
    roots: [{ id: `root-${nanoid()}`, path: trimmed, isPrimary: true }],
  })
  setActiveProject(created.id)
  return created
}

/**
 * {@link openPathAsWorkspace} once the workspace list has loaded. The dedupe
 * reads the in-memory list, so an entry point that can fire before boot
 * hydrated it (a deep link that launched the app, F42) would find nothing and
 * create a second workspace for a folder that already has one; `load()` is
 * idempotent and scoped to the runtime target, so awaiting it costs nothing
 * once the app is up.
 */
export async function openPathAsWorkspaceWhenLoaded(
  path: string,
  name?: string
): Promise<Project | null> {
  await useProjectStore.getState().load()
  return openPathAsWorkspace(path, name)
}

/**
 * "Open folder as workspace" flow: pick a directory natively, then
 * create-or-activate a workspace for it via {@link openPathAsWorkspace}.
 * Returns the project, or null when not on desktop or the picker was cancelled.
 * Shared by the workspace switcher, ⌘K command palette, the File menu /
 * title-bar "Open Workspace", and the Source Control "Open folder".
 */
export async function openFolderAsWorkspace(): Promise<Project | null> {
  if (!isTauri()) return null
  const picked = await openDialog({ directory: true, multiple: false })
  if (typeof picked !== "string") return null
  return openPathAsWorkspaceWhenLoaded(picked)
}
