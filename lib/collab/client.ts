/**
 * HTTP client for the collaboration plane (`crates/cognia-collab-server`).
 *
 * ADR-0149 §6 makes the server authoritative. Reads refresh local mirrors;
 * writes carry a stable operation id and an explicit base revision so retries
 * are idempotent and concurrent edits surface as conflicts instead of being
 * silently merged.
 *
 * # Two credentials, not one
 *
 * The Logto access token is what the *person* holds. The grant is what a
 * *request* carries, and it lives five minutes. `POST /v1/orgs/{org}/grants`
 * exchanges one for the other, and this client caches the result until shortly
 * before it expires — re-exchanging on every request would put a JWKS-verified
 * round trip in front of every board refresh.
 *
 * Shaped after `lib/diagnostic-service/client.ts`, which already solved
 * "bearer grant, injectable fetch, normalised base URL" for the other
 * tenant-scoped service. Same shape on purpose.
 */

import { normalizeServiceUrl } from "@/lib/diagnostic-service/client"
import {
  createPlatformWebSocket,
  type PlatformWebSocket,
  type PlatformWebSocketHandlers,
  type PlatformWebSocketOptions,
} from "@/lib/network/platform-websocket"

import type { CollabRunKind } from "@/lib/db/collab-run-mirror-types"
import type { PlanStatus } from "@cognia/plugin-contract/types/agent/plan"
import type { EffectiveWorkspaceAccess, OrgRole, WorkspaceRole } from "@/types/identity"
import type {
  IssuePriority,
  IssueRunArtifact,
  IssueRunStatus,
  IssueStatus,
} from "@cognia/plugin-contract/types/issues/index"
import type { CollabIssueActor } from "@/types/issues/collab"
import type {
  ApprovalRequest,
  AuthorizationAuditEvent,
  BreakGlassGrant,
  ChatAttachment,
  RunLease,
  RoomReplyMode,
  RunQueueItem,
  SessionEvent,
  SessionInvite,
  SessionMembership,
  SessionRole,
  SharedSession,
  SharedToolDetail,
} from "@cognia/agent-config-types"
import { isTranscriptLiveFrame, type TranscriptLiveFrame } from "@/lib/chat/transcript/live-frames"

/** One issue as the collaboration plane returns it. */
export interface CollabIssue {
  id: string
  orgId: string
  workspaceId: string
  issueProjectId: string
  title: string
  body?: string
  status: IssueStatus
  priority: IssuePriority
  boardOrder: number
  assignee?: CollabIssueActor
  createdBy: CollabIssueActor
  createdAt: number
  updatedAt: number
  revision?: number
  createdOperationId?: string
  lastOperationId?: string
}

export interface CollabIssueEvent {
  id: string
  issueId: string
  kind: string
  ts: number
  actor: CollabIssueActor
  payload?: unknown
}

/**
 * What the caller holds in one org, as the server reports it.
 *
 * Raw facts only. Whether this describes a guest — no org role, at least one
 * workspace — is derived by `personStandingFrom`, and the server deliberately
 * does not state it: two implementations of one rule is one too many.
 */
export interface CollabMemberships {
  userId: string
  orgId: string
  orgRole?: OrgRole
  /** `expiresAt` is when the seat expires; absent for a permanent seat. */
  workspaces: { workspaceId: string; role: WorkspaceRole; expiresAt?: number }[]
}

/** A workspace as the plane knows it — ADR-0149 §6. */
/**
 * Lifecycle status of a shared workspace: `archived` and `retired` stay
 * readable and refuse every write; a retired one is purged at `purgeAfter`.
 */
export type CollabWorkspaceState = "active" | "archived" | "retired"

export interface CollabWorkspace {
  /** Present when this server can read a group of roster IDs at once. */
  rosterBatch?: boolean
  /** The local `projectId`, unchanged. */
  id: string
  orgId: string
  name: string
  createdAt: number
  updatedAt: number
  /** F01. A server without workspace lifecycle omits it, which reads as active. */
  state?: CollabWorkspaceState
  archivedAt?: number
  retiredAt?: number
  /** When a retired workspace's content is purged. */
  purgeAfter?: number
  /** How long after it is retired this server purges a workspace's content. */
  retireGraceMs?: number
  /** Included when requested with `?include=teamFiles`. */
  workspaceRole?: WorkspaceRole | null
  /** Included when requested with `?include=teamFiles`. */
  teamFilesFeatureState?: "available" | "existing-only" | "read-only" | "off" | null
}

/**
 * One seat in a workspace.
 *
 * `orgMember` is the raw fact, not a verdict: whether this person is a guest
 * is `personStandingFrom`'s answer, and the server deliberately does not give
 * a second one.
 */
export interface CollabWorkspaceMember {
  userId: string
  displayName: string
  role: WorkspaceRole
  orgMember: boolean
  /** Only present when the caller can read organizational roles. */
  orgRole?: OrgRole | null
  /** When the seat expires; absent for a permanent seat. */
  expiresAt?: number
}

/** `POST /v1/orgs/{org}/ownership-transfer`. */
export interface TransferCollabOrgOwnershipInput {
  toUserId: string
  /** What the caller becomes once the target is an owner. */
  previousOwnerRole: Exclude<OrgRole, "owner">
  reason: string
}

export interface CollabHealth {
  status: string
  collabProtocolVersion?: number
  features?: string[]
}

/**
 * One plan as the plane knows it — ADR-0149 §6.
 *
 * `steps` is present only on a single-plan read. The listing omits it, and
 * `undefined` here means "not asked for" rather than "there are none": a panel
 * that read an empty array would render every plan as having no work in it.
 */
export interface CollabPlan {
  id: string
  orgId: string
  workspaceId: string
  title: string
  description?: string
  status: PlanStatus
  /** Recomputed server-side from the steps; never a number a client stated. */
  totalSteps: number
  completedSteps: number
  createdBy: CollabIssueActor
  createdAt: number
  updatedAt: number
  endedAt?: number
  steps?: CollabPlanStep[]
  revision?: number
  createdOperationId?: string
  lastOperationId?: string
}

export interface CollabPlanStep {
  id: string
  planId: string
  order: number
  title: string
  description?: string
  kind: string
  status: string
  result?: string
  error?: string
  startedAt?: number
  completedAt?: number
}

/** One dispatch as the plane knows it. */
export interface CollabRun {
  id: string
  orgId: string
  workspaceId: string
  /** Both optional: an ad-hoc dispatch attaches to nothing. */
  issueId?: string
  planId?: string
  title: string
  kind: CollabRunKind
  status: IssueRunStatus
  startedBy: CollabIssueActor
  startedAt: number
  updatedAt: number
  endedAt?: number
  summary?: string
  error?: string
  /** Always http(s) — the server refuses anything else. */
  artifacts?: IssueRunArtifact[]
  revision?: number
  createdOperationId?: string
  lastOperationId?: string
}

export interface CreateCollabIssueInput {
  operationId: string
  workspaceId: string
  issueProjectId: string
  title: string
  body?: string
  status?: IssueStatus
  priority?: IssuePriority
  boardOrder?: number
  assignee?: CollabIssueActor
}

export type PatchCollabIssueInput = {
  operationId: string
  baseRevision: number
} & Partial<Pick<CollabIssue, "title" | "body" | "status" | "priority" | "boardOrder" | "assignee">>

export interface AppendCollabIssueEventInput {
  operationId: string
  kind: string
  payload?: unknown
}

export type CreateCollabPlanInput = Record<string, unknown> & {
  operationId: string
  workspaceId: string
  title: string
}

export type PatchCollabPlanInput = Record<string, unknown> & {
  operationId: string
  baseRevision: number
}

export type CreateCollabRunInput = Record<string, unknown> & {
  operationId: string
  workspaceId: string
  title: string
}

export type PatchCollabRunInput = Record<string, unknown> & {
  operationId: string
  baseRevision: number
}

interface MintedGrant {
  grant: string
  userId: string
  orgId: string
  /** Unix seconds, from the server's clock. */
  expiresAt: number
}

export type CollabFetch = (input: string, init?: RequestInit) => Promise<Response>

/**
 * How a shared conversation's files would leave it: copied into a public share
 * link, served live to its members, or served live to whoever holds a
 * network-drive credential. Each follows its own switch of the org's
 * file-sharing policy.
 */
export type SessionFileShareUse = "snapshot" | "live" | "credentials"

const SESSION_FILE_SHARE_SCOPES: Record<SessionFileShareUse, string> = {
  snapshot: "files",
  live: "files-live",
  credentials: "files-credentials",
}

export class CollabError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** Why a policy refused it (`reason` on a 403), when the server said. */
    readonly reason?: string
  ) {
    super(message)
    this.name = "CollabError"
  }

  /** True when re-exchanging the grant might help. */
  get isExpiredCredential(): boolean {
    return this.status === 401
  }

  /**
   * True when the whole org is suspended (ADR-0253 §4). It refuses everybody
   * until it is resumed and says nothing about this person's standing, so it is
   * never a reason to forget what they were given access to.
   */
  get isOrgSuspended(): boolean {
    return this.status === 403 && this.message === "org_suspended"
  }

  /** True when the server says this person may not see, or cannot find, the thing asked for. */
  get isAccessLost(): boolean {
    return (this.status === 403 || this.status === 404) && !this.isOrgSuspended
  }
}

/**
 * One field a stale write clashed on (ADR-0208): this write's value, the
 * server's, and the revision and person that changed it.
 */
export interface CollabFieldClash {
  yours: unknown
  theirs: unknown
  changedAt: number
  changedBy: string | null
}

export class CollabConflictError<T = unknown> extends CollabError {
  constructor(
    message: string,
    readonly authoritative: T,
    /**
     * Present when the server merged by field and only these clashed; absent
     * on a whole-record conflict (an impossible base, or a pre-0208 server).
     */
    readonly fields?: Record<string, CollabFieldClash>
  ) {
    super(409, message)
    this.name = "CollabConflictError"
  }
}

/** Keep only well-formed field clashes from a 409 body. */
export function readFieldClashes(value: unknown): Record<string, CollabFieldClash> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const clashes: Record<string, CollabFieldClash> = {}
  for (const [field, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!raw || typeof raw !== "object") continue
    const clash = raw as Record<string, unknown>
    if (typeof clash.changedAt !== "number") continue
    clashes[field] = {
      yours: clash.yours,
      theirs: clash.theirs,
      changedAt: clash.changedAt,
      changedBy: typeof clash.changedBy === "string" ? clash.changedBy : null,
    }
  }
  return Object.keys(clashes).length > 0 ? clashes : undefined
}

export interface CollabClientOptions {
  baseUrl: string
  /** The Logto access token for this person. Called per exchange, so a refreshed token is picked up. */
  accessToken: () => Promise<string | null>
  fetchImpl: CollabFetch
  /** Injectable so the grant cache can be tested without waiting. */
  now?: () => number
  /** Injectable so realtime behavior can be verified outside a browser. */
  openWebSocket?: (url: string, options: PlatformWebSocketOptions) => Promise<PlatformWebSocket>
}

export interface CollabIdentity {
  userId: string
  orgId: string
}

/** One org the signed-in subject holds standing in, from `GET /v1/account/memberships`. */
export interface CollabAccountMembership {
  orgId: string
  orgName: string
  logtoOrganizationId?: string
  /** The canonical `usr_…` in that org. Never derived locally. */
  userId: string
  orgRole?: "owner" | "admin" | "member"
  workspaceCount: number
}

/** A social identity Logto holds for the subject, by connector target. */
export interface CollabExternalIdentity {
  /** Connector target: `github`, `feishu-web`. Map it before storing. */
  provider: string
  subject: string
  tenant?: string
  label?: string
}

export interface CollabAccountMemberships {
  subject: string
  memberships: CollabAccountMembership[]
  /** Absent when the deployment has no Logto management access. */
  identities?: CollabExternalIdentity[]
}

export interface BootstrapCollabAccountInput {
  /** Client-minted and replayed verbatim on retry. The server resumes by it. */
  operationId: string
  credential: string
  orgName: string
  displayName?: string
  email?: string
}

export interface BootstrappedCollabAccount {
  operationId: string
  orgId: string
  userId: string
  logtoOrganizationId: string
}

export interface AcceptCollabInvitationInput {
  operationId: string
  token: string
  displayName?: string
}

export interface AcceptedCollabInvitation {
  operationId: string
  orgId: string
  userId: string
  logtoOrganizationId: string
  invitationId: string
}

/**
 * Re-exchange this many milliseconds before the grant actually expires.
 *
 * A grant that expires mid-flight produces a 401 the caller has to recover
 * from; spending one extra exchange to avoid that is the cheaper trade.
 */
const GRANT_REFRESH_MARGIN_MS = 30_000
export const SHARED_CHAT_PROTOCOL_VERSION = "2"

/** Shared chat stream subprotocols: v1 pings on stored events; v2 (ADR-0241) also carries live frames. */
export const SHARED_CHAT_STREAM_V1 = "cognia.chat.v1"
export const SHARED_CHAT_STREAM_V2 = "cognia.chat.v2"

/** The `/health` feature of a server that accepts and relays live frames (ADR-0241). */
export const SHARED_CHAT_LIVE_FEATURE = "shared-chat-live-v1"

export type SharedSessionStreamMessage =
  | { kind: "event"; event: unknown }
  | { kind: "live"; frame: TranscriptLiveFrame }
  | { kind: "unknown" }

/**
 * Read one text frame of a shared chat stream. A v2 envelope names its kind;
 * a v1 frame (no envelope) is an event. An envelope type this client does not
 * know, or a live frame that fails the codec's check, is `unknown` and ignored.
 */
export function readSharedSessionStreamMessage(data: string): SharedSessionStreamMessage {
  let parsed: unknown
  try {
    parsed = JSON.parse(data)
  } catch {
    return { kind: "event", event: data }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    return { kind: "event", event: parsed }
  const envelope = parsed as { type?: unknown; event?: unknown; frame?: unknown }
  if (envelope.type === undefined) return { kind: "event", event: parsed }
  if (envelope.type === "event") return { kind: "event", event: envelope.event }
  if (envelope.type === "live" && isTranscriptLiveFrame(envelope.frame))
    return { kind: "live", frame: envelope.frame }
  return { kind: "unknown" }
}

/** The subprotocol the workspace change feed offers. Must match `FEED_SUBPROTOCOL` (ADR-0206). */
export const FEED_SUBPROTOCOL = "cognia.collab.feed.v1"

/** The subprotocol a Canvas socket offers. Must match `CANVAS_SUBPROTOCOL`. */
export const CANVAS_SUBPROTOCOL = "cognia.canvas.v1"

/** One Canvas document, as the collaboration plane reports it. */
export interface CollabCanvasDocument {
  id: string
  orgId: string
  workspaceId: string
  title: string
  language: string
  createdByUserId: string
  createdAt: number
  updatedAt: number
  revision: number
  /** The highest update sequence the server holds. */
  latestSequence: number
  /** Updates at or below this are folded into the stored snapshot. */
  snapshotSequence: number
}

export interface CollabCanvasUpdate {
  documentId: string
  sequence: number
  /** Base64 of one Yjs update. */
  payload: string
  authorUserId: string
  createdAt: number
  operationId: string
}

/**
 * Everything needed to reach the document's current state.
 *
 * `hasMore` matters: a full page is indistinguishable from the end of the log
 * without it, so a client that ignored it would stop one page short of current
 * and look like it had silently lost the most recent edits.
 */
export interface CollabCanvasCatchUp {
  snapshot: string | null
  snapshotSequence: number
  updates: CollabCanvasUpdate[]
  latestSequence: number
  hasMore: boolean
}

export interface CollabCanvasComment {
  id: string
  documentId: string
  /** Base64 Yjs relative position. */
  anchor: string
  head: string | null
  body: string
  authorUserId: string
  resolved: boolean
  createdAt: number
  updatedAt: number
}

export interface CollabCanvasVersion {
  id: string
  documentId: string
  label: string
  content: string
  authorUserId: string
  createdAt: number
}

export interface CollabCanvasPresence {
  participantId: string
  userId: string
  name: string
  color: string
  lastActive: number
}

export type DirectoryReview =
  | { configured: false }
  | {
      configured: true
      users: number
      groups: number
      mappingChanges: number
      /** Every group whose role mapping would change, empty groups included. */
      mappingDetails: {
        groupId: string
        groupName: string
        workspaceId: string
        workspaceName: string | null
        oldRole: WorkspaceRole | null
        newRole: WorkspaceRole | null
      }[]
      unmapped: string[]
      plan: string
      changes: {
        user: string
        operation: "join" | "pause" | "resume" | "update"
        updates: Record<string, "member" | "viewer" | "maintainer" | null>
      }[]
    }

// ── Per-recipient notifications (ADR-0207) ──────────────────────────────────

/** What a notification row says happened to its reader. */
export type CollabNotificationKind =
  | "issue.assigned"
  | "issue.mentioned"
  | "chat.approval_requested"
  | "chat.invited"
  /** A conversation you are in was read under an emergency grant (once per grant). */
  | "chat.break_glass_read"
  | "workspace.seat_expiring"
  | "workspace.access_requested"
  | "workspace.access_decided"
  /** Access the reader answers for has gone undecided for the review period. */
  | "workspace.access_review_due"
  /** Someone offers the reader access to one of their runs. */
  | "run.grant_offered"

/**
 * One row addressed to the signed-in person. References only, never content:
 * the client resolves titles from its own mirrors, so a row cannot show more
 * than its reader may open.
 */
export interface CollabNotification {
  /** `ntf_…` */
  id: string
  kind: CollabNotificationKind
  workspaceId?: string
  /** The thing to open. */
  subject: {
    entity:
      | "issue"
      | "chat_session"
      | "chat_invite"
      | "workspace_seat"
      | "access_request"
      | "access_review"
      | "run_grant"
    id: string
  }
  /** Where the workspace stands now; only on a seat's expiry reminder. */
  workspaceState?: CollabWorkspaceState
  /** Who caused it (`usr_…`); never the reader. */
  actorUserId?: string
  /** Unique per reader; derived from the write that produced the row. */
  dedupeKey: string
  /** Per-reader monotonic; the pull cursor. */
  seq: number
  createdAt: number
  /** Null until read on any of the reader's devices. */
  readAt: number | null
}

/** A row marked read after the read cursor. */
export interface CollabNotificationRead {
  id: string
  seq: number
  readAt: number
}

/** Position in the reader's reads, ordered by `(at, seq)`. */
export interface CollabNotificationReadCursor {
  at: number
  seq: number
}

/** One pull: rows after `afterSeq`, and reads after the read cursor. */
export interface CollabNotificationPage {
  /** Rows with `seq > afterSeq`, oldest first, withholding any the reader can no longer open. */
  notifications: CollabNotification[]
  /** Where the next pull starts, past withheld rows too. */
  nextAfterSeq: number
  hasMore: boolean
  /** Rows (any seq) read after the read cursor, ordered by `(readAt, seq)`. */
  reads: CollabNotificationRead[]
  /** Where the next read pull starts. */
  readCursor: CollabNotificationReadCursor
  readsHaveMore: boolean
}

export interface ListCollabNotificationsQuery {
  afterSeq: number
  /** 1..200; the server defaults to 100. */
  limit?: number
  /** The read cursor's `at`. */
  readAt: number
  /** The read cursor's `seq`. */
  readSeq: number
}

/** Mark named rows read, or every row up to a seq. Exactly one. */
export type MarkCollabNotificationsReadInput = { ids: string[] } | { upToSeq: number }

// ── Membership administration (ADR-0149 section 4) ─────────────────────────

export interface CollabInvitation {
  id: string
  orgId: string
  workspaceId?: string
  orgRole?: OrgRole
  workspaceRole?: WorkspaceRole
  createdBy: string
  expiresAt: number
  redeemedAt?: number
  redeemedBy?: string
  revokedAt?: number
  createdAt: number
  /** Only the user with this verified email address may redeem the invitation. */
  recipientEmail?: string
  /** When the seat it gives ends; the link's own end is `expiresAt`. */
  seatExpiresAt?: number
}

/** Where an invitation stands. Expiry is a clock, decided by the server's. */
export type CollabInvitationState = "pending" | "redeemed" | "revoked" | "expired"

/** A keyset cursor: the last row of the previous page. */
export interface CollabPageCursor {
  createdAt: number
  id: string
}

/**
 * What an invitation page narrows to. The server applies every filter before
 * it cuts the page, so an older outstanding invitation is never pushed out by
 * newer ones. Someone who manages no org gets their own whatever
 * `createdBy` says.
 */
export interface CollabInvitationQuery {
  workspaceId?: string
  state?: CollabInvitationState
  createdBy?: string
  before?: CollabPageCursor
  /** At most 200 a page. */
  limit?: number
  signal?: AbortSignal
}

/**
 * Filter options for an audit query. Every filter runs on the server before
 * the page is cut.
 */
export interface CollabAuditFilter {
  workspaceId?: string
  actionPrefix?: string
  /** Any of these exact actions. */
  actions?: readonly string[]
  actorUserId?: string
  targetUserId?: string
  /** The person as actor or target. */
  personUserId?: string
  /** The object an event names: a session, an invitation, a member. */
  resourceId?: string
  /** Epoch ms, inclusive. */
  since?: number
  /** Epoch ms, exclusive. */
  until?: number
}

/** One audit export, ready to save. */
export interface CollabAuditExport {
  blob: Blob
  filename: string
  /** The filter selected more rows than one export carries (20 000). */
  truncated: boolean
}

function auditSearch(filter: CollabAuditFilter): URLSearchParams {
  const params = new URLSearchParams()
  if (filter.workspaceId) params.set("workspaceId", filter.workspaceId)
  if (filter.actionPrefix) params.set("actionPrefix", filter.actionPrefix)
  if (filter.actions?.length) params.set("actions", filter.actions.join(","))
  if (filter.actorUserId) params.set("actorUserId", filter.actorUserId)
  if (filter.targetUserId) params.set("targetUserId", filter.targetUserId)
  if (filter.personUserId) params.set("personUserId", filter.personUserId)
  if (filter.resourceId) params.set("resourceId", filter.resourceId)
  if (filter.since !== undefined) params.set("since", String(filter.since))
  if (filter.until !== undefined) params.set("until", String(filter.until))
  return params
}

/** `attachment; filename="x.csv"` → `x.csv`. */
function attachmentName(disposition: string | null, fallback: string): string {
  const match = disposition?.match(/filename="([^"]+)"/)
  return match?.[1] ?? fallback
}

/** The create answer. `token` is returned exactly once and never stored. */
export interface IssuedCollabInvitation extends CollabInvitation {
  token: string
}

export interface CreateCollabInvitationInput {
  orgRole?: OrgRole
  workspaceId?: string
  workspaceRole?: WorkspaceRole
  /** The server defaults to 7. */
  expiresInDays?: number
  reason: string
  /** Bind it to this recipient's verified email. */
  recipientEmail?: string
  /** The seat ends this many days after issue; longer than the link. */
  seatExpiresInDays?: number
}

/**
 * One row of the org's membership audit. Not the session audit
 * (`AuthorizationAuditEvent`): that one records allow/deny decisions on a
 * shared chat, this one records who changed whose standing and why.
 */
export interface CollabMembershipAuditEvent {
  id: string
  orgId: string
  workspaceId?: string
  actorUserId: string
  targetUserId?: string
  invitationId?: string
  /** e.g. `invitation.created`, `org.member.role`, `workspace.member.removed`. */
  action: string
  oldRole?: string
  newRole?: string
  reason: string
  requestId: string
  grantId?: string
  createdAt: number
  /** What the event recorded beside the roles. A null end is a seat that lasts. */
  source?: { previousExpiresAt?: number | null; expiresAt?: number | null }
}

/**
 * A shared conversation that no current member owns, as an org owner or admin
 * sees it. Offboarding or a workspace change took its last owner and nobody
 * left may be granted Owner. Metadata only: the title and messages stay
 * private until an admin reclaims ownership.
 */
export interface CollabOwnerlessSession {
  sessionId: string
  workspaceId: string
  status: SharedSession["status"]
  createdByUserId: string
  memberCount: number
  createdAt: number
  updatedAt: number
}

/** One seat in a {@link CollabOrgRosterPerson}. */
export interface CollabOrgRosterSeat {
  workspaceId: string
  workspaceName: string
  role: WorkspaceRole
  /** When the seat expires. */
  expiresAt?: number
}

/**
 * One member entry in `GET /v1/orgs/{org}/members`: org role (absent for a
 * guest), every workspace seat, and the shared conversations they own.
 */
export interface CollabOrgRosterPerson {
  /** The role and seats below are retained, currently inactive, when present. */
  pausedAt?: number
  pausedByDirectory?: boolean
  userId: string
  displayName: string
  orgRole?: OrgRole
  seats: CollabOrgRosterSeat[]
  ownedConversations: number
}

export interface CollabOrgRoster {
  people: CollabOrgRosterPerson[]
  /** The server cut the list; there are more people than it carries. */
  truncated: boolean
}

/** `POST …/members/batch`: seat several people without touching a seat anyone holds. */
export interface AssignCollabWorkspaceMembersInput {
  /** 1..{@link MAX_ASSIGN_MEMBERS}. */
  userIds: string[]
  role: WorkspaceRole
  /** Absent for seats that last. */
  expiresAt?: number
  reason: string
}

/** The most people one batch names. */
export const MAX_ASSIGN_MEMBERS = 100

/** What the batch did for one person, with the seat they hold afterwards. */
export type CollabMemberAssignment = { userId: string } & (
  | { status: "assigned" | "existing"; role: WorkspaceRole; expiresAt?: number }
  | { status: "failed"; reason: string }
)

/** A page of rows, and where the next one starts. Ask for it with `cursor`. */
export interface CollabPage {
  nextCursor: string | null
}

export interface CollabPageQuery {
  cursor?: string | undefined
  signal?: AbortSignal
}

/** One workspace and the matching people seated in it: how many, and the first few. */
export interface CollabWorkspaceHolders {
  workspaceId: string
  total: number
  holders: { userId: string; displayName: string; role: WorkspaceRole; expiresAt?: number }[]
}

export type CollabAccessRequestStatus = "pending" | "approved" | "denied" | "withdrawn"

/** Somebody asking for a seat in a workspace they hold none in. */
export interface CollabAccessRequest {
  id: string
  orgId: string
  workspaceId: string
  requesterUserId: string
  /** Empty once the person is gone from the directory. */
  requesterName: string
  requestedRole: "viewer" | "member"
  note: string | null
  status: CollabAccessRequestStatus
  decidedByUserId: string | null
  decisionReason: string | null
  grantedRole: WorkspaceRole | null
  /** Null for a seat that lasts, or for a request without one. */
  grantedExpiresAt: number | null
  createdAt: number
  updatedAt: number
}

/** The caller's own requests come newest first, those to decide the longest waiting first. */
export interface CollabAccessRequestPage extends CollabPage {
  requests: CollabAccessRequest[]
  /** All that match, on this page or not. */
  total: number
}

export type ReviewCollabAccessRequestInput =
  | { decision: "approve"; role?: WorkspaceRole; expiresAt?: number; reason: string }
  | { decision: "deny"; reason: string }

/** The review periods an organization can choose, in days. */
export const ACCESS_REVIEW_PERIODS = [90, 180, 365] as const
export type AccessReviewPeriod = (typeof ACCESS_REVIEW_PERIODS)[number]

interface CollabReviewSubject {
  userId: string
  /** Empty once the person is gone from the directory. */
  displayName: string
  /** Holds a seat without belonging to the organization. */
  guest: boolean
  grantedAt: number
  /** The last time a role or an end changed, or it was kept. */
  decidedAt?: number
  /** Who kept it, when that was the last decision. */
  reviewedByUserId?: string
  reviewedByName?: string
}

/** A seat without an end, or an organization role, waiting for its reviewer. */
export type CollabReviewItem = CollabReviewSubject &
  (
    | {
        workspaceId: string
        workspaceName: string
        workspaceState: CollabWorkspaceState
        role: WorkspaceRole
      }
    | { workspaceId?: undefined; role: OrgRole }
  )

export interface CollabAccessReviews extends CollabPage {
  /** Null while the organization does not review. */
  periodDays: AccessReviewPeriod | null
  /** What waits for the caller's own decision, the longest undecided first. */
  items: CollabReviewItem[]
  /** All that wait here, on this page or not. */
  total: number
  /** What else waits for a maintainer who asked about one workspace. */
  elsewhere: { workspaceId: string; workspaceName: string; count: number }[]
}

/** Private storage kept after its member was paused or removed. Its content is never shown. */
export interface CollabSealedStorage {
  userId: string
  displayName: string
  sealedAt: number
  keptUntil: number
}

export interface CollabTeamService {
  serviceId: string
  entryKind: "im_bot" | "scheduled_task" | "webhook"
  workspaceId: string
  workspaceName: string
  responsibleUserId: string
  responsibleName: string
  budgetCentsMonthly: number
  state: "active" | "paused_owner_departed"
  revision: number
}

/** What a member holds beyond their role and seats. */
export interface CollabMemberResources {
  storageActive: boolean
  sealedStorage: CollabSealedStorage[]
  activeRuns: number
  runGrants: number
  /** The first few, active ones before paused. The counts are of all of them. */
  services: CollabTeamService[]
  activeServicesTotal: number
  pausedServicesTotal: number
}

export interface CollabDepartures extends CollabPage {
  sealedStorage: CollabSealedStorage[]
  pausedServices: CollabTeamService[]
  sealedStorageTotal: number
  pausedServicesTotal: number
}

/** People who may take one team service over. */
export interface CollabServiceCandidates extends CollabPage {
  people: { userId: string; displayName: string }[]
}

export interface CollabExecutionCharge {
  cpuMillis: number
  memoryMib: number
  pids: number
  storageMib: number
  inodes: number
}
export interface CollabExecutionHeld extends CollabExecutionCharge {
  runs: number
}

/** Reserved across every Host: what runs asked for, not what they use. */
export interface CollabExecutionCapacity extends CollabPage {
  /** Null when the operator set none, and nothing is admitted. */
  limits: {
    org: CollabExecutionCharge
    member: CollabExecutionCharge
    maxRuns: number
    maxMemberRuns: number
  } | null
  held: CollabExecutionHeld
  /** The most runs first. `held` is everybody's, on this page or not. */
  members: { userId: string; displayName: string; held: CollabExecutionHeld }[]
}

/** What may be granted on somebody else's run. */
export const RUN_GRANT_ACTIONS = ["private.content.read", "private.run.stop"] as const
export type RunGrantAction = (typeof RUN_GRANT_ACTIONS)[number]

export interface CollabGrantableRun {
  runId: string
  workspaceId: string
  hostId: string
  startedAt: number
}

export interface CollabRunGrant extends Omit<CollabGrantableRun, "startedAt"> {
  grantId: string
  direction: "outgoing" | "incoming"
  counterpartyId: string
  counterpartyName: string
  actions: RunGrantAction[]
  purpose: string
  notAfter: number
  /** Null until the recipient accepts it; it opens nothing before that. */
  confirmedAt: number | null
  /** The device it was accepted from; told to the recipient alone. */
  deviceId: string | null
}

export interface CollabRunGrants {
  /** The caller's own active runs. */
  runs: CollabGrantableRun[]
  grants: CollabRunGrant[]
}

export interface OfferRunGrantInput {
  runId: string
  recipientId: string
  actions: RunGrantAction[]
  /** 1..900. */
  ttlSeconds: number
  purpose: string
}

/** Why an action is not allowed. */
export type CollabAccessDenial =
  | "no_standing"
  | "member_paused"
  | "seat_expired"
  | "role_insufficient"
  | "workspace_archived"
  | "workspace_retired"

/** What one person may do in one workspace right now, and why. */
export interface CollabAccessExplanation {
  userId: string
  workspaceId: string
  workspaceState: CollabWorkspaceState
  orgRole: OrgRole | null
  pausedAt: number | null
  /** `active` is false once the seat has run out. */
  seat: { role: WorkspaceRole; expiresAt: number | null; active: boolean } | null
  /** Every standing that opens the workspace, the deciding one first. */
  sources: { via: EffectiveWorkspaceAccess["via"]; role: WorkspaceRole }[]
  actions: { action: string; allowed: boolean; reason: CollabAccessDenial | null }[]
  /** What would remain if the seat were removed. */
  withoutSeat: { actions: string[] }
}

export interface SetCollabOrgMemberRoleInput {
  role: OrgRole
  reason: string
}

export interface SetCollabWorkspaceMemberInput {
  role: WorkspaceRole
  reason: string
}

/**
 * `x-cognia-reason` travels as a header, and header values are ASCII. A reason
 * written in another script goes RFC 8187 style, `UTF-8''` plus percent
 * encoding, which the server decodes before the audit row is written. A plain
 * ASCII reason is sent as it is, so the common case stays readable on the wire.
 */
/** The adjustable part of an org's file-sharing policy (ADR-0222). */
export interface CollabFileSharingSettings {
  allowPublicSnapshots: boolean
  allowLiveGrants: boolean
  allowProtocolCredentials: boolean
  allowLiveWrite: boolean
  allowAgentSharing: boolean
  maxSnapshotTtlSeconds: number
  maxLiveTtlSeconds: number
}

export interface CollabFileSharingPolicy extends CollabFileSharingSettings {
  /** 0 until an owner or admin first saves one. */
  revision: number
  updatedBy?: string
  updatedAt?: number
}

/**
 * The device holding a shared conversation's files, as members see it
 * (ADR-0222 §6). `online`: it answered within the last minute.
 */
export interface CollabFileHost {
  registered: boolean
  hostLabel?: string
  registeredBy?: string
  registeredAt?: number
  lastSeenAt?: number
  online: boolean
}

/** A host's share for the conversation's members, as the server mirrors it. */
export interface CollabFileGrant {
  id: string
  sessionId: string
  label: string | null
  /** Hidden (null) in a member's own listing: who else it names is not theirs to see. */
  userIds: string[] | null
  minRole: SessionRole
  permissions: ("read" | "download" | "write")[]
  paths: { path: string; isDir: boolean }[]
  status: "active" | "suspended" | "stale" | "expired" | "revoked"
  expiresAt: number
  revokedAt: number | null
  policyRevision: number
  createdBy: string
  createdAt: number
  updatedAt: number
}

export type CollabFileOp = "list" | "stat" | "read" | "write" | "mkdir" | "delete" | "rename"

export type CollabFileRequestStatus =
  "awaiting_upload" | "pending" | "claimed" | "done" | "failed" | "expired"

/** A member's request to the host, as its requester reads it. */
export interface CollabFileRequest {
  id: string
  grantId: string
  op: CollabFileOp
  path: string
  destPath?: string
  status: CollabFileRequestStatus
  /** The host's answer: entries for a listing, metadata for a stat or read. */
  result?: unknown
  resultByteLength?: number
  resultMediaType?: string
  /** The host's refusal code (`not_found`, `permission`, `sensitive`, …). */
  error?: string
  createdAt: number
  completedAt?: number
  expiresAt: number
}

export interface CreateCollabFileRequestInput {
  grantId: string
  op: CollabFileOp
  path: string
  destPath?: string
  /** A write declares its bytes first and uploads them after. */
  upload?: { byteLength: number; sha256: string }
}

export function encodeReasonHeader(reason: string): string {
  const trimmed = reason.trim()
  // Visible ASCII only. Anything else would make `fetch` refuse the header.
  return /^[ -~]*$/.test(trimmed) ? trimmed : `UTF-8''${encodeURIComponent(trimmed)}`
}

function reasonHeaders(reason?: string): Record<string, string> {
  const value = reason?.trim()
  return value ? { "x-cognia-reason": encodeReasonHeader(value) } : {}
}

/** A session listing row. */
export interface ListedSharedSession extends SharedSession {
  /** Sequence of its newest event, 0 without any. Absent from older servers. */
  lastSequence?: number
}

/** What one import request may hold (`CollabClient.importSessionEvents`). */
export const SESSION_IMPORT_BATCH_LIMIT = 100

/** One message of an unfinished import. */
export interface SessionImportEvent {
  kind: "message.created"
  payload: Record<string, unknown>
  operationId: string
  actorLabel?: string
}

/** The listings the read-only mirrors are filled from. */
export type CollabRowResource = "issues" | "plans" | "runs"
export interface CollabRowOf {
  issues: CollabIssue
  plans: CollabPlan
  runs: CollabRun
}

export class CollabClient {
  readonly baseUrl: string
  private readonly accessToken: () => Promise<string | null>
  private readonly fetchImpl: CollabFetch
  private readonly now: () => number
  private readonly openWebSocket: (
    url: string,
    options: PlatformWebSocketOptions
  ) => Promise<PlatformWebSocket>
  /** Cached per org: a grant is scoped to one, so one slot would thrash. */
  private readonly grants = new Map<string, MintedGrant>()
  /** Single-flight deduplication for concurrent cold/expiring grant exchanges per org. */
  private readonly inFlightGrants = new Map<string, Promise<string>>()

  constructor(options: CollabClientOptions) {
    this.baseUrl = normalizeServiceUrl(options.baseUrl)
    this.accessToken = options.accessToken
    this.fetchImpl = options.fetchImpl
    this.now = options.now ?? (() => Date.now())
    this.openWebSocket = options.openWebSocket ?? createPlatformWebSocket
  }

  /** Drop a cached grant, e.g. after signing out. */
  forgetGrant(orgId?: string): void {
    if (orgId === undefined) {
      this.grants.clear()
      this.inFlightGrants.clear()
    } else {
      this.grants.delete(orgId)
      this.inFlightGrants.delete(orgId)
    }
  }

  /** Resolve the server-owned person id without exposing the bearer grant. */
  async identity(orgId: string): Promise<CollabIdentity> {
    await this.grantFor(orgId)
    const minted = this.grants.get(orgId)
    if (!minted) throw new CollabError(401, "collaboration identity is unavailable")
    return { userId: minted.userId, orgId: minted.orgId }
  }

  // ── Account control plane ───────────────────────────────────────────────
  //
  // These three take the Logto access token DIRECTLY rather than a grant: a
  // grant is scoped to an org, and each of these runs before the user has
  // one. They are the only routes that do.

  /** Every org this subject belongs to, with the canonical `usr_` in each. */
  async accountMemberships(): Promise<CollabAccountMemberships> {
    return this.withAccessToken<CollabAccountMemberships>("/v1/account/memberships")
  }

  /**
   * Claim the deployment with the one-time bootstrap credential. Replaying
   * the same `operationId` after a failure resumes the server-side saga
   * instead of starting a second one.
   */
  async bootstrapAccount(input: BootstrapCollabAccountInput): Promise<BootstrappedCollabAccount> {
    return this.withAccessToken<BootstrappedCollabAccount>("/v1/account/bootstrap", {
      method: "POST",
      body: JSON.stringify(input),
    })
  }

  /** Redeem an opaque invitation token with a plain (organization-less) session. */
  async acceptInvitationByToken(
    input: AcceptCollabInvitationInput
  ): Promise<AcceptedCollabInvitation> {
    return this.withAccessToken<AcceptedCollabInvitation>("/v1/invitations/accept", {
      method: "POST",
      body: JSON.stringify(input),
    })
  }

  /** Feature probe. */
  async health(): Promise<CollabHealth> {
    const response = await this.fetchImpl(`${this.baseUrl}/health`)
    if (!response.ok)
      throw new CollabError(response.status, `collaboration plane returned ${response.status}`)
    return (await response.json()) as CollabHealth
  }

  /**
   * What this person may do and which features are offered in `orgId`
   * (and `workspaceId`, when given). Parsed by `lib/collab/capabilities.ts`;
   * returned raw here so the parser owns every shape decision.
   */
  async capabilities(
    orgId: string,
    workspaceId: string | null,
    signal?: AbortSignal
  ): Promise<unknown> {
    return this.json<unknown>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/capabilities${searchSuffix({
        workspaceId: workspaceId ?? undefined,
      })}`,
      // Never served from an HTTP cache: a revoked role must not linger in one.
      { cache: "no-store", ...(signal ? { signal } : {}) }
    )
  }

  /**
   * Every row of a listing, or `null` when `updatedSince` was asked for and the
   * server did not say it honoured it (one that predates the parameter ignores
   * it and answers with an ordinary page).
   *
   * The walk ends on progress, not on a page budget: an org can hold any number
   * of rows, but a server that repeats a cursor, or keeps handing out cursors
   * for pages without a new row, would never end it.
   */
  private async listAll<T extends { id: string }>(
    orgId: string,
    resource: CollabRowResource,
    query: Record<string, string | boolean | undefined>
  ): Promise<T[] | null> {
    // By id: a row touched while the pages are read moves in the order and can
    // be listed twice. The later page has the newer version.
    const rows = new Map<string, T>()
    const seenCursors = new Set<string>()
    let cursor: string | undefined
    for (;;) {
      const suffix = searchSuffix({ ...query, limit: "200", cursor })
      const page: T[] | { items: T[]; nextCursor?: string; delta?: boolean } = await this.json(
        orgId,
        "/v1/orgs/" + encodeURIComponent(orgId) + "/" + resource + suffix
      )
      if (query.updatedSince !== undefined && (Array.isArray(page) || page.delta !== true)) {
        return null
      }
      // Older servers ignore limit and return the complete array.
      if (Array.isArray(page)) return page
      const before = rows.size
      for (const row of page.items) rows.set(row.id, row)
      if (!page.nextCursor) return [...rows.values()]
      // Mirror replacement needs a complete snapshot, never a prefix.
      if (seenCursors.has(page.nextCursor) || rows.size === before) {
        throw new CollabError(502, `The ${resource} cursor did not advance.`)
      }
      seenCursors.add(page.nextCursor)
      cursor = page.nextCursor
    }
  }

  /**
   * The rows of one listing written at or after `since` (server clock, ms), or
   * `null` when this server cannot answer that and the caller has to read the
   * whole listing.
   */
  async listUpdatedSince<R extends CollabRowResource>(
    orgId: string,
    resource: R,
    since: number
  ): Promise<CollabRowOf[R][] | null> {
    return this.listAll<CollabRowOf[R]>(orgId, resource, {
      updatedSince: String(Math.max(0, Math.floor(since))),
    })
  }

  async listIssues(
    orgId: string,
    query: { workspaceId?: string; issueProjectId?: string; assigneeId?: string } = {}
  ): Promise<CollabIssue[]> {
    return (await this.listAll<CollabIssue>(orgId, "issues", query)) ?? []
  }

  /**
   * What this person holds in `orgId`.
   *
   * Not scoped to a workspace, and it must not be: asking which workspaces you
   * belong to cannot require belonging to one.
   */
  async myMemberships(orgId: string): Promise<CollabMemberships> {
    return this.json<CollabMemberships>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/memberships/me`
    )
  }

  /** Workspaces this person can see in `orgId`, narrowed by the server. */
  async listWorkspaces(
    orgId: string,
    options?: { includeTeamFiles?: boolean; signal?: AbortSignal }
  ): Promise<CollabWorkspace[]> {
    const query = options?.includeTeamFiles ? "?include=teamFiles" : ""
    return this.json<CollabWorkspace[]>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/workspaces${query}`,
      options?.signal ? { signal: options.signal } : {}
    )
  }

  /**
   * Create a shared workspace. Restricted to org owners and admins. `id`
   * names the local workspace it stands for; without one the server mints it.
   * A taken id is refused with reason `workspace_exists`.
   */
  async createSharedWorkspace(
    orgId: string,
    input: { id: string; name: string; reason?: string }
  ): Promise<CollabWorkspace> {
    return this.json<CollabWorkspace>(orgId, `/v1/orgs/${encodeURIComponent(orgId)}/workspaces`, {
      method: "POST",
      body: JSON.stringify(input),
    })
  }

  /**
   * Rename, archive, restore, or retire a shared workspace. The org's
   * owners and admins only. Refusals carry a reason: `workspace_archived` /
   * `workspace_retired` (a rename needs an active workspace) and
   * `invalid_transition` (a retired workspace is restored before archiving;
   * one that was archived when it was retired can go back to `archived`).
   * `expectedUpdatedAt` is the `updatedAt` of the row the change was decided
   * on. Another value there by now is a {@link CollabConflictError} with the
   * current row.
   */
  async changeSharedWorkspace(
    orgId: string,
    workspaceId: string,
    input: {
      name?: string
      state?: CollabWorkspaceState
      expectedUpdatedAt: number
      reason: string
    }
  ): Promise<CollabWorkspace> {
    return this.json<CollabWorkspace>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/workspaces/${encodeURIComponent(workspaceId)}`,
      { method: "PATCH", body: JSON.stringify(input) }
    )
  }

  async listWorkspaceRosters(
    orgId: string,
    ids: readonly string[]
  ): Promise<Record<string, CollabWorkspaceMember[]>> {
    return this.json(orgId, `/v1/orgs/${encodeURIComponent(orgId)}/workspace-rosters`, {
      method: "POST",
      body: JSON.stringify(ids),
    })
  }

  /** Everyone in one workspace. Requires read access to it, not just its id. */
  async listWorkspaceMembers(orgId: string, workspaceId: string): Promise<CollabWorkspaceMember[]> {
    return this.json<CollabWorkspaceMember[]>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/workspaces/${encodeURIComponent(workspaceId)}/members`
    )
  }

  // ── Membership administration ──────────────────────────────────────────
  //
  // Every one of these mutates rows the local projection mirrors. The caller
  // (`lib/collab/membership-admin.ts`) follows each with a refresh, and
  // nothing here writes locally.

  /** Mint a one-time invitation. The token in the answer is shown once. */
  async createInvitation(
    orgId: string,
    input: CreateCollabInvitationInput
  ): Promise<IssuedCollabInvitation> {
    return this.json<IssuedCollabInvitation>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/invitations`,
      { method: "POST", body: JSON.stringify(input) }
    )
  }

  /**
   * One page of the org's invitations, newest first. Owners and admins see all
   * of them, anybody else the ones they minted. The server narrows and filters,
   * not the client; page on with `before` set to the last row.
   */
  async listInvitations(
    orgId: string,
    query: CollabInvitationQuery = {}
  ): Promise<CollabInvitation[]> {
    const params = new URLSearchParams()
    if (query.workspaceId) params.set("workspaceId", query.workspaceId)
    if (query.state) params.set("state", query.state)
    if (query.createdBy) params.set("createdBy", query.createdBy)
    if (query.before) {
      params.set("beforeCreatedAt", String(query.before.createdAt))
      params.set("beforeId", query.before.id)
    }
    if (query.limit !== undefined) {
      params.set("limit", String(Math.max(1, Math.min(query.limit, 200))))
    }
    const suffix = params.toString() ? `?${params.toString()}` : ""
    return this.json<CollabInvitation[]>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/invitations${suffix}`,
      query.signal ? { signal: query.signal } : {}
    )
  }

  async revokeInvitation(
    orgId: string,
    invitationId: string,
    reason?: string
  ): Promise<CollabInvitation> {
    return this.json<CollabInvitation>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/invitations/${encodeURIComponent(invitationId)}`,
      { method: "DELETE", headers: reasonHeaders(reason) }
    )
  }

  /**
   * List all members and guests in the organization with their seats and how
   * many conversations each owns. Owners and admins only, with an org-wide
   * grant; anybody else is refused 403.
   */
  async listOrgRoster(
    orgId: string,
    options: { signal?: AbortSignal; after?: string; q?: string; pausedOnly?: boolean } = {}
  ): Promise<CollabOrgRoster> {
    const query = new URLSearchParams()
    if (options.after) query.set("after", options.after)
    if (options.q) query.set("q", options.q)
    if (options.pausedOnly) query.set("pausedOnly", "true")
    const page = await this.json<CollabOrgRoster>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/members${query.size ? `?${query}` : ""}`,
      options.signal ? { signal: options.signal } : {}
    )
    // Pre-pagination servers ignore the exclusive cursor and repeat page one.
    if (options.after && page.people.some((person) => person.userId === options.after)) {
      throw new Error("The organization roster cursor did not advance.")
    }
    return page
  }

  async setOrgMemberPaused(
    orgId: string,
    userId: string,
    input: { paused: boolean; reason: string }
  ): Promise<void> {
    await this.json<unknown>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/members/${encodeURIComponent(userId)}/pause`,
      { method: "PUT", body: JSON.stringify(input) }
    )
  }

  /** Change somebody's org role. Owners and admins only, decided by the server. */
  async setOrgMemberRole(
    orgId: string,
    userId: string,
    input: SetCollabOrgMemberRoleInput
  ): Promise<void> {
    await this.json<unknown>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/members/${encodeURIComponent(userId)}`,
      { method: "PATCH", body: JSON.stringify(input) }
    )
  }

  /**
   * Hand the org to another member in one server transaction: they become an
   * owner and the caller (an owner) drops to `previousOwnerRole`. The caller
   * keeps their seat; the org is never left without an owner in between.
   */
  async transferOrgOwnership(orgId: string, input: TransferCollabOrgOwnershipInput): Promise<void> {
    await this.json<unknown>(orgId, `/v1/orgs/${encodeURIComponent(orgId)}/ownership-transfer`, {
      method: "POST",
      body: JSON.stringify(input),
    })
  }

  /**
   * Remove all access the user holds in the org: membership, workspace
   * seats, and the invitations they minted. One server transaction.
   */
  async offboardOrgMember(orgId: string, userId: string, reason?: string): Promise<void> {
    await this.json<unknown>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/members/${encodeURIComponent(userId)}`,
      { method: "DELETE", headers: reasonHeaders(reason) }
    )
  }

  /**
   * Seat several org members who hold no seat here. A seat somebody does hold
   * is reported, never changed, and one refusal costs nobody else theirs.
   */
  async assignWorkspaceMembers(
    orgId: string,
    workspaceId: string,
    input: AssignCollabWorkspaceMembersInput
  ): Promise<CollabMemberAssignment[]> {
    const answer = await this.json<{ results: CollabMemberAssignment[] }>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/workspaces/${encodeURIComponent(workspaceId)}/members/batch`,
      { method: "POST", body: JSON.stringify(input) }
    )
    return answer.results
  }

  /**
   * The workspaces matching people are seated in. Paused people and seats that
   * have ended are left out. Owners and admins only; name a person or a role.
   */
  async listWorkspaceHolders(
    orgId: string,
    query: { q?: string; role?: WorkspaceRole; signal?: AbortSignal }
  ): Promise<CollabWorkspaceHolders[]> {
    const params = new URLSearchParams()
    if (query.q) params.set("q", query.q)
    if (query.role) params.set("role", query.role)
    const answer = await this.json<{ workspaces: CollabWorkspaceHolders[] }>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/workspace-seats?${params}`,
      query.signal ? { signal: query.signal } : {}
    )
    return answer.workspaces.map((row) => ({ ...row, total: row.total ?? row.holders.length }))
  }

  /** What somebody may do in a workspace, and what stands in the way. Owners and admins only. */
  async explainAccess(
    orgId: string,
    query: { userId: string; workspaceId: string; signal?: AbortSignal }
  ): Promise<CollabAccessExplanation> {
    const params = new URLSearchParams({ userId: query.userId, workspaceId: query.workspaceId })
    return this.json(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/access-explanations?${params}`,
      query.signal ? { signal: query.signal } : {}
    )
  }

  /**
   * Ask for a seat. Refused with `access_already_held`, `access_request_exists`
   * or `workspace_retired`; a workspace this org does not have is 404.
   */
  async requestWorkspaceAccess(
    orgId: string,
    workspaceId: string,
    input: { role: "viewer" | "member"; note?: string }
  ): Promise<CollabAccessRequest> {
    return this.json(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/workspaces/${encodeURIComponent(workspaceId)}/access-requests`,
      { method: "POST", body: JSON.stringify(input) }
    )
  }

  /**
   * The caller's own requests (`mine`), or the ones they may decide: an org
   * manager's whole organization, a maintainer's workspaces. Newest first.
   */
  async listAccessRequests(
    orgId: string,
    query: {
      mine?: boolean
      workspaceId?: string
      status?: CollabAccessRequestStatus
    } & CollabPageQuery = {}
  ): Promise<CollabAccessRequestPage> {
    const params = new URLSearchParams()
    if (query.mine) params.set("mine", "true")
    if (query.workspaceId) params.set("workspaceId", query.workspaceId)
    if (query.status) params.set("status", query.status)
    if (query.cursor) params.set("cursor", query.cursor)
    const answer = await this.json<CollabAccessRequestPage>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/access-requests${params.size ? `?${params}` : ""}`,
      query.signal ? { signal: query.signal } : {}
    )
    // Here and below: an older server answers with one page and counts nothing.
    return { ...answer, total: answer.total ?? answer.requests.length }
  }

  /** Approve (seating them at once) or deny. The requester is told. */
  async reviewAccessRequest(
    orgId: string,
    requestId: string,
    input: ReviewCollabAccessRequestInput
  ): Promise<CollabAccessRequest> {
    return this.json(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/access-requests/${encodeURIComponent(requestId)}/review`,
      { method: "POST", body: JSON.stringify(input) }
    )
  }

  /** Take one's own pending request back. */
  async withdrawAccessRequest(orgId: string, requestId: string): Promise<CollabAccessRequest> {
    return this.json(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/access-requests/${encodeURIComponent(requestId)}/withdraw`,
      { method: "POST" }
    )
  }

  /** Access without an end that the caller answers for and nobody decided about for a while. */
  async listAccessReviews(
    orgId: string,
    query: { workspaceId?: string } & CollabPageQuery = {}
  ): Promise<CollabAccessReviews> {
    const params = new URLSearchParams()
    if (query.workspaceId) params.set("workspaceId", query.workspaceId)
    if (query.cursor) params.set("cursor", query.cursor)
    const answer = await this.json<CollabAccessReviews>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/access-reviews${params.size ? `?${params}` : ""}`,
      query.signal ? { signal: query.signal } : {}
    )
    return {
      ...answer,
      total: answer.total ?? answer.items.length,
      elsewhere: answer.elsewhere ?? [],
    }
  }

  /**
   * Keep one access as it stands. `role` is the one the person was looking at:
   * the server answers 409 `review_subject_changed` when it is another by now,
   * or the seat has an end.
   */
  async confirmAccessReview(
    orgId: string,
    input: { workspaceId?: string; userId: string; role: string; reason: string }
  ): Promise<void> {
    await this.json<unknown>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/access-reviews/confirm`,
      { method: "POST", body: JSON.stringify(input) }
    )
  }

  /** Choose how often access is reviewed; `null` switches the review off. */
  async setAccessReviewPolicy(
    orgId: string,
    input: { periodDays: AccessReviewPeriod | null; reason: string }
  ): Promise<void> {
    await this.json<unknown>(orgId, `/v1/orgs/${encodeURIComponent(orgId)}/access-review-policy`, {
      method: "PUT",
      body: JSON.stringify(input),
    })
  }

  /** Owners and admins only: what pausing or removing this member ends. */
  async getMemberResources(
    orgId: string,
    userId: string,
    options: { signal?: AbortSignal } = {}
  ): Promise<CollabMemberResources> {
    const answer = await this.json<CollabMemberResources>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/members/${encodeURIComponent(userId)}/resources`,
      options
    )
    const active = answer.services.filter((service) => service.state === "active").length
    return {
      ...answer,
      activeServicesTotal: answer.activeServicesTotal ?? active,
      pausedServicesTotal: answer.pausedServicesTotal ?? answer.services.length - active,
    }
  }

  /** Owners and admins only: what members left behind. */
  async listDepartures(orgId: string, page: CollabPageQuery = {}): Promise<CollabDepartures> {
    const answer = await this.page<CollabDepartures>(orgId, "departures", page)
    return {
      ...answer,
      sealedStorageTotal: answer.sealedStorageTotal ?? answer.sealedStorage.length,
      pausedServicesTotal: answer.pausedServicesTotal ?? answer.pausedServices.length,
    }
  }

  /** Whom {@link handOverTeamService} would accept for this service. */
  async listTeamServiceCandidates(
    orgId: string,
    serviceId: string,
    page: CollabPageQuery = {}
  ): Promise<CollabServiceCandidates> {
    return this.page(orgId, `team-services/${encodeURIComponent(serviceId)}/candidates`, page)
  }

  private page<T extends CollabPage>(
    orgId: string,
    path: string,
    { cursor, signal }: CollabPageQuery
  ): Promise<T> {
    const query = cursor ? `?${new URLSearchParams({ cursor })}` : ""
    return this.json(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/${path}${query}`,
      signal ? { signal } : {}
    )
  }

  /**
   * Give a service whose person left to somebody else, and start it again.
   * 409 `service_changed` when it moved since `revision` was read.
   */
  async handOverTeamService(
    orgId: string,
    serviceId: string,
    input: { responsibleUserId: string; revision: number; reason: string }
  ): Promise<void> {
    await this.json<unknown>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/team-services/${encodeURIComponent(serviceId)}/handover`,
      { method: "POST", body: JSON.stringify(input) }
    )
  }

  /** Owners and admins only. */
  async getExecutionCapacity(
    orgId: string,
    page: CollabPageQuery = {}
  ): Promise<CollabExecutionCapacity> {
    return this.page(orgId, "execution-capacity", page)
  }

  private runGrant<T>(
    orgId: string,
    body: object,
    { workspaceId, signal }: { workspaceId?: string; signal?: AbortSignal } = {}
  ): Promise<T> {
    const query = workspaceId ? `?${new URLSearchParams({ workspaceId })}` : ""
    return this.json<T>(orgId, `/v1/orgs/${encodeURIComponent(orgId)}/run-grants${query}`, {
      method: "POST",
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    })
  }

  async listRunGrants(
    orgId: string,
    options: { workspaceId?: string; signal?: AbortSignal } = {}
  ): Promise<CollabRunGrants> {
    return this.runGrant(orgId, { operation: "list" }, options)
  }

  /** Offer somebody access to one of the caller's own active runs. */
  async offerRunGrant(orgId: string, input: OfferRunGrantInput): Promise<void> {
    await this.runGrant<unknown>(orgId, { operation: "issue", ...input })
  }

  /** Accept an offer for one device; again for another moves it there. */
  async confirmRunGrant(orgId: string, grantId: string, deviceId: string): Promise<void> {
    await this.runGrant<unknown>(orgId, { operation: "confirm", grantId, deviceId })
  }

  /** Withdraw an offer, turn one down, or end access. Either side may. */
  async endRunGrant(orgId: string, grantId: string): Promise<void> {
    await this.runGrant<unknown>(orgId, { operation: "revoke", grantId })
  }

  /**
   * Change the role of a seat somebody holds now. Never grants one: a seat
   * removed or expired since the roster was read is answered with 409
   * `seat_changed`.
   */
  async changeWorkspaceMemberRole(
    orgId: string,
    workspaceId: string,
    userId: string,
    input: SetCollabWorkspaceMemberInput
  ): Promise<void> {
    await this.json<unknown>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(userId)}`,
      { method: "PATCH", body: JSON.stringify(input) }
    )
  }

  /**
   * Set, renew, or clear (`expiresAt: null`) a seat's expiration timestamp.
   * Judged like any change to that seat; the server removes it once its end
   * has passed. `expectedExpiresAt` is the end the person was looking at: when
   * the seat has another one by now the server changes nothing and answers 409
   * `seat_expiry_changed`.
   */
  async setWorkspaceSeatExpiry(
    orgId: string,
    workspaceId: string,
    userId: string,
    input: { expiresAt: number | null; expectedExpiresAt: number | null; reason: string }
  ): Promise<void> {
    await this.json<unknown>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(userId)}/expiry`,
      { method: "PUT", body: JSON.stringify(input) }
    )
  }

  async removeWorkspaceMember(
    orgId: string,
    workspaceId: string,
    userId: string,
    reason?: string
  ): Promise<void> {
    await this.json<unknown>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(userId)}`,
      { method: "DELETE", headers: reasonHeaders(reason) }
    )
  }

  /**
   * Leave the caller's own seat in a workspace. Needs no management
   * right. Holding the last maintainer seat, the caller names a successor: a
   * seated org member who becomes maintainer in the same server write. The
   * server answers 409 with `reason` `last_maintainer` or
   * `successor_ineligible` when the rule refuses. Coming back takes a fresh
   * invitation.
   */
  async leaveWorkspace(
    orgId: string,
    workspaceId: string,
    options: { successorUserId?: string; reason?: string } = {}
  ): Promise<void> {
    const query = options.successorUserId
      ? `?successorUserId=${encodeURIComponent(options.successorUserId)}`
      : ""
    await this.json<unknown>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/workspaces/${encodeURIComponent(workspaceId)}/members/me${query}`,
      { method: "DELETE", headers: reasonHeaders(options.reason) }
    )
  }

  /**
   * Authorization audit events, newest first. Org management can read all org
   * events; a workspace Maintainer can pass `workspaceId` to inspect that
   * workspace's Team Files activity trail.
   */
  async listAuthorizationAudit(
    orgId: string,
    limit = 100,
    options: CollabAuditFilter & { before?: CollabPageCursor; signal?: AbortSignal } = {}
  ): Promise<CollabMembershipAuditEvent[]> {
    const params = auditSearch(options)
    params.set("limit", String(Math.max(1, Math.min(limit, 500))))
    if (options.before) {
      params.set("beforeCreatedAt", String(options.before.createdAt))
      params.set("beforeId", options.before.id)
    }
    return this.json<CollabMembershipAuditEvent[]>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/audit-events?${params.toString()}`,
      options.signal ? { signal: options.signal } : {}
    )
  }

  /**
   * Download the events a filter selects (org owners and admins). The server
   * records the export itself in the audit before it sends a row, so a failed
   * record means no file.
   */
  async exportAuthorizationAudit(
    orgId: string,
    format: "csv" | "json",
    filter: CollabAuditFilter = {}
  ): Promise<CollabAuditExport> {
    const params = auditSearch(filter)
    params.set("format", format)
    const response = await this.request(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/audit-events/export?${params.toString()}`,
      { cache: "no-store" }
    )
    if (!response.ok) {
      // Same error shape as every JSON call.
      await readJson<never>(response)
    }
    return {
      blob: await response.blob(),
      filename: attachmentName(
        response.headers.get("content-disposition"),
        `cognia-audit-${orgId}.${format}`
      ),
      truncated: response.headers.get("x-cognia-audit-truncated") === "true",
    }
  }

  async listSharedSessions(orgId: string, workspaceId: string): Promise<ListedSharedSession[]> {
    return this.json<ListedSharedSession[]>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/workspaces/${encodeURIComponent(workspaceId)}/chat-sessions`
    )
  }

  async createSharedSession(
    orgId: string,
    workspaceId: string,
    input: { title: string; operationId: string; importing?: boolean }
  ): Promise<SharedSession> {
    return this.json<SharedSession>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/workspaces/${encodeURIComponent(workspaceId)}/chat-sessions`,
      { method: "POST", body: JSON.stringify(input) }
    )
  }

  async getSharedSession(orgId: string, sessionId: string): Promise<SharedSession> {
    return this.json<SharedSession>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}`
    )
  }

  async authorizeSessionExport(orgId: string, sessionId: string): Promise<void> {
    await this.json<void>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}/export-authorization`,
      { cache: "no-store" }
    )
  }

  /**
   * May the caller share this shared conversation's files this way (ADR-0222)?
   * The server checks `files.share` and the org's file-sharing policy; a
   * refusal throws a {@link CollabError}. Resolves to the policy revision the
   * answer was decided under, so a cached policy older than it can be
   * refetched.
   *
   * A server that predates the live scopes rejects them as unknown (422). It
   * is then asked the one question it knows, public snapshots: it still checks
   * the role, and refuses more than the policy meant, never less.
   */
  async authorizeSessionFileShare(
    orgId: string,
    sessionId: string,
    use: SessionFileShareUse = "snapshot"
  ): Promise<{ policyRevision: number }> {
    const ask = (scope: string) =>
      this.request(
        orgId,
        `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}/export-authorization?scope=${scope}`,
        { cache: "no-store" }
      )
    const scope = SESSION_FILE_SHARE_SCOPES[use]
    let response = await ask(scope)
    if (response.status === 422 && use !== "snapshot") {
      response = await ask(SESSION_FILE_SHARE_SCOPES.snapshot)
    }
    await readJson<void>(response)
    const revision = Number(response.headers.get("x-cognia-file-policy-revision"))
    return { policyRevision: Number.isSafeInteger(revision) && revision >= 0 ? revision : 0 }
  }

  /** The org's file-sharing policy; the defaults at revision 0 until one is saved. */
  async getFileSharingPolicy(orgId: string): Promise<CollabFileSharingPolicy> {
    return this.json<CollabFileSharingPolicy>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/file-sharing-policy`,
      { cache: "no-store" }
    )
  }

  /**
   * Save the org's file-sharing policy (owners and admins). `baseRevision` is
   * the revision the edit started from; a save that raced another throws
   * {@link CollabConflictError} carrying the current policy.
   */
  async putFileSharingPolicy(
    orgId: string,
    input: CollabFileSharingSettings & { baseRevision: number }
  ): Promise<CollabFileSharingPolicy> {
    return this.json<CollabFileSharingPolicy>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/file-sharing-policy`,
      { method: "PUT", body: JSON.stringify(input) }
    )
  }

  async updateSharedSession(
    orgId: string,
    sessionId: string,
    input: {
      title?: string
      status?: SharedSession["status"]
      /** Owner/maintainer only (ADR-0241). */
      toolDetail?: SharedToolDetail
      operationId: string
      baseRevision: number
    }
  ): Promise<SharedSession> {
    return this.json<SharedSession>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}`,
      { method: "PATCH", body: JSON.stringify(input) }
    )
  }

  /**
   * Change a shared room's reply mode or instructions (ADR-0177).
   * Owners and maintainers only; travels on its own, apart from
   * {@link updateSharedSession}, because it bumps `roomSettingsRevision` and
   * never the policy revision.
   */
  async updateSharedRoomSettings(
    orgId: string,
    sessionId: string,
    input: {
      replyMode?: RoomReplyMode
      roomInstructions?: string
      operationId: string
      baseRevision: number
    }
  ): Promise<SharedSession> {
    return this.json<SharedSession>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}`,
      { method: "PATCH", body: JSON.stringify(input) }
    )
  }

  async deleteSharedSession(
    orgId: string,
    sessionId: string,
    input: { operationId: string; baseRevision: number }
  ): Promise<void> {
    const query = new URLSearchParams({
      operationId: input.operationId,
      baseRevision: String(input.baseRevision),
    })
    await this.json<void>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}?${query}`,
      { method: "DELETE" }
    )
  }

  async listSessionMembers(orgId: string, sessionId: string): Promise<SessionMembership[]> {
    return this.json<SessionMembership[]>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}/members`
    )
  }

  async putSessionMember(
    orgId: string,
    sessionId: string,
    input: { userId: string; role: SessionRole; approver?: boolean; guest?: boolean }
  ): Promise<SessionMembership> {
    return this.json<SessionMembership>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}/members`,
      { method: "POST", body: JSON.stringify(input) }
    )
  }

  /**
   * Change the named fields of one membership and leave the others alone. A
   * role is changed from the one the person saw: another one on the server is a
   * conflict that answers the membership as it is now.
   */
  async updateSessionMember(
    orgId: string,
    sessionId: string,
    userId: string,
    input: { approver?: boolean; guest?: boolean } & (
      { role: SessionRole; expectedRole: SessionRole } | { role?: undefined }
    )
  ): Promise<SessionMembership> {
    return this.json<SessionMembership>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}/members/${encodeURIComponent(userId)}`,
      { method: "PATCH", body: JSON.stringify(input) }
    )
  }

  async removeSessionMember(orgId: string, sessionId: string, userId: string): Promise<void> {
    await this.json<unknown>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}/members/${encodeURIComponent(userId)}`,
      { method: "DELETE" }
    )
  }

  async listSessionInvites(orgId: string, sessionId: string): Promise<SessionInvite[]> {
    return this.json<SessionInvite[]>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}/invites`
    )
  }

  async createSessionInvite(
    orgId: string,
    sessionId: string,
    input: {
      targetUserId?: string
      role: Exclude<SessionRole, "owner">
      approver?: boolean
      guest?: boolean
      expiresAt: number
    }
  ): Promise<{ invite: SessionInvite; token: string }> {
    return this.json<{ invite: SessionInvite; token: string }>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}/invites`,
      { method: "POST", body: JSON.stringify(input) }
    )
  }

  async acceptSessionInvite(
    orgId: string,
    token: string
  ): Promise<{ invite: SessionInvite; membership: SessionMembership }> {
    return this.json<{ invite: SessionInvite; membership: SessionMembership }>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-invites/accept`,
      { method: "POST", body: JSON.stringify({ token }) }
    )
  }

  /**
   * Accept an invite addressed to the signed-in user by id, with no token —
   * the path a `chat.invited` notification takes (ADR-0207). The server only
   * honours it for the invite's `targetUserId`; anybody else gets the same
   * refusal as a used invite.
   */
  async acceptTargetedSessionInvite(
    orgId: string,
    inviteId: string
  ): Promise<{ invite: SessionInvite; membership: SessionMembership }> {
    return this.json<{ invite: SessionInvite; membership: SessionMembership }>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-invites/${encodeURIComponent(inviteId)}/accept`,
      { method: "POST", body: "{}" }
    )
  }

  async revokeSessionInvite(
    orgId: string,
    sessionId: string,
    inviteId: string
  ): Promise<SessionInvite> {
    return this.json<SessionInvite>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}/invites/${encodeURIComponent(inviteId)}`,
      { method: "DELETE" }
    )
  }

  async listSessionEvents(
    orgId: string,
    sessionId: string,
    afterSequence = 0
  ): Promise<SessionEvent[]> {
    return this.json<SessionEvent[]>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}/events?afterSequence=${afterSequence}`
    )
  }

  async appendSessionEvent(
    orgId: string,
    sessionId: string,
    input: {
      id?: string
      kind: "message.created" | "message.corrected" | "message.redacted" | "run.steered"
      payload: Record<string, unknown>
      operationId: string
      actorLabel?: string
    }
  ): Promise<SessionEvent> {
    return this.json<SessionEvent>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}/events`,
      { method: "POST", body: JSON.stringify(input) }
    )
  }

  /**
   * Store up to {@link SESSION_IMPORT_BATCH_LIMIT} messages of an unfinished
   * import at once, all or none, in the order given. An `operationId` already
   * stored answers its event again.
   */
  async importSessionEvents(
    orgId: string,
    sessionId: string,
    events: readonly SessionImportEvent[]
  ): Promise<SessionEvent[]> {
    return this.json<SessionEvent[]>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}/import`,
      { method: "POST", body: JSON.stringify({ events }) }
    )
  }

  /**
   * Open the realtime channel for one shared session.
   *
   * The one-time ticket rides as a subprotocol rather than a query parameter,
   * so it never lands in a URL that a proxy or a server log would keep. That is
   * also why this goes through the shell transport instead of `new WebSocket`:
   * a bare socket in the renderer misses the desktop proxy settings entirely,
   * and the transport carries the subprotocol on both shells.
   *
   * Handlers are passed in rather than attached to the returned socket because
   * the native path subscribes before the handshake, so a server that speaks
   * first cannot outrun the listener.
   */
  async openSessionStream(
    orgId: string,
    sessionId: string,
    handlers: PlatformWebSocketHandlers = {},
    options: { live?: boolean } = {}
  ): Promise<PlatformWebSocket> {
    const { ticket } = await this.json<{ ticket: string; expiresAt: number }>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}/stream-tickets`,
      { method: "POST", body: "{}" }
    )
    const url = new URL(
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}/stream`,
      this.baseUrl
    )
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
    return this.openWebSocket(url.toString(), {
      ...handlers,
      // A server that speaks v2 (ADR-0241) picks it and adds live frames; an
      // older one picks v1, so offering both never breaks the stream.
      protocols: options.live
        ? [SHARED_CHAT_STREAM_V2, SHARED_CHAT_STREAM_V1, ticket]
        : [SHARED_CHAT_STREAM_V1, ticket],
    })
  }

  /**
   * Open the organisation's change feed (ADR-0206).
   *
   * Frames are invalidations only; the caller refreshes its mirrors through
   * the normal pull path. A fresh ticket is minted per call so this doubles as
   * a reconnect factory, and it goes through the shell transport for the same
   * proxy and subprotocol reasons as the chat and Canvas streams.
   */
  async openWorkspaceFeed(
    orgId: string,
    handlers: PlatformWebSocketHandlers = {}
  ): Promise<PlatformWebSocket> {
    const { ticket } = await this.json<{ ticket: string; expiresAt: number }>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/feed/tickets`,
      { method: "POST", body: "{}" }
    )
    const url = new URL(`/v1/orgs/${encodeURIComponent(orgId)}/feed`, this.baseUrl)
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
    return this.openWebSocket(url.toString(), {
      ...handlers,
      protocols: [FEED_SUBPROTOCOL, ticket],
    })
  }

  // ── Notifications (ADR-0207) ────────────────────────────────────────────

  /** Applying a plan requires the exact, current preview. */
  async reviewDirectory(orgId: string, plan?: string): Promise<DirectoryReview> {
    return this.json<DirectoryReview>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/directory/reconciliation`,
      plan === undefined ? { method: "GET" } : { method: "POST", body: JSON.stringify({ plan }) }
    )
  }

  /** Personal reminder window shared by this person's devices in this organization. */
  async seatReminderDays(orgId: string, days?: number): Promise<number> {
    const result = await this.json<{ days: number }>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/notifications/seat-reminders`,
      days === undefined ? { method: "GET" } : { method: "PUT", body: JSON.stringify({ days }) }
    )
    return result.days
  }

  /**
   * The signed-in person's notification rows after `afterSeq`, and the rows
   * read after the read cursor. Scoped to the caller by the server; it never
   * lists anyone else's.
   */
  async listNotifications(
    orgId: string,
    query: ListCollabNotificationsQuery
  ): Promise<CollabNotificationPage> {
    const search = new URLSearchParams({
      afterSeq: String(query.afterSeq),
      readAt: String(query.readAt),
      readSeq: String(query.readSeq),
    })
    if (query.limit !== undefined) search.set("limit", String(query.limit))
    return this.json<CollabNotificationPage>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/notifications?${search.toString()}`
    )
  }

  /**
   * Mark rows read, by id (1..500) or up to a seq. Idempotent; the server then
   * tells the reader's other devices over the feed.
   */
  async markNotificationsRead(
    orgId: string,
    input: MarkCollabNotificationsReadInput
  ): Promise<{ marked: number }> {
    const body = "ids" in input ? { ids: input.ids } : { upToSeq: input.upToSeq }
    return this.json<{ marked: number }>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/notifications/read`,
      { method: "POST", body: JSON.stringify(body) }
    )
  }

  // ── Canvas documents ────────────────────────────────────────────────────
  //
  // Every one of these goes through `json`, so they share the grant cache, the
  // one-retry-on-401 path and the proxy-aware transport with the rest of the
  // plane. A second HTTP client for Canvas would have been a second place for
  // grant refresh to be subtly wrong.

  async listCanvasDocuments(orgId: string, workspaceId: string): Promise<CollabCanvasDocument[]> {
    return this.json<CollabCanvasDocument[]>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/workspaces/${encodeURIComponent(workspaceId)}/canvas-documents`
    )
  }

  async createCanvasDocument(
    orgId: string,
    workspaceId: string,
    input: { id: string; title: string; language: string; operationId: string }
  ): Promise<CollabCanvasDocument> {
    return this.json<CollabCanvasDocument>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/workspaces/${encodeURIComponent(workspaceId)}/canvas-documents`,
      { method: "POST", body: JSON.stringify(input) }
    )
  }

  async getCanvasDocument(orgId: string, documentId: string): Promise<CollabCanvasDocument> {
    return this.json<CollabCanvasDocument>(orgId, canvasPath(orgId, documentId))
  }

  async renameCanvasDocument(
    orgId: string,
    documentId: string,
    input: {
      title?: string
      language?: string
      baseRevision: number
      operationId: string
    }
  ): Promise<CollabCanvasDocument> {
    return this.json<CollabCanvasDocument>(orgId, canvasPath(orgId, documentId), {
      method: "PATCH",
      body: JSON.stringify(input),
    })
  }

  async deleteCanvasDocument(orgId: string, documentId: string): Promise<void> {
    await this.json<null>(orgId, canvasPath(orgId, documentId), { method: "DELETE" })
  }

  /**
   * Pull everything after `since`.
   *
   * A caller behind the server's snapshot is sent that snapshot as well, since
   * the updates it replaced no longer exist to be replayed.
   */
  async pullCanvasUpdates(
    orgId: string,
    documentId: string,
    since = 0
  ): Promise<CollabCanvasCatchUp> {
    return this.json<CollabCanvasCatchUp>(
      orgId,
      `${canvasPath(orgId, documentId)}/updates${searchSuffix({ since: String(Math.max(0, since)) })}`
    )
  }

  /**
   * Post one Yjs update.
   *
   * `operationId` is what makes an interrupted offline drain safe to repeat:
   * the server returns the update already stored under that id rather than
   * recording the edit twice.
   */
  async pushCanvasUpdate(
    orgId: string,
    documentId: string,
    input: { update: string; operationId: string }
  ): Promise<CollabCanvasUpdate> {
    return this.json<CollabCanvasUpdate>(orgId, `${canvasPath(orgId, documentId)}/updates`, {
      method: "POST",
      body: JSON.stringify(input),
    })
  }

  /** Replace the baseline and retire the updates it covers. Maintainers only. */
  async pushCanvasSnapshot(
    orgId: string,
    documentId: string,
    input: { snapshot: string; coversSequence: number }
  ): Promise<CollabCanvasDocument> {
    return this.json<CollabCanvasDocument>(orgId, `${canvasPath(orgId, documentId)}/snapshots`, {
      method: "POST",
      body: JSON.stringify(input),
    })
  }

  async listCanvasComments(orgId: string, documentId: string): Promise<CollabCanvasComment[]> {
    return this.json<CollabCanvasComment[]>(orgId, `${canvasPath(orgId, documentId)}/comments`)
  }

  async createCanvasComment(
    orgId: string,
    documentId: string,
    input: { id: string; anchor: string; head?: string; body: string; operationId: string }
  ): Promise<CollabCanvasComment> {
    return this.json<CollabCanvasComment>(orgId, `${canvasPath(orgId, documentId)}/comments`, {
      method: "POST",
      body: JSON.stringify(input),
    })
  }

  async updateCanvasComment(
    orgId: string,
    documentId: string,
    commentId: string,
    input: { body?: string; resolved?: boolean }
  ): Promise<CollabCanvasComment> {
    return this.json<CollabCanvasComment>(
      orgId,
      `${canvasPath(orgId, documentId)}/comments/${encodeURIComponent(commentId)}`,
      { method: "PATCH", body: JSON.stringify(input) }
    )
  }

  async deleteCanvasComment(orgId: string, documentId: string, commentId: string): Promise<void> {
    await this.json<null>(
      orgId,
      `${canvasPath(orgId, documentId)}/comments/${encodeURIComponent(commentId)}`,
      { method: "DELETE" }
    )
  }

  async listCanvasVersions(orgId: string, documentId: string): Promise<CollabCanvasVersion[]> {
    return this.json<CollabCanvasVersion[]>(orgId, `${canvasPath(orgId, documentId)}/versions`)
  }

  async createCanvasVersion(
    orgId: string,
    documentId: string,
    input: { id: string; label: string; content: string; operationId: string }
  ): Promise<CollabCanvasVersion> {
    return this.json<CollabCanvasVersion>(orgId, `${canvasPath(orgId, documentId)}/versions`, {
      method: "POST",
      body: JSON.stringify(input),
    })
  }

  /** Who the server currently has a socket open for on this document. */
  async readCanvasPresence(orgId: string, documentId: string): Promise<CollabCanvasPresence[]> {
    return this.json<CollabCanvasPresence[]>(orgId, `${canvasPath(orgId, documentId)}/presence`)
  }

  /**
   * Open the realtime channel for one Canvas document.
   *
   * A fresh ticket is minted per call, which is what makes this safe to use as
   * a reconnect factory: the ticket is single-use and lives 30 seconds, so
   * replaying the first one on every retry would fail every retry.
   *
   * Same reasoning as the shared chat stream for the transport and the
   * subprotocol: a bare `new WebSocket` in the renderer misses the desktop
   * proxy settings, and a ticket in a query parameter lands in logs.
   */
  async openCanvasStream(
    orgId: string,
    documentId: string,
    handlers: PlatformWebSocketHandlers = {}
  ): Promise<PlatformWebSocket> {
    const { ticket } = await this.json<{ ticket: string; expiresAt: number }>(
      orgId,
      `${canvasPath(orgId, documentId)}/stream-tickets`,
      { method: "POST", body: "{}" }
    )
    const url = new URL(`${canvasPath(orgId, documentId)}/stream`, this.baseUrl)
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
    return this.openWebSocket(url.toString(), {
      ...handlers,
      protocols: [CANVAS_SUBPROTOCOL, ticket],
    })
  }

  async acquireSessionRunLease(
    orgId: string,
    sessionId: string,
    input: { runId: string; deviceId: string; operationId: string; token: string }
  ): Promise<{ lease: RunLease; token: string }> {
    return this.json<{ lease: RunLease; token: string }>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}/run-leases`,
      { method: "POST", body: JSON.stringify(input) }
    )
  }

  async claimSessionRunQueue(
    orgId: string,
    sessionId: string,
    input: {
      runId: string
      deviceId: string
      operationId: string
      queueItemId: string
      token: string
      takeover?: boolean
    }
  ): Promise<{ lease: RunLease; item: RunQueueItem; token: string }> {
    return this.json(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}/queue/claim`,
      { method: "POST", body: JSON.stringify(input) }
    )
  }

  async getActiveSessionRunLease(orgId: string, sessionId: string): Promise<RunLease | null> {
    return this.json<RunLease | null>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}/run-leases`
    )
  }

  async heartbeatSessionRunLease(
    orgId: string,
    sessionId: string,
    leaseId: string,
    input: { deviceId: string; token: string }
  ): Promise<RunLease> {
    return this.json<RunLease>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}/run-leases/${encodeURIComponent(leaseId)}/heartbeat`,
      { method: "POST", body: JSON.stringify(input) }
    )
  }

  async releaseSessionRunLease(
    orgId: string,
    sessionId: string,
    leaseId: string,
    input: { deviceId: string; token: string },
    status: "released" | "failed" = "released"
  ): Promise<RunLease> {
    return this.json<RunLease>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}/run-leases/${encodeURIComponent(leaseId)}?status=${status}`,
      { method: "DELETE", body: JSON.stringify(input) }
    )
  }

  async listSessionRunQueue(orgId: string, sessionId: string): Promise<RunQueueItem[]> {
    return this.json<RunQueueItem[]>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}/queue`
    )
  }

  async listSessionAuthorizationAudit(
    orgId: string,
    sessionId: string,
    limit = 200
  ): Promise<AuthorizationAuditEvent[]> {
    return this.json<AuthorizationAuditEvent[]>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}/audit?limit=${Math.max(1, Math.min(limit, 500))}`
    )
  }

  async createSessionBreakGlassGrant(
    orgId: string,
    sessionId: string,
    input: { reason: string; durationMs: number; operationId: string }
  ): Promise<BreakGlassGrant> {
    return this.json<BreakGlassGrant>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}/break-glass`,
      { method: "POST", body: JSON.stringify(input) }
    )
  }

  /**
   * The conversation's emergency grants, newest first (org owners and admins
   * who may open break-glass there), so an open one can be found and ended.
   */
  async listSessionBreakGlassGrants(orgId: string, sessionId: string): Promise<BreakGlassGrant[]> {
    return this.json<BreakGlassGrant[]>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}/break-glass`
    )
  }

  /**
   * End an emergency grant before it expires. Idempotent: a grant already
   * ended or expired comes back unchanged. The next raw read is refused.
   */
  async revokeSessionBreakGlassGrant(
    orgId: string,
    sessionId: string,
    grantId: string,
    reason?: string
  ): Promise<BreakGlassGrant> {
    return this.json<BreakGlassGrant>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}/break-glass/${encodeURIComponent(grantId)}/revoke`,
      { method: "POST", body: JSON.stringify(reason ? { reason } : {}) }
    )
  }

  /** Org owners and admins: the conversations no member owns. */
  async listOwnerlessSessions(
    orgId: string,
    workspaceId?: string
  ): Promise<CollabOwnerlessSession[]> {
    const query = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : ""
    return this.json<CollabOwnerlessSession[]>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/ownerless-chat-sessions${query}`
    )
  }

  /**
   * Make the caller the owner of a conversation nobody owns. Audited with the
   * reason; refused with 409 once a member owns it again.
   */
  async reclaimSessionOwnership(
    orgId: string,
    sessionId: string,
    reason: string
  ): Promise<SessionMembership> {
    return this.json<SessionMembership>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}/ownership/reclaim`,
      { method: "POST", body: JSON.stringify({ reason }) }
    )
  }

  async listSessionBreakGlassEvents(
    orgId: string,
    sessionId: string,
    grantId: string,
    afterSequence = 0,
    limit = 200
  ): Promise<SessionEvent[]> {
    return this.json<SessionEvent[]>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}/break-glass/${encodeURIComponent(grantId)}/events?afterSequence=${afterSequence}&limit=${Math.max(1, Math.min(limit, 500))}`
    )
  }

  async enqueueSessionRunInput(
    orgId: string,
    sessionId: string,
    input: { payload: Record<string, unknown>; operationId: string }
  ): Promise<RunQueueItem> {
    return this.json<RunQueueItem>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}/queue`,
      { method: "POST", body: JSON.stringify(input) }
    )
  }

  async cancelSessionRunQueueItem(
    orgId: string,
    sessionId: string,
    itemId: string
  ): Promise<RunQueueItem> {
    return this.json<RunQueueItem>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(itemId)}`,
      { method: "DELETE" }
    )
  }

  async steerSessionRun(
    orgId: string,
    sessionId: string,
    input: { runId: string; payload: Record<string, unknown>; operationId: string }
  ): Promise<SessionEvent> {
    return this.json<SessionEvent>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}/steer`,
      { method: "POST", body: JSON.stringify(input) }
    )
  }

  async appendSessionRunEvent(
    orgId: string,
    sessionId: string,
    runId: string,
    token: string,
    input: {
      kind:
        | "message.created"
        | "message.corrected"
        | "run.started"
        | "run.paused"
        | "run.completed"
        | "run.failed"
      payload: Record<string, unknown>
      operationId: string
      /**
       * The tool-detail revision a `message.*` publication was projected
       * under (ADR-0241); the server refuses an older one.
       */
      toolDetailRevision?: number
    }
  ): Promise<SessionEvent> {
    const response = await this.fetchImpl(
      `${this.baseUrl}/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}/runs/${encodeURIComponent(runId)}/events`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-cognia-collab-protocol": SHARED_CHAT_PROTOCOL_VERSION,
          "x-cognia-run-token": token,
        },
        body: JSON.stringify(input),
      }
    )
    return readJson<SessionEvent>(response)
  }

  /**
   * Upload one live frame of a shared run's reply (ADR-0241). Broadcast to
   * the session's v2 sockets and never stored: the stored corrections stay
   * the record. Answers nothing.
   */
  async postSessionRunLiveFrame(
    orgId: string,
    sessionId: string,
    runId: string,
    token: string,
    input: { frame: TranscriptLiveFrame; toolDetailRevision: number }
  ): Promise<void> {
    const response = await this.fetchImpl(
      `${this.baseUrl}/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}/runs/${encodeURIComponent(runId)}/live`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-cognia-collab-protocol": SHARED_CHAT_PROTOCOL_VERSION,
          "x-cognia-run-token": token,
        },
        body: JSON.stringify(input),
      }
    )
    await readJson<void>(response)
  }

  async listSessionApprovals(orgId: string, sessionId: string): Promise<ApprovalRequest[]> {
    return this.json<ApprovalRequest[]>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}/approvals`
    )
  }

  async createSessionApproval(
    orgId: string,
    sessionId: string,
    input: {
      runId: string
      action: string
      risk: ApprovalRequest["risk"]
      expiresAt: number
      operationId: string
    }
  ): Promise<ApprovalRequest> {
    return this.json<ApprovalRequest>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}/approvals`,
      { method: "POST", body: JSON.stringify(input) }
    )
  }

  async resolveSessionApproval(
    orgId: string,
    sessionId: string,
    approvalId: string,
    input: { status: "approved" | "denied"; baseRevision: number }
  ): Promise<ApprovalRequest> {
    return this.json<ApprovalRequest>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(approvalId)}`,
      { method: "PATCH", body: JSON.stringify(input) }
    )
  }

  async initializeSessionAttachment(
    orgId: string,
    sessionId: string,
    input: { fileName: string; mediaType: string; byteLength: number; sha256: string }
  ): Promise<{ attachment: ChatAttachment; ticket: string; expiresAt: number }> {
    return this.json<{ attachment: ChatAttachment; ticket: string; expiresAt: number }>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}/attachments`,
      { method: "POST", body: JSON.stringify(input) }
    )
  }

  async uploadSessionAttachment(
    orgId: string,
    attachmentId: string,
    ticket: string,
    body: Blob | ArrayBuffer | Uint8Array
  ): Promise<void> {
    const response = await this.fetchImpl(
      `${this.baseUrl}/v1/orgs/${encodeURIComponent(orgId)}/chat-attachment-objects/${encodeURIComponent(attachmentId)}`,
      {
        method: "PUT",
        headers: {
          "x-cognia-attachment-ticket": ticket,
          "x-cognia-collab-protocol": SHARED_CHAT_PROTOCOL_VERSION,
        },
        body: body as BodyInit,
      }
    )
    if (!response.ok) throw await responseError(response)
  }

  async commitSessionAttachment(
    orgId: string,
    sessionId: string,
    attachmentId: string,
    eventId?: string
  ): Promise<ChatAttachment> {
    return this.json<ChatAttachment>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attachmentId)}/commit`,
      { method: "POST", body: JSON.stringify({ eventId }) }
    )
  }

  async createSessionAttachmentDownloadTicket(
    orgId: string,
    sessionId: string,
    attachmentId: string
  ): Promise<{ attachment: ChatAttachment; ticket: string; expiresAt: number }> {
    return this.json<{ attachment: ChatAttachment; ticket: string; expiresAt: number }>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attachmentId)}/download-ticket`,
      { method: "POST", body: "{}" }
    )
  }

  async downloadSessionAttachment(
    orgId: string,
    attachmentId: string,
    ticket: string
  ): Promise<Blob> {
    const response = await this.fetchImpl(
      `${this.baseUrl}/v1/orgs/${encodeURIComponent(orgId)}/chat-attachment-objects/${encodeURIComponent(attachmentId)}`,
      {
        headers: {
          "x-cognia-attachment-ticket": ticket,
          "x-cognia-collab-protocol": SHARED_CHAT_PROTOCOL_VERSION,
        },
      }
    )
    if (!response.ok) throw await responseError(response)
    return response.blob()
  }

  async deleteSessionAttachment(
    orgId: string,
    sessionId: string,
    attachmentId: string
  ): Promise<void> {
    await this.json<unknown>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attachmentId)}`,
      { method: "DELETE" }
    )
  }

  // ── A shared conversation's files (ADR-0222 §6) ────────────────────────

  /**
   * Register this device as the conversation's file host (`files.share`).
   * The token is answered once; the server keeps only its hash. A new
   * registration replaces the previous host and ends its members' shares.
   */
  async registerFileHost(
    orgId: string,
    sessionId: string,
    hostLabel: string
  ): Promise<{ hostToken: string; host: CollabFileHost }> {
    return this.json<{ hostToken: string; host: CollabFileHost }>(
      orgId,
      `${sessionFilesPath(orgId, sessionId)}/file-host`,
      { method: "PUT", body: JSON.stringify({ hostLabel }) }
    )
  }

  /** End the conversation's host registration as a member who may share its files. */
  async unregisterFileHost(orgId: string, sessionId: string): Promise<void> {
    await this.json<void>(orgId, `${sessionFilesPath(orgId, sessionId)}/file-host`, {
      method: "DELETE",
    })
  }

  /** The shares that admit the caller now, with the host's state. */
  async listFileGrants(
    orgId: string,
    sessionId: string
  ): Promise<{ host: CollabFileHost; grants: CollabFileGrant[] }> {
    return this.json<{ host: CollabFileHost; grants: CollabFileGrant[] }>(
      orgId,
      `${sessionFilesPath(orgId, sessionId)}/file-grants`,
      { cache: "no-store" }
    )
  }

  async createFileRequest(
    orgId: string,
    sessionId: string,
    input: CreateCollabFileRequestInput
  ): Promise<CollabFileRequest> {
    return this.json<CollabFileRequest>(
      orgId,
      `${sessionFilesPath(orgId, sessionId)}/file-requests`,
      {
        method: "POST",
        body: JSON.stringify(input),
      }
    )
  }

  async getFileRequest(
    orgId: string,
    sessionId: string,
    requestId: string
  ): Promise<CollabFileRequest> {
    return this.json<CollabFileRequest>(
      orgId,
      `${sessionFilesPath(orgId, sessionId)}/file-requests/${encodeURIComponent(requestId)}`,
      { cache: "no-store" }
    )
  }

  /** A write's bytes: exactly the length and SHA-256 the request declared. */
  async uploadFileRequestBytes(
    orgId: string,
    sessionId: string,
    requestId: string,
    body: Blob | ArrayBuffer | Uint8Array
  ): Promise<void> {
    await this.json<void>(
      orgId,
      `${sessionFilesPath(orgId, sessionId)}/file-requests/${encodeURIComponent(requestId)}/upload`,
      {
        method: "PUT",
        headers: { "content-type": "application/octet-stream" },
        body: body as BodyInit,
      }
    )
  }

  /** A finished read's bytes; only its requester may fetch them. */
  async downloadFileRequestResult(
    orgId: string,
    sessionId: string,
    requestId: string
  ): Promise<Blob> {
    const response = await this.request(
      orgId,
      `${sessionFilesPath(orgId, sessionId)}/file-requests/${encodeURIComponent(requestId)}/result`,
      { cache: "no-store" }
    )
    if (!response.ok) throw await responseError(response)
    return response.blob()
  }

  /** Plans this person can see in `orgId`, headers only, newest activity first. */
  async listPlans(
    orgId: string,
    query: { workspaceId?: string; status?: PlanStatus } = {}
  ): Promise<CollabPlan[]> {
    return (await this.listAll<CollabPlan>(orgId, "plans", query)) ?? []
  }

  /**
   * One plan WITH its steps.
   *
   * Not called by the refresh: the mirror stores headers, and fetching every
   * plan's steps on every pull would be one request each to fill a detail view
   * that does not exist yet. This is the seam that view will use.
   */
  async getPlan(orgId: string, planId: string): Promise<CollabPlan> {
    return this.json<CollabPlan>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/plans/${encodeURIComponent(planId)}`
    )
  }

  /** Runs in `orgId`, most recently started first. */
  async listRuns(
    orgId: string,
    query: { workspaceId?: string; issueId?: string; planId?: string; active?: boolean } = {}
  ): Promise<CollabRun[]> {
    return (await this.listAll<CollabRun>(orgId, "runs", query)) ?? []
  }

  async listEvents(orgId: string, issueId: string): Promise<CollabIssueEvent[]> {
    return this.json<CollabIssueEvent[]>(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/issues/${encodeURIComponent(issueId)}/events`
    )
  }

  createIssue(orgId: string, input: CreateCollabIssueInput): Promise<CollabIssue> {
    return this.json(orgId, `/v1/orgs/${encodeURIComponent(orgId)}/issues`, {
      method: "POST",
      body: JSON.stringify(input),
    })
  }

  patchIssue(orgId: string, issueId: string, input: PatchCollabIssueInput): Promise<CollabIssue> {
    return this.json(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/issues/${encodeURIComponent(issueId)}`,
      { method: "PATCH", body: JSON.stringify(input) }
    )
  }

  appendIssueEvent(
    orgId: string,
    issueId: string,
    input: AppendCollabIssueEventInput
  ): Promise<CollabIssueEvent> {
    return this.json(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/issues/${encodeURIComponent(issueId)}/events`,
      { method: "POST", body: JSON.stringify(input) }
    )
  }

  createPlan(orgId: string, input: CreateCollabPlanInput): Promise<CollabPlan> {
    return this.json(orgId, `/v1/orgs/${encodeURIComponent(orgId)}/plans`, {
      method: "POST",
      body: JSON.stringify(input),
    })
  }

  patchPlan(orgId: string, planId: string, input: PatchCollabPlanInput): Promise<CollabPlan> {
    return this.json(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/plans/${encodeURIComponent(planId)}`,
      { method: "PATCH", body: JSON.stringify(input) }
    )
  }

  createRun(orgId: string, input: CreateCollabRunInput): Promise<CollabRun> {
    return this.json(orgId, `/v1/orgs/${encodeURIComponent(orgId)}/runs`, {
      method: "POST",
      body: JSON.stringify(input),
    })
  }

  patchRun(orgId: string, runId: string, input: PatchCollabRunInput): Promise<CollabRun> {
    return this.json(
      orgId,
      `/v1/orgs/${encodeURIComponent(orgId)}/runs/${encodeURIComponent(runId)}`,
      { method: "PATCH", body: JSON.stringify(input) }
    )
  }

  /**
   * One request to any org-scoped route (`path` starts with `/v1/orgs/`),
   * authenticated with this person's grant: exchanged and cached as for every
   * other call, and retried once with a fresh grant on a 401. The response
   * comes back unread, for callers that stream bodies or read their own error
   * shapes (team files, ADR-0262). A caller's `content-type` wins over the
   * JSON default.
   */
  async authorizedRequest(orgId: string, path: string, init: RequestInit = {}): Promise<Response> {
    return this.request(orgId, path, init)
  }

  /**
   * Exchange the access token for a grant, reusing a cached one until it is
   * close to expiry.
   */
  private async grantFor(orgId: string, signal?: AbortSignal | null): Promise<string> {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError")
    }
    const cached = this.grants.get(orgId)
    if (cached && cached.expiresAt * 1000 - GRANT_REFRESH_MARGIN_MS > this.now()) {
      return cached.grant
    }

    let pending = this.inFlightGrants.get(orgId)
    if (!pending) {
      pending = (async () => {
        const token = await this.accessToken()
        if (!token) {
          // Not an error state: a profile nobody has signed in on simply has no
          // collaboration plane, and the board shows its local issues.
          throw new CollabError(401, "not signed in")
        }
        const response = await this.fetchImpl(
          `${this.baseUrl}/v1/orgs/${encodeURIComponent(orgId)}/grants`,
          {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: "{}",
          }
        )
        const minted = await readJson<MintedGrant>(response)
        this.grants.set(orgId, minted)
        return minted.grant
      })().finally(() => {
        if (this.inFlightGrants.get(orgId) === pending) {
          this.inFlightGrants.delete(orgId)
        }
      })
      this.inFlightGrants.set(orgId, pending)
    }

    if (!signal) return pending
    return new Promise<string>((resolve, reject) => {
      const onAbort = () =>
        reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"))
      signal.addEventListener("abort", onAbort, { once: true })
      pending!.then(
        (grant) => {
          signal.removeEventListener("abort", onAbort)
          resolve(grant)
        },
        (error) => {
          signal.removeEventListener("abort", onAbort)
          reject(error)
        }
      )
    })
  }

  /** A request authenticated by the Logto access token itself, not a grant. */
  private async withAccessToken<T>(path: string, init: RequestInit = {}): Promise<T> {
    const token = await this.accessToken()
    if (!token) throw new CollabError(401, "not signed in")
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        ...(init.body ? { "content-type": "application/json" } : {}),
        ...(init.headers as Record<string, string> | undefined),
        "x-cognia-collab-protocol": SHARED_CHAT_PROTOCOL_VERSION,
        authorization: `Bearer ${token}`,
      },
    })
    return readJson<T>(response)
  }

  private async json<T>(orgId: string, path: string, init: RequestInit = {}): Promise<T> {
    return readJson<T>(await this.request(orgId, path, init))
  }

  async requestShare(
    person: CollabIdentity,
    shareBase: string,
    path: string,
    init: RequestInit,
    assertCurrent?: () => void
  ): Promise<Response> {
    const base = new URL(shareBase)
    const { orgId, userId } = person
    const listing = "/v1/orgs/" + encodeURIComponent(orgId) + "/shares"
    const operation =
      (init.method === "GET" && path === "/v1/share-capabilities") ||
      (init.method === "PUT" && /^\/v1\/share\/[a-zA-Z0-9]{12}\/draft$/.test(path)) ||
      (init.method === "GET" && (path === listing || path.startsWith(listing + "?"))) ||
      (init.method === "DELETE" &&
        path.startsWith(listing + "/") &&
        /^[A-Za-z0-9_-]+$/.test(path.slice(listing.length + 1)))
    if (
      !operation ||
      base.origin !== new URL(this.baseUrl).origin ||
      base.username ||
      base.password ||
      base.search ||
      base.hash ||
      !["https:", "http:"].includes(base.protocol)
    ) {
      throw new CollabError(400, "Share service must use the collaboration origin")
    }
    return this.withGrant(orgId, init.signal, async (grant) => {
      const current = this.grants.get(orgId)
      if (
        !current ||
        current.grant !== grant ||
        current.orgId !== orgId ||
        current.userId !== userId
      )
        throw new CollabError(401, "Collaboration identity changed")
      assertCurrent?.()
      return this.fetchImpl(shareBase + path, {
        ...init,
        credentials: "omit",
        redirect: "error",
        headers: {
          ...Object.fromEntries(new Headers(init.headers).entries()),
          authorization: "Bearer " + grant,
        },
      })
    })
  }

  /** One authenticated call, retried once with a fresh grant on a 401. */
  private async request(orgId: string, path: string, init: RequestInit = {}): Promise<Response> {
    const attempt = async (grant: string) =>
      this.fetchImpl(`${this.baseUrl}${path}`, {
        ...init,
        headers: {
          ...(init.body ? { "content-type": "application/json" } : {}),
          ...(init.headers as Record<string, string> | undefined),
          "x-cognia-collab-protocol": SHARED_CHAT_PROTOCOL_VERSION,
          authorization: `Bearer ${grant}`,
        },
      })

    return this.withGrant(orgId, init.signal, attempt)
  }

  private async withGrant(
    orgId: string,
    signal: AbortSignal | null | undefined,
    attempt: (grant: string) => Promise<Response>
  ): Promise<Response> {
    let response = await attempt(await this.grantFor(orgId, signal))
    if (response.status === 401) {
      // The cached grant expired against the server's clock rather than ours —
      // clock skew, or a restart that rotated the signing key. One retry with a
      // fresh grant, then the error stands.
      this.grants.delete(orgId)
      response = await attempt(await this.grantFor(orgId, signal))
    }
    return response
  }
}

/**
 * Build a `?a=b` suffix, dropping absent and falsy values.
 *
 * `false` is dropped along with `undefined` on purpose: every boolean here is
 * a narrowing flag, and `?active=false` and no flag at all mean the same thing
 * to the server. Sending the former would just be a longer way to ask.
 */
/** The conversation-scoped prefix of the file-host and file-request routes. */
function sessionFilesPath(orgId: string, sessionId: string): string {
  return `/v1/orgs/${encodeURIComponent(orgId)}/chat-sessions/${encodeURIComponent(sessionId)}`
}

/** The document-scoped route prefix, which eight Canvas calls share. */
function canvasPath(orgId: string, documentId: string): string {
  return `/v1/orgs/${encodeURIComponent(orgId)}/canvas-documents/${encodeURIComponent(documentId)}`
}

function searchSuffix(query: Record<string, string | boolean | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === false || value === "") continue
    search.set(key, String(value))
  }
  const text = search.toString()
  return text ? `?${text}` : ""
}

async function readJson<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const body = await readErrorBody(response)
    const message =
      typeof body?.error === "string" && body.error
        ? body.error
        : `collaboration plane returned ${response.status}`
    if (response.status === 409 && body && "authoritative" in body) {
      throw new CollabConflictError(
        message,
        body.authoritative,
        readFieldClashes((body as { fields?: unknown }).fields)
      )
    }
    throw new CollabError(response.status, message, reasonOf(body))
  }
  if (response.status === 204) return undefined as T
  return (await response.json()) as T
}

async function responseError(response: Response): Promise<CollabError> {
  const body = await readErrorBody(response)
  const message =
    typeof body?.error === "string" && body.error
      ? body.error
      : `collaboration plane returned ${response.status}`
  return new CollabError(response.status, message, reasonOf(body))
}

function reasonOf(body: Record<string, unknown> | null): string | undefined {
  return typeof body?.reason === "string" && body.reason ? body.reason : undefined
}

async function readErrorBody(response: Response): Promise<Record<string, unknown> | null> {
  try {
    const body = (await response.json()) as unknown
    return typeof body === "object" && body !== null ? (body as Record<string, unknown>) : null
  } catch {
    // A non-JSON body (a proxy's HTML error page) is not worth a second failure.
    return null
  }
}
