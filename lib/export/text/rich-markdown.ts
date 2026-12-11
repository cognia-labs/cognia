// Markdown, JSON and plain-text export for a single chat session. Each part is
// written by its descriptor (`lib/chat/parts/descriptors.ts`), so a part type
// renders the same way in every exporter and none is dropped silently; every
// label comes from the caller's resolved `ExportLabels`.

import { projectRemoteDocumentData } from "@/lib/chat/attachments/remote-document"
import type { UIMessage } from "ai"
import type { ChatSession, StoredMessage } from "@cognia/agent-config-types"

import {
  markdownFence,
  renderPartMarkdown,
  renderPartText,
  type PartRenderContext,
} from "@/lib/chat/parts/descriptors"
import { escapeHtml } from "@/lib/chat/parts/markdown-html"
import {
  promptPreambleInnerText,
  promptPreambleOfParts,
  stripPromptPreambleFromParts,
} from "@/lib/chat/prompt-preamble"
import type { ExportLabels } from "@/lib/export/labels"

export interface RichExportData {
  session: ChatSession
  messages: StoredMessage[]
  exportedAt: Date
  labels: ExportLabels
  includeMetadata?: boolean
  /** Include system prompt and working directory independently of `includeMetadata`. Defaults to `includeMetadata`. */
  includeSessionConfig?: boolean
  includeTimestamps?: boolean
  includeTokens?: boolean
}

/** Convert a session + its messages to a portable Markdown string. */
export function exportToRichMarkdown(data: RichExportData): string {
  const {
    session,
    messages,
    exportedAt,
    labels,
    includeMetadata = true,
    includeSessionConfig = includeMetadata,
    includeTimestamps = true,
    includeTokens = false,
  } = data
  const lines: string[] = []
  const ctx: PartRenderContext = { labels: labels.parts }

  lines.push(`# ${session.title}`)
  lines.push("")

  if (includeMetadata) {
    lines.push(`## ${labels.conversationInfo}`)
    lines.push("")
    lines.push(`| ${labels.property} | ${labels.value} |`)
    lines.push("|----------|-------|")
    if (includeTimestamps) {
      lines.push(`| **${labels.date}** | ${new Date(session.createdAt).toLocaleDateString()} |`)
    }
    lines.push(`| **${labels.kind}** | ${session.kind ?? "direct"} |`)
    if (session.model) lines.push(`| **${labels.model}** | ${session.model} |`)
    if (includeSessionConfig && session.workingDir) {
      lines.push(`| **${labels.workingDir}** | \`${session.workingDir}\` |`)
    }
    lines.push(`| **${labels.messages}** | ${messages.length} |`)
    if (includeTimestamps) {
      lines.push(`| **${labels.exported}** | ${exportedAt.toLocaleString()} |`)
    }
    lines.push("")
  } else if (includeSessionConfig && session.workingDir) {
    lines.push(`**${labels.workingDir}:** \`${session.workingDir}\``)
    lines.push("")
  }

  if (includeSessionConfig && session.systemPrompt) {
    const fence = markdownFence(session.systemPrompt)
    lines.push(`## ${labels.systemPrompt}`)
    lines.push("")
    lines.push(fence)
    lines.push(session.systemPrompt)
    lines.push(fence)
    lines.push("")
  }

  lines.push(`## ${labels.conversation}`)
  lines.push("")
  lines.push("---")
  lines.push("")

  for (const message of messages) {
    lines.push(`### ${roleHeading(message.role, labels)}`)
    if (includeTimestamps) {
      lines.push(`<sub>${new Date(message.createdAt).toLocaleString()}</sub>`)
    }
    lines.push("")

    if (includeTokens && message.metadata?.usage) {
      lines.push(`<details><summary>${escapeHtml(labels.tokenUsage)}</summary>`)
      lines.push("")
      lines.push("```json")
      lines.push(JSON.stringify(message.metadata.usage, null, 2))
      lines.push("```")
      lines.push("")
      lines.push("</details>")
      lines.push("")
    }

    lines.push(renderMessageParts(message.parts, labels, ctx))
    lines.push("")
    lines.push("---")
    lines.push("")
  }

  if (includeTimestamps) {
    lines.push("")
    lines.push(`*${labels.footer(exportedAt.toLocaleString())}*`)
  }
  return lines.join("\n")
}

export interface RichJsonExportData extends Pick<
  RichExportData,
  "session" | "messages" | "exportedAt"
> {
  includeMetadata?: boolean
  /** Include systemPrompt and workingDir in anonymous JSON. Defaults to `false` in anonymous mode. */
  includeSessionConfig?: boolean
  includeTimestamps?: boolean
  includeTokens?: boolean
  /**
   * Public/anonymous audience mode: strictly whitelists session fields and
   * strips sender/actor identity and private metadata from every message.
   */
  anonymous?: boolean
}

function isWithheldMessage(message: StoredMessage): boolean {
  const marks = (message.metadata as { personalMarks?: unknown } | undefined)?.personalMarks
  return (
    Array.isArray(marks) &&
    marks.some(
      (mark) =>
        typeof mark === "object" &&
        mark !== null &&
        (mark as { source?: unknown }).source === "withheld"
    )
  )
}

function stripPartPrivateFields(parts: StoredMessage["parts"]): StoredMessage["parts"] {
  if (!Array.isArray(parts)) return parts
  return parts.map((part) => {
    if (!part || typeof part !== "object") return part
    const record = part as Record<string, unknown>
    if (
      !("providerMetadata" in record) &&
      !("callProviderMetadata" in record) &&
      !("rawInput" in record) &&
      !("rawOutput" in record)
    ) {
      return part
    }
    const {
      providerMetadata: _pm,
      callProviderMetadata: _cpm,
      rawInput: _ri,
      rawOutput: _ro,
      ...rest
    } = record
    return rest as StoredMessage["parts"][number]
  })
}

function sanitizeJsonMessage(
  message: StoredMessage,
  opts: {
    includeMetadata: boolean
    includeTimestamps: boolean
    includeTokens: boolean
    anonymous: boolean
  }
): Record<string, unknown> {
  const withheld = isWithheldMessage(message)
  const stripIdentity = opts.anonymous || withheld
  const base: Record<string, unknown> = {
    id: message.id,
    sessionId: message.sessionId,
    role: message.role,
    parts: opts.anonymous ? stripPartPrivateFields(message.parts) : message.parts,
  }
  if (opts.includeTimestamps) {
    base.createdAt = message.createdAt
  }
  if (!stripIdentity) {
    if (message.senderId !== undefined) base.senderId = message.senderId
    if (message.senderKind !== undefined) base.senderKind = message.senderKind
    if (message.turnKey !== undefined && opts.includeMetadata) base.turnKey = message.turnKey
    if (message.collaboration !== undefined && opts.includeMetadata) {
      base.collaboration = message.collaboration
    }
  }
  if (message.metadata && typeof message.metadata === "object") {
    const rawMeta = { ...(message.metadata as Record<string, unknown>) }
    if (!opts.includeTokens) {
      delete rawMeta.usage
      delete rawMeta.tokens
    }
    if (!opts.includeMetadata || stripIdentity) {
      const minimal: Record<string, unknown> = {}
      for (const structuralKey of ["branchGroupId", "branchIndex", "branchOwnerId"] as const) {
        if (rawMeta[structuralKey] !== undefined) minimal[structuralKey] = rawMeta[structuralKey]
      }
      if (opts.includeTokens && !withheld && rawMeta.usage !== undefined) {
        minimal.usage = rawMeta.usage
      }
      if (Object.keys(minimal).length > 0) base.metadata = minimal
    } else if (Object.keys(rawMeta).length > 0) {
      base.metadata = rawMeta
    }
  }
  return base
}

/** A pretty-printed JSON snapshot honoring metadata, timestamp, and token options (F11). */
export function exportToRichJSON(data: RichJsonExportData): string {
  const {
    session: fullSession,
    messages,
    exportedAt,
    includeMetadata = true,
    includeSessionConfig = data.anonymous ? false : includeMetadata,
    includeTimestamps = true,
    includeTokens = true,
    anonymous = false,
  } = data
  // The Host binding names this device's Host registry; it never leaves it.
  const { hostBinding: _hostBinding, ...sessionRest } = fullSession
  let sessionPayload: Record<string, unknown>
  if (anonymous) {
    sessionPayload = {
      id: sessionRest.id,
      title: sessionRest.title,
      ...(includeMetadata && sessionRest.kind !== undefined ? { kind: sessionRest.kind } : {}),
      ...(includeMetadata && sessionRest.model !== undefined ? { model: sessionRest.model } : {}),
      ...(includeSessionConfig && sessionRest.systemPrompt !== undefined
        ? { systemPrompt: sessionRest.systemPrompt }
        : {}),
      ...(includeSessionConfig && sessionRest.workingDir !== undefined
        ? { workingDir: sessionRest.workingDir }
        : {}),
      ...(includeTimestamps
        ? { createdAt: sessionRest.createdAt, updatedAt: sessionRest.updatedAt }
        : {}),
    }
  } else if (includeMetadata) {
    sessionPayload = { ...sessionRest }
    if (!includeTimestamps) {
      delete sessionPayload.createdAt
      delete sessionPayload.updatedAt
      delete sessionPayload.lastMessageAt
      delete sessionPayload.archivedAt
    }
  } else {
    sessionPayload = {
      id: sessionRest.id,
      title: sessionRest.title,
      ...(sessionRest.kind !== undefined ? { kind: sessionRest.kind } : {}),
      ...(includeSessionConfig && sessionRest.systemPrompt !== undefined
        ? { systemPrompt: sessionRest.systemPrompt }
        : {}),
      ...(includeSessionConfig && sessionRest.workingDir !== undefined
        ? { workingDir: sessionRest.workingDir }
        : {}),
      ...(includeTimestamps
        ? { createdAt: sessionRest.createdAt, updatedAt: sessionRest.updatedAt }
        : {}),
    }
  }

  const projectedMessages = projectRemoteDocumentData(messages, !anonymous).map((m) =>
    sanitizeJsonMessage(m, { includeMetadata, includeTimestamps, includeTokens, anonymous })
  )

  const payload: Record<string, unknown> = {
    version: "cognia-next-1.0",
    ...(includeTimestamps ? { exportedAt: exportedAt.toISOString() } : {}),
    session: sessionPayload,
    messages: projectedMessages,
    ...(includeMetadata
      ? {
          statistics: {
            totalMessages: messages.length,
            userMessages: messages.filter((m) => m.role === "user").length,
            assistantMessages: messages.filter((m) => m.role === "assistant").length,
            hasToolCalls: messages.some((m) =>
              m.parts.some((p) => p.type.startsWith("tool-") || p.type === "dynamic-tool")
            ),
          },
        }
      : {}),
  }

  return JSON.stringify(payload, null, 2)
}

/** Plain-text export: every part's plain representation, honoring timestamp option (F11). */
export function exportToPlainText(data: RichExportData): string {
  const { session, messages, labels, includeTimestamps = true } = data
  const ctx: PartRenderContext = { labels: labels.parts }
  const lines: string[] = [session.title, ""]
  for (const message of messages) {
    lines.push(
      includeTimestamps
        ? `[${labels.role(message.role)}] ${new Date(message.createdAt).toLocaleString()}`
        : `[${labels.role(message.role)}]`
    )
    if (promptPreambleOfParts(message.parts)) lines.push(labels.attachedContextOmitted)
    for (const part of stripPromptPreambleFromParts(message.parts)) {
      const text = renderPartText(part, ctx)
      if (text) lines.push(text)
    }
    lines.push("")
  }
  return lines.join("\n")
}

// ---------------------------------------------------------------------------

const ROLE_ICONS: Record<string, string> = { user: "👤", assistant: "🤖", system: "⚙️" }

function roleHeading(role: string, labels: ExportLabels): string {
  const icon = ROLE_ICONS[role]
  return icon ? `${icon} **${labels.role(role)}**` : `**${labels.role(role)}**`
}

function renderMessageParts(
  parts: UIMessage["parts"],
  labels: ExportLabels,
  ctx: PartRenderContext
): string {
  const out: string[] = []
  // What the composer attached to a turn is kept, folded, rather than printed
  // as though the user had typed it.
  const preamble = promptPreambleOfParts(parts)
  if (preamble) {
    const inner = promptPreambleInnerText(preamble)
    const fence = markdownFence(inner)
    out.push(
      [
        `<details><summary>📎 ${escapeHtml(labels.attachedContext)}</summary>`,
        "",
        fence,
        inner,
        fence,
        "",
        "</details>",
      ].join("\n")
    )
  }
  for (const part of stripPromptPreambleFromParts(parts)) {
    out.push(renderPartMarkdown(part, ctx))
  }
  return out.filter(Boolean).join("\n\n")
}
