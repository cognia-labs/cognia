export type MeetingProviderId = "feishu" | "zoom" | "tencent" | "teams" | "google-meet"

export type MeetingMode =
  "participant-bot" | "personal-entry" | "content-stream" | "artifact-import"

export type CapabilitySupport = "supported" | "unsupported" | "unverified"

export interface ProviderCapabilities {
  provider: MeetingProviderId
  labelKey: string
  joinParticipant: CapabilitySupport
  receiveTranscript: CapabilitySupport
  receiveAudio: CapabilitySupport
  sendText: CapabilitySupport
  sendAudio: CapabilitySupport
  inspectAttendance: CapabilitySupport
  fetchArtifact: CapabilitySupport
  personalEntry: CapabilitySupport
  notesKey: string
}

export type AttendanceStatus =
  | "prepared"
  | "joining"
  | "waiting"
  | "joined"
  | "join_unknown"
  | "stopping"
  | "left"
  | "leave_unconfirmed"
  | "needs_operator"
  | "cancelled"
  | "failed"

export type CaptureStatus = "idle" | "catching-up" | "live" | "degraded" | "stopped"

export type ArtifactStatus = "none" | "pending" | "generating" | "ready" | "partial" | "failed"

export type PersonalEntryEvidence =
  "none" | "opened" | "guided" | "user-confirmed" | "provider-confirmed"

export type MeetingErrorCode =
  | "unsupported-capability"
  | "tenant-not-enabled"
  | "needs-grant"
  | "principal-mismatch"
  | "host-unavailable"
  | "owner-conflict"
  | "revision-conflict"
  | "waiting-admission"
  | "rate-limited"
  | "cursor-expired"
  | "content-unavailable"
  | "join-unknown"
  | "leave-unconfirmed"
  | "storage-unavailable"
  | "invalid-target"
  | "unknown"

export interface MeetingErrorInfo {
  code: MeetingErrorCode
  message: string
  providerCode?: number | string
  requestId?: string
  at: number
}

export class MeetingError extends Error {
  readonly code: MeetingErrorCode
  readonly providerCode?: number | string
  readonly requestId?: string
  readonly retryAfterMs?: number

  constructor(
    code: MeetingErrorCode,
    message: string,
    options: { providerCode?: number | string; requestId?: string; retryAfterMs?: number } = {}
  ) {
    super(message)
    this.name = "MeetingError"
    this.code = code
    this.providerCode = options.providerCode
    this.requestId = options.requestId
    this.retryAfterMs = options.retryAfterMs
  }
}

export interface MeetingRef {
  provider: MeetingProviderId
  integrationId?: string
  accountId?: string
  connectionRef?: string
  connectionRevision?: number
  principalKind?: "bot" | "user"
  issuer?: string
  botDisplayName?: string
  tenantLabel?: string
  /** 9-digit / human meeting number (string only; never replaces per-instance ID). */
  number?: string
  /** Provider-issued unique meeting instance ID (e.g. 19-digit Feishu meeting.id). */
  instanceId?: string
  /** Validated official URL (sanitized: never stores embedded credentials or passwords). */
  officialUrl?: string
  topic?: string
  /** Provenance label when mode is `artifact-import` (e.g. filename or source platform). */
  importSource?: string
}

export interface ContentGap {
  id: string
  reason:
    | "cursor-expired"
    | "poll-degraded"
    | "raw-cap-reached"
    | "incomplete-protocol"
    | "late-join"
    | "early-leave"
  fromAt: number
  toAt: number
  detail?: string
}

export interface SharedDocumentHint {
  shareId: string
  url?: string
  title?: string
  sharedBy?: string
  observedAt: number
  accessStatus: "unverified" | "no-access" | "linked"
}

export interface SessionCoverage {
  captureStartedAt?: number
  captureStoppedAt?: number
  firstSegmentAt?: number
  lastSegmentAt?: number
  segmentCount: number
  unknownSpeakerCount: number
  rawBytes: number
  gaps: ContentGap[]
  sharedDocuments: SharedDocumentHint[]
  truncatedByCap?: boolean
}

export interface MeetingActionItem {
  id: string
  text: string
  owner?: string
  dueDate?: string
  done: boolean
  sourceSegmentId?: string
  createdAt: number
  updatedAt: number
}

export interface MeetingSession {
  id: string
  schemaVersion: 1
  requestId: string
  mode: MeetingMode
  provider: MeetingProviderId
  ref: MeetingRef
  /** Flat indexed copies for Dexie compound indexes. */
  connectionRef: string
  attendance: AttendanceStatus
  capture: CaptureStatus
  artifact: ArtifactStatus
  personalEvidence: PersonalEntryEvidence
  /** Increments on control/state changes; NOT bumped by transcript polling pages. */
  controlRevision: number
  /** Increments when new source pages / transcript segments are committed. */
  contentRevision: number
  /** Monotonic generation fenced on stop / cancel / revoke. */
  generation: number
  /** Opaque pagination cursor from the provider. */
  cursor?: string
  /** Optional secret reference key in ctx.secrets for short-lived meeting PIN. */
  pinSecretKey?: string
  /** Whether a remote join request was actually dispatched over the network. */
  joinDispatched?: boolean
  /** Pending recovery / operator notice when remote outcome could not be verified. */
  remoteOutcome?: "confirmed" | "unknown" | "unconfirmed"
  /** Deadline epoch ms after which local runtime automatically initiates stop. */
  deadlineAt: number
  /** Waiting-room deadline epoch ms before auto-stopping lobby wait. */
  lobbyDeadlineAt?: number
  /** Optional target user open_id for Feishu /bots/user_active readback. */
  readbackUserOpenId?: string
  /** Private user-authored agenda / live notes (encrypted at rest by Host Dexie middleware). */
  notes?: string
  /** Structured checkable action items (private, encrypted at rest). */
  actionItems?: MeetingActionItem[]
  /** Last exported workspace artifact ID, when saved via ctx.artifact. */
  workspaceArtifactId?: string
  lastError?: MeetingErrorInfo
  coverage: SessionCoverage
  createdAt: number
  updatedAt: number
}

export type MeetingOperationKind =
  | "create"
  | "join"
  | "leave"
  | "reconcile"
  | "send-text"
  | "send-reaction"
  | "extend-deadline"
  | "open-personal"
  | "confirm-personal"
  | "import-transcript"
  | "generate-summary"
  | "export-artifact"
  | "rename-speaker"

export type MeetingOperationStatus = "pending" | "dispatched" | "succeeded" | "failed" | "unknown"

export interface MeetingOperation {
  operationId: string
  sessionId: string
  requestId: string
  kind: MeetingOperationKind
  generation: number
  status: MeetingOperationStatus
  actionJobId?: string
  remoteOutcome?: "confirmed" | "no-effect" | "unknown" | "unconfirmed"
  providerRequestId?: string
  detail?: string
  error?: MeetingErrorInfo
  createdAt: number
  updatedAt: number
}

export type DedupConfidence = "provider-id" | "best-effort-hash"

export interface MeetingSourceEvent {
  id: string
  sessionId: string
  dedupKey: string
  dedupConfidence: DedupConfidence
  providerEventId?: string
  eventType: string
  providerTimeMs?: number
  receivedAt: number
  rawBytes: number
  /** Raw normalized JSON payload (automatically encrypted at rest by Host Dexie middleware). */
  payload: Record<string, unknown>
}

export type SegmentFinality = "provisional" | "final" | "unknown"

export interface TranscriptSegment {
  id: string
  sessionId: string
  sourceEventId: string
  sourceItemKey: string
  speakerId?: string
  displayName: string
  startTimeMs?: number
  endTimeMs?: number
  text: string
  providerRevision?: string
  finality: SegmentFinality
  bookmarked?: boolean
  receivedAt: number
}

export type ArtifactKind = "summary" | "action-items" | "decisions" | "follow-up-draft"

export interface ArtifactCitation {
  segmentId: string
  speaker: string
  timeLabel?: string
  excerpt: string
}

export interface MeetingArtifact {
  id: string
  sessionId: string
  kind: ArtifactKind
  coverageRevision: number
  title: string
  markdown: string
  citations: ArtifactCitation[]
  coverageSummary: {
    segmentCount: number
    unknownSpeakerCount: number
    gapCount: number
    sharedDocMissingCount: number
    partialReasons: string[]
    captureStartedAt?: number
    captureStoppedAt?: number
  }
  model?: string
  privateOnly: true
  createdAt: number
  updatedAt: number
}

export type ScheduledMeetingStatus = "upcoming" | "notified" | "started" | "expired" | "cancelled"

export interface ScheduledMeeting {
  id: string
  title: string
  provider: MeetingProviderId
  mode: "participant-bot" | "personal-entry"
  /** Sanitized official URL or meeting number (never stores passwords). */
  target: string
  officialUrl?: string
  meetingNumber?: string
  connectionRef?: string
  readbackUserOpenId?: string
  startAt: number
  durationMinutes: number
  status: ScheduledMeetingStatus
  sessionId?: string
  notes?: string
  createdAt: number
  updatedAt: number
}

export interface ParsedMeetingLink {
  provider: MeetingProviderId
  officialUrl: string
  deepLinkUrl?: string
  meetingNumber?: string
  host: string
  scheme: string
  hasEmbeddedPasswordHint: boolean
}

export interface ParsedMeetingInvitation {
  link: ParsedMeetingLink
  topic?: string
  /** Transient PIN extracted from invitation text — NEVER persisted in Dexie or URLs. */
  transientPassword?: string
  startAt?: number
  durationMinutes?: number
}

export interface NormalizedMeetingEventItem {
  providerEventId?: string
  itemKey?: string
  eventType: string
  providerTimeMs?: number
  speakerId?: string
  displayName?: string
  text?: string
  startTimeMs?: number
  endTimeMs?: number
  providerRevision?: string
  finality: SegmentFinality
  sharedDoc?: { shareId: string; url?: string; title?: string; sharedBy?: string }
  meetingEnded?: boolean
  raw: Record<string, unknown>
}

export interface MeetingPage {
  items: NormalizedMeetingEventItem[]
  nextCursor?: string
  hasMore: boolean
  observedAt: number
  incompleteProtocol?: boolean
  providerRequestId?: string
  rawBytes: number
}

export interface SpeakerStat {
  key: string
  speakerId?: string
  displayName: string
  segmentCount: number
  charCount: number
  sharePercent: number
  firstAt?: number
  lastAt?: number
}

export interface TranscriptSearchHit {
  sessionId: string
  sessionTopic: string
  provider: MeetingProviderId
  segmentId: string
  displayName: string
  text: string
  startTimeMs?: number
  receivedAt: number
}

export interface AskMeetingAnswer {
  question: string
  answer: string
  citations: ArtifactCitation[]
  model?: string
  answeredAt: number
}
