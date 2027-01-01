import type {
  ApprovalRequest,
  SessionEvent,
  SessionInvite,
  SessionMembership,
  SharedSession,
} from "@cognia/agent-config-types"

export interface CollabChatSessionMirrorRow extends SharedSession {
  fetchedAt: number
}

export interface CollabChatMembershipMirrorRow extends SessionMembership {
  orgId: string
  fetchedAt: number
}

export interface CollabChatEventMirrorRow extends SessionEvent {
  orgId: string
  fetchedAt: number
}

export interface CollabChatInviteMirrorRow extends SessionInvite {
  orgId: string
  fetchedAt: number
}

export interface CollabChatApprovalMirrorRow extends ApprovalRequest {
  orgId: string
  fetchedAt: number
}

/**
 * An attachment whose bytes this device still has to fetch for one message.
 * The row leaves with the download; the message itself holds the placeholder.
 */
export interface CollabChatAttachmentMirrorRow {
  /** One per message and attachment. */
  id: string
  /** The room's cache key. */
  sessionId: string
  orgId: string
  attachmentId: string
  /** The local message that shows the placeholder. */
  messageId: string
  status: "pending"
  updatedAt: number
}

export interface CollabChatSyncStateRow {
  sessionId: string
  orgId: string
  lastSequence: number
  policyRevision: number
  connected: boolean
  lastError?: string
  /** The cached events were checked for content a redaction withdrew. */
  redactionsScrubbed?: boolean
  /** This person accepted an invite, and the room has not loaded here since. */
  joined?: { sharedSessionId: string; inviteId: string }
  /** This person is out of the room, and its copy here is still to be removed. */
  ended?: "left" | "deleted"
  updatedAt: number
}
