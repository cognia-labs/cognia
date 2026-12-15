"use client"

import { cn } from "@/lib/utils"
import { MarkdownRenderer } from "@/components/chat/markdown-renderer"
import { useMessageDisplay } from "@/hooks/chat/use-message-display"

export default function MarkdownText({
  text,
  title,
  className,
}: {
  text: string
  title?: string
  className?: string
}) {
  // ADR-0127: the share view reads the *global* message-display preference
  // only (there is no session to override it); a visitor without settings
  // simply gets the balanced preset defaults.
  const display = useMessageDisplay()
  return (
    <article
      className={cn("mx-auto w-full max-w-3xl", className)}
      data-body-font={display.bodyFont}
    >
      {title ? <h1 className="mb-4 text-xl font-semibold text-foreground">{title}</h1> : null}
      {/* A share link is someone else's text rendered in this app's origin:
          no raw HTML, live A2UI, file links or app-scheme links. HTML
          payloads get a sandboxed frame for the same reason. Math stays,
          because the text is a document, not a chat message. */}
      <MarkdownRenderer
        content={text}
        enableEnhancedImages={false}
        markdown={display.markdown}
        untrusted
        untrustedMath
        className="rounded-lg border border-transparent bg-muted/50 p-4"
      />
    </article>
  )
}
