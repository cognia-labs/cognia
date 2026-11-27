"use client"

/**
 * One team files place as a Files backend (ADR-0262 S5): the folder in view
 * (or the workspace's Trash) read from the collaboration server under the
 * lens's view, and the `team` operations over it.
 *
 * - Reads again after a change, when the window regains focus or becomes
 *   visible, and every 30 seconds while mounted, as the paired library does;
 *   a read that a newer one overtook is dropped.
 * - What this person may do comes from the workspace's rollout state, their
 *   role and the device: a phone reads only, a Viewer reads only, ending a
 *   trashed file for good takes a Maintainer, and what the first version does
 *   not offer is held back with its reason (`TEAM_FILES_HELD_BACK`).
 * - Folders made on the page stay pending until something lands in them.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import type { FilesBackend } from "@/hooks/files-library/files-backend"
import type { LibraryFolder } from "@/lib/db/files-library-types"
import type { FilesCapabilities } from "@/lib/files-library/ops"
import {
  parseTeamFolderId,
  teamParentPath,
  teamViewForLens,
} from "@/lib/files-library/team-section"
import type { FilesEntry, FilesLens, FilesTeamSection } from "@/lib/files-library/types"
import { isCapacitor } from "@/lib/platform/detect"
import type { TeamFilesClient } from "@/lib/team-files/client"
import {
  TEAM_FILES_HELD_BACK,
  teamFileToFilesEntry,
  teamFilesErrorCode,
  teamFolderChain,
  teamFolderRow,
  teamWriteHeldBack,
} from "@/lib/team-files/files-entries"
import { createTeamFilesOps, type TeamPendingFolders } from "@/lib/team-files/files-ops"
import type { TeamWorkspace } from "@/lib/team-files/session"
import type { TeamFileEntry } from "@/types/team-files"

import { useTeamFilesSession, type TeamFilesSessionDeps } from "./use-team-files-client"
import { useTeamWorkspaces, type TeamWorkspacesDeps } from "./use-team-workspaces"

/** Re-read on this interval while the place is in view. */
export const TEAM_FILES_REFRESH_MS = 30_000
/** The largest team file the page downloads into memory; beyond it the CLI does. */
export const TEAM_FILES_PAGE_MAX_BYTES = 2 * 1024 * 1024 * 1024
/** The largest team file the preview reads. */
export const TEAM_FILES_PREVIEW_MAX_BYTES = 50 * 1024 * 1024
/** Items asked for per page of a listing. */
const PAGE_LIMIT = 500

interface Listing {
  /** The read this answers, so a stale one is never shown for another place. */
  for: string
  files: TeamFileEntry[]
  folders: { name: string; path: string }[]
}

export interface TeamFilesBackendDeps extends TeamFilesSessionDeps, TeamWorkspacesDeps {
  /** A phone reads team files only; tests pass it. */
  phone?: boolean
  refreshIntervalMs?: number
}

/** Every page of the folder (or the Trash) under one view. */
async function readPlace(
  client: TeamFilesClient,
  section: FilesTeamSection,
  view: "all" | "mine" | "others" | "agent"
): Promise<Omit<Listing, "for">> {
  const files: TeamFileEntry[] = []
  const folders: { name: string; path: string }[] = []
  let cursor: string | undefined
  do {
    if (section.trash === true) {
      const page = await client.trashList(section.workspaceId, {
        limit: PAGE_LIMIT,
        ...(cursor ? { cursor } : {}),
      })
      files.push(...page.items)
      cursor = page.nextCursor
    } else {
      const page = await client.list(section.workspaceId, {
        ...(section.path ? { prefix: section.path } : {}),
        view,
        limit: PAGE_LIMIT,
        ...(cursor ? { cursor } : {}),
      })
      for (const item of page.items) {
        if (item.kind === "folder") folders.push({ name: item.name, path: item.path })
        else files.push(item)
      }
      cursor = page.nextCursor
    }
  } while (cursor)
  return { files, folders }
}

/** What this person may do in the workspace, with the reasons for what they may not. */
export function teamPlaceCapabilities(
  workspace: TeamWorkspace | undefined,
  phone: boolean
): FilesCapabilities {
  const write = teamWriteHeldBack({
    phone,
    role: workspace?.role ?? null,
    featureState: workspace?.featureState ?? null,
  })
  const maintainer =
    workspace?.role === null || workspace?.role === undefined || workspace.role === "maintainer"
  return {
    createDocuments: TEAM_FILES_HELD_BACK.createDocuments,
    share: TEAM_FILES_HELD_BACK.share,
    // A team file has no surface of its own: Open previews it here.
    open: "preview",
    maxTransferBytes: TEAM_FILES_PAGE_MAX_BYTES,
    maxPreviewBytes: TEAM_FILES_PREVIEW_MAX_BYTES,
    workspaceFiles: true,
    write: write ?? true,
    deleteForever: write ?? (maintainer ? true : TEAM_FILES_HELD_BACK.maintainer),
    organize: TEAM_FILES_HELD_BACK.organize,
    duplicate: TEAM_FILES_HELD_BACK.duplicate,
    // Stages the current version for the next message (S6); reading is enough.
    useInChat: true,
  }
}

export function useTeamFilesBackend(
  section: FilesTeamSection,
  lens: FilesLens,
  deps: TeamFilesBackendDeps = {}
): FilesBackend {
  const session = useTeamFilesSession(
    deps.resolveContext ? { resolveContext: deps.resolveContext } : {}
  )
  const { view: workspacesView } = useTeamWorkspaces({
    ...(deps.resolveContext ? { resolveContext: deps.resolveContext } : {}),
    ...(deps.fetchCapabilities ? { fetchCapabilities: deps.fetchCapabilities } : {}),
    ...(deps.now ? { now: deps.now } : {}),
  })
  const workspace =
    workspacesView.status === "ready"
      ? workspacesView.workspaces.find((candidate) => candidate.id === section.workspaceId)
      : undefined
  const phone = deps.phone ?? isCapacitor()
  const refreshMs = deps.refreshIntervalMs ?? TEAM_FILES_REFRESH_MS

  const view = teamViewForLens(lens)
  const readKey = JSON.stringify([
    // Resolving, no session and a session are three different reads.
    session === undefined ? "resolving" : session === null ? "none" : session.scope,
    section.workspaceId,
    section.path,
    section.trash === true,
    typeof view === "string" ? view : "held-back",
  ])

  const [listing, setListing] = useState<Listing | null>(null)
  const [error, setError] = useState<{ for: string; code: string } | null>(null)
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set())
  const generation = useRef(0)

  // Without a session, and under a held-back lens, there is nothing to read:
  // both are derived below, so a read only ever sets state once it answers.
  const read = useCallback((): Promise<void> => {
    if (!session || typeof view !== "string") return Promise.resolve()
    const run = ++generation.current
    return readPlace(session.client, section, view).then(
      (place) => {
        if (run !== generation.current) return
        setListing({ for: readKey, ...place })
        setError(null)
      },
      (caught: unknown) => {
        if (run !== generation.current) return
        setError({ for: readKey, code: teamFilesErrorCode(caught) })
      }
    )
    // `readKey` captures the session, the place and the view.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readKey])

  useEffect(() => {
    void read()
  }, [read])

  useEffect(() => {
    const again = () => {
      if (document.visibilityState === "visible") void read()
    }
    window.addEventListener("focus", again)
    document.addEventListener("visibilitychange", again)
    const timer = setInterval(again, refreshMs)
    return () => {
      window.removeEventListener("focus", again)
      document.removeEventListener("visibilitychange", again)
      clearInterval(timer)
    }
  }, [read, refreshMs])

  const pendingApi = useMemo<TeamPendingFolders>(
    () => ({
      has: (id) => pending.has(id),
      add: (id) => setPending((current) => new Set(current).add(id)),
      remove: (id) =>
        setPending((current) => {
          const next = new Set(current)
          next.delete(id)
          return next
        }),
      settle: (path) =>
        setPending((current) => {
          // A file at `path` makes every folder on its way real.
          const next = new Set<string>()
          for (const id of current) {
            const folder = parseTeamFolderId(id)
            const real =
              folder !== null &&
              folder.workspaceId === section.workspaceId &&
              (path === folder.path || path.startsWith(`${folder.path}/`))
            if (!real) next.add(id)
          }
          return next
        }),
    }),
    [pending, section.workspaceId]
  )

  const capabilities = useMemo(() => teamPlaceCapabilities(workspace, phone), [workspace, phone])
  const workspaceName = workspace?.name ?? section.workspaceId

  const ops = useMemo(
    () =>
      createTeamFilesOps({
        // Until the session resolves (or with none) every call refuses.
        client: session ? session.client : null,
        workspaceId: section.workspaceId,
        workspaceName,
        capabilities: session
          ? capabilities
          : {
              ...capabilities,
              write: TEAM_FILES_HELD_BACK.readOnly,
              deleteForever: TEAM_FILES_HELD_BACK.readOnly,
            },
        pending: pendingApi,
        onChanged: () => void read(),
      }),
    [session, section.workspaceId, workspaceName, capabilities, pendingApi, read]
  )

  // A held-back lens lists nothing (the store never lands on one here).
  const heldBackLens = typeof view !== "string"
  const current = useMemo<Listing | null>(
    () =>
      heldBackLens
        ? { for: readKey, files: [], folders: [] }
        : listing && listing.for === readKey
          ? listing
          : null,
    [heldBackLens, listing, readKey]
  )
  const userId = session?.userId ?? ""
  const entries = useMemo<FilesEntry[] | undefined>(
    () => current?.files.map((file) => teamFileToFilesEntry(file, { userId })),
    [current, userId]
  )

  const folders = useMemo<LibraryFolder[]>(() => {
    // A team folder is a path prefix with no change time of its own; the rows
    // carry none and the page draws none for them.
    const name = workspace?.name ?? section.workspaceId
    const rows = teamFolderChain(
      section.workspaceId,
      name,
      section.trash === true ? "" : section.path,
      0
    )
    const seen = new Set(rows.map((row) => row.id))
    for (const folder of current?.folders ?? []) {
      const row = teamFolderRow(section.workspaceId, folder.path, folder.name, 0)
      if (!seen.has(row.id)) {
        seen.add(row.id)
        rows.push(row)
      }
    }
    for (const id of pending) {
      const folder = parseTeamFolderId(id)
      if (!folder || folder.workspaceId !== section.workspaceId || seen.has(id)) continue
      // Pending folders show where they were made: under the folder in view.
      if (teamParentPath(folder.path) !== section.path) continue
      seen.add(id)
      rows.push(teamFolderRow(section.workspaceId, folder.path, folder.path.split("/").at(-1)!, 0))
    }
    return rows
  }, [current, pending, section.workspaceId, section.path, section.trash, workspace?.name])

  const visiblePending = useMemo(
    () => new Set([...pending].filter((id) => folders.some((folder) => folder.id === id))),
    [pending, folders]
  )

  const refresh = useCallback(() => read(), [read])
  const currentError =
    session === null
      ? "team_files_signed_out"
      : error && error.for === readKey
        ? error.code
        : undefined

  return useMemo<FilesBackend>(
    () => ({
      source: {
        entries: currentError && !current ? undefined : entries,
        imagesTruncated: false,
        loadMoreImages: () => undefined,
        folders,
        refresh,
        ...(currentError ? { error: currentError } : {}),
        pendingFolderIds: visiblePending,
      },
      ops,
    }),
    [entries, current, currentError, folders, refresh, visiblePending, ops]
  )
}
