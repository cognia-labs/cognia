/**
 * Publishing a conversation's files as a snapshot link (ADR-0222 §6.3–6.4):
 * the one door every "share with files" path goes through, so the checks
 * cannot be skipped by a caller that only knew about `createShareLink`.
 *
 * Before anything is read or uploaded:
 * 1. a conversation shared through a collaboration org asks the plane whether
 *    this person may publish its files (`files.share` plus the org policy) —
 *    the server's answer, not the client's belief;
 * 2. the effective policy (local ∩ org) must allow public snapshots for the
 *    lifetime asked for;
 * 3. a file the sensitive floor flags is carried only when the person opted
 *    into that file by path.
 */

import type { ChatSession } from "@cognia/agent-config-types"
import {
  assertSharedSessionFileShare,
  SharedSessionAccessError,
} from "@/lib/collab/shared-session-access"
import { recordLibraryItemsShared, type LibraryItemSource } from "@/lib/db/files-library-items"
import { libraryItemKey } from "@/lib/db/files-library-types"
import { getSessionsByIds } from "@/lib/db/sessions"
import type { SharedLinkRow } from "@/lib/db/shared-links"
import { captureDatabaseScope, getDb, type DatabaseScopeSnapshot } from "@/lib/db/schema"
import { loadLiveShareCodes } from "@/lib/files-library/sources"
import {
  createShareLink,
  runWithPinnedShareScope,
  type CreateShareFile,
  type CreateShareInput,
  type CreatedShare,
} from "@/lib/share/client"
import type { ShareEndpoint } from "@/lib/share/config"
import type { ShareFileCandidate } from "@/lib/share/file-selection"

import {
  checkSnapshotFileShare,
  loadEffectiveFileSharingPolicy,
  type SnapshotFileShareDenial,
} from "./policy"

export type FileShareRefusal =
  | SnapshotFileShareDenial
  | "shared-session-forbidden"
  | "shared-session-unavailable"
  | "sensitive-not-confirmed"

/** A file share refused before anything left the device. */
export class FileShareRefusedError extends Error {
  constructor(readonly reason: FileShareRefusal) {
    super(`File share refused: ${reason}`)
    this.name = "FileShareRefusedError"
  }
}

export interface CreateFileShareInput extends Omit<
  CreateShareInput,
  "files" | "sessionId" | "sessionIds" | "hasFiles"
> {
  /** The conversation the files come from; checked when it is shared through an org. */
  session?: Pick<ChatSession, "id" | "collaboration">
  /** Fallback source conversation id when no FileSpace session object is attached (e.g. quote cards). */
  sourceSessionId?: string
  /** All source conversations for a multi-conversation share; each is checked when files/media are carried. */
  sessions?: readonly Pick<ChatSession, "id" | "collaboration">[]
  files: ShareFileCandidate[]
  /**
   * Files the payload's builder produced itself — media a transcript could
   * not inline (`lib/share/chat-media.ts`). Not from the FileSpace, so the
   * sensitive floor does not apply, but they are files: policy does.
   */
  attachments?: CreateShareFile[]
  /**
   * Number of private chat media items embedded inline as `data:` URLs
   * (`lib/share/chat-media.ts`). Subject to the same outbound file-sharing
   * policy and shared-session authorization as standalone attachments (#6).
   */
  inlinedMediaCount?: number
  /** FileSpace paths of sensitive files the person explicitly chose to include. */
  confirmedSensitive?: ReadonlySet<string>
  /** Optional pre-captured database scope to pin across caller async work before `createFileShare` (#13). */
  databaseScope?: DatabaseScopeSnapshot
}

export interface CreateFileShareDeps {
  authorizeSharedSession: typeof assertSharedSessionFileShare
  loadPolicy: typeof loadEffectiveFileSharingPolicy
  createShareLink: typeof createShareLink
  recordSharedItems?: (sources: readonly LibraryItemSource[], code: string) => Promise<void>
}

export const defaultCreateFileShareDeps: CreateFileShareDeps = {
  authorizeSharedSession: assertSharedSessionFileShare,
  loadPolicy: loadEffectiveFileSharingPolicy,
  createShareLink,
  recordSharedItems: async (sources, code) => {
    const scope = captureDatabaseScope()
    const rows = await getDb().libraryItems.bulkGet(
      sources.map((source) => libraryItemKey(source.kind, source.sourceId))
    )
    if (!scope.isActive()) return
    const live = await loadLiveShareCodes(rows.flatMap((row) => row?.sharedLinkCodes ?? []))
    if (!scope.isActive()) return
    await recordLibraryItemsShared(sources, code, live)
  },
}

const SHARED_SESSION_PREFIX = "shared:"

function collectSourceSessions(
  session: Pick<ChatSession, "id" | "collaboration"> | undefined,
  sessions: readonly Pick<ChatSession, "id" | "collaboration">[] | undefined
): Pick<ChatSession, "id" | "collaboration">[] {
  const byId = new Map<string, Pick<ChatSession, "id" | "collaboration">>()
  if (session) byId.set(session.id, session)
  for (const entry of sessions ?? []) {
    if (!byId.has(entry.id)) byId.set(entry.id, entry)
  }
  return [...byId.values()]
}

async function authorizeSessionsAndCheckFilePolicy(
  sourceSessions: readonly Pick<ChatSession, "id" | "collaboration">[],
  ttlSeconds: number | undefined,
  deps: Pick<CreateFileShareDeps, "authorizeSharedSession" | "loadPolicy">
): Promise<void> {
  let newestRevision: number | undefined
  for (const source of sourceSessions) {
    let decided: { policyRevision: number } | null
    try {
      decided = await deps.authorizeSharedSession(source)
    } catch (error) {
      throw new FileShareRefusedError(
        error instanceof SharedSessionAccessError && error.reason === "forbidden"
          ? "shared-session-forbidden"
          : "shared-session-unavailable"
      )
    }
    if (decided) {
      newestRevision = Math.max(newestRevision ?? 0, decided.policyRevision)
    }
  }
  // When no shared session supplied an authoritative policy revision (e.g.,
  // personal conversations in an org account), force a fresh org policy fetch
  // so policy tightenings made on another device cannot be bypassed via cache.
  const effective = await deps.loadPolicy(
    newestRevision !== undefined ? { minOrgRevision: newestRevision } : { refreshOrg: true }
  )
  const denial = checkSnapshotFileShare(effective.policy, ttlSeconds)
  if (denial) throw new FileShareRefusedError(denial)
}

export interface FileShareRenewalCheckDeps {
  authorizeSharedSession: typeof assertSharedSessionFileShare
  loadPolicy: typeof loadEffectiveFileSharingPolicy
  getSessions: (ids: readonly string[]) => Promise<Pick<ChatSession, "id" | "collaboration">[]>
}

const defaultRenewalCheckDeps: FileShareRenewalCheckDeps = {
  authorizeSharedSession: assertSharedSessionFileShare,
  loadPolicy: loadEffectiveFileSharingPolicy,
  getSessions: getSessionsByIds,
}

/** True when a persisted share link carried files or inlined private chat media. */
export function sharedLinkCarriesFiles(
  row: Pick<SharedLinkRow, "kind" | "files" | "hasFiles"> | undefined
): boolean {
  return Boolean(
    row && (row.kind === "file-bundle" || row.hasFiles || (row.files && row.files.length > 0))
  )
}

/**
 * Re-verify shared-session authorization and fresh effective file-sharing
 * policy before extending a link that carries files or inlined chat media (#8).
 */
export async function assertFileShareRenewalAllowed(
  row: Pick<SharedLinkRow, "kind" | "files" | "hasFiles" | "sessionId" | "sessionIds"> | undefined,
  ttlSeconds: number,
  deps: Partial<FileShareRenewalCheckDeps> = {}
): Promise<void> {
  if (!sharedLinkCarriesFiles(row) || !row) return
  const resolved = { ...defaultRenewalCheckDeps, ...deps }
  const sourceIds = [
    ...new Set([...(row.sessionId ? [row.sessionId] : []), ...(row.sessionIds ?? [])]),
  ]
  const loaded = sourceIds.length > 0 ? await resolved.getSessions(sourceIds) : []
  const found = new Set(loaded.map((session) => session.id))
  const unverifiableShared = sourceIds.some(
    (id) => id.startsWith(SHARED_SESSION_PREFIX) && !found.has(id)
  )
  if (unverifiableShared) {
    throw new FileShareRefusedError("shared-session-unavailable")
  }
  await authorizeSessionsAndCheckFilePolicy(loaded, ttlSeconds, resolved)
}

/**
 * The conversations the link was made from. `sessions` may name only the ones
 * whose organization had to be asked, or files the person then left out, so
 * when every file says where it came from, the files that are carried decide.
 */
function linkSourceSessionIds(
  session: Pick<ChatSession, "id"> | undefined,
  sourceSessions: readonly Pick<ChatSession, "id">[],
  files: readonly ShareFileCandidate[],
  carriesOtherMedia: boolean
): string[] {
  const named =
    files.length > 0 && !carriesOtherMedia && files.every((file) => file.sourceSessionIds)
  const ids = named
    ? files.flatMap((file) => file.sourceSessionIds ?? [])
    : sourceSessions.map((entry) => entry.id)
  return [...new Set(session ? [session.id, ...ids] : ids)]
}

/** Check, then create the share. A share without files skips the file checks. */
export async function createFileShare(
  input: CreateFileShareInput,
  endpoint?: ShareEndpoint,
  deps: CreateFileShareDeps = defaultCreateFileShareDeps
): Promise<CreatedShare> {
  const {
    session,
    sourceSessionId,
    sessions,
    files,
    attachments = [],
    inlinedMediaCount = 0,
    confirmedSensitive,
    databaseScope,
    ...share
  } = input
  const dbScope = databaseScope ?? captureDatabaseScope()
  dbScope.assertActive()
  const sourceSessions = collectSourceSessions(session, sessions)
  const carriesFiles = files.length > 0 || attachments.length > 0 || inlinedMediaCount > 0
  if (carriesFiles) {
    const unconfirmed = files.some((file) => file.sensitive && !confirmedSensitive?.has(file.path))
    if (unconfirmed) throw new FileShareRefusedError("sensitive-not-confirmed")
    await authorizeSessionsAndCheckFilePolicy(sourceSessions, share.ttlSeconds, deps)
  }
  dbScope.assertActive()
  const uploadedFiles = [
    ...files.map((file) => ({
      path: file.path,
      name: file.name,
      mime: file.mime,
      open: file.open,
    })),
    ...attachments,
  ]
  const sourceIds = linkSourceSessionIds(
    session,
    sourceSessions,
    files,
    attachments.length > 0 || inlinedMediaCount > 0
  )
  const createInput: CreateShareInput = {
    ...share,
    sessionId:
      session?.id ?? (sourceIds.length === 1 ? sourceIds[0] : undefined) ?? sourceSessionId,
    ...(sourceIds.length > 1 ? { sessionIds: sourceIds } : {}),
    ...(inlinedMediaCount > 0 && uploadedFiles.length === 0 ? { hasFiles: true } : {}),
    files: uploadedFiles,
  }
  const invokeCreate = () => deps.createShareLink(createInput, endpoint)
  const created = await (typeof runWithPinnedShareScope === "function"
    ? runWithPinnedShareScope(dbScope, invokeCreate)
    : invokeCreate())
  const sources = files.flatMap((file) => (file.librarySource ? [file.librarySource] : []))
  if (sources.length > 0 && deps.recordSharedItems && dbScope.isActive()) {
    try {
      await deps.recordSharedItems(sources, created.code)
    } catch {
      // Recording Files metadata must never fail an already-published share link.
    }
  }
  return created
}
