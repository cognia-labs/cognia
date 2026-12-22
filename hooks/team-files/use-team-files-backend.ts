"use client"

/**
 * One team files place as a Files backend (ADR-0262): the folder in view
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
 * - A toolbar search is its own paged read: while its matches are on screen,
 *   "load more" continues the search (query and scope), not the folder.
 * - Folders made on the page stay pending until something lands in them.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import type { FilesBackend } from "@/hooks/files-library/files-backend"
import type { LibraryFolder } from "@/lib/db/files-library-types"
import type {
  FilesCapabilities,
  FilesFolderMeta,
  FilesTrashedFolder,
} from "@/lib/files-library/ops"
import {
  parseTeamFolderId,
  teamFolderId,
  teamParentPath,
  teamViewForLens,
} from "@/lib/files-library/team-section"
import type { FilesEntry } from "@/lib/files-library/types"
import type { FilesLens, FilesTeamSection } from "@/types/files-library/places"
import { isCapacitor } from "@/lib/platform/detect"
import type { TeamFilesClient } from "@/lib/team-files/client"
import { isTeamFilesError } from "@/lib/team-files/errors"
import {
  TEAM_FILES_HELD_BACK,
  teamFileToFilesEntry,
  teamFilesErrorCode,
  teamFolderChain,
  teamFolderRow,
  teamCreateHeldBack,
  teamWriteHeldBack,
} from "@/lib/team-files/files-entries"
import { createTeamFilesOps, type TeamPendingFolders } from "@/lib/team-files/files-ops"
import { teamPathKey } from "@/lib/team-files/location"
import { supportsStreamingDownload } from "@/lib/team-files/native-download"
import type { TeamWorkspace } from "@/lib/team-files/session"
import type {
  TeamFileEntry,
  TeamFileFolder,
  TeamFileListPage,
  TeamFileSearchHit,
  TeamFileSearchPage,
  TeamFileSharedItem,
} from "@/types/team-files"

import { useTeamFilesSession, type TeamFilesSessionDeps } from "./use-team-files-client"
import { useTeamWorkspaces, type TeamWorkspacesDeps } from "./use-team-workspaces"

/** Re-read on this interval while the place is in view. */
export const TEAM_FILES_REFRESH_MS = 30_000
/** The largest team file the page downloads into memory; beyond it the CLI does. */
export const TEAM_FILES_PAGE_MAX_BYTES = 2 * 1024 * 1024 * 1024
/** The largest team file the preview reads. */
export const TEAM_FILES_PREVIEW_MAX_BYTES = 50 * 1024 * 1024
/** Items asked for per page of a listing (F04: first page paints immediately). */
export const TEAM_FILES_PAGE_LIMIT = 200

interface ListedFolder {
  name: string
  path: string
  id?: string
  revision?: number
  restricted?: boolean
  canAccess?: boolean
}

const EMPTY_PENDING: ReadonlySet<string> = new Set()
const EMPTY_FILES: TeamFileEntry[] = []
const EMPTY_FOLDERS: ListedFolder[] = []
const EMPTY_TRASHED_FOLDERS: FilesTrashedFolder[] = []

/**
 * Authoritative access/scope refusals: stale directory metadata MUST be cleared
 * immediately rather than left visible alongside the error banner.
 */
const AUTHORITATIVE_DENIAL_CODES = new Set([
  "team_files_forbidden",
  "team_files_restricted_folder",
  "team_files_unauthorized",
  "team_files_disabled",
  "team_files_feature_unavailable",
  "team_files_not_found",
  "team_files_signed_out",
])

interface Listing {
  /** The read this answers, so a stale one is never shown for another place. */
  for: string
  files: TeamFileEntry[]
  folders: ListedFolder[]
  trashedFolders?: FilesTrashedFolder[]
  sharedItems?: TeamFileSharedItem[]
  nextCursor?: string
  snapshotSeq?: number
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
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError"
}

function toTrashedFolder(folder: TeamFileFolder): FilesTrashedFolder {
  return {
    id: folder.id,
    name: folder.name,
    path: folder.path,
    trashedAt: folder.trashedAt ?? folder.updatedAt,
    revision: folder.revision,
    ...(folder.restricted ? { restricted: true } : {}),
  }
}

/** Matches a search returns at a time. */
const TEAM_SEARCH_PAGE_LIMIT = 100

interface ServerSearch {
  /** The session, place, scope and query it answers. */
  for: string
  hits?: TeamFileSearchHit[]
  /** Where the next page of `hits` starts; absent after the last one. */
  nextCursor?: string
  /** The last read failed: the first page, or the one after `hits`. */
  error?: string
}

/** `next` after `hits`, without what a move between two pages listed twice. */
function appendSearchHits(
  hits: readonly TeamFileSearchHit[],
  next: readonly TeamFileSearchHit[]
): TeamFileSearchHit[] {
  const keyOf = (hit: TeamFileSearchHit) =>
    `${hit.workspaceId}|${hit.kind}|${hit.entry?.id ?? hit.folder?.id ?? ""}`
  const byKey = new Map(hits.map((hit) => [keyOf(hit), hit]))
  for (const hit of next) byKey.set(keyOf(hit), hit)
  return [...byKey.values()]
}

function mergeListPage(
  base: { files: TeamFileEntry[]; folders: ListedFolder[] },
  page: TeamFileListPage
): Pick<Listing, "files" | "folders" | "nextCursor" | "snapshotSeq"> {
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
        })
      } else {
        const { kind: _kind, ...entry } = item
        fileById.set(entry.id, entry)
      }
    }
  }
  applyItems(page.changedBeforeCursor)
  applyItems(page.items)
  return {
    files: [...fileById.values()],
    folders: [...folderByKey.values()],
    ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    ...(page.snapshotSeq !== undefined ? { snapshotSeq: page.snapshotSeq } : {}),
  }
}

/** Read one server page of the folder (or the Trash) under one view. */
async function readPage(
  client: TeamFilesClient,
  section: FilesTeamSection,
  view: "all" | "mine" | "others" | "agent",
  options: {
    limit: number
    cursor?: string
    sinceSeq?: number
    signal?: AbortSignal
  }
): Promise<
  | { unchanged: true; snapshotSeq?: number }
  | {
      unchanged: false
      page: TeamFileListPage
      files?: TeamFileEntry[]
      trashedFolders?: FilesTrashedFolder[]
      sharedItems?: TeamFileSharedItem[]
      nextCursor?: string
    }
> {
  if (section.sharedWithMe === true) {
    const page = await client.sharedWithMe({
      limit: options.limit,
      ...(options.cursor ? { cursor: options.cursor } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    })
    return {
      unchanged: false,
      page: { items: [], ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) },
      sharedItems: page.items,
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    }
  }
  if (section.trash === true) {
    const page = await client.trashList(section.workspaceId, {
      limit: options.limit,
      ...(options.cursor ? { cursor: options.cursor } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    })
    return {
      unchanged: false,
      page: { items: [], ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) },
      files: page.items,
      ...(page.folders ? { trashedFolders: page.folders.map(toTrashedFolder) } : {}),
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    }
  }
  const page = await client.list(section.workspaceId, {
    ...(section.path ? { prefix: section.path } : {}),
    view,
    limit: options.limit,
    ...(options.cursor ? { cursor: options.cursor } : {}),
    ...(options.sinceSeq !== undefined ? { sinceSeq: options.sinceSeq } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  })
  if (page.unchanged) {
    return {
      unchanged: true,
      ...(page.snapshotSeq !== undefined ? { snapshotSeq: page.snapshotSeq } : {}),
    }
  }
  return { unchanged: false, page }
}

/** What this person may do in the workspace, with the reasons for what they may not. */
export function teamPlaceCapabilities(
  workspace: TeamWorkspace | undefined,
  phone: boolean,
  streaming = !phone && supportsStreamingDownload()
): FilesCapabilities {
  const write = teamWriteHeldBack({
    phone,
    role: workspace?.role ?? null,
    featureState: workspace?.featureState ?? null,
    archived: workspace?.archived ?? false,
  })
  const create = teamCreateHeldBack({
    phone,
    role: workspace?.role ?? null,
    featureState: workspace?.featureState ?? null,
    archived: workspace?.archived ?? false,
  })
  const maintainer =
    workspace?.role === null || workspace?.role === undefined || workspace.role === "maintainer"
  return {
    createDocuments: TEAM_FILES_HELD_BACK.createDocuments,
    share: TEAM_FILES_HELD_BACK.share,
    // A team file has no surface of its own: Open previews it here.
    open: "preview",
    // Tauri desktop & File System Access browsers stream to disk without a 2 GiB Blob cap.
    ...(streaming ? { saveAs: true } : { maxTransferBytes: TEAM_FILES_PAGE_MAX_BYTES }),
    maxPreviewBytes: TEAM_FILES_PREVIEW_MAX_BYTES,
    workspaceFiles: true,
    write: write ?? true,
    createFiles: create ?? true,
    deleteForever: write ?? (maintainer ? true : TEAM_FILES_HELD_BACK.maintainer),
    organize: TEAM_FILES_HELD_BACK.organize,
    duplicate: TEAM_FILES_HELD_BACK.duplicate,
    // Stages the current version for the next message; reading is enough.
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
  const { view: workspacesView, refresh: refreshWorkspaces } = useTeamWorkspaces({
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
  const search = deps.search ?? ""
  const teamSearchScope = deps.searchScope ?? "workspace"
  const searchDebounceMs = deps.searchDebounceMs ?? 150
  const trimmedSearch = search.trim()
  const serverSearchEnabled =
    section.trash !== true && section.sharedWithMe !== true && trimmedSearch.length > 0
  const searchKey = JSON.stringify([
    sessionKey,
    section.workspaceId,
    teamSearchScope,
    trimmedSearch,
  ])
  const [searchReload, setSearchReload] = useState(0)
  const [serverSearch, setServerSearch] = useState<ServerSearch | null>(null)
  const [searchingMoreFor, setSearchingMoreFor] = useState<string | null>(null)
  /** Aborted when the search is replaced, so no page of an old one lands. */
  const searchAbortRef = useRef<AbortController | null>(null)
  const searchMoreRef = useRef<{ controller: AbortController; promise: Promise<void> } | null>(null)
  const searchPage = (signal: AbortSignal, cursor?: string): Promise<TeamFileSearchPage> => {
    const input = {
      q: trimmedSearch,
      limit: TEAM_SEARCH_PAGE_LIMIT,
      signal,
      ...(cursor !== undefined ? { cursor } : {}),
    }
    return teamSearchScope === "org"
      ? session!.client.searchOrg(input)
      : session!.client.searchWorkspace(section.workspaceId, input)
  }

  useEffect(() => {
    if (!session || !serverSearchEnabled) return
    const controller = new AbortController()
    searchAbortRef.current = controller
    const timer = setTimeout(() => {
      void searchPage(controller.signal).then(
        (page) => {
          if (controller.signal.aborted) return
          setServerSearch({
            for: searchKey,
            hits: page.items,
            ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
          })
        },
        (caught: unknown) => {
          if (controller.signal.aborted || isAbortError(caught)) return
          setServerSearch({
            for: searchKey,
            error: teamFilesErrorCode(caught),
          })
        }
      )
    }, searchDebounceMs)
    return () => {
      clearTimeout(timer)
      controller.abort()
      if (searchAbortRef.current === controller) searchAbortRef.current = null
    }
    // `searchKey` captures session, workspace, scope and query text.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchKey, serverSearchEnabled, searchDebounceMs, searchReload])

  const activeSearch =
    serverSearchEnabled && serverSearch && serverSearch.for === searchKey ? serverSearch : null
  const searchCursor = activeSearch?.hits ? activeSearch.nextCursor : undefined

  const loadMoreHits = useCallback((): Promise<void> => {
    const controller = searchAbortRef.current
    if (!controller || searchCursor === undefined) return Promise.resolve()
    if (searchMoreRef.current?.controller === controller) return searchMoreRef.current.promise
    setSearchingMoreFor(searchKey)
    const promise = searchPage(controller.signal, searchCursor)
      .then(
        (page) => {
          if (controller.signal.aborted) return
          setServerSearch((prev) =>
            prev?.for === searchKey && prev.hits
              ? {
                  for: searchKey,
                  hits: appendSearchHits(prev.hits, page.items),
                  ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
                }
              : prev
          )
        },
        (caught: unknown) => {
          if (controller.signal.aborted || isAbortError(caught)) return
          // The matches found so far stay, and so does where to go on from.
          setServerSearch((prev) =>
            prev?.for === searchKey ? { ...prev, error: teamFilesErrorCode(caught) } : prev
          )
        }
      )
      .finally(() => {
        if (searchMoreRef.current?.promise === promise) searchMoreRef.current = null
        setSearchingMoreFor((current) => (current === searchKey ? null : current))
      })
    searchMoreRef.current = { controller, promise }
    return promise
    // `searchKey` captures session, workspace, scope and query text.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchKey, searchCursor])

  const retrySearch = useCallback(() => {
    if (searchCursor !== undefined) void loadMoreHits()
    else setSearchReload((n) => n + 1)
  }, [searchCursor, loadMoreHits])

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
  const scopeWorkspaceKey = `${sessionKey}|${section.workspaceId}`
  const [pendingState, setPendingState] = useState<{
    for: string
    ids: ReadonlySet<string>
  }>({ for: "", ids: EMPTY_PENDING })
  const pending = pendingState.for === scopeWorkspaceKey ? pendingState.ids : EMPTY_PENDING
  const setPending = useCallback(
    (updater: ReadonlySet<string> | ((current: ReadonlySet<string>) => ReadonlySet<string>)) => {
      setPendingState((prev) => {
        const base = prev.for === scopeWorkspaceKey ? prev.ids : EMPTY_PENDING
        const next = typeof updater === "function" ? updater(base) : updater
        return { for: scopeWorkspaceKey, ids: next }
      })
    },
    [scopeWorkspaceKey]
  )
  const loadingMore = loadingMoreState.for === readKey && loadingMoreState.loading
  const generation = useRef(0)
  const listingRef = useRef<Listing | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const inflightRef = useRef<{ for: string; promise: Promise<void> } | null>(null)
  const loadMoreInflightRef = useRef<{ for: string; promise: Promise<void> } | null>(null)

  useEffect(() => {
    listingRef.current = listing
  }, [listing])

  // Without a session, and under a held-back lens, there is nothing to read:
  // both are derived below, so a read only ever sets state once it answers.
  const read = useCallback(
    (options: { force?: boolean } = {}): Promise<void> => {
      const force = options.force === true
      if (!session || typeof view !== "string") {
        // Bump generation and abort any departing read even when session is
        // resolving or signed out so late responses cannot paint into the page.
        generation.current += 1
        abortRef.current?.abort()
        abortRef.current = null
        inflightRef.current = null
        loadMoreInflightRef.current = null
        return Promise.resolve()
      }
      if (!force && inflightRef.current && inflightRef.current.for === readKey) {
        return inflightRef.current.promise
      }
      if (force) {
        abortRef.current?.abort()
        loadMoreInflightRef.current = null
      }
      const run = ++generation.current
      const controller = new AbortController()
      abortRef.current = controller
      const currentListing = listingRef.current
      const sinceSeq =
        !force &&
        section.trash !== true &&
        section.sharedWithMe !== true &&
        currentListing?.for === readKey &&
        currentListing.snapshotSeq !== undefined
          ? currentListing.snapshotSeq
          : undefined
      const promise = readPage(session.client, section, view, {
        limit: pageLimit,
        ...(sinceSeq !== undefined ? { sinceSeq } : {}),
        signal: controller.signal,
      })
        .then(
          (result) => {
            if (run !== generation.current || controller.signal.aborted) return
            if (result.unchanged) {
              setError(null)
              return
            }
            const nextListing: Listing =
              section.sharedWithMe === true
                ? {
                    for: readKey,
                    files: [],
                    folders: [],
                    sharedItems: result.sharedItems ?? [],
                    ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
                  }
                : section.trash === true
                  ? {
                      for: readKey,
                      files: result.files ?? [],
                      folders: [],
                      ...(result.trashedFolders ? { trashedFolders: result.trashedFolders } : {}),
                      ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
                    }
                  : {
                      for: readKey,
                      ...mergeListPage({ files: [], folders: [] }, result.page),
                    }
            setListing(nextListing)
            setError(null)
            // Settle any pending folder that now exists on the server (case-insensitive, F09).
            if (nextListing.folders.length > 0) {
              const returnedKeys = new Set(
                nextListing.folders.map((folder) => teamPathKey(folder.path))
              )
              setPending((current) => {
                if (current.size === 0) return current
                let changed = false
                const next = new Set<string>()
                for (const id of current) {
                  const parsed = parseTeamFolderId(id)
                  if (
                    parsed &&
                    parsed.workspaceId === section.workspaceId &&
                    returnedKeys.has(teamPathKey(parsed.path))
                  ) {
                    changed = true
                    continue
                  }
                  next.add(id)
                }
                return changed ? next : current
              })
            }
          },
          (caught: unknown) => {
            if (run !== generation.current || controller.signal.aborted || isAbortError(caught)) {
              return
            }
            const code = teamFilesErrorCode(caught)
            const restrictedFolder =
              isTeamFilesError(caught) &&
              caught.kind === "forbidden" &&
              caught.reason === "restricted_folder" &&
              caught.resourceId
                ? {
                    workspaceId: section.workspaceId,
                    folderId: caught.resourceId,
                    path: section.path,
                  }
                : undefined
            setError({
              for: readKey,
              code,
              ...(restrictedFolder ? { restrictedFolder } : {}),
            })
            if (AUTHORITATIVE_DENIAL_CODES.has(code)) {
              // Never keep stale file metadata on screen after 403/401/404.
              setListing((prev) => (prev?.for === readKey ? null : prev))
              setPending(new Set())
            }
          }
        )
        .finally(() => {
          if (inflightRef.current?.promise === promise) {
            inflightRef.current = null
          }
        })
      inflightRef.current = { for: readKey, promise }
      return promise
    },
    // `readKey` captures the session, the place and the view.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [readKey, pageLimit]
  )

  const loadMoreEntries = useCallback((): Promise<void> => {
    if (!session || typeof view !== "string") return Promise.resolve()
    const currentListing = listingRef.current
    if (!currentListing || currentListing.for !== readKey || !currentListing.nextCursor) {
      return Promise.resolve()
    }
    if (loadMoreInflightRef.current && loadMoreInflightRef.current.for === readKey) {
      return loadMoreInflightRef.current.promise
    }
    const cursor = currentListing.nextCursor
    const run = generation.current
    const controller = abortRef.current ?? new AbortController()
    abortRef.current = controller
    setLoadingMoreState({ for: readKey, loading: true })
    const fetchMore = async () => {
      const options = { limit: pageLimit, signal: controller.signal }
      const result = await readPage(session.client, section, view, { ...options, cursor })
      if (result.unchanged || result.page.snapshotSeq === currentListing.snapshotSeq) {
        return { result }
      }
      // Deltas cannot express removals before the cursor. Rebuild the visible prefix
      // from one snapshot and stop at the last consistent page if it changes again.
      const target = currentListing.files.length + currentListing.folders.length + pageLimit
      const first = await readPage(session.client, section, view, options)
      if (first.unchanged) return { result: first }
      let replacement = mergeListPage({ files: [], folders: [] }, first.page)
      while (
        replacement.nextCursor &&
        replacement.files.length + replacement.folders.length < target
      ) {
        const next = await readPage(session.client, section, view, {
          ...options,
          cursor: replacement.nextCursor,
        })
        if (next.unchanged || next.page.snapshotSeq !== replacement.snapshotSeq) break
        replacement = mergeListPage(replacement, next.page)
      }
      return { result, replacement }
    }
    const promise = fetchMore()
      .then(
        ({ result, replacement }) => {
          if (run !== generation.current || controller.signal.aborted || result.unchanged) return
          setListing((prev) => {
            if (!prev || prev.for !== readKey) return prev
            if (section.sharedWithMe === true) {
              const byGrant = new Map((prev.sharedItems ?? []).map((item) => [item.grant.id, item]))
              for (const item of result.sharedItems ?? []) byGrant.set(item.grant.id, item)
              return {
                for: readKey,
                files: [],
                folders: [],
                sharedItems: [...byGrant.values()],
                ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
              }
            }
            if (section.trash === true) {
              const fileById = new Map(prev.files.map((file) => [file.id, file]))
              for (const file of result.files ?? []) fileById.set(file.id, file)
              const folderById = new Map(
                (prev.trashedFolders ?? []).map((folder) => [folder.id, folder])
              )
              for (const folder of result.trashedFolders ?? []) folderById.set(folder.id, folder)
              return {
                for: readKey,
                files: [...fileById.values()],
                folders: prev.folders,
                trashedFolders: [...folderById.values()],
                ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
              }
            }
            return {
              for: readKey,
              ...(replacement ?? mergeListPage(prev, result.page)),
            }
          })
          setError(null)
        },
        (caught: unknown) => {
          if (run !== generation.current || controller.signal.aborted || isAbortError(caught)) {
            return
          }
          const code = teamFilesErrorCode(caught)
          setError({ for: readKey, code })
          if (AUTHORITATIVE_DENIAL_CODES.has(code)) {
            setListing((prev) => (prev?.for === readKey ? null : prev))
            setPending(new Set())
          }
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
      has: (id) => {
        const target = parseTeamFolderId(id)
        if (!target) return pending.has(id)
        const targetKey = teamPathKey(target.path)
        for (const existing of pending) {
          const parsed = parseTeamFolderId(existing)
          if (
            parsed &&
            parsed.workspaceId === target.workspaceId &&
            teamPathKey(parsed.path) === targetKey
          ) {
            return true
          }
        }
        return false
      },
      add: (id) => setPending((current) => new Set(current).add(id)),
      remove: (id) =>
        setPending((current) => {
          const target = parseTeamFolderId(id)
          const targetKey = target ? teamPathKey(target.path) : null
          const next = new Set<string>()
          for (const existing of current) {
            if (existing === id) continue
            const parsed = parseTeamFolderId(existing)
            if (
              target &&
              parsed &&
              parsed.workspaceId === target.workspaceId &&
              (teamPathKey(parsed.path) === targetKey ||
                teamPathKey(parsed.path).startsWith(`${targetKey}/`))
            ) {
              continue
            }
            next.add(existing)
          }
          return next
        }),
      renamePrefix: (fromPath, toPath) =>
        setPending((current) => {
          const fromKey = teamPathKey(fromPath)
          const next = new Set<string>()
          for (const existing of current) {
            const parsed = parseTeamFolderId(existing)
            if (!parsed || parsed.workspaceId !== section.workspaceId) {
              next.add(existing)
              continue
            }
            const parsedKey = teamPathKey(parsed.path)
            if (parsedKey === fromKey) {
              next.add(teamFolderId(section.workspaceId, toPath))
            } else if (parsedKey.startsWith(`${fromKey}/`)) {
              const tail = parsed.path.slice(fromPath.length)
              next.add(teamFolderId(section.workspaceId, `${toPath}${tail}`))
            } else {
              next.add(existing)
            }
          }
          return next
        }),
      settle: (path) =>
        setPending((current) => {
          // A file at `path` makes every folder on its way real (case-insensitive, F09).
          const pathKey = teamPathKey(path)
          const next = new Set<string>()
          for (const id of current) {
            const folder = parseTeamFolderId(id)
            const folderKey = folder ? teamPathKey(folder.path) : null
            const real =
              folder !== null &&
              folder.workspaceId === section.workspaceId &&
              folderKey !== null &&
              (pathKey === folderKey || pathKey.startsWith(`${folderKey}/`))
            if (!real) next.add(id)
          }
          return next
        }),
    }),
    [pending, section.workspaceId, setPending]
  )

  const capabilities = useMemo(() => {
    const base = teamPlaceCapabilities(workspace, phone)
    if (section.sharedWithMe === true) {
      return {
        ...base,
        write: TEAM_FILES_HELD_BACK.viewer,
        deleteForever: TEAM_FILES_HELD_BACK.viewer,
      }
    }
    return base
  }, [workspace, phone, section.sharedWithMe])
  const workspaceName = workspace?.name ?? section.workspaceId
  const getFolderSnapshotSeq = useCallback(
    () => (listingRef.current?.for === readKey ? listingRef.current.snapshotSeq : undefined),
    [readKey]
  )

  const folderMeta = useMemo<ReadonlyMap<string, FilesFolderMeta>>(() => {
    const map = new Map<string, FilesFolderMeta>()
    const active = listing && listing.for === readKey ? listing.folders : EMPTY_FOLDERS
    for (const folder of active) {
      if (!folder.id) continue
      map.set(teamFolderId(section.workspaceId, folder.path), {
        serverId: folder.id,
        path: folder.path,
        revision: folder.revision ?? 1,
        restricted: Boolean(folder.restricted),
        canAccess: folder.canAccess !== false,
      })
    }
    return map
  }, [listing, readKey, section.workspaceId])
  const folderMetaRef = useRef<ReadonlyMap<string, FilesFolderMeta>>(folderMeta)
  useEffect(() => {
    folderMetaRef.current = folderMeta
  }, [folderMeta])
  const getFolderMeta = useCallback((folderId: string) => folderMetaRef.current.get(folderId), [])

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
        getFolderSnapshotSeq,
        getFolderMeta,
        onChanged: () => void read({ force: true }),
      }),
    [
      session,
      section.workspaceId,
      workspaceName,
      capabilities,
      pendingApi,
      getFolderSnapshotSeq,
      getFolderMeta,
      read,
    ]
  )

  // A held-back lens lists nothing (the store never lands on one here).
  const heldBackLens = typeof view !== "string" && section.sharedWithMe !== true
  const activeListing = listing && listing.for === readKey ? listing : null
  const currentFiles = heldBackLens ? EMPTY_FILES : activeListing?.files
  const currentFolders = heldBackLens ? EMPTY_FOLDERS : (activeListing?.folders ?? EMPTY_FOLDERS)
  const hasCurrent = heldBackLens || activeListing !== null
  const userId = session?.userId ?? ""

  const { entries, contentMatches, searchSnippets } = useMemo(() => {
    if (section.sharedWithMe === true) {
      if (!activeListing) {
        return {
          entries: undefined as FilesEntry[] | undefined,
          contentMatches: undefined as ReadonlySet<string> | undefined,
          searchSnippets: undefined as ReadonlyMap<string, string> | undefined,
        }
      }
      const snippets = new Map<string, string>()
      const sharedEntries: FilesEntry[] = []
      for (const item of activeListing.sharedItems ?? []) {
        if (!item.entry) continue
        const mapped = teamFileToFilesEntry(item.entry, { userId })
        const space = item.workspaceName ?? item.workspaceId
        mapped.sharedWithMe = true
        if (mapped.team) {
          mapped.team = {
            ...mapped.team,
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
        contentMatches: undefined as ReadonlySet<string> | undefined,
        searchSnippets: snippets.size > 0 ? snippets : undefined,
      }
    }

    const base = currentFiles?.map((file) => teamFileToFilesEntry(file, { userId }))
    if (!activeSearch?.hits) {
      return {
        entries: base,
        contentMatches: undefined as ReadonlySet<string> | undefined,
        searchSnippets: undefined as ReadonlyMap<string, string> | undefined,
      }
    }
    const byKey = new Map<string, FilesEntry>((base ?? []).map((e) => [e.key, e]))
    const matched = new Set<string>()
    const snippets = new Map<string, string>()
    for (const hit of activeSearch.hits) {
      if (hit.kind !== "entry" || !hit.entry) continue
      const mapped = teamFileToFilesEntry(hit.entry, { userId })
      byKey.set(mapped.key, mapped)
      matched.add(mapped.key)
      const parent = teamParentPath(hit.entry.path)
      const loc =
        teamSearchScope === "org"
          ? `${hit.workspaceName ?? hit.workspaceId}${parent ? ` / ${parent}` : ""}`
          : parent || "/"
      snippets.set(mapped.key, loc)
    }
    return {
      entries: [...byKey.values()],
      contentMatches: matched,
      searchSnippets: snippets,
    }
  }, [section.sharedWithMe, activeListing, currentFiles, userId, activeSearch, teamSearchScope])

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
    if (activeSearch?.hits) {
      const currentParentId = teamFolderId(section.workspaceId, section.path)
      for (const hit of activeSearch.hits) {
        if (hit.kind !== "folder" || !hit.folder) continue
        const id = teamFolderId(hit.workspaceId, hit.folder.path)
        if (seen.has(id.toLowerCase())) continue
        seen.add(id.toLowerCase())
        rows.push({
          id,
          name:
            teamSearchScope === "org" && hit.workspaceName
              ? `${hit.folder.name} (${hit.workspaceName})`
              : hit.folder.name,
          parentFolderId: currentParentId,
          createdAt: hit.folder.createdAt,
          updatedAt: hit.folder.updatedAt,
        })
      }
    }
    for (const id of pending) {
      const folder = parseTeamFolderId(id)
      if (!folder || folder.workspaceId !== section.workspaceId || seen.has(id.toLowerCase())) {
        continue
      }
      // Pending folders show where they were made: under the folder in view.
      if (teamPathKey(teamParentPath(folder.path)) !== teamPathKey(section.path)) continue
      seen.add(id.toLowerCase())
      rows.push(teamFolderRow(section.workspaceId, folder.path, folder.path.split("/").at(-1)!, 0))
    }
    return rows
  }, [
    section.sharedWithMe,
    activeListing,
    currentFolders,
    activeSearch,
    teamSearchScope,
    pending,
    section.workspaceId,
    section.path,
    section.trash,
    workspace?.name,
  ])

  const visiblePending = useMemo(
    () => new Set([...pending].filter((id) => folders.some((folder) => folder.id === id))),
    [pending, folders]
  )

  // What this person may do here is part of what Refresh is asked to bring up to date.
  const refresh = useCallback(() => {
    refreshWorkspaces()
    return read({ force: true })
  }, [read, refreshWorkspaces])
  const currentError =
    session === null
      ? "team_files_signed_out"
      : error && error.for === readKey
        ? error.code
        : undefined
  const currentRestricted = error && error.for === readKey ? error.restrictedFolder : undefined
  const trashedFolders =
    section.trash === true
      ? (activeListing?.trashedFolders ?? EMPTY_TRASHED_FOLDERS)
      : EMPTY_TRASHED_FOLDERS
  // Search matches on screen page by the search's own cursor: the folder's next
  // page would put unrelated rows, or none at all, under them.
  const searching = activeSearch?.hits !== undefined
  const hasMoreEntries = searching ? searchCursor !== undefined : Boolean(activeListing?.nextCursor)
  const loadMore = searching ? loadMoreHits : loadMoreEntries
  const loadingMoreEntries = searching ? searchingMoreFor === searchKey : loadingMore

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
        ...(searchSnippets ? { searchSnippets } : {}),
        ...(activeSearch?.error ? { searchError: activeSearch.error, retrySearch } : {}),
        folderMeta,
        ...(trashedFolders.length > 0 ? { trashedFolders } : {}),
        pendingFolderIds: visiblePending,
      },
      ops,
    }),
    [
      entries,
      hasCurrent,
      currentError,
      currentRestricted,
      contentMatches,
      searchSnippets,
      activeSearch,
      retrySearch,
      folders,
      folderMeta,
      trashedFolders,
      refresh,
      hasMoreEntries,
      loadMore,
      loadingMoreEntries,
      visiblePending,
      ops,
    ]
  )
}
