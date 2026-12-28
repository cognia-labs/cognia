/**
 * Telegram album (`media_group_id`) aggregation.
 *
 * Telegram has no "one message with five photos" on the wire. An album is sent
 * as N separate updates that share a `media_group_id`, arriving back to back,
 * with the caption attached to exactly one of them (usually the first). Treated
 * as N messages, a five-photo post triggered the bot five times and produced
 * five answers — four of them about a photo the user considers part of the same
 * message — and the four uncaptioned parts saw no text at all, so trigger rules
 * that key on the caption matched at most one of them.
 *
 * This buffers the parts of one group and hands the runtime a single event.
 *
 * ## Where it sits
 *
 * BEFORE the inbound gate, not after. The at-strategy / allow-list gate reads
 * `plainText`, and the caption only exists on one part: gating per part would
 * admit or drop members of the same message inconsistently.
 *
 * ## When a group closes
 *
 * Either the window elapses with no new part, or the group reaches Telegram's
 * album maximum of ten. Both matter: the cap makes a full album emit as soon as
 * its last part lands instead of waiting out the timer, and the window is what
 * closes a partial album. The window restarts on each part, so a slow feed
 * still assembles the whole group.
 *
 * A group is never held across `stop()` — {@link TelegramAlbumBuffer.flushAll}
 * emits whatever has accumulated, because a dropped album is a message the user
 * sent and never got an answer to.
 */

import type {
  MentionDescriptor,
  NormalizedInboundEvent,
} from "@cognia/plugin-contract/types/connectors/event"
import { segmentsToPlainText } from "@cognia/plugin-contract/types/connectors/segment"
import {
  inboundEditRevision,
  isNewerInboundEdit,
  type TelegramAlbumMembers,
} from "@/lib/connectors/inbound-revision"

/** Telegram's hard limit on album members. */
export const TELEGRAM_ALBUM_MAX_PARTS = 10

/** Default quiet period after the most recent part before a group closes. */
export const TELEGRAM_ALBUM_WINDOW_MS = 1500

/**
 * Ceiling on concurrently open groups. Reached only if a feed delivers many
 * interleaved albums whose parts stop arriving; the oldest is flushed rather
 * than dropped, so the buffer cannot grow without bound and cannot lose a
 * message either.
 */
export const TELEGRAM_ALBUM_MAX_OPEN_GROUPS = 32

export interface TelegramAlbumBufferOptions {
  /** Emit a completed group. Errors are reported through `onError`. */
  onFlush: (event: NormalizedInboundEvent, ackIds: string[]) => void | Promise<void>
  onError?: (error: unknown) => void
  windowMs?: number
  maxParts?: number
  maxOpenGroups?: number
  /** Injected for tests; defaults to the global timers. */
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void
}

export interface TelegramAlbumBuffer {
  /**
   * Offer one parsed event.
   *
   * Returns `true` when the event was buffered and the caller must NOT emit it
   * — the group will arrive through `onFlush`. Returns `false` for anything
   * that is not an album part, which the caller emits as before.
   */
  offer(event: NormalizedInboundEvent, mediaGroupId: string | undefined, ackId?: string): boolean
  /**
   * Emit every open group now (adapter stop / transport restart), and resolve
   * once the consumer has taken them. `stop()` awaits this: a shutdown that
   * returned before the last album reached the bus would drop it, which is the
   * failure this buffer exists to prevent.
   */
  flushAll(): Promise<void>
  /** Open group count. Diagnostics and tests. */
  openGroups(): number
}

interface OpenGroup {
  key: string
  ackIds: string[]
  parts: NormalizedInboundEvent[]
  timer: ReturnType<typeof setTimeout> | null
  /** Monotonic sequence so "oldest" is well defined without a clock. */
  seq: number
}

/** What the members mention together: the bot is addressed when any of them addresses it. */
function mentionedBy(members: readonly (MentionDescriptor | undefined)[]): MentionDescriptor {
  return {
    selfMentioned: members.some((mentions) => mentions?.selfMentioned),
    users: [...new Set(members.flatMap((mentions) => mentions?.users ?? []))],
  }
}

/** Kept per member only when one of them mentions somebody. */
const memberMentions = (
  members: readonly (MentionDescriptor | undefined)[]
): Pick<TelegramAlbumMembers, "mentions"> =>
  members.some((mentions) => mentions?.selfMentioned || mentions?.users.length)
    ? { mentions: members.map((mentions) => mentions ?? { selfMentioned: false, users: [] }) }
    : {}

/**
 * Merge album parts into the single event the user meant to send.
 *
 * Parts are ordered by their numeric message id — Telegram assigns them in send
 * order, and the update feed does not guarantee it. Each part contributes its
 * own segments in its own order, so the caption stays where the sender put it
 * rather than being hoisted or appended; the result is exactly the sequence
 * that was sent. The first part supplies identity (`messageId`, `timestamp`):
 * it is the anchor a reply should quote, and the moment the album started.
 */
export function mergeTelegramAlbum(
  parts: readonly NormalizedInboundEvent[]
): NormalizedInboundEvent {
  if (parts.length === 0) throw new Error("mergeTelegramAlbum: no parts")
  const ordered = [...parts].sort((a, b) => {
    const left = Number(a.messageId)
    const right = Number(b.messageId)
    if (Number.isNaN(left) || Number.isNaN(right)) return a.messageId.localeCompare(b.messageId)
    return left - right
  })
  const [first] = ordered
  // Even a one-part flush may be a redelivery of a sibling of a committed album.
  const segments = ordered.length === 1 ? first.segments : ordered.flatMap((part) => part.segments)
  return {
    ...first,
    segments,
    plainText: ordered.length === 1 ? first.plainText : segmentsToPlainText(segments),
    // A reply on ANY part addresses the album; keep the first part's reply
    // descriptor, and fall back to whichever part carried one.
    replyTo: first.replyTo ?? ordered.find((part) => part.replyTo)?.replyTo,
    mentions: mentionedBy(ordered.map((part) => part.mentions)),
    channelData: {
      ...first.channelData,
      telegramAlbum: {
        messageIds: ordered.map((part) => part.messageId),
        segmentCounts: ordered.map((part) => part.segments.length),
        ...memberMentions(ordered.map((part) => part.mentions)),
      } satisfies TelegramAlbumMembers,
    },
  }
}

/**
 * Replace just the addressed member, keeping the transcript anchored to the
 * first. Members are edited independently and their edits arrive in any order,
 * so each is compared with the last edit of the same member only. `undefined`
 * when that one was newer.
 */
export function mergeTelegramAlbumEdit(
  original: NormalizedInboundEvent,
  edit: NormalizedInboundEvent
): NormalizedInboundEvent | undefined {
  const album = original.channelData?.telegramAlbum as TelegramAlbumMembers | undefined
  if (!album) return edit
  const index = album.messageIds.indexOf(edit.replacesMessageId ?? edit.messageId)
  if (index < 0) return edit
  const revision = inboundEditRevision(edit)
  if (!isNewerInboundEdit(revision, album.revisions?.[index])) return undefined
  const revisions = album.messageIds.map((_, at) =>
    at === index ? revision : (album.revisions?.[at] ?? null)
  )
  const mentions = album.messageIds.map((_, at) =>
    at === index ? edit.mentions : album.mentions?.[at]
  )
  const segmentCounts = [...album.segmentCounts]
  const offset = segmentCounts.slice(0, index).reduce((sum, size) => sum + size, 0)
  const segments = [...original.segments]
  segments.splice(offset, segmentCounts[index], ...edit.segments)
  segmentCounts[index] = edit.segments.length
  return {
    ...edit,
    messageId: original.messageId,
    replacesMessageId: original.messageId,
    segments,
    plainText: segmentsToPlainText(segments),
    mentions: mentionedBy(mentions),
    channelData: {
      ...original.channelData,
      ...edit.channelData,
      telegramAlbum: {
        messageIds: album.messageIds,
        segmentCounts,
        ...memberMentions(mentions),
        revisions,
        edits: (album.edits ?? 0) + 1,
      } satisfies TelegramAlbumMembers,
    },
  }
}

export function createTelegramAlbumBuffer(
  options: TelegramAlbumBufferOptions
): TelegramAlbumBuffer {
  const windowMs = options.windowMs ?? TELEGRAM_ALBUM_WINDOW_MS
  const maxParts = options.maxParts ?? TELEGRAM_ALBUM_MAX_PARTS
  const maxOpenGroups = options.maxOpenGroups ?? TELEGRAM_ALBUM_MAX_OPEN_GROUPS
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle))

  const groups = new Map<string, OpenGroup>()
  let nextSeq = 0

  /** Emit one group. Returns the consumer's promise so `flushAll` can await it. */
  function emit(group: OpenGroup): Promise<void> | undefined {
    if (group.timer) clearTimer(group.timer)
    groups.delete(group.key)
    if (group.parts.length === 0) return undefined
    try {
      const merged = mergeTelegramAlbum(group.parts)
      const result = options.onFlush(merged, group.ackIds)
      if (result && typeof result.then === "function") {
        return result.then(undefined, (error: unknown) => options.onError?.(error))
      }
    } catch (error) {
      options.onError?.(error)
    }
    return undefined
  }

  function arm(group: OpenGroup): void {
    if (group.timer) clearTimer(group.timer)
    group.timer = setTimer(() => {
      group.timer = null
      void emit(group)
    }, windowMs)
  }

  return {
    offer(event, mediaGroupId, ackId) {
      // Only a create carries an album: an edit addresses one specific part,
      // and a reaction or system event is not part of the message at all.
      if (!mediaGroupId) return false
      if (event.kind !== undefined && event.kind !== "create") return false

      const key = `${event.conversationKey}\u0000${mediaGroupId}`
      let group = groups.get(key)
      if (!group) {
        // Make room before inserting, so the cap bounds what is HELD rather
        // than letting one more in each time.
        if (groups.size >= maxOpenGroups) {
          let oldest: OpenGroup | undefined
          for (const candidate of groups.values()) {
            if (!oldest || candidate.seq < oldest.seq) oldest = candidate
          }
          if (oldest) void emit(oldest)
        }
        group = { key, parts: [], ackIds: [], timer: null, seq: nextSeq++ }
        groups.set(key, group)
      }
      if (ackId) group.ackIds.push(ackId)
      if (group.parts.some((part) => part.messageId === event.messageId)) return true
      group.parts.push(event)
      if (group.parts.length >= maxParts) {
        void emit(group)
        return true
      }
      arm(group)
      return true
    },

    async flushAll() {
      const pending: Promise<void>[] = []
      for (const group of [...groups.values()]) {
        const settled = emit(group)
        if (settled) pending.push(settled)
      }
      await Promise.all(pending)
    },

    openGroups() {
      return groups.size
    },
  }
}
