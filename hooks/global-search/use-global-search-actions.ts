"use client"

/**
 * Turn a chosen `GlobalSearchItem` into an effect (ADR-0129).
 *
 * This is where the two palettes' duplicated store logic now lives once:
 * follow a conversation into its workspace and guild before focusing it, jump
 * to a message with the cross-session primitive, run built-in commands, route
 * navigation, switch workspaces / guilds, run plugin quick actions. Shell
 * specifics (settings routing, mobile's picker-based "new chat", mobile's
 * drawer-closing session select) come in through `host`.
 */

import { AGENTS_ROUTE } from "@/lib/agents/routes"
import { useTheme } from "next-themes"
import { useTranslations } from "next-intl"
import { usePathname, useRouter } from "next/navigation"
import { useCallback } from "react"
import { toast } from "sonner"
import type { ChatSession } from "@cognia/agent-config-types"
import { loggers } from "@cognia/logging"

import { useSingleExport } from "@/hooks/data/use-single-export"
import { jumpToSessionMessage } from "@/lib/chat/cross-session-jump"
import { getSession } from "@/lib/db/sessions"
import { notifyExportOutcome } from "@/lib/files/export-feedback"
import { revealSideChat } from "@/lib/slash-commands/actions/side-chat"
import { focusSession, isOnChatRoute, CHAT_ROUTE } from "@/lib/chat/focus-session"
import {
  getActiveWorkbench,
  getActiveWorkbenchPanels,
  revealActiveWorkbenchPanel,
} from "@/lib/context-workbench/active-context"
import { inboxConversationHref } from "@/lib/inbox/conversation-href"
import type { BuiltinCommandId } from "@/lib/global-search/providers/actions"
import { workspaceItemId } from "@/lib/global-search/providers/workspaces"
import {
  clearAllGlobalSearchRecents,
  recordRecentItem,
  removeRecentItem,
} from "@/lib/global-search/recents"
import type { GlobalSearchAction, GlobalSearchItem } from "@/lib/global-search/types"
import { piPackageInstallHref } from "@/lib/pi-packages/deep-link"
import { detectPlatform } from "@/lib/platform/detect"
import { getQuickAction, runQuickAction } from "@/lib/plugin/registries/quick-action-registry"
import { trackEvent } from "@/lib/telemetry/events/track-event"
import {
  beginRightPanelAttempt,
  classifyRightPanelCategory,
  classifyRightPanelSurface,
  resolveRightPanelLayout,
  type RightPanelAttemptEntry,
} from "@/lib/telemetry/right-panel-telemetry"
import { isTauri } from "@/lib/tauri"
import { getUpdateCheckOptions } from "@/lib/tauri/updater"
import { checkDesktopUpdateCandidate } from "@/lib/updates/desktop-check"
import { openRecorder } from "@/stores/skills/recorder-store"
import { useChatStore } from "@/stores/chat"
import { useProjectStore } from "@/stores/project/project-store"
import type { ClearConversationTarget } from "@/components/chat/dialogs/clear-conversation-trigger"
import { requestWorkspaceDialog } from "@/lib/workspace/workspace-dialog-request"
import { requestJoinInvite } from "@/lib/chat/join-invite-request"
import { isRailHidden } from "@/lib/shell/rail-hidden"
import { useUIStore } from "@/stores/ui"
import { requestComposerReference } from "@/lib/chat/composer-reference-request"
import { DEFAULT_SIDEBAR_SIDE, type SidebarSide } from "@cognia/plugin-contract/types/shell/sidebar"
import { petSettingsHref } from "@/lib/pet/settings-panes"

const log = loggers.ui

/** The palette commands that edit the rail layout for the page in front. */
type PageLayoutCommand = Extract<
  BuiltinCommandId,
  "pin-current-page" | "unpin-current-page" | "hide-current-page"
>

/** Shell-specific behaviour the dialog cannot decide on its own. */
export interface GlobalSearchHost {
  onOpenSettings: (tab?: string, focus?: string) => void
  /** Mobile opens its character picker; desktop creates a session directly. */
  onNewChat?: () => void
  /** Mobile closes its drawer after selecting; desktop just selects. */
  onSelectSession?: (id: string) => void
}

export interface UseGlobalSearchActionsOptions {
  host: GlobalSearchHost
  sessions: readonly ChatSession[]
  select: (id: string) => void
  create: (init?: {
    title?: string
    kind?: "direct" | "team"
    characterId?: string
  }) => Promise<{ id: string }>
  /** Called before the effect runs — the dialog closes itself here. */
  close: () => void
  /** Opens the shared clear-conversation confirmation dialog for the frozen target (C02). */
  onRequestClearConversation?: (target: ClearConversationTarget) => void
}

export function useGlobalSearchActions({
  host,
  sessions,
  select,
  create,
  close,
  onRequestClearConversation,
}: UseGlobalSearchActionsOptions) {
  const t = useTranslations("globalSearch")
  const tExport = useTranslations("export")
  const { run: runSingleExport } = useSingleExport()
  // Page labels are full keys: a module's live in its own namespace.
  const labelT = useTranslations()
  const router = useRouter()
  // Read at render, while the dialog is still open over the page it acts on.
  const pathname = usePathname()
  const { theme, setTheme } = useTheme()

  const openSession = useCallback(
    (sessionId: string, messageId?: string, parentSessionId?: string) => {
      const row = sessions.find((s) => s.id === sessionId)
      const parentId =
        parentSessionId ??
        (row?.kind === "resource-workbench" && row.surfaceBinding?.kind === "session"
          ? row.surfaceBinding.sessionId
          : undefined)
      const focusId = parentId ?? sessionId
      const target = sessions.find((s) => s.id === focusId)
      // The host owns focusing when it hands a way in (mobile also closes its
      // drawer); the workspace / guild are still followed first so its `select`
      // lands correctly. Refused, there is nothing to route or jump to.
      if (!focusSession(target, focusId, host.onSelectSession ?? select)) return
      // The palette opens over every route; the conversation only shows on
      // the chat pane's. Focusing it from `/conversations` or `/settings` used
      // to close the palette and leave the page where it was. The message
      // jump and the side-chat reveal below wait for the pane to hydrate, so
      // they land after the route change too.
      if (!isOnChatRoute(pathname)) router.push(CHAT_ROUTE)
      if (parentId) {
        void revealSideChat(parentId, sessionId, messageId)
          .then((landed) => {
            if (!landed) toast.error(t("jumpFailed"))
          })
          .catch(() => toast.error(t("jumpFailed")))
        return
      }
      if (!messageId) return
      void jumpToSessionMessage(sessionId, messageId, { align: "center" }).then((landed) => {
        if (!landed) toast.error(t("jumpFailed"))
      })
    },
    [sessions, host, select, t, pathname, router]
  )

  /*
    Pin / unpin / hide the page in front. The command carries no page id: the
    page is resolved from the route here, against the same catalog the rail
    draws (`getSidebarCatalog`), so a replayed recent acts on the page the
    user is on now. The layout writers are the plain exports of
    `use-sidebar-layout` because this runs after the dialog closed, with no
    component left to own the hook. All three modules are imported on demand
    to keep the settings store (Dexie, keyring) and the rail's icon set out of
    this hook's eager graph.
  */
  const runPageLayoutCommand = useCallback(
    async (id: PageLayoutCommand) => {
      const [{ getSidebarCatalog, navItemForPath }, { getRuntimeSnapshot }, layout] =
        await Promise.all([
          import("@/lib/shell/sidebar-nav"),
          import("@/lib/runtime/runtime-snapshot-store"),
          import("@/components/shell/use-sidebar-layout"),
        ])
      const catalog = getSidebarCatalog(detectPlatform(), getRuntimeSnapshot())
      const page = navItemForPath(pathname ?? "", catalog)
      if (!page) {
        toast.info(t("toasts.noNavigationPage"))
        return
      }
      const label = labelT(page.labelKey)
      // Literal keys on purpose, so the i18n audits can see every one in use.
      const [write, done]: [(pageId: string) => Promise<void>, string] =
        id === "pin-current-page"
          ? [layout.pinSidebarItem, t("toasts.pagePinned", { page: label })]
          : id === "unpin-current-page"
            ? [layout.unpinSidebarItem, t("toasts.pageUnpinned", { page: label })]
            : [layout.hideSidebarItem, t("toasts.pageHidden", { page: label })]
      try {
        await write(page.id)
        log.info("global-search navigation layout", { id, page: page.id })
        toast.success(done)
      } catch (err) {
        log.error("global-search navigation layout failed", err, { id, page: page.id })
        toast.error(
          t("toasts.navigationUpdateFailed", {
            message: err instanceof Error ? err.message : String(err),
          })
        )
      }
    },
    [pathname, t, labelT]
  )

  /*
    Show or hide the rail. Each command states its outcome, so the current
    state is checked first and only a real change goes through the one toggle
    the menu bar and shortcuts share; a replayed "Hide" never shows it again.
  */
  const setNavRailCollapsed = useCallback(async (collapsed: boolean) => {
    if (isRailHidden(useUIStore.getState()) === collapsed) return
    const { toggleGuildRailAction } = await import("@/lib/desktop/menu-actions")
    toggleGuildRailAction()
  }, [])

  /*
    Move the rail to `side`. Written on its own settings key, the way the
    customizer's `setSide` writes it, so it never touches the pinned layout.
  */
  const moveNavRail = useCallback(
    async (side: SidebarSide) => {
      const { useSettingsStore } = await import("@/stores/settings")
      const state = useSettingsStore.getState()
      if ((state.settings?.sidebarSide ?? DEFAULT_SIDEBAR_SIDE) === side) return
      try {
        await state.save({ sidebarSide: side })
        log.info("global-search navigation rail moved", { side })
      } catch (err) {
        log.error("global-search navigation rail move failed", err, { side })
        toast.error(
          t("toasts.navigationUpdateFailed", {
            message: err instanceof Error ? err.message : String(err),
          })
        )
      }
    },
    [t]
  )

  const runCommand = useCallback(
    async (id: BuiltinCommandId | string) => {
      log.info("global-search command", { id })
      switch (id as BuiltinCommandId) {
        case "new-chat": {
          if (host.onNewChat) return host.onNewChat()
          await create()
          if (!isOnChatRoute(pathname)) router.push(CHAT_ROUTE)
          return
        }
        case "join-invite":
          requestJoinInvite()
          return
        case "export-markdown": {
          // The same Markdown export the conversation's Export dialog writes.
          const { messages, activeSessionId } = useChatStore.getState()
          const session = activeSessionId ? await getSession(activeSessionId) : undefined
          if (!session || messages.length === 0) {
            toast.info(t("toasts.nothingToExport"))
            return
          }
          const outcome = await runSingleExport({ format: "markdown", session })
          notifyExportOutcome(outcome, { t: tExport, shareTitle: session.title })
          return
        }
        case "clear-conversation": {
          const sessionId = useChatStore.getState().activeSessionId
          if (!sessionId) return
          if (!onRequestClearConversation) {
            log.warn("global-search clear-conversation refused without confirmation handler", {
              sessionId,
            })
            return
          }
          const { captureClearConversationTarget } =
            await import("@/components/chat/dialogs/clear-conversation-trigger")
          onRequestClearConversation(captureClearConversationTarget(sessionId))
          return
        }
        case "toggle-theme": {
          const next = theme === "dark" ? "light" : "dark"
          setTheme(next)
          // Persist like every other theme switch does — a live-only flip is
          // reverted by the next settings write replaying the stored theme.
          // Dynamic import keeps the settings-store module graph (Dexie,
          // keyring) out of this hook's eager imports.
          const { useSettingsStore } = await import("@/stores/settings")
          void useSettingsStore.getState().save({ theme: next })
          return
        }
        case "toggle-sidebar":
          useUIStore.getState().toggleSidebar()
          return
        case "toggle-focus-mode": {
          const { toggleFocusModeAction } = await import("@/lib/desktop/menu-actions")
          toggleFocusModeAction(router)
          return
        }
        case "pin-current-page":
        case "unpin-current-page":
        case "hide-current-page":
          await runPageLayoutCommand(id as PageLayoutCommand)
          return
        case "customize-navigation":
          // The settings section that hosts the rail customizer (id kept as
          // `sidebar` for deep links, see `settings-nav-config.ts`).
          host.onOpenSettings("sidebar")
          return
        case "show-nav-rail":
          await setNavRailCollapsed(false)
          return
        case "hide-nav-rail":
          await setNavRailCollapsed(true)
          return
        case "move-nav-rail-left":
          await moveNavRail("left")
          return
        case "move-nav-rail-right":
          await moveNavRail("right")
          return
        /*
          All four go through the always-mounted `WorkspaceDialogHost`, which
          owns `useWorkspacePickerDialogs`. The palette closes before running an
          action, so it cannot mount what an action opens, and the host is the
          one place that decides native chooser vs host-filesystem picker. This
          used to call `openFolderAsWorkspace` directly and refuse anything that
          was not Tauri, which is why a paired phone was told "desktop only" by
          the palette and offered the picker by the switcher.
        */
        case "open-folder":
          requestWorkspaceDialog("openFolder")
          return
        case "new-workspace":
          requestWorkspaceDialog("newWorkspace")
          return
        case "adopt-workspaces":
          requestWorkspaceDialog("adopt")
          return
        case "manage-workspace-roots":
          requestWorkspaceDialog("manage")
          return
        case "open-recorder":
          openRecorder("palette")
          return
        case "open-browser":
          router.push("/browser")
          return
        case "toggle-desktop-pet": {
          // The one summon path the hotkey and the tray also run: saved
          // overlay geometry, and a summon switches the pet on (ADR-0273).
          // Dynamic import keeps the pet/Tauri graph out of this hook's eager
          // imports.
          try {
            const { toggleDesktopPetWindow } = await import("@/lib/pet/commands")
            await toggleDesktopPetWindow()
          } catch (err) {
            log.error("global-search toggle-desktop-pet failed", err)
            toast.error(
              t("toasts.petToggleFailed", {
                message: err instanceof Error ? err.message : String(err),
              })
            )
          }
          return
        }
        case "open-pet-settings":
          // A route push rather than the pet's settings request: that listener
          // lives in the main window's shell, and Settings → Pet is worth
          // opening from anywhere (to switch the pet on, or to reach a paired
          // desktop's pet). On a phone it is the Me sub-page (ADR-0273 §13).
          router.push(petSettingsHref(undefined, { phone: detectPlatform() === "mobile" }))
          return
        case "check-updates": {
          if (!isTauri()) {
            toast.info(t("toasts.updatesDesktopOnly"))
            return
          }
          try {
            const update = await checkDesktopUpdateCandidate({
              ...getUpdateCheckOptions(),
              manual: true,
            })
            if (!update) {
              toast.success(t("toasts.upToDate"))
              return
            }
            toast.success(t("toasts.updateAvailable", { version: update.version }))
            host.onOpenSettings("about")
          } catch (err) {
            log.error("global-search update-check failed", err)
            toast.error(
              t("toasts.updateFailed", {
                message: err instanceof Error ? err.message : String(err),
              })
            )
          }
          return
        }
        case "open-settings":
          host.onOpenSettings("general")
          return
        case "manage-api-key":
          host.onOpenSettings("api-key")
          return
        case "manage-agents":
          // Agents are managed on their own console (ADR-0220), not in Settings.
          router.push(AGENTS_ROUTE)
          return
        case "manage-skills":
          host.onOpenSettings("skills")
          return
        case "manage-teams":
          host.onOpenSettings("teams")
          return
        case "manage-mcp":
          host.onOpenSettings("mcp")
          return
        case "clear-recent-searches":
          clearAllGlobalSearchRecents()
          toast.success(t("toasts.recentsCleared"))
          return
        default:
          log.warn("global-search unknown command", { id })
      }
    },
    [
      host,
      create,
      pathname,
      router,
      t,
      tExport,
      runSingleExport,
      theme,
      setTheme,
      runPageLayoutCommand,
      setNavRailCollapsed,
      moveNavRail,
      onRequestClearConversation,
    ]
  )

  const runAction = useCallback(
    async (action: GlobalSearchAction, entry: RightPanelAttemptEntry = "command-palette") => {
      switch (action.type) {
        case "open-session":
          openSession(action.sessionId, action.messageId, action.parentSessionId)
          return
        case "open-inbox-conversation":
          router.push(inboxConversationHref(action.conversationKey, action.messageId))
          return
        case "navigate":
          router.push(action.href)
          return
        case "open-settings":
          host.onOpenSettings(action.tab, action.focus)
          return
        case "command":
          await runCommand(action.id)
          return
        case "reveal-panel": {
          const activeWorkbench =
            typeof getActiveWorkbench === "function" ? getActiveWorkbench() : null
          const matchedPanel =
            typeof getActiveWorkbenchPanels === "function"
              ? getActiveWorkbenchPanels().find((candidate) => candidate.id === action.panelId)
              : undefined
          const attempt = beginRightPanelAttempt({
            surface: classifyRightPanelSurface(activeWorkbench?.resource.kind),
            entry,
            panelCategory: classifyRightPanelCategory(action.panelId, {
              isPlugin: Boolean(matchedPanel?.pluginId),
            }),
            layout: resolveRightPanelLayout(activeWorkbench?.layout.mode),
          })
          const revealed = revealActiveWorkbenchPanel(action.panelId)
          if (!revealed) {
            void attempt.settle("blocked", { reasonCode: "other" })
          } else if (matchedPanel?.unavailable) {
            void attempt.settle("blocked", { reasonCode: matchedPanel.unavailable.reason })
          } else {
            void attempt.settle("ready")
          }
          return
        }
        case "quick-action":
          await runQuickAction(action.entry).catch((err) => {
            log.warn("global-search quick action failed", {
              id: action.entry.fullId,
              error: String(err),
            })
          })
          return
        case "switch-workspace": {
          // The hydrated list decides: a recent can outlive its workspace, and
          // activating a removed id would attribute new work to nothing (W04).
          await useProjectStore.getState().load()
          const store = useProjectStore.getState()
          const target = store.projects.find((project) => project.id === action.projectId)
          if (!target) {
            removeRecentItem(workspaceItemId(action.projectId))
            toast.error(t("recents.unavailable"))
          } else if (target.isArchived) {
            requestWorkspaceDialog("manage", { workspaceId: action.projectId })
          } else {
            store.setActiveProject(action.projectId)
          }
          return
        }
        case "switch-guild": {
          const ui = useUIStore.getState()
          if (action.kind === "team" && action.teamId) {
            ui.setSelectedGuild({ kind: "team", teamId: action.teamId })
          } else {
            ui.setSelectedGuild({ kind: action.kind === "team" ? "dm" : action.kind })
          }
          // Team and DM/Canvas views live on the home route (`/`), so selecting
          // a guild from Settings or another page must navigate home (C04).
          if (!isOnChatRoute(pathname)) router.push(CHAT_ROUTE)
          return
        }
        case "new-chat-with-character": {
          const session = await create({
            title: t("titles.chatWith", { name: action.characterName }),
            kind: "direct",
            characterId: action.characterId,
          })
          select(session.id)
          useUIStore.getState().setSelectedGuild({ kind: "dm" })
          // Like opening one: the new conversation lives in the chat pane.
          if (!isOnChatRoute(pathname)) router.push(CHAT_ROUTE)
          return
        }
        case "install":
          // Route to the owning surface with the spec pre-selected; it opens
          // its own pre-install gate. The palette never installs directly —
          // skipping that gate would skip the overlap and budget warnings,
          // which for Pi packages are the only warnings there are.
          router.push(piPackageInstallHref(action.spec))
          return
        case "reference-in-composer": {
          // Handed to the composer through a window event rather than staged
          // here: staging is per entity kind and lives in the mention
          // registry, and the palette must not grow a second copy of it. See
          // `lib/chat/composer-reference-request.ts`.
          //
          // The draft it is for is the one focused NOW, when the user
          // confirmed — read before the label below is resolved and before the
          // composer reads the record, either of which the user can outrun by
          // switching conversations.
          const target = useChatStore.getState().activeSessionId
          let candidate = action.candidate
          if (
            candidate.referenceTitle === undefined &&
            (candidate.entityKind === "session" || candidate.entityKind === "message")
          ) {
            const { parseMessageRefId } = await import("@/lib/chat/mentions/message-reference")
            const sourceSessionId =
              candidate.entityKind === "session"
                ? candidate.id
                : parseMessageRefId(candidate.id)?.sessionId
            const { preparePersonalDerivedHistory } =
              await import("@/lib/execution/personal-visibility")
            // Palette labels are owner UI text, just like the aside picker.
            // Filter their provenance independently of the bounded body snapshot.
            const title = await preparePersonalDerivedHistory(
              undefined,
              [{ id: candidate.id, text: candidate.title }],
              {
                sessionId: sourceSessionId,
                legacyOwnerArtifact: true,
              }
            )
            candidate = { ...candidate, referenceTitle: title.messages[0].text }
          }
          requestComposerReference(candidate, target)
          return
        }
        case "callback":
          await action.run()
          return
      }
    },
    [openSession, router, host, runCommand, create, select, t, pathname]
  )

  /** Select an item from the list: close, remember, run. */
  const runItem = useCallback(
    (item: GlobalSearchItem) => {
      log.info("global-search select", { id: item.id, kind: item.kind })
      // Result *kinds*, never the row's label or the query behind it.
      void trackEvent("app.search.activated", {
        kind: item.kind,
        actionType: item.action.type,
      })
      close()
      recordRecentItem(item)
      void runAction(item.action, "command-palette").catch((err) => {
        log.error("global-search action failed", err, { id: item.id })
        toast.error(err instanceof Error ? err.message : String(err))
      })
    },
    [close, runAction]
  )

  /** Re-run a stored recent item (its action was serialised). */
  const runStoredAction = useCallback(
    (action: { type: string } & Record<string, unknown>) => {
      close()
      if (action.type === "quick-action-ref") {
        const entry = getQuickAction(String(action.fullId))
        if (!entry) {
          toast.error(t("recents.unavailable"))
          return
        }
        void trackEvent("app.search.activated", {
          kind: "recent",
          actionType: "quick-action",
        })
        void runAction({ type: "quick-action", entry }, "command-recent")
        return
      }
      void trackEvent("app.search.activated", {
        kind: "recent",
        actionType: String(action.type),
      })
      void runAction(action as unknown as GlobalSearchAction, "command-recent").catch((err) => {
        log.error("global-search recent action failed", err)
        toast.error(err instanceof Error ? err.message : String(err))
      })
    },
    [close, runAction, t]
  )

  return { runItem, runAction, runCommand, runStoredAction }
}
