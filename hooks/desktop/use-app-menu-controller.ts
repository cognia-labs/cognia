"use client"

/**
 * What the in-window application menu (`lib/desktop/app-menu.ts`) does.
 *
 * The menu table is structure only; this hook answers, per
 * {@link AppMenuCommand}, how to run it and what state it shows (ticked,
 * disabled, an alternate label). The Menubar, the hamburger dropdown and the
 * right-click system menu all dispatch through it, so the same item can no
 * longer behave differently depending on the window width.
 *
 * Commands that the native menu also fires delegate to the shared actions in
 * `lib/desktop/menu-actions.ts` where the two must stay identical (New Chat,
 * the Go destinations, the Tools menu), and keep their title-bar log lines.
 */

import { useCallback, useMemo } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useTranslations } from "next-intl"
import { useTheme } from "next-themes"
import { useRouter } from "next/navigation"
import { toast } from "sonner"
import { loggers } from "@cognia/logging"

import type { TitleBarWindow } from "@/hooks/desktop/use-title-bar-window"
import type { AppMenuChoiceSetting, AppMenuCommand } from "@/lib/desktop/app-menu"
import type { GoMenuId } from "@/lib/desktop/go-menu"
import {
  automationKillSwitchAction,
  clearCacheAction,
  documentationAction,
  goAction,
  manageConnectorsAction,
  manageMcpServerAction,
  newAgentAction,
  newAgentTeamAction,
  newChatAction,
  joinInviteAction,
  newWorkflowAction,
  pluginDevtoolsAction,
  quitAction,
  restartSidecarAction,
  setLanguageAction,
  setThemeAction,
  toggleFocusModeAction,
  toggleGuildRailAction,
  toggleReduceMotionAction,
  toggleStatusBarAction,
} from "@/lib/desktop/menu-actions"
import { stepZoom } from "@/lib/desktop/zoom-control"
import { resolveReduceMotion } from "@/lib/appearance/reduced-motion"
import { CHAT_ROUTE, focusSessionInItsWorkspace } from "@/lib/chat/focus-session"
import { listRecentSessions } from "@/lib/chat/recent-sessions"
import { requestCommandPalette } from "@/lib/shell/command-palette-request"
import { getAppRegistration } from "@/lib/shortcuts/app-runtime"
import { spawnDefaultTerminal } from "@/lib/terminal/spawn-default"
import { openFolderAsWorkspace } from "@/lib/workspace/open-folder"
import { useProjectStore } from "@/stores/project/project-store"
import { useSettingsStore } from "@/stores/settings"
import { useTerminalStore } from "@/stores/terminal/terminal-store"
import { isRailHidden } from "@/lib/shell/rail-hidden"
import { useUIStore } from "@/stores/ui/ui-store"

const log = loggers.ui

/** A recent conversation, as the File menu lists it. */
export interface RecentSessionEntry {
  id: string
  title: string
  /** Its workspace's name, when that is not the one open now. */
  workspace?: string
}

/** Per-command state the renderer reads. */
export interface AppMenuCommandState {
  checked?: boolean
  disabled?: boolean
  /** Replaces the item's label key (Window → Maximize reads Restore while maximized). */
  labelKey?: string
}

export interface AppMenuController {
  run: (command: AppMenuCommand) => void
  state: (command: AppMenuCommand) => AppMenuCommandState
  choice: (setting: AppMenuChoiceSetting) => { value: string; select: (value: string) => void }
  recentSessions: RecentSessionEntry[]
  openRecentSession: (sessionId: string) => void
  go: (id: GoMenuId) => void
}

/**
 * The most recent conversations of every workspace, live: a rename, an archive
 * or a deletion shows the next time the menu opens, whichever conversation it
 * was made on. One from another workspace names it, because picking it switches
 * to that workspace.
 */
export function useRecentSessions(limit = 8): RecentSessionEntry[] {
  const sessions = useLiveQuery(
    () =>
      listRecentSessions(limit).catch((err: unknown) => {
        log.warn("title-bar load recent-sessions failed", {
          error: err instanceof Error ? err.message : String(err),
        })
        return []
      }),
    [limit]
  )
  const activeProjectId = useProjectStore((s) => s.activeProjectId)
  const projects = useProjectStore((s) => s.projects)
  return useMemo(
    () =>
      (sessions ?? []).map(({ id, title, projectId }) => {
        const workspace =
          projectId && projectId !== activeProjectId
            ? projects.find((project) => project.id === projectId)?.name
            : undefined
        return { id, title, ...(workspace ? { workspace } : {}) }
      }),
    [sessions, activeProjectId, projects]
  )
}

/** Whether Terminal → AI Shell has a non-serial terminal to act on in this project. */
function useAiShellAvailable(): boolean {
  const projectId = useProjectStore((s) => s.activeProjectId)
  return useTerminalStore((s) => {
    const anchorId = s.activeSessionIdByProject?.[projectId ?? ""]
    if (!anchorId || !s.panelOpen) return false
    const focused = s.focusedPaneByAnchor?.[anchorId]
    const targetId =
      focused && (focused === anchorId || s.splitPanes?.[anchorId]?.includes(focused))
        ? focused
        : anchorId
    const row = s.sessions[targetId]
    return !!row && row.kind !== "serial" && (row.projectId ?? "") === (projectId ?? "")
  })
}

export function useAppMenuController({
  window: win,
  recentSessions,
  onShowShortcuts,
}: {
  window: TitleBarWindow
  recentSessions: RecentSessionEntry[]
  onShowShortcuts: () => void
}): AppMenuController {
  const t = useTranslations("desktop.titleBar")
  const tTools = useTranslations("desktop.menu.tools")
  const router = useRouter()
  const { theme: rawTheme, setTheme } = useTheme()

  const toggleSidebar = useUIStore((s) => s.toggleSidebar)
  const openFind = useUIStore((s) => s.openFind)
  const sidebarCollapsed = useUIStore((s) => s.sidebarCollapsed)
  const railHidden = useUIStore(isRailHidden)
  const focusModeOn = useUIStore((s) => Boolean(s.focusMode))
  const statusBarCollapsed = useUIStore((s) => s.statusBarCollapsed)

  const persistedLanguage = useSettingsStore((s) => s.settings?.language)
  const persistedMotion = useSettingsStore((s) => s.settings?.motion)
  const persistedReduceMotion = useSettingsStore((s) => resolveReduceMotion(s.settings))
  const saveSettings = useSettingsStore((s) => s.save)

  const terminalOpen = useTerminalStore((s) => s.panelOpen)
  const setTerminalPanelOpen = useTerminalStore((s) => s.setPanelOpen)
  const toggleTerminalPanel = useTerminalStore((s) => s.togglePanel)
  const aiShellAvailable = useAiShellAvailable()

  // next-themes rehydrates after mount; "system" keeps the radio group valid
  // on the first render.
  const theme = (rawTheme ?? "system") as "light" | "dark" | "system"
  const language = persistedLanguage ?? "en"
  const reduceMotion = persistedReduceMotion ?? false

  const openRecentSession = useCallback(
    (sessionId: string) => {
      log.info("title-bar menu open-recent-session", { sessionId })
      // Into its own workspace and team; `false` when its workspace can not be
      // opened, which has been said by then and leaves nothing to go to.
      void focusSessionInItsWorkspace(sessionId).then((opened) => {
        if (opened) router.push(CHAT_ROUTE)
      })
    },
    [router]
  )

  const go = useCallback((id: GoMenuId) => goAction(router, id), [router])

  const run = useCallback(
    (command: AppMenuCommand) => {
      const execEdit = (cmd: "undo" | "redo" | "cut" | "copy" | "paste" | "selectAll") => {
        log.info("title-bar edit", { cmd })
        try {
          // execCommand is deprecated but it's the only way to trigger
          // selection-aware behavior for arbitrary contenteditable / input
          // targets without going through the OS clipboard explicitly.
          document.execCommand(cmd)
        } catch (err) {
          log.warn("title-bar edit failed", {
            cmd,
            error: err instanceof Error ? err.message : String(err),
          })
        }
      }
      const logged = async (event: string, action: () => Promise<void>) => {
        log.info(`title-bar tools ${event}`)
        try {
          await action()
        } catch (err) {
          log.warn(`title-bar tools ${event} failed`, {
            error: err instanceof Error ? err.message : String(err),
          })
        }
      }

      switch (command) {
        // ---- File
        case "new-chat":
          log.info("title-bar menu new-chat")
          // Delegates so this menu and the native one (`menu://new-chat`)
          // cannot drift apart.
          newChatAction()
          return
        case "join-invite":
          log.info("title-bar menu join-invite")
          joinInviteAction()
          return
        case "new-workflow":
          newWorkflowAction(router)
          return
        case "new-agent-team":
          newAgentTeamAction(router)
          return
        case "new-agent":
          newAgentAction(router)
          return
        case "open-workspace":
          log.info("title-bar menu open-workspace")
          // Unified flow: pick a folder and create/activate a real workspace
          // Project (mirrors the native File menu / Cmd+O / the switcher).
          void openFolderAsWorkspace().catch((err: unknown) => {
            log.warn("title-bar open-workspace failed", {
              error: err instanceof Error ? err.message : String(err),
            })
          })
          return
        case "open-settings":
          log.info("title-bar menu open-settings")
          router.push("/settings")
          return
        case "open-logs":
          log.info("title-bar menu open-logs")
          router.push("/logs")
          return
        case "quit":
          // The app, not this window: closing follows the person's close
          // preference and may only hide it in the tray.
          void quitAction()
          return
        // ---- Edit
        case "undo":
        case "redo":
        case "cut":
        case "copy":
        case "paste":
          execEdit(command)
          return
        case "select-all":
          execEdit("selectAll")
          return
        case "find":
          log.info("title-bar menu find")
          // The desktop shell mounts the in-app find bar; it also answers
          // Ctrl/Cmd+F globally.
          openFind()
          return
        // ---- View
        case "command-palette":
          log.info("title-bar menu command-palette")
          // Ask the palette directly instead of forging its chord: the
          // keystroke had to guess the platform modifier.
          requestCommandPalette()
          return
        case "toggle-sidebar":
          log.info("title-bar menu toggle-sidebar")
          toggleSidebar()
          return
        case "toggle-guild-rail":
          toggleGuildRailAction()
          return
        case "toggle-focus-mode":
          toggleFocusModeAction(router)
          return
        case "toggle-status-bar":
          toggleStatusBarAction()
          return
        case "toggle-reduce-motion":
          void toggleReduceMotionAction(reduceMotion, saveSettings, persistedMotion)
          return
        case "reload":
          log.info("title-bar menu reload")
          window.location.reload()
          return
        case "toggle-fullscreen":
          void win.toggleFullscreen()
          return
        case "zoom-in":
          void stepZoom("in")
          return
        case "zoom-out":
          void stepZoom("out")
          return
        case "zoom-reset":
          void stepZoom("reset")
          return
        // ---- Tools
        case "automation-kill-switch":
          void logged("automation-kill-switch", automationKillSwitchAction)
          return
        case "manage-connectors":
          manageConnectorsAction(router)
          return
        case "manage-mcp-server":
          manageMcpServerAction(router)
          return
        case "plugin-devtools":
          pluginDevtoolsAction(router)
          return
        case "sidecar-restart":
          void logged("sidecar-restart", () => restartSidecarAction(tTools))
          return
        case "clear-cache":
          void logged("clear-cache", clearCacheAction)
          return
        // ---- Terminal
        case "new-terminal":
          log.info("title-bar terminal new")
          // Open the dock AND spawn — a "New terminal" that only revealed an
          // empty panel was the item lying about what it does. The shell /
          // profile / cwd precedence is the dock's own "+" (`spawnDefaultTerminal`).
          setTerminalPanelOpen(true)
          void spawnDefaultTerminal().then((outcome) => {
            if (outcome.kind === "error")
              toast.error(t("terminalSpawnError", { message: outcome.message }))
            else if (outcome.kind === "denied") toast.error(t("terminalSpawnDenied"))
          })
          return
        case "toggle-terminal":
          log.info("title-bar terminal toggle")
          toggleTerminalPanel()
          return
        case "toggle-ai-shell":
          getAppRegistration("terminal.aiShell.toggle")?.handler(new KeyboardEvent("keydown"))
          return
        // ---- Window
        case "toggle-always-on-top":
          void win.toggleAlwaysOnTop()
          return
        case "minimize":
          void win.minimize()
          return
        case "toggle-maximize":
          void win.toggleMaximize()
          return
        case "close-window":
          void win.close()
          return
        // ---- Help
        case "keyboard-shortcuts":
          log.info("title-bar help keyboard-shortcuts")
          onShowShortcuts()
          return
        case "documentation":
          void documentationAction()
          return
        case "about":
          log.info("title-bar menu about")
          router.push("/settings?section=about")
          return
      }
    },
    [
      onShowShortcuts,
      openFind,
      persistedMotion,
      reduceMotion,
      router,
      saveSettings,
      setTerminalPanelOpen,
      t,
      tTools,
      toggleSidebar,
      toggleTerminalPanel,
      win,
    ]
  )

  const state = useCallback(
    (command: AppMenuCommand): AppMenuCommandState => {
      switch (command) {
        case "toggle-sidebar":
          return { checked: !sidebarCollapsed }
        case "toggle-guild-rail":
          return { checked: !railHidden }
        case "toggle-focus-mode":
          return { checked: focusModeOn }
        case "toggle-status-bar":
          return { checked: !statusBarCollapsed }
        case "toggle-reduce-motion":
          return { checked: reduceMotion }
        case "toggle-terminal":
          return { checked: terminalOpen }
        case "toggle-ai-shell":
          return { disabled: !aiShellAvailable }
        case "toggle-always-on-top":
          return { checked: win.alwaysOnTop }
        case "toggle-maximize":
          return win.maximized ? { labelKey: "window.restore" } : {}
        default:
          return {}
      }
    },
    [
      aiShellAvailable,
      focusModeOn,
      railHidden,
      reduceMotion,
      sidebarCollapsed,
      statusBarCollapsed,
      terminalOpen,
      win.alwaysOnTop,
      win.maximized,
    ]
  )

  const choice = useCallback(
    (setting: AppMenuChoiceSetting) =>
      setting === "theme"
        ? {
            value: theme,
            select: (next: string) =>
              void setThemeAction(setTheme, saveSettings, next as "light" | "dark" | "system"),
          }
        : {
            value: language,
            select: (next: string) => void setLanguageAction(saveSettings, next as "en" | "zh-CN"),
          },
    [language, saveSettings, setTheme, theme]
  )

  return useMemo(
    () => ({ run, state, choice, recentSessions, openRecentSession, go }),
    [run, state, choice, recentSessions, openRecentSession, go]
  )
}
