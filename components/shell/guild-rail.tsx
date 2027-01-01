"use client"

import { WebGlobalStatusRail } from "@/components/shell/web-status"
import { useCallback, useMemo, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { Spinner } from "@/components/ui/spinner"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Kbd } from "@/components/ui/kbd"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import { cn } from "@/lib/utils"
import { CountPill } from "@/components/shared/count-pill"
import { SHELL_DOCK_TIMING_CLASS } from "@/lib/ui/shell-dock-motion"
import { loggers } from "@cognia/logging"
import { useEdgePanelTransition } from "@/hooks/shell/use-edge-panel-transition"
import { useReportShellColumn } from "@/hooks/shell/use-report-shell-column"
import { useConversationAttention } from "@/hooks/chat/use-conversation-attention"
import { useVisibleGuildUnread } from "@/hooks/shell/use-team-mute"
import {
  useAppShortcutLabels,
  type AppShortcutLabel,
} from "@/hooks/shortcuts/use-app-shortcut-label"
import { navBadgeCount } from "@/lib/shell/nav-badges"
import {
  EllipsisIcon,
  MessagesSquareIcon,
  PencilRulerIcon,
  SettingsIcon,
  SlidersHorizontalIcon,
} from "lucide-react"
import { useTranslations } from "next-intl"
import { useUIStore } from "@/stores/ui"
import { useSidebarPeekStore } from "@/stores/ui/sidebar-peek-store"
import { MotionSelectionIndicator } from "@/components/chat/motion/motion-reveal"
import { PluginExtensionSlot } from "@/components/plugins/plugin-extension-slot"
import { ResolvedRailIcon } from "@/components/shell/plugin-view-container-panel"
import { useShellNavModel } from "./use-shell-nav"
import { MoreMenuContent } from "./more-menu"
import { NavItemContextMenu } from "./nav-item-menu"
import { NavSortableItem, NavSortableList } from "./nav-sortable"
import { OverlaySideContext, overlaySideFor, useOverlaySide } from "./rail-overlay-side"
import { RailAccountMenu } from "./rail-account-menu"
import { RailLiveConversations } from "./rail-live-conversations"
import { ShellLayoutDialog } from "./shell-layout-dialog"
import { SidebarRovingGroup, SidebarRowsScope, useSidebarRowRoving } from "./sidebar-row-roving"
import { useShellNavShortcuts } from "./use-shell-nav-shortcuts"
import { WorkspaceBadge, WorkspaceSwitcher } from "./workspace-switcher"
import { GUILD_RAIL_WIDTH_PX, type SidebarSide } from "@cognia/plugin-contract/types/shell/sidebar"

const log = loggers.ui

/**
 * Rail geometry. A destination is an 18px line glyph over its name, so the
 * column can be read instead of learnt; the tools at the foot (status
 * segments, avatar, Settings) are 36px glyphs. The open destination has the
 * tint and a heavier name, which is enough on its own once the name is there.
 */
const RAIL_BUTTON_CLASS =
  "h-auto w-15 flex-col gap-0.5 rounded-panel px-0 pt-1.5 pb-1 transition-colors hover:bg-foreground/[0.05]"
const RAIL_TOOL_CLASS = "size-9 rounded-panel transition-colors hover:bg-foreground/[0.05]"
const RAIL_BUTTON_IDLE_CLASS = "text-muted-foreground hover:text-foreground"
const RAIL_ICON_CLASS = "size-[18px]"
const RAIL_LABEL_CLASS = "relative w-full truncate px-0.5 text-center text-[11px] leading-4"
const RAIL_SELECTION_TINT_CLASS = "absolute inset-0 rounded-panel bg-foreground/[0.07]"
/** The workspace's initial on a tile: where you are, not a destination. */
const RAIL_WORKSPACE_CLASS = "size-9 rounded-panel bg-foreground/[0.07] text-foreground"

interface Props {
  onOpenSettings: () => void
  /**
   * Where the rail is mounted.
   *
   * - `"rail"` (default) — the desktop shell's fixed left column. It collapses
   *   below `md` because `DesktopAppShell` keys its mobile bail-out on the
   *   Capacitor *runtime*, not the viewport, so a narrow desktop window would
   *   otherwise keep a rail it has no room for.
   * - `"sheet"` — inside the mobile nav Sheet, which supplies its own width
   *   constraint. The breakpoint gate must NOT apply here: a phone viewport is
   *   always below `md`, so `hidden md:flex` collapsed the whole rail to
   *   nothing — the workspace switcher, DM/Canvas, every pinned destination,
   *   "More", the team list and Settings were all mounted and invisible.
   */
  variant?: "rail" | "sheet"
  /**
   * Collapse the rail to zero width instead of unmounting it: the View menu's
   * toggle and focus mode are what take this column away (ADR-0270 §2), and
   * rendering `null` for it dropped its width out of the window in one frame.
   *
   * Only meaningful for `variant="rail"`; inside the mobile Sheet the rail is
   * the drawer's leading column and is never collapsed.
   */
  collapsed?: boolean
}

/**
 * The 64px-wide navigation rail: the shell's one navigation, on every route
 * (ADR-0270 §2), each destination a line icon over its name. The conversation
 * sidebar beside it holds conversations only, and never takes these
 * destinations over.
 *
 *   ┌── Workspace switcher ──┐ ← the desktop's only one
 *   ├ Conversations · Canvas ┤ ← chat scope + workspace modes; Canvas and
 *   │       · plugins        │   plugin modes are user-ordered / hideable
 *   ├──── Pinned features ───┤ ← user-customizable; router.push to routes
 *   ├──── ⋯ More ───────────┤ ← overflow popover (non-pinned items + Customize)
 *   ├──── Live rings ───────┤ ← only while the conversation list is off screen
 *   ├──── status (web) ─────┤
 *   ├──── Avatar ───────────┤ ← account, theme, lock
 *   └────── Settings ────────┘
 *
 * Group chats have no icons here: the sidebar draws them in one tree with
 * the direct conversations, so the one Conversations entry carries their
 * unread count too.
 *
 * Which items are pinned vs. in "More" (vs. hidden) is user customization
 * persisted on `settings.sidebarLayout` and resolved via `useSidebarLayout`.
 * Active state is computed from `usePathname()` for feature buttons and from
 * `selectedGuild` for chat buttons (when on `/`). Every ordered block —
 * modes, pins — can be dragged in place or moved from its item's context
 * menu.
 *
 * It is a `<nav>` landmark with one tab stop: arrow keys / Home / End move
 * between its buttons (`sidebar-row-roving.tsx`, the same roving the expanded
 * sidebar's rows use) — the workspace switcher, the web shell's status
 * segments, the avatar and plugin contributions included — and each block is
 * a labelled `role="group"`.
 *
 * Which edge it occupies is `settings.sidebarSide`. Everything that opens
 * sideways — tooltips, the "More" popover, the workspace switcher — has to
 * open *inward*, so the side is provided through `OverlaySideContext` rather
 * than hard-coded.
 */
export function GuildRail({ onOpenSettings, variant = "rail", collapsed = false }: Props) {
  const t = useTranslations("desktop.guildRail")
  const commonT = useTranslations("common")
  const sidebarCollapsed = useUIStore((state) => state.sidebarCollapsed)
  const setSidebarCollapsed = useUIStore((state) => state.setSidebarCollapsed)
  const {
    pathname,
    pendingRoute,
    selected,
    isConversationsActive,
    isFeatureActive,
    overflowActive,
    modes,
    layout: { resolved, side },
    switchToConversations,
    goToFeature,
    badges,
    overflowBadge,
    overflowPending,
    pinnedShortcuts,
    modeLabel,
    modeLabelById,
    pinnedLabel,
    pinnedLabelById,
    visibleModeIds,
    pinnedIds,
    isModeActive,
    isModePending,
    selectMode,
    reorderVisibleModes,
    reorderPinnedIds,
    modeMenu,
    pinnedMenu,
    moreOpen,
    setMoreOpen,
    customizeOpen,
    setCustomizeOpen,
    openOverflowItem,
    openCustomize,
    pinItem,
    hideItem,
  } = useShellNavModel()
  // The Conversations entry counts what needs you (ADR-0270 §4), so the live
  // band's news reaches every route. Unread replies are a quieter dot beside
  // it: every chat scope's aggregate the sidebar's guild rows split up
  // (`hooks/shell/use-guild-unread.ts`), minus the group chats the user muted.
  const attention = useConversationAttention()
  const conversationsNeedYou = attention.needsYou.size
  const conversationsUnread = useVisibleGuildUnread().total
  /** "2 need you" — folded into the Conversations button's accessible name. */
  const needsYouLabel = (count: number) => t("needsYouCount", { count })
  /** "3 waiting" — the same for a feature's badge. */
  const badgeLabel = (count: number) => t("badgeCount", { count })
  // The title bar sizes its start / end outlets from the rail's rendered
  // width — measured, not assumed, so a hidden rail (below `md`, or switched
  // off in the View menu) counts as 0 without a second flag.
  const navRef = useRef<HTMLElement | null>(null)
  // Never collapse the Sheet's copy — there it is the drawer's leading column.
  const railCollapsed = variant === "rail" && collapsed
  const animatingCollapse = useEdgePanelTransition(railCollapsed, { element: navRef })
  // Reports the rail's *rendered* width — and where it is headed while it
  // animates — so the title bar's outlets track the collapse instead of
  // jumping when it finishes. That is why the width animates on the `<nav>`
  // itself rather than on a wrapper: a clipping wrapper would leave this
  // measuring a full-width rail nobody can see.
  // See `stores/ui/shell-columns-store.ts`.
  useReportShellColumn(
    "rail",
    navRef,
    animatingCollapse ? (railCollapsed ? 0 : GUILD_RAIL_WIDTH_PX) : null
  )

  // The conversation list stands beside the rail on the chat workspace only,
  // and can be folded there. Folded, this button is the list's own way back:
  // pressing it opens the list, resting on it floats it
  // (`stores/ui/sidebar-peek-store.ts`).
  const listFolded = variant === "rail" && isConversationsActive && sidebarCollapsed
  const listOffScreen = variant === "rail" && (!isConversationsActive || sidebarCollapsed)
  const peekHandle = useSidebarPeekStore((state) => state.handle)
  const listPeek = listFolded ? peekHandle : null

  // Inside the mobile nav Sheet the rail is not on a window edge at all — it is
  // the drawer's leading column with the channel list to its right, so overlays
  // must open rightward regardless of the desktop preference.
  const effectiveSide: SidebarSide = variant === "sheet" ? "left" : side
  /** Where tooltips and the "More" popover open: inward, away from the edge. */
  const overlaySide = overlaySideFor(effectiveSide)

  const handleOpenSettings = useCallback(() => {
    log.info("guild open settings")
    onOpenSettings()
  }, [onOpenSettings])

  // ⌥1…⌥9 and the web shell's ⌘, — bound here because this column is
  // mounted for the whole desktop session (collapsed, never unmounted).
  useShellNavShortcuts({
    enabled: variant === "rail",
    pinned: resolved.pinned,
    goToFeature,
    openSettings: handleOpenSettings,
  })

  return (
    <OverlaySideContext.Provider value={overlaySide}>
      <nav
        ref={navRef}
        // Tint, no border — on the left. Shell chrome (this rail, the title bar,
        // the status bar) separates from content by its `bg-muted/40` tone alone;
        // stacking a border on top of a tone difference draws the seam twice.
        //
        // On the right the tone alone is not enough. The rail then abuts
        // `ContextWorkbench`, which declares the *same* `data-bg-target="sidebar"`
        // wallpaper scope (`context-workbench.tsx`) — with a background image on,
        // `background-applier.tsx` paints both from one scope and the seam
        // disappears entirely. The border is what keeps the navigation rail and
        // the 48px activity rail from reading as one column.
        className={cn(
          "h-full shrink-0 flex-col bg-muted/40",
          // The fixed-width inner column below is what the rail actually draws;
          // this box only owns the space it takes. Anchor that column to the
          // *inboard* edge so collapsing slides it off toward its own window
          // edge rather than eating it from the inside.
          effectiveSide === "right" ? "items-start" : "items-end",
          effectiveSide === "right" && !railCollapsed && "border-l",
          variant === "sheet" ? "flex" : "hidden md:flex",
          // Clipped while it is shut or moving; left open at rest so a button's
          // focus ring and its inward tooltip are not shaved off.
          (railCollapsed || animatingCollapse) && "overflow-hidden",
          animatingCollapse && `transition-[width] ${SHELL_DOCK_TIMING_CLASS}`
        )}
        style={variant === "rail" ? { width: railCollapsed ? 0 : GUILD_RAIL_WIDTH_PX } : undefined}
        aria-label={t("navigation")}
        data-testid="guild-rail"
        // An edge panel for `app/globals.css`: its width tween stands down while
        // a shell View Transition (the sidebar gesture it folds with) owns the
        // motion, and while the user drags a shell edge.
        data-shell-edge-panel={variant === "rail" ? "" : undefined}
        data-variant={variant}
        data-side={effectiveSide}
        data-collapsed={railCollapsed || undefined}
        data-bg-target="sidebar"
        aria-hidden={railCollapsed || undefined}
        inert={railCollapsed || undefined}
      >
        {pendingRoute ? (
          <span role="status" className="sr-only">
            {commonT("loading")}
          </span>
        ) : null}
        {/* Fixed-width column: keeps the icons from being squeezed toward each
            other as the aside's width animates — they are clipped, not
            crushed. Mirrors the conversation sidebar's inner layer. It is also
            the roving-focus scope: one tab stop for every rail button. */}
        <SidebarRowsScope className="flex min-h-0 w-16 flex-1 flex-col items-center py-2.5">
          <ScrollArea
            className={cn(
              "min-h-0 w-full [&_[data-slot=scroll-area-scrollbar]]:hidden",
              // As tall as its destinations while the live conversations take
              // the rest of the column; the whole of it otherwise.
              listOffScreen ? "flex-initial" : "flex-1"
            )}
          >
            <div className="flex flex-col items-center gap-0.5">
              {/* Controls the rail hosts but does not render join its arrow-key
                  order through a roving group; see `SidebarRovingGroup`. */}
              <SidebarRovingGroup groupKey="rail-plugins-top" className="contents">
                <PluginExtensionSlot
                  point="sidebar.left.top"
                  className="flex flex-col items-center gap-2 empty:hidden"
                />
              </SidebarRovingGroup>
              {/* The phone drawer shows the workspace; the top bar's chip is
                  the phone's one switcher (ADR-0270 §12). */}
              {variant === "sheet" ? (
                <WorkspaceBadge className={cn(RAIL_WORKSPACE_CLASS, "mb-2")} />
              ) : (
                <WorkspaceSwitcher
                  className={cn(
                    RAIL_WORKSPACE_CLASS,
                    "mb-2 hover:bg-foreground/[0.11] dark:hover:bg-foreground/[0.11]"
                  )}
                />
              )}
              <div
                role="group"
                aria-label={t("workspacesGroup")}
                className="flex flex-col items-center gap-0.5"
              >
                <RailButton
                  active={isConversationsActive}
                  pending={
                    pendingRoute === "/" && (selected.kind === "dm" || selected.kind === "team")
                  }
                  label={t("chatHomeShort")}
                  name={t("chatHome")}
                  // The list that floats out says what this is.
                  tooltip={listPeek ? null : undefined}
                  onClick={listFolded ? () => setSidebarCollapsed(false) : switchToConversations}
                  onPointerEnter={listPeek?.onMouseEnter}
                  onPointerLeave={listPeek?.onMouseLeave}
                  badge={conversationsNeedYou}
                  badgeLabel={needsYouLabel}
                  badgeTone="attention"
                  badgeTestId="guild-conversations-needs-you"
                  dotLabel={
                    conversationsUnread > 0
                      ? t("unreadCount", { count: conversationsUnread })
                      : undefined
                  }
                  testId="guild-conversations"
                >
                  <MessagesSquareIcon className={RAIL_ICON_CLASS} aria-hidden />
                </RailButton>

                <NavSortableList
                  ids={visibleModeIds}
                  onReorder={reorderVisibleModes}
                  labelOf={modeLabelById}
                >
                  {modes.visible.map((mode, index) => {
                    const testId =
                      mode.kind === "canvas" ? "guild-canvas" : `guild-view-container-${mode.id}`
                    const label = modeLabel(mode)
                    return (
                      <NavSortableItem key={mode.id} id={mode.id}>
                        {(drag) => (
                          <NavItemContextMenu
                            drag={drag}
                            menuTestId={`${testId}-menu`}
                            {...modeMenu(mode, index)}
                          >
                            <RailButton
                              active={isModeActive(mode)}
                              pending={isModePending(mode)}
                              label={label}
                              onClick={() => selectMode(mode)}
                              testId={testId}
                            >
                              {mode.kind === "canvas" ? (
                                <PencilRulerIcon className={RAIL_ICON_CLASS} aria-hidden />
                              ) : (
                                <ResolvedRailIcon
                                  name={mode.container.def.icon}
                                  className={RAIL_ICON_CLASS}
                                />
                              )}
                            </RailButton>
                          </NavItemContextMenu>
                        )}
                      </NavSortableItem>
                    )
                  })}
                </NavSortableList>
              </div>

              <div
                role="group"
                aria-label={t("featuresGroup")}
                className="flex flex-col items-center gap-0.5"
              >
                <NavSortableList
                  ids={pinnedIds}
                  onReorder={reorderPinnedIds}
                  labelOf={pinnedLabelById}
                >
                  {resolved.pinned.map((item, index) => {
                    const label = pinnedLabel(item)
                    return (
                      <NavSortableItem key={item.id} id={item.id}>
                        {(drag) => (
                          <NavItemContextMenu
                            drag={drag}
                            menuTestId={`guild-feature-menu-${item.id}`}
                            {...pinnedMenu(item, index)}
                          >
                            <RailButton
                              active={isFeatureActive(item.route)}
                              pending={pendingRoute === item.route}
                              label={label}
                              onClick={() => goToFeature(item.route)}
                              badge={navBadgeCount(badges, item.id)}
                              badgeLabel={badgeLabel}
                              shortcut={pinnedShortcuts[index]}
                              testId={`guild-feature-${item.id}`}
                            >
                              <item.Icon className={RAIL_ICON_CLASS} aria-hidden />
                            </RailButton>
                          </NavItemContextMenu>
                        )}
                      </NavSortableItem>
                    )
                  })}
                </NavSortableList>

                {resolved.overflow.length > 0 && (
                  <Popover open={moreOpen} onOpenChange={setMoreOpen}>
                    <PopoverTrigger asChild>
                      <RailMoreButton
                        active={overflowActive}
                        pending={overflowPending}
                        label={t("more")}
                        accessibleName={
                          overflowBadge > 0
                            ? `${t("more")}, ${badgeLabel(overflowBadge)}`
                            : t("more")
                        }
                        hasBadge={overflowBadge > 0}
                      />
                    </PopoverTrigger>
                    <PopoverContent
                      side={overlaySide}
                      align="start"
                      className="w-62 p-0"
                      onOpenAutoFocus={(e) => e.preventDefault()}
                    >
                      <MoreMenuContent
                        items={resolved.overflow}
                        isActive={isFeatureActive}
                        badges={badges}
                        onOpen={openOverflowItem}
                        onPin={pinItem}
                        onHide={hideItem}
                        onCustomize={openCustomize}
                        testIdPrefix="guild-more"
                      />
                    </PopoverContent>
                  </Popover>
                )}
              </div>
            </div>
          </ScrollArea>

          {listOffScreen ? (
            <RailLiveConversations needsYou={attention.needsYou} working={attention.working} />
          ) : null}

          <SidebarRovingGroup groupKey="rail-status" className="contents">
            <WebGlobalStatusRail collapsed={collapsed} />
          </SidebarRovingGroup>

          {/* The account's one door on the desktop (ADR-0270 §2). The phone's
              drawer leaves it out: the Me tab is the phone's account page. */}
          {variant === "rail" ? <RailAccountMenu className="mb-1.5" /> : null}

          {/* The Settings gear also carries "Customize navigation": it is the
              one control on the rail that can never be hidden, so the way back
              to a navigation the user emptied is always one right-click away.
              With ⌘, it is one of Settings' two doors (ADR-0270 §2). */}
          <ContextMenu>
            <ContextMenuTrigger asChild>
              <div>
                <RailButton
                  active={pathname === "/settings" || pathname.startsWith("/settings/")}
                  name={t("openSettings")}
                  tooltip={t("settings")}
                  onClick={handleOpenSettings}
                  testId="guild-open-settings"
                  shortcutId="shell.settings.open"
                >
                  <SettingsIcon className={RAIL_ICON_CLASS} aria-hidden />
                </RailButton>
              </div>
            </ContextMenuTrigger>
            <ContextMenuContent data-testid="guild-settings-menu">
              <ContextMenuItem
                onSelect={() => setCustomizeOpen(true)}
                data-testid="guild-settings-menu-customize"
              >
                <SlidersHorizontalIcon className="size-4" />
                {t("customize.title")}
              </ContextMenuItem>
            </ContextMenuContent>
          </ContextMenu>

          <SidebarRovingGroup groupKey="rail-plugins-bottom" className="contents">
            <PluginExtensionSlot
              point="sidebar.left.bottom"
              className="mt-2 flex flex-col items-center gap-2 empty:hidden"
            />
          </SidebarRovingGroup>
        </SidebarRowsScope>

        <ShellLayoutDialog open={customizeOpen} onOpenChange={setCustomizeOpen} surface="sidebar" />
      </nav>
    </OverlaySideContext.Provider>
  )
}

/**
 * The rail's "⋯ More" trigger. Its own component so it can join the roving
 * tab order like every `RailButton`; props and ref come from `PopoverTrigger`.
 */
function RailMoreButton({
  active,
  pending,
  label,
  accessibleName,
  hasBadge,
  ...triggerProps
}: {
  active: boolean
  pending: boolean
  label: string
  /** The label and what waits behind it. */
  accessibleName: string
  /** Something in the overflow is waiting: a dot, since the count is in the name. */
  hasBadge: boolean
} & React.ComponentPropsWithRef<"button">) {
  const roving = useSidebarRowRoving("guild-more", active)
  return (
    <Button
      variant="ghost"
      {...triggerProps}
      {...roving.rowProps}
      tabIndex={roving.tabIndex}
      onKeyDown={(event) => {
        triggerProps.onKeyDown?.(event)
        if (!event.defaultPrevented) roving.onKeyDown?.(event)
      }}
      onFocus={(event) => {
        triggerProps.onFocus?.(event)
        roving.onFocus?.()
      }}
      aria-label={accessibleName}
      aria-busy={pending}
      data-testid="guild-more"
      className={cn(
        "relative",
        RAIL_BUTTON_CLASS,
        active ? "text-foreground" : RAIL_BUTTON_IDLE_CLASS
      )}
    >
      {/* Same group as the rail buttons — "More" standing in for an active
          overflow route is just another selection. */}
      <MotionSelectionIndicator
        groupId="guild-rail-selection"
        active={active}
        className={RAIL_SELECTION_TINT_CLASS}
      />
      <RailGlyph
        pending={pending}
        mark={
          hasBadge ? (
            <span
              aria-hidden
              data-testid="guild-more-badge"
              className="absolute -top-0.5 -right-1 size-2 rounded-full bg-primary"
            />
          ) : null
        }
      >
        <EllipsisIcon className={RAIL_ICON_CLASS} aria-hidden />
      </RailGlyph>
      <span className={cn(RAIL_LABEL_CLASS, active ? "font-semibold" : "font-normal")}>
        {label}
      </span>
    </Button>
  )
}

/** The glyph's slot: loading replaces the glyph in place, a mark rides its corner. */
function RailGlyph({
  pending,
  mark,
  children,
}: {
  pending: boolean
  mark: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <span className="relative flex items-center justify-center">
      <span className={cn("flex items-center justify-center", pending && "invisible")}>
        {children}
      </span>
      {pending ? <Spinner className={cn(RAIL_ICON_CLASS, "absolute inset-0 m-auto")} /> : null}
      {mark}
    </span>
  )
}

interface RailButtonProps {
  active?: boolean
  pending?: boolean
  /** The name drawn under the glyph. Omitted, the button is a bare 36px tool. */
  label?: string
  /**
   * The full name, where the label is a short form of it or there is no
   * label. A short label stays the accessible name's first word, so speaking
   * what is on screen still presses it.
   */
  name?: string
  /** What the tooltip says; `name` when omitted, no tooltip at all when `null`. */
  tooltip?: string | null
  onClick: () => void
  children: React.ReactNode
  className?: string
  /** Also the button's key in the rail's roving focus order. */
  testId: string
  /**
   * What is waiting behind this button — unread conversations for
   * Conversations, the feature's count for a pin. Drawn on the glyph's corner,
   * and folded into the accessible name: a screen reader gets "Alpha, 3
   * unread", not a decorative pill it cannot see.
   */
  badge?: number
  badgeLabel?: (count: number) => string
  /** `attention` for a count of things that wait on the person. */
  badgeTone?: "solid" | "attention"
  /** The badge's test id; `<testId>-unread` when omitted. */
  badgeTestId?: string
  /**
   * Something quieter than the badge is waiting — unread replies behind
   * Conversations. Set, it is folded into the accessible name, and drawn as a
   * dot while there is no badge to draw.
   */
  dotLabel?: string
  /** Keyboard shortcut to print in the tooltip and announce. */
  shortcut?: AppShortcutLabel
  /** Or: an `app` shortcut id whose live chord is printed (see `RailShortcutButton`). */
  shortcutId?: string
  /** Hovering the button does something of its own (the list's peek). */
  onPointerEnter?: () => void
  onPointerLeave?: () => void
}

function RailButton(props: RailButtonProps) {
  if (props.shortcutId) return <RailShortcutButton {...props} shortcutId={props.shortcutId} />
  return <RailButtonBase {...props} />
}

/** A `RailButton` that reads its chord from the keybinding store. */
function RailShortcutButton(props: RailButtonProps & { shortcutId: string }) {
  const [shortcut] = useAppShortcutLabels(useMemo(() => [props.shortcutId], [props.shortcutId]))
  return <RailButtonBase {...props} shortcut={shortcut} />
}

function RailButtonBase({
  active = false,
  pending = false,
  label,
  name,
  tooltip,
  onClick,
  children,
  className,
  testId,
  badge = 0,
  badgeLabel,
  badgeTone = "solid",
  badgeTestId,
  dotLabel,
  shortcut,
  onPointerEnter,
  onPointerLeave,
}: RailButtonProps) {
  const overlaySide = useOverlaySide()
  // One tab stop for the whole rail; the active destination holds it so
  // tabbing in lands where the user already is.
  const roving = useSidebarRowRoving(testId, active)
  const labelRef = useRef<HTMLSpanElement>(null)
  // A name the column cut short is the one thing worth repeating in a tooltip.
  const [labelCut, setLabelCut] = useState(false)
  const showBadge = badge > 0
  const fullName = name ?? label ?? ""
  const accessibleName = [
    label ?? fullName,
    showBadge && badgeLabel ? badgeLabel(badge) : null,
    dotLabel ?? null,
  ]
    .filter(Boolean)
    .join(", ")
  const hasTooltip =
    tooltip !== null && (!label || label !== fullName || labelCut || Boolean(shortcut?.label))
  return (
    <Tooltip delayDuration={300}>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size={label ? undefined : "icon"}
          {...roving.rowProps}
          tabIndex={roving.tabIndex}
          onKeyDown={roving.onKeyDown}
          onFocus={roving.onFocus}
          aria-label={accessibleName}
          aria-current={active ? "page" : undefined}
          aria-busy={pending}
          aria-keyshortcuts={shortcut?.aria}
          onClick={onClick}
          onPointerEnter={() => {
            const el = labelRef.current
            if (el) setLabelCut(el.scrollWidth > el.clientWidth)
            onPointerEnter?.()
          }}
          onPointerLeave={onPointerLeave}
          data-testid={testId}
          className={cn(
            "relative",
            label ? RAIL_BUTTON_CLASS : RAIL_TOOL_CLASS,
            active ? "text-foreground" : RAIL_BUTTON_IDLE_CLASS,
            className
          )}
        >
          {/* One group for the whole rail: at most one button is ever active
              (a guild only counts on `/`, a feature only off it), so the tint
              can travel the full column instead of blinking between sections. */}
          <MotionSelectionIndicator
            groupId="guild-rail-selection"
            active={active}
            className={RAIL_SELECTION_TINT_CLASS}
          />
          <RailGlyph
            pending={pending}
            mark={
              showBadge ? (
                // `decorative`: the count is already in the accessible name.
                <CountPill
                  count={badge}
                  tone={badgeTone}
                  placement="glyph"
                  decorative
                  testId={badgeTestId ?? `${testId}-unread`}
                />
              ) : dotLabel ? (
                <span
                  aria-hidden
                  data-testid={`${testId}-dot`}
                  className="absolute -top-0.5 -right-1 size-2 rounded-full bg-primary"
                />
              ) : null
            }
          >
            {children}
          </RailGlyph>
          {label ? (
            <span
              ref={labelRef}
              className={cn(RAIL_LABEL_CLASS, active ? "font-semibold" : "font-normal")}
            >
              {label}
            </span>
          ) : null}
        </Button>
      </TooltipTrigger>
      {hasTooltip ? (
        <TooltipContent side={overlaySide}>
          {tooltip ?? fullName}
          {shortcut?.label ? (
            <Kbd aria-hidden className="ml-2 text-[10px]">
              {shortcut.label}
            </Kbd>
          ) : null}
        </TooltipContent>
      ) : null}
    </Tooltip>
  )
}
