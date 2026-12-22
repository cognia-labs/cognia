"use client"

/**
 * Full-screen terminal experience for the Capacitor mobile shell. Lives
 * at `/me/terminal` and skips the desktop dock (which expects a
 * resizable bottom panel — not viable on a 375-wide phone).
 *
 * Composition reuses `TerminalTabStrip` + `TerminalInstance` directly so
 * the dock and the mobile screen share the same tab logic and renderer
 * setup. The mobile shell adds:
 *   * a header with the connection-state badge, search + history
 *     toggles, "+ New" and close-page,
 *   * a smaller default font (mobile-pinned) and reduced backlog,
 *   * a one-line empty state when there are no live remote sessions.
 *
 * Where the desktop dock pins the search
 * overlay top-right and the history panel as a right rail, the mobile
 * screen pops them on demand:
 *   * search: floats above the xterm pane (`<TerminalSearchOverlay>`).
 *   * history: slides up as a `<Sheet>` so it doesn't fight the
 *     keyboard on a narrow viewport (`<TerminalHistoryPanel>`).
 *
 * Transport: mobile tries the paired host over LAN first, then uses the
 * authenticated ordered WebRTC terminal channel over WAN. Tauri-channel
 * doesn't apply.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import {
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  HistoryIcon,
  KeyboardIcon,
  PlusIcon,
  SearchIcon,
} from "lucide-react"

import { Button } from "@/components/ui/button"
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable"
import { ProjectOverviewPanel } from "@/components/artifacts/workspace-mode/project-overview-panel"
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet"
import { ConnectionStateBadge } from "@/components/mobile/connection-state-badge"
import { TerminalHistoryPanel } from "@/components/terminal/terminal-history-panel"
import { TerminalHostStateBanner } from "@/components/terminal/terminal-host-state-banner"
import {
  TerminalInstance,
  type TerminalInstanceHandle,
} from "@/components/terminal/terminal-instance"
import { TerminalForwardPanel } from "@/components/terminal/terminal-forward-panel"
import { TerminalSearchOverlay } from "@/components/terminal/terminal-search-overlay"
import { TerminalTabStrip } from "@/components/terminal/terminal-tab-strip"
import { selectTerminalTransport } from "@/lib/terminal/pick-transport"
import { useMediaQuery, useResizableLayout } from "@/hooks/ui"
import type { TerminalProfile } from "@/lib/terminal/profiles"
import { getLiveSession } from "@/lib/terminal/session-registry"
import { detachFromDock } from "@/lib/terminal/spawn-orchestrator"
import { spawnDefaultTerminal } from "@/lib/terminal/spawn-default"
import { TerminalShellPicker } from "@/components/terminal/terminal-shell-picker"
import { selectSavedSshHosts } from "@/lib/terminal/saved-ssh-hosts"
import { useSshConnect } from "@/hooks/terminal/use-ssh-connect"
import { rowShowsInProject } from "@/lib/terminal/session-visibility"
import { sshHostSettingsHref, terminalSettingsHref } from "@/lib/terminal/terminal-settings-link"
import { useProjectStore } from "@/stores/project/project-store"
import { useSettingsStore } from "@/stores/settings"
import { useTerminalStore, type TerminalSessionRow } from "@/stores/terminal/terminal-store"

// Phone-sized *defaults*, not overrides: a phone screen fits fewer columns, so
// the desktop 13px default is too large here. An explicit user setting still
// wins — otherwise Settings → Terminal → Font size silently does nothing on
// mobile, which reads as "the font setting doesn't work".
const MOBILE_FONT_SIZE = 11
const MOBILE_SCROLLBACK = 5000

export function MobileTerminalScreen() {
  const router = useRouter()
  const t = useTranslations("mobile.terminal")
  const sessions = useTerminalStore((s) => s.sessions)
  const activeByProject = useTerminalStore((s) => s.activeSessionIdByProject)
  const setActiveSession = useTerminalStore((s) => s.setActiveSession)

  const activeProjectId = useProjectStore((s) => s.activeProjectId)
  const settingsProfiles = useSettingsStore(
    (s) => (s.settings?.terminal as { profiles?: TerminalProfile[] } | undefined)?.profiles
  )
  const settingsFontSize = useSettingsStore(
    (s) => (s.settings?.terminal as { fontSize?: number } | undefined)?.fontSize
  )
  const settingsScrollback = useSettingsStore(
    (s) => (s.settings?.terminal as { scrollback?: number } | undefined)?.scrollback
  )
  const fontSize = typeof settingsFontSize === "number" ? settingsFontSize : MOBILE_FONT_SIZE
  const scrollback = typeof settingsScrollback === "number" ? settingsScrollback : MOBILE_SCROLLBACK

  const instanceRef = useRef<TerminalInstanceHandle | null>(null)
  const [searchOpen, setSearchOpen] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [keyboardVisible, setKeyboardVisible] = useState(false)
  const [altArmedSessionId, setAltArmedSessionId] = useState<string | null>(null)
  const [viewportHeight, setViewportHeight] = useState<number | null>(null)
  const isTablet = useMediaQuery("(min-width: 768px)")
  const isLandscape = useMediaQuery("(orientation: landscape)")
  const portraitLayout = useResizableLayout("cognia-tablet-terminal-portrait")
  const landscapeLayout = useResizableLayout("cognia-tablet-terminal-landscape")

  useEffect(() => {
    const viewport = window.visualViewport
    if (!viewport) return
    let rafId: number | null = null
    const update = () => {
      const next = Math.round(viewport.height)
      setViewportHeight((prev) => (prev === next ? prev : next))
    }
    const schedule = () => {
      if (rafId !== null) return
      rafId = requestAnimationFrame(() => {
        rafId = null
        update()
      })
    }
    update()
    viewport.addEventListener("resize", schedule, { passive: true })
    viewport.addEventListener("scroll", schedule, { passive: true })
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId)
      viewport.removeEventListener("resize", schedule)
      viewport.removeEventListener("scroll", schedule)
    }
  }, [])

  useEffect(() => {
    // Host-owned sessions survive mobile app backgrounding/restarts. Restore
    // their tabs immediately on entry; the transport walks LAN then WAN.
    void import("@/lib/terminal/rehydrate")
      .then(({ rehydrateTerminals }) => rehydrateTerminals())
      .catch(() => undefined)
  }, [])

  const projectKey = activeProjectId ?? ""
  const projects = useProjectStore((s) => s.projects)
  const knownProjectIds = useMemo(() => new Set(projects.map((p) => p.id)), [projects])
  const tabs = useMemo<TerminalSessionRow[]>(
    () =>
      Object.values(sessions)
        .filter((row) => rowShowsInProject(row, projectKey, knownProjectIds))
        .sort((a, b) => a.createdAt - b.createdAt),
    [sessions, projectKey, knownProjectIds]
  )
  const activeId = activeByProject[projectKey] ?? null
  const activeRow = activeId ? sessions[activeId] : undefined
  // C08: scope armed Alt to the currently active session id so any tab change
  // (selection, "+ New", close, or remote exit) automatically disarms Alt.
  const activeRowId = activeRow?.id ?? null
  const altArmed = activeRowId !== null && altArmedSessionId === activeRowId
  const setAltArmed = useCallback(
    (armed: boolean) => {
      setAltArmedSessionId(armed ? activeRowId : null)
    },
    [activeRowId]
  )

  /**
   * Saved SSH hosts, offered here for the first time.
   *
   * A phone can open one: the host resolves the profile id against its own
   * `ssh_profiles` map and connects with credentials that never leave it. The
   * only thing that was missing was somewhere to press.
   */
  const sshHosts = useSettingsStore(selectSavedSshHosts)
  /**
   * The shared launcher, without revealing a dock: this screen IS the
   * terminal. It also brings the bastion check, the translated "not on this
   * host" refusal and the retry after a re-trusted host key, none of which
   * this screen's own copy had.
   */
  const sshConnect = useSshConnect({ revealDock: false })
  const { connect: connectSsh } = sshConnect

  const handleNewSshHost = useCallback(
    async (hostId: string) => {
      await connectSsh({
        hostId,
        rows: 28,
        cols: 80,
        projectId: activeProjectId ?? undefined,
      })
    },
    [activeProjectId, connectSsh]
  )

  const handleNew = useCallback(
    async (shell?: string): Promise<string | null> => {
      // Share `spawnDefaultTerminal` with desktop so mobile "+ New" honors
      // `defaultProfileId`, `startupCommands`, and the active conversation's
      // worktree root while keeping phone-sized 28x80 initial geometry.
      const outcome = await spawnDefaultTerminal({
        projectId: activeProjectId,
        shellOverride: shell,
        rows: 28,
        cols: 80,
      })
      return outcome.kind === "spawned" ? outcome.sessionId : null
    },
    [activeProjectId]
  )

  /**
   * Launch a saved profile by id, forwarding its resolved fields and per-profile
   * `startupCommands` (T01, T07, T16).
   */
  const handleNewProfile = useCallback(
    async (profileId: string): Promise<void> => {
      // Route mobile profile launches through `spawnDefaultTerminal` so
      // conversation worktree root, execution leases, sandbox, and startup
      // commands stay unified with desktop.
      await spawnDefaultTerminal({
        projectId: activeProjectId,
        profileId,
        rows: 28,
        cols: 80,
      })
    },
    [activeProjectId]
  )

  /**
   * Attach to one of the host's tmux sessions.
   *
   * These are the HOST's sessions, which is the whole point on a phone: a
   * session left running on the desktop is the thing you most want to pick up
   * from a device you happen to be holding. `terminal_list_tmux_sessions` and
   * its siblings carry http/websocket/webrtc, so the list is real here.
   */
  const handleAttachTmuxSession = useCallback(
    async (sessionName: string) => {
      const { buildTmuxAttachCommand } = await import("@/lib/terminal/multiplexer")
      const spawned = await handleNew()
      if (!spawned) return
      const session = getLiveSession(spawned)
      if (!session) return
      await session.write(`${buildTmuxAttachCommand(sessionName)}\n`)
    },
    [handleNew]
  )

  const handleClose = useCallback((id: string) => {
    void detachFromDock(id, useTerminalStore.getState())
  }, [])

  const handleSelect = useCallback(
    (id: string) => {
      setAltArmedSessionId(null)
      setActiveSession(activeProjectId, id)
    },
    [activeProjectId, setActiveSession]
  )

  const transport = selectTerminalTransport()
  const showTabletWorkbench = isTablet && !!activeProjectId
  const tabletLayout = isLandscape ? landscapeLayout : portraitLayout

  return (
    <main
      data-testid="mobile-terminal-screen"
      className="flex h-[100dvh] w-full flex-col bg-background pt-[env(safe-area-inset-top)]"
      style={viewportHeight ? { height: `${viewportHeight}px` } : undefined}
    >
      <header className="flex items-center gap-2 border-b px-2 py-2 text-sm">
        <Button
          size="icon"
          variant="ghost"
          className="h-8 w-8"
          onClick={() => router.back()}
          aria-label={t("back")}
          data-testid="mobile-terminal-back"
        >
          <ArrowLeftIcon className="h-4 w-4" />
        </Button>
        <h1 className="flex-1 truncate text-sm font-medium">{t("title")}</h1>
        <ConnectionStateBadge />
        <Button
          size="icon"
          variant="ghost"
          className="h-8 w-8"
          disabled={!activeRow}
          onClick={() => setSearchOpen((open) => !open)}
          aria-label={t("search")}
          aria-pressed={searchOpen}
          data-testid="mobile-terminal-search"
        >
          <SearchIcon className="h-4 w-4" />
        </Button>
        <Button
          size="icon"
          variant="ghost"
          className="h-8 w-8"
          disabled={!activeRow}
          onClick={() => setHistoryOpen((open) => !open)}
          aria-label={t("history")}
          aria-pressed={historyOpen}
          data-testid="mobile-terminal-history"
        >
          <HistoryIcon className="h-4 w-4" />
        </Button>
        {/*
          The same picker the dock renders, at a touch size. One component owns
          "what can I launch from here", so a saved SSH host cannot be offered
          on one shell and missing on the other.
        */}
        <TerminalShellPicker
          variant="touch"
          newTestId="mobile-terminal-new"
          triggerTestId="mobile-terminal-shell-picker"
          onNew={(shell) => {
            void handleNew(shell)
          }}
          profiles={settingsProfiles}
          onNewProfile={(profileId) => {
            void handleNewProfile(profileId)
          }}
          sshHosts={sshHosts}
          onNewSshHost={(hostId) => {
            void handleNewSshHost(hostId)
          }}
          onManageSshHosts={() => router.push(sshHostSettingsHref())}
          onAttachTmuxSession={(sessionName) => {
            void handleAttachTmuxSession(sessionName)
          }}
        />
      </header>

      {sshConnect.dialog}
      <div
        className="min-h-0 flex-1"
        data-testid={showTabletWorkbench ? "tablet-terminal-split" : "phone-terminal-surface"}
      >
        <ResizablePanelGroup
          orientation={isLandscape ? "horizontal" : "vertical"}
          defaultLayout={tabletLayout.defaultLayout}
          onLayoutChanged={tabletLayout.onLayoutChanged}
        >
          {showTabletWorkbench ? (
            <>
              <ResizablePanel
                id="workbench"
                defaultSize={isLandscape ? "45%" : "42%"}
                minSize="25%"
              >
                <div className="h-full min-h-0 overflow-hidden border-b bg-muted/20 landscape:border-r landscape:border-b-0">
                  <ProjectOverviewPanel
                    projectId={activeProjectId}
                    onOpenWorkspace={() => router.back()}
                  />
                </div>
              </ResizablePanel>
              <ResizableHandle withHandle />
            </>
          ) : null}
          <ResizablePanel
            id="terminal"
            defaultSize={showTabletWorkbench ? "58%" : "100%"}
            minSize="25%"
          >
            <section className="flex h-full min-h-0 flex-col">
              <TerminalHostStateBanner
                onRetry={() => {
                  useTerminalStore.getState().setHostState("reconnecting")
                  void import("@/lib/terminal/rehydrate").then(({ rehydrateTerminals }) =>
                    rehydrateTerminals()
                  )
                }}
                onOpenSettings={() => router.push(terminalSettingsHref("host"))}
              />
              <TerminalTabStrip
                tabs={tabs}
                activeId={activeId}
                onSelect={handleSelect}
                onClose={handleClose}
                testId="mobile-terminal-tabs"
              />
              <div className="relative flex-1 overflow-hidden">
                {activeRow ? (
                  <>
                    <TerminalInstance
                      key={`term-${activeRow.id}`}
                      ref={instanceRef}
                      sessionId={activeRow.id}
                      fontSize={fontSize}
                      scrollback={scrollback}
                      onAltModifierChange={setAltArmed}
                    />
                    <TerminalSearchOverlay
                      open={searchOpen}
                      onClose={() => setSearchOpen(false)}
                      instanceRef={instanceRef}
                    />
                    {/* A phone can open an SSH tab, so it can have tunnels to
                        read. The panel hides itself for a local PTY and for an
                        SSH tab with no rules, and disables its own switches
                        here because starting a forward is desktop-only. */}
                    <TerminalForwardPanel key={`fwd-${activeRow.id}`} sessionId={activeRow.id} />
                  </>
                ) : (
                  <div
                    className="flex h-full flex-col items-center justify-center gap-2 px-4 text-center text-xs text-muted-foreground"
                    data-testid="mobile-terminal-empty"
                  >
                    <p>
                      {transport === "ws"
                        ? t("empty.remoteReady")
                        : transport === "tauri-channel"
                          ? t("empty.notMobile")
                          : t("empty.unavailable")}
                    </p>
                    {transport === "ws" ? (
                      <Button
                        size="sm"
                        variant="default"
                        onClick={() => {
                          void handleNew()
                        }}
                      >
                        <PlusIcon className="mr-1 h-3 w-3" />
                        {t("empty.action")}
                      </Button>
                    ) : null}
                  </div>
                )}
              </div>
              <nav
                className="flex shrink-0 items-center gap-1 overflow-x-auto border-t bg-muted/70 px-2 pt-1 pb-[calc(0.25rem+env(safe-area-inset-bottom))] backdrop-blur"
                aria-label={t("accessory.label")}
                data-testid="mobile-terminal-accessory"
              >
                <AccessoryKey
                  label={t("accessory.esc")}
                  onPress={() => {
                    setAltArmed(false)
                    instanceRef.current?.setAltModifier?.(false)
                    void instanceRef.current?.sendInput("\u001b")
                  }}
                />
                <AccessoryKey
                  label={t("accessory.tab")}
                  onPress={() => {
                    setAltArmed(false)
                    instanceRef.current?.setAltModifier?.(false)
                    void instanceRef.current?.sendInput("\t")
                  }}
                />
                <AccessoryKey
                  label={t("accessory.ctrl")}
                  onPress={() => {
                    setAltArmed(false)
                    instanceRef.current?.setAltModifier?.(false)
                    void instanceRef.current?.sendInput("\u0003")
                  }}
                />
                <AccessoryKey
                  label={t("accessory.alt")}
                  pressed={altArmed}
                  onPress={() => {
                    const next = !altArmed
                    setAltArmed(next)
                    instanceRef.current?.setAltModifier?.(next)
                  }}
                />
                <AccessoryKey
                  label={t("accessory.left")}
                  icon={<ArrowLeftIcon className="h-3.5 w-3.5" />}
                  onPress={() => {
                    setAltArmed(false)
                    if (instanceRef.current?.sendArrow) {
                      void instanceRef.current.sendArrow("left")
                    } else {
                      void instanceRef.current?.sendInput(altArmed ? "\u001b\u001b[D" : "\u001b[D")
                    }
                  }}
                />
                <AccessoryKey
                  label={t("accessory.down")}
                  icon={<ArrowDownIcon className="h-3.5 w-3.5" />}
                  onPress={() => {
                    setAltArmed(false)
                    if (instanceRef.current?.sendArrow) {
                      void instanceRef.current.sendArrow("down")
                    } else {
                      void instanceRef.current?.sendInput(altArmed ? "\u001b\u001b[B" : "\u001b[B")
                    }
                  }}
                />
                <AccessoryKey
                  label={t("accessory.up")}
                  icon={<ArrowUpIcon className="h-3.5 w-3.5" />}
                  onPress={() => {
                    setAltArmed(false)
                    if (instanceRef.current?.sendArrow) {
                      void instanceRef.current.sendArrow("up")
                    } else {
                      void instanceRef.current?.sendInput(altArmed ? "\u001b\u001b[A" : "\u001b[A")
                    }
                  }}
                />
                <AccessoryKey
                  label={t("accessory.right")}
                  icon={<ArrowRightIcon className="h-3.5 w-3.5" />}
                  onPress={() => {
                    setAltArmed(false)
                    if (instanceRef.current?.sendArrow) {
                      void instanceRef.current.sendArrow("right")
                    } else {
                      void instanceRef.current?.sendInput(altArmed ? "\u001b\u001b[C" : "\u001b[C")
                    }
                  }}
                />
                <AccessoryKey
                  label={t("accessory.paste")}
                  onPress={() => {
                    setAltArmed(false)
                    instanceRef.current?.setAltModifier?.(false)
                    void instanceRef.current?.pasteFromClipboard()
                  }}
                />
                <AccessoryKey
                  label={t(keyboardVisible ? "accessory.hideKeyboard" : "accessory.showKeyboard")}
                  pressed={keyboardVisible}
                  icon={<KeyboardIcon className="h-3.5 w-3.5" />}
                  onPress={() => {
                    setAltArmed(false)
                    instanceRef.current?.setAltModifier?.(false)
                    if (keyboardVisible) instanceRef.current?.hideKeyboard()
                    else instanceRef.current?.focusKeyboard()
                    setKeyboardVisible((visible) => !visible)
                  }}
                />
              </nav>
            </section>
          </ResizablePanel>
        </ResizablePanelGroup>
      </div>
      {/* History as a slide-up sheet — on narrow viewports a right rail
          (the desktop pattern) would either eat too much width or fight
          the on-screen keyboard. */}
      <Sheet open={historyOpen && !!activeRow} onOpenChange={setHistoryOpen}>
        <SheetContent side="bottom" className="h-[60dvh] p-0">
          <SheetHeader className="px-4 pt-3 pb-1">
            <SheetTitle>{t("historyTitle")}</SheetTitle>
            <SheetDescription>{t("historySubtitle")}</SheetDescription>
          </SheetHeader>
          {activeRow ? <TerminalHistoryPanel sessionId={activeRow.id} className="flex-1" /> : null}
        </SheetContent>
      </Sheet>
    </main>
  )
}

function AccessoryKey({
  label,
  icon,
  pressed,
  onPress,
}: {
  label: string
  icon?: React.ReactNode
  pressed?: boolean
  onPress: () => void | Promise<void>
}) {
  return (
    <Button
      type="button"
      size="sm"
      variant={pressed ? "secondary" : "ghost"}
      className="h-8 min-w-9 shrink-0 px-2 font-mono text-[11px]"
      aria-label={label}
      aria-pressed={pressed}
      onPointerDown={(event) => event.preventDefault()}
      onClick={() => void onPress()}
    >
      {icon ?? label}
    </Button>
  )
}

export default MobileTerminalScreen
