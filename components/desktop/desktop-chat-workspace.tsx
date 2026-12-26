"use client"

/**
 * Desktop Chat Workspace — the home-route content. Renders the Discord-style
 * channel/chat/member panes for DM and team guilds, swaps to the Canvas
 * editor for the canvas guild, and owns chat-domain modals (character
 * picker, onboarding, tool approval).
 *
 *   ┌ ChannelList │ ChatPane │ ContextWorkbench ┐  (DM / team guilds)
 *   └──────────────────────────────────────────┘
 *
 * A team session's roster is not a column of its own any more: it is the
 * workbench's `team-members` panel (`chat-dock-panels.tsx`).
 *   ┌────────────── CanvasShell ─────────┐    (canvas guild)
 *   └────────────────────────────────────┘
 *
 * The global chrome (TitleBar, GuildRail, StatusBar, CommandPalette) is
 * provided by `DesktopAppShell` in the root layout — this component just
 * fills the shell's content slot.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import dynamic from "next/dynamic"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { ChatPaneGroup } from "@/components/chat/chat-pane-group"
import { Button } from "@/components/ui/button"
import { ContextBar } from "@/components/chat/composer/context-bar"
import { useNewChatExecution } from "@/hooks/chat/use-new-chat-execution"
import { useDraftCheckout, type DraftCheckoutAsk } from "@/hooks/chat/use-draft-checkout"
import { usePickWelcomeCharacter } from "@/hooks/chat/use-pick-welcome-character"
import { WelcomeCharacterControl } from "@/components/chat/composer/welcome-character-control"
import { useChoiceDialog } from "@/components/shared/confirm-dialog"
import type { NewChatExecutionSelection } from "@/components/chat/new-chat-execution-picker"
import { ChannelList } from "@/components/desktop/channel-list"
import { ArtifactWorkspaceDock } from "@/components/artifacts/artifact-workspace-dock"
import { TitleBarProjectionScope } from "@/components/shell/title-bar-outlets"
import { WorkspaceTrustGate } from "@/components/chat/workspace-trust-gate"
import type { ComposerHandle } from "@/components/chat/composer"
import type { ComposerTurnMetadata } from "@/lib/chat/turn-metadata"
import { turnMetadataSendOptions } from "@/lib/chat/turn-metadata"
import type { AttachmentManifestEntry } from "@/lib/chat/attachments/dispatch"
import type { Character, ChatSession, SendContent } from "@cognia/agent-config-types"
import { onComposerMentionRequest } from "@/lib/chat/composer-mention-request"
import { useAgentChat, useSessions, useTeamChat } from "@/hooks/chat"
import { useChatStore } from "@/stores/chat"
import { useImNotifyStore } from "@/stores/chat/im-notify-store"
import { readNewChatDraft } from "@/stores/chat/new-chat-draft-store"
import { newChatDraftSeedOf, type NewChatDraftSeed } from "@/lib/chat/new-chat-draft"
import { ImNotifyControl } from "@/components/chat/composer/im-notify-control"
import type { ComposerMoreItem } from "@/components/chat/composer/bottom-toolbar"
import type { ChatTemplateRun } from "@/lib/chat/template/run"
import { useSettingsStore } from "@/stores/settings"
import { DEFAULT_SIDEBAR_SIDE } from "@cognia/plugin-contract/types/shell/sidebar"
import { useUIStore } from "@/stores/ui"
import { openSessionForReading } from "@/lib/chat/unread-marker"
import { branchWholeConversation } from "@/lib/chat/branch-whole-conversation"
import { useSessionRunStatusMap } from "@/hooks/chat/use-session-run-status-map"
import { usePetConversationRows } from "@/hooks/chat/use-pet-conversation-rows"
import { useGuildSessionReconcile } from "@/hooks/shell/use-guild-session-reconcile"
import { WelcomeModelNoticeSource } from "@/components/onboarding/welcome-model-notice-source"
import { useWelcomeGlanceSlots } from "@/components/glance/welcome-glance"
import { followSessionWorkspace } from "@/lib/chat/focus-session"
import { guildFromSession } from "@/lib/chat/session-guild"
import { resolveConversationGroupBy } from "@/lib/chat/conversation-grouping"
import {
  needsCrossWorkspaceSessions,
  resolveConversationSearchOptions,
} from "@/lib/chat/conversation-search-scope"
import { useProjectStore } from "@/stores/project/project-store"
import { SETTINGS_ROUTE, settingsHref } from "@/lib/settings/deep-link"
import type { SettingsSectionId } from "@/components/settings/settings-nav-config"
import { loggers } from "@cognia/logging"
import {
  runtimeAvailabilityMessageKey,
  useChatRuntimeGate,
} from "@/hooks/chat/use-chat-runtime-gate"

const log = loggers.shell

// Canvas and character-picker graphs (~2,750 + 340 files) are never visible on
// default chat startup; load them on demand when entered/opened.
const CanvasShell = dynamic(
  () => import("@/components/canvas/canvas-shell").then((m) => m.CanvasShell),
  { ssr: false }
)
const CharacterPicker = dynamic(
  () => import("@/components/chat/character-picker").then((m) => m.CharacterPicker),
  { ssr: false }
)

export function DesktopChatWorkspace() {
  const router = useRouter()
  const runtimeT = useTranslations("desktop.chatRuntime")
  const tChat = useTranslations("chat")
  // Held in a ref: `useTranslations` returns a fresh function each render, and
  // `handleSwitchToSession` must not change identity on every render because
  // of it.
  const workspaceT = useTranslations("workspace.switcher")
  const workspaceTRef = useRef(workspaceT)
  useEffect(() => {
    workspaceTRef.current = workspaceT
  }, [workspaceT])
  // Whether the composer can send, and the notice + recovery route when it
  // cannot — the same gate the phone shell uses, so the two cannot drift.
  const {
    availability: chatAvailability,
    composerDisabled,
    recovery: runtimeRecovery,
    connecting: runtimeConnecting,
  } = useChatRuntimeGate()
  // Two independent reasons to load every workspace's conversations: grouping
  // BY workspace, and a search told to reach them. Binding the second to the
  // first is what used to make "can I find this chat?" depend on how the list
  // happened to be grouped. The stored preference is what every list draws
  // with (ADR-0270 §3), so it is the grouping read here.
  const sidebarSettings = useSettingsStore((s) => s.settings?.conversationSidebar)
  const sidebarGroupBy = resolveConversationGroupBy(sidebarSettings)
  const sidebarSearch = resolveConversationSearchOptions(sidebarSettings)
  const {
    sessions,
    paneSessions,
    paneSessionsPending,
    isLoadingSessions,
    retrySessionList,
    activeSessionId,
    activeSession,
    activeSessionState,
    select,
    create,
    remove,
    rename,
    bulkRemove,
    bulkSetPinned,
    archive,
    unarchive,
    bulkArchive,
    bulkUnarchive,
    folders,
    createFolder,
    renameFolder,
    deleteFolder,
    reorderFolders,
    assignToFolder,
    bulkAssignToFolder,
    reorderSessions,
  } = useSessions({
    listOnly: true,
    crossWorkspace: needsCrossWorkspaceSessions(sidebarGroupBy, sidebarSearch),
  })
  const directChat = useAgentChat()
  const teamChat = useTeamChat()

  const errorMessage = useChatStore((s) => s.errorMessage)

  const loadSettings = useSettingsStore((s) => s.load)
  // Which edge the conversation sidebar takes. The nav rail already follows
  // this preference (`desktop-app-shell.tsx`); the sidebar sits beside it, so
  // both chat columns stay on the chosen side instead of the navigation
  // jumping to the other one whenever the user lands on `/`.
  const sidebarSide = useSettingsStore((s) => s.settings?.sidebarSide ?? DEFAULT_SIDEBAR_SIDE)
  const selectedGuild = useUIStore((s) => s.selectedGuild)
  const setSelectedGuild = useUIStore((s) => s.setSelectedGuild)
  const requestChatHome = useUIStore((s) => s.requestChatHome)
  const activeProject = useProjectStore((s) =>
    s.projects.find((project) => project.id === s.activeProjectId)
  )
  const pendingSettingsRequest = useUIStore((s) => s.pendingSettingsRequest)
  const clearPendingSettings = useUIStore((s) => s.clearPendingSettings)

  const [lastErrorShown, setLastErrorShown] = useState<string | null>(null)
  const [characterPickerOpen, setCharacterPickerOpen] = useState(false)
  // Shared with the mobile shell so both offer the same choice with the same
  // per-workspace defaulting rules.
  const { value: newChatExecution, setValue: setNewChatExecution } = useNewChatExecution()
  const composerRef = useRef<ComposerHandle | null>(null)

  const [mounted, setMounted] = useState(false)
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setMounted(true)
  }, [])

  useEffect(() => {
    void loadSettings()
  }, [loadSettings])

  // IM panes own read capture on every host, including embedded surfaces.
  const shellReadSessionId =
    activeSession && !activeSession.platformBinding ? activeSession.id : null
  useEffect(() => {
    if (!shellReadSessionId) return
    void openSessionForReading(shellReadSessionId).catch((err) => {
      log.warn("markSessionRead failed", {
        sessionId: shellReadSessionId,
        error: err instanceof Error ? err.message : String(err),
      })
    })
  }, [shellReadSessionId])

  // Keep the open conversation in lockstep with the selected chat scope —
  // the rule the phone shell follows too; a cold start lands on the welcome.
  useGuildSessionReconcile({
    enabled: mounted,
    sessions,
    activeSession,
    activeSessionState,
    select,
  })

  // The chat pane renders the active session's failure as an inline card with
  // its actions, so a toast on top only announced it twice (surface-router
  // rule 1). The Canvas guild unmounts that pane — only there is a toast the
  // one place the failure can show up.
  const chatPaneHidden = selectedGuild.kind === "canvas"
  useEffect(() => {
    if (errorMessage && errorMessage !== lastErrorShown) {
      log.warn("chat error surfaced", { message: errorMessage })
      if (chatPaneHidden) toast.error(errorMessage)
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setLastErrorShown(errorMessage)
    } else if (!errorMessage) {
      setLastErrorShown(null)
    }
  }, [errorMessage, lastErrorShown, chatPaneHidden])

  const openSettings = useCallback(
    (tab?: string, params?: Readonly<Record<string, string>>) => {
      log.info("open settings", { tab: tab ?? "general" })
      router.push(tab ? settingsHref(tab as SettingsSectionId, { params }) : SETTINGS_ROUTE)
    },
    [router]
  )

  useEffect(() => {
    if (!pendingSettingsRequest) return
    log.info("open settings via deep-link", { tab: pendingSettingsRequest.tab })

    openSettings(pendingSettingsRequest.tab)
    clearPendingSettings()
  }, [pendingSettingsRequest, openSettings, clearPendingSettings])

  // The sidebar's New conversation always starts a direct one, whichever
  // scope was selected (ADR-0270 §5): it lands on the direct welcome, and the
  // first send creates the conversation. Nothing creates a session up front —
  // an empty session row would just sit in the list.
  const handleNewDirect = useCallback(() => {
    log.info("new-direct → welcome")
    requestChatHome({ kind: "dm" })
  }, [requestChatHome])

  // The branch the draft picked is applied when a conversation is about to be
  // created, never on the click (ADR-0270 §7). A busy checkout asks first.
  const { choose: chooseCheckout, dialog: checkoutDialog } = useChoiceDialog()
  const prepareDraftCheckout = useDraftCheckout(newChatExecution)
  const askBusyCheckout = useCallback<DraftCheckoutAsk>(
    async ({ branch, current, peers }) => {
      const choice = await chooseCheckout({
        title: tChat("empty.contextBar.checkoutBusy.title", { branch }),
        description: tChat("empty.contextBar.checkoutBusy.description", { count: peers }),
        fieldLabel: tChat("empty.contextBar.checkoutBusy.field"),
        defaultValue: "worktree",
        testid: "checkout-busy-dialog",
        options: [
          {
            value: "worktree",
            label: tChat("empty.contextBar.checkoutBusy.worktree", { branch }),
            description: tChat("empty.contextBar.checkoutBusy.worktreeHint"),
          },
          {
            value: "switch",
            label: tChat("empty.contextBar.checkoutBusy.switch"),
            description:
              current === null
                ? tChat("empty.contextBar.checkoutBusy.switchHintDetached", { branch })
                : tChat("empty.contextBar.checkoutBusy.switchHint", { branch, current }),
          },
        ],
      })
      return choice === "worktree" || choice === "switch" ? choice : null
    },
    [chooseCheckout, tChat]
  )
  // Where the next conversation runs, with the draft's branch applied; null
  // when the person cancelled or the checkout could not switch (the send is
  // refused and the draft kept). An applied pick leaves the draft, so a later
  // conversation does not switch the checkout back. Reads the draft through a
  // ref so the creators keep one identity: the draft changes on every pick.
  const draftRef = useRef({
    newChatExecution,
    setNewChatExecution,
    prepareDraftCheckout,
    askBusyCheckout,
    tChat,
  })
  useEffect(() => {
    draftRef.current = {
      newChatExecution,
      setNewChatExecution,
      prepareDraftCheckout,
      askBusyCheckout,
      tChat,
    }
  }, [newChatExecution, setNewChatExecution, prepareDraftCheckout, askBusyCheckout, tChat])
  const resolveNewChatExecution = useCallback(async (): Promise<Omit<
    NewChatExecutionSelection,
    "checkoutBranch"
  > | null> => {
    const {
      newChatExecution: draft,
      setNewChatExecution: setDraft,
      prepareDraftCheckout: prepare,
      askBusyCheckout: ask,
      tChat: t,
    } = draftRef.current
    const outcome = await prepare(draft, ask)
    if (!outcome.ok) {
      if (outcome.reason === "failed")
        toast.error(t("empty.contextBar.checkoutFailed", { branch: outcome.branch }), {
          description: outcome.message,
        })
      return null
    }
    if (draft.checkoutBranch !== undefined) {
      const { checkoutBranch: _applied, ...rest } = draft
      setDraft(rest)
    }
    return outcome.execution
  }, [])

  // Creates the group chat's conversation for its welcome's first send. The
  // group chat's "+" never creates one: it opens that welcome.
  const createTeamConversation = useCallback(
    async (teamId: string, draft?: NewChatDraftSeed) => {
      log.info("new-team-conversation", { teamId })
      const execution = await resolveNewChatExecution()
      if (!execution) return null
      // No title: the row is stamped with the machine placeholder, which the
      // lists print in the reader's language and the first message replaces.
      const s = await create({
        kind: "team",
        teamId,
        executionLocation: execution.location,
        executionBase: execution.base,
        environmentId: execution.environmentId,
        rootId: execution.rootId,
        worktreeName: execution.worktreeName,
        draft,
      })
      useImNotifyStore.getState().armSession(s.id)
      select(s.id)
      return s
    },
    [create, resolveNewChatExecution, select]
  )

  // Read through a ref so `handleSwitchToSession` keeps one identity: it is the
  // sidebar's `onSelect`, which reaches every memoized row, and depending on
  // `sessions` gave all of them a new handler on every session write (several
  // a second while a reply streams). Updated in an effect — React flushes it
  // before dispatching the next click, so a click always sees the list it hit.
  //
  // The sidebar's rows carry the desktop pet's conversation from whichever
  // workspace it lives in (ADR-0273 §2): it leads every workspace's list, and
  // opening it from another one follows it there like any foreign row.
  const { sessions: sidebarSessions, petConversationId } = usePetConversationRows(sessions)
  const sessionsRef = useRef(sidebarSessions)
  useEffect(() => {
    sessionsRef.current = sidebarSessions
  }, [sidebarSessions])

  // `false` when the conversation's workspace cannot be opened: nothing was
  // selected, so the caller has nothing to land on either.
  const handleSwitchToSession = useCallback(
    (id: string, session?: ChatSession): boolean => {
      log.info("switch-to-session", { sessionId: id })
      const target = session ?? sessionsRef.current.find((s) => s.id === id)
      // Follow the conversation into its workspace *before* focusing it. Under
      // `groupBy: "workspace"` the list spans every workspace, and everything
      // downstream of the chat pane — artifacts, terminals, the workspace panel,
      // memories — resolves against `activeProjectId`. Selecting without this
      // leaves all of them pointed at the workspace the user just left, and the
      // conversation itself reads as `absent` (see `use-sessions.ts`).
      if (target?.projectId) {
        const { activeProjectId, projects } = useProjectStore.getState()
        if (target.projectId !== activeProjectId) {
          log.info("switch-to-session crosses workspace", {
            sessionId: id,
            projectId: target.projectId,
          })
          // Announce it. Following is right, but doing it silently re-points the
          // editor, terminal, source control and workspace panel at another
          // project with nothing on screen saying so — the user reads it as the
          // app losing their place. The undo restores both halves, since
          // reverting only the workspace would strand the conversation reading
          // as `absent`.
          const previousProjectId = activeProjectId
          const previousSessionId = useChatStore.getState().activeSessionId
          const name = projects.find((p) => p.id === target.projectId)?.name ?? ""
          if (!followSessionWorkspace(target)) return false
          toast.info(workspaceTRef.current("followedSession", { name }), {
            action: {
              label: workspaceTRef.current("undoFollow"),
              onClick: () => {
                if (previousProjectId) {
                  useProjectStore.getState().setActiveProject(previousProjectId)
                }
                if (previousSessionId) select(previousSessionId)
              },
            },
          })
        }
      }
      select(id)
      if (target) setSelectedGuild(guildFromSession(target))
      return true
    },
    [select, setSelectedGuild]
  )

  const isCanvasGuild = selectedGuild.kind === "canvas"

  // Kind lookup for the per-pane dispatchers below: a team session routes to
  // useTeamChat, everything else to useAgentChat. Both hooks are session-
  // parameterized, so team and direct panes share one ChatPaneGroup.
  const isTeamSessionId = useCallback(
    (sid: string) => {
      // Prefer the resolved active row: a conversation created moments ago is
      // not in the list yet, and misreading it as a direct chat would route its
      // send / close through the wrong hook.
      const s =
        (activeSession?.id === sid ? activeSession : null) ?? sessions.find((x) => x.id === sid)
      return s?.kind === "team" && Boolean(s.teamId)
    },
    [sessions, activeSession]
  )

  // Workspace Trust: bump a nonce on each send so the trust gate can lazily
  // prompt (once per session) when the active workspace is restricted. The
  // gate applies to team sessions too — a member's cwd resolves through the
  // same session.workingDir → workspace root chain as direct chat.
  const [trustPromptNonce, setTrustPromptNonce] = useState(0)

  // Per-session handlers for the concurrent chat panes. Each binds to an
  // explicit session id so a background pane sends / stops / regenerates
  // against itself. Trust-prompting wraps the send for the targeted pane.
  const paneSend = useCallback(
    (
      content: SendContent,
      sid: string,
      manifest?: readonly AttachmentManifestEntry[],
      templateRun?: ChatTemplateRun | null,
      turnMetadata?: ComposerTurnMetadata
    ) => {
      setTrustPromptNonce((n) => n + 1)
      return isTeamSessionId(sid)
        ? teamChat.send(content, {
            templateRun: templateRun ?? undefined,
            sessionId: sid,
            attachmentManifest: manifest,
            ...turnMetadataSendOptions(turnMetadata),
          })
        : directChat.send(content, undefined, {
            sessionId: sid,
            attachmentManifest: manifest,
            templateRun,
            ...turnMetadataSendOptions(turnMetadata),
          })
    },
    [directChat, teamChat, isTeamSessionId]
  )
  const paneStop = useCallback(
    (sid: string) => (isTeamSessionId(sid) ? teamChat.stop(sid) : directChat.stop(sid)),
    [directChat, teamChat, isTeamSessionId]
  )
  const paneSteer = useCallback(
    (sid: string) =>
      isTeamSessionId(sid) ? teamChat.interruptAndSteer(sid) : directChat.interruptAndSteer(sid),
    [directChat, teamChat, isTeamSessionId]
  )
  const paneFlush = useCallback(
    (sid: string) => (isTeamSessionId(sid) ? teamChat.flushSteer(sid) : directChat.flushSteer(sid)),
    [directChat, teamChat, isTeamSessionId]
  )
  const paneRegenerate = useCallback(
    (sid: string, options?: import("@/hooks/chat/agent-chat-edit-regenerate").RegenerateOptions) =>
      isTeamSessionId(sid)
        ? teamChat.regenerate(sid)
        : directChat.regenerate(sid, undefined, options),
    [directChat, teamChat, isTeamSessionId]
  )
  // Only a direct turn is accepted as a durable chat submission, so only a
  // direct conversation can hold a parked one to continue.
  const paneResumeInterrupted = useCallback(
    (sid: string) => (isTeamSessionId(sid) ? undefined : directChat.resumeInterrupted(sid)),
    [directChat, isTeamSessionId]
  )
  const paneEditResend = useCallback(
    (messageId: string, content: SendContent, sid: string) =>
      isTeamSessionId(sid)
        ? teamChat.editAndResend(messageId, content, sid)
        : directChat.editAndResend(messageId, content, sid),
    [directChat, teamChat, isTeamSessionId]
  )
  // After a plan is approved in the plan-approval dock, switch the session's
  // permission mode and resume the turn. The store mode is set FIRST (so the
  // composer's persist effect can't clobber the row back to `plan`), the row is
  // then written authoritatively and AWAITED before `send` — `send` resolves the
  // mode from the session row, not the store, so a stale row would run the resume
  // turn in `plan` mode. `skipUserAppend` injects the turn with no user bubble.

  const handleChannelNewDirect = useCallback(() => {
    void handleNewDirect()
  }, [handleNewDirect])

  // A group chat's "+" opens its welcome (ADR-0270 §5): the scope chip says
  // where the conversation starts, and the first send creates it.
  const handleChannelNewTeam = useCallback(
    (teamId: string) => {
      log.info("new-team-conversation → welcome", { teamId })
      requestChatHome({ kind: "team", teamId })
    },
    [requestChatHome]
  )

  // The sidebar's writers are plain writes that resolve or reject: the list's
  // action boundary (`channel-list/use-channel-list-actions.ts`) owns the
  // handoff-lock gate, the failure toasts and the confirmations, so a single
  // row and a bulk selection word their outcome the same way. Returned, never
  // `void`ed, so a failure reaches that boundary instead of vanishing.
  const handleChannelDelete = useCallback((id: string) => remove(id), [remove])

  const handleChannelRename = useCallback(
    (id: string, title: string) => rename(id, title),
    [rename]
  )

  // Returned so the sidebar can drop its optimistic projection of the new
  // order if the write fails. Through `useSessions` so a paired client hands
  // the order to its Host.
  const handleReorderSessions = useCallback(
    (ids: string[], sectionKey: string) => reorderSessions(ids, sectionKey),
    [reorderSessions]
  )

  const handleChannelTogglePinned = useCallback(
    (id: string, pinned: boolean) => bulkSetPinned([id], pinned),
    [bulkSetPinned]
  )

  const handleChannelBulkDelete = useCallback(
    (ids: string[]) => {
      log.info("channel bulk-delete", { count: ids.length })
      return bulkRemove(ids)
    },
    [bulkRemove]
  )

  const handleChannelBulkSetPinned = useCallback(
    (ids: string[], pinned: boolean) => {
      log.info("channel bulk-set-pinned", { count: ids.length, pinned })
      return bulkSetPinned(ids, pinned)
    },
    [bulkSetPinned]
  )

  const handleChannelBulkArchive = useCallback(
    (ids: string[]) => {
      log.info("channel bulk-archive", { count: ids.length })
      return bulkArchive(ids)
    },
    [bulkArchive]
  )

  const handleChannelBulkUnarchive = useCallback(
    (ids: string[]) => {
      log.info("channel bulk-unarchive", { count: ids.length })
      return bulkUnarchive(ids)
    },
    [bulkUnarchive]
  )

  const handleChannelBulkAssignToFolder = useCallback(
    (ids: string[], folderId: string | null) => {
      log.info("channel bulk-assign-folder", { count: ids.length, filed: folderId !== null })
      return bulkAssignToFolder(ids, folderId)
    },
    [bulkAssignToFolder]
  )

  // The row menus' "Branch conversation": the whole visible thread into a new,
  // linked conversation — the same helper the session settings sheet uses.
  const handleChannelBranch = useCallback((id: string) => {
    log.info("channel branch conversation")
    return branchWholeConversation(id)
  }, [])

  // Live turn state for the sidebar rows and its `running` filter.
  const runStatusById = useSessionRunStatusMap()

  // Starter cards / follow-up chips. On the welcome page there is no session
  // yet, so this has to start one before sending: `send` drops the prompt when
  // no session is selected, which made the cards read as dead buttons. The new
  // session is addressed explicitly — the store pointer has not propagated to
  // this closure yet.
  //
  // Also serves the welcome screen's hero composer, which is why it carries a
  // manifest: a first message typed there can already have attachments staged,
  // and they must survive the session being created underneath them.
  const handleFirstTurn = useCallback(
    async (
      content: SendContent,
      manifest?: readonly AttachmentManifestEntry[],
      templateRun?: ChatTemplateRun | null,
      turnMetadata?: ComposerTurnMetadata
    ) => {
      const active = useChatStore.getState().activeSessionId
      if (active) {
        if (isTeamSessionId(active)) {
          return teamChat.send(content, {
            templateRun: templateRun ?? undefined,
            sessionId: active,
            attachmentManifest: manifest,
            ...turnMetadataSendOptions(turnMetadata),
          })
        } else {
          return directChat.send(content, undefined, {
            sessionId: active,
            attachmentManifest: manifest,
            templateRun,
            ...turnMetadataSendOptions(turnMetadata),
          })
        }
      }
      // Quick-start respects the selected guild, same as the welcome CTA. A
      // bare `create()` auto-applies the default preset, so a direct
      // quick-start needs no character pick.
      // What the welcome composer was set to for this conversation (ADR-0270
      // §7), read before creating it: focusing the new row ends the draft.
      const draft = newChatDraftSeedOf(readNewChatDraft(), useChatStore.getState())
      if (selectedGuild.kind === "team") {
        const s = await createTeamConversation(selectedGuild.teamId, draft)
        if (!s) return false
        return teamChat.send(content, {
          templateRun: templateRun ?? undefined,
          sessionId: s.id,
          attachmentManifest: manifest,
          ...turnMetadataSendOptions(turnMetadata),
        })
      } else {
        const execution = await resolveNewChatExecution()
        if (!execution) return false
        const s = await create({
          executionLocation: execution.location,
          executionBase: execution.base,
          environmentId: execution.environmentId,
          rootId: execution.rootId,
          worktreeName: execution.worktreeName,
          draft,
        })
        useImNotifyStore.getState().armSession(s.id)
        return directChat.send(content, undefined, {
          sessionId: s.id,
          attachmentManifest: manifest,
          templateRun,
          ...turnMetadataSendOptions(turnMetadata),
        })
      }
    },
    [
      directChat,
      teamChat,
      isTeamSessionId,
      create,
      selectedGuild,
      createTeamConversation,
      resolveNewChatExecution,
    ]
  )

  // The pane's "new conversation" action (composer /clear, welcome CTA) goes
  // home in the current scope: a DM guild lands on the direct-chat welcome,
  // a team guild on its own welcome whose first send creates that team's
  // conversation (`handleFirstTurn`).
  const handleCreate = useCallback(() => {
    requestChatHome()
  }, [requestChatHome])

  // The team-members panel lives in the workbench, outside this tree, so it
  // asks for a mention over the shared seam rather than through a callback
  // (`lib/chat/composer-mention-request.ts`).
  useEffect(() => onComposerMentionRequest((name) => composerRef.current?.insertMention(name)), [])

  // The welcome composer's own More rows (ADR-0270 §6): the character to start
  // as, and IM notify for the conversation it starts. Engine, model, effort
  // and permission stay on its row.
  const welcomeComposerMore = useMemo<readonly ComposerMoreItem[]>(
    () => [
      {
        id: "character",
        label: tChat("composer.toolbar.moreMenu.character"),
        control: <WelcomeCharacterControl onChoose={() => setCharacterPickerOpen(true)} />,
      },
      {
        id: "notify",
        label: tChat("composer.toolbar.moreMenu.notify"),
        activatesControl: false,
        control: <ImNotifyControl />,
      },
    ],
    [tChat]
  )

  // The rich welcome's Glance overview and the summary after the date
  // (ADR-0270 amendment A3). The overview registers itself while the welcome
  // draws it, so in minimal style, or in a conversation, nothing is built.
  const welcomeGlance = useWelcomeGlanceSlots()
  const welcomeExtras = useMemo(
    () => ({ overview: welcomeGlance.overview, summary: welcomeGlance.summary }),
    [welcomeGlance.overview, welcomeGlance.summary]
  )

  // A pick is the character the next conversation starts as (ADR-0270 §7):
  // it fills the welcome draft, and the first message creates the
  // conversation. From a conversation (the missing-character banner) it lands
  // on the direct-chat welcome first.
  const pickWelcomeCharacter = usePickWelcomeCharacter()
  const handleCharacterPick = useCallback(
    async (c: Character) => {
      log.info("character-picker pick", { characterId: c.id })
      await pickWelcomeCharacter(c)
    },
    [pickWelcomeCharacter]
  )

  // The conversation sidebar takes the same edge as the nav rail
  // (`settings.sidebarSide`), so the two chat columns stay together. Built
  // once and placed on whichever side, rather than duplicated.
  const channelList = (
    <ChannelList
      sessions={sidebarSessions}
      petConversationId={petConversationId}
      loading={isLoadingSessions}
      onRetryLoad={retrySessionList}
      activeSessionId={activeSessionId}
      onSelect={handleSwitchToSession}
      onNewDirect={handleChannelNewDirect}
      onNewTeamConversation={handleChannelNewTeam}
      onDelete={handleChannelDelete}
      onRename={handleChannelRename}
      onTogglePinned={handleChannelTogglePinned}
      onArchive={archive}
      onUnarchive={unarchive}
      onBulkDelete={handleChannelBulkDelete}
      onBulkSetPinned={handleChannelBulkSetPinned}
      onBulkArchive={handleChannelBulkArchive}
      onBulkUnarchive={handleChannelBulkUnarchive}
      folders={folders}
      onCreateFolder={createFolder}
      onRenameFolder={renameFolder}
      onDeleteFolder={deleteFolder}
      onReorderFolders={reorderFolders}
      onAssignToFolder={assignToFolder}
      onBulkAssignToFolder={handleChannelBulkAssignToFolder}
      onReorderSessions={handleReorderSessions}
      onBranch={handleChannelBranch}
      runStatusById={runStatusById}
    />
  )

  return (
    <>
      {isCanvasGuild ? (
        mounted ? (
          <CanvasShell />
        ) : null
      ) : (
        // The one place that turns header projection on: the conversation
        // rail's, the chat pane's and the artifact dock's headers all render
        // into the title bar's zones here (`title-bar-outlets.tsx`), so the
        // workspace sits under a single 40px row instead of one per column.
        <TitleBarProjectionScope enabled>
          {/* Always mounted so the rail can animate its width to 0 when
              collapsed (a smooth transition needs the element to stay in the
              DOM). It self-hides to a 0-width column — no leftover strip — and
              is restored from the title bar's sidebar toggle. State is the single
              `sidebarCollapsed` store field shared with the title/status bars,
              View menu, and ⌘B. */}
          {sidebarSide === "left" ? channelList : null}

          <ArtifactWorkspaceDock>
            <main
              className="relative flex min-w-0 flex-1 flex-col overflow-hidden"
              data-bg-target="chat"
            >
              {!mounted ? null : (
                <>
                  <WorkspaceTrustGate
                    sessionId={activeSession?.id ?? null}
                    promptNonce={trustPromptNonce}
                  />
                  {/* Concurrent chat workspace (direct AND team sessions):
                    optional split, each pane bound to its own session slice +
                    inline approval gate, dispatched by session kind. */}
                  <ChatPaneGroup
                    sessions={sessions}
                    paneSessions={paneSessions}
                    paneSessionsPending={paneSessionsPending}
                    send={paneSend}
                    stop={paneStop}
                    steerNow={paneSteer}
                    steerFlush={paneFlush}
                    regenerate={paneRegenerate}
                    resumeInterrupted={paneResumeInterrupted}
                    editResend={paneEditResend}
                    rewindFiles={directChat.rewindFiles}
                    compact={directChat.compact}
                    setModel={directChat.setModel}
                    resetRuntime={directChat.resetRuntime}
                    onCreate={handleCreate}
                    onPickCharacter={() => setCharacterPickerOpen(true)}
                    onHeroSend={handleFirstTurn}
                    // Where `handleFirstTurn` delivers: into the active
                    // session, or — with none — a new conversation in the
                    // selected guild. A team room routes `@Name` itself and
                    // its send carries no runtime route, so the hero must not
                    // offer one there.
                    heroRouting={
                      activeSessionId
                        ? !isTeamSessionId(activeSessionId)
                        : selectedGuild.kind !== "team"
                    }
                    onOpenSettings={openSettings}
                    welcomeRoomTeamId={
                      selectedGuild.kind === "team" ? selectedGuild.teamId : undefined
                    }
                    welcomeContextBarSlot={
                      <ContextBar
                        execution={newChatExecution}
                        onExecutionChange={setNewChatExecution}
                        project={activeProject}
                      />
                    }
                    welcomeComposerMore={welcomeComposerMore}
                    welcomeExtras={welcomeExtras}
                    composerRef={composerRef}
                    runtimeNotice={
                      composerDisabled ? (
                        <div
                          className="flex flex-wrap items-center gap-3 rounded-xl border border-border/70 bg-muted/20 p-4 text-sm"
                          role="status"
                          data-testid="chat-runtime-notice"
                        >
                          <div className="min-w-0 flex-1 basis-56">
                            <p className="font-medium">
                              {runtimeT(
                                chatAvailability.state === "offline" ? "connectionTitle" : "title"
                              )}
                            </p>
                            <p className="text-muted-foreground">
                              {runtimeT(
                                runtimeConnecting && chatAvailability.state === "offline"
                                  ? "connecting"
                                  : `states.${runtimeAvailabilityMessageKey(chatAvailability.state)}`
                              )}
                            </p>
                          </div>
                          {runtimeRecovery.kind !== "none" ? (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => {
                                if (runtimeRecovery.kind === "route") {
                                  router.push(runtimeRecovery.href)
                                } else if (runtimeRecovery.kind === "local-settings") {
                                  openSettings(runtimeRecovery.section)
                                }
                              }}
                            >
                              {runtimeT(
                                chatAvailability.state === "requires-pairing"
                                  ? "actions.pair"
                                  : "actions.connectionSettings"
                              )}
                            </Button>
                          ) : null}
                        </div>
                      ) : null
                    }
                    composerDisabled={composerDisabled}
                  />
                  {/* Reports the missing-model notice to every pane's welcome
                      (ADR-0270 amendment A1); renders nothing. */}
                  <WelcomeModelNoticeSource />
                </>
              )}
            </main>
          </ArtifactWorkspaceDock>

          {sidebarSide === "right" ? channelList : null}
        </TitleBarProjectionScope>
      )}

      {checkoutDialog}
      {characterPickerOpen ? (
        <CharacterPicker
          open={characterPickerOpen}
          onOpenChange={setCharacterPickerOpen}
          onPick={handleCharacterPick}
        />
      ) : null}
    </>
  )
}
