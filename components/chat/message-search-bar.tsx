"use client"

// Find-in-conversation bar for the message list. Owns the query + hit cursor
// and reports upward: `onJump` scrolls the list, `onActiveHitChange` tells it
// which row to highlight. Kept out of MessageList so typing here re-renders the
// bar, not the conversation.

import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react"
import type { UIMessage } from "ai"
import { useTranslations } from "next-intl"
import { ChevronDownIcon, ChevronUpIcon, SearchIcon, XIcon } from "lucide-react"
import { useStableCallback } from "@/hooks/ui/use-stable-callback"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  createMessageSearch,
  hitAt,
  locateHit,
  stepHitIndex,
  type MessageSearchHit,
} from "@/lib/chat/message-search"

interface Props {
  messages: UIMessage[]
  /** Scroll the list to a hit. */
  onJump: (hit: MessageSearchHit) => void
  /** The occurrence to highlight, or null when there's no active hit. */
  onActiveHitChange: (hit: MessageSearchHit | null) => void
  onClose: () => void
}

function sameHit(left: MessageSearchHit | null, right: MessageSearchHit | null): boolean {
  return left?.id === right?.id && left?.offset === right?.offset && left?.needle === right?.needle
}

export const MessageSearchBar = memo(function MessageSearchBar({
  messages,
  onJump,
  onActiveHitChange,
  onClose,
}: Props) {
  const t = useTranslations("chat.search")
  const [query, setQuery] = useState("")
  // Where the reader went. Which occurrence that is now is worked out from it
  // below, so a list that changes around it moves nothing.
  const [chosen, setChosen] = useState<MessageSearchHit | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  const [search] = useState(createMessageSearch)
  const deferredQuery = useDeferredValue(query)
  const result = useMemo(() => search(messages, deferredQuery), [search, messages, deferredQuery])
  const { needle, total } = result
  const current = useMemo(() => {
    if (chosen?.needle === needle) return locateHit(result, chosen)
    const first = hitAt(result, 0)
    return first && { hit: first, position: 0 }
  }, [chosen, needle, result])

  // Opening the bar should put the caret in it — otherwise the shortcut that
  // opened it would need a second click to be useful.
  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  const jump = useStableCallback((position: number) => {
    const hit = hitAt(result, position)
    if (!hit) return
    setChosen(hit)
    onJump(hit)
  })

  // Live find: a new query lands on its own first occurrence, so the readout
  // and the viewport agree before the user presses anything and Enter can mean
  // plain "next". Only the query does that: a reply that streams another
  // occurrence, or older history arriving, must not move the reader.
  useEffect(() => {
    if (needle) jump(0)
  }, [jump, needle])

  // Report the highlight target as a plain effect rather than inside `jump`, so
  // it stays correct when the occurrence moves without the reader.
  const reported = useRef<MessageSearchHit | null>(null)
  useEffect(() => {
    const hit = current?.hit ?? null
    if (sameHit(reported.current, hit)) return
    reported.current = hit
    onActiveHitChange(hit)
  }, [current, onActiveHitChange])

  // Clear the highlight when the bar goes away, so a stale one can't outlive it.
  useEffect(
    () => () => {
      reported.current = null
      onActiveHitChange(null)
    },
    [onActiveHitChange]
  )

  const go = useCallback(
    (delta: number) => {
      if (current) jump(stepHitIndex(current.position, delta, total))
    },
    [current, jump, total]
  )

  const onKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLInputElement>) => {
      if (event.key === "Escape") {
        event.preventDefault()
        onClose()
        return
      }
      if (event.key !== "Enter") return
      event.preventDefault()
      go(event.shiftKey ? -1 : 1)
    },
    [onClose, go]
  )

  return (
    <div
      className="flex items-center gap-1.5 border-b bg-background/95 px-3 py-1.5"
      data-testid="message-search-bar"
    >
      <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <Input
        ref={inputRef}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={onKeyDown}
        placeholder={t("placeholder")}
        aria-label={t("label")}
        className="h-7 border-0 bg-transparent px-0 shadow-none focus-visible:ring-0"
      />
      <span
        className="shrink-0 text-xs tabular-nums text-muted-foreground"
        data-testid="message-search-count"
        aria-live="polite"
      >
        {query.trim() === ""
          ? ""
          : current === null
            ? t("noResults")
            : t("position", { current: current.position + 1, total })}
      </span>
      <Button
        variant="ghost"
        size="icon"
        className="size-6 shrink-0"
        aria-label={t("previous")}
        disabled={current === null}
        onClick={() => go(-1)}
      >
        <ChevronUpIcon className="size-3.5" />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        className="size-6 shrink-0"
        aria-label={t("next")}
        disabled={current === null}
        onClick={() => go(1)}
      >
        <ChevronDownIcon className="size-3.5" />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        className="size-6 shrink-0"
        aria-label={t("close")}
        onClick={onClose}
      >
        <XIcon className="size-3.5" />
      </Button>
    </div>
  )
})
