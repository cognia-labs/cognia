/**
 * Asks a platform whether a message nobody knows the fate of (`delivery_unknown`)
 * arrived, by reading the chat's own history. Only a copy found there says
 * anything: not finding one leaves the decision to a person, because a platform
 * may show a message late, shortened or not at all.
 */

import type { PlatformAdapter } from "@cognia/plugin-contract/types/connectors/adapter"
import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import { segmentsToPlainText } from "@cognia/plugin-contract/types/connectors/segment"
import type { OutboundJobRow } from "@/lib/db/connector-types"
import { wasDeliveredByUs } from "./delivered-messages"

/** How much of a chat is read to look for a message. */
export const HISTORY_READ_MAX = 100
/** How far the platform's clock may be behind this one. */
const CLOCK_SKEW_MS = 30_000
/** Below this many characters a message only counts when the whole text is the same. */
const DISTINCT_LENGTH = 16

export type PlatformAnswer =
  | { found: true; messageIds: string[] }
  /** `searched`: the history reached back to the send and does not show it. */
  | { found: false; searched: boolean }

/** What two renderings of one text share: the platform may restyle the rest. */
function textKey(text: string): string {
  return text.normalize("NFKC").replace(/[^\p{L}\p{N}]+/gu, "")
}

/** Whether the platform behind `adapter` can say anything about `job`. */
export function canAskPlatform(
  adapter: PlatformAdapter | undefined,
  job: OutboundJobRow
): adapter is PlatformAdapter & Required<Pick<PlatformAdapter, "fetchHistory">> {
  return (
    typeof adapter?.fetchHistory === "function" &&
    job.claimedAt !== undefined &&
    job.request.editTargetMessageId === undefined &&
    textKey(segmentsToPlainText(job.request.segments)) !== ""
  )
}

const isOurs = (event: NormalizedInboundEvent) =>
  event.kind === undefined &&
  (event.sender.kind === "bot" || event.sender.remoteUserId === event.selfId)

/**
 * The posts in `posts` (oldest first) that together carry `wanted`: one post, or
 * the run of posts a long text was split into.
 */
function matching(posts: readonly { id: string; text: string }[], wanted: string): string[] {
  const single = posts.find(({ text }) =>
    wanted.length < DISTINCT_LENGTH ? text === wanted : text.includes(wanted)
  )
  if (single) return [single.id]
  for (let start = 0; start < posts.length; start += 1) {
    let joined = ""
    for (let end = start; end < posts.length; end += 1) {
      const { text } = posts[end]!
      if (text === "" || !wanted.startsWith(joined + text)) break
      joined += text
      if (joined === wanted) return posts.slice(start, end + 1).map(({ id }) => id)
    }
  }
  return []
}

/** Look for `job` in its chat. Throws what the platform's history read throws. */
export async function askPlatform(
  adapter: PlatformAdapter & Required<Pick<PlatformAdapter, "fetchHistory">>,
  job: OutboundJobRow
): Promise<PlatformAnswer> {
  const since = job.claimedAt! - CLOCK_SKEW_MS
  const confirmed = new Set(job.deliveredParts?.map((part) => part.id))
  const posts: { id: string; text: string; at: number }[] = []
  let read = 0
  let reachedBack = false
  for await (const event of adapter.fetchHistory(job.conversationKey, {
    max: HISTORY_READ_MAX,
    includeOwn: true,
  })) {
    read += 1
    if (event.timestamp < since) {
      reachedBack = true
      continue
    }
    if (!isOurs(event)) continue
    // Another send already owns that post, unless it is a confirmed part of this one.
    if (
      !confirmed.has(event.messageId) &&
      (await wasDeliveredByUs(job.adapterId, job.conversationKey, event.messageId))
    )
      continue
    posts.push({ id: event.messageId, text: textKey(event.plainText), at: event.timestamp })
  }
  posts.sort((a, b) => a.at - b.at)
  const messageIds = matching(posts, textKey(segmentsToPlainText(job.request.segments)))
  return messageIds.length > 0
    ? { found: true, messageIds }
    : { found: false, searched: reachedBack || read < HISTORY_READ_MAX }
}
