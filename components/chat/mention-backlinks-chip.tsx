"use client"

/**
 * "Referenced by N conversations" — the reverse of an `@` mention.
 *
 * Shaped after the provenance chip family already in the chat header
 * (`branch-lineage-chip`, `branch-children-chip`, `imported-origin-chip`): a
 * small self-hiding chip that costs nothing when there is nothing to say, and
 * opens a list that navigates. This is the fourth question of the same kind —
 * where did this come from, what came out of it, and now, who else reached for
 * it.
 *
 * The data has been on disk the whole time. `metadata.mentions` is written on
 * every user message that cites something, and until the backlink index
 * (`lib/db/mention-links.ts`) it was only ever read in the forward direction.
 *
 * Renders nothing for a record nothing has referenced.
 */

import { useCallback, useEffect, useState } from "react"
import { usePathname, useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import { CornerUpLeftIcon } from "lucide-react"
import { toast } from "sonner"

import {
  EMPTY_BACKLINKS,
  EMPTY_MESSAGE_BACKLINKS,
  loadBacklinks,
  loadMessageBacklinks,
  type BacklinkSummary,
  type BacklinkTarget,
  type MessageBacklinkSummary,
} from "@/lib/chat/mentions/backlinks"
import { jumpToSessionMessageOutcome } from "@/lib/chat/cross-session-jump"
import { CHAT_ROUTE, focusSessionInItsWorkspace, isOnChatRoute } from "@/lib/chat/focus-session"
import { onSearchIndexProgress } from "@/lib/chat/search/indexer"
import { trackEvent } from "@/lib/telemetry/events/track-event"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { cn } from "@/lib/utils"

export interface MentionBacklinksChipProps {
  target: BacklinkTarget
  /**
   * Conversation to leave out — the one being displayed. A turn citing an
   * earlier turn of its own chat is a real citation but not a backlink in the
   * sense the badge means, which is "who ELSE reached for this".
   */
  excludeSessionId?: string
  className?: string
}

/** Whether two answers say the same thing, so an unchanged re-read renders nothing. */
function sameSummary(a: BacklinkSummary, b: BacklinkSummary): boolean {
  return (
    a.total === b.total &&
    a.conversations === b.conversations &&
    a.groups.length === b.groups.length &&
    a.groups.every((group, index) => {
      const other = b.groups[index]!
      return (
        group.sessionId === other.sessionId &&
        group.messageId === other.messageId &&
        group.sessionTitle === other.sessionTitle &&
        group.count === other.count
      )
    })
  )
}

/**
 * Load a record's backlinks, and load them again whenever the index moves on.
 *
 * Not a `useLiveQuery`: the index is written by an idle indexer that runs after
 * every turn, so a live subscription would re-render this chip on unrelated
 * conversations' writes. But reading only on mount left an open panel wrong
 * until it was reopened — a citation indexed a moment later, or one deleted,
 * never showed. So a finished index pass re-reads (one index probe), and the
 * chip re-renders only when the answer actually changed.
 */
export function useBacklinks(target: BacklinkTarget, excludeSessionId?: string): BacklinkSummary {
  const [summary, setSummary] = useState<BacklinkSummary>(EMPTY_BACKLINKS)
  const [indexPass, setIndexPass] = useState(0)
  const { refKind, refId } = target

  useEffect(() => onSearchIndexProgress(() => setIndexPass((n) => n + 1)), [])

  useEffect(() => {
    let cancelled = false
    const keep = (next: BacklinkSummary) => {
      if (!cancelled) setSummary((current) => (sameSummary(current, next) ? current : next))
    }
    loadBacklinks({ refKind, refId }, excludeSessionId ? { excludeSessionId } : {})
      .then(keep)
      // A backlink panel that cannot read stays empty and silent. It is an
      // extra, and failing loudly would be worse than not showing it.
      .catch(() => keep(EMPTY_BACKLINKS))
    return () => {
      cancelled = true
    }
  }, [refKind, refId, excludeSessionId, indexPass])

  return summary
}

/** Whether two answers about a conversation's cited messages say the same thing. */
function sameMessageSummary(a: MessageBacklinkSummary, b: MessageBacklinkSummary): boolean {
  return (
    a.cited === b.cited &&
    a.turns === b.turns &&
    a.conversations === b.conversations &&
    a.messages.length === b.messages.length &&
    a.messages.every((message, index) => {
      const other = b.messages[index]!
      return (
        message.messageId === other.messageId &&
        message.title === other.title &&
        sameSummary(message.citedBy, other.citedBy)
      )
    })
  )
}

/**
 * The messages of one conversation other conversations cited, re-read when the
 * index moves on, like {@link useBacklinks}.
 */
export function useMessageBacklinks(sessionId: string): MessageBacklinkSummary {
  const [summary, setSummary] = useState<MessageBacklinkSummary>(EMPTY_MESSAGE_BACKLINKS)
  const [indexPass, setIndexPass] = useState(0)

  useEffect(() => onSearchIndexProgress(() => setIndexPass((n) => n + 1)), [])

  useEffect(() => {
    let cancelled = false
    const keep = (next: MessageBacklinkSummary) => {
      if (!cancelled) setSummary((current) => (sameMessageSummary(current, next) ? current : next))
    }
    loadMessageBacklinks(sessionId)
      .then(keep)
      .catch(() => keep(EMPTY_MESSAGE_BACKLINKS))
    return () => {
      cancelled = true
    }
  }, [sessionId, indexPass])

  return summary
}

/**
 * Open a citing turn from wherever the list is shown.
 *
 * The same three steps the ⌘K palette takes: follow the conversation into its
 * workspace, come to the chat page when the list sits on another one (a
 * memory, an issue), and land on the exact turn. The list used to only switch
 * the store's active conversation, so from `/memory` or `/issues` the click did
 * nothing visible, and a turn that could not be reached failed silently.
 */
export function useOpenCitingTurn(): (sessionId: string, messageId: string) => void {
  const t = useTranslations("chat.backlinks")
  const router = useRouter()
  const pathname = usePathname()
  return useCallback(
    (sessionId: string, messageId: string) => {
      void (async () => {
        if (!(await focusSessionInItsWorkspace(sessionId))) return
        if (!isOnChatRoute(pathname)) router.push(CHAT_ROUTE)
        const outcome = await jumpToSessionMessageOutcome(sessionId, messageId, {
          align: "center",
        })
        void trackEvent("chat.reference.jumped", { via: "backlink", outcome })
        if (outcome === "missing") toast.error(t("jumpMissing"))
        else if (outcome === "unavailable") toast.error(t("jumpUnavailable"))
        // `left`: the person went somewhere else meanwhile; nothing to say.
      })().catch(() => toast.error(t("jumpUnavailable")))
    },
    [pathname, router, t]
  )
}

/**
 * The list body, reusable outside the chat header.
 *
 * Same component behind the chip's dropdown and the record detail panels
 * (`/memory`, `/issues`, a plan), because "which conversations used this" is
 * one question with one answer wherever it is asked.
 */
export function MentionBacklinksList({ summary }: { summary: BacklinkSummary }) {
  const t = useTranslations("chat.backlinks")
  // Lands on the exact citing turn, not on the conversation's tail — the point
  // of the list is to show you what someone said about it.
  const open = useOpenCitingTurn()

  return (
    <>
      {summary.groups.map((group) => (
        <DropdownMenuItem
          key={group.sessionId}
          className="text-xs"
          data-testid="mention-backlink-row"
          onSelect={() => open(group.sessionId, group.messageId)}
        >
          <span className="truncate">{group.sessionTitle}</span>
          {group.count > 1 ? (
            <span className="ml-auto shrink-0 pl-2 text-muted-foreground">
              {t("timesInConversation", { count: group.count })}
            </span>
          ) : null}
        </DropdownMenuItem>
      ))}
    </>
  )
}

export function MentionBacklinksChip({
  target,
  excludeSessionId,
  className,
}: MentionBacklinksChipProps) {
  const t = useTranslations("chat.backlinks")
  const summary = useBacklinks(target, excludeSessionId)

  if (summary.conversations === 0) return null

  const label = t("chipLabel", { count: summary.conversations })

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          title={label}
          aria-label={label}
          data-testid="mention-backlinks-chip"
          className={cn(
            "flex min-w-0 shrink items-center gap-1 rounded px-1 text-[11px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline",
            className
          )}
        >
          <CornerUpLeftIcon className="size-3 shrink-0" aria-hidden />
          <span className="truncate">{label}</span>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-w-[20rem]">
        <DropdownMenuLabel className="text-xs">{t("listLabel")}</DropdownMenuLabel>
        <MentionBacklinksList summary={summary} />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * "N messages referenced elsewhere" — the conversation's own messages that
 * other conversations picked one by one (`@msg:`, `@prompt:`, `^`), beside the
 * chip that counts picks of the whole conversation. Each message opens to the
 * conversations that cited it, and to the message itself.
 *
 * Renders nothing when no message of the conversation was cited elsewhere.
 */
export function CitedMessagesChip({
  sessionId,
  className,
}: {
  sessionId: string
  className?: string
}) {
  const t = useTranslations("chat.backlinks")
  const summary = useMessageBacklinks(sessionId)
  const open = useOpenCitingTurn()

  if (summary.cited === 0) return null

  const label = t("messagesChipLabel", { count: summary.cited })

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          title={label}
          aria-label={label}
          data-testid="cited-messages-chip"
          className={cn(
            "flex min-w-0 shrink items-center gap-1 rounded px-1 text-[11px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline",
            className
          )}
        >
          <CornerUpLeftIcon className="size-3 shrink-0" aria-hidden />
          <span className="truncate">{label}</span>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-w-[20rem]">
        <DropdownMenuLabel className="text-xs">{t("messagesListLabel")}</DropdownMenuLabel>
        {summary.messages.map((message) => (
          <DropdownMenuSub key={message.messageId}>
            <DropdownMenuSubTrigger className="text-xs" data-testid="cited-message-row">
              <span className="truncate">{message.title}</span>
              <span className="ml-auto shrink-0 pl-2 text-muted-foreground">
                {t("chipLabel", { count: message.citedBy.conversations })}
              </span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="max-w-[20rem]">
              <DropdownMenuItem
                className="text-xs"
                data-testid="cited-message-show"
                onSelect={() => open(sessionId, message.messageId)}
              >
                {t("showMessage")}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <MentionBacklinksList summary={message.citedBy} />
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * The record-side panel: the same answer, rendered inline instead of behind a
 * chip.
 *
 * A memory's or an issue's detail view has room to say it outright, and the
 * question is more load-bearing there — "is anything actually using this" is
 * how you decide whether a record still earns its place.
 */
export function MentionBacklinksPanel({
  target,
  className,
}: {
  target: BacklinkTarget
  className?: string
}) {
  const t = useTranslations("chat.backlinks")
  const summary = useBacklinks(target)
  const open = useOpenCitingTurn()

  if (summary.conversations === 0) return null

  return (
    <div className={cn("mt-2 text-xs", className)} data-testid="mention-backlinks-panel">
      <p className="mb-1 text-muted-foreground">
        {t("panelTitle")} · {t("chipLabel", { count: summary.conversations })}
      </p>
      <ul className="space-y-0.5">
        {summary.groups.map((group) => (
          <li key={group.sessionId}>
            <button
              type="button"
              data-testid="mention-backlink-row"
              onClick={() => open(group.sessionId, group.messageId)}
              className="flex w-full min-w-0 items-center gap-2 rounded px-1 py-0.5 text-left underline-offset-2 hover:bg-muted/50 hover:underline"
            >
              <span className="truncate">{group.sessionTitle}</span>
              {group.count > 1 ? (
                <span className="ml-auto shrink-0 text-muted-foreground">
                  {t("timesInConversation", { count: group.count })}
                </span>
              ) : null}
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}
