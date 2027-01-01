/**
 * Reading team files from another module (ADR-0262): the `team-files-queries`
 * port, over the same client, session and access rules as the Files page.
 */

import { FilesBackendError } from "@/lib/files-library/ops"
import { isCapacitor } from "@/lib/platform/detect"
import type { TeamFileEntry, TeamFileFolder, TeamFileListPage } from "@/types/team-files"
import type { TeamFilesItem, TeamFilesQueries } from "@/types/modules/ports/team-files-queries"

import { isTeamFilesError } from "./errors"
import { inFilesTerms, teamChangeCapabilities, teamFilesErrorCode } from "./files-entries"
import { teamFolderExists } from "./folders"
import { loadTeamWorkspaces, resolveTeamFilesSession } from "./session"

/** How often a place in view, and a subscription, asks whether anything changed. */
export const TEAM_FILES_REFRESH_MS = 30_000

const PAGE_LIMIT = 200

export interface TeamFilesQueriesDeps {
  resolveSession?: typeof resolveTeamFilesSession
  refreshMs?: number
}

function entryItem(entry: TeamFileEntry): TeamFilesItem {
  const { id, byteLength, sha256, mediaType } = entry.currentVersion
  return {
    kind: "entry",
    workspaceId: entry.workspaceId,
    id: entry.id,
    name: entry.name,
    path: entry.path,
    revision: entry.revision,
    ...(entry.trashedAt !== null ? { trashedAt: entry.trashedAt } : {}),
    version: { id, byteLength, sha256, mediaType },
  }
}

function folderItem(
  workspaceId: string,
  folder: Pick<TeamFileFolder, "name" | "path"> &
    Partial<Pick<TeamFileFolder, "id" | "revision" | "restricted" | "trashedAt">>
): TeamFilesItem {
  return {
    kind: "folder",
    workspaceId,
    name: folder.name,
    path: folder.path,
    restricted: folder.restricted === true,
    ...(folder.id !== undefined ? { id: folder.id } : {}),
    ...(folder.revision !== undefined ? { revision: folder.revision } : {}),
    ...(typeof folder.trashedAt === "number" ? { trashedAt: folder.trashedAt } : {}),
  }
}

/** Where a listing says the workspace's files stand, for `since`. */
function positionOf(page: TeamFileListPage): string {
  // An older server only counts changes, which is no `since` it would take.
  return page.snapshot ?? String(page.snapshotSeq ?? "")
}

function hiddenPage(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden"
}

export function createTeamFilesQueries(deps: TeamFilesQueriesDeps = {}): TeamFilesQueries {
  const resolveSession = deps.resolveSession ?? resolveTeamFilesSession
  const signedIn = async () => {
    const resolved = await resolveSession()
    if (!resolved) throw new FilesBackendError("team_files_signed_out")
    return resolved
  }

  return {
    list: ({ workspaceId, path = "", limit = PAGE_LIMIT, signal, ...options }) =>
      inFilesTerms(async () => {
        const { client } = (await signedIn()).session
        const page = await client.list(workspaceId, {
          ...options,
          ...(path ? { prefix: path } : {}),
          limit,
          ...(signal ? { signal } : {}),
        })
        if (
          options.cursor === undefined &&
          !(await teamFolderExists(client, workspaceId, path, {
            listed: page,
            ...(signal ? { signal } : {}),
          }))
        ) {
          throw new FilesBackendError("team_files_not_found")
        }
        return {
          items: page.items.map((item) =>
            item.kind === "folder" ? folderItem(workspaceId, item) : entryItem(item)
          ),
          ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
          position: positionOf(page),
        }
      }),

    get: ({ workspaceId, kind, id, signal }) =>
      inFilesTerms(async () => {
        const { client } = (await signedIn()).session
        const options = signal ? { signal } : {}
        try {
          return kind === "entry"
            ? entryItem(await client.entry(workspaceId, id, options))
            : folderItem(workspaceId, await client.folder(workspaceId, id, options))
        } catch (error) {
          if (isTeamFilesError(error) && error.kind === "not_found") return null
          throw error
        }
      }),

    allowedActions: ({ workspaceId, kind, id, signal }) =>
      inFilesTerms(async () => {
        const { session, context } = await signedIn()
        const [standing, workspaces] = await Promise.all([
          session.client.resourceAccess(
            workspaceId,
            { resourceKind: kind, resourceId: id },
            signal ? { signal } : {}
          ),
          loadTeamWorkspaces(context),
        ])
        if (!standing || standing.access === "none") return null
        const workspace = workspaces.find((candidate) => candidate.id === workspaceId)
        const changes = teamChangeCapabilities(
          {
            phone: isCapacitor(),
            role: workspace?.role ?? null,
            featureState: workspace?.featureState ?? null,
            archived: workspace?.archived ?? false,
          },
          standing.access
        )
        return {
          change: changes.write === true,
          deleteForever: changes.deleteForever === true,
          share: standing.canShare,
          manage: standing.canManage,
        }
      }),

    subscribe: ({ workspaceId, since }, listener) => {
      let position = since
      let asking: AbortController | null = null
      let stopped = false
      const ask = async () => {
        if (asking || hiddenPage()) return
        const controller = new AbortController()
        asking = controller
        try {
          const { client } = (await signedIn()).session
          const page = await client.list(workspaceId, {
            limit: 1,
            ...(position !== undefined ? { since: position } : {}),
            signal: controller.signal,
          })
          if (stopped || page.unchanged) return
          const before = position
          position = positionOf(page)
          if (before !== undefined && before !== position) listener.changed(position)
        } catch (error) {
          if (!stopped) listener.failed?.(teamFilesErrorCode(error))
        } finally {
          asking = null
        }
      }
      void ask()
      const timer = setInterval(() => void ask(), deps.refreshMs ?? TEAM_FILES_REFRESH_MS)
      return () => {
        stopped = true
        clearInterval(timer)
        asking?.abort()
      }
    },
  }
}
