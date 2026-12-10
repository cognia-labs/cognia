"use client"

/* eslint-disable @next/next/no-img-element -- captured blobs are object URLs, not optimisable images */

/**
 * The rendered view of one captured ledger resource: Markdown, HTML and SVG
 * (sanitised, or run in a script-only sandbox on request), JSON, and media
 * from a downloaded blob. The text of a resource is shown by the shared file
 * preview surface; this is the "what it looks like" half the surface does not
 * cover, for bytes that live in the ledger rather than in a workspace.
 */

import DOMPurify from "dompurify"
import { useTranslations } from "next-intl"

import { MarkdownRenderer } from "@/components/chat/markdown-renderer"
import type { ResourceChange } from "@/lib/task-workspace/types"

/** Media types whose preview is a sanitised (or sandboxed) document. */
export function runnablePreview(mediaType: string): boolean {
  return mediaType === "text/html" || mediaType === "image/svg+xml"
}

/** Media types previewed from a downloaded blob rather than from text. */
export function blobPreview(mediaType: string): boolean {
  return (
    (mediaType.startsWith("image/") && !runnablePreview(mediaType)) ||
    mediaType.startsWith("audio/") ||
    mediaType.startsWith("video/") ||
    mediaType === "application/pdf"
  )
}

export function LedgerResourcePreview({
  resource,
  content,
  blobUrl,
  runSandboxed,
}: {
  resource: Pick<ResourceChange, "path" | "mediaType">
  content: string | null
  blobUrl: string | null
  runSandboxed: boolean
}) {
  const t = useTranslations("artifacts.workspace.taskResources")
  if (resource.mediaType === "text/markdown" && content !== null)
    return <MarkdownRenderer content={content} rhythm="document" />
  if (runnablePreview(resource.mediaType) && content !== null) {
    const body = runSandboxed
      ? content
      : DOMPurify.sanitize(
          content,
          resource.mediaType === "image/svg+xml"
            ? { USE_PROFILES: { svg: true, svgFilters: true } }
            : { WHOLE_DOCUMENT: true }
        )
    const scriptPolicy = runSandboxed ? "; script-src 'unsafe-inline'" : ""
    const srcDoc = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; connect-src 'none'; img-src data: blob:; media-src data: blob:; style-src 'unsafe-inline'${scriptPolicy}"><body>${body}</body>`
    return (
      <iframe
        title={t("preview")}
        sandbox={runSandboxed ? "allow-scripts" : ""}
        srcDoc={srcDoc}
        className="h-full min-h-80 w-full rounded-md border"
        data-testid="ledger-preview-document"
      />
    )
  }
  if (resource.mediaType === "application/json" && content !== null) {
    let formatted = content
    try {
      formatted = JSON.stringify(JSON.parse(content), null, 2)
    } catch {
      // Not valid JSON after all: show it as captured.
    }
    return (
      <pre className="whitespace-pre-wrap font-mono text-xs [overflow-wrap:anywhere]">
        {formatted}
      </pre>
    )
  }
  if (resource.mediaType.startsWith("image/") && blobUrl)
    return (
      <img src={blobUrl} alt={resource.path} className="max-h-full max-w-full object-contain" />
    )
  if (resource.mediaType.startsWith("audio/") && blobUrl)
    return <audio controls src={blobUrl} className="w-full" />
  if (resource.mediaType.startsWith("video/") && blobUrl)
    return <video controls src={blobUrl} className="max-h-full max-w-full" />
  if (resource.mediaType === "application/pdf" && blobUrl)
    return (
      <iframe
        title={resource.path}
        sandbox=""
        src={blobUrl}
        className="h-full min-h-96 w-full border"
      />
    )
  return <p className="text-sm text-muted-foreground">{t("previewUnavailable")}</p>
}
