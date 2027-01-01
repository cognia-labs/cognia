"use client"

/**
 * Tells a screen reader what happened in a transcript.
 *
 * The transcript itself cannot be the live region. Its rows mount and unmount
 * as the reader scrolls and a reply re-renders many times a second, and a live
 * region reads all of that out as news. So the log is silent, and this says the
 * few things that are news: a reply started, ended or failed, and a message
 * that came from somewhere else. It reads the messages, never the page, so
 * scrolling, older history and a branch switch say nothing.
 */

import { useEffect, useRef, useState } from "react"
import type { UIMessage } from "ai"
import { useTranslations } from "next-intl"

import { extractPlainText } from "@/lib/inbox/extract-plain-text"
import { resolveMessageSpeaker, type SpeakerSource } from "@/lib/chat/speaker"
import { isOwnMessage } from "@/lib/chat/transcript-change"
import { activeReplyIndex, isTranscriptMarker } from "./active-reply"

/** As much of a message as is read out unasked. */
const EXCERPT_CHARS = 200

interface TranscriptAnnouncerProps {
  messages: readonly UIMessage[]
  /** The run's status as the surface knows it. `loading` counts as not open yet. */
  status: string
  /** Who the reader is in a shared conversation, where every row is signed. */
  ownAuthorId?: string | null
}

const isRunning = (status: string) => status === "streaming" || status === "awaiting_approval"

function excerptOf(message: UIMessage | undefined): string {
  const text = message ? extractPlainText(message.parts) : ""
  return text.length > EXCERPT_CHARS ? `${text.slice(0, EXCERPT_CHARS).trimEnd()}…` : text
}

/** The rows below the one that used to be last, or none when it is gone. */
function rowsSince(messages: readonly UIMessage[], last: UIMessage | undefined) {
  if (!last) return []
  const at = messages.findLastIndex((message) => message.id === last.id)
  return at === -1 ? [] : messages.slice(at + 1)
}

export function TranscriptAnnouncer({ messages, status, ownAuthorId }: TranscriptAnnouncerProps) {
  const t = useTranslations("chat.transcript.announce")
  const [news, setNews] = useState<{ turn: number; text: string } | null>(null)
  const seenRef = useRef<{ messages: readonly UIMessage[]; status: string } | null>(null)

  useEffect(() => {
    const seen = seenRef.current
    seenRef.current = status === "loading" ? null : { messages, status }
    if (!seen || status === "loading") return

    const lines: string[] = []
    const ended = isRunning(seen.status) && !isRunning(status)
    for (const message of rowsSince(messages, seen.messages.at(-1))) {
      if (isTranscriptMarker(message)) continue
      const text = excerptOf(message)
      if (!text) continue
      if (message.role === "user" && !isOwnMessage(message, ownAuthorId)) {
        const name = resolveMessageSpeaker(message as SpeakerSource)?.label
        if (name) lines.push(t("message", { name, text }))
      } else if (message.role === "assistant" && !ended && !isRunning(status)) {
        lines.push(t("reply", { text }))
      }
    }
    if (status !== seen.status) {
      if (status === "error") lines.push(t("replyFailed"))
      else if (status === "awaiting_approval") lines.push(t("approval"))
      else if (!isRunning(seen.status) && isRunning(status)) lines.push(t("replyStarted"))
      else if (ended) {
        // A surface that hands the finished turn to another list has already
        // dropped it from this one.
        const text =
          excerptOf(messages[activeReplyIndex(messages, "streaming")]) ||
          excerptOf(seen.messages[activeReplyIndex(seen.messages, "streaming")])
        lines.push(text ? t("replyFinishedText", { text }) : t("replyFinished"))
      }
    }
    if (lines.length === 0) return
    // Once per piece of news, not per frame: an effect is where the last render's
    // messages can be told from this one's.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setNews((previous) => ({ turn: (previous?.turn ?? 0) + 1, text: lines.join(" ") }))
  }, [messages, status, ownAuthorId, t])

  return (
    <div role="status" aria-live="polite" className="sr-only" data-testid="transcript-announcer">
      {/* Keyed, so the same words said twice are two announcements. */}
      {news ? <p key={news.turn}>{news.text}</p> : null}
    </div>
  )
}
