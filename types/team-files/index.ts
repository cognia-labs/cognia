/**
 * Team files on the wire (ADR-0262): the shapes the collaboration server's
 * `/v1/orgs/{org}/workspaces/{ws}/team-files` routes answer with
 * (`crates/cognia-collab-server/src/team_files.rs`, `team_files_api.rs`).
 *
 * Kept in `types/` so the client (`lib/team-files`), the CLI and, later, the
 * Files location and the agent tools share one definition.
 */

/** How a version was uploaded: by a person, an agent tool, or an access token. */
export type TeamFileUploadMethod = "person" | "agent" | "token"

/** One immutable version of a path. */
export interface TeamFileVersion {
  id: string
  entryId: string
  /** The entry revision this version made; newer versions have higher ones. */
  entryRevision: number
  byteLength: number
  /** Lowercase hex SHA-256 of the bytes. */
  sha256: string
  mediaType: string
  uploadedByUserId: string | null
  uploadMethod: TeamFileUploadMethod
  tokenId?: string
  sourceHostId?: string
  sourceSessionId?: string
  sourceRunId?: string
  /** The version a promote copied. */
  promotedFromVersionId?: string
  createdAt: number
}

/** What the reader may do with a file or folder, on answers made for one reader. */
export type TeamFileAccess = "none" | "read" | "write" | "manage"

/** One path and its current version. */
export interface TeamFileEntry {
  id: string
  workspaceId: string
  /** Immediate persistent parent folder id, when not at workspace root. */
  folderId?: string
  /** NFC, in the case it was first given (folders keep theirs). */
  path: string
  name: string
  /** Bumped by every change; metadata writes name the revision they read. */
  revision: number
  trashedAt: number | null
  trashedByUserId: string | null
  createdByUserId: string | null
  updatedByUserId: string | null
  createdAt: number
  updatedAt: number
  currentVersion: TeamFileVersion
  /** Absent from an older server, and where nobody in particular reads. */
  access?: TeamFileAccess
}

/** A persistent folder entity in a workspace (ADR-0262 §2 amendment, F09/F11b). */
export interface TeamFileFolder {
  id: string
  workspaceId: string
  parentFolderId?: string
  name: string
  path: string
  revision: number
  restricted: boolean
  trashedAt: number | null
  trashedByUserId: string | null
  trashBatchId?: string
  createdByUserId: string | null
  updatedByUserId: string | null
  createdAt: number
  updatedAt: number
  access?: TeamFileAccess
}

export type TeamFilePinHolderKind = "run"

/** A holder keeping a version from retention and purge. */
export interface TeamFilePin {
  versionId: string
  holderKind: TeamFilePinHolderKind
  holderId: string
  createdByUserId: string | null
  createdAt: number
  /**
   * When the lease lapses unless renewed (ADR-0262). The Host running the
   * run renews it while the run goes on and removes it when the run ends; a
   * lapsed pin is removed by the server's sweeper.
   */
  expiresAt: number
}

export interface TeamFileVersionWithPins extends TeamFileVersion {
  current: boolean
  pins: TeamFilePin[]
}

/** One line of a listing: a file, or a persistent folder. */
export type TeamFileListItem =
  | ({ kind: "file" } & TeamFileEntry)
  | {
      kind: "folder"
      name: string
      path: string
      id?: string
      parentFolderId?: string
      revision?: number
      restricted?: boolean
      /** May read it: the older form of `access`. */
      canAccess?: boolean
      access?: TeamFileAccess
    }

export interface TeamFileListPage {
  items: TeamFileListItem[]
  /** Pass back as `cursor` for the next page; absent on the last. */
  nextCursor?: string
  /** Workspace-wide monotonic change sequence observed when reading this page. */
  snapshotSeq?: number
  /** Names what was listed and the access it was read with; hand it back as `since`. */
  snapshot?: string
  /** Entries changed since `cursor`'s snapshot that now sort at or before `cursor`. */
  changedBeforeCursor?: TeamFileListItem[]
  /** True when `since` still names the current snapshot and no rows were returned. */
  unchanged?: boolean
  /** What the reader may do in the listed place itself. */
  access?: TeamFileAccess
  /**
   * The folder at `prefix` itself. Absent at the workspace root, where no live
   * folder is there, and where the reader may not see it.
   */
  folder?: TeamFileFolder
}

export interface TeamFileVersionsPage {
  versions: TeamFileVersionWithPins[]
  nextCursor?: string
}

export interface TeamFileFolderTrashed {
  trashed: number
  /** IDs of the entries moved into Trash by this call (for undo). */
  entryIds?: string[]
  folderId?: string
  trashBatchId?: string
}

export interface TeamFileFolderRestored {
  folder: TeamFileFolder
  restoredEntries: number
  entryIds: string[]
}

export interface TeamFileFolderPurged {
  folder: TeamFileFolder
  purgedEntries: number
}

/** ADR-0223's views inside the location, decided on each current version. */
export type TeamFileView = "all" | "mine" | "others" | "agent"

export type TeamFileUploadStatus = "open" | "completing" | "completed" | "aborted" | "expired"

export interface TeamFileUploadPart {
  uploadId: string
  partNumber: number
  byteLength: number
  sha256: string
  createdAt: number
}

export interface TeamFileUpload {
  id: string
  workspaceId: string
  createdByUserId: string
  idempotencyKey: string
  byteLength: number
  sha256: string
  mediaType: string
  /** Every part but the last is exactly this long. */
  partSize: number
  status: TeamFileUploadStatus
  objectId: string | null
  expiresAt: number
  createdAt: number
  updatedAt: number
}

/** A reserved upload as its uploader sees it, with the parts already received. */
export interface TeamFileUploadView {
  upload: TeamFileUpload
  partCount: number
  parts: TeamFileUploadPart[]
  /** The path it will be committed under. */
  path: string
  committedVersionId?: string
}

export interface TeamFileCommitted {
  entry: TeamFileEntry
  version: TeamFileVersion
}

export interface TeamFileFolderMoved {
  /** The folder's path after the move, in the case it now has. */
  path: string
  moved: number
}

/** A folder in the Trash, with what restoring or deleting it takes along (itself not counted). */
export interface TeamFileTrashedFolder extends TeamFileFolder {
  entryCount: number
  folderCount: number
}

export interface TeamFileTrashPage {
  items: TeamFileEntry[]
  folders?: TeamFileTrashedFolder[]
  nextCursor?: string
}

/** What a workspace's whole Trash holds at one moment, loaded pages or not. */
export interface TeamFileTrashSummary {
  /** Every trashed file, the pinned ones included. */
  files: number
  folders: number
  /** Trashed files a run still pins: emptying the Trash keeps them. */
  pinned: number
  /** The moment it was counted. Emptying names it, so nothing trashed later goes too. */
  asOf: number
}

export interface TeamFileEmptiedTrash {
  purged: number
  purgedFolders: number
  /** Trashed entries a run still pins; they stay until unpinned. */
  skippedPinned: number
}

export interface TeamFileUsage {
  byteCount: number
  objectCount: number
  reservedBytes: number
}

export type TeamFileRetentionMode = "versions" | "days" | "all"

export interface TeamFileSettings {
  /** What a Maintainer set; `null` follows the deployment default. */
  quotaBytes: number | null
  effectiveQuotaBytes: number
  defaultQuotaBytes: number
  maxQuotaBytes: number
  retentionMode: TeamFileRetentionMode
  retentionValue: number | null
  revision: number
  updatedByUserId: string | null
  updatedAt: number | null
  usage: TeamFileUsage
  /** The largest file the workspace accepts now (deployment and org caps). */
  maxFileBytes: number
  /** The org's file-sharing policy allows team files. */
  enabled: boolean
}

export type TeamFileTokenScope = "read" | "read_write"

/** An access token as listed. The secret is shown once, at issue. */
export interface TeamFileToken {
  id: string
  workspaceId: string
  issuedByUserId: string
  name: string
  scope: TeamFileTokenScope
  expiresAt: number
  revokedAt: number | null
  revokedByUserId: string | null
  lastUsedAt: number | null
  createdAt: number
}

export interface TeamFileIssuedToken {
  token: TeamFileToken
  /** Send as `Authorization: Bearer <secret>`. Shown once. */
  secret: string
}

/** What a token is for, as its own bearer asks (`GET /v1/orgs/{org}/team-files/token`). */
export interface TeamFileTokenSelf {
  token: TeamFileToken
  workspaceName: string
  /** The scope narrowed by the issuer's current role. */
  effectiveScope: TeamFileTokenScope
}

/** What a write is based on. Every write states one. */
export type TeamFilePrecondition =
  { kind: "mustNotExist" } | { kind: "baseVersion"; versionId: string } | { kind: "force" }

/** Where an upload came from, kept with its version. */
export interface TeamFileUploadSource {
  /** `agent` for an agent tool's upload (the *AI generated* view). */
  method?: "person" | "agent"
  hostId?: string
  sessionId?: string
  runId?: string
}

/**
 * A team file version a person picked for a chat turn (ADR-0262): a run
 * input. The Host that runs the turn pins the version for the run, fetches it
 * into the run's working directory under `.cognia/team-inputs/` before the
 * agent starts, and unpins it when the run ends.
 *
 * It rides the turn's send options as `teamFileInputs`
 * (`lib/chat/team-file-inputs.ts`). The Host acts on the ids; the size and
 * hash travel so it can refuse a version the server describes differently,
 * never as a substitute for asking the server.
 */
export interface TeamFileRunInput {
  workspaceId: string
  /** The workspace's name when it was picked: the folder the file lands under. */
  workspaceName: string
  entryId: string
  versionId: string
  /** The file's path in the workspace when it was picked. */
  path: string
  byteLength: number
  /** Lowercase hex SHA-256 of the version. */
  sha256: string
  mediaType: string
}

// ── Grants, Access Requests, Search & Shared-with-me ─────────────

export type TeamFileResourceKind = "folder" | "entry"

export type TeamFileGrantPermission = "read" | "write"

export interface TeamFileGrant {
  id: string
  workspaceId: string
  resourceKind: TeamFileResourceKind
  resourceId: string
  granteeUserId: string
  permission: TeamFileGrantPermission
  grantedByUserId: string | null
  grantedAt: number
  expiresAt?: number
  revokedAt?: number
  revokedByUserId?: string
}

/**
 * What the caller may do with one file or folder, so a surface offers only
 * that. The server judges every write again when it is made.
 */
export interface TeamFileResourceAccess {
  access: TeamFileAccess
  /** May give somebody access to it. */
  canShare: boolean
  /** May revoke any grant on it, review requests and restrict it. */
  canManage: boolean
  /** The innermost restricted folder it is in, or is. */
  restrictedFolderId?: string
}

/** One thing that gives a person access to a file or folder right now. */
export type TeamFileAccessSource =
  | {
      via: "workspace"
      role: "viewer" | "member" | "maintainer"
      access: Exclude<TeamFileAccess, "none">
    }
  | {
      via: "grant"
      grantId: string
      /** What the grant was given on: the resource itself, or a folder above it. */
      resourceKind: TeamFileResourceKind
      resourceId: string
      path: string
      access: TeamFileGrantPermission
      expiresAt?: number
    }

/** What one person may do with a file or folder, and why. */
export interface TeamFilePersonAccess {
  userId: string
  access: TeamFileAccess
  /** Strongest first; empty when they have no access. */
  sources: TeamFileAccessSource[]
}

/** `closed`: what was asked for was deleted for good before anybody decided. */
export type TeamFileAccessRequestStatus = "pending" | "approved" | "denied" | "closed"

export interface TeamFileAccessRequest {
  id: string
  workspaceId: string
  workspaceName?: string
  resourceKind: TeamFileResourceKind
  resourceId: string
  /** Absent once it is gone for good. */
  resourcePath?: string
  /** It is in the Trash, so nobody can be let into it. */
  resourceTrashed?: boolean
  requesterUserId: string
  requestedPermission: TeamFileGrantPermission
  reason: string
  status: TeamFileAccessRequestStatus
  reviewedByUserId?: string
  reviewedAt?: number
  reviewNote?: string
  /** What an approval gave. Absent from requests an older server decided. */
  grantedPermission?: TeamFileGrantPermission
  grantedExpiresAt?: number
  grantId?: string
  /** The access itself as it is now, which can have been changed or revoked since. */
  grant?: { permission: TeamFileGrantPermission; expiresAt?: number; revokedAt?: number }
  createdAt: number
  updatedAt: number
}

/** One page of requests across the organization's workspaces. */
export interface TeamFileAccessRequestPage {
  requests: TeamFileAccessRequest[]
  /** On every page together. */
  total: number
  nextCursor: string | null
}

export interface TeamFileReviewedAccessRequest {
  request: TeamFileAccessRequest
  grant?: TeamFileGrant
}

export interface TeamFileSearchHit {
  workspaceId: string
  workspaceName?: string
  kind: TeamFileResourceKind
  entry?: TeamFileEntry
  folder?: TeamFileFolder
  matchField: "name" | "path"
}

export interface TeamFileSearchPage {
  items: TeamFileSearchHit[]
  nextCursor?: string
}

export interface TeamFileSharedItem {
  workspaceId: string
  workspaceName?: string
  grant: TeamFileGrant
  entry?: TeamFileEntry
  folder?: TeamFileFolder
}

export interface TeamFileSharedPage {
  items: TeamFileSharedItem[]
  nextCursor?: string
}

export interface TeamFileRecipient {
  userId: string
  displayName: string
}
