import type {
  MentionDescriptor,
  NormalizedInboundEvent,
} from "@cognia/plugin-contract/types/connectors/event"
import { parseConversationKey } from "@cognia/plugin-contract/types/connectors/event"
import { bareMatrixEventId } from "./adapters/matrix/ids"

/** A threadless mutation may address a thread, never another chat or homeserver. */
export function mutationConversationMatches(mutationKey: string, storedKey: string): boolean {
  if (mutationKey === storedKey) return true
  try {
    const mutation = parseConversationKey(mutationKey)
    const stored = parseConversationKey(storedKey)
    return (
      mutation.platform === stored.platform &&
      mutation.adapterId === stored.adapterId &&
      mutation.remoteChatId === stored.remoteChatId &&
      mutation.threadId === undefined
    )
  } catch {
    return false
  }
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

export interface InboundEditRevision {
  at: number
  order?: string
}

/** The messages a Telegram album is made of, in `channelData.telegramAlbum`. */
export interface TelegramAlbumMembers {
  messageIds: string[]
  /** How many segments of the whole each member contributes, in order. */
  segmentCounts: number[]
  /** By member; absent when none mentions anybody. */
  mentions?: MentionDescriptor[]
  /** The last edit taken for each member; `null` for one never edited. */
  revisions?: (InboundEditRevision | null)[]
  /** How many member edits this whole contains. */
  edits?: number
}

/**
 * An album with edited members is newer than the same album with fewer of them,
 * whichever member's edit was sent last.
 */
function albumRevision(album: Record<string, unknown>): InboundEditRevision | undefined {
  const { revisions, edits } = album as Partial<TelegramAlbumMembers>
  const known = revisions?.filter((revision) => revision !== null) ?? []
  if (known.length === 0) return undefined
  const order = known.reduce((latest, revision) => {
    const next = revision.order ?? ""
    return next > latest ? next : latest
  }, "")
  return {
    at: Math.max(...known.map((revision) => revision.at)),
    order: `${order}.${String(edits ?? 0).padStart(9, "0")}`,
  }
}

/** Matrix homeservers deliver untrusted replacement relations for client validation. */
export function isAuthorizedInboundEdit(
  event: NormalizedInboundEvent,
  originalSenderId: unknown
): boolean {
  return (
    event.platform !== "matrix" ||
    (typeof originalSenderId === "string" &&
      originalSenderId.length > 0 &&
      event.sender?.remoteUserId === originalSenderId)
  )
}

/** Keep wire precision: millisecond timestamps alone cannot order every edit. */
export function inboundEditRevision(event: NormalizedInboundEvent): InboundEditRevision {
  if (event.platform === "telegram") {
    const album = albumRevision(object(event.channelData?.telegramAlbum))
    if (album) return album
  }
  const raw = object(event.raw)
  const revision: InboundEditRevision = { at: event.timestamp }
  if (event.platform === "telegram" && Number.isSafeInteger(raw.update_id)) {
    revision.order = String(raw.update_id).padStart(20, "0")
  } else if (event.platform === "matrix") {
    revision.order =
      typeof raw.event_id === "string" ? raw.event_id : bareMatrixEventId(event.messageId)
  } else if (event.platform === "slack") {
    const ts = object(raw.event).ts
    if (typeof ts === "string" && /^\d+\.\d+$/.test(ts)) {
      const [seconds, fraction] = ts.split(".")
      revision.order = `${seconds.padStart(20, "0")}.${fraction.padEnd(9, "0")}`
    }
  } else if (event.platform === "discord") {
    const edited = object(raw.d).edited_timestamp
    if (typeof edited === "string" && Number.isFinite(Date.parse(edited))) {
      revision.at = Date.parse(edited)
      const fraction = edited.match(/\.(\d+)(?:Z|\+00:00)$/)?.[1] ?? ""
      revision.order = `${String(revision.at).padStart(20, "0")}.${fraction.padEnd(9, "0")}`
    }
  }
  return revision
}

/** The message as its sender last left it: the original's identity with the edit's content. */
export function withInboundEdit(
  event: NormalizedInboundEvent,
  edit: NormalizedInboundEvent
): NormalizedInboundEvent {
  return {
    ...event,
    segments: edit.segments,
    plainText: edit.plainText,
    mentions: edit.mentions,
    raw: edit.raw,
    mediaModelPolicy: "local_extract_only",
  }
}

/** What the message said before an edit that arrived ahead of its first processing. */
export function inboundEditBase(event: NormalizedInboundEvent): NormalizedInboundEvent {
  const base = event.channelData?.inboundEditBase as
    Pick<NormalizedInboundEvent, "segments" | "plainText" | "mentions" | "raw"> | undefined
  return base ? { ...event, ...base } : event
}

/** {@link withInboundEdit} for a message not stored yet; Matrix can still withdraw the edit. */
export function withPendingInboundEdit(
  event: NormalizedInboundEvent,
  edit: NormalizedInboundEvent
): NormalizedInboundEvent {
  const edited = withInboundEdit(event, edit)
  if (event.platform !== "matrix") return edited
  const { segments, plainText, mentions, raw } = inboundEditBase(event)
  return {
    ...edited,
    channelData: { ...event.channelData, inboundEditBase: { segments, plainText, mentions, raw } },
  }
}

export function isNewerInboundEdit(revision: InboundEditRevision, previous: unknown): boolean {
  const old = object(previous)
  if (typeof old.at !== "number") return true
  if (revision.at !== old.at) return revision.at > old.at
  if (revision.order !== undefined && typeof old.order === "string") {
    return revision.order > old.order
  }
  // Some transports have no sequence and only second-resolution clocks.
  // Equal timestamps must still permit a distinct revision on those transports.
  return true
}
