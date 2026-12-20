/**
 * Text selected inside the transcript, as a staged reference.
 *
 * A `@msg:` reference is a whole message. What a person selects is usually one
 * sentence of it, or a code block — and the capsule's summarize / explain /
 * translate produce text about exactly that part. Both are staged here as a
 * `message` entity reference with an `excerpt`, so they reuse everything a
 * message reference already has: the chip, the permalink, the backlink citation
 * per message, the untrusted-content wrapper and the staleness check.
 *
 * A selection that runs across turns names every message it touches as a member.
 * The chip stays one chip, each message is cited, and the reference goes stale
 * when any of them is edited.
 */

import type {
  EntityExcerpt,
  EntityReferenceMember,
  EntitySelectionRef,
} from "@cognia/plugin-contract/types/artifact/artifact"
import {
  entitySnapshotBody,
  fingerprintEntityRecords,
  referencedEntityIds,
} from "@/lib/chat/mentions/entity-sources"
import {
  messageRefId,
  messageRowFingerprint,
  parseMessageRefId,
  projectMessageBody,
  REFERENCE_PREAMBLE_OMITTED_NOTE,
} from "@/lib/chat/mentions/message-reference"
import { messagePermalinkQuery } from "@/lib/chat/message-permalink"
import { selectionTitleFor } from "./selection-text"

/** How much of a member message names it in the chip's expanded list. */
export const EXCERPT_MEMBER_TITLE_MAX = 60

export interface MessageExcerptInput {
  /** The conversation the selection was made in. */
  sessionId: string
  /** Every message the selection touches, in transcript order. */
  messageIds: readonly string[]
  /** The body to stage: the selection itself for a quote, the generated text otherwise. */
  text: string
  excerpt: EntityExcerpt
  /** Defaults to now. Injectable so a test can pin it. */
  capturedAt?: number
}

export interface StoredMessageRow {
  id: string
  sessionId: string
  role: string
  createdAt: number
  parts: unknown
}

/** The in-app permalink that lands on one message. */
export function messageExcerptHref(sessionId: string, messageId: string): string {
  return `/${messagePermalinkQuery({ sessionId, messageId })}`
}

/**
 * The stored rows for `messageIds`, in the order asked, with null for one that is
 * missing or belongs to another conversation.
 */
export async function loadSessionMessages(
  sessionId: string,
  messageIds: readonly string[]
): Promise<(StoredMessageRow | null)[]> {
  const { getDb } = await import("@/lib/db/schema")
  const rows = (await getDb().messages.bulkGet([...messageIds])) as (StoredMessageRow | undefined)[]
  // A row that belongs to another conversation is not this selection's message,
  // whatever its id says.
  return rows.map((row) => (row && row.sessionId === sessionId ? row : null))
}

/**
 * The stored text of the messages a selection touches, in order — what an
 * explanation reads as context. Reads the rows rather than the rendered DOM,
 * whose text also carries timestamps and button labels. Null when none of them
 * is stored yet (a reply still streaming), so the caller can fall back.
 */
export async function loadMessageBodies(
  sessionId: string,
  messageIds: readonly string[],
  options: { includeTools?: boolean } = {}
): Promise<string | null> {
  if (messageIds.length === 0) return null
  const rows = await loadSessionMessages(sessionId, messageIds)
  if (!rows.some(Boolean)) return null
  const includeTools = options.includeTools ?? false
  const bodies = rows.flatMap((row) => {
    const body = row ? projectMessageBody(row.parts, { includeTools }) : ""
    return body ? [body] : []
  })
  // Stored rows exist: return `""` rather than `null` when prose is empty
  // (e.g. tool-only turn) so callers do not fall back to raw DOM `textContent`
  // containing expanded tool dumps or UI chrome (#04).
  return bodies.join("\n\n")
}

/** How one message of a combined reference is named in the chip's list. */
export function messageMemberTitle(row: StoredMessageRow | null, messageId: string): string {
  if (!row) return messageId
  // The body notes a context block it left out, and that note is for the model.
  // Named by it, a short question sent with references reads "[This message was
  // sent with…" in the chip instead of what was asked.
  const body = projectMessageBody(row.parts)
  const words = body.endsWith(REFERENCE_PREAMBLE_OMITTED_NOTE)
    ? body.slice(0, -REFERENCE_PREAMBLE_OMITTED_NOTE.length).trim()
    : body
  return words ? `${row.role}: ${selectionTitleFor(words, EXCERPT_MEMBER_TITLE_MAX)}` : row.role
}

/**
 * A fingerprint worth storing, or undefined when the check would be meaningless.
 *
 * A message still being streamed may not be stored yet. Recording its absence
 * would mark the chip stale the moment the row lands, for a change the user
 * never made — so an incomplete read stores nothing, and the chip is simply
 * un-checkable.
 */
export function storableFingerprint(value: string | null | undefined): string | undefined {
  if (value == null) return undefined
  return value.split("\n").includes("∅") ? undefined : value
}

/**
 * Build the staged reference, or null when there is nothing to stage (no body,
 * or no message to attach it to).
 */
export async function buildMessageExcerptSelection(
  input: MessageExcerptInput
): Promise<EntitySelectionRef | null> {
  const messageIds = [...new Set(input.messageIds)]
  const body = input.text.trim()
  if (messageIds.length === 0 || !body || !input.excerpt.quote.trim()) return null

  const refIds = messageIds.map((id) => messageRefId(input.sessionId, id))
  const [rows, fingerprint] = await Promise.all([
    messageIds.length > 1 ? loadSessionMessages(input.sessionId, messageIds) : Promise.resolve([]),
    fingerprintEntityRecords("message", refIds).catch(() => undefined),
  ])
  const members: EntityReferenceMember[] | undefined =
    messageIds.length > 1
      ? messageIds.map((id, index) => ({
          entityId: refIds[index]!,
          title: messageMemberTitle(rows[index] ?? null, id),
          href: messageExcerptHref(input.sessionId, id),
        }))
      : undefined
  const stored = storableFingerprint(fingerprint)

  return {
    kind: "entity",
    entityKind: "message",
    entityId: refIds[0]!,
    title: selectionTitleFor(input.excerpt.quote),
    snapshot: entitySnapshotBody("message", body),
    comment: "",
    capturedAt: input.capturedAt ?? Date.now(),
    ...(stored !== undefined ? { fingerprint: stored } : {}),
    href: messageExcerptHref(input.sessionId, messageIds[0]!),
    sourceSessionId: input.sessionId,
    ...(members ? { members } : {}),
    excerpt: input.excerpt,
  }
}

/**
 * The text an excerpt is compared on: Markdown delimiters projected away, line
 * markers (headings, list bullets, quotes) dropped and every run of whitespace
 * made one space.
 *
 * Applied to BOTH sides. The selected text arrives in two shapes — what the
 * reader selected in the rendered transcript (no `**`, no bullets, paragraph
 * breaks wherever the browser put them) and, for a multi-message summary, the
 * stored Markdown bodies themselves — and the stored message is Markdown. Only
 * projecting the message side reported an untouched summary as "changed", and
 * so did a selection whose line breaks the browser counted differently.
 */
export function comparableExcerptText(text: string): string {
  return (
    text
      .normalize("NFC")
      .replace(/\r\n?/g, "\n")
      // Process code spans and fences as one match so later formatting rules
      // cannot change the characters inside them.
      .replace(
        /(`{3,}|~{3,})[^\n]*\n([\s\S]*?)\n\1|`([^`\n]+)`|\[([^\]\n]+)\]\([^\n)]+\)|(\*\*|__)([^\n]+?)\5/g,
        (_match, _fence, block, inline, link, _emphasis, formatted) =>
          block ?? inline ?? link ?? formatted
      )
      .replace(/^[ \t]{0,3}(?:#{1,6}[ \t]+|[-*+][ \t]+|\d+[.)][ \t]+|>[ \t]?)/gm, "")
      .replace(/\s+/g, " ")
      .trim()
  )
}

function containsExcerpt(body: string, quote: string): boolean {
  if (!quote) return false
  const word = /[A-Za-z0-9_]/
  for (let at = body.indexOf(quote); at >= 0; at = body.indexOf(quote, at + 1)) {
    if (word.test(quote[0]!) && word.test(body[at - 1] ?? "")) continue
    const end = at + quote.length
    if (word.test(quote.at(-1)!) && word.test(body[end] ?? "")) continue
    if (/\d$/.test(quote) && /^\.\d/.test(body.slice(end, end + 2))) continue
    if (/^\d/.test(quote) && /\d\.$/.test(body.slice(Math.max(0, at - 2), at))) continue
    return true
  }
  return false
}

export type MessageExcerptCheck =
  /** The selected text is still there, at this version of its messages. */
  | { kind: "current"; fingerprint?: string }
  /** A message was edited and no longer says what was selected. */
  | { kind: "changed" }
  /** A message the selection was made in is gone. */
  | { kind: "gone" }

export type MessageExcerptRefresh =
  /** The selected text is still there. The reference carries a fresh fingerprint. */
  { kind: "current"; selection: EntitySelectionRef } | { kind: "changed" } | { kind: "gone" }

/** One message's readable body and its version, from where the history lives. */
async function readExcerptMember(
  refId: string
): Promise<{ body: string | null; fingerprint?: string | null }> {
  const { historyReferencesLiveOnHost } = await import("@/lib/chat/mentions/host-references")
  if (historyReferencesLiveOnHost()) {
    // A paired device holds only the recent end of a conversation; the host
    // answers for the rest (`host-references.ts`), body and version together.
    const { captureEntitySnapshot, getEntityMentionSource } =
      await import("@/lib/chat/mentions/entity-sources")
    const source = getEntityMentionSource("message")
    if (!source) return { body: null }
    return captureEntitySnapshot(source, {
      entityKind: "message",
      id: refId,
      title: "",
      searchText: "",
    })
  }
  const parsed = parseMessageRefId(refId)
  if (!parsed) return { body: null }
  const [row] = await loadSessionMessages(parsed.sessionId, [parsed.messageId])
  if (!row) return { body: null }
  return { body: projectMessageBody(row.parts), fingerprint: messageRowFingerprint(row) }
}

/**
 * Does the selection still hold against its messages as they are now?
 *
 * The one question both the automatic staleness check and the refresh button
 * ask of an excerpt. Not "did any byte of the message move" — an excerpt is a
 * part the user chose, and a message edited elsewhere still says it.
 */
export async function checkMessageExcerpt(
  selection: Pick<EntitySelectionRef, "entityId" | "members"> & { excerpt: EntityExcerpt }
): Promise<MessageExcerptCheck> {
  const refIds = referencedEntityIds(selection)
  const refs = refIds.map(parseMessageRefId)
  if (refs.some((ref) => ref === null)) return { kind: "gone" }
  const sessionId = refs[0]!.sessionId
  if (refs.some((ref) => ref!.sessionId !== sessionId)) return { kind: "gone" }

  const members = await Promise.all(refIds.map(readExcerptMember))
  if (members.some((member) => member.body === null)) return { kind: "gone" }

  const haystack = comparableExcerptText(members.map((member) => member.body).join("\n"))
  if (!containsExcerpt(haystack, comparableExcerptText(selection.excerpt.quote))) {
    return { kind: "changed" }
  }
  // The same format `fingerprintEntityRecords` produces, so the next check
  // compares like with like. A member whose version could not be read makes
  // the reference un-checkable rather than falsely current.
  const versions = members.map((member) => member.fingerprint)
  const fingerprint = versions.every((version): version is string => typeof version === "string")
    ? versions.join("\n")
    : undefined
  return { kind: "current", ...(fingerprint !== undefined ? { fingerprint } : {}) }
}

/**
 * Re-check an excerpt against its messages as they are now.
 *
 * Deliberately NOT a re-read. Re-reading a message reference replaces its body
 * with the message's; an excerpt's body is a part the user chose (or text
 * generated from that part), and the message cannot say which part that was.
 * So the only honest refresh is: is the selected text still there? If so the
 * body stands and only the fingerprint moves. If not, the caller says so and
 * the chip stays marked.
 */
export async function refreshMessageExcerpt(
  selection: EntitySelectionRef & { excerpt: EntityExcerpt }
): Promise<MessageExcerptRefresh> {
  const check = await checkMessageExcerpt(selection)
  if (check.kind !== "current") return check
  const next: EntitySelectionRef = { ...selection, capturedAt: Date.now() }
  delete next.stale
  if (check.fingerprint !== undefined) next.fingerprint = check.fingerprint
  else delete next.fingerprint
  return { kind: "current", selection: next }
}
