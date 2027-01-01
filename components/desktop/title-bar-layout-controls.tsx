"use client"

/**
 * VS Code-style layout controls for the desktop title bar: one-click toggles
 * for the Primary Side Bar, Panel, and Secondary Side Bar, plus a dropdown for
 * the full visibility set (guild rail, sidebars, panel, status bar), layout
 * customization and the webview zoom. Theme and language are not here: they
 * are in the View menu and Settings, and a layout menu is not where anyone
 * looks for them.
 *
 * The customizer itself is not opened here: these controls are segments the
 * customizer can hide, and hiding the one that owned the dialog closed it. The
 * bar owns it and passes `onCustomize`.
 *
 * The direct cluster deliberately mirrors VS Code's three high-value workbench
 * toggles. Lower-frequency Activity/Guild rail and Status Bar controls remain
 * in the dropdown; the native View menu (`src-tauri/src/menu.rs`) and keyboard
 * shortcuts are additional routes to the same actions.
 *
 * Subscribes to the layout stores internally so the title bar's menubar tree
 * stays render-stable (same pattern as `TitleBarSearchPill`).
 */

import * as React from "react"
import {
  LayoutDashboardIcon,
  MinusIcon,
  PanelBottomIcon,
  PanelLeftIcon,
  PanelRightDashedIcon,
  PanelRightIcon,
  PlusIcon,
  RotateCcwIcon,
  SlidersHorizontalIcon,
} from "lucide-react"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  toggleFocusModeAction,
  toggleGuildRailAction,
  toggleStatusBarAction,
} from "@/lib/desktop/menu-actions"
import { stepZoom, useZoomLevel, type ZoomStep } from "@/lib/desktop/zoom-control"
import { formatZoomPercent } from "@/lib/tauri/webview-zoom"
import { cn } from "@/lib/utils"
import { DEFAULT_SIDEBAR_SIDE } from "@cognia/plugin-contract/types/shell/sidebar"
import { useArtifactDockLayoutStore } from "@/stores/artifact/artifact-dock-layout-store"
import { useSettingsStore } from "@/stores/settings"
import { useTerminalStore } from "@/stores/terminal/terminal-store"
import { isRailHidden } from "@/lib/shell/rail-hidden"
import { useUIStore } from "@/stores/ui/ui-store"
import { MENU_CONTENT_PERF } from "@/components/shared/menu-kit"

export type TitleBarLayoutControl = "sidebar" | "panel" | "rightSidebar" | "customize"

const ALL_LAYOUT_CONTROLS: readonly TitleBarLayoutControl[] = [
  "sidebar",
  "panel",
  "rightSidebar",
  "customize",
]

function LayoutToggleButton({
  label,
  testId,
  active,
  unread,
  onClick,
  children,
}: {
  label: string
  testId: string
  active: boolean
  /** Draw the "something arrived while this pane was dismissed" marker. */
  unread?: boolean
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <Button
      variant="ghost"
      size="icon"
      data-testid={testId}
      aria-label={label}
      aria-pressed={active}
      title={label}
      onClick={onClick}
      className={cn(
        "relative h-7 w-7 rounded-sm transition-colors hover:text-foreground",
        "motion-safe:transition-transform motion-safe:active:scale-90",
        active ? "text-foreground" : "text-muted-foreground"
      )}
    >
      {children}
      {unread ? (
        <span
          aria-hidden
          data-testid={`${testId}-unread`}
          className="absolute top-1 right-1 size-1.5 rounded-full bg-primary"
        />
      ) : null}
    </Button>
  )
}

const ZOOM_ITEMS: readonly {
  step: ZoomStep
  labelKey: "zoomIn" | "zoomOut" | "zoomReset"
  Icon: typeof PlusIcon
}[] = [
  { step: "in", labelKey: "zoomIn", Icon: PlusIcon },
  { step: "out", labelKey: "zoomOut", Icon: MinusIcon },
  { step: "reset", labelKey: "zoomReset", Icon: RotateCcwIcon },
]

export function TitleBarLayoutControls({
  className,
  controls = ALL_LAYOUT_CONTROLS,
  onCustomize,
}: {
  className?: string
  controls?: readonly TitleBarLayoutControl[]
  /** Open the layout customizer. */
  onCustomize: () => void
}) {
  const t = useTranslations("desktop.titleBar.layout")
  const router = useRouter()
  const visibleControls = new Set(controls)
  const rootTestId =
    controls.length === 1 && controls[0] !== "customize"
      ? `title-bar-layout-control-${controls[0]}`
      : "title-bar-layout-controls"

  const sidebarCollapsed = useUIStore((s) => s.sidebarCollapsed)
  const railHidden = useUIStore(isRailHidden)
  const focusModeOn = useUIStore((s) => Boolean(s.focusMode))
  const statusBarCollapsed = useUIStore((s) => s.statusBarCollapsed)
  const toggleSidebar = useUIStore((s) => s.toggleSidebar)
  const rightSidebarCollapsed = useArtifactDockLayoutStore((s) => s.dockCollapsed)
  const toggleRightSidebar = useArtifactDockLayoutStore((s) => s.toggleDock)
  // An artifact arrived while the dock was dismissed. The chat header used to
  // carry this dot on its own `ArtifactDockToggle`; that copy is gone now that
  // the bar owns the control on every route, so the signal moves here — without
  // it a background artifact would arrive silently.
  const unreadArtifact = useArtifactDockLayoutStore((s) => s.unreadArtifact)
  const openBrowser = useArtifactDockLayoutStore((s) => s.openBrowser)
  const panelOpen = useTerminalStore((s) => s.panelOpen)
  const togglePanel = useTerminalStore((s) => s.togglePanel)

  // Zoom, relocated from the status bar: set once, then left alone, so it
  // belongs behind a menu rather than in permanent chrome.
  const zoom = useZoomLevel()

  // The conversation sidebar takes the edge the navigation rail is on; the
  // workbench always stands right of the conversation. With both on the right
  // the two need different glyphs to be told apart.
  const sidebarSide = useSettingsStore((s) => s.settings?.sidebarSide ?? DEFAULT_SIDEBAR_SIDE)
  const SidebarIcon = sidebarSide === "right" ? PanelRightIcon : PanelLeftIcon
  const WorkbenchIcon = sidebarSide === "right" ? PanelRightDashedIcon : PanelRightIcon

  const sidebarOn = !sidebarCollapsed
  const rightSidebarOn = !rightSidebarCollapsed
  const showArtifactUnread = rightSidebarCollapsed && unreadArtifact
  const guildRailOn = !railHidden
  const statusBarOn = !statusBarCollapsed

  return (
    <div className={cn("flex items-center gap-0.5", className)} data-testid={rootTestId}>
      {/* Match VS Code's title-bar layout controls: one-click toggles for the
          Primary Side Bar, Panel, and Secondary Side Bar, followed by the
          Customize Layout menu. */}
      {(visibleControls.has("sidebar") ||
        visibleControls.has("panel") ||
        visibleControls.has("rightSidebar")) && (
        <div className="flex items-center gap-0.5">
          {visibleControls.has("sidebar") && (
            <LayoutToggleButton
              label={t("toggleSidebar")}
              testId="title-bar-toggle-sidebar"
              active={sidebarOn}
              onClick={toggleSidebar}
            >
              <SidebarIcon className="size-4" aria-hidden />
            </LayoutToggleButton>
          )}
          {visibleControls.has("panel") && (
            <LayoutToggleButton
              label={t("togglePanel")}
              testId="title-bar-toggle-panel"
              active={panelOpen}
              onClick={togglePanel}
            >
              <PanelBottomIcon className="size-4" aria-hidden />
            </LayoutToggleButton>
          )}
          {visibleControls.has("rightSidebar") && (
            <LayoutToggleButton
              label={showArtifactUnread ? t("unreadArtifacts") : t("toggleRightSidebar")}
              testId="title-bar-toggle-right-sidebar"
              active={rightSidebarOn}
              unread={showArtifactUnread}
              onClick={toggleRightSidebar}
            >
              <WorkbenchIcon className="size-4" aria-hidden />
            </LayoutToggleButton>
          )}
        </div>
      )}

      {visibleControls.has("customize") && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              data-testid="title-bar-customize-layout"
              aria-label={t("customize")}
              title={t("customize")}
              className={cn(
                "h-7 w-7 rounded-sm text-muted-foreground transition-colors hover:text-foreground",
                "motion-safe:transition-transform motion-safe:active:scale-90"
              )}
            >
              <LayoutDashboardIcon className="size-4" aria-hidden />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className={cn("w-52", MENU_CONTENT_PERF)}>
            <DropdownMenuLabel>{t("title")}</DropdownMenuLabel>
            <DropdownMenuSeparator />
            <DropdownMenuCheckboxItem
              checked={guildRailOn}
              onCheckedChange={() => toggleGuildRailAction()}
              data-testid="views-toggle-guild-rail"
            >
              {t("toggleGuildRail")}
            </DropdownMenuCheckboxItem>
            <DropdownMenuCheckboxItem checked={sidebarOn} onCheckedChange={() => toggleSidebar()}>
              {t("toggleSidebar")}
            </DropdownMenuCheckboxItem>
            <DropdownMenuCheckboxItem
              checked={focusModeOn}
              onCheckedChange={() => toggleFocusModeAction(router)}
              data-testid="views-toggle-focus-mode"
            >
              {t("focusMode")}
            </DropdownMenuCheckboxItem>
            <DropdownMenuCheckboxItem
              checked={rightSidebarOn}
              onCheckedChange={() => toggleRightSidebar()}
            >
              {t("toggleRightSidebar")}
            </DropdownMenuCheckboxItem>
            <DropdownMenuCheckboxItem
              checked={statusBarOn}
              onCheckedChange={() => toggleStatusBarAction()}
            >
              {t("toggleStatusBar")}
            </DropdownMenuCheckboxItem>
            <DropdownMenuCheckboxItem checked={panelOpen} onCheckedChange={() => togglePanel()}>
              {t("togglePanel")}
            </DropdownMenuCheckboxItem>
            {/* Relocated from a dedicated globe button in the chat header. It
              reveals a panel, which is what this menu is for — and unlike the
              toggles above it is an action, so it is an item, not a checkbox. */}
            <DropdownMenuItem onSelect={() => openBrowser()} data-testid="views-open-browser">
              {t("openBrowser")}
            </DropdownMenuItem>

            <DropdownMenuSeparator />
            {/* The eight per-segment checkboxes that used to sit here are gone.
              They could only toggle visibility, they duplicated the nav rail's
              own customizer in a different dialect, and a menu is the wrong
              place to drag things into an order. One item opens the editor that
              owns all three surfaces — rail, top bar, bottom bar. */}
            <DropdownMenuItem onSelect={onCustomize} data-testid="views-customize-bars">
              <SlidersHorizontalIcon className="size-4" aria-hidden />
              {t("customizeBars")}
            </DropdownMenuItem>

            {/* Zoom stays here, the one appearance control without another home:
              theme and language live in the View menu (native on macOS,
              in-window on Windows / Linux) and in Settings, but zoom has no
              Settings control and no native menu item, so on macOS this row is
              the only place that shows the level. */}
            <DropdownMenuSeparator />
            <DropdownMenuLabel className="flex items-center justify-between text-xs font-normal text-muted-foreground">
              <span>{t("zoomLabel")}</span>
              <span className="tabular-nums" data-testid="views-zoom-value" aria-live="polite">
                {formatZoomPercent(zoom)}
              </span>
            </DropdownMenuLabel>
            {/* Three items rather than three buttons inside one: a menu moves
              focus between its items and keeps Tab to itself, so buttons nested
              in an item were out of the keyboard's reach. `onSelect` is
              prevented so stepping the zoom doesn't close the menu — adjusting
              it is inherently repeated. */}
            {ZOOM_ITEMS.map(({ step, labelKey, Icon }) => (
              <DropdownMenuItem
                key={step}
                data-testid={`views-zoom-${step}`}
                onSelect={(event) => {
                  event.preventDefault()
                  void stepZoom(step)
                }}
              >
                <Icon className="size-4" aria-hidden />
                {t(labelKey)}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  )
}
