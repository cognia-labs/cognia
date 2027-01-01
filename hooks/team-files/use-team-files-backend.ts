"use client"

/**
 * One team files place as a Files backend (ADR-0262): the folder in view
 * (or the workspace's Trash) read from the collaboration server under the
 * lens's view, and the `team` operations over it.
 *
 * - Reads again after a change, when the window regains focus or becomes
 *   visible, and every 30 seconds while mounted, as the paired library does;
 *   a read that a newer one overtook is dropped.
 * - What this person may do comes from the workspace's rollout state, the
 *   device, and their access to the place and to each item in it, as the
 *   server answers it (their role, where an older server says nothing). What
 *   the first version does not offer is held back with its reason
 *   (`TEAM_FILES_HELD_BACK`).
 * - A read brings back as much as is on screen, so what "load more" added
 *   stays through a change or a refresh.
 * - A toolbar search is its own paged read (`./use-team-search`), read again
 *   whenever the workspace's files have changed. A file or folder is one thing
 *   by its server id however it was read, and the newest read of it is shown.
 * - The file chosen on the page is asked for by its id when it is not among
 *   what was read: a link can name one past the loaded pages.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import type { FilesBackend, FilesSource } from "@/hooks/files-library/files-backend"
import type { LibraryFolder } from "@/lib/db/files-library-types"
import {
  FilesBackendError,
  type FilesCapabilities,
  type FilesFolderMeta,
  type FilesOps,
  type FilesTarget,
  type FilesTrashedFolder,
} from "@/lib/files-library/ops"
import {
  parseTeamEntryKey,
  teamEntryKey,
  teamFolderId,
  teamParentPath,
  teamViewForLens,
} from "@/lib/files-library/team-section"
import type { FilesAccess, FilesEntry } from "@/lib/files-library/types"
import type { FilesLens, FilesTeamSection } from "@/types/files-library/places"
import { isCapacitor } from "@/lib/platform/detect"
import type { TeamFilesClient } from "@/lib/team-files/client"
import { isTeamFilesError } from "@/lib/team-files/errors"
import {
  TEAM_FILES_HELD_BACK,
  teamFileToFilesEntry,
  teamFilesDenied,
  teamFilesErrorCode,
  teamFolderChain,
  teamChangeCapabilities,
  teamFolderRow,
  teamTargetCapabilities,
  teamTrashedFolder,
  type TeamStanding,
} from "@/lib/team-files/files-entries"
import { createTeamFilesOps } from "@/lib/team-files/files-ops"
import { teamFolderExists } from "@/lib/team-files/folders"
import { teamPathKey } from "@/lib/team-files/location"
import { supportsStreamingDownload } from "@/lib/team-files/native-download"
import { TEAM_FILES_REFRESH_MS } from "@/lib/team-files/queries"
import type { TeamWorkspace } from "@/lib/team-files/session"
import type {
  TeamFileEntry,
  TeamFileFolder,
  TeamFileListPage,
  TeamFileSharedItem,
} from "@/types/team-files"

import { usePersonNames } from "./use-person-names"
import { useTeamFilesSession, type TeamFilesSessionDeps } from "./use-team-files-client"
import { useTeamSearch } from "./use-team-search"
import { useTeamWorkspaces, type TeamWorkspacesDeps } from "./use-team-workspaces"

/** The largest team file the page downloads into memory; beyond it the CLI does. */
export const TEAM_FILES_PAGE_MAX_BYTES = 2 * 1024 * 1024 * 1024
/** The largest team file the preview reads. */
export const TEAM_FILES_PREVIEW_MAX_BYTES = 50 * 1024 * 1024
/** Items asked for per page of a listing (F04: first page paints immediately). */
export const TEAM_FILES_PAGE_LIMIT = 200
/** The most the server puts on one page: what reading a long place again asks for. */
const TEAM_FILES_MAX_PAGE_LIMIT = 1000

interface ListedFolder {
  name: string
  path: string
  id?: string
  revision?: number
  restricted?: boolean
  canAccess?: boolean
  access?: FilesAccess
}

const EMPTY_FOLDERS: ListedFolder[] = []
const EMPTY_TRASHED_FOLDERS: FilesTrashedFolder[] = []

/** A folder with the change number its workspace had when it was read. */
interface SeenFolder extends ListedFolder {
  id: string
  workspaceId: string
  listedSeq?: number
}

interface Listing {
  /** The read this answers, so a stale one is never shown for another place. */
  for: string
  client: TeamFilesClient
  workspaceId: string
  files: TeamFileEntry[]
  folders: ListedFolder[]
  /** The folder in view itself, where the server names it. */
  folder?: TeamFileFolder
  trashedFolders?: FilesTrashedFolder[]
  sharedItems?: TeamFileSharedItem[]
  nextCursor?: string
  snapshotSeq?: number
  /** Another one when the workspace's files or this person's access changed. */
  snapshot?: string
  /** What this person may do in the folder in view. */
  access?: FilesAccess
}

/** The rows a listing has read, whatever they are. */
function rowCount(listing: ListedRows): number {
  return (
    listing.files.length +
    listing.folders.length +
    (listing.trashedFolders?.length ?? 0) +
    (listing.sharedItems?.length ?? 0)
  )
}

export interface TeamFilesBackendDeps extends TeamFilesSessionDeps, TeamWorkspacesDeps {
  /** A phone reads team files only; tests pass it. */
  phone?: boolean
  refreshIntervalMs?: number
  /** Override items per server page (tests). */
  pageLimit?: number
  /** Active toolbar search query. */
  search?: string
  /** Scope of server-side search in Team Files (`workspace` or `org`, F10a). */
  searchScope?: "workspace" | "org"
  /** Debounce delay for server-side team search (tests). */
  searchDebounceMs?: number
  /** The item the page shows a preview of. */
  selectedKey?: string | null
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError"
}

type ListedRows = Omit<Listing, "for" | "client" | "workspaceId">

const NOTHING_READ: ListedRows = { files: [], folders: [] }

/** `page` after what `base` holds, each item once. */
function mergeListPage(base: ListedRows, page: TeamFileListPage): ListedRows {
  const fileById = new Map(base.files.map((file) => [file.id, file]))
  const folderByKey = new Map(base.folders.map((folder) => [teamPathKey(folder.path), folder]))
  const applyItems = (items: TeamFileListPage["items"] | undefined) => {
    for (const item of items ?? []) {
      if (item.kind === "folder") {
        folderByKey.set(teamPathKey(item.path), {
          name: item.name,
          path: item.path,
          ...(item.id ? { id: item.id } : {}),
          ...(item.revision !== undefined ? { revision: item.revision } : {}),
          ...(item.restricted !== undefined ? { restricted: item.restricted } : {}),
          ...(item.canAccess !== undefined ? { canAccess: item.canAccess } : {}),
          ...(item.access !== undefined ? { access: item.access } : {}),
        })
      } else {
        const { kind: _kind, ...entry } = item
        fileById.set(entry.id, entry)
      }
    }
  }
  applyItems(page.changedBeforeCursor)
  applyItems(page.items)
  const folder = page.folder ?? base.folder
  return {
    files: [...fileById.values()],
    folders: [...folderByKey.values()],
    ...(folder ? { folder } : {}),
    ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    ...(page.snapshotSeq !== undefined ? { snapshotSeq: page.snapshotSeq } : {}),
    ...(page.snapshot !== undefined ? { snapshot: page.snapshot } : {}),
    ...(page.access !== undefined ? { access: page.access } : {}),
  }
}

/** Whether two pages were read from the same files with the same access. */
function sameState(a: ListedRows, b: ListedRows): boolean {
  return a.snapshotSeq === b.snapshotSeq && a.snapshot === b.snapshot
}

function mergeById<T>(base: readonly T[], next: readonly T[], idOf: (item: T) => string): T[] {
  const byId = new Map(base.map((item) => [idOf(item), item]))
  for (const item of next) byId.set(idOf(item), item)
  return [...byId.values()]
}

interface PlaceReader {
  client: TeamFilesClient
  section: FilesTeamSection
  view: "all" | "mine" | "others" | "agent"
  signal: AbortSignal
}

/**
 * The page at `cursor` (the first without one) after what `base` holds.
 * Null when nothing changed since `since`.
 */
async function readPage(
  { client, section, view, signal }: PlaceReader,
  base: ListedRows,
  options: { limit: number; cursor?: string; since?: ListedRows }
): Promise<ListedRows | null> {
  const paging = {
    limit: options.limit,
    ...(options.cursor ? { cursor: options.cursor } : {}),
    signal,
  }
  if (section.sharedWithMe === true) {
    const page = await client.sharedWithMe(paging)
    return {
      ...NOTHING_READ,
      sharedItems: mergeById(base.sharedItems ?? [], page.items, (item) => item.grant.id),
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    }
  }
  if (section.trash === true) {
    const page = await client.trashList(section.workspaceId, paging)
    return {
      files: mergeById(base.files, page.items, (file) => file.id),
      folders: [],
      trashedFolders: mergeById(
        base.trashedFolders ?? [],
        (page.folders ?? []).map(teamTrashedFolder),
        (folder) => folder.id
      ),
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    }
  }
  const page = await client.list(section.workspaceId, {
    ...paging,
    ...(section.path ? { prefix: section.path } : {}),
    view,
    ...(options.since?.snapshot !== undefined ? { since: options.since.snapshot } : {}),
  })
  return page.unchanged ? null : mergeListPage(base, page)
}

/**
 * The place from its start, `wanted` rows deep or to its end, as one state of
 * it: a folder that changes between two pages stops at the last page of the
 * first state. Null when nothing changed since `since`. A folder that is not
 * there is refused: its listing alone reads like an empty one's.
 */
async function readFromStart(
  reader: PlaceReader,
  options: { pageLimit: number; wanted: number; since?: ListedRows }
): Promise<ListedRows | null> {
  const limitFor = (missing: number) =>
    Math.max(options.pageLimit, Math.min(missing, TEAM_FILES_MAX_PAGE_LIMIT))
  let rows = await readPage(reader, NOTHING_READ, {
    limit: limitFor(options.wanted),
    ...(options.since ? { since: options.since } : {}),
  })
  while (rows?.nextCursor && rowCount(rows) < options.wanted) {
    const next: ListedRows | null = await readPage(reader, rows, {
      limit: limitFor(options.wanted - rowCount(rows)),
      cursor: rows.nextCursor,
    })
    if (!next || !sameState(next, rows)) break
    rows = next
  }
  const { client, section, signal } = reader
  if (
    rows &&
    rowCount(rows) === 0 &&
    !rows.folder &&
    section.trash !== true &&
    section.sharedWithMe !== true &&
    !(await teamFolderExists(client, section.workspaceId, section.path, {
      listed: { items: [] },
      signal,
    }))
  ) {
    throw new FilesBackendError("team_files_not_found")
  }
  return rows
}

const UNKNOWN_STANDING: Omit<TeamStanding, "phone"> = {
  role: null,
  featureState: null,
  archived: false,
}

function standingOf(workspace: TeamWorkspace | undefined, phone: boolean): TeamStanding {
  return workspace
    ? {
        phone,
        role: workspace.role,
        featureState: workspace.featureState,
        archived: workspace.archived,
      }
    : { phone, ...UNKNOWN_STANDING }
}

/**
 * What this person may do in the workspace, or in the folder they have
 * `access` to, with the reasons for what they may not.
 */
export function teamPlaceCapabilities(
  workspace: TeamWorkspace | undefined,
  phone: boolean,
  streaming = !phone && supportsStreamingDownload(),
  access?: FilesAccess
): FilesCapabilities {
  return {
    createDocuments: TEAM_FILES_HELD_BACK.createDocuments,
    share: TEAM_FILES_HELD_BACK.share,
    // A team file has no surface of its own: Open previews it here.
    open: "preview",
    // Tauri desktop & File System Access browsers stream to disk without a 2 GiB Blob cap.
    ...(streaming ? { saveAs: true } : { maxTransferBytes: TEAM_FILES_PAGE_MAX_BYTES }),
    maxPreviewBytes: TEAM_FILES_PREVIEW_MAX_BYTES,
    workspaceFiles: true,
    ...teamChangeCapabilities(standingOf(workspace, phone), access),
    organize: TEAM_FILES_HELD_BACK.organize,
    duplicate: TEAM_FILES_HELD_BACK.duplicate,
    // Stages the current version for the next message; reading is enough.
    useInChat: true,
  }
}

/** The place's calls, which read it again after each change, with what the page draws them by. */
function useTeamFilesOps(
  client: TeamFilesClient | null,
  workspaceId: string,
  workspaceName: string,
  capabilities: FilesCapabilities,
  capabilitiesOf: (target: FilesTarget) => FilesCapabilities,
  readAgain: () => Promise<void>
): FilesOps {
  return useMemo(
    () => ({
      ...createTeamFilesOps({
        client,
        workspaceId,
        workspaceName,
        capabilities,
        capabilitiesOf,
        onChanged: () => void readAgain(),
      }),
      capabilitiesOf,
    }),
    [client, workspaceId, workspaceName, capabilities, capabilitiesOf, readAgain]
  )
}

export function useTeamFilesBackend(
  section: FilesTeamSection,
  lens: FilesLens,
  deps: TeamFilesBackendDeps = {}
): FilesBackend {
  const session = useTeamFilesSession(
    deps.resolveContext ? { resolveContext: deps.resolveContext } : {}
  )
  const { view: workspacesView, refresh: refreshWorkspaces } = useTeamWorkspaces({
    ...(deps.resolveContext ? { resolveContext: deps.resolveContext } : {}),
    ...(deps.fetchCapabilities ? { fetchCapabilities: deps.fetchCapabilities } : {}),
    ...(deps.now ? { now: deps.now } : {}),
  })
  const workspaces = workspacesView.status === "ready" ? workspacesView.workspaces : undefined
  const workspace = workspaces?.find((candidate) => candidate.id === section.workspaceId)
  const phone = deps.phone ?? isCapacitor()
  const refreshMs = deps.refreshIntervalMs ?? TEAM_FILES_REFRESH_MS
  const pageLimit = deps.pageLimit ?? TEAM_FILES_PAGE_LIMIT

  const view = teamViewForLens(lens)
  const sessionKey = session === undefined ? "resolving" : session === null ? "none" : session.scope
  const readKey = JSON.stringify([
    // Resolving, no session and a session are three different reads.
    sessionKey,
    section.workspaceId,
    section.path,
    section.trash === true,
    section.sharedWithMe === true,
    typeof view === "string" ? view : "held-back",
  ])
  const client = session?.client ?? null
  const search =
    section.trash !== true && section.sharedWithMe !== true ? (deps.search ?? "").trim() : ""
  const searchScope = deps.searchScope ?? "workspace"

  const [listing, setListing] = useState<Listing | null>(null)
  const [loadingMoreState, setLoadingMoreState] = useState<{ for: string; loading: boolean }>({
    for: "",
    loading: false,
  })
  const [error, setError] = useState<{
    for: string
    code: string
    restrictedFolder?: { workspaceId: string; folderId: string; path: string }
  } | null>(null)
  const loadingMore = loadingMoreState.for === readKey && loadingMoreState.loading
  const generation = useRef(0)
  const listingRef = useRef<Listing | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const inflightRef = useRef<{ for: string; promise: Promise<void> } | null>(null)
  const loadMoreInflightRef = useRef<{ for: string; promise: Promise<void> } | null>(null)

  useEffect(() => {
    listingRef.current = listing
  }, [listing])

  const reader = (signal: AbortSignal): PlaceReader | null =>
    session && typeof view === "string" ? { client: session.client, section, view, signal } : null

  const failed = (caught: unknown) => {
    const code = teamFilesErrorCode(caught)
    const restrictedFolder =
      isTeamFilesError(caught) &&
      caught.kind === "forbidden" &&
      caught.reason === "restricted_folder" &&
      caught.resourceId
        ? {
            workspaceId: section.workspaceId,
            folderId: caught.resourceId,
            // The restriction can be on a folder above the one opened, and
            // that one is what access is asked for.
            path: caught.resourcePath ?? section.path,
          }
        : undefined
    setError({ for: readKey, code, ...(restrictedFolder ? { restrictedFolder } : {}) })
    if (teamFilesDenied(code)) setListing((prev) => (prev?.for === readKey ? null : prev))
  }

  /** What is on screen for this place, or nothing. */
  const shown = (): Listing | null =>
    listingRef.current?.for === readKey ? listingRef.current : null

  // Without a session, and under a held-back lens, there is nothing to read:
  // both are derived below, so a read only ever sets state once it answers.
  const read = useCallback(
    (options: { force?: boolean } = {}): Promise<void> => {
      const force = options.force === true
      const controller = new AbortController()
      const from = reader(controller.signal)
      if (!from) {
        // Bump generation and abort any departing read even when session is
        // resolving or signed out so late responses cannot paint into the page.
        generation.current += 1
        abortRef.current?.abort()
        abortRef.current = null
        inflightRef.current = null
        loadMoreInflightRef.current = null
        return Promise.resolve()
      }
      if (!force) {
        // Loading more reads the place too: starting over would drop its page.
        for (const running of [inflightRef.current, loadMoreInflightRef.current]) {
          if (running?.for === readKey) return running.promise
        }
      }
      abortRef.current?.abort()
      loadMoreInflightRef.current = null
      const run = ++generation.current
      abortRef.current = controller
      const listed = shown()
      const promise = readFromStart(from, {
        pageLimit,
        wanted: listed ? rowCount(listed) : 0,
        ...(!force && listed ? { since: listed } : {}),
      })
        .then(
          (rows) => {
            if (run !== generation.current || controller.signal.aborted) return
            setError(null)
            if (!rows) return
            setListing({
              for: readKey,
              client: from.client,
              workspaceId: section.workspaceId,
              ...rows,
            })
          },
          (caught: unknown) => {
            if (run !== generation.current || controller.signal.aborted || isAbortError(caught)) {
              return
            }
            failed(caught)
          }
        )
        .finally(() => {
          if (inflightRef.current?.promise === promise) inflightRef.current = null
        })
      inflightRef.current = { for: readKey, promise }
      return promise
    },
    // `readKey` captures the session, the place and the view.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [readKey, pageLimit]
  )

  const loadMoreEntries = useCallback((): Promise<void> => {
    if (loadMoreInflightRef.current?.for === readKey) return loadMoreInflightRef.current.promise
    if (!shown()?.nextCursor) return Promise.resolve()
    const run = generation.current
    const controller = abortRef.current ?? new AbortController()
    abortRef.current = controller
    const from = reader(controller.signal)
    if (!from) return Promise.resolve()
    setLoadingMoreState({ for: readKey, loading: true })
    const fetchMore = async (): Promise<ListedRows | null> => {
      // The place is being read again: go on from what that brings.
      if (inflightRef.current?.for === readKey) await inflightRef.current.promise
      const listed = shown()
      if (!listed?.nextCursor) return null
      const next = await readPage(from, listed, { limit: pageLimit, cursor: listed.nextCursor })
      if (!next || sameState(next, listed)) return next
      // Deltas cannot express removals before the cursor, so a folder that has
      // changed is read again from its start, one page deeper than on screen.
      return readFromStart(from, { pageLimit, wanted: rowCount(listed) + pageLimit })
    }
    const promise = fetchMore()
      .then(
        (rows) => {
          if (!rows || run !== generation.current || controller.signal.aborted) return
          setListing((prev) =>
            prev?.for === readKey
              ? { for: readKey, client: prev.client, workspaceId: prev.workspaceId, ...rows }
              : prev
          )
          setError(null)
        },
        (caught: unknown) => {
          if (run !== generation.current || controller.signal.aborted || isAbortError(caught)) {
            return
          }
          failed(caught)
        }
      )
      .finally(() => {
        if (loadMoreInflightRef.current?.promise === promise) {
          loadMoreInflightRef.current = null
        }
        setLoadingMoreState((prev) =>
          prev.for === readKey ? { for: readKey, loading: false } : prev
        )
      })
    loadMoreInflightRef.current = { for: readKey, promise }
    return promise
    // `readKey` captures the session, the place and the view.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readKey, pageLimit])

  useEffect(() => {
    void read()
    return () => {
      // Abort in-flight page reads when leaving the folder, switching scope, or unmounting.
      generation.current += 1
      abortRef.current?.abort()
      abortRef.current = null
      inflightRef.current = null
      loadMoreInflightRef.current = null
    }
  }, [read])

  // Where the workspace's files stand, which any of its folders' listings says.
  // A search waits for it: what it finds is only as new as the files were then.
  const standing =
    listing &&
    listing.client === client &&
    listing.workspaceId === section.workspaceId &&
    (listing.for === readKey || listing.snapshotSeq !== undefined)
      ? listing
      : null
  const position = standing
    ? JSON.stringify([standing.snapshotSeq ?? null, standing.snapshot ?? null])
    : error?.for === readKey
      ? ""
      : null
  const found = useTeamSearch({
    client,
    workspaceId: section.workspaceId,
    scope: searchScope,
    query: search,
    position,
    ...(standing?.snapshotSeq !== undefined ? { seq: standing.snapshotSeq } : {}),
    ...(deps.searchDebounceMs !== undefined ? { debounceMs: deps.searchDebounceMs } : {}),
  })
  const searchAgain = found.reload
  const searchesOrg = search !== "" && searchScope === "org"

  useEffect(() => {
    const again = () => {
      if (document.visibilityState !== "visible") return
      void read()
      // No listing here tells of a change in another workspace.
      if (searchesOrg) searchAgain()
    }
    window.addEventListener("focus", again)
    document.addEventListener("visibilitychange", again)
    const timer = setInterval(again, refreshMs)
    return () => {
      window.removeEventListener("focus", again)
      document.removeEventListener("visibilitychange", again)
      clearInterval(timer)
    }
  }, [read, refreshMs, searchesOrg, searchAgain])

  const activeListing = listing && listing.for === readKey ? listing : null
  const placeAccess = activeListing?.access
  const capabilities = useMemo<FilesCapabilities>(() => {
    const base = teamPlaceCapabilities(workspace, phone, undefined, placeAccess)
    if (!session) {
      // Until the session resolves (or with none) every call refuses.
      return {
        ...base,
        write: TEAM_FILES_HELD_BACK.readOnly,
        createFiles: TEAM_FILES_HELD_BACK.readOnly,
        deleteForever: TEAM_FILES_HELD_BACK.readOnly,
      }
    }
    if (section.sharedWithMe !== true) return base
    return {
      ...base,
      write: TEAM_FILES_HELD_BACK.sharedPlace,
      createFiles: TEAM_FILES_HELD_BACK.sharedPlace,
      deleteForever: TEAM_FILES_HELD_BACK.sharedPlace,
    }
  }, [workspace, phone, placeAccess, session, section.sharedWithMe])
  const workspaceName = workspace?.name ?? section.workspaceId

  const seenFolders = useMemo<ReadonlyMap<string, SeenFolder>>(() => {
    const byId = new Map<string, SeenFolder>()
    const note = (workspaceId: string, folder: ListedFolder, listedSeq: number | undefined) => {
      if (!folder.id) return
      const known = byId.get(folder.id)
      if (known && (known.revision ?? 0) > (folder.revision ?? 0)) return
      byId.set(folder.id, {
        ...folder,
        id: folder.id,
        workspaceId,
        ...(listedSeq !== undefined ? { listedSeq } : {}),
      })
    }
    for (const hit of found.hits ?? []) {
      if (!hit.folder) continue
      note(
        hit.workspaceId,
        hit.folder,
        // The change number is this workspace's own.
        hit.workspaceId === section.workspaceId ? found.seq : undefined
      )
    }
    const listedSeq = activeListing?.snapshotSeq
    if (activeListing?.folder) note(section.workspaceId, activeListing.folder, listedSeq)
    for (const folder of activeListing?.folders ?? EMPTY_FOLDERS) {
      note(section.workspaceId, folder, listedSeq)
    }
    return byId
  }, [found.hits, found.seq, activeListing, section.workspaceId])

  const folderMeta = useMemo<ReadonlyMap<string, FilesFolderMeta>>(() => {
    const map = new Map<string, FilesFolderMeta>()
    for (const folder of seenFolders.values()) {
      map.set(teamFolderId(folder.workspaceId, folder.path), {
        serverId: folder.id,
        path: folder.path,
        revision: folder.revision ?? 1,
        ...(folder.listedSeq !== undefined ? { listedSeq: folder.listedSeq } : {}),
        restricted: Boolean(folder.restricted),
        canAccess: folder.canAccess !== false,
        ...(folder.access !== undefined ? { access: folder.access } : {}),
      })
    }
    return map
  }, [seenFolders])

  const capabilitiesOf = useCallback(
    (target: FilesTarget): FilesCapabilities =>
      session
        ? teamTargetCapabilities(
            {
              capabilities,
              workspaceId: section.workspaceId,
              standingIn: (workspaceId) =>
                standingOf(
                  workspaces?.find((candidate) => candidate.id === workspaceId),
                  phone
                ),
              folderAccess: (workspaceId, path) =>
                workspaceId === section.workspaceId &&
                section.trash !== true &&
                teamPathKey(path) === teamPathKey(section.path)
                  ? placeAccess
                  : folderMeta.get(teamFolderId(workspaceId, path))?.access,
            },
            target
          )
        : capabilities,
    [
      session,
      capabilities,
      workspaces,
      phone,
      placeAccess,
      folderMeta,
      section.workspaceId,
      section.path,
      section.trash,
    ]
  )

  const readAgain = useCallback(
    () => read({ force: true }).then(() => searchAgain()),
    [read, searchAgain]
  )
  const ops = useTeamFilesOps(
    client,
    section.workspaceId,
    workspaceName,
    capabilities,
    capabilitiesOf,
    readAgain
  )

  // The chosen file, when it is past the loaded pages or in another folder.
  const chosen = deps.selectedKey ? parseTeamEntryKey(deps.selectedKey) : null
  const chosenId =
    chosen && chosen.workspaceId === section.workspaceId && section.sharedWithMe !== true
      ? chosen.entryId
      : null
  const [located, setLocated] = useState<TeamFileEntry | null>(null)
  const missing =
    chosenId !== null &&
    activeListing !== null &&
    !activeListing.files.some((file) => file.id === chosenId) &&
    !found.hits?.some((hit) => hit.entry?.id === chosenId)
  useEffect(() => {
    if (!client || !missing || chosenId === null) return
    const controller = new AbortController()
    client.entry(section.workspaceId, chosenId, { signal: controller.signal }).then(
      (entry) => {
        if (!controller.signal.aborted) setLocated(entry)
      },
      (caught: unknown) => {
        if (controller.signal.aborted || !teamFilesDenied(teamFilesErrorCode(caught))) return
        setLocated((prev) => (prev?.id === chosenId ? null : prev))
      }
    )
    return () => controller.abort()
    // Asked again when the workspace's files have changed.
  }, [client, missing, chosenId, section.workspaceId, position])

  // A held-back lens lists nothing (the store never lands on one here).
  const heldBackLens = typeof view !== "string" && section.sharedWithMe !== true
  const currentFolders = heldBackLens ? EMPTY_FOLDERS : (activeListing?.folders ?? EMPTY_FOLDERS)
  const hasCurrent = heldBackLens || activeListing !== null || found.hits !== undefined
  const userId = session?.userId ?? ""

  const { entries, contentMatches, foundFolders, searchSnippets } = useMemo<
    Pick<FilesSource, "entries" | "contentMatches" | "foundFolders" | "searchSnippets">
  >(() => {
    if (section.sharedWithMe === true) {
      if (!activeListing) return { entries: undefined }
      const snippets = new Map<string, string>()
      const sharedEntries: FilesEntry[] = []
      for (const item of activeListing.sharedItems ?? []) {
        const space = item.workspaceName ?? item.workspaceId
        if (item.folder) {
          snippets.set(
            teamFolderId(item.workspaceId, item.folder.path),
            `${space} · ${item.folder.path}`
          )
        }
        if (!item.entry) continue
        const mapped = teamFileToFilesEntry(item.entry, { userId })
        mapped.sharedWithMe = true
        if (mapped.team) {
          mapped.team = {
            ...mapped.team,
            access: mapped.team.access ?? item.grant.permission,
            sharedGrant: {
              grantId: item.grant.id,
              permission: item.grant.permission,
              ...(item.workspaceName ? { workspaceName: item.workspaceName } : {}),
              grantedByUserId: item.grant.grantedByUserId,
              ...(item.grant.expiresAt !== undefined ? { expiresAt: item.grant.expiresAt } : {}),
            },
          }
        }
        snippets.set(mapped.key, `${space} · ${item.entry.path}`)
        sharedEntries.push(mapped)
      }
      return {
        entries: sharedEntries,
        ...(snippets.size > 0 ? { searchSnippets: snippets } : {}),
      }
    }

    if (!hasCurrent) return { entries: undefined }
    const files = new Map<string, TeamFileEntry>()
    const note = (file: TeamFileEntry) => {
      const key = teamEntryKey(file.workspaceId, file.id)
      const known = files.get(key)
      if (!known || file.revision >= known.revision) files.set(key, file)
    }
    for (const file of (heldBackLens ? null : activeListing?.files) ?? []) note(file)
    for (const hit of found.hits ?? []) if (hit.entry) note(hit.entry)
    if (
      located &&
      located.id === chosenId &&
      (located.trashedAt !== null) === (section.trash === true)
    ) {
      note(located)
    }
    const all = [...files.values()].map((file) => teamFileToFilesEntry(file, { userId }))
    if (!found.hits) return { entries: all }

    const matched = new Set<string>()
    // As in a listing, only the view of everything has folders in it.
    const rows: LibraryFolder[] = []
    const where = new Map<string, string>()
    for (const hit of found.hits) {
      const whereIs = (path: string) => {
        const parent = teamParentPath(path)
        return searchScope === "org"
          ? `${hit.workspaceName ?? hit.workspaceId}${parent ? ` / ${parent}` : ""}`
          : parent || "/"
      }
      if (hit.entry) {
        const key = teamEntryKey(hit.entry.workspaceId, hit.entry.id)
        matched.add(key)
        where.set(key, whereIs(files.get(key)!.path))
      }
      const folder = hit.folder ? seenFolders.get(hit.folder.id) : undefined
      if (!folder || view !== "all") continue
      const id = teamFolderId(folder.workspaceId, folder.path)
      // Another folder has its place now: this one went somewhere else since.
      if (folderMeta.get(id)?.serverId !== folder.id) continue
      rows.push(teamFolderRow(folder.workspaceId, folder.path, folder.name, 0))
      where.set(id, whereIs(folder.path))
    }
    return { entries: all, contentMatches: matched, foundFolders: rows, searchSnippets: where }
  }, [
    section.sharedWithMe,
    section.trash,
    activeListing,
    hasCurrent,
    heldBackLens,
    found.hits,
    located,
    chosenId,
    seenFolders,
    folderMeta,
    userId,
    searchScope,
    view,
  ])

  const folders = useMemo<LibraryFolder[]>(() => {
    if (section.sharedWithMe === true) {
      const rootId = teamFolderId("", "")
      const rows: LibraryFolder[] = [
        { id: rootId, name: "", parentFolderId: "", createdAt: 0, updatedAt: 0 },
      ]
      const seen = new Set<string>([rootId.toLowerCase()])
      for (const item of activeListing?.sharedItems ?? []) {
        if (!item.folder) continue
        const id = teamFolderId(item.workspaceId, item.folder.path)
        if (seen.has(id.toLowerCase())) continue
        seen.add(id.toLowerCase())
        rows.push({
          id,
          name: item.workspaceName
            ? `${item.folder.name} (${item.workspaceName})`
            : item.folder.name,
          parentFolderId: rootId,
          createdAt: item.folder.createdAt,
          updatedAt: item.folder.updatedAt,
        })
      }
      return rows
    }
    // A team folder is a path prefix with no change time of its own; the rows
    // carry none and the page draws none for them.
    const name = workspace?.name ?? section.workspaceId
    const rows = teamFolderChain(
      section.workspaceId,
      name,
      section.trash === true ? "" : section.path,
      0
    )
    const seen = new Set(rows.map((row) => row.id.toLowerCase()))
    for (const folder of currentFolders) {
      const row = teamFolderRow(section.workspaceId, folder.path, folder.name, 0)
      if (!seen.has(row.id.toLowerCase())) {
        seen.add(row.id.toLowerCase())
        rows.push(row)
      }
    }
    return rows
  }, [
    section.sharedWithMe,
    activeListing,
    currentFolders,
    section.workspaceId,
    section.path,
    section.trash,
    workspace?.name,
  ])

  // What this person may do here is part of what Refresh is asked to bring up to date.
  const refresh = useCallback(() => {
    refreshWorkspaces()
    return readAgain()
  }, [readAgain, refreshWorkspaces])
  const currentError =
    session === null
      ? "team_files_signed_out"
      : error && error.for === readKey
        ? error.code
        : undefined
  const currentRestricted = error && error.for === readKey ? error.restrictedFolder : undefined
  const inTrash = activeListing?.trashedFolders ?? EMPTY_TRASHED_FOLDERS
  const names = usePersonNames(inTrash.flatMap((folder) => folder.trashedBy ?? []))
  const trashedFolders = useMemo(
    () =>
      inTrash.map((folder) => {
        const trashedBy = folder.trashedBy && (names.get(folder.trashedBy) ?? folder.trashedBy)
        return trashedBy ? { ...folder, trashedBy } : folder
      }),
    [inTrash, names]
  )
  // Search matches on screen page by the search's own cursor: the folder's next
  // page would put unrelated rows, or none at all, under them.
  const searching = found.hits !== undefined
  const hasMoreEntries = searching ? found.hasMore : Boolean(activeListing?.nextCursor)
  const loadMore = searching ? found.loadMore : loadMoreEntries
  const loadingMoreEntries = searching ? found.loadingMore : loadingMore

  return useMemo<FilesBackend>(
    () => ({
      source: {
        entries: currentError && !hasCurrent ? undefined : entries,
        imagesTruncated: false,
        loadMoreImages: () => undefined,
        folders,
        refresh,
        hasMoreEntries,
        loadMoreEntries: loadMore,
        loadingMoreEntries,
        ...(currentError ? { error: currentError } : {}),
        ...(currentRestricted ? { restrictedFolder: currentRestricted } : {}),
        ...(contentMatches ? { contentMatches } : {}),
        ...(foundFolders ? { foundFolders } : {}),
        ...(searchSnippets ? { searchSnippets } : {}),
        ...(found.error ? { searchError: found.error, retrySearch: searchAgain } : {}),
        folderMeta,
        ...(trashedFolders.length > 0 ? { trashedFolders } : {}),
      },
      ops,
    }),
    [
      entries,
      hasCurrent,
      currentError,
      currentRestricted,
      contentMatches,
      foundFolders,
      searchSnippets,
      found.error,
      searchAgain,
      folders,
      folderMeta,
      trashedFolders,
      refresh,
      hasMoreEntries,
      loadMore,
      loadingMoreEntries,
      ops,
    ]
  )
}
