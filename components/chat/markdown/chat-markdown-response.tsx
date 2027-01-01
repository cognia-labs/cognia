"use client"

import { memo, useId, useMemo } from "react"

import { MessageResponse } from "@/components/ai-elements/message"
import { createStreamingComponents, StreamingBlock } from "@/components/chat/streaming-text-part"
import { useMessageRenderContext } from "@/components/chat/message-render-context"
import { useMessageDisplay } from "@/hooks/chat/use-message-display"
import { cn } from "@/lib/utils"

import { resolveChatStreamdownConfig } from "./chat-streamdown-config"
import { createStreamingDocument } from "./streaming-document"

/**
 * Assistant Markdown outside the chat transcript (the pet's replies, the
 * skill editor's suggestions) drawn with the chat configuration: the
 * user's display knobs, the app's fence renderers, and the chat sanitize and
 * URL policy, which a bare `MessageResponse` leaves at Streamdown's defaults.
 * The surface keeps its own typography; only the knob classes are added.
 */
export const ChatMarkdownResponse = memo(function ChatMarkdownResponse({
  children,
  className,
  isAnimating = false,
}: {
  children: string
  className?: string
  /** True while the text is still arriving. */
  isAnimating?: boolean
}) {
  // Inside a message it draws with that transcript's knobs.
  const inherited = useMessageRenderContext().messageDisplay?.markdown
  const display = useMessageDisplay()
  const streamdown = resolveChatStreamdownConfig(inherited ?? display.markdown)
  const { config } = streamdown
  const components = useMemo(
    () => createStreamingComponents(null, isAnimating, undefined, true),
    [isAnimating]
  )
  const scope = useId()
  const document = useMemo(() => createStreamingDocument(scope), [scope])
  return (
    <MessageResponse
      {...document.props(streamdown)}
      BlockComponent={StreamingBlock}
      className={cn(config.knobClassName, className)}
      components={components}
      controls={{ table: false }}
      isAnimating={isAnimating}
      lineNumbers={streamdown.lineNumbers}
      mode={isAnimating ? "streaming" : "static"}
      plugins={streamdown.plugins}
      urlTransform={streamdown.urlTransform}
    >
      {children}
    </MessageResponse>
  )
})
