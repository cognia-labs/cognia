"use client"

import { useFormatter, useNow } from "next-intl"
import type { ReactNode } from "react"
import { MarkdownRenderer, type MarkdownDocumentAssets } from "@/components/chat/markdown-renderer"
import { ExternalLink } from "@/components/shared/external-link"
import type { PullRequestComment as Comment } from "@/lib/github/branch-pull-request"

/** Someone else's words: an image in them is a link, so reading loads nothing. */
const ASSETS: MarkdownDocumentAssets = {
  renderMedia: ({ src, alt }) => (
    <ExternalLink href={src} className="underline">
      {alt || src}
    </ExternalLink>
  ),
}

export function PullRequestMarkdown({ content }: { content: string }) {
  return (
    <div className="text-[13px] break-words">
      <MarkdownRenderer
        content={content}
        untrusted
        enableMath={false}
        enableMermaid={false}
        documentAssets={ASSETS}
      />
    </div>
  )
}

export function PullRequestCommentBody({
  comment,
  verdict,
}: {
  comment: Comment
  verdict?: ReactNode
}) {
  const format = useFormatter()
  const now = useNow({ updateInterval: 60_000 })
  const at = new Date(comment.createdAt)
  return (
    <div className="space-y-0.5" data-testid="pull-request-comment">
      <p className="flex flex-wrap items-center gap-x-1.5 text-[11px] text-muted-foreground">
        <span className="text-xs font-medium text-foreground">{comment.author}</span>
        {verdict}
        {Number.isNaN(at.getTime()) ? null : (
          <ExternalLink href={comment.url} className="hover:underline">
            <time dateTime={comment.createdAt}>{format.relativeTime(at, now)}</time>
          </ExternalLink>
        )}
      </p>
      <PullRequestMarkdown content={comment.body} />
    </div>
  )
}
