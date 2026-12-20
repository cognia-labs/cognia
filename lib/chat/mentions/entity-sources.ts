/**
 * Entity mention sources — what `@memory:`, `@issue:`, `@plan:`, `@chat:` and
 * `@artifact:` reach.
 *
 * Registry shape is copied from `lib/docs-providers/registry.ts` on purpose
 * (module-level map, duplicate registration throws, test reset re-seeds the
 * built-ins): adding a sixth referenceable record should be a
 * `registerEntityMentionSource` call, not an edit to the composer or the
 * popover. `components/chat/composer-trigger.ts` reads `entityMentionPrefixes()`
 * on every call for the same reason it reads `docsProviderPrefixes()` — a test
 * that resets the registry must not leave the trigger's prefix list stale.
 *
 * Why these and not the whole ⌘K catalogue: a mention has to produce TEXT
 * a model can read. A memory, an issue, a plan, a conversation and an artifact
 * all have a body. A workflow or a template is a thing you RUN — pasting its
 * definition into a prompt teaches the model nothing it can act on, and there
 * are already `/workflow` and the template picker for running them.
 *
 * A Squad TEAMMATE passes that test and a Squad does not. A teammate is a role
 * with a description, a specialization and a spawn prompt, which is exactly the
 * readable material the rule asks for: `@teammate:Reviewer` is how you say
 * "answer the way the reviewer would". The Squad itself is the run-thing, and
 * it has `/squads` and the composer's executor selector for that.
 *
 * Every source is Dexie-backed and therefore works on every shell, which is the
 * other half of the point: `@` on a phone or in a plain browser previously
 * reached almost nothing, because the file picker needs a host to search and
 * both document providers are `hosts: ["tauri"]`.
 *
 * Loading is lazy on purpose. This module is imported (transitively) by the
 * pure trigger detector, so a top-level `import { listMemories } from
 * "@/lib/db/memories"` would drag Dexie into the module-load path of a
 * render-free module and into every composer unit test. The bodies below
 * `await import(...)` instead, so the registry itself stays free of it.
 */

import type {
  EntitySelectionKind,
  EntitySelectionRef,
} from "@cognia/plugin-contract/types/artifact/artifact"
import type { HistoryReferenceKind } from "./host-references"
import type { ChatSearchTextRow } from "@/lib/db/chat-search-text"
import { TRUNCATION_MARKER_LEAD, truncationMarker } from "@/lib/docs-providers/limits"
import { TOOL_OUTPUT_CUT_LEAD } from "./tool-output-text"
// The one place this repo already decided how short a CONTENT query may be —
// titles match from one character, message bodies do not, because a
// one-character scan over every turn is noise rather than a search. The module
// is type-only at the top level, so it stays off the trigger detector's
// runtime path.
import { CONTENT_SEARCH_MIN_QUERY } from "@/lib/chat/conversation-search-scope"
import { wrapUntrustedRecord } from "@/lib/web/untrusted-content"
// Statically imported even though this module is on the pure trigger
// detector's path: `entity-cache` pulls only `lib/global-search/cache.ts`,
// which imports nothing at all. A dynamic import here would buy nothing and
// would make the test reset below unable to drop the caches synchronously.
import {
  invalidateEntityMentionCaches,
  loadEntityCandidates,
  onEntityMentionCachesInvalidated,
} from "./entity-cache"

/**
 * Characters kept from one referenced record.
 *
 * Much tighter than `MAX_DOC_CHARS` (200k) because this text is inlined into
 * the PROMPT BODY by `formatContextSelectionsForLLM`, not staged as an
 * attachment — there is no separate extraction step to bound it later. The
 * composer's `INLINE_TOKEN_CEILING` confirmation still applies on top.
 */
export const MAX_ENTITY_SNAPSHOT_CHARS = 20_000

/** Candidates offered per source for one query. */
export const ENTITY_MENTION_RESULT_LIMIT = 12

/** Pages a person may ask a list for — one, plus each "Show more". */
export const ENTITY_MENTION_MAX_PAGES = 10

/** The ways a list can be narrowed, each one a control in the picker. */
export type EntityMentionRefinementKind = "source" | "speaker" | "period"

/** Whose messages a `@msg:` list keeps — the roles ⌘K's `from:` names. */
export type HistorySpeaker = "user" | "assistant"

/**
 * How far back a history list reaches: within the last week, month or year,
 * or only what is older than a year.
 */
export type HistoryPeriod = "week" | "month" | "year" | "older"

export const HISTORY_PERIODS: readonly HistoryPeriod[] = ["week", "month", "year", "older"]

/**
 * What the person narrowed a list to. Every field is optional, and a source
 * reads only the ones it offers ({@link EntityMentionSource.refinements}).
 */
export interface EntityMentionRefinement {
  /**
   * Only this conversation's records. Chosen from one of its rows, never typed:
   * a title names several conversations as often as one, an id names one.
   */
  sourceSessionId?: string
  speaker?: HistorySpeaker
  period?: HistoryPeriod
  /** Pages asked for, from 1. Each page is {@link ENTITY_MENTION_RESULT_LIMIT} rows. */
  pages?: number
}

/** The pages a list is asked for, within the bounds a list allows. */
export function refinedPageCount(ctx: EntityMentionContext): number {
  const pages = Math.floor(ctx.refine?.pages ?? 1)
  return Math.min(Math.max(Number.isFinite(pages) ? pages : 1, 1), ENTITY_MENTION_MAX_PAGES)
}

/** Rows a list shows for the pages it is asked for. */
export function refinedLimit(ctx: EntityMentionContext): number {
  return ENTITY_MENTION_RESULT_LIMIT * refinedPageCount(ctx)
}

/**
 * The instants a period spans: `after` is inclusive, `before` exclusive, both
 * at the start of a local day — how ⌘K reads `after:` and `before:`.
 */
export function historyPeriodBounds(
  period: HistoryPeriod | undefined,
  now: number = Date.now()
): { after?: number; before?: number } {
  if (!period) return {}
  const edge = new Date(now)
  edge.setHours(0, 0, 0, 0)
  edge.setDate(edge.getDate() - (period === "week" ? 7 : period === "month" ? 30 : 365))
  return period === "older" ? { before: edge.getTime() } : { after: edge.getTime() }
}

/** One row in the `@<prefix>` panel. */
export interface EntityMentionCandidate {
  entityKind: EntitySelectionKind
  /** The record's own id. Round-trips into `EntitySelectionRef.entityId`. */
  id: string
  title: string
  /** Independently filtered model-facing title when the picker uses an owner UI label. */
  referenceTitle?: string
  /** Second line on the row and on the chip — status, scope, counts. */
  subtitle?: string
  /**
   * The second line a staged reference carries, when the row's names
   * something only its owner may read — the conversation a `@prompt:` row was
   * sent in. The staged chip travels with the message; the row does not.
   */
  referenceSubtitle?: string
  /** In-app route the staged chip links back to, when the kind has one. */
  href?: string
  /**
   * The conversation the record lives in, for `message` and `result`. Carried
   * onto the staged selection so the prompt can tell "earlier in this
   * conversation" from "another conversation".
   */
  sourceSessionId?: string
  /** Pre-lowercased haystack for fuzzy matching (title + subtitle + id). */
  searchText: string
  /**
   * Words the user can put back in the draft instead of referencing the record.
   *
   * Set only by a source whose record IS text the user could send again — a
   * prompt they typed. When present, the panel offers a second way to take the
   * row (⌥↵, or the row's insert button) that replaces the `@…` token with this
   * text and stages nothing: the words become part of the new message, not a
   * citation of the old one.
   */
  insertText?: string
}

/** One answer from a source, with what the panel must say about it. */
export interface EntityMentionSearchPage {
  candidates: EntityMentionCandidate[]
  /**
   * `"device-copy"`: the records live on a paired host this device could not
   * reach, so the candidates come from the partial copy synced here — the
   * recent end of each conversation, not its whole history. The panel says so,
   * because "no matches" from a fragment reads as "it was never said".
   */
  reach?: "device-copy"
  /**
   * The answer is not everything there is: `"indexing"` — the history search
   * index is still being built, so older history is missing until it is (the
   * panel asks again as it grows); `"partial"` — the list stopped reading at
   * its budget before it was full. Without it, a short list read as "there is
   * nothing else".
   */
  coverage?: EntityMentionCoverage
  /**
   * Another page would list more rows. Set only by a source that reads
   * {@link EntityMentionRefinement.pages}; the panel offers "Show more" on it.
   */
  more?: boolean
}

export type EntityMentionCoverage = "indexing" | "partial"

/** What a source needs to know about where the composer is. */
export interface EntityMentionContext {
  /** Active workspace, for the kinds that are workspace-scoped. */
  projectId?: string | null
  /** The conversation being composed in — `@artifact:` and `@chat:` use it. */
  sessionId?: string | null
  /**
   * Aborted once the query this search answers is no longer the one typed.
   * The index walks and the host request stop on it instead of running on for
   * an answer nobody will read.
   */
  signal?: AbortSignal
  /** What the person narrowed the list to, for a source that offers refinements. */
  refine?: EntityMentionRefinement
}

export interface EntityMentionSource {
  entityKind: EntitySelectionKind
  /** Namespace typed after the `@`, including the colon (`"memory:"`). */
  prefix: string
  /**
   * A single character that opens this source's panel on its own, with no
   * namespace to type — `^` for results.
   *
   * Declared here, not in the trigger detector, for the reason the prefixes
   * are: a second symbol should be one field on one registration, not an edit
   * to `composer-trigger.ts`. At most one source may claim a given character,
   * and it must not be `@` (the namespace root) or one of the first-line mode
   * characters `!` / `#`, which claim their whole line.
   */
  shortcut?: string
  /**
   * Every candidate this source can offer in this context, with `searchText`
   * already built. Cached per `(kind, projectId, sessionId)` by
   * `lib/chat/mentions/entity-cache.ts`, so the store is read once per picking
   * session instead of once per keystroke — and the lowercased haystacks are
   * built once with it.
   *
   * This is the shape for a source whose corpus can be listed. A source whose
   * corpus cannot (one backed by a search engine rather than a table)
   * implements {@link search} instead. Exactly one of the two is required.
   */
  load?(ctx: EntityMentionContext): Promise<EntityMentionCandidate[]>
  /**
   * Turn {@link load} rows that matched into the rows the panel shows, for a
   * source whose labels cost too much to compute for its whole list.
   *
   * `@chat:` lists every conversation, but a conversation's title as its owner
   * may read it takes a read of that conversation's whole history. So its list
   * matches on the stored titles and only the rows about to be shown are
   * projected — in order, a page at a time, until the panel is full. A row
   * whose projection no longer matches the query is dropped (a title withheld
   * from its owner must not be findable by its words), and so may a row the
   * source decides not to offer after all.
   */
  present?(
    candidates: readonly EntityMentionCandidate[],
    ctx: EntityMentionContext
  ): Promise<EntityMentionCandidate[]>
  /**
   * Candidates matching `query` (already trimmed; may be empty = "recent").
   *
   * Defaults to a substring filter over the cached {@link load} result. Only a
   * source that must push the query down to its own engine overrides it — and
   * then it owns its own cost control, because nothing caches per query.
   *
   * May answer with a {@link EntityMentionSearchPage} instead of a bare list
   * when it has something to say about where the answer came from.
   */
  search?(
    query: string,
    ctx: EntityMentionContext
  ): Promise<EntityMentionCandidate[] | EntityMentionSearchPage>
  /**
   * The ways this source can narrow its list right now, and so the controls
   * the panel shows. Absent or empty: none, and the panel shows none — a
   * control the search would ignore must not be offered.
   */
  refinements?(): Promise<readonly EntityMentionRefinementKind[]>
  /**
   * The record's body, as the model should read it. Returns null when the
   * record vanished between the pick and the read (deleted in another window),
   * so the caller can say so instead of staging an empty chip.
   */
  snapshot(candidate: EntityMentionCandidate): Promise<string | null>
  /**
   * The record's version, for detecting that a staged snapshot has gone stale.
   *
   * Opaque: the caller only ever compares two of these for equality, so a
   * source is free to return an `updatedAt`, a content hash, a message count,
   * or `"1"` to mean "still exists". `null` means the record is GONE, which is
   * a change like any other and the strongest one.
   *
   * Optional. A source that declares none makes its staged chips
   * un-checkable — which the UI then says, rather than claiming they are fresh.
   */
  fingerprint?(candidate: EntityMentionCandidate): Promise<string | null>
  /**
   * The body and the version in one read, for a source that can produce both
   * from the same request — a paired device asking its host for a history record
   * gets both in one answer. Optional: {@link captureEntitySnapshot} orders the
   * two separate reads safely for every other source.
   */
  capture?(candidate: EntityMentionCandidate): Promise<EntitySnapshotCapture>
}

/** A record's body and its version, as one capture. */
export interface EntitySnapshotCapture {
  /** `null`: the record is gone. */
  body: string | null
  /**
   * The version the body is at, `undefined` when it could not be established —
   * the source has no fingerprint, the read failed, or the body came from a copy
   * that cannot vouch for the original. Un-checkable, never "current".
   */
  fingerprint?: string | null
}

/**
 * Read a record's body and its version so the pair can never claim the body is
 * newer than it is.
 *
 * Two separate reads are two instants. Reading the body first let an edit land
 * between them: the chip then carried the OLD body with the NEW version, and
 * the staleness check reported it current forever. Reading the version first
 * leaves only the opposite race — a newer body with an older version — which
 * the check reports as stale, and a refresh settles. A source that can answer
 * both in one read ({@link EntityMentionSource.capture}) does.
 */
export async function captureEntitySnapshot(
  source: EntityMentionSource,
  candidate: EntityMentionCandidate
): Promise<EntitySnapshotCapture> {
  if (source.capture) return source.capture(candidate)
  const fingerprint = source.fingerprint
    ? await source.fingerprint(candidate).catch(() => undefined)
    : undefined
  const body = await source.snapshot(candidate)
  return { body, ...(fingerprint !== undefined ? { fingerprint } : {}) }
}

/**
 * Characters a shortcut may not be.
 *
 * `@` is the namespace root; `!` and `#` are the composer's first-line modes
 * (`components/chat/composer-trigger.ts`), which claim their entire line and
 * would swallow the shortcut's query. `/` anchors a command.
 */
const RESERVED_TRIGGER_CHARS: ReadonlySet<string> = new Set(["@", "!", "#", "/"])

const sources = new Map<EntitySelectionKind, EntityMentionSource>()

export function registerEntityMentionSource(source: EntityMentionSource): void {
  if (sources.has(source.entityKind)) {
    throw new Error(`entity mention source "${source.entityKind}" already registered`)
  }
  if (!source.load && !source.search) {
    throw new Error(
      `entity mention source "${source.entityKind}" must implement load() or search()`
    )
  }
  if (!source.prefix.endsWith(":")) {
    throw new Error(
      `entity mention source "${source.entityKind}" prefix must end with ":" (got "${source.prefix}")`
    )
  }
  if (source.shortcut !== undefined) {
    if (source.shortcut.length !== 1 || RESERVED_TRIGGER_CHARS.has(source.shortcut)) {
      throw new Error(
        `entity mention source "${source.entityKind}" shortcut must be one character and not ${[...RESERVED_TRIGGER_CHARS].join(" / ")} (got "${source.shortcut}")`
      )
    }
  }
  for (const other of sources.values()) {
    if (other.prefix === source.prefix) {
      throw new Error(
        `entity mention source "${source.entityKind}" claims prefix "${source.prefix}" already used by "${other.entityKind}"`
      )
    }
    if (source.shortcut !== undefined && other.shortcut === source.shortcut) {
      throw new Error(
        `entity mention source "${source.entityKind}" claims shortcut "${source.shortcut}" already used by "${other.entityKind}"`
      )
    }
  }
  sources.set(source.entityKind, source)
}

/** Remove one dynamically contributed source. Built-ins are never removed. */
export function unregisterEntityMentionSource(kind: EntitySelectionKind): boolean {
  return sources.delete(kind)
}

export function getEntityMentionSource(kind: EntitySelectionKind): EntityMentionSource | undefined {
  return sources.get(kind)
}

/** Every registered source, in registration order. */
export function listEntityMentionSources(): EntityMentionSource[] {
  return [...sources.values()]
}

/** `{ prefix, entityKind }` per source — consumed by `detectTrigger`. */
export function entityMentionPrefixes(): { prefix: string; entityKind: EntitySelectionKind }[] {
  return listEntityMentionSources().map((s) => ({ prefix: s.prefix, entityKind: s.entityKind }))
}

/**
 * `{ shortcut, prefix, entityKind }` per source that declares one — consumed by
 * `detectTrigger`, read on every call for the same reason the prefixes are.
 */
export function entityMentionShortcuts(): {
  shortcut: string
  prefix: string
  entityKind: EntitySelectionKind
}[] {
  return listEntityMentionSources()
    .filter((s): s is EntityMentionSource & { shortcut: string } => Boolean(s.shortcut))
    .map((s) => ({ shortcut: s.shortcut, prefix: s.prefix, entityKind: s.entityKind }))
}

/** Resolve the source owning a namespace prefix (`"issue:"`). */
export function getEntityMentionSourceByPrefix(prefix: string): EntityMentionSource | undefined {
  return listEntityMentionSources().find((s) => s.prefix === prefix)
}

/**
 * Clamp one record's body, appending the same visible marker a truncated remote
 * document gets. Silent truncation is the failure mode this exists to prevent:
 * the model would answer confidently from a plan missing its last three steps.
 */
export function clampEntitySnapshot(text: string): string {
  if (text.length <= MAX_ENTITY_SNAPSHOT_CHARS) return text
  return (
    text.slice(0, MAX_ENTITY_SNAPSHOT_CHARS) +
    truncationMarker("this record", MAX_ENTITY_SNAPSHOT_CHARS, "characters")
  )
}

/**
 * Whether a staged body was cut to fit: a record or message window clamped to
 * its allowance, or a tool output shown in part. Read off the note the cut
 * left, which every cutter writes, so a count of cut references never needs
 * the body itself.
 */
export function isCutSnapshot(snapshot: string): boolean {
  return snapshot.includes(TRUNCATION_MARKER_LEAD) || snapshot.includes(TOOL_OUTPUT_CUT_LEAD)
}

/**
 * Which kinds get the untrusted-content preamble.
 *
 * The line is authorship, not storage location. An issue can be mirrored from
 * GitHub or filed straight out of an IM thread, and a conversation can contain
 * inbound platform messages and whatever a tool read off the web — text written
 * by someone who is not the user, which must not read to the model as
 * instructions.
 *
 * `memory` is on that side of the line too, which is easy to miss because the
 * user is the one who saved it. A memory body is frequently DISTILLED rather
 * than typed: `lib/memory/` extracts them from transcripts that can contain
 * `web_fetch` output, and `lib/twin/ingest/url-fetcher.ts` ingests pages
 * directly. So the same third-party prose the `web` selection kind wraps can
 * arrive here under a `Stored memory "…"` heading with nothing framing it. The
 * preamble costs a sentence; a distilled memory carrying an injected
 * instruction costs the turn.
 *
 * A plan and an artifact stay unwrapped: both are authored inside this app by
 * the user or the agent as work to be continued, and a plan prefixed with a
 * do-not-follow notice is worse than no plan.
 *
 * So does a `prompt`, and only because its source enforces the authorship line
 * rather than trusting the `user` role: an inbound IM message or another
 * participant's turn in a shared session is refused before it can become one
 * (`prompt-reference.ts`).
 */
const UNTRUSTED_ENTITY_KINDS: ReadonlySet<EntitySelectionKind> = new Set([
  "issue",
  "session",
  // A single message is a slice of a conversation, so it inherits the
  // conversation's authorship problem exactly — and more sharply, because a
  // `@msg:` body deliberately carries the TOOL OUTPUT the transcript snapshot
  // drops. That is the part most likely to be text the web wrote.
  "message",
  // A tool output is, by definition, text this app did not write: a file it
  // read, a page it fetched, a command's stdout. It is the single most likely
  // carrier of an instruction aimed at the model.
  "result",
  "memory",
])

export function entitySnapshotBody(kind: EntitySelectionKind, text: string): string {
  return wrapEntitySnapshot(kind, clampEntitySnapshot(text))
}

/**
 * The untrusted-content wrapper for `kind`, without the clamp.
 *
 * For a body assembled from several records that were each clamped already: a
 * combined reference to twelve messages is twelve records, and clamping their
 * sum to one record's allowance would cut all but the first few away.
 */
export function wrapEntitySnapshot(kind: EntitySelectionKind, text: string): string {
  return UNTRUSTED_ENTITY_KINDS.has(kind) ? wrapUntrustedRecord(text) : text
}

/** Build the staged selection for a picked candidate. */
export function entitySelectionFrom(
  candidate: EntityMentionCandidate,
  snapshot: string,
  { capturedAt = Date.now(), fingerprint }: EntitySelectionStamp = {}
): EntitySelectionRef {
  const withheld = (snapshot.match(/\[Withheld: personal content of [^\]]+\]/) ??
    candidate.referenceTitle?.match(/\[Withheld: personal content of [^\]]+\]/))?.[0]
  return {
    kind: "entity",
    entityKind: candidate.entityKind,
    entityId: candidate.id,
    title: withheld ?? candidate.referenceTitle ?? candidate.title,
    snapshot: entitySnapshotBody(candidate.entityKind, snapshot),
    comment: "",
    capturedAt,
    ...(fingerprint != null ? { fingerprint } : {}),
    ...(!withheld && (candidate.referenceSubtitle ?? candidate.subtitle)
      ? { subtitle: candidate.referenceSubtitle ?? candidate.subtitle }
      : {}),
    ...(candidate.href ? { href: candidate.href } : {}),
    ...(candidate.sourceSessionId ? { sourceSessionId: candidate.sourceSessionId } : {}),
  }
}

export interface EntitySelectionStamp {
  /** Defaults to now. Injectable so a test can pin the timestamp. */
  capturedAt?: number
  /** The source's fingerprint at capture time, when it has one. */
  fingerprint?: string | null
}

/**
 * Has the record behind a staged selection changed since it was captured?
 *
 * `false` when the kind cannot be checked (no source, or a source that declares
 * no `fingerprint`) or when the selection was staged before fingerprints
 * existed. Un-checkable is not the same as changed, and reporting it as stale
 * would train people to ignore the badge.
 */
/**
 * What a check of a staged selection against its record found.
 *
 * `unchecked` is neither current nor stale: the chip has no version to compare
 * (it was read from a copy that cannot vouch for the record, or its version
 * could not be read), or the record's current version could not be read now.
 * Reported as such, so the chip can say so instead of looking current.
 */
export type EntitySelectionCheck = "current" | "stale" | "unchecked"

export async function checkEntitySelection(
  selection: Pick<
    EntitySelectionRef,
    "entityKind" | "entityId" | "title" | "fingerprint" | "members" | "excerpt" | "span"
  >
): Promise<EntitySelectionCheck> {
  if (selection.fingerprint === undefined) return "unchecked"
  // Text selected inside messages is stale when the messages no longer say it,
  // which is the same question its refresh asks — not whenever any byte of the
  // message moved. Asking two different questions made a chip flagged by the
  // automatic check come back "current" from the refresh button.
  if (selection.entityKind === "message" && selection.excerpt) {
    const { checkMessageExcerpt } = await import("@/lib/chat/selection/message-excerpt")
    const check = await checkMessageExcerpt({ ...selection, excerpt: selection.excerpt })
    return check.kind === "current" ? "current" : "stale"
  }
  const current = await currentEntityFingerprint(selection)
  if (current === undefined) return "unchecked"
  return current === selection.fingerprint ? "current" : "stale"
}

/** A message reference that carries turns around its anchor. */
export function isWidenedMessageReference(
  selection: Pick<EntitySelectionRef, "entityKind" | "members" | "excerpt" | "span">
): selection is typeof selection & { span: { before: number; after: number } } {
  return (
    selection.entityKind === "message" &&
    !selection.excerpt &&
    (selection.members?.length ?? 0) <= 1 &&
    selection.span !== undefined &&
    (selection.span.before > 0 || selection.span.after > 0)
  )
}

/**
 * The version a staged selection would be at if it were captured now, or
 * `undefined` when that cannot be established.
 *
 * A widened message reference is the version of every turn in its window, read
 * at its span: the neighbours are part of what was sent, so an edited, deleted
 * or inserted neighbour makes the chip stale as surely as an edited anchor.
 */
export async function currentEntityFingerprint(
  selection: Pick<EntitySelectionRef, "entityKind" | "entityId" | "members" | "excerpt" | "span">
): Promise<string | null | undefined> {
  if (isWidenedMessageReference(selection)) {
    // Read where the widening read it: this device's copy. A paired device
    // widens over its synced copy too (the host protocol names records, not
    // windows), so both sides of the comparison describe the same rows.
    const { readMessageReference, parseMessageRefId } = await import("./message-reference")
    const parsed = parseMessageRefId(selection.entityId)
    if (!parsed) return null
    return (await readMessageReference({ ...parsed, span: selection.span }))?.fingerprint ?? null
  }
  return fingerprintEntityRecords(selection.entityKind, referencedEntityIds(selection))
}

/**
 * Every record a staged selection reads: its members when it folds several, or
 * the one it names.
 */
export function referencedEntityIds(
  selection: Pick<EntitySelectionRef, "entityId" | "members">
): string[] {
  const members = selection.members ?? []
  return members.length > 1 ? members.map((member) => member.entityId) : [selection.entityId]
}

/**
 * The fingerprint of one or several records of a kind, or `undefined` when the
 * kind's source cannot fingerprint (so staleness is un-checkable, not false).
 *
 * One record reads exactly as `source.fingerprint` does, so a single reference
 * staged before this existed still compares equal. Several are joined in order,
 * with a marker for a record that is gone: a selection across three messages is
 * stale when ANY of them changed, not only the first.
 */
export async function fingerprintEntityRecords(
  kind: EntitySelectionKind,
  entityIds: readonly string[]
): Promise<string | null | undefined> {
  const source = getEntityMentionSource(kind)
  if (!source?.fingerprint || entityIds.length === 0) return undefined
  const read = (id: string) =>
    source.fingerprint!({ entityKind: kind, id, title: "", searchText: "" })
  if (entityIds.length === 1) return read(entityIds[0]!)
  const parts = await Promise.all(entityIds.map(read))
  return parts.map((part) => part ?? "∅").join("\n")
}

/** Lowercased haystack, skipping the blanks so `undefined` never matches. */
function haystack(...parts: (string | undefined)[]): string {
  return parts.filter(Boolean).join(" ").toLocaleLowerCase()
}

/** Case-insensitive substring match over the haystack; empty query matches all. */
function matches(candidate: EntityMentionCandidate, query: string): boolean {
  if (!query) return true
  return candidate.searchText.includes(query.toLocaleLowerCase())
}

function take(candidates: EntityMentionCandidate[], query: string): EntityMentionCandidate[] {
  return candidates.filter((c) => matches(c, query)).slice(0, ENTITY_MENTION_RESULT_LIMIT)
}

/**
 * Run one source's search — the single entry the panel calls.
 *
 * A `search`-implementing source owns its own query; a `load`-implementing one
 * gets the cached list plus the shared substring filter. Splitting it here
 * rather than inside each source is what keeps "the store is read once per
 * picking session" a property of the registry instead of a discipline every
 * new source has to remember.
 */
export async function searchEntityMentionCandidates(
  source: EntityMentionSource,
  query: string,
  ctx: EntityMentionContext
): Promise<EntityMentionSearchPage> {
  if (!source.search) {
    const listed = await loadEntityCandidates(source, ctx)
    if (!source.present) return { candidates: take(listed, query) }
    const matched = listed.filter((c) => matches(c, query))
    const shown: EntityMentionCandidate[] = []
    for (
      let at = 0;
      at < matched.length && shown.length < ENTITY_MENTION_RESULT_LIMIT;
      at += ENTITY_MENTION_RESULT_LIMIT
    ) {
      const page = await source.present(matched.slice(at, at + ENTITY_MENTION_RESULT_LIMIT), ctx)
      shown.push(...page.filter((c) => matches(c, query)))
    }
    return { candidates: shown.slice(0, ENTITY_MENTION_RESULT_LIMIT) }
  }
  const answer = await source.search(query, ctx)
  return Array.isArray(answer) ? { candidates: answer } : answer
}

/** `12.3 kB` — what the row is about to inline, in the units a person reads. */
function formatResultSize(bytes: number): string {
  if (bytes < 1_000) return `${bytes} B`
  if (bytes < 1_000_000) return `${(bytes / 1_000).toFixed(1)} kB`
  return `${(bytes / 1_000_000).toFixed(1)} MB`
}

interface MessageCandidateInput {
  sessionId: string
  messageId: string
  sessionTitle: string
  referenceTitle?: string
  role: string
  createdAt: number
  excerpt: string
  refId: string
}

/**
 * One `@msg:` row.
 *
 * Titled by the CONVERSATION, subtitled by the excerpt: a message has no name,
 * and "which conversation, and roughly what was said" is what lets a person
 * recognise the one they meant. The excerpt is the engine's own snippet, so the
 * row reads the same as the ⌘K hit it came from.
 */
function messageCandidate(input: MessageCandidateInput): EntityMentionCandidate {
  const date = new Date(input.createdAt).toISOString().slice(0, 10)
  return {
    entityKind: "message",
    id: input.refId,
    title: input.sessionTitle,
    referenceTitle: input.referenceTitle ?? input.sessionTitle,
    subtitle: `${input.role} · ${date} · ${input.excerpt}`.slice(0, 200),
    // The permalink, so the chip opens the exact message rather than the
    // conversation's tail — `hooks/chat/use-message-permalink.ts` consumes it.
    href: `/?session=${encodeURIComponent(input.sessionId)}&message=${encodeURIComponent(input.messageId)}`,
    sourceSessionId: input.sessionId,
    searchText: haystack(input.sessionTitle, input.excerpt, input.role),
  }
}

/**
 * Titles of the conversations a list surface may show, keyed by id — as the
 * person looking at the list may read them.
 *
 * The two index-backed sources read rows (`chatSearchText`, `chatResultIndex`)
 * that know nothing about session exposure or archiving, so without this the
 * empty `@msg:` list and every `^` query offered subagent inner transcripts,
 * workbench asides and archived conversations — the defect ADR-0157 fixed for
 * `@chat:`, reopened one layer down. The content search path already applies
 * the same two rules inside the engine (`lib/chat/search/engine.ts`).
 */
export async function listableSessionTitles(
  sessionIds: readonly string[],
  ctx: EntityMentionContext = {}
): Promise<Map<string, SessionTitleViews>> {
  const references = await listableSessionReferences(sessionIds, ctx)
  return new Map(
    [...references].map(([id, ref]) => [
      id,
      { title: ref.title, referenceTitle: ref.referenceTitle },
    ])
  )
}

/**
 * A conversation's title as its owner reads it, for the chip of a list
 * narrowed to it. `null` when no list here may offer the conversation.
 */
export async function referenceSessionTitle(
  sessionId: string,
  ctx: EntityMentionContext = {}
): Promise<string | null> {
  return (await listableSessionReferences([sessionId], ctx, true)).get(sessionId)?.title ?? null
}

/** A conversation's title as its owner reads it, and as a staged reference carries it. */
export interface SessionTitleViews {
  title: string
  referenceTitle: string
}

/**
 * A conversation's title two ways: as its owner may read it, which labels the
 * row and is what their query matches, and as a model that has not been
 * admitted to it may read it, which is what a staged reference carries.
 *
 * They differ. A model may never read a conversation's title until a run
 * admits it, so the second is almost always withheld — and labelling the
 * owner's own picker with it (as this did) showed every ordinary conversation
 * as "[Withheld: …]" and made none findable by its name.
 */
interface SessionReferenceTitle {
  title: string
  referenceTitle: string
  /** Withheld even from its owner: someone else's content is in it. */
  ownerWithheld: boolean
}

/** A conversation a list may offer, with the parent an aside is labelled by. */
interface ListedReferenceSession {
  session: import("@cognia/agent-config-types").ChatSession
  parent?: import("@cognia/agent-config-types").ChatSession
}

async function listableSessionReferences(
  sessionIds: readonly string[],
  ctx: EntityMentionContext = {},
  scopedAsides = false
): Promise<Map<string, SessionReferenceTitle>> {
  const listed = await loadListedSessions(sessionIds, ctx, scopedAsides)
  const titles = new Map<string, SessionReferenceTitle>()
  await Promise.all(
    listed.map(async (entry) => {
      const presented = await presentReferenceSession(entry)
      if (presented) titles.set(entry.session.id, presented)
    })
  )
  return titles
}

/**
 * Which of these conversations a list may offer, without reading a title.
 *
 * For a list whose rows are labelled by something else — a tool result by
 * what it was about — the conversation only has to be offerable.
 */
export async function listedSessionIds(
  sessionIds: readonly string[],
  ctx: EntityMentionContext = {}
): Promise<Set<string>> {
  const listed = await loadListedSessions(sessionIds, ctx, false)
  return new Set(listed.map((entry) => entry.session.id))
}

async function loadListedSessions(
  sessionIds: readonly string[],
  ctx: EntityMentionContext,
  scopedAsides: boolean
): Promise<ListedReferenceSession[]> {
  const unique = [...new Set(sessionIds)]
  if (unique.length === 0) return []
  const { getDb } = await import("@/lib/db/schema")
  const rows = (await getDb().sessions.bulkGet(unique)).filter((s) => s !== undefined)
  if (scopedAsides) {
    const parentIds = [
      ...new Set(
        rows.flatMap((s) =>
          s.kind === "resource-workbench" && s.surfaceBinding?.kind === "session"
            ? [s.surfaceBinding.sessionId]
            : []
        )
      ),
    ].filter((id) => !rows.some((s) => s.id === id))
    if (parentIds.length > 0) {
      rows.push(...(await getDb().sessions.bulkGet(parentIds)).filter((s) => s !== undefined))
    }
  }
  const wanted = new Set(unique)
  return (await listableReferenceSessions(rows, ctx, scopedAsides)).filter(({ session }) =>
    wanted.has(session.id)
  )
}

/** How a result page that came back short says so. */
function resultCoverage(
  shortfall: import("@/lib/db/chat-result-index").ChatResultShortfall | undefined
): EntityMentionCoverage | undefined {
  if (shortfall === "scan-budget") return "partial"
  return shortfall
}

/**
 * The conversations a reference list may offer, before any title is read.
 *
 * Exposure, archiving, workspace scope and the conversation being composed in
 * decide it; none of them needs a conversation's history, so a list of every
 * session costs one table read. Scoped asides ride on an exposed parent and are
 * labelled by it.
 */
async function listableReferenceSessions(
  rows: readonly import("@cognia/agent-config-types").ChatSession[],
  ctx: EntityMentionContext,
  scopedAsides: boolean
): Promise<ListedReferenceSession[]> {
  const { filterExposedSessions, withScopedAsides } = await import("@/lib/chat/session-exposure")
  const exposed = filterExposedSessions(rows, "global-search").filter(
    (s) =>
      (!scopedAsides || !s.platformBinding) &&
      s.archivedAt == null &&
      (!ctx.projectId || !s.projectId || s.projectId === ctx.projectId)
  )
  const byId = new Map(exposed.map((s) => [s.id, s]))
  const visible = scopedAsides ? withScopedAsides(exposed, rows) : exposed
  return visible.flatMap((session) => {
    if (session.id === ctx.sessionId) return []
    if (byId.has(session.id)) return [{ session }]
    const parentId =
      session.surfaceBinding?.kind === "session" ? session.surfaceBinding.sessionId : undefined
    const parent = parentId ? byId.get(parentId) : undefined
    return parent ? [{ session, parent }] : []
  })
}

/**
 * The titles a listed conversation is shown and staged under, or null when it
 * must not be offered: an aside whose parent's title is withheld from its owner
 * would otherwise reveal that parent through a second list.
 */
async function presentReferenceSession({
  session,
  parent,
}: ListedReferenceSession): Promise<SessionReferenceTitle | null> {
  const own = await personalSessionReferenceTitle(session)
  if (!parent) return own
  const of = await personalSessionReferenceTitle(parent)
  if (of.ownerWithheld) return null
  const { getRuntimeTranslator } = await import("@/lib/i18n/runtime-translator")
  const t = await getRuntimeTranslator("globalSearch")
  return {
    title: `${own.title} · ${t("sideChatOf", { title: of.title })}`,
    referenceTitle: `${own.referenceTitle} · ${t("sideChatOf", { title: of.referenceTitle })}`,
    ownerWithheld: own.ownerWithheld,
  }
}

/** The session behind each listed `@chat:` row, for {@link EntityMentionSource.present}. */
const listedSessions = new WeakMap<EntityMentionCandidate, ListedReferenceSession>()

/**
 * Title views read during this picking session, by conversation and version.
 *
 * Each one reads the conversation's whole history (a title can summarize any
 * turn), and a picker asks again on every keystroke. Dropped with the candidate
 * lists when the panel opens or the database changes (`entity-cache.ts`), so a
 * mark added since is seen on the next pick.
 */
const sessionTitleViews = new Map<string, Promise<SessionReferenceTitle>>()
const SESSION_TITLE_VIEWS_MAX = 256
onEntityMentionCachesInvalidated(() => sessionTitleViews.clear())

/** A title can summarize private turns outside a bounded transcript window. */
function personalSessionReferenceTitle(session: {
  id: string
  title: string
  updatedAt?: number
}): Promise<SessionReferenceTitle> {
  const key = [session.id, session.updatedAt ?? "", session.title].join("\u0000")
  const known = sessionTitleViews.get(key)
  if (known) return known
  const views = (async (): Promise<SessionReferenceTitle> => {
    const { prepareDerivedHistoryViews } = await import("@/lib/execution/personal-visibility")
    // One read of the conversation's history for both views; each is exactly
    // what `prepareOwnerDerivedHistory` / `preparePersonalDerivedHistory` with
    // `legacyOwnerArtifact: true` would give.
    const { owner, personal } = await prepareDerivedHistoryViews(
      [{ id: session.id, text: session.title || session.id }],
      { sessionId: session.id }
    )
    return {
      title: owner.messages[0].text,
      referenceTitle: personal.messages[0].text,
      ownerWithheld: owner.withheldMessageIds.length > 0,
    }
  })()
  sessionTitleViews.set(key, views)
  views.catch(() => {
    if (sessionTitleViews.get(key) === views) sessionTitleViews.delete(key)
  })
  while (sessionTitleViews.size > SESSION_TITLE_VIEWS_MAX) {
    const oldest = sessionTitleViews.keys().next()
    if (oldest.done) break
    sessionTitleViews.delete(oldest.value)
  }
  return views
}

/**
 * Flush the index before reading it.
 *
 * Both index-backed sources read derived tables that trail persistence by an
 * idle drain. A result the user saw a moment ago — the thing `^` exists to
 * reach — could otherwise be missing from its own picker. Queue-only
 * (`backfill: false`): widening coverage into old history is the idle
 * scheduler's job and must not be paid for per keystroke.
 */
async function flushSearchIndex(): Promise<void> {
  const { drainSearchIndex } = await import("@/lib/chat/search/indexer")
  await drainSearchIndex(undefined, { backfill: false }).catch(() => undefined)
}

// ---------------------------------------------------------------------------
// History references: `@msg:`, `@prompt:`, `^`
// ---------------------------------------------------------------------------

/** How one history kind reads THIS device's database, whatever device it is. */
export interface LocalHistoryReference {
  search(
    query: string,
    ctx: EntityMentionContext
  ): Promise<EntityMentionCandidate[] | EntityMentionSearchPage>
  snapshot(id: string): Promise<string | null>
  fingerprint(id: string): Promise<string | null>
}

/**
 * Index rows a recent list reads, at most, before it says it stopped short.
 *
 * The newest rows can all belong to other workspaces, to the conversation being
 * composed in, or to conversations a list never offers. The list keeps paging
 * past them — this far, then it shows what it found and says older history was
 * not read, rather than claiming there is nothing.
 */
export const RECENT_REFERENCE_SCAN_BUDGET = 2_000

/** Rows read per page of a recent list, enough to fill it from one page usually. */
const RECENT_REFERENCE_PAGE = ENTITY_MENTION_RESULT_LIMIT * 3

/** A message `@msg:` may offer, with the conversation title and the excerpt it is listed under. */
interface ListableMessage {
  sessionId: string
  messageId: string
  role: string
  createdAt: number
  title: SessionReferenceTitle
  excerpt: string
}

function pickMessageKey(row: {
  sessionId: string
  messageId: string
  role: string
  createdAt: number
}): Pick<ListableMessage, "sessionId" | "messageId" | "role" | "createdAt"> {
  return {
    sessionId: row.sessionId,
    messageId: row.messageId,
    role: row.role,
    createdAt: row.createdAt,
  }
}

/**
 * The body a `@msg:` reference to each message would stage, whitespace
 * collapsed — keyed by message id, absent when there is nothing to stage.
 *
 * The search index matches more than a reference carries: a turn's reasoning,
 * the labels of what it referenced. A row found only through those staged
 * nothing (a reasoning-only turn) or something without the words the person
 * searched for, so the list is decided on this, not on the index text.
 */
async function referableMessageBodies(
  rows: readonly { sessionId: string; messageId: string }[]
): Promise<Map<string, string>> {
  if (rows.length === 0) return new Map()
  const [{ getDb }, { projectMessageBody }] = await Promise.all([
    import("@/lib/db/schema"),
    import("./message-reference"),
  ])
  const stored = await getDb().messages.bulkGet(rows.map((row) => row.messageId))
  const bodies = new Map<string, string>()
  for (const [index, message] of stored.entries()) {
    if (!message || message.sessionId !== rows[index]!.sessionId) continue
    const body = projectMessageBody(message.parts).replace(/\s+/g, " ").trim()
    if (body) bodies.set(message.id, body)
  }
  return bodies
}

/**
 * The search index, newest first, inside what a list was narrowed to.
 *
 * One conversation, when the list names one, is read as that conversation's
 * range of the index rather than a walk of everything newer down to it; a
 * period bounds either read. One page per call.
 */
export interface HistoryIndexReader {
  next(size: number): Promise<ChatSearchTextRow[]>
  /** The range is read out: a further `next` returns nothing. */
  readonly exhausted: boolean
  /**
   * Whether everything the range holds is in the index yet, for a list that
   * read the range out and must say whether older history is still coming.
   */
  complete(): Promise<boolean>
}

export function historyIndexReader(
  refine: EntityMentionRefinement | undefined,
  now: number = Date.now()
): HistoryIndexReader {
  const { after, before } = historyPeriodBounds(refine?.period, now)
  const sessionId = refine?.sourceSessionId
  let cursor: number | { createdAt: number; messageId: string } = before ?? Number.MAX_SAFE_INTEGER
  let offset = 0
  let exhausted = false
  // A message written between two offset reads moves the range down by one,
  // and the row it pushes across the page edge would be read twice.
  const seen = new Set<string>()
  return {
    get exhausted() {
      return exhausted
    },
    async next(size) {
      if (exhausted || size <= 0) return []
      const index = await import("@/lib/db/chat-search-text")
      let rows: ChatSearchTextRow[]
      if (sessionId) {
        rows = await index.readSessionChatSearchText(sessionId, {
          after,
          before,
          offset,
          limit: size,
        })
        offset += rows.length
        if (rows.length < size) exhausted = true
      } else {
        const page: ChatSearchTextRow[] = []
        let floor = false
        await index.scanOlderChatSearchText(cursor, (row) => {
          if (after !== undefined && row.createdAt < after) {
            floor = true
            return false
          }
          page.push(row)
          return page.length < size
        })
        if (floor || page.length < size) exhausted = true
        const last = page[page.length - 1]
        if (last) cursor = { createdAt: last.createdAt, messageId: last.messageId }
        rows = page
      }
      return rows.filter((row) => {
        if (seen.has(row.messageId)) return false
        seen.add(row.messageId)
        return true
      })
    },
    async complete() {
      const { getChatSearchState } = await import("@/lib/db/chat-search-text")
      const state = await getChatSearchState()
      if (state.complete) return true
      // The backfill projects newest first: once it has passed below the
      // period's floor, every row the range holds is in.
      return (
        after !== undefined && state.oldestProjectedAt !== null && state.oldestProjectedAt < after
      )
    },
  }
}

/** A `@msg:` list: its rows, what it covers, and whether another page has more. */
interface ListedMessages {
  rows: ListableMessage[]
  coverage?: EntityMentionCoverage
  more?: boolean
}

/**
 * Messages `@msg:` may offer, newest first, read off the index inside what the
 * list was narrowed to: the recent list, and a search inside one conversation.
 *
 * One conversation's rows are few enough to read in order; the ranked engine
 * would read the account's history and leave the rest out. Each row is kept
 * only when the reference would stage something with the words searched for
 * (see {@link referableMessageBodies}).
 */
async function walkListableMessages(
  ctx: EntityMentionContext,
  needle: string
): Promise<ListedMessages> {
  const buildSnippet = needle ? (await import("@/lib/chat/search/snippet")).buildSnippet : null
  const limit = refinedLimit(ctx)
  const budget = RECENT_REFERENCE_SCAN_BUDGET * refinedPageCount(ctx)
  const speaker = ctx.refine?.speaker
  const reader = historyIndexReader(ctx.refine)
  const shown: ListableMessage[] = []
  let examined = 0
  // One row past the page is what says whether another page has anything.
  while (shown.length <= limit && !reader.exhausted && examined < budget) {
    ctx.signal?.throwIfAborted()
    const page = await reader.next(Math.min(RECENT_REFERENCE_PAGE, budget - examined))
    examined += page.length
    const wanted = page.filter(
      (row) =>
        (!speaker || row.role === speaker) && (!needle || row.text.toLowerCase().includes(needle))
    )
    if (wanted.length === 0) continue
    const titles = await listableSessionReferences(
      wanted.map((row) => row.sessionId),
      ctx,
      true
    )
    const bodies = await referableMessageBodies(wanted.filter((row) => titles.has(row.sessionId)))
    for (const row of wanted) {
      const title = titles.get(row.sessionId)
      const body = bodies.get(row.messageId)
      if (!title || !body || shown.length > limit) continue
      if (needle && !body.toLowerCase().includes(needle)) continue
      shown.push({
        ...pickMessageKey(row),
        title,
        excerpt: buildSnippet ? buildSnippet(body, needle).text : body,
      })
    }
  }
  const rows = shown.slice(0, limit)
  if (shown.length > limit) return { rows, more: true }
  // Stopped at the read budget: older history was not read, and another page
  // reads further.
  if (!reader.exhausted) return { rows, coverage: "partial", more: true }
  return (await reader.complete()) ? { rows } : { rows, coverage: "indexing" }
}

/**
 * Engine hits `@msg:` may offer: in a listable conversation, and with the
 * words searched for in what the reference would stage.
 *
 * The engine is asked for twice the page, because a hit that matched only a
 * turn's reasoning or a reference label is dropped here; when that leaves the
 * page short of a full engine answer, the list says it is partial. The
 * speaker and the period are the engine's own `roles`, `after` and `before`,
 * applied before its limit.
 */
async function searchListableMessages(
  query: string,
  ctx: EntityMentionContext
): Promise<ListedMessages> {
  const [{ searchChatHistory }, { pendingSearchRows }, { buildSnippet }] = await Promise.all([
    import("@/lib/chat/search/engine"),
    import("@/lib/chat/search/pending-rows"),
    import("@/lib/chat/search/snippet"),
  ])
  const limit = refinedLimit(ctx)
  const asked = (limit + 1) * 2
  const speaker = ctx.refine?.speaker
  const outcome = await searchChatHistory(
    {
      query,
      limit: asked,
      ...(ctx.projectId ? { projectId: ctx.projectId, includeUnscoped: true } : {}),
      // Left out by the engine, before its limit: filtered afterwards, a
      // busy current conversation took every slot and the page came back
      // empty while matches elsewhere existed.
      ...(ctx.sessionId ? { excludeSessionIds: [ctx.sessionId] } : {}),
      // One hit per conversation would hide the second half of an exchange
      // in the very conversation the user is aiming at — the opposite of
      // what a message-level reference is for.
      collapseBySession: false,
      includeScopedAsides: true,
      ...(speaker ? { roles: [speaker] } : {}),
      ...historyPeriodBounds(ctx.refine?.period),
    },
    { pendingRows: pendingSearchRows, ...(ctx.signal ? { signal: ctx.signal } : {}) }
  )
  const needle = query.trim().toLowerCase()
  const bodies = await referableMessageBodies(outcome.results)
  const referable = outcome.results.filter((hit) =>
    bodies.get(hit.messageId)?.toLowerCase().includes(needle)
  )
  const titles = await listableSessionReferences(
    referable.map((hit) => hit.sessionId),
    ctx,
    true
  )
  const shown: ListableMessage[] = []
  for (const hit of referable) {
    const title = titles.get(hit.sessionId)
    if (!title || shown.length > limit) continue
    shown.push({
      ...pickMessageKey(hit),
      title,
      excerpt: buildSnippet(bodies.get(hit.messageId)!, needle).text,
    })
  }
  const rows = shown.slice(0, limit)
  // The engine stopped before it ran out: another page asks it for more.
  const stoppedEarly = outcome.moreOlderHistory || outcome.results.length >= asked
  // A full page needs no note: more matches are the person's cue to narrow
  // the query or ask for more. A short one that stopped early does.
  const coverage: EntityMentionCoverage | undefined = outcome.indexIncomplete
    ? "indexing"
    : rows.length < limit && stoppedEarly
      ? "partial"
      : undefined
  const more = shown.length > limit || stoppedEarly
  return { rows, ...(coverage ? { coverage } : {}), ...(more ? { more } : {}) }
}

/**
 * How each history list can be narrowed on the device that holds the history.
 * A prompt is always the person's own words, so `@prompt:` has no speaker.
 */
const HISTORY_REFINEMENTS: Record<HistoryReferenceKind, readonly EntityMentionRefinementKind[]> = {
  message: ["source", "speaker", "period"],
  prompt: ["source", "period"],
  result: ["source", "period"],
}

const LOCAL_HISTORY_REFERENCES: Record<HistoryReferenceKind, LocalHistoryReference> = {
  message: {
    // `search`, not `load`: the corpus here is every message in the account.
    // The ADR-0099 engine already holds a resident, tuned index of exactly that
    // — and until now nothing in the composer used it, so `@chat:` could only
    // match a conversation by its TITLE. Finding the conversation where a thing
    // was discussed is the whole reason a person reaches for a reference.
    async search(query, ctx) {
      const { messageRefId } = await import("./message-reference")

      // Short queries do not reach the engine: one letter would scan the whole
      // resident haystack. The empty-query case is not a search at all — it is
      // "the most recent messages", which the index answers directly.
      if (query.length > 0 && query.length < CONTENT_SEARCH_MIN_QUERY) return []

      await flushSearchIndex()

      // The recent list, and a search inside one conversation, read the index
      // in order; a search of the whole history asks the ranked engine.
      const listed =
        query.length === 0 || ctx.refine?.sourceSessionId
          ? await walkListableMessages(ctx, query.trim().toLowerCase())
          : await searchListableMessages(query, ctx)
      return {
        candidates: listed.rows.map((row) =>
          messageCandidate({
            sessionId: row.sessionId,
            messageId: row.messageId,
            sessionTitle: row.title.title,
            referenceTitle: row.title.referenceTitle,
            role: row.role,
            createdAt: row.createdAt,
            excerpt: row.excerpt,
            refId: messageRefId(row.sessionId, row.messageId),
          })
        ),
        ...(listed.coverage ? { coverage: listed.coverage } : {}),
        ...(listed.more ? { more: true } : {}),
      }
    },
    async snapshot(id) {
      const { readMessageReference, parseMessageRefId } = await import("./message-reference")
      const parsed = parseMessageRefId(id)
      if (!parsed) return null
      return (await readMessageReference(parsed))?.text ?? null
    },
    async fingerprint(id) {
      const { messageRowFingerprint, parseMessageRefId } = await import("./message-reference")
      const parsed = parseMessageRefId(id)
      if (!parsed) return null
      const { getDb } = await import("@/lib/db/schema")
      const row = await getDb().messages.get(parsed.messageId)
      if (!row || row.sessionId !== parsed.sessionId) return null
      // A message row has no version column, so a digest of its parts stands in.
      // It used to be their serialized LENGTH, which missed the edit people make
      // most — correcting a word.
      return messageRowFingerprint(row)
    },
  },
  prompt: {
    // `@msg:`'s engine with the role filter on, plus the authorship check the
    // `user` role cannot make by itself — see `prompt-reference.ts`. The floor
    // and the flush are the same as `@msg:` for the same reasons.
    async search(query, ctx) {
      if (query.length > 0 && query.length < CONTENT_SEARCH_MIN_QUERY) return []
      await flushSearchIndex()
      const { searchOwnPrompts } = await import("./prompt-reference")
      return searchOwnPrompts(query, ctx)
    },
    async snapshot(id) {
      const { promptReferenceText } = await import("./prompt-reference")
      return promptReferenceText(id)
    },
    async fingerprint(id) {
      const { promptFingerprint } = await import("./prompt-reference")
      return promptFingerprint(id)
    },
  },
  result: {
    async search(query, ctx) {
      const { RESULT_SCAN_LIMIT, searchChatResultPage } = await import("@/lib/db/chat-result-index")
      await flushSearchIndex()
      // Workspace and listability are decided inside the walk, page by page:
      // filtered after a fixed-size read, newer results from other workspaces
      // or from conversations the picker never offers filled the read and hid
      // the one result that was eligible. A pre-isolation row
      // (`projectId: ""`) stays reachable from every workspace.
      const limit = refinedLimit(ctx)
      const { after, before } = historyPeriodBounds(ctx.refine?.period)
      const sessionId = ctx.refine?.sourceSessionId
      const page = await searchChatResultPage({
        needle: query,
        // One row past the page says whether another page has anything.
        limit: limit + 1,
        scanLimit: RESULT_SCAN_LIMIT * refinedPageCount(ctx),
        ...(after !== undefined ? { after } : {}),
        ...(before !== undefined ? { before: { createdAt: before, resultId: "" } } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(ctx.signal ? { signal: ctx.signal } : {}),
        accept: async (rows) => {
          const scoped = rows.filter(
            (r) => !ctx.projectId || !r.projectId || r.projectId === ctx.projectId
          )
          const listed = await listedSessionIds(
            scoped.map((r) => r.sessionId),
            { projectId: ctx.projectId ?? null }
          )
          return scoped.filter((r) => listed.has(r.sessionId))
        },
      })
      const coverage = resultCoverage(page.shortfall)
      const more = page.rows.length > limit || page.shortfall === "scan-budget"
      return {
        candidates: page.rows.slice(0, limit).map((r) => ({
          entityKind: "result" as const,
          // The row id already encodes its message and part; carrying it whole
          // is what lets `snapshot` re-read the live body instead of trusting
          // the preview it was listed with.
          id: r.resultId,
          title: r.title,
          subtitle: `${r.toolName} · ${formatResultSize(r.bytes)} · ${r.preview}`.slice(0, 200),
          href: `/?session=${encodeURIComponent(r.sessionId)}&message=${encodeURIComponent(r.messageId)}`,
          sourceSessionId: r.sessionId,
          searchText: r.searchText,
        })),
        ...(coverage ? { coverage } : {}),
        ...(more ? { more } : {}),
      }
    },
    async snapshot(id) {
      const { resultBodyText } = await import("./result-reference")
      return resultBodyText(id)
    },
    async fingerprint(id) {
      // A digest of the body. A tool result is immutable once its turn
      // finishes, so the changes worth catching are the message being deleted,
      // edited, or its parts reordered — all of which move this. (It was the
      // body's length, which a same-length edit slipped past.)
      const [{ resultBodyText }, { contentFingerprint }] = await Promise.all([
        import("./result-reference"),
        import("./content-fingerprint"),
      ])
      const body = await resultBodyText(id)
      return body === null ? null : contentFingerprint(body)
    },
  },
}

/**
 * The history kind's read of this device's own database.
 *
 * What a host answers a paired device with (`host-reference-rpc.ts`), called
 * directly rather than through the registered source so the host never asks
 * itself whether to ask a host.
 */
export function localHistoryReference(kind: HistoryReferenceKind): LocalHistoryReference {
  return LOCAL_HISTORY_REFERENCES[kind]
}

/**
 * A host's candidate with the labels a staged reference carries.
 *
 * The wire carries a row's labels as its owner reads them: the conversation
 * title of a `@msg:` row, the subtitle naming a `@prompt:` row's conversation.
 * What a staged chip carries instead is decided here, by this device, with
 * the same rule the host applies to its own rows.
 */
async function withReferenceLabels(c: EntityMentionCandidate): Promise<EntityMentionCandidate> {
  const label =
    c.entityKind === "message" && c.referenceTitle === undefined
      ? ("referenceTitle" as const)
      : c.entityKind === "prompt" && c.subtitle && c.referenceSubtitle === undefined
        ? ("referenceSubtitle" as const)
        : null
  if (!label) return c
  const { preparePersonalDerivedHistory } = await import("@/lib/execution/personal-visibility")
  const view = await preparePersonalDerivedHistory(
    undefined,
    [{ id: c.id, text: label === "referenceTitle" ? c.title : c.subtitle! }],
    {
      sessionId: c.sourceSessionId,
      legacyOwnerArtifact: true,
    }
  )
  return { ...c, [label]: view.messages[0].text }
}

/**
 * A history source that reads where the history actually is.
 *
 * On the host — the desktop, the headless Node backend, a standalone browser — that
 * is this database. A paired phone or browser syncs only the recent end of each
 * conversation, so searching its copy would miss most of what `@msg:` exists to
 * find, and a record picked from the host's results may not be here at all.
 * There the source asks the host (`host-references.ts`) and falls back to the
 * copy only when the host cannot answer.
 */
function historyReferenceSource(
  kind: HistoryReferenceKind,
  prefix: string,
  shortcut?: string
): EntityMentionSource {
  const local = LOCAL_HISTORY_REFERENCES[kind]
  return {
    entityKind: kind,
    prefix,
    ...(shortcut ? { shortcut } : {}),
    async refinements() {
      // A paired device's search is the host's, and its request carries no
      // refinement yet (`session_reference_search`): offering the controls
      // there would narrow nothing while saying it did.
      const { historyReferencesLiveOnHost } = await import("./host-references")
      return historyReferencesLiveOnHost() ? [] : HISTORY_REFINEMENTS[kind]
    },
    async search(query, ctx) {
      const { searchHistoryReferences } = await import("./host-references")
      const result = await searchHistoryReferences(kind, query, ctx, local)
      if (kind === "result") return result
      const candidates =
        kind === "message"
          ? result.candidates.filter((c) => !ctx.sessionId || c.sourceSessionId !== ctx.sessionId)
          : result.candidates
      return {
        ...result,
        candidates: await Promise.all(candidates.map((c) => withReferenceLabels(c))),
      }
    },
    async snapshot(candidate) {
      const { snapshotHistoryReference } = await import("./host-references")
      return snapshotHistoryReference(kind, candidate.id, local)
    },
    async fingerprint(candidate) {
      const { fingerprintHistoryReference } = await import("./host-references")
      return fingerprintHistoryReference(kind, candidate.id, local)
    },
    async capture(candidate) {
      const { captureHistoryReference } = await import("./host-references")
      return captureHistoryReference(kind, candidate.id, local)
    },
  }
}

// ---------------------------------------------------------------------------
// Built-in sources
// ---------------------------------------------------------------------------

function registerBuiltinEntityMentionSources(): void {
  registerEntityMentionSource({
    entityKind: "memory",
    prefix: "memory:",
    async load(ctx) {
      const { listMemories } = await import("@/lib/db/memories")
      // `status: "active"` and nothing else: an invalidated or superseded
      // memory is exactly the material a user must not accidentally re-assert.
      const rows = await listMemories({
        status: "active",
        ...(ctx.projectId ? { projectId: ctx.projectId } : {}),
      })
      return rows.map((m) => ({
        entityKind: "memory" as const,
        id: m.id,
        // A memory has no title — its text IS the statement, so the first
        // line stands in and the row shows the scope beside it.
        title: m.text.split("\n")[0]?.slice(0, 120) || m.id,
        subtitle: `${m.type} · ${m.scope}`,
        href: "/memory",
        searchText: haystack(m.text, m.type, m.scope, m.tags.join(" ")),
      }))
    },
    async snapshot(candidate) {
      const { getMemory } = await import("@/lib/db/memories")
      const row = await getMemory(candidate.id)
      return row ? row.text : null
    },
    async fingerprint(candidate) {
      const { getMemory } = await import("@/lib/db/memories")
      const row = await getMemory(candidate.id)
      // The status too, not just the timestamp: a memory that was invalidated
      // is exactly the material a staged chip must stop asserting.
      return row ? `${row.updatedAt}:${row.status}` : null
    },
  })

  registerEntityMentionSource({
    entityKind: "issue",
    prefix: "issue:",
    async load(ctx) {
      const { listIssues } = await import("@/lib/db/issues")
      const rows = await listIssues(ctx.projectId ? { projectId: ctx.projectId } : {})
      return rows.map((issue) => ({
        entityKind: "issue" as const,
        id: issue.id,
        title: issue.title,
        subtitle: `${issue.identifier} · ${issue.status}`,
        href: `/issues?id=${encodeURIComponent(issue.id)}`,
        // The identifier is what people actually type (`COG-14`), so it has
        // to be in the haystack even though it is not the title.
        searchText: haystack(issue.identifier, issue.title, issue.description, issue.status),
      }))
    },
    async snapshot(candidate) {
      const { getIssue } = await import("@/lib/db/issues")
      const issue = await getIssue(candidate.id)
      if (!issue) return null
      const lines = [
        `${issue.identifier}: ${issue.title}`,
        `Status: ${issue.status} · Priority: ${issue.priority}`,
      ]
      if (issue.description?.trim()) lines.push("", issue.description.trim())
      return lines.join("\n")
    },
    async fingerprint(candidate) {
      const { getIssue } = await import("@/lib/db/issues")
      const issue = await getIssue(candidate.id)
      return issue ? String(issue.updatedAt) : null
    },
  })

  registerEntityMentionSource({
    entityKind: "plan",
    prefix: "plan:",
    async load(ctx) {
      const { listAllPlans } = await import("@/lib/db/plans")
      const rows = await listAllPlans(200, ctx.projectId ?? undefined)
      return rows.map((plan) => ({
        entityKind: "plan" as const,
        id: plan.id,
        title: plan.title,
        subtitle: `${plan.status} · ${plan.completedSteps}/${plan.totalSteps}`,
        searchText: haystack(plan.title, plan.description, plan.status),
      }))
    },
    async snapshot(candidate) {
      const { getPlan } = await import("@/lib/db/plans")
      const plan = await getPlan(candidate.id)
      if (!plan) return null
      const lines = [
        `Plan: ${plan.title}`,
        `Status: ${plan.status} (${plan.completedSteps}/${plan.totalSteps} steps done)`,
      ]
      if (plan.description?.trim()) lines.push("", plan.description.trim())
      if (plan.steps.length > 0) {
        lines.push("", "Steps:")
        // Numbered with the status in front: a bare list of titles loses the
        // one thing the agent needs, which is where the plan actually stopped.
        plan.steps.forEach((step, index) => {
          lines.push(`${index + 1}. [${step.status}] ${step.title}`)
        })
      }
      return lines.join("\n")
    },
    async fingerprint(candidate) {
      const { getPlan } = await import("@/lib/db/plans")
      const plan = await getPlan(candidate.id)
      // Step progress as well as the timestamp: a plan advances by steps, and
      // that is the change a staged copy most needs to admit to.
      return plan ? `${plan.updatedAt}:${plan.completedSteps}/${plan.totalSteps}` : null
    },
  })

  registerEntityMentionSource({
    entityKind: "session",
    prefix: "chat:",
    // Every conversation, matched on its stored title; only the rows about to
    // be shown read their history to learn the titles they are shown and staged
    // under (`present`). Reading it for every conversation on each pick was the
    // whole account's history per panel open.
    async load(ctx) {
      const { listSessions } = await import("@/lib/db/sessions")
      const listed = await listableReferenceSessions(await listSessions(), ctx, true)
      return listed.map((entry) => {
        const { session, parent } = entry
        const candidate: EntityMentionCandidate = {
          entityKind: "session",
          id: session.id,
          title: session.title || session.id,
          subtitle: new Date(session.updatedAt).toISOString().slice(0, 10),
          href: `/?session=${encodeURIComponent(session.id)}`,
          searchText: haystack(session.title, parent?.title, session.id),
        }
        listedSessions.set(candidate, entry)
        return candidate
      })
    },
    async present(candidates) {
      const shown = await Promise.all(
        candidates.map(async (candidate) => {
          const entry = listedSessions.get(candidate)
          const presented = entry ? await presentReferenceSession(entry) : null
          if (!presented) return null
          return {
            ...candidate,
            title: presented.title,
            referenceTitle: presented.referenceTitle,
            searchText: haystack(presented.title, candidate.id),
          }
        })
      )
      return shown.filter((c): c is NonNullable<typeof c> => c !== null)
    },
    async snapshot(candidate) {
      const { getSessionTranscriptText } = await import("./entity-transcript")
      return getSessionTranscriptText(candidate.id)
    },
    async fingerprint(candidate) {
      const { getSession } = await import("@/lib/db/sessions")
      const row = await getSession(candidate.id)
      if (!row) return null
      // `transcriptRevision` is the monotonic lineage counter the transcript
      // already maintains, so it moves on exactly the writes that change what
      // the snapshot would say. `updatedAt` alone moves on a rename too.
      return `${row.transcriptRevision ?? 0}:${row.updatedAt}`
    },
  })

  // `@msg:`, `@prompt:` and `^` read conversation HISTORY, which is the one
  // corpus a paired device holds only a fragment of — see
  // `historyReferenceSource` below.
  registerEntityMentionSource(historyReferenceSource("message", "msg:"))
  registerEntityMentionSource(historyReferenceSource("prompt", "prompt:"))
  // `^` — the one shortcut character. Reusing a result is the reference
  // people reach for mid-sentence and most often want from the LAST few
  // turns, and `@result:` is eight characters before the first candidate
  // appears. Same source, second door: the panel, the staging path and the
  // prompt block are all the namespace's.
  registerEntityMentionSource(historyReferenceSource("result", "result:", "^"))

  registerEntityMentionSource({
    entityKind: "teammate",
    prefix: "teammate:",
    async load(ctx) {
      // The agent-team store, the same read `ctx.team` and the Squad surfaces
      // use, so there is no second notion of "every teammate". Persisted, so
      // this works on a phone and in a plain browser like the Dexie sources.
      const { useAgentTeamStore } = await import("@/stores/squads/agent-team-store/store")
      const state = useAgentTeamStore.getState()
      const squads = state.teams
      return Object.values(state.teammates)
        .filter((member) => {
          const squad = squads[member.teamId]
          if (!squad) return false
          // Same workspace rule as every other scoped source: a Squad with no
          // project is shared, not foreign.
          return !ctx.projectId || !squad.projectId || squad.projectId === ctx.projectId
        })
        .map((member) => {
          const squad = squads[member.teamId]
          const role = member.config?.specialization || member.role
          return {
            entityKind: "teammate" as const,
            id: member.id,
            title: member.name,
            // The Squad, because two Squads routinely both have a "Reviewer"
            // and the name alone cannot tell them apart.
            subtitle: squad ? `${squad.name} · ${role}` : role,
            href: squad ? `/squads?id=${encodeURIComponent(squad.id)}` : undefined,
            searchText: haystack(member.name, member.description, role, squad?.name, member.id),
          }
        })
    },
    async snapshot(candidate) {
      const { useAgentTeamStore } = await import("@/stores/squads/agent-team-store/store")
      const member = useAgentTeamStore.getState().teammates[candidate.id]
      if (!member) return null
      // What the teammate IS, in the order a reader needs it. The spawn prompt
      // last because it is the longest and the most instruction-shaped.
      return [
        `${member.name} (${member.config?.specialization || member.role})`,
        member.description,
        member.spawnPrompt,
      ]
        .filter((line): line is string => Boolean(line && line.trim()))
        .join("\n\n")
    },
    async fingerprint(candidate) {
      const { useAgentTeamStore } = await import("@/stores/squads/agent-team-store/store")
      const member = useAgentTeamStore.getState().teammates[candidate.id]
      if (!member) return null
      // A teammate row carries no `updatedAt`, so the fingerprint is the body
      // itself: the fields a snapshot reads are exactly the ones whose change
      // must make a staged chip stale.
      return [
        member.name,
        member.role,
        member.config?.specialization ?? "",
        member.description ?? "",
        member.spawnPrompt ?? "",
      ].join("\u0000")
    },
  })

  registerEntityMentionSource({
    entityKind: "artifact",
    prefix: "artifact:",
    async load(ctx) {
      // Artifacts live in the persisted Zustand store, not in Dexie — reading
      // `useArtifactStore.getState()` is the same access the plugin Artifact
      // API uses, so there is no second notion of "every artifact".
      const { useArtifactStore } = await import("@/stores/artifact/artifact-store")
      const rows = Object.values(useArtifactStore.getState().artifacts)
      return rows
        .filter((a) => !ctx.projectId || !a.projectId || a.projectId === ctx.projectId)
        .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
        .map((a) => ({
          entityKind: "artifact" as const,
          id: a.id,
          title: a.title,
          subtitle: a.language ? `${a.type} · ${a.language}` : a.type,
          searchText: haystack(a.title, a.type, a.language),
        }))
    },
    async snapshot(candidate) {
      const { useArtifactStore } = await import("@/stores/artifact/artifact-store")
      const artifact = useArtifactStore.getState().artifacts[candidate.id]
      return artifact ? artifact.content : null
    },
    async fingerprint(candidate) {
      const { useArtifactStore } = await import("@/stores/artifact/artifact-store")
      const artifact = useArtifactStore.getState().artifacts[candidate.id]
      return artifact ? String(artifact.updatedAt) : null
    },
  })

  // Canvas documents share the artifact store; a standalone document (made in
  // the Canvas guild or from Files, ADR-0200) belongs to no conversation and
  // is scoped by workspace only, like an artifact.
  registerEntityMentionSource({
    entityKind: "canvas",
    prefix: "canvas:",
    async load(ctx) {
      const { useArtifactStore } = await import("@/stores/artifact/artifact-store")
      const rows = Object.values(useArtifactStore.getState().canvasDocuments)
      return rows
        .filter((d) => !ctx.projectId || !d.projectId || d.projectId === ctx.projectId)
        .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
        .map((d) => ({
          entityKind: "canvas" as const,
          id: d.id,
          title: d.title,
          subtitle: d.language ? `${d.type} · ${d.language}` : d.type,
          searchText: haystack(d.title, d.type, d.language),
        }))
    },
    async snapshot(candidate) {
      const { useArtifactStore } = await import("@/stores/artifact/artifact-store")
      const doc = useArtifactStore.getState().canvasDocuments[candidate.id]
      return doc ? doc.content : null
    },
    async fingerprint(candidate) {
      const { useArtifactStore } = await import("@/stores/artifact/artifact-store")
      const doc = useArtifactStore.getState().canvasDocuments[candidate.id]
      return doc ? String(new Date(doc.updatedAt).getTime()) : null
    },
  })
}

/** Test-only: restore the registry to exactly the built-in set. */
export function __resetEntityMentionSourcesForTests(): void {
  sources.clear()
  // The caches are keyed by entity kind, so a re-registered source would
  // otherwise inherit the previous registration's candidate list.
  invalidateEntityMentionCaches()
  registerBuiltinEntityMentionSources()
}

registerBuiltinEntityMentionSources()
