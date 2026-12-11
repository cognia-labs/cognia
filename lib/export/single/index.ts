// Single-session exporter — picks a format and produces a string + a
// recommended filename. Used by the chat-header trigger and from the
// settings tab's "Quick session export" card.

import type { ChatSession, StoredMessage } from "@cognia/agent-config-types"
import {
  exportToRichMarkdown,
  exportToRichJSON,
  exportToPlainText,
  type RichExportData,
} from "@/lib/export/text/rich-markdown"
import { exportToBeautifulHtml, type BeautifulHtmlOptions } from "@/lib/export/html/beautiful-html"
import { exportToAnimatedHtml } from "@/lib/export/html/animated-html"
import { exportToJsonlPerMessage, exportToJsonlChatWithMeta } from "@/lib/export/jsonl"
import { visibleThread } from "@/lib/chat/branch-visibility"
import type { ThemeId, ThemeTokens } from "@/lib/export/html/syntax-themes"
import type { ShareProvenance } from "@/lib/share/types"
import { enforceExportDisclosure } from "@/lib/export/disclosure"
import type { ExportLabels } from "@/lib/export/labels"
import { exportFilenameStem } from "@/lib/files/export-filename"

export type SingleExportFormat =
  "markdown" | "json" | "text" | "html" | "animated" | "jsonl" | "jsonl-chat"

export interface SingleExportOptions {
  format: SingleExportFormat
  session: ChatSession
  messages: StoredMessage[]
  /** Every word the document is written with, in the reader's locale. */
  labels: ExportLabels
  exportedAt?: Date
  /** HTML / animated formats only. */
  theme?: ThemeId
  customTheme?: ThemeTokens
  includeMetadata?: boolean
  /** Include systemPrompt and workingDir independently of `includeMetadata`. */
  includeSessionConfig?: boolean
  includeTimestamps?: boolean
  includeTokens?: boolean
  /** HTML / animated formats only — inlined theme wallpaper data-URL backdrop. */
  wallpaperDataUrl?: string
  /**
   * JSONL formats only. When true, `messages` is expected to contain every
   * stored row (all regeneration siblings): the per-message format preserves
   * them as-is and `jsonl-chat` emits one line per root→leaf path. When false,
   * the caller passes only the visible thread. Ignored by other formats.
   */
  includeAllBranches?: boolean
  /** Host-owned provenance used to force visible/structured disclosure. */
  provenance?: ShareProvenance[]
  /** Public/anonymous audience mode for structured JSON/JSONL outputs. */
  anonymous?: boolean
}

export interface SingleExportResult {
  content: string
  filename: string
  mimeType: string
  /** Set when `jsonl-chat` all-branches hit the path enumeration cap (F3). */
  truncatedPaths?: { emitted: number; limit: number }
}

export function renderSingleExport(opts: SingleExportOptions): SingleExportResult {
  const exportedAt = opts.exportedAt ?? new Date()
  const slug = exportFilenameStem(opts.session.title, "conversation")
  const activeBranchByGroup = opts.session.activeBranchByGroup
  // Readable formats always reflect the branch the user selected in the UI (F3).
  const activeMessages = visibleThread(opts.messages, activeBranchByGroup ?? {})
  const finalize = (result: SingleExportResult): SingleExportResult => ({
    ...result,
    content: enforceExportDisclosure(result.content, opts.format, opts.provenance),
  })

  switch (opts.format) {
    case "markdown": {
      const content = exportToRichMarkdown({
        session: opts.session,
        messages: activeMessages,
        exportedAt,
        labels: opts.labels,
        includeMetadata: opts.includeMetadata,
        includeSessionConfig: opts.includeSessionConfig,
        includeTimestamps: opts.includeTimestamps,
        includeTokens: opts.includeTokens,
      } satisfies RichExportData)
      return finalize({ content, filename: `${slug}.md`, mimeType: "text/markdown" })
    }
    case "json": {
      const content = exportToRichJSON({
        session: opts.session,
        messages: activeMessages,
        exportedAt,
        includeMetadata: opts.includeMetadata,
        includeSessionConfig: opts.includeSessionConfig,
        includeTimestamps: opts.includeTimestamps,
        includeTokens: opts.includeTokens,
        anonymous: opts.anonymous,
      })
      return finalize({ content, filename: `${slug}.json`, mimeType: "application/json" })
    }
    case "text": {
      const content = exportToPlainText({
        session: opts.session,
        messages: activeMessages,
        exportedAt,
        labels: opts.labels,
        includeTimestamps: opts.includeTimestamps,
      })
      return finalize({ content, filename: `${slug}.txt`, mimeType: "text/plain" })
    }
    case "html": {
      const html = exportToBeautifulHtml({
        session: opts.session,
        messages: activeMessages,
        exportedAt,
        labels: opts.labels,
        theme: opts.theme,
        customTheme: opts.customTheme,
        includeMetadata: opts.includeMetadata,
        includeSessionConfig: opts.includeSessionConfig,
        includeTimestamps: opts.includeTimestamps,
        includeTokens: opts.includeTokens,
        wallpaperDataUrl: opts.wallpaperDataUrl,
      } satisfies BeautifulHtmlOptions)
      return finalize({ content: html, filename: `${slug}.html`, mimeType: "text/html" })
    }
    case "animated": {
      const html = exportToAnimatedHtml({
        session: opts.session,
        messages: activeMessages,
        exportedAt,
        labels: opts.labels,
        theme: opts.theme,
        customTheme: opts.customTheme,
        includeMetadata: opts.includeMetadata,
        includeSessionConfig: opts.includeSessionConfig,
        includeTimestamps: opts.includeTimestamps,
        includeTokens: opts.includeTokens,
        wallpaperDataUrl: opts.wallpaperDataUrl,
      })
      return finalize({
        content: html,
        filename: `${slug}.animated.html`,
        mimeType: "text/html",
      })
    }
    case "jsonl": {
      const content = exportToJsonlPerMessage(opts.messages, opts.includeAllBranches ?? false, {
        activeBranchByGroup,
        includeTimestamps: opts.includeTimestamps,
        anonymous: opts.anonymous,
      })
      return finalize({ content, filename: `${slug}.jsonl`, mimeType: "application/x-ndjson" })
    }
    case "jsonl-chat": {
      const { content, truncatedPaths } = exportToJsonlChatWithMeta(
        opts.messages,
        opts.includeAllBranches ?? false,
        { activeBranchByGroup }
      )
      return finalize({
        content,
        filename: `${slug}.chat.jsonl`,
        mimeType: "application/x-ndjson",
        ...(truncatedPaths ? { truncatedPaths } : {}),
      })
    }
  }
}
