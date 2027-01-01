"use client"

/**
 * What stands in for the conversation list while it is folded: the way to open
 * it, a new conversation, and, when the navigation rail is off screen too, how
 * many conversations are waiting, which the rail would otherwise say.
 *
 * They sit at the chat pane's corner on the list's own edge. A pane with a
 * header draws them as the header's first controls (`chat-header.tsx`); the
 * welcome has no header, so there they float on the same row and leave out the
 * new conversation, which the welcome already is.
 */

import { useContext } from "react"
import { SquarePenIcon } from "lucide-react"
import { useTranslations } from "next-intl"

import { NeedsYouElsewhere } from "@/components/chat/needs-you-elsewhere"
import { PanePositionContext, paneTouchesEdge } from "@/components/chat/pane-position"
import { Button } from "@/components/ui/button"
import { useConversationAttention } from "@/hooks/chat/use-conversation-attention"
import { isRailHidden } from "@/lib/shell/rail-hidden"
import { useShellHasTitleBar } from "@/hooks/shell/use-shell-has-title-bar"
import { focusSession } from "@/lib/chat/focus-session"
import { newChatAction } from "@/lib/desktop/menu-actions"
import { cn } from "@/lib/utils"
import { useChatStore } from "@/stores/chat"
import { useSettingsStore } from "@/stores/settings/settings-store"
import { useUIStore } from "@/stores/ui/ui-store"
import { DEFAULT_SIDEBAR_SIDE, type SidebarSide } from "@cognia/plugin-contract/types/shell/sidebar"

import { ConversationListToggle, LIST_CONTROL_CLASS } from "./conversation-list-toggle"
import { useTitleBarProjectionScope } from "./title-bar-outlets"

/**
 * The edge this pane draws the controls on, or `null` when it draws none: the
 * list is open, this is no pane of the chat workspace (an embedded chat has no
 * list to open), or another pane is the one beside the list.
 */
export function useCollapsedListEdge(): SidebarSide | null {
  const inWorkspace = useTitleBarProjectionScope()
  const collapsed = useUIStore((s) => s.sidebarCollapsed)
  const side = useSettingsStore((s) => s.settings?.sidebarSide ?? DEFAULT_SIDEBAR_SIDE)
  const position = useContext(PanePositionContext)
  if (!inWorkspace || !collapsed) return null
  return paneTouchesEdge(position, side) ? side : null
}

export interface CollapsedListControlsProps {
  /** The pane has no header row: float on the one it would have. */
  floating?: boolean
}

export function CollapsedListControls({ floating = false }: CollapsedListControlsProps) {
  const side = useCollapsedListEdge()
  return side ? <Controls side={side} floating={floating} /> : null
}

function Controls({ side, floating }: { side: SidebarSide; floating: boolean }) {
  const t = useTranslations("desktop.channelList")
  const setSidebarCollapsed = useUIStore((s) => s.setSidebarCollapsed)
  const hasTitleBar = useShellHasTitleBar()
  const railHidden = useUIStore(isRailHidden)
  return (
    <div
      className={cn(
        "hidden shrink-0 items-center gap-0.5 md:flex",
        side === "right" && "flex-row-reverse",
        floating && "absolute top-0 z-10 h-[var(--chrome-h)]",
        floating && (side === "right" ? "right-2" : "left-2")
      )}
      data-testid="collapsed-list-controls"
      data-side={side}
    >
      {hasTitleBar ? null : (
        <ConversationListToggle
          action="expand"
          side={side}
          onToggle={() => setSidebarCollapsed(false)}
          testId="chat-sidebar-toggle"
        />
      )}
      {floating ? null : (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={LIST_CONTROL_CLASS}
          onClick={newChatAction}
          aria-label={t("newChat")}
          title={t("newChat")}
          data-testid="chat-header-new-conversation"
        >
          <SquarePenIcon aria-hidden />
        </Button>
      )}
      {railHidden ? <NeedsYouHere /> : null}
    </div>
  )
}

/** The rail's count while the rail is hidden, with the conversations behind it. */
function NeedsYouHere() {
  const t = useTranslations("conversations.needsYou")
  const tRail = useTranslations("desktop.guildRail")
  const { needsYou } = useConversationAttention()
  const activeSessionId = useChatStore((s) => s.activeSessionId)
  return (
    <NeedsYouElsewhere
      needsYou={needsYou}
      shownIds={activeSessionId ? [activeSessionId] : []}
      onOpen={(session) =>
        focusSession(session, session.id, useChatStore.getState().setActiveSession)
      }
      label={(count) => tRail("needsYouCount", { count })}
      hint={t("hintOther")}
      triggerClassName="w-auto px-2 text-warning-ink hover:text-warning-ink"
      testId="chat-header-needs-you"
    />
  )
}
