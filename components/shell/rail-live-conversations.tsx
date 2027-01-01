"use client"

/**
 * The conversations that need the person or are running, drawn in the
 * navigation rail while the list that would show them is off screen: folded,
 * or on another page. Each is its run ring around its title's first character;
 * the tooltip says the rest, and pressing it opens the conversation.
 *
 * It fills only the height the destinations leave, four at most. What does
 * not fit is still counted on the Conversations button.
 */

import { useMemo, useState } from "react"
import { usePathname, useRouter } from "next/navigation"
import { useTranslations } from "next-intl"

import { RunRing, type RunRingState } from "@/components/chat/run-ring"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useNeedsYouLines } from "@/hooks/chat/use-needs-you-lines"
import { useClientLiveQuery } from "@/hooks/data/use-client-live-query"
import { useElementAxisSize } from "@/hooks/use-element-axis-size"
import type { ConversationAttention } from "@/lib/chat/conversation-attention"
import { CHAT_ROUTE, focusSession, isOnChatRoute } from "@/lib/chat/focus-session"
import { sessionDisplayTitle } from "@/lib/chat/placeholder-title"
import { filterExposedSessions } from "@/lib/chat/session-exposure"
import { getSessionsByIds } from "@/lib/db/sessions"
import { useChatStore } from "@/stores/chat"
import type { ChatSession } from "@cognia/agent-config-types"
import { useOverlaySide } from "./rail-overlay-side"
import { useSidebarRowRoving } from "./sidebar-row-roving"

const NO_ROWS: readonly ChatSession[] = []
const MAX_RINGS = 4
/** One 36px ring and the gap above it. */
const RING_PITCH_PX = 40
/** The group's own margin, rule and padding. */
const GROUP_CHROME_PX = 20

export function RailLiveConversations({
  needsYou,
  working,
}: Pick<ConversationAttention, "needsYou" | "working">) {
  const t = useTranslations("desktop.guildRail")
  const onChatRoute = isOnChatRoute(usePathname())
  const activeSessionId = useChatStore((s) => s.activeSessionId)
  // The open conversation says its own state.
  const openId = onChatRoute ? activeSessionId : null
  const ids = useMemo(
    () => [...needsYou.keys(), ...working].filter((id) => id !== openId).sort(),
    [needsYou, working, openId]
  )
  const rows = useClientLiveQuery(
    () => (ids.length > 0 ? getSessionsByIds(ids) : Promise.resolve([])),
    [ids.join("\n")],
    NO_ROWS
  )
  const [space, setSpace] = useState<HTMLDivElement | null>(null)
  const freePx = useElementAxisSize(space, "height")
  const fits = Math.min(
    MAX_RINGS,
    Math.max(0, Math.floor((freePx - GROUP_CHROME_PX) / RING_PITCH_PX))
  )
  const shown = useMemo(
    () =>
      filterExposedSessions(rows ?? NO_ROWS, "main-list")
        .sort(
          (a, b) =>
            Number(needsYou.has(b.id)) - Number(needsYou.has(a.id)) || b.updatedAt - a.updatedAt
        )
        .slice(0, fits),
    [rows, needsYou, fits]
  )
  const waitingFor = useNeedsYouLines(needsYou)

  return (
    <div ref={setSpace} className="min-h-0 w-full flex-1" data-testid="guild-live-space">
      {shown.length > 0 ? (
        <div
          role="group"
          aria-label={t("liveGroup")}
          className="mx-auto mt-2 flex w-9 flex-col items-center gap-1 border-t border-border/60 pt-2.5"
          data-testid="guild-live"
        >
          {shown.map((session) => {
            const reasons = needsYou.get(session.id)
            return (
              <LiveConversationButton
                key={session.id}
                session={session}
                state={reasons ? (reasons[0] === "error" ? "failed" : "waiting") : "running"}
                detail={waitingFor.get(session.id) ?? t("liveRunning")}
                onChatRoute={onChatRoute}
              />
            )
          })}
        </div>
      ) : null}
    </div>
  )
}

function LiveConversationButton({
  session,
  state,
  detail,
  onChatRoute,
}: {
  session: ChatSession
  state: RunRingState
  detail: string
  onChatRoute: boolean
}) {
  const tRow = useTranslations("desktop.sessionRow")
  const router = useRouter()
  const side = useOverlaySide()
  const roving = useSidebarRowRoving(`live-${session.id}`, false)
  const title = sessionDisplayTitle(session.title, {
    untitled: tRow("untitled"),
    placeholder: tRow("placeholderTitle"),
  })
  const open = () => {
    const opened = focusSession(session, session.id, useChatStore.getState().setActiveSession)
    if (opened && !onChatRoute) router.push(CHAT_ROUTE)
  }
  return (
    <Tooltip delayDuration={300}>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          {...roving.rowProps}
          tabIndex={roving.tabIndex}
          onKeyDown={roving.onKeyDown}
          onFocus={roving.onFocus}
          onClick={open}
          aria-label={`${title}, ${detail}`}
          className="relative size-9 rounded-full hover:bg-foreground/[0.05]"
          data-testid={`guild-live-${session.id}`}
        >
          <RunRing state={state} strokeWidth={1.15} className="absolute inset-0.5 size-8" />
          <span aria-hidden className="text-xs font-semibold">
            {Array.from(title.trim())[0]?.toLocaleUpperCase()}
          </span>
        </Button>
      </TooltipTrigger>
      <TooltipContent side={side} className="max-w-64">
        <span className="block truncate font-medium">{title}</span>
        <span className="block truncate opacity-75">{detail}</span>
      </TooltipContent>
    </Tooltip>
  )
}
