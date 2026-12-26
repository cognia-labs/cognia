"use client"

/**
 * The conversations that need the person but are not in the list beside this.
 *
 * The navigation counts every one of them (`useConversationAttention`), while
 * a conversation list shows one workspace, one side of the archive and
 * whatever a search or a filter left. The count then named conversations the
 * reader had no way to find. This is the same set of ids, minus the ones on
 * screen: opening one goes straight to it, and the list keeps its view, search
 * and filters.
 */

import { useMemo } from "react"
import { useTranslations } from "next-intl"
import { BellRingIcon, ChevronDownIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { useClientLiveQuery } from "@/hooks/data/use-client-live-query"
import { useWorkspaceNames } from "@/hooks/workspace/use-workspace-names"
import type { ConversationAttention } from "@/lib/chat/conversation-attention"
import { sessionDisplayTitle } from "@/lib/chat/placeholder-title"
import { filterExposedSessions } from "@/lib/chat/session-exposure"
import { getSessionsByIds } from "@/lib/db/sessions"
import { cn } from "@/lib/utils"
import type { ChatSession } from "@cognia/agent-config-types"

const NO_ROWS: readonly ChatSession[] = []

export interface NeedsYouElsewhereProps {
  /** Every conversation that needs the person: what the navigation counts. */
  needsYou: ConversationAttention["needsYou"]
  /** The conversations on screen in the list. */
  shownIds: readonly string[]
  /** Open one. It may be of another workspace, so the row comes with it. */
  onOpen: (session: ChatSession) => void
  className?: string
  triggerClassName?: string
  itemClassName?: string
  testId?: string
}

export function NeedsYouElsewhere({ needsYou, shownIds, ...props }: NeedsYouElsewhereProps) {
  const ids = useMemo(() => {
    if (needsYou.size === 0) return []
    const shown = new Set(shownIds)
    return [...needsYou.keys()].filter((id) => !shown.has(id)).sort()
  }, [needsYou, shownIds])
  return ids.length > 0 ? <ElsewhereMenu ids={ids} {...props} /> : null
}

function ElsewhereMenu({
  ids,
  onOpen,
  className,
  triggerClassName,
  itemClassName,
  testId = "needs-you-elsewhere",
}: Omit<NeedsYouElsewhereProps, "needsYou" | "shownIds"> & { ids: readonly string[] }) {
  const t = useTranslations("conversations.needsYou")
  const tRow = useTranslations("desktop.sessionRow")
  const { byId: workspaceNameById } = useWorkspaceNames()
  const rows = useClientLiveQuery(() => getSessionsByIds(ids), [ids.join("\n")], NO_ROWS)
  const sessions = useMemo(
    () =>
      filterExposedSessions(rows ?? NO_ROWS, "main-list").sort((a, b) => b.updatedAt - a.updatedAt),
    [rows]
  )
  if (sessions.length === 0) return null
  return (
    <div className={className} data-testid={testId}>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={cn(
              "h-7 w-full min-w-0 justify-start gap-1.5 px-2 text-xs font-medium",
              triggerClassName
            )}
            data-testid={`${testId}-trigger`}
          >
            <BellRingIcon className="size-3.5 text-primary" aria-hidden />
            <span className="min-w-0 truncate">{t("more", { count: sessions.length })}</span>
            <ChevronDownIcon className="ml-auto size-3.5 text-muted-foreground" aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          collisionPadding={8}
          className="w-64"
          data-testid={`${testId}-menu`}
        >
          <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
            {t("hint")}
          </DropdownMenuLabel>
          {sessions.map((session) => {
            const where = [
              session.projectId ? workspaceNameById.get(session.projectId) : undefined,
              session.archivedAt != null ? t("archived") : undefined,
            ].filter(Boolean)
            return (
              <DropdownMenuItem
                key={session.id}
                className={cn("flex-col items-start gap-0", itemClassName)}
                onSelect={() => onOpen(session)}
                data-testid={`${testId}-${session.id}`}
              >
                <span className="w-full truncate">
                  {sessionDisplayTitle(session.title, {
                    untitled: tRow("untitled"),
                    placeholder: tRow("placeholderTitle"),
                  })}
                </span>
                {where.length > 0 ? (
                  <span className="w-full truncate text-[11px] text-muted-foreground">
                    {where.join(" · ")}
                  </span>
                ) : null}
              </DropdownMenuItem>
            )
          })}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}
