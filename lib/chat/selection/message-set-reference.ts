/**
 * Several whole messages of one conversation, staged as ONE reference.
 *
 * What the transcript's selection mode hands the composer. One chip rather than
 * one per message, because the thing a person ticked is one piece of context
 * ("these four turns are the discussion"), and twelve chips for twelve ticks
 * would bury the draft. It stays a `message` entity reference with `members`,
 * so everything a message reference already has keeps working per message:
 * each member is cited on send and earns its own backlink
 * (`selection-citations.ts`), the reference goes stale when any member is edited
 * (`fingerprintEntityRecords`), and the prompt heading counts them
 * (`format-selection-context.ts`).
 *
 * The body is each message exactly as `@msg:` reads one — tool output included,
 * a sent context envelope noted — numbered and linked, in the order given. That
 * order is the transcript's: the caller passes the ids as the list shows them,
 * which is the only order that accounts for edited and regenerated turns.
 * Each message is clamped on its own, so a long one cannot crowd the rest out.
 */

import type { UIMessage } from "ai"
import type {
  EntityReferenceMember,
  EntitySelectionRef,
} from "@cognia/plugin-contract/types/artifact/artifact"
import { estimateFallbackTokens } from "@/lib/ai/tokens/fallback-estimator"
import {
  MAX_ENTITY_SNAPSHOT_CHARS,
  clampEntitySnapshot,
  entitySnapshotBody,
  fingerprintEntityRecords,
  referencedEntityIds,
  wrapEntitySnapshot,
} from "@/lib/chat/mentions/entity-sources"
import {
  formatMessageReference,
  messageRefId,
  messageRowFingerprint,
  parseMessageRefId,
  projectMessageBody,
} from "@/lib/chat/mentions/message-reference"
import { unwrapUntrustedContent } from "@/lib/web/untrusted-content"
import {
  loadSessionMessages,
  messageExcerptHref,
  messageMemberTitle,
  storableFingerprint,
  type StoredMessageRow,
} from "./message-excerpt"

export interface MessageSetInput {
  sessionId: string
  /** The messages, in transcript order. Repeats are dropped, first one kept. */
  messageIds: readonly string[]
  /** Defaults to now. Injectable so a test can pin it. */
  capturedAt?: number
}

/** What staging several messages produced, and what it could not include. */
export interface MessageSetReference {
  /** The reference for the messages that can be read, or null when none can. */
  selection: EntitySelectionRef | null
  /**
   * The ids asked for and left out, in the order given: gone, in another
   * conversation, or with nothing to read (an image with no description). The
   * caller tells the person which — a reference that quietly holds fewer
   * messages than were ticked reads as if it held them all.
   */
  skipped: string[]
}

/**
 * The reference for the messages that can still be read, and the ones that
 * could not.
 *
 * A message that is gone, belongs to another conversation or projects to nothing
 * is left out rather than failing the rest, and named in `skipped`. One readable
 * message is an ordinary message reference, identical to picking it with
 * `@msg:`, so staging it twice by the two routes refreshes one chip.
 */
export async function buildMessageSetReference(
  input: MessageSetInput
): Promise<MessageSetReference> {
  const requested = [...new Set(input.messageIds)]
  if (requested.length === 0) return { selection: null, skipped: [] }
  const rows = await loadSessionMessages(input.sessionId, requested)
  const kept: KeptMessage[] = []
  const skipped: string[] = []
  for (const [index, id] of requested.entries()) {
    const row = rows[index]
    const body = row ? projectMessageBody(row.parts) : ""
    if (row && body) kept.push({ id, row, body })
    else skipped.push(id)
  }
  if (kept.length === 0) return { selection: null, skipped }
  return { selection: await messageSetSelection(input, kept), skipped }
}

interface KeptMessage {
  id: string
  row: StoredMessageRow
  body: string
}

async function messageSetSelection(
  input: MessageSetInput,
  kept: readonly KeptMessage[]
): Promise<EntitySelectionRef> {
  const refIds = kept.map(({ id }) => messageRefId(input.sessionId, id))
  // The version comes from the rows just read, so the body and the version
  // describe one instant and no member is read twice. A paired device read its
  // synced copy here, but its staleness check asks the host — so there the
  // version is the host's, the one that check will compare against.
  const { historyReferencesLiveOnHost } = await import("@/lib/chat/mentions/host-references")
  const fingerprint = storableFingerprint(
    historyReferencesLiveOnHost()
      ? await fingerprintEntityRecords("message", refIds).catch(() => undefined)
      : kept.map(({ row }) => messageRowFingerprint(row)).join("\n")
  )
  const first = kept[0]!
  const base = {
    kind: "entity" as const,
    entityKind: "message" as const,
    entityId: refIds[0]!,
    comment: "",
    capturedAt: input.capturedAt ?? Date.now(),
    href: messageExcerptHref(input.sessionId, first.id),
    sourceSessionId: input.sessionId,
    ...(fingerprint !== undefined ? { fingerprint } : {}),
  }

  if (kept.length === 1) {
    return {
      ...base,
      title: messageMemberTitle(first.row, first.id),
      snapshot: entitySnapshotBody(
        "message",
        formatMessageReference([{ role: first.row.role, parts: first.row.parts }], 0) ?? first.body
      ),
    }
  }

  const members: EntityReferenceMember[] = kept.map(({ id, row }, index) => ({
    entityId: refIds[index]!,
    title: messageMemberTitle(row, id),
    href: messageExcerptHref(input.sessionId, id),
  }))
  // Numbered and linked per message: the heading only says how many there are,
  // and a model asked about "the third one" has to be able to find it.
  const body = kept
    .map(
      ({ row, body: text }, index) =>
        `${index + 1}. ${row.role} — ${members[index]!.href}\n${clampEntitySnapshot(text)}`
    )
    .join("\n\n")
  return {
    ...base,
    title: members[0]!.title,
    snapshot: wrapEntitySnapshot("message", body),
    members,
  }
}

/**
 * The tokens a combined reference of these messages would cost, estimated from
 * the messages as they are on screen, before anything is read: each member's
 * body as the reference stages it, cut where the reference cuts it.
 *
 * Each member is clamped on its own and nothing caps their sum, so ticking a
 * dozen long answers built a body several times what one turn sends without
 * asking, and the person learned that only from the send's over-length
 * confirmation, after it was all read and joined. The selection says it while
 * the person is still ticking instead.
 */
export function estimateMessageSetTokens(messages: readonly Pick<UIMessage, "parts">[]): number {
  let tokens = 0
  for (const message of messages) {
    const body = projectMessageBody(message.parts)
    if (body) tokens += estimateFallbackTokens(body.slice(0, MAX_ENTITY_SNAPSHOT_CHARS))
  }
  return tokens
}

/** A staged reference to several whole messages (not a selection inside them). */
export function isMessageSetReference(selection: {
  kind: string
  entityKind?: string
  excerpt?: unknown
  members?: readonly unknown[]
}): boolean {
  return (
    selection.kind === "entity" &&
    selection.entityKind === "message" &&
    !selection.excerpt &&
    (selection.members?.length ?? 0) > 1
  )
}

/**
 * Read a combined reference again from its messages.
 *
 * The refresh for a combined chip: the body is rebuilt from what is stored now,
 * never patched, so a member edited in the meantime cannot survive in the old
 * wording beside the rest in the new. The user's comment on the chip is kept.
 * A member that can no longer be read is named in `skipped`, so the caller can
 * say the chip now holds fewer messages; `selection` is null when nothing is
 * left to reference.
 */
export async function rebuildMessageSetReference(
  selection: Pick<EntitySelectionRef, "entityId" | "members" | "comment">
): Promise<MessageSetReference> {
  const refs = referencedEntityIds(selection).map(parseMessageRefId)
  const sessionId = refs.find((ref) => ref !== null)?.sessionId
  if (!sessionId) return { selection: null, skipped: [] }
  const messageIds = refs.flatMap((ref) =>
    ref && ref.sessionId === sessionId ? [ref.messageId] : []
  )
  const next = await buildMessageSetReference({ sessionId, messageIds })
  return next.selection
    ? { selection: { ...next.selection, comment: selection.comment }, skipped: next.skipped }
    : next
}

/** One member's block in a combined body: its numbered header and its text. */
interface MemberBlock {
  role: string
  text: string
}

/**
 * Split a combined body back into its members' blocks, or null when the body is
 * not the shape {@link buildMessageSetReference} wrote.
 *
 * Each block starts `N. <role> — <member href>` on its own line, in member
 * order; the hrefs are this selection's own, so the split is located by them
 * rather than guessed from the text a member might happen to contain.
 */
function memberBlocks(
  snapshot: string,
  members: readonly EntityReferenceMember[]
): MemberBlock[] | null {
  const body = unwrapUntrustedContent(snapshot)
  const starts: { at: number; textAt: number; role: string }[] = []
  let from = 0
  for (const [index, member] of members.entries()) {
    if (!member.href) return null
    const prefix = `${index + 1}. `
    const header = new RegExp(
      `(?:^|\\n\\n)${escapeRegExp(prefix)}(\\S+) — ${escapeRegExp(member.href)}\\n`,
      "g"
    )
    header.lastIndex = from
    const match = header.exec(body)
    if (!match) return null
    // A header the body holds twice — a member that quotes another's header
    // line — leaves the split ambiguous. Refused rather than guessed.
    if (header.exec(body) !== null) return null
    const at = match.index + (match[0].startsWith("\n\n") ? 2 : 0)
    starts.push({ at, textAt: match.index + match[0].length, role: match[1]! })
    from = match.index + match[0].length
  }
  return starts.map((start, index) => ({
    role: start.role,
    text: body.slice(
      start.textAt,
      index + 1 < starts.length ? starts[index + 1]!.at - 2 : undefined
    ),
  }))
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/**
 * The combined reference without one of its messages — or null when nothing is
 * left — taken from what the chip ALREADY holds. Throws when the body cannot be
 * split into its members.
 *
 * Not a re-read. Removing a member used to rebuild the chip from the store, so
 * taking one message out silently swapped every other member for its current
 * version: the chip the user had read was not the chip that went. The remaining
 * blocks, their versions and the user's comment stay exactly as they were, and
 * the chip's staleness is the caller's to re-check. One member left is an
 * ordinary message reference, as if it had been picked on its own.
 */
export function withoutMessageSetMember(
  selection: EntitySelectionRef,
  memberId: string
): EntitySelectionRef | null {
  const members = selection.members ?? []
  const at = members.findIndex((member) => member.entityId === memberId)
  if (at < 0) return selection
  const blocks = memberBlocks(selection.snapshot, members)
  // Only a body this module did not write can fail to split, and guessing at
  // one would send text the user never saw. The caller reports it.
  if (!blocks) throw new Error("combined reference body is not in the shape it was built in")
  const keptMembers = members.filter((_, index) => index !== at)
  const keptBlocks = blocks.filter((_, index) => index !== at)
  if (keptMembers.length === 0) return null
  const versions = selection.fingerprint?.split("\n")
  const keptVersions =
    versions && versions.length === members.length
      ? versions.filter((_, index) => index !== at)
      : undefined
  const { stale: _stale, members: _members, ...rest } = selection
  const base: EntitySelectionRef = {
    ...rest,
    entityId: keptMembers[0]!.entityId,
    ...(keptMembers[0]!.href ? { href: keptMembers[0]!.href } : {}),
  }
  if (keptVersions) base.fingerprint = keptVersions.join("\n")
  else delete base.fingerprint

  if (keptMembers.length === 1) {
    const [only] = keptBlocks
    return {
      ...base,
      title: keptMembers[0]!.title,
      // Exactly as `@msg:` would have read that one message.
      snapshot: entitySnapshotBody("message", `${only!.role}: ${only!.text}`),
    }
  }
  return {
    ...base,
    title: keptMembers[0]!.title,
    members: keptMembers,
    snapshot: wrapEntitySnapshot(
      "message",
      keptBlocks
        .map(
          (block, index) =>
            `${index + 1}. ${block.role} — ${keptMembers[index]!.href}\n${block.text}`
        )
        .join("\n\n")
    ),
  }
}
