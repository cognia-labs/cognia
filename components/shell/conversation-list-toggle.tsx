"use client"

/**
 * The control that folds the conversation list and brings it back.
 *
 * One component wherever it stands: on the list's own first row while the list
 * is open or floating, and at the head of the chat pane once it is folded
 * (`collapsed-list-controls.tsx`). Both put it 8px in from the navigation
 * rail on the same chrome row, so the button does not move under the pointer
 * when the list goes. Where the shell has a title bar, the bar's own toggle is
 * the one that is always there, and neither of these is drawn.
 */

import { PanelLeftIcon, PanelRightIcon } from "lucide-react"
import { useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import { useAppShortcutLabel } from "@/hooks/shortcuts/use-app-shortcut-label"
import type { SidebarSide } from "@cognia/plugin-contract/types/shell/sidebar"

/** The list's chrome-row controls: 28px, one weight. */
export const LIST_CONTROL_CLASS =
  "size-7 shrink-0 rounded-md text-muted-foreground hover:bg-foreground/[0.07] hover:text-foreground [&_svg]:size-4"

export interface ConversationListToggleProps {
  /** What pressing it does to the list. */
  action: "collapse" | "expand"
  /** Which window edge the list is on. */
  side: SidebarSide
  onToggle: () => void
  testId: string
}

export function ConversationListToggle({
  action,
  side,
  onToggle,
  testId,
}: ConversationListToggleProps) {
  const t = useTranslations("desktop.channelList")
  const tRail = useTranslations("desktop.guildRail")
  const shortcut = useAppShortcutLabel("shell.sidebar.toggle")
  const label = t(action === "collapse" ? "collapseSidebar" : "expandSidebar")
  const Icon = side === "right" ? PanelRightIcon : PanelLeftIcon
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className={LIST_CONTROL_CLASS}
      onClick={onToggle}
      aria-label={label}
      aria-controls="conversation-sidebar"
      aria-expanded={action === "collapse"}
      title={shortcut.label ? tRail("shortcutHint", { label, shortcut: shortcut.label }) : label}
      aria-keyshortcuts={shortcut.aria}
      data-testid={testId}
    >
      <Icon aria-hidden />
    </Button>
  )
}
