// Bridges the existing single-export renderer to a share payload: fetch the
// session's messages, render in the chosen format, wrap as a SharePayload.
// Reuses `renderSingleExport` verbatim so shared output matches downloaded output.
//
// Before rendering, the conversation's private `cognia-media:` references are
// resolved (`./chat-media`): small images are inlined, larger media travel as
// the share's encrypted files (ADR-0222). A downloaded export keeps them as
// they are — it stays on this device, where they resolve.

import * as personalSinkHost from "@/lib/execution/personal-sink"
import { loadExportLabels } from "@/lib/export/labels"
import { renderSingleExport, type SingleExportFormat } from "@/lib/export/single"
import { getDb } from "@/lib/db/schema"
import { resolveThemeWallpaper } from "@/lib/export/html/theme-wallpaper"
import { buildQuoteCardHtml } from "@/lib/export/html/quote-card"
import { chatExportPayload, quoteCardPayload } from "./payload"
import { materializeChatShareMedia } from "./chat-media"
import type { ShareBuild } from "./client"
import type { SharePayload } from "./types"
import type { ChatSession, StoredMessage } from "@cognia/agent-config-types"
import type { ThemeId, ThemeTokens } from "@/lib/export/html/syntax-themes"
import { resolveSessionTwinProvenance } from "@/lib/twin/export-provenance"
import { assertSharedSessionExport } from "@/lib/collab/shared-session-access"
import {
  effectivePersonalMarks,
  withholdForReaders,
} from "@cognia/plugin-contract/types/execution/personal-visibility"
import { readRunPersonalTaint, recordPersonalSinkReceipt } from "@/lib/execution/personal-sink"
import {
  mergePersonalMarks,
  type PersonalMarkV1,
} from "@cognia/plugin-contract/types/execution/acting-identity"
import { bindPersonalShareSnapshot } from "./personal-snapshot"
import { stripPromptPreambleFromParts } from "@/lib/chat/prompt-preamble"
import { visibleThread } from "@/lib/chat/branch-visibility"

/** Granular public-audience content scope; every detail toggle defaults to off. */
export interface PublicChatShareScope {
  /** Include assistant reasoning / thinking blocks. Default false. */
  includeReasoning?: boolean
  /** Include raw tool inputs, outputs, errors, subagent logs, and attached turn context. Default false. */
  includeToolDetails?: boolean
  /** Include basic conversation metadata (model, kind, timestamps). Default false. */
  includeMetadata?: boolean
  /** Include system prompt and working directory inside metadata. Default false. */
  includeSessionConfig?: boolean
}

export const DEFAULT_PUBLIC_CHAT_SHARE_SCOPE: Required<PublicChatShareScope> = {
  includeReasoning: false,
  includeToolDetails: false,
  includeMetadata: false,
  includeSessionConfig: false,
}

export interface BuildChatShareArgs extends PublicChatShareScope {
  format: SingleExportFormat
  session: ChatSession
  theme?: ThemeId
  customTheme?: ThemeTokens
  includeTimestamps?: boolean
  includeTokens?: boolean
  /** Lay the theme's real wallpaper behind the export (HTML/animated only). */
  withWallpaper?: boolean
  /** JSONL formats only — include every regeneration branch (see `renderSingleExport`). */
  includeAllBranches?: boolean
}

const PUBLIC_SOURCE_ORIGINS = new Set(["anthropic", "cognia-web"])
const TOOL_DETAIL_PART_TYPES = new Set([
  "dynamic-tool",
  "data-tool-summary",
  "source-document",
  "subagent",
  "agent-team-dispatch",
  "squad-run",
  "squad-gate",
  "verification-verdict",
  "grounding",
])
const SAFE_PUBLIC_DATA_PART_TYPES = new Set(["data-commentary", "data-shared-withheld"])

function sanitizePublicPart(
  part: StoredMessage["parts"][number],
  scope: { includeReasoning: boolean; includeToolDetails: boolean }
): StoredMessage["parts"][number] | null {
  if (!part || typeof part !== "object") return part
  const record = part as Record<string, unknown>
  const type = typeof record.type === "string" ? record.type : ""
  if (type === "reasoning" && !scope.includeReasoning) return null
  if (
    !scope.includeToolDetails &&
    (type.startsWith("tool-") ||
      TOOL_DETAIL_PART_TYPES.has(type) ||
      (type.startsWith("data-") && !SAFE_PUBLIC_DATA_PART_TYPES.has(type)))
  ) {
    return null
  }
  const {
    providerMetadata: _pm,
    callProviderMetadata: _cpm,
    rawInput: _ri,
    rawOutput: _ro,
    ...cleaned
  } = record
  if (type === "sources" && Array.isArray(cleaned.sources)) {
    const publicSources = cleaned.sources.filter(
      (item): item is Record<string, unknown> =>
        typeof item === "object" &&
        item !== null &&
        PUBLIC_SOURCE_ORIGINS.has(String((item as { origin?: unknown }).origin ?? ""))
    )
    if (publicSources.length === 0) return null
    return { ...cleaned, sources: publicSources } as unknown as StoredMessage["parts"][number]
  }
  return cleaned as unknown as StoredMessage["parts"][number]
}

/** Strict session-field whitelist for anonymous public shares. */
export function projectPublicShareSession(
  session: ChatSession,
  scope: PublicChatShareScope = DEFAULT_PUBLIC_CHAT_SHARE_SCOPE
): ChatSession {
  const out: Record<string, unknown> = {
    id: session.id,
    title: session.title,
  }
  if (session.createdAt !== undefined) out.createdAt = session.createdAt
  if (session.updatedAt !== undefined) out.updatedAt = session.updatedAt
  if (session.activeBranchByGroup !== undefined) {
    out.activeBranchByGroup = session.activeBranchByGroup
  }
  if (scope.includeMetadata) {
    if (session.kind !== undefined) out.kind = session.kind
    if (session.model !== undefined) out.model = session.model
  }
  if (scope.includeSessionConfig) {
    if (session.systemPrompt !== undefined) out.systemPrompt = session.systemPrompt
    if (session.workingDir !== undefined) out.workingDir = session.workingDir
  }
  return out as unknown as ChatSession
}

/**
 * Strip sender/actor identity, private metadata, provider metadata, and
 * non-selected technical details (reasoning, tool calls, attached context)
 * before a conversation is rendered for a public audience.
 */
export function projectPublicShareMessages(
  messages: readonly StoredMessage[],
  scope: PublicChatShareScope & {
    includeTokens?: boolean
    forceStripPromptPreamble?: boolean
  } = DEFAULT_PUBLIC_CHAT_SHARE_SCOPE
): StoredMessage[] {
  const includeReasoning = scope.includeReasoning === true
  const includeToolDetails = scope.includeToolDetails === true
  const includeTokens = scope.includeTokens === true
  const stripPreamble = scope.forceStripPromptPreamble === true || !includeToolDetails

  return messages.map((message) => {
    const raw = message as unknown as Record<string, unknown>
    // Strict whitelist of safe public message fields (never leaks senderId,
    // senderKind, collaboration, turnKey, runId, projectId, or future actor fields).
    const next: Record<string, unknown> = {}
    for (const key of ["id", "sessionId", "role", "createdAt"] as const) {
      if (key in raw) next[key] = raw[key]
    }
    const rawParts = raw.parts
    if (Array.isArray(rawParts)) {
      const baseParts = stripPreamble
        ? stripPromptPreambleFromParts(rawParts as StoredMessage["parts"])
        : rawParts
      next.parts = (baseParts as StoredMessage["parts"])
        .map((part) => sanitizePublicPart(part, { includeReasoning, includeToolDetails }))
        .filter((part): part is StoredMessage["parts"][number] => part !== null)
    }

    const rawMetadata = raw.metadata
    if (rawMetadata && typeof rawMetadata === "object") {
      const metaObj = rawMetadata as Record<string, unknown>
      const isWithheld =
        Array.isArray(metaObj.personalMarks) &&
        metaObj.personalMarks.some(
          (mark) =>
            typeof mark === "object" &&
            mark !== null &&
            (mark as { source?: unknown }).source === "withheld"
        )
      const safeMeta: Record<string, unknown> = {}
      for (const key of ["branchGroupId", "branchIndex", "branchOwnerId"] as const) {
        if (metaObj[key] !== undefined) safeMeta[key] = metaObj[key]
      }
      if (includeTokens && !isWithheld && metaObj.usage !== undefined) {
        safeMeta.usage = metaObj.usage
      }
      if (Object.keys(safeMeta).length > 0) {
        next.metadata = safeMeta
      }
    }

    return next as unknown as StoredMessage
  })
}

export interface MultiChatShareCopy {
  count: string
  navigationLabel: string
  previous: string
  next: string
  frameTitle: string
}

export interface BuildMultiChatShareArgs extends Omit<
  BuildChatShareArgs,
  "format" | "session" | "includeTokens" | "includeAllBranches"
> {
  sessions: ChatSession[]
  title: string
  copy: MultiChatShareCopy
  lang?: string
}

/**
 * The messages a share publishes. Decided once, before the transcript, its
 * provenance and its attachments are derived: a reply or an edited question on
 * a branch the owner is not looking at must reach none of them. Only the JSONL
 * formats can carry every branch, and only when asked to.
 */
function publishedMessages(
  session: ChatSession,
  messages: StoredMessage[],
  allBranches = false
): StoredMessage[] {
  return allBranches ? messages : visibleThread(messages, session.activeBranchByGroup ?? {})
}

/** Recheck source authority without rerendering an already previewed snapshot. */
export async function assertChatShareAccess(sessions: readonly ChatSession[]): Promise<void> {
  // Selection can include many sessions; bound authorization fan-out rather
  // than opening one request per selected conversation at once.
  for (let offset = 0; offset < sessions.length; offset += 8) {
    await Promise.all(
      sessions.slice(offset, offset + 8).map((session) => assertSharedSessionExport(session))
    )
  }
}

async function anonymousChatPrivacy(session: ChatSession, messages: StoredMessage[]) {
  const db = getDb()
  const { resolveAuthoritativeSessionMessages } =
    await import("@/lib/export/resolve-session-messages")
  const unverifiedMark = {
    person: { kind: "service" as const, ref: "unverified-personal-history" },
    source: "unverified-share-title",
    markedAt: 0,
  }
  const sourceMarks: PersonalMarkV1[][] = []
  const seen = new Set<string>()
  let sourceSession: ChatSession | undefined = session
  let sourceMessages = messages
  while (sourceSession) {
    if (seen.has(sourceSession.id) || seen.size >= 32) {
      sourceMarks.push([unverifiedMark])
      break
    }
    seen.add(sourceSession.id)
    const runs = await db.executionRuns.where("sessionId").equals(sourceSession.id).toArray()
    const sourceId = sourceSession.id
    const taints = await Promise.all(
      runs.map((run) => readRunPersonalTaint({ sessionId: sourceId, executionRunId: run.id }))
    )
    sourceMarks.push(
      ...sourceMessages.map((message) => effectivePersonalMarks(message, sourceSession!, {})),
      effectivePersonalMarks({}, sourceSession, {}),
      ...taints.map((taint) => (taint.verified ? taint.marks : [...taint.marks, unverifiedMark]))
    )
    const parentId: string | undefined =
      sourceSession.attachedChild?.parentSessionId ??
      (sourceSession.branchSeed
        ? sourceSession.surfaceBinding?.kind === "session"
          ? sourceSession.surfaceBinding.sessionId
          : sourceSession.parentSessionId
        : undefined)
    if (!parentId) break
    const parent = await db.sessions.get(parentId)
    if (!parent) {
      sourceMarks.push([unverifiedMark])
      break
    }
    // A paired device holds only a recent window of the parent: a mark on an
    // older message would be missed if its cache were taken for the history.
    const resolvedParent = await resolveAuthoritativeSessionMessages(parent, { database: db })
    sourceSession = resolvedParent.session
    sourceMessages = resolvedParent.messages
  }
  if (getDb() !== db) throw new Error("Personal share snapshot account changed")
  const titleMarks = mergePersonalMarks(...sourceMarks)
  const projected = withholdForReaders(messages, [], session)
  return {
    ...projected,
    titleMarks,
    stamp: JSON.stringify([titleMarks, projected.withheldMessageIds]),
  }
}

/** A public link has no proven reader, including when the local viewer is its owner. */
async function anonymousChatSnapshot(session: ChatSession, messages: StoredMessage[]) {
  // Keep legacy attribution: unlike run context taint, a public copy must also
  // withhold old connector rows that predate personalMarkVersion.
  const projected = await anonymousChatPrivacy(session, messages)
  const withheld = new Set(projected.withheldMessageIds)
  for (const message of messages) {
    if (!withheld.has(message.id)) continue
    await recordPersonalSinkReceipt(
      personalSinkHost.sessionPersonalSinkContext(session.id),
      effectivePersonalMarks(message, session, {}).map((mark) => mark.person),
      "withhold",
      JSON.stringify(message.parts),
      { kind: "public-share", sessionId: session.id, messageId: message.id }
    )
  }
  if (projected.titleMarks.length) {
    await recordPersonalSinkReceipt(
      personalSinkHost.sessionPersonalSinkContext(session.id),
      projected.titleMarks.map((mark) => mark.person),
      "withhold",
      session.title,
      { kind: "public-share", sessionId: session.id, artifact: "title" }
    )
  }
  return {
    messages: projected.messages,
    // A generated title can repeat the withheld content.
    session: projected.titleMarks.length ? { ...session, title: "Conversation" } : session,
    stamp: projected.stamp,
    withheldMessageIds: projected.withheldMessageIds,
    titleRedacted: projected.titleMarks.length > 0,
    hasPersonalRedaction:
      projected.titleMarks.length > 0 || projected.withheldMessageIds.length > 0,
  }
}

function bindChatSnapshot(
  payload: SharePayload,
  snapshots: Array<{ session: ChatSession; stamp: string }>
) {
  const sourceDb = getDb()
  return bindPersonalShareSnapshot(payload, async () => {
    if (getDb() !== sourceDb) throw new Error("Personal share snapshot account changed")
    const { resolveAuthoritativeSessionMessages } =
      await import("@/lib/export/resolve-session-messages")
    for (const snapshot of snapshots) {
      const stored = await sourceDb.sessions.get(snapshot.session.id)
      if (!stored) throw new Error("Personal share snapshot source unavailable")
      // The same authority the snapshot was built from: on a paired device the
      // local rows are a recent window, and a stamp taken over them never
      // matches one taken over the Host's whole history.
      const { session, messages } = await resolveAuthoritativeSessionMessages(stored, {
        database: sourceDb,
      })
      const current = await anonymousChatPrivacy(session, messages)
      if (current.stamp !== snapshot.stamp) {
        await recordPersonalSinkReceipt(
          personalSinkHost.sessionPersonalSinkContext(session.id),
          current.titleMarks.map((mark) => mark.person),
          "withhold",
          JSON.stringify(payload),
          { kind: "public-share", sessionId: session.id, artifact: "cached-snapshot" }
        )
        throw new Error("Personal share snapshot changed; rebuild before publishing")
      }
    }
  })
}

/**
 * Redact personal-marked messages and session/run/parent-tainted titles for
 * non-public derived consumers (such as the AI summary digest) without
 * requiring public share export authorization or recording public-share receipts.
 */
export async function redactConversationForDigest(
  session: ChatSession,
  messages: StoredMessage[]
): Promise<{ session: ChatSession; messages: StoredMessage[] }> {
  const projected = await anonymousChatPrivacy(session, messages)
  return {
    session: projected.titleMarks.length > 0 ? { ...session, title: "Conversation" } : session,
    messages: projected.messages,
  }
}

/**
 * Prepare a single conversation for any anonymous public surface (chat share
 * link or chat-derived A2UI page): enforces shared-session export authorization,
 * withholds personal-marked messages and tainted titles, projects away sender
 * identity and private details, and provides a snapshot proof binder.
 */
export async function prepareAnonymousChatShare(
  session: ChatSession,
  messages: StoredMessage[],
  scope: PublicChatShareScope & { includeTokens?: boolean } = DEFAULT_PUBLIC_CHAT_SHARE_SCOPE
): Promise<{
  session: ChatSession
  messages: StoredMessage[]
  stamp: string
  hasPersonalRedaction: boolean
  bindProof: (payload: SharePayload) => SharePayload
}> {
  await assertSharedSessionExport(session)
  const snapshot = await anonymousChatSnapshot(session, messages)
  return {
    session: projectPublicShareSession(snapshot.session, scope),
    messages: projectPublicShareMessages(snapshot.messages, scope),
    stamp: snapshot.stamp,
    hasPersonalRedaction: snapshot.hasPersonalRedaction,
    bindProof: (payload) => bindChatSnapshot(payload, [{ session, stamp: snapshot.stamp }]),
  }
}

export interface BuildQuoteCardShareArgs {
  sessionId: string
  messageId?: string
  role: string
  authorName?: string
  text: string
  model?: string
  timestamp: Date
  sessionTitle?: string
  fallbackTitle?: string
  theme?: ThemeId
  wallpaperDataUrl?: string
}

function extractProjectedMessageText(message: StoredMessage | undefined): string | undefined {
  if (!message || !Array.isArray(message.parts)) return undefined
  const parts = message.parts
    .map((part) => {
      if (part && typeof part === "object" && (part as { type?: unknown }).type === "text") {
        const value = (part as { text?: unknown }).text
        return typeof value === "string" ? value : ""
      }
      return ""
    })
    .filter((segment) => segment.length > 0)
  return parts.length > 0 ? parts.join("\n") : undefined
}

/**
 * Build an authorized, privacy-projected single-message quote card share
 * payload with Host projection proof.
 */
export async function buildQuoteCardShare(args: BuildQuoteCardShareArgs): Promise<ShareBuild> {
  const db = getDb()
  const session = await db.sessions.get(args.sessionId)
  if (!session) {
    throw new Error("Personal share snapshot source unavailable")
  }
  await assertSharedSessionExport(session)
  const { resolveAuthoritativeSessionMessages } =
    await import("@/lib/export/resolve-session-messages")
  const resolved = await resolveAuthoritativeSessionMessages(session, { database: db })
  const snapshot = await anonymousChatSnapshot(resolved.session, resolved.messages)
  const withheld = new Set(snapshot.withheldMessageIds)

  let safeText = args.text
  let safeAuthorName = args.authorName
  if (args.messageId) {
    const matched = snapshot.messages.find((message) => message.id === args.messageId)
    if (withheld.has(args.messageId)) {
      safeText = extractProjectedMessageText(matched) ?? "[Withheld: personal content]"
      safeAuthorName = undefined
    } else if (!matched && snapshot.hasPersonalRedaction) {
      throw new Error("Quoted message is not available in the authorized conversation snapshot")
    }
  } else if (snapshot.hasPersonalRedaction) {
    throw new Error("Cannot quote a message without message identity when personal marks apply")
  }

  // Never leak human participant identities into anonymous public quote cards
  // (mirrors `projectPublicShareMessages`): strip authorName for user messages,
  // shared sessions, or whenever personal redaction applied.
  if (args.role === "user" || snapshot.hasPersonalRedaction || Boolean(session.collaboration)) {
    safeAuthorName = undefined
  }

  // Keep footer title aligned with QuoteCardDialog's preview: only emit a
  // footer title when explicitly supplied, redacting it if the conversation
  // title is tainted so an unpreviewed title is never injected silently.
  const safeSessionTitle = args.sessionTitle
    ? snapshot.titleRedacted
      ? snapshot.session.title
      : args.sessionTitle
    : undefined

  const html = buildQuoteCardHtml({
    role: args.role,
    authorName: safeAuthorName,
    text: safeText,
    model: args.model,
    timestamp: args.timestamp,
    sessionTitle: safeSessionTitle,
    theme: args.theme,
    wallpaperDataUrl: args.wallpaperDataUrl,
  })
  const title = safeSessionTitle || args.fallbackTitle || "Cognia message card"
  return {
    payload: bindChatSnapshot(quoteCardPayload(html, title), [{ session, stamp: snapshot.stamp }]),
    attachments: [],
    sessionId: session.id,
    revalidate: () => assertSharedSessionExport(session),
  }
}

/** Render one conversation for a share, with its media resolved. */
export async function buildChatShare(args: BuildChatShareArgs): Promise<ShareBuild> {
  await assertSharedSessionExport(args.session)
  const { resolveAuthoritativeSessionMessages } =
    await import("@/lib/export/resolve-session-messages")
  const resolved = await resolveAuthoritativeSessionMessages(args.session)
  const snapshot = await anonymousChatSnapshot(resolved.session, resolved.messages)
  const scope: PublicChatShareScope & { includeTokens: boolean } = {
    includeReasoning: args.includeReasoning ?? false,
    includeToolDetails: args.includeToolDetails ?? false,
    includeMetadata: args.includeMetadata ?? false,
    includeSessionConfig: args.includeSessionConfig ?? false,
    includeTokens: args.includeTokens ?? false,
  }
  const publicSession = projectPublicShareSession(snapshot.session, scope)
  const includeAllBranches =
    args.includeAllBranches === true && (args.format === "jsonl" || args.format === "jsonl-chat")
  const published = publishedMessages(snapshot.session, snapshot.messages, includeAllBranches)
  const publicMessages = projectPublicShareMessages(published, {
    ...scope,
    forceStripPromptPreamble: args.format === "jsonl-chat",
  })
  const renderIncludeMetadata = Boolean(scope.includeMetadata)
  const renderIncludeSessionConfig = Boolean(scope.includeSessionConfig)
  const renderIncludeTimestamps = args.includeTimestamps ?? scope.includeMetadata ?? false
  const [wallpaperDataUrl, provenance, media, labels] = await Promise.all([
    resolveThemeWallpaper(args.theme, args.withWallpaper ?? false),
    resolveSessionTwinProvenance(snapshot.session, published),
    materializeChatShareMedia(publicMessages),
    loadExportLabels(),
  ])
  const rendered = renderSingleExport({
    format: args.format,
    session: publicSession,
    messages: media.messages,
    labels,
    theme: args.theme,
    customTheme: args.customTheme,
    includeMetadata: renderIncludeMetadata,
    includeSessionConfig: renderIncludeSessionConfig,
    includeTimestamps: renderIncludeTimestamps,
    includeTokens: scope.includeTokens,
    includeAllBranches,
    wallpaperDataUrl,
    provenance,
    anonymous: true,
  })
  return {
    payload: bindChatSnapshot(
      chatExportPayload(rendered, args.format, publicSession.title || "Conversation", provenance),
      [{ session: args.session, stamp: snapshot.stamp }]
    ),
    attachments: media.attachments,
    ...(media.inlined > 0 ? { inlinedMediaCount: media.inlined } : {}),
    unavailableMedia: media.unavailable,
    revalidate: () => assertSharedSessionExport(args.session),
  }
}

/**
 * Build one encrypted share containing several conversations.
 *
 * Each transcript still goes through `renderSingleExport`; the bundle only
 * supplies navigation around those canonical documents. The recipient view
 * keeps a single sandboxed iframe mounted and swaps its `srcdoc`, so selecting
 * many conversations does not mount every transcript at once.
 */
export async function buildMultiChatShare(args: BuildMultiChatShareArgs): Promise<ShareBuild> {
  if (args.sessions.length === 0) {
    throw new Error("At least one conversation is required to build a multi-chat share")
  }
  await assertChatShareAccess(args.sessions)

  const scope: PublicChatShareScope = {
    includeReasoning: args.includeReasoning ?? false,
    includeToolDetails: args.includeToolDetails ?? false,
    includeMetadata: args.includeMetadata ?? false,
    includeSessionConfig: args.includeSessionConfig ?? false,
  }
  const renderIncludeMetadata = Boolean(scope.includeMetadata)
  const renderIncludeSessionConfig = Boolean(scope.includeSessionConfig)
  const renderIncludeTimestamps = args.includeTimestamps ?? scope.includeMetadata ?? false

  const db = getDb()
  const { historyReferencesLiveOnHost } = await import("@/lib/chat/mentions/host-references")
  const [wallpaperDataUrl, snapshots] = await Promise.all([
    resolveThemeWallpaper(args.theme, args.withWallpaper ?? false),
    (async () => {
      if (historyReferencesLiveOnHost()) {
        const { resolveAuthoritativeSessionMessages } =
          await import("@/lib/export/resolve-session-messages")
        const resolvedList = await Promise.all(
          args.sessions.map((session) =>
            resolveAuthoritativeSessionMessages(session, { database: db })
          )
        )
        return Promise.all(
          resolvedList.map(({ session, messages }) => anonymousChatSnapshot(session, messages))
        )
      }
      const sessionIds = args.sessions.map((session) => session.id)
      const rows = await db.messages.where("sessionId").anyOf(sessionIds).sortBy("createdAt")
      const bySession = groupBySession(rows)
      return Promise.all(
        args.sessions.map((session) =>
          anonymousChatSnapshot(session, bySession.get(session.id) ?? [])
        )
      )
    })(),
  ])
  const projectedSnapshots = snapshots.map((entry) => {
    const published = publishedMessages(entry.session, entry.messages)
    return {
      rawSession: entry.session,
      rawMessages: published,
      session: projectPublicShareSession(entry.session, scope),
      messages: projectPublicShareMessages(published, scope),
    }
  })
  // One budget for the whole bundle: the envelope is one request however many
  // conversations it carries.
  const media = await materializeChatShareMedia(
    projectedSnapshots.flatMap((entry) => entry.messages)
  )
  const messagesBySession = groupBySession(media.messages)
  const exportedAt = new Date()
  const [provenanceBySession, labels] = await Promise.all([
    Promise.all(
      projectedSnapshots.map(({ rawSession, rawMessages }) =>
        resolveSessionTwinProvenance(rawSession, rawMessages)
      )
    ),
    loadExportLabels(),
  ])
  const conversations = projectedSnapshots.map(({ session }, index) => ({
    title: session.title || args.copy.frameTitle,
    html: renderSingleExport({
      format: "html",
      session,
      messages: messagesBySession.get(session.id) ?? [],
      labels,
      exportedAt,
      theme: args.theme,
      customTheme: args.customTheme,
      includeMetadata: renderIncludeMetadata,
      includeSessionConfig: renderIncludeSessionConfig,
      includeTimestamps: renderIncludeTimestamps,
      wallpaperDataUrl,
      provenance: provenanceBySession[index],
      anonymous: true,
    }).content,
  }))

  const provenance = provenanceBySession.flatMap((entry) => entry ?? [])
  const payload: SharePayload = {
    kind: "chat-animated",
    mime: "text/html",
    data: renderMultiChatDocument({
      title: args.title,
      conversations,
      copy: args.copy,
      lang: args.lang ?? "en",
    }),
    encoding: "utf8",
    title: args.title,
    ...(provenance.length ? { provenance } : {}),
  }
  return {
    payload: bindChatSnapshot(payload, snapshots),
    attachments: media.attachments,
    ...(media.inlined > 0 ? { inlinedMediaCount: media.inlined } : {}),
    unavailableMedia: media.unavailable,
    revalidate: () => assertChatShareAccess(args.sessions),
  }
}

/** One pass over the rows, each conversation keeping their order. */
function groupBySession(rows: readonly StoredMessage[]): Map<string, StoredMessage[]> {
  const bySession = new Map<string, StoredMessage[]>()
  for (const row of rows) {
    const messages = bySession.get(row.sessionId)
    if (messages) messages.push(row)
    else bySession.set(row.sessionId, [row])
  }
  return bySession
}

function renderMultiChatDocument({
  title,
  conversations,
  copy,
  lang,
}: {
  title: string
  conversations: Array<{ title: string; html: string }>
  copy: MultiChatShareCopy
  lang: string
}): string {
  const serialized = serializeForInlineScript({ conversations, copy })
  return `<!DOCTYPE html>
<html lang="${escapeHtml(lang)}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(title)}</title>
<style>
:root { color-scheme: light dark; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; background: #09090b; color: #fafafa; }
.shell { display: grid; grid-template-rows: auto auto minmax(0, 1fr); min-height: 100vh; }
.topbar { display: flex; align-items: center; gap: 16px; padding: 18px 20px 14px; border-bottom: 1px solid #27272a; background: rgba(9, 9, 11, .92); backdrop-filter: blur(16px); }
.heading { min-width: 0; flex: 1; }
.eyebrow { margin-bottom: 3px; color: #a1a1aa; font-size: 12px; }
h1 { margin: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 18px; }
.pager { display: flex; align-items: center; gap: 8px; }
.pager button { display: grid; place-items: center; width: 34px; height: 34px; border: 1px solid #3f3f46; border-radius: 10px; background: #18181b; color: inherit; cursor: pointer; transition: border-color .18s ease, background .18s ease, transform .18s ease; }
.pager button:hover:not(:disabled) { border-color: #71717a; background: #27272a; transform: translateY(-1px); }
.pager button:disabled { cursor: default; opacity: .35; }
#position { min-width: 48px; text-align: center; color: #d4d4d8; font-variant-numeric: tabular-nums; font-size: 12px; }
.rail { display: flex; gap: 8px; overflow-x: auto; padding: 10px 20px; border-bottom: 1px solid #27272a; scrollbar-width: thin; }
.rail button { max-width: min(280px, 70vw); flex: 0 0 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; border: 1px solid transparent; border-radius: 999px; padding: 7px 12px; background: #18181b; color: #a1a1aa; cursor: pointer; transition: color .18s ease, border-color .18s ease, background .18s ease, transform .18s ease; }
.rail button:hover { color: #fafafa; transform: translateY(-1px); }
.rail button[aria-current="true"] { border-color: #52525b; background: #27272a; color: #fafafa; }
.viewer { min-height: 0; padding: 12px; overflow: hidden; }
.viewer iframe { display: block; width: 100%; height: calc(100vh - 134px); min-height: 420px; border: 1px solid #27272a; border-radius: 14px; background: #fff; opacity: 1; transform: translateX(0) scale(1); transition: opacity .18s ease, transform .18s ease; }
.viewer.is-changing iframe { opacity: 0; transform: translateX(10px) scale(.995); }
@media (max-width: 600px) {
  .topbar { padding: 14px 12px 10px; }
  .rail { padding: 8px 12px; }
  .viewer { padding: 8px; }
  .viewer iframe { height: calc(100vh - 120px); min-height: 360px; border-radius: 10px; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { scroll-behavior: auto !important; transition-duration: 0s !important; animation-duration: 0s !important; }
}
</style>
</head>
<body>
<div class="shell">
  <header class="topbar">
    <div class="heading">
      <div class="eyebrow">${escapeHtml(copy.count)}</div>
      <h1>${escapeHtml(title)}</h1>
    </div>
    <div class="pager">
      <button id="previous" type="button" aria-label="${escapeHtml(copy.previous)}">←</button>
      <span id="position" aria-live="polite"></span>
      <button id="next" type="button" aria-label="${escapeHtml(copy.next)}">→</button>
    </div>
  </header>
  <nav id="rail" class="rail" aria-label="${escapeHtml(copy.navigationLabel)}"></nav>
  <main id="viewer" class="viewer">
    <iframe id="conversation" sandbox="" title="${escapeHtml(copy.frameTitle)}"></iframe>
  </main>
</div>
<script id="share-data" type="application/json">${serialized}</script>
<script>
(() => {
  const data = JSON.parse(document.getElementById("share-data").textContent);
  const items = data.conversations;
  const rail = document.getElementById("rail");
  const viewer = document.getElementById("viewer");
  const frame = document.getElementById("conversation");
  const position = document.getElementById("position");
  const previous = document.getElementById("previous");
  const next = document.getElementById("next");
  const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
  let active = 0;
  const buttons = items.map((item, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = item.title;
    button.title = item.title;
    button.addEventListener("click", () => show(index));
    rail.appendChild(button);
    return button;
  });

  function commit(index) {
    active = index;
    const item = items[index];
    frame.title = data.copy.frameTitle + ": " + item.title;
    frame.onload = () => viewer.classList.remove("is-changing");
    frame.srcdoc = item.html;
    buttons.forEach((button, buttonIndex) => {
      if (buttonIndex === index) button.setAttribute("aria-current", "true");
      else button.removeAttribute("aria-current");
    });
    buttons[index].scrollIntoView({ block: "nearest", inline: "nearest" });
    position.textContent = (index + 1) + " / " + items.length;
    previous.disabled = index === 0;
    next.disabled = index === items.length - 1;
    if (reduceMotion) viewer.classList.remove("is-changing");
  }

  function show(index) {
    if (index < 0 || index >= items.length || index === active) return;
    if (reduceMotion) commit(index);
    else {
      viewer.classList.add("is-changing");
      window.setTimeout(() => commit(index), 120);
    }
  }

  previous.addEventListener("click", () => show(active - 1));
  next.addEventListener("click", () => show(active + 1));
  document.addEventListener("keydown", (event) => {
    if (event.key === "ArrowLeft") show(active - 1);
    if (event.key === "ArrowRight") show(active + 1);
  });
  commit(0);
})();
</script>
</body>
</html>`
}

function serializeForInlineScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029")
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}
