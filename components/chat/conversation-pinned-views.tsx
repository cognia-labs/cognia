"use client"

import { useState, type ReactElement } from "react"
import { useTranslations } from "next-intl"
import {
  ArrowDownIcon,
  ArrowDownUpIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  FilterIcon,
  LayersIcon,
  LogOutIcon,
  PinOffIcon,
  RotateCcwIcon,
  SaveIcon,
  SettingsIcon,
  TelescopeIcon,
  type LucideIcon,
} from "lucide-react"

import {
  ManageConversationViewsDialog,
  useConversationViewLabel,
  type ConversationFilterViewModel,
} from "@/components/chat/conversation-filter-controls"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import {
  CONVERSATION_VIEW_DIMENSIONS,
  type ConversationViewDimension,
  type ResolvedConversationView,
} from "@/lib/chat/conversation-views"

const DIMENSION_ICON: Record<ConversationViewDimension, LucideIcon> = {
  filters: FilterIcon,
  sortBy: ArrowDownUpIcon,
  groupBy: LayersIcon,
  search: TelescopeIcon,
}

/** A view's glyph: the first thing it changes about the list. */
export function ConversationViewIcon({
  view,
  className,
}: {
  view: ResolvedConversationView
  className?: string
}) {
  const dimension = CONVERSATION_VIEW_DIMENSIONS.find((key) => view.overlay[key] !== undefined)
  const Icon = DIMENSION_ICON[dimension ?? "filters"]
  return <Icon className={className} aria-hidden />
}

/** What a surface needs to draw one pinned view. */
export interface PinnedViewItem {
  view: ResolvedConversationView
  label: string
  /** For `aria-pressed`: `"mixed"` while the list is in the view but was changed since. */
  pressed: boolean | "mixed"
  /** What a press does, where the label alone does not say it. */
  title: string
  onPress: () => void
}

export interface ConversationPinnedViewsProps {
  model: ConversationFilterViewModel
  /** Which way the surface lays them out: decides the arrows of the move entries. */
  orientation: "vertical" | "horizontal"
  className?: string
  /** Extra classes for each menu entry (the phone's 44px floor). */
  menuItemClassName?: string
  testId: string
  /** Draw one. The element is the context menu's trigger, so it takes a ref and rest props. */
  children: (item: PinnedViewItem) => ReactElement
}

/**
 * The views the user pinned above the conversation list, as toggles: a press
 * enters one, a press on the one in effect leaves it and puts the list back.
 * One that was changed since is reset first, so a press never drops a change
 * and leaves at the same time.
 *
 * Shared by the desktop sidebar and the phone list, which draw their own rows.
 * Renders nothing while nothing is pinned.
 */
export function ConversationPinnedViews({
  model,
  orientation,
  className,
  menuItemClassName,
  testId,
  children,
}: ConversationPinnedViewsProps) {
  const t = useTranslations("conversationFilters")
  const labelOf = useConversationViewLabel()
  const [manageOpen, setManageOpen] = useState(false)
  const { pinnedViews, activeView, activeViewDrift, actions } = model
  const modified = activeViewDrift.length > 0
  const [EarlierIcon, LaterIcon] =
    orientation === "vertical" ? [ArrowUpIcon, ArrowDownIcon] : [ArrowLeftIcon, ArrowRightIcon]
  return (
    <>
      {pinnedViews.length > 0 ? (
        <div
          role="group"
          aria-label={t("views.pinnedLabel")}
          className={className}
          data-testid={testId}
        >
          {pinnedViews.map((view, index) => {
            const active = activeView?.id === view.id
            const label = labelOf(view)
            return (
              <ContextMenu key={view.id}>
                <ContextMenuTrigger asChild>
                  {children({
                    view,
                    label,
                    pressed: active ? (modified ? "mixed" : true) : false,
                    title: !active
                      ? label
                      : modified
                        ? t("views.modifiedChip", { name: label })
                        : `${label} · ${t("views.leave")}`,
                    onPress: () =>
                      active && !modified ? actions.leaveView() : actions.applyView(view.id),
                  })}
                </ContextMenuTrigger>
                <ContextMenuContent data-testid={`${testId}-menu`}>
                  {active ? (
                    <>
                      {modified ? (
                        <ContextMenuItem
                          className={menuItemClassName}
                          onSelect={actions.revertView}
                          data-testid={`${testId}-revert`}
                        >
                          <RotateCcwIcon className="size-4" />
                          {t("views.revert")}
                        </ContextMenuItem>
                      ) : null}
                      {modified && !view.builtIn ? (
                        <ContextMenuItem
                          className={menuItemClassName}
                          onSelect={() => actions.updateView(view.id)}
                          data-testid={`${testId}-update`}
                        >
                          <SaveIcon className="size-4" />
                          {t("views.update")}
                        </ContextMenuItem>
                      ) : null}
                      <ContextMenuItem
                        className={menuItemClassName}
                        onSelect={actions.leaveView}
                        data-testid={`${testId}-leave`}
                      >
                        <LogOutIcon className="size-4" />
                        {t("views.leave")}
                      </ContextMenuItem>
                      <ContextMenuSeparator />
                    </>
                  ) : null}
                  <ContextMenuItem
                    className={menuItemClassName}
                    disabled={index === 0}
                    onSelect={() => actions.movePinnedView(view.id, -1)}
                    data-testid={`${testId}-move-earlier`}
                  >
                    <EarlierIcon className="size-4" />
                    {t("views.moveEarlier")}
                  </ContextMenuItem>
                  <ContextMenuItem
                    className={menuItemClassName}
                    disabled={index === pinnedViews.length - 1}
                    onSelect={() => actions.movePinnedView(view.id, 1)}
                    data-testid={`${testId}-move-later`}
                  >
                    <LaterIcon className="size-4" />
                    {t("views.moveLater")}
                  </ContextMenuItem>
                  <ContextMenuSeparator />
                  <ContextMenuItem
                    className={menuItemClassName}
                    onSelect={() => actions.setViewPinned(view.id, false)}
                    data-testid={`${testId}-unpin`}
                  >
                    <PinOffIcon className="size-4" />
                    {t("views.unpin")}
                  </ContextMenuItem>
                  <ContextMenuItem
                    className={menuItemClassName}
                    // Deferred so the menu hands focus back before the dialog takes it.
                    onSelect={() => setTimeout(() => setManageOpen(true), 0)}
                    data-testid={`${testId}-manage`}
                  >
                    <SettingsIcon className="size-4" />
                    {t("views.manage")}
                  </ContextMenuItem>
                </ContextMenuContent>
              </ContextMenu>
            )
          })}
        </div>
      ) : null}
      {/* Outside the group: unpinning the last view in here must not close it. */}
      <ManageConversationViewsDialog open={manageOpen} onOpenChange={setManageOpen} model={model} />
    </>
  )
}
