/**
 * What a conversation drew on: cited web pages, documents, files and the tools
 * it called, collected from its messages.
 *
 * Pure (no React) because two surfaces read the same list: the dock's
 * `session-sources` panel and the session summary card. The card only needs
 * the counts and the first few rows, the panel needs everything — one walk
 * keeps their numbers identical.
 */

import type { UIMessage } from "ai"

import { isSourcesPart, type SourcesPartItem } from "@/lib/chat/parts-extensions"

export type SessionSourceKind = "web" | "file" | "other"

export type SessionSourceLabel =
  | "web"
  | "file"
  | "document"
  | "tool"
  | "anthropic"
  | "cogniaWeb"
  | "twinRag"
  | "twinStyle"
  | "agentKnowledge"
  | "memory"
  | "projectKnowledge"
  | "footnote"

export interface SessionSource {
  id: string
  kind: SessionSourceKind
  label: SessionSourceLabel
  title: string
  detail?: string
  url?: string
  /** 1-based position of the message that first produced this source. */
  messageNumber: number
  /** Id of that message, so a surface can jump back to it. */
  messageId: string
}

/** Localised fallbacks for parts that carry no usable title of their own. */
export interface SessionSourceFallbackLabels {
  document: string
  file: string
}

const HTTP_URL_RE = /^https?:\/\//i

function sourceLabel(origin: SourcesPartItem["origin"]): SessionSourceLabel {
  if (origin === "cognia-web") return "cogniaWeb"
  if (origin === "twin-rag") return "twinRag"
  if (origin === "twin-style") return "twinStyle"
  if (origin === "agent-knowledge-base") return "agentKnowledge"
  // The workspace-knowledge origin had no label at all, so the panel asked for
  // `labels.project-knowledge` and rendered the raw key.
  if (origin === "project-knowledge") return "projectKnowledge"
  if (origin === "project-claim" || origin === "project-history") return "memory"
  return origin
}

function sourceKind(source: SourcesPartItem): SessionSourceKind {
  if (
    source.url &&
    HTTP_URL_RE.test(source.url) &&
    (source.origin === "anthropic" ||
      source.origin === "cognia-web" ||
      source.origin === "footnote")
  ) {
    return "web"
  }
  return "other"
}

function safeHostname(url: string): string | undefined {
  try {
    return new URL(url).hostname
  } catch {
    return undefined
  }
}

function filenameFromUrl(url: string): string | undefined {
  if (!HTTP_URL_RE.test(url)) return undefined
  try {
    const name = new URL(url).pathname.split("/").filter(Boolean).at(-1)
    return name ? decodeURIComponent(name) : undefined
  } catch {
    return undefined
  }
}

function compactValue(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === "string") return value.trim() || undefined
  try {
    const serialized = JSON.stringify(value)
    return serialized.length > 240 ? `${serialized.slice(0, 237)}…` : serialized
  } catch {
    return String(value)
  }
}

function toolNameOfPart(part: Record<string, unknown>, type: string): string {
  if (type === "dynamic-tool" && typeof part.toolName === "string") return part.toolName
  return type.startsWith("tool-") ? type.slice("tool-".length) : type
}

type RawSessionSource = Omit<SessionSource, "messageNumber" | "title" | "id"> & {
  /** Null when the part carried no title and must adopt a localised fallback. */
  title: string | null
  fallbackKind?: keyof SessionSourceFallbackLabels
  /** Null only for untitled non-URL file parts whose id incorporates the fallback title. */
  id: string | null
  partIndex: number
  mediaType?: string
}

interface CachedMessageSources {
  id: string
  parts: UIMessage["parts"]
  items: RawSessionSource[]
}

const messageSourcesCache = new WeakMap<UIMessage, CachedMessageSources>()

function extractMessageSources(message: UIMessage): RawSessionSource[] {
  const cached = messageSourcesCache.get(message)
  if (cached && cached.parts === message.parts && cached.id === message.id) {
    return cached.items
  }

  const items: RawSessionSource[] = []
  const messageId = message.id

  message.parts.forEach((rawPart, partIndex) => {
    const part = rawPart as unknown as Record<string, unknown>
    const type = typeof part.type === "string" ? part.type : ""

    if (type === "source-url" && typeof part.url === "string") {
      const url = part.url
      const host = safeHostname(url)
      items.push({
        id: `web:${url}`,
        kind: "web",
        label: "web",
        title: typeof part.title === "string" && part.title.trim() ? part.title : (host ?? url),
        detail: host,
        url,
        messageId,
        partIndex,
      })
      return
    }

    if (type === "source-document") {
      const explicitTitle =
        (typeof part.filename === "string" && part.filename) ||
        (typeof part.title === "string" && part.title) ||
        (typeof part.sourceId === "string" && part.sourceId) ||
        null
      const detail = [part.title, part.mediaType]
        .filter((value): value is string => typeof value === "string" && value !== explicitTitle)
        .join(" · ")
      items.push({
        id:
          part.sourceId != null
            ? `document:${String(part.sourceId)}`
            : explicitTitle
              ? `document:${explicitTitle}`
              : null,
        kind: "file",
        label: "document",
        title: explicitTitle,
        fallbackKind: explicitTitle ? undefined : "document",
        detail: detail || undefined,
        messageId,
        partIndex,
      })
      return
    }

    if (type === "file") {
      const url = typeof part.url === "string" ? part.url : undefined
      const mediaType = typeof part.mediaType === "string" ? part.mediaType : undefined
      const explicitTitle =
        (typeof part.filename === "string" && part.filename) ||
        (url && filenameFromUrl(url)) ||
        mediaType ||
        null
      const externalUrl = url && HTTP_URL_RE.test(url) ? url : undefined
      items.push({
        id: externalUrl
          ? `file:${externalUrl}`
          : explicitTitle
            ? `file:${explicitTitle}:${mediaType ?? ""}:${messageId}:${partIndex}`
            : null,
        kind: "file",
        label: "file",
        title: explicitTitle,
        fallbackKind: explicitTitle ? undefined : "file",
        detail: mediaType,
        url: externalUrl,
        messageId,
        partIndex,
        mediaType,
      })
      return
    }

    if (isSourcesPart(part)) {
      part.sources.forEach((source) => {
        const kind = sourceKind(source)
        const url = source.url && HTTP_URL_RE.test(source.url) ? source.url : undefined
        const detail = [url ? safeHostname(url) : undefined, source.snippet]
          .filter(Boolean)
          .join(" · ")
        items.push({
          id: kind === "web" && url ? `web:${url}` : `other:${source.origin}:${source.id}`,
          kind,
          label: sourceLabel(source.origin),
          title: source.title,
          detail: detail || undefined,
          url,
          messageId,
          partIndex,
        })
      })
      return
    }

    if (type === "dynamic-tool" || type.startsWith("tool-")) {
      const toolName = toolNameOfPart(part, type)
      items.push({
        id: `tool:${String(part.toolCallId ?? `${messageId}:${partIndex}`)}`,
        kind: "other",
        label: "tool",
        title: toolName,
        detail: compactValue(part.input),
        messageId,
        partIndex,
      })
    }
  })

  messageSourcesCache.set(message, { id: message.id, parts: message.parts, items })
  return items
}

function resolveRawId(
  raw: RawSessionSource,
  fallbackLabels: SessionSourceFallbackLabels
): { id: string; title: string } {
  const title = raw.title ?? (raw.fallbackKind ? fallbackLabels[raw.fallbackKind] : "")
  if (raw.id !== null) return { id: raw.id, title }
  const id =
    raw.label === "document"
      ? `document:${title}`
      : `file:${title}:${raw.mediaType ?? ""}:${raw.messageId}:${raw.partIndex}`
  return { id, title }
}

const EMPTY_FALLBACK_LABELS: SessionSourceFallbackLabels = { document: "", file: "" }

/**
 * Count distinct sources in a message list using the per-message cache without
 * allocating merged `SessionSource` records. Safe in 60fps store selectors.
 */
export function countSessionSources(messages: readonly UIMessage[] | undefined): number {
  if (!messages || messages.length === 0) return 0
  const seen = new Set<string>()
  for (const message of messages) {
    for (const raw of extractMessageSources(message)) {
      seen.add(raw.id ?? resolveRawId(raw, EMPTY_FALLBACK_LABELS).id)
    }
  }
  return seen.size
}

/**
 * Every source the conversation used, first occurrence first.
 *
 * A source seen again later keeps its first message (that is where it entered
 * the conversation) but adopts a detail or URL the first sighting lacked.
 *
 * Per-message extraction is memoized in a `WeakMap<UIMessage, ...>` so streaming
 * frames only extract the active trailing message instead of re-serializing
 * every historical tool payload at 60fps.
 */
export function collectSessionSources(
  messages: readonly UIMessage[],
  fallbackLabels: SessionSourceFallbackLabels
): SessionSource[] {
  const collected = new Map<string, SessionSource>()

  for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
    const messageNumber = messageIndex + 1
    const items = extractMessageSources(messages[messageIndex])
    for (const raw of items) {
      const { id, title } = resolveRawId(raw, fallbackLabels)
      const existing = collected.get(id)
      if (!existing) {
        collected.set(id, {
          id,
          kind: raw.kind,
          label: raw.label,
          title,
          detail: raw.detail,
          url: raw.url,
          messageNumber,
          messageId: raw.messageId,
        })
      } else if ((!existing.detail && raw.detail) || (!existing.url && raw.url)) {
        collected.set(id, {
          ...existing,
          detail: existing.detail ?? raw.detail,
          url: existing.url ?? raw.url,
        })
      }
    }
  }

  return [...collected.values()]
}

/** One row of the summary card's source list: a label and how often it was used. */
export interface SessionSourceGroup {
  label: SessionSourceLabel
  count: number
  /** Where the label first appeared. */
  messageId: string
}

/**
 * Sources grouped by label, most-used first, for the summary card.
 *
 * Ties keep first-appearance order, so a list does not reshuffle while a
 * reply streams in more of the same.
 */
export function groupSessionSourcesByLabel(
  sources: readonly SessionSource[]
): SessionSourceGroup[] {
  const groups = new Map<SessionSourceLabel, SessionSourceGroup>()
  for (const source of sources) {
    const group = groups.get(source.label)
    if (group) group.count += 1
    else groups.set(source.label, { label: source.label, count: 1, messageId: source.messageId })
  }
  return [...groups.values()].sort((a, b) => b.count - a.count)
}
