"use client"

import { WebGlobalStatusRail } from "@/components/shell/web-status"
import { useCallback, useMemo, useRef } from "react"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { Separator } from "@/components/ui/separator"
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
  PanelLeftOpenIcon,
  PanelRightOpenIcon,
  PencilRulerIcon,
  SettingsIcon,
  SlidersHorizontalIcon,
} from "lucide-react"
import { useTranslations } from "next-intl"
import { useUIStore } from "@/stores/ui"
import { MotionSelectionIndicator } from "@/components/chat/motion/motion-reveal"
import { PluginExtensionSlot } from "@/components/plugins/plugin-extension-slot"
import { ResolvedRailIcon } from "@/components/shell/plugin-view-container-panel"
import { useShellNavModel } from "./use-shell-nav"
import { MoreMenuContent } from "./more-menu"
import { NavigationIcon } from "./navigation-icon"
import { NavItemContextMenu } from "./nav-item-menu"
import { NavSortableItem, NavSortableList } from "./nav-sortable"
import { OverlaySideContext, overlaySideFor, useOverlaySide } from "./rail-overlay-side"
import { RailAccountMenu } from "./rail-account-menu"
import { ShellLayoutDialog } from "./shell-layout-dialog"
import { SidebarRovingGroup, SidebarRowsScope, useSidebarRowRoving } from "./sidebar-row-roving"
import { useShellNavShortcuts } from "./use-shell-nav-shortcuts"
import { WorkspaceBadge, WorkspaceSwitcher } from "./workspace-switcher"
import { GUILD_RAIL_WIDTH_PX, type SidebarSide } from "@cognia/plugin-contract/types/shell/sidebar"

const log = loggers.ui

/**
 * Rail geometry: 36px targets under the panel radius, every glyph at 18px,
 * hairline dividers cut to nub-length, and the active item carrying both the
 * traveling tint and a detached bar on the window edge — so the selection
 * reads at a glance instead of relying on a faint fill alone.
 */
const RAIL_BUTTON_CLASS = "size-9 rounded-panel transition-colors hover:bg-foreground/[0.05]"
const RAIL_BUTTON_IDLE_CLASS = "text-muted-foreground hover:text-foreground"
const RAIL_ICON_CLASS = "size-[18px]"
const RAIL_SELECTION_TINT_CLASS = "absolute inset-0 rounded-panel bg-foreground/[0.07]"
const RAIL_EDGE_BAR_CLASS = "h-5 w-[3px] rounded-pill bg-primary"
/** From the button's own edge back to the column's window edge. */
const RAIL_EDGE_BAR_OFFSET_PX = 10

/**
 * The edge bar detaches from the button and sits on the column's window edge
 * — the opposite side from where overlays open.
 */
function railEdgeStyle(overlaySide: "left" | "right") {
  return overlaySide === "right"
    ? { left: -RAIL_EDGE_BAR_OFFSET_PX }
    : { right: -RAIL_EDGE_BAR_OFFSET_PX }
}

interface Props {
  onOpenSettings: () => void
  /**
   * Where the rail is mounted.
   *
   * - `"rail"` (default) — the desktop shell's fixed left column. It collapses
   *   below `md` because `DesktopAppShell` keys its mobile bail-out on the
   *   Capacitor *runtime*, not the viewport, so a narrow desktop window would
   *   otherwise keep a 56px rail it has no room for.
   * - `"sheet"` — inside the mobile nav Sheet, which supplies its own width
   *   constraint. The breakpoint gate must NOT apply here: a phone viewport is
   *   always below `md`, so `hidden md:flex` collapsed the whole rail to
   *   nothing — the workspace switcher, DM/Canvas, every pinned destination,
   *   "More", the team list and Settings were all mounted and invisible.
   */
  variant?: "rail" | "sheet"
  /**
   * Collapse the rail to zero width instead of unmounting it: the View menu's
   * toggle is the one thing that takes this column away (ADR-0270 §2), and
   * rendering `null` for it dropped 56px out of the window in a single frame.
   *
   * Only meaningful for `variant="rail"`; inside the mobile Sheet the rail is
   * the drawer's leading column and is never collapsed.
   */
  collapsed?: boolean
}

/**
 * The 56px-wide navigation rail: the shell's one navigation, on every route
 * (ADR-0270 §2). The conversation sidebar beside it holds conversations only,
 * and never takes these destinations over.
 *
 *   ┌── Workspace switcher ──┐ ← the desktop's only one
 *   ├ Conversations · Canvas ┤ ← chat scope + workspace modes; Canvas and
 *   │       · plugins        │   plugin modes are user-ordered / hideable
 *   ├──── Pinned features ───┤ ← user-customizable; router.push to routes
 *   ├──── ⋯ More ───────────┤ ← overflow popover (non-pinned items + Customize)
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
  const listT = useTranslations("desktop.channelList")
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
  const conversationsNeedYou = useConversationAttention().needsYou.size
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
        // disappears entirely. The border is what keeps a 56px navigation rail
        // and a 48px activity rail from reading as one 104px column.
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
        <SidebarRowsScope className="flex min-h-0 w-14 flex-1 flex-col items-center py-2.5">
          <ScrollArea className="w-full flex-1 [&_[data-slot=scroll-area-scrollbar]]:hidden">
            <div className="flex flex-col items-center gap-1.5 px-2">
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
                <WorkspaceBadge className="size-9 rounded-panel bg-foreground/[0.06] text-foreground" />
              ) : (
                <WorkspaceSwitcher className="size-9 rounded-panel bg-foreground/[0.06] text-foreground hover:bg-foreground/[0.09]" />
              )}
              <Separator className="my-1.5 w-4" />
              <div
                role="group"
                aria-label={t("workspacesGroup")}
                className="flex flex-col items-center gap-1.5"
              >
                <RailButton
                  active={isConversationsActive}
                  pending={
                    pendingRoute === "/" && (selected.kind === "dm" || selected.kind === "team")
                  }
                  ariaLabel={t("chatHome")}
                  tooltip={t("chatHome")}
                  onClick={switchToConversations}
                  badge={conversationsNeedYou}
                  badgeLabel={needsYouLabel}
                  badgeTestId="guild-conversations-needs-you"
                  dotLabel={
                    conversationsUnread > 0
                      ? t("unreadCount", { count: conversationsUnread })
                      : undefined
                  }
                  testId="guild-conversations"
                >
                  <NavigationIcon
                    id="chat"
                    fallback={MessagesSquareIcon}
                    className={RAIL_ICON_CLASS}
                  />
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
                              ariaLabel={label}
                              tooltip={label}
                              onClick={() => selectMode(mode)}
                              testId={testId}
                            >
                              {mode.kind === "canvas" ? (
                                <NavigationIcon
                                  id="canvas"
                                  fallback={PencilRulerIcon}
                                  className={RAIL_ICON_CLASS}
                                />
                              ) : (
                                <NavigationIcon
                                  id={mode.id}
                                  defaultArtwork="plugins"
                                  fallback={
                                    <ResolvedRailIcon
                                      name={mode.container.def.icon}
                                      className={RAIL_ICON_CLASS}
                                    />
                                  }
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

              <Separator className="my-1.5 w-4" />

              <div
                role="group"
                aria-label={t("featuresGroup")}
                className="flex flex-col items-center gap-1.5"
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
                              ariaLabel={label}
                              tooltip={label}
                              onClick={() => goToFeature(item.route)}
                              badge={navBadgeCount(badges, item.id)}
                              badgeLabel={badgeLabel}
                              shortcut={pinnedShortcuts[index]}
                              testId={`guild-feature-${item.id}`}
                            >
                              <NavigationIcon
                                id={item.id}
                                fallback={item.Icon}
                                className={RAIL_ICON_CLASS}
                              />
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
                        label={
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

          <Separator className="my-2 w-4" />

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
                  ariaLabel={t("openSettings")}
                  tooltip={t("settings")}
                  onClick={handleOpenSettings}
                  testId="guild-open-settings"
                  shortcutId="shell.settings.open"
                >
                  <NavigationIcon
                    id="settings"
                    fallback={SettingsIcon}
                    className={RAIL_ICON_CLASS}
                  />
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

          {variant === "rail" &&
          pathname === "/" &&
          selected.kind !== "canvas" &&
          sidebarCollapsed ? (
            <RailButton
              ariaLabel={listT("expandSidebar")}
              tooltip={listT("expandSidebar")}
              ariaControls="conversation-sidebar"
              ariaExpanded={false}
              onClick={() => setSidebarCollapsed(false)}
              testId="guild-expand-sidebar"
              shortcutId="shell.sidebar.toggle"
              className="mt-1.5"
            >
              {side === "right" ? (
                <PanelRightOpenIcon className={RAIL_ICON_CLASS} aria-hidden />
              ) : (
                <PanelLeftOpenIcon className={RAIL_ICON_CLASS} aria-hidden />
              )}
            </RailButton>
          ) : null}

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
  hasBadge,
  ...triggerProps
}: {
  active: boolean
  pending: boolean
  label: string
  /** Something in the overflow is waiting: a dot, since the count is in the label. */
  hasBadge: boolean
} & React.ComponentPropsWithRef<"button">) {
  const overlaySide = useOverlaySide()
  const roving = useSidebarRowRoving("guild-more", active)
  return (
    <Button
      variant="ghost"
      size="icon"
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
      aria-label={label}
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
      {active ? (
        <span
          aria-hidden
          className={cn("absolute top-1/2 -translate-y-1/2", RAIL_EDGE_BAR_CLASS)}
          style={railEdgeStyle(overlaySide)}
        />
      ) : null}
      <span className="relative flex items-center justify-center">
        <span className={cn("flex items-center justify-center", pending && "invisible")}>
          <NavigationIcon id="more" fallback={EllipsisIcon} className={RAIL_ICON_CLASS} />
        </span>
        {pending ? <Spinner className={cn(RAIL_ICON_CLASS, "absolute inset-0 m-auto")} /> : null}
      </span>
      {hasBadge ? (
        <span
          aria-hidden
          data-testid="guild-more-badge"
          className="absolute top-1 right-1 size-2 rounded-full bg-primary"
        />
      ) : null}
    </Button>
  )
}

interface RailButtonProps {
  active?: boolean
  pending?: boolean
  ariaLabel: string
  ariaControls?: string
  ariaExpanded?: boolean
  tooltip: string
  onClick: () => void
  children: React.ReactNode
  className?: string
  /** Also the button's key in the rail's roving focus order. */
  testId: string
  /**
   * What is waiting behind this button — unread conversations for
   * Conversations, the feature's count for a pin. Drawn as a corner badge, and folded into
   * the accessible name: a screen reader gets "Alpha, 3 unread", not a
   * decorative pill it cannot see.
   */
  badge?: number
  badgeLabel?: (count: number) => string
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
  ariaLabel,
  ariaControls,
  ariaExpanded,
  tooltip,
  onClick,
  children,
  className,
  testId,
  badge = 0,
  badgeLabel,
  badgeTestId,
  dotLabel,
  shortcut,
}: RailButtonProps) {
  const overlaySide = useOverlaySide()
  // One tab stop for the whole rail; the active destination holds it so
  // tabbing in lands where the user already is.
  const roving = useSidebarRowRoving(testId, active)
  const showBadge = badge > 0
  const accessibleName = [
    ariaLabel,
    showBadge && badgeLabel ? badgeLabel(badge) : null,
    dotLabel ?? null,
  ]
    .filter(Boolean)
    .join(", ")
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
          aria-label={accessibleName}
          aria-controls={ariaControls}
          aria-expanded={ariaExpanded}
          aria-current={active ? "page" : undefined}
          aria-busy={pending}
          aria-keyshortcuts={shortcut?.aria}
          onClick={onClick}
          data-testid={testId}
          className={cn(
            "relative",
            RAIL_BUTTON_CLASS,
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
          {active ? (
            <span
              aria-hidden
              className={cn("absolute top-1/2 -translate-y-1/2", RAIL_EDGE_BAR_CLASS)}
              style={railEdgeStyle(overlaySide)}
            />
          ) : null}
          <span className="relative flex items-center justify-center">
            {/* Keep artwork and avatars in flow so loading cannot resize the slot. */}
            <span className={cn("flex items-center justify-center", pending && "invisible")}>
              {children}
            </span>
            {pending ? (
              <Spinner className={cn(RAIL_ICON_CLASS, "absolute inset-0 m-auto")} />
            ) : null}
          </span>
          {showBadge ? (
            // Corner pill, outside the icon's optical square so it never sits
            // over the avatar's initial. `aria-hidden`: the count is already
            // in the button's accessible name above.
            <CountPill
              count={badge}
              placement="corner"
              decorative
              testId={badgeTestId ?? `${testId}-unread`}
            />
          ) : dotLabel ? (
            <span
              aria-hidden
              data-testid={`${testId}-dot`}
              className="absolute top-1 right-1 size-2 rounded-full bg-primary"
            />
          ) : null}
        </Button>
      </TooltipTrigger>
      <TooltipContent side={overlaySide}>
        {tooltip}
        {shortcut?.label ? (
          <Kbd aria-hidden className="ml-2 text-[10px]">
            {shortcut.label}
          </Kbd>
        ) : null}
      </TooltipContent>
    </Tooltip>
  )
}
