"use client"

/**
 * The thinking block rendered as one activity-stream row (`🧠 Thought for 3s ▸`),
 * not a standalone section — in an agent transcript a thought is the same kind of
 * record as a tool call (Claude Code's `Thought for Ns` marker, Cursor's
 * collapsible Thinking row). `Reasoning` still owns the duration and what the
 * block does untouched (open while it streams, the `display.reasoning` default);
 * a reader's own toggle wins over that and is remembered like a tool row's.
 */

import { useId, useMemo } from "react"
import { BrainIcon } from "lucide-react"
import { useTranslations } from "next-intl"
import { Streamdown, type StreamdownProps } from "streamdown"

import { Reasoning, useReasoning } from "@/components/ai-elements/reasoning"
import { Shimmer } from "@/components/ai-elements/shimmer"
import { resolveChatStreamdownConfig } from "@/components/chat/markdown/chat-streamdown-config"
import { createStreamingDocument } from "@/components/chat/markdown/streaming-document"
import { createStreamingComponents, StreamingBlock } from "@/components/chat/streaming-text-part"
import { useRememberedDisclosure } from "@/hooks/chat/use-remembered-disclosure"
import type {
  MessageMarkdownOptions,
  MessageRichControls,
} from "@cognia/plugin-contract/types/appearance/index"
import { InlineCopyButton, ToolRowShell } from "./tool-row"

export interface ReasoningPartProps {
  text: string
  /** This block is still being written, not just its turn. */
  isStreaming: boolean
  /** What the block does until the reader toggles it; open while streaming when absent. */
  defaultOpen?: boolean
  /** Where the reader's toggle is remembered (`lib/chat/disclosure-memory`). */
  memoryKey?: string
  projectRoot?: string | null
  markdown?: MessageMarkdownOptions
  richControls?: MessageRichControls
}

/** A thinking block whose body reads the configuration the answer's does. */
export function ReasoningPart({
  text,
  isStreaming,
  defaultOpen,
  memoryKey,
  projectRoot,
  markdown,
  richControls = "hover",
}: ReasoningPartProps) {
  const scope = useId()
  const document = useMemo(() => createStreamingDocument(scope), [scope])
  const streamdown = resolveChatStreamdownConfig(markdown)
  const components = useMemo(
    // Same typography, but outside plugin URL matching.
    () => createStreamingComponents(projectRoot, isStreaming, undefined, false),
    [projectRoot, isStreaming]
  )
  return (
    <Reasoning
      isStreaming={isStreaming}
      defaultOpen={defaultOpen}
      // Keep a finished thinking block in place instead of auto-collapsing it
      // the instant the answer streams in — the reasoning is part of the
      // transcript and should stay readable.
      closeOnFinish={false}
      // The row joins the activity stream — no section spacing.
      className="mb-0"
    >
      <ReasoningToolRow
        text={text}
        memoryKey={memoryKey}
        streamdownProps={{
          ...document.props(streamdown),
          BlockComponent: StreamingBlock,
          className: streamdown.config.className,
          codeBlockMaxHeight: "var(--rich-code-max-h)",
          components,
          controls: richControls === "hidden" ? false : { table: false },
          "data-rich-controls": richControls,
          isAnimating: isStreaming,
          lineNumbers: streamdown.lineNumbers,
          mode: isStreaming ? "streaming" : "static",
          plugins: streamdown.plugins,
          urlTransform: streamdown.urlTransform,
        }}
      />
    </Reasoning>
  )
}

export function ReasoningToolRow({
  text,
  memoryKey,
  streamdownProps,
}: {
  text: string
  memoryKey?: string
  streamdownProps: Omit<StreamdownProps, "children"> & { "data-rich-controls"?: string }
}) {
  const t = useTranslations("chat.message")
  const { isOpen, isStreaming, duration } = useReasoning()
  const [chosen, setChosen] = useRememberedDisclosure(memoryKey ?? null)
  const open = chosen ?? isOpen

  const label =
    isStreaming || duration === 0
      ? t("reasoning.streaming")
      : duration === undefined
        ? t("reasoning.completed")
        : t("reasoning.completedSeconds", { duration })

  return (
    <ToolRowShell
      // `data-status` still follows the thought's own lifecycle — in flight
      // while the model is thinking, settled once this block is done even if
      // the rest of the turn is still streaming — but no dot or verb label is
      // drawn: "Thought for 3 seconds" (shimmering while live) already says
      // both, and a coloured THINK before it only repeated the word.
      status={isStreaming ? "input-available" : "output-available"}
      showDot={false}
      open={open}
      onToggle={() => setChosen(!open)}
      ariaLabel={label}
      testId="reasoning-row"
      dataKind="reasoning"
      icon={<BrainIcon className="size-3.5 shrink-0" aria-hidden />}
      target={
        isStreaming ? (
          <Shimmer duration={1} className="font-mono text-xs">
            {label}
          </Shimmer>
        ) : (
          <span className="truncate font-mono text-xs">{label}</span>
        )
      }
      actions={
        text ? (
          <InlineCopyButton value={text} label={t("reasoning.copy")} testId="reasoning-copy" />
        ) : undefined
      }
    >
      <div className="mt-0.5 mb-1 text-xs leading-5 text-muted-foreground">
        <Streamdown {...streamdownProps}>{text}</Streamdown>
      </div>
    </ToolRowShell>
  )
}
