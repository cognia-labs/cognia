"use client"

import { Button } from "@/components/ui/button"
import { isTauri } from "@/lib/tauri"
import { useElementWidth } from "@/hooks/use-element-width"
import {
  useTitleBarOutletRef,
  useTitleBarProjectionState,
} from "@/components/shell/title-bar-outlets"
import { useEdgePanelTransition } from "@/hooks/shell/use-edge-panel-transition"
import { SHELL_DOCK_TIMING_CLASS } from "@/lib/ui/shell-dock-motion"
import { useShellColumnsStore } from "@/stores/ui/shell-columns-store"
import { DEFAULT_SIDEBAR_SIDE } from "@cognia/plugin-contract/types/shell/sidebar"
import {
  computeTitleBarGeometry,
  START_OUTLET_CONTENT_PX,
  type TitleBarGeometryInput,
} from "@/lib/desktop/title-bar-geometry"
import {
  menubarFolds,
  navigationFolds,
  TITLE_BAR_BASE_REM_PX,
} from "@/lib/desktop/title-bar-density"
import { cn } from "@/lib/utils"
import { useSettingsStore } from "@/stores/settings"
import { MaximizeIcon, MinimizeIcon, MinusIcon, XIcon } from "lucide-react"
import { useTranslations } from "next-intl"
import { useCallback, useEffect, useRef, useState } from "react"
import { PluginExtensionSlot } from "@/components/plugins/plugin-extension-slot"
import { TitleBarZone, type TitleBarItemContext } from "@/components/desktop/title-bar-zone"
import { TitleBarAppMenu, TitleBarMenubarRuler } from "@/components/desktop/title-bar-app-menu"
import { TitleBarSystemMenu } from "@/components/desktop/title-bar-system-menu"
import { NavHistoryRecorder } from "@/components/desktop/nav-history-recorder"
import { useNativeFullscreen } from "@/components/desktop/window-controls"
import { ShellLayoutDialog } from "@/components/shell/shell-layout-dialog"
import { useBarLayout } from "@/components/shell/use-bar-layout"
import { useTitleBarWindow } from "@/hooks/desktop/use-title-bar-window"
import { useTitleBarTier } from "@/hooks/desktop/use-title-bar-tier"
import { useWorkspaceBranchVisible } from "@/hooks/git/use-workspace-branch-visible"
import { useAppMenuController, useRecentSessions } from "@/hooks/desktop/use-app-menu-controller"

/** `gap-1` between the leading items and the application menu, at the base font size. */
const LEFT_CHROME_GAP_PX = 4

/** Whether a pointer event landed on something that has its own use for it. */
function onControl(target: EventTarget): boolean {
  return !!(target as HTMLElement).closest(
    "a, button, input, select, textarea, [contenteditable='true'], [role='button'], [role='tab'], [role='menuitem'], [data-radix-menu-content]"
  )
}

/**
 * VSCode-style frameless title bar (active when `decorations: false`).
 *
 * Layout per platform:
 *   • macOS:    [traffic-light room] · [centre zone] · [end zone]
 *   • Windows / Linux:
 *     [start zone + application menu] · [centre zone] · [end zone] ·
 *     [min / max / close]
 *
 * This component only composes the bar. The pieces live beside it:
 *
 * - segments and their order — `title-bar-zone.tsx`, resolved from
 *   `AppSettings.titleBarLayout` by `useBarLayout("title")`; edited from
 *   `/settings?section=sidebar`, this bar's right-click menu or the Views menu;
 * - the Windows / Linux application menu — `title-bar-app-menu.tsx`, drawn
 *   from the one table in `lib/desktop/app-menu.ts` and driven by
 *   `useAppMenuController`;
 * - the frameless window's state and commands — `useTitleBarWindow`;
 * - the right-click menu — `title-bar-system-menu.tsx`;
 * - where the projected column headers sit — `lib/desktop/title-bar-geometry.ts`.
 *
 * The whole bar is one drag region (`data-tauri-drag-region="deep"`): Tauri's
 * script drags the window from anywhere that is not a control and toggles
 * maximize on a double click, including over the column headers projected into
 * the outlets. This component must not answer the double click as well — two
 * toggles leave the window as it was. Right-clicking the same area opens the
 * system menu.
 */
export function TitleBar({
  onShowShortcuts,
}: {
  /** Open the keyboard-shortcuts reference; the shell owns the dialog. */
  onShowShortcuts: () => void
}) {
  const t = useTranslations("desktop.titleBar")
  const [mounted, setMounted] = useState(false)
  const [systemMenuAt, setSystemMenuAt] = useState<{ x: number; y: number } | null>(null)
  const [customizeOpen, setCustomizeOpen] = useState(false)

  const win = useTitleBarWindow()
  const recentSessions = useRecentSessions()
  const menu = useAppMenuController({ window: win, recentSessions, onShowShortcuts })

  // Segment order + visibility, per zone. Edited in the customizer, persisted
  // in settings; see `components/shell/use-bar-layout.ts`.
  const { resolved: bar } = useBarLayout("title")
  // How much of the bar fits (`lib/desktop/title-bar-density.ts`). Its contents
  // are sized in rem, so the widths scale with the root font.
  const remRef = useRef<HTMLSpanElement | null>(null)
  const remPx = useElementWidth(remRef)
  const scale = remPx > 0 ? remPx / TITLE_BAR_BASE_REM_PX : 1
  const tier = useTitleBarTier(scale)

  // ---- Column-header projection (see `components/shell/title-bar-outlets.tsx`)
  //
  // The chat workspace's column headers render into this bar. The start and
  // end outlets are sized to the measured widths of the conversation rail and
  // the artifact dock beneath them (`computeTitleBarGeometry`). Measured, not
  // derived: both columns animate, and the bar has to track them frame for
  // frame. While a column animates, the *target* width is the honest number —
  // under a View Transition the measured width is already final on the first
  // frame — so the outlets slide on the same clock as the snapshot below them.
  // `null` targets at rest and on every manual drag keep a divider drag live.
  const projected = useTitleBarProjectionState()
  const measuredRailPx = useShellColumnsStore((s) => s.widths.rail)
  const sidebarPx = useShellColumnsStore((s) => s.widths.sidebar)
  // Subscribe to dock width only while the "end" outlet actually has a
  // projected consumer; otherwise every dock divider drag pixel re-renders
  // the entire TitleBar for a hidden outlet.
  const dockPx = useShellColumnsStore((s) => (projected.end ? s.widths.dock : 0))
  const railTargetPx = useShellColumnsStore((s) => s.targets.rail)
  const sidebarTargetPx = useShellColumnsStore((s) => s.targets.sidebar)
  const dockTargetPx = useShellColumnsStore((s) => (projected.end ? s.targets.dock : null))
  // Outlets settle like the edge panels above them do: when a projector stands
  // down at the *end* of a collapse the outlet still holds a strip of bar, and
  // hiding it on the same frame popped that strip back to the centre zone in
  // one jolt. The edge-panel flag keeps it mounted for one more transition —
  // to width 0 — then `hidden` takes it.
  const startOutletElRef = useRef<HTMLElement | null>(null)
  const endOutletElRef = useRef<HTMLElement | null>(null)
  const startSettling = useEdgePanelTransition(projected.start, { element: startOutletElRef })
  const endSettling = useEdgePanelTransition(projected.end, { element: endOutletElRef })
  const registerStartOutlet = useTitleBarOutletRef("start")
  const centerOutletRef = useTitleBarOutletRef("center")
  const registerEndOutlet = useTitleBarOutletRef("end")
  const sessionActionsOutletRef = useTitleBarOutletRef("sessionActions")
  const actionsOutletRef = useTitleBarOutletRef("actions")
  const startOutletRef = useCallback(
    (el: HTMLElement | null) => {
      startOutletElRef.current = el
      registerStartOutlet(el)
    },
    [registerStartOutlet]
  )
  const endOutletRef = useCallback(
    (el: HTMLElement | null) => {
      endOutletElRef.current = el
      registerEndOutlet(el)
    },
    [registerEndOutlet]
  )
  const sidebarSide = useSettingsStore((s) => s.settings?.sidebarSide ?? DEFAULT_SIDEBAR_SIDE)
  const barRef = useRef<HTMLElement | null>(null)
  const leftChromeRef = useRef<HTMLDivElement | null>(null)
  const leadingItemsRef = useRef<HTMLDivElement | null>(null)
  const menubarRulerRef = useRef<HTMLDivElement | null>(null)
  const rightChromeRef = useRef<HTMLDivElement | null>(null)
  const windowControlsRef = useRef<HTMLDivElement | null>(null)
  const barPx = useElementWidth(barRef)
  const leftChromePx = useElementWidth(leftChromeRef)
  const leadingItemsPx = useElementWidth(leadingItemsRef)
  const menubarPx = useElementWidth(menubarRulerRef)
  const rightChromePx = useElementWidth(rightChromeRef) + useElementWidth(windowControlsRef)
  const branchVisible = useWorkspaceBranchVisible()
  // Beside a projected chat header, navigation folds below the workspace
  // segment's `lg` floor. Chat projection alone never moves it into a menu.
  const navigationFolded = navigationFolds(tier)
  const navigationItems = bar.zones.center.filter((item) => item.id !== "search")
  const searchItems = bar.zones.center.filter((item) => item.id === "search")

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setMounted(true)
  }, [])

  // The system menu, from the DOM rather than through a React prop: the column
  // headers are portalled into this bar, so their events reach React ancestors
  // elsewhere and never this component. On `window`, which is past React's own
  // root listener, so a header that opens its own menu has already said so.
  useEffect(() => {
    const onContextMenu = (event: MouseEvent) => {
      if (event.defaultPrevented || !(event.target instanceof Element)) return
      if (!barRef.current?.contains(event.target) || onControl(event.target)) return
      event.preventDefault()
      setSystemMenuAt({ x: event.clientX, y: event.clientY })
    }
    window.addEventListener("contextmenu", onContextMenu)
    return () => window.removeEventListener("contextmenu", onContextMenu)
  }, [])

  // macOS hides the traffic lights in native fullscreen, so the leading
  // reserve below has to go with them — kept, it was an 88px blank in front of
  // the app icon. `platform` is only set inside Tauri, so this is false (and
  // subscribes to nothing) in the web shell.
  const macFullscreen = useNativeFullscreen(win.platform.includes("mac"))

  if (!mounted) return null

  /**
   * Whether this bar is also the *window* chrome. Inside Tauri it owns the
   * frameless window's drag region, the Windows/Linux application menu and the
   * min / max / close cluster; in the web shell it is a plain 40px application
   * bar with the same customizable zones and none of the window plumbing — the
   * bar the column headers project into.
   */
  const tauri = isTauri()
  const isMac = tauri && win.platform.includes("mac")
  const windowChrome = tauri && !isMac
  // Room for the overlay traffic lights — none while they are hidden in
  // fullscreen. Must match the header's `pl-22` / `pl-2` below.
  const reserveTrafficLights = isMac && !macFullscreen
  const geometry: TitleBarGeometryInput = {
    barPx,
    paddingLeftPx: (reserveTrafficLights ? 88 : 8) * scale,
    leftChromePx,
    rightChromePx,
    sidebarSide,
    railPx: railTargetPx ?? measuredRailPx,
    sidebarPx: sidebarTargetPx ?? sidebarPx,
    dockPx: dockTargetPx ?? dockPx,
    projectedStart: projected.start,
    projectedEnd: projected.end,
    // The rail header projects an empty row until a repository is bound, and an
    // empty row needs no room of its own.
    startContentPx: branchVisible ? START_OUTLET_CONTENT_PX * scale : 0,
  }
  const { startOutletPx, endOutletPx } = computeTitleBarGeometry(geometry)
  // Asked of the bar as it would be with the menus drawn in full, so folding
  // them does not change the answer.
  const menubarFolded = menubarFolds({
    tier,
    scale,
    centrePx:
      menubarPx > 0
        ? computeTitleBarGeometry({
            ...geometry,
            leftChromePx: leadingItemsPx + LEFT_CHROME_GAP_PX * scale + menubarPx,
          }).centrePx
        : null,
  })

  // Everything the customizable segments need from this component. Rebuilt
  // per render: the zones were already re-rendering with the bar.
  const itemCtx: TitleBarItemContext = {
    appName: t("appName"),
    separator: t("separator"),
    searchPlaceholder: t("searchPlaceholder"),
    onCommandPalette: () => menu.run("command-palette"),
    onCustomize: () => setCustomizeOpen(true),
  }

  return (
    <>
      {/* The bar is mounted once for the whole desktop shell, so this sees
          every route change. */}
      <NavHistoryRecorder />
      <header
        ref={barRef}
        data-tauri-drag-region="deep"
        data-app-chrome
        data-window-controls={windowChrome ? true : undefined}
        data-testid="title-bar"
        className={cn(
          // Tint, no border — see `guild-rail.tsx`. The tone already reads as
          // "not content"; a border on top of it is a second seam.
          // `--chrome-h` (40px) is the shared column-header height: the
          // conversation rail, chat and workbench headers project their content
          // into this bar's zones (see `title-bar-outlets.tsx`), so the row has
          // to be as tall as the headers it replaces.
          //
          // macOS: the overlay traffic lights are native chrome this bar has to
          // make room for on BOTH axes. Vertically that is
          // `trafficLightPosition.y` in `tauri.macos.conf.json` — tao insets
          // them by growing the title-bar container and leaving the buttons at
          // their original offset inside it, so the drawn top edge lands at
          // `y - 7`, and centring a 14pt button in this 40px row wants y=20.
          // Horizontally the cluster ends around 72px, so `pl-22` (88px) keeps
          // the app icon off the green button. In native fullscreen the buttons
          // are gone, so the bar starts at the edge like Windows/Linux.
          "relative flex h-[var(--chrome-h)] shrink-0 items-center bg-muted/40 text-xs select-none",
          reserveTrafficLights ? "pl-22" : "pl-2"
        )}
      >
        <span
          ref={remRef}
          aria-hidden
          data-testid="title-bar-rem-ruler"
          className="pointer-events-none invisible absolute h-0 w-4"
        />
        {windowChrome && <TitleBarMenubarRuler ref={menubarRulerRef} />}

        {/* Everything but the window controls. It is the part that gives way:
            whatever the font size or the plugins ask for, the bar clips here
            and minimise / maximise / close stay in the window. */}
        <div className="flex h-full min-w-0 flex-1 items-center overflow-hidden">
          <div ref={leftChromeRef} className="flex shrink-0 items-center gap-1">
            <div ref={leadingItemsRef} className="flex items-center gap-1 empty:hidden">
              <TitleBarZone items={bar.zones.start} ctx={itemCtx} tier={tier} region="start" />
              <PluginExtensionSlot
                point="toolbar.left"
                className="flex items-center gap-1 empty:hidden"
              />
            </div>
            {windowChrome && <TitleBarAppMenu controller={menu} folded={menubarFolded} />}
          </div>

          {/* Conversation-rail header lands here, sized to the rail below. */}
          <div
            ref={startOutletRef}
            data-testid="title-bar-outlet-start"
            data-title-bar-outlet="start"
            // `hidden` (the attribute) while nothing projects: an empty outlet is
            // not a control, and must not read as one to the chrome budget. The
            // settle keeps it mounted for the width-0 transition instead.
            hidden={!projected.start && !startSettling}
            className={cn(
              "flex h-full min-w-0 shrink-0 items-center overflow-hidden",
              // Armed while a column gesture has somewhere for this outlet to
              // slide to, or while the outlet itself is settling out — never at
              // rest, where a standing transition would lag manual resizes.
              (startSettling || railTargetPx !== null || sidebarTargetPx !== null) &&
                `transition-[width] ${SHELL_DOCK_TIMING_CLASS}`
            )}
            style={{ width: startOutletPx }}
          />

          <div className="flex min-w-0 flex-1 items-center justify-center gap-1 px-2">
            {/* Navigation keeps its leading position on a wide window. It shares
              the title capture; session actions stay in the fixed right chrome. */}
            <div
              ref={centerOutletRef}
              data-testid="title-bar-outlet-center"
              data-title-bar-outlet="center"
              hidden={!projected.center}
              className="flex h-full min-w-0 flex-1 items-center"
            >
              {projected.center && !navigationFolded && (
                <div className="order-first flex shrink-0 items-center gap-1">
                  <TitleBarZone items={navigationItems} ctx={itemCtx} tier={tier} />
                </div>
              )}
            </div>
            {!projected.center && (
              <TitleBarZone items={bar.zones.center} ctx={itemCtx} tier={tier} />
            )}
            <PluginExtensionSlot
              point="toolbar.center"
              className="ml-2 flex items-center gap-1 empty:hidden"
            />
          </div>

          {/* Artifact-dock header lands here, sized to the dock below. */}
          <div
            ref={endOutletRef}
            data-testid="title-bar-outlet-end"
            data-title-bar-outlet="end"
            hidden={!projected.end && !endSettling}
            className={cn(
              "flex h-full min-w-0 shrink-0 items-center overflow-hidden",
              (endSettling ||
                railTargetPx !== null ||
                sidebarTargetPx !== null ||
                dockTargetPx !== null) &&
                `transition-[width] ${SHELL_DOCK_TIMING_CLASS}`
            )}
            style={{ width: endOutletPx }}
          />

          <div
            ref={rightChromeRef}
            data-testid="title-bar-right-chrome"
            className="flex shrink-0 items-center"
          >
            <div
              ref={sessionActionsOutletRef}
              data-testid="title-bar-outlet-session-actions"
              data-title-bar-outlet="sessionActions"
              hidden={!projected.sessionActions}
              className="flex h-full shrink-0 items-center"
            />
            {projected.center && (
              <TitleBarZone
                items={navigationFolded ? bar.zones.center : searchItems}
                ctx={itemCtx}
                tier={tier}
                compact
              />
            )}
            <PluginExtensionSlot
              point="toolbar.right"
              className="flex items-center gap-1 px-1 empty:hidden"
            />

            <TitleBarZone items={bar.zones.end} ctx={itemCtx} tier={tier} region="end" />

            <div
              ref={actionsOutletRef}
              data-testid="title-bar-outlet-actions"
              hidden={!projected.actions}
              className="flex h-full shrink-0 items-center"
            />
          </div>
        </div>

        {windowChrome ? (
          <div
            ref={windowControlsRef}
            data-testid="title-bar-window-controls"
            className="flex shrink-0 items-center"
          >
            <TitleBarButton onClick={win.minimize} aria-label={t("minimize")}>
              <MinusIcon className="size-3.5" />
            </TitleBarButton>
            <TitleBarButton
              onClick={win.toggleMaximize}
              aria-label={win.maximized ? t("restore") : t("maximize")}
            >
              {win.maximized ? (
                <MinimizeIcon className="size-3.5" />
              ) : (
                <MaximizeIcon className="size-3.5" />
              )}
            </TitleBarButton>
            <TitleBarButton
              onClick={win.close}
              aria-label={t("close")}
              className="hover:bg-destructive hover:text-destructive-foreground"
            >
              <XIcon className="size-3.5" />
            </TitleBarButton>
          </div>
        ) : (
          <div ref={windowControlsRef} className="w-2 shrink-0" />
        )}

        <TitleBarSystemMenu
          at={systemMenuAt}
          onClose={() => setSystemMenuAt(null)}
          windowChrome={windowChrome}
          window={win}
          onCustomize={() => setCustomizeOpen(true)}
        />
      </header>
      <ShellLayoutDialog open={customizeOpen} onOpenChange={setCustomizeOpen} surface="title" />
    </>
  )
}

function TitleBarButton({ className, ...props }: React.ComponentProps<typeof Button>) {
  return (
    <Button
      variant="ghost"
      size="icon"
      className={cn("h-10 w-10 rounded-none transition-colors", className)}
      {...props}
    />
  )
}
