"use client"

/**
 * The phone's chat shell (ADR-0270 §12): the same rules as the desktop's, laid
 * out for one column.
 *
 *   ┌────────────── Top bar (56px) ───────────────┐
 *   │ ☰  Title · workspace chip     🔍  ✎  ⋮      │
 *   ├─────────────────────────────────────────────┤
 *   │                                             │
 *   │    ChatPane: the welcome, or a conversation │
 *   │                                             │
 *   └─────────────────────────────────────────────┘
 *
 * - **☰ drawer** (from the left, or an edge swipe): the rail column beside the
 *   conversation list, with the desktop sidebar's grouping and live band. A
 *   group chat's "+" opens its welcome. Tapping the 对话 tab while a
 *   conversation is open opens it too (`lib/shell/chat-tab-reselect.ts`).
 * - **✎** always starts a direct conversation: it opens the welcome, and the
 *   first message creates the conversation.
 * - **The workspace chip** is the phone's one workspace switcher; the drawer's
 *   rail only shows the workspace.
 * - **⋮** holds the current page's actions — in a conversation: Find,
 *   Conversation settings, Share… and Delete — plus whatever bar controls the
 *   width folded into it.
 * - **The welcome** is the desktop's: minimal by default, with the Glance home
 *   on the rich one; the character to start as is in the composer's More.
 *
 * Mounted by `app/(app)/page.tsx` when the layout is compact (a phone, or a
 * narrow window); otherwise the desktop chrome (`DesktopAppShell` +
 * `DesktopChatWorkspace`) renders.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import {
  BriefcaseBusinessIcon,
  InboxIcon,
  LayoutGridIcon,
  MenuIcon,
  MoreVerticalIcon,
  PanelRightOpenIcon,
  SearchIcon,
  Share2Icon,
  SquarePenIcon,
  TextSearchIcon,
  Settings2Icon,
  UsersIcon,
  XIcon,
} from "lucide-react"
import { toast } from "sonner"

import dynamic from "next/dynamic"
import { ChatPane } from "@/components/chat/chat-view"
import { ArtifactWorkspaceDock } from "@/components/artifacts/artifact-workspace-dock"
import { ArtifactDockToggle } from "@/components/artifacts/artifact-dock-toggle"
const CharacterPicker = dynamic(
  () => import("@/components/chat/character-picker").then((m) => m.CharacterPicker),
  { ssr: false }
)
import { WelcomeCharacterControl } from "@/components/chat/composer/welcome-character-control"
import type { ComposerMoreItem } from "@/components/chat/composer/bottom-toolbar"
import { MobileShareSheet } from "@/components/mobile/chat/mobile-share-sheet"
import { onChatTabReselect } from "@/lib/shell/chat-tab-reselect"
import { GuildRail } from "@/components/shell/guild-rail"
import { PluginViewContainerPanel } from "@/components/shell/plugin-view-container-panel"
const CanvasShell = dynamic(
  () => import("@/components/canvas/canvas-shell").then((m) => m.CanvasShell),
  { ssr: false }
)
import { TeamMembersPanel } from "@/components/context-workbench/panels/team-members-panel"
import { RoomSettingsPanel } from "@/components/context-workbench/panels/room-settings-section"
import { roomKindOf } from "@/lib/chat/room/kind"
import { CharacterHeader } from "@/components/mobile/shell/character-header"
import { BackgroundRunsChip } from "@/components/chat/background-runs-chip"
import { MobileWorkspaceChip } from "@/components/mobile/shell/mobile-workspace-chip"
import { MobileChannelList } from "@/components/mobile/shell/mobile-channel-list"
import { MobileChannelListSourceProvider } from "@/components/mobile/shell/mobile-channel-list-source"
import {
  MobileChatRuntimeNotice,
  MobileChatRuntimeStrip,
} from "@/components/mobile/shell/mobile-chat-runtime-notice"
import { MobileCredentialWarning } from "@/components/mobile/shell/mobile-credential-warning"
import { useEdgeSwipe } from "@/hooks/ui/use-edge-swipe"
import { useMediaQuery } from "@/hooks/ui/use-media-query"
import { useArtifactDockLayoutStore } from "@/stores/artifact/artifact-dock-layout-store"
const SingleExportDialog = dynamic(
  () => import("@/components/data/export/single-export-dialog").then((m) => m.SingleExportDialog),
  { ssr: false }
)
const SessionSettingsSheet = dynamic(
  () => import("@/components/chat/session-settings-sheet").then((m) => m.SessionSettingsSheet),
  { ssr: false }
)
const SharedSessionPanel = dynamic(
  () => import("@/components/chat/shared-session-panel").then((m) => m.SharedSessionPanel),
  { ssr: false }
)
import { useSharedChatAvailability } from "@/hooks/collab/use-shared-chat-enabled"
import { sharedChatInertMessageKey } from "@/lib/collab/shared-chat-availability"
import { MobileGlanceDrawer } from "@/components/mobile/glance/mobile-glance-drawer"
import { MobileGlanceHome } from "@/components/mobile/glance/mobile-glance-home"
import {
  MobileGlanceProvider,
  type MobileGlanceShellActions,
} from "@/components/mobile/glance/mobile-glance-provider"
import {
  MobileGlanceFoldedDot,
  MobileGlanceTrigger,
} from "@/components/mobile/glance/mobile-glance-trigger"
import { MobileCommandPalette } from "@/components/mobile/home/mobile-command-palette"
import { MobileHomeLayoutSheet } from "@/components/mobile/home/mobile-home-layout-sheet"
import { JobCenterPanel } from "@/components/shell/job-center-panel"
import { Button } from "@/components/ui/button"
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import type { ComposerHandle } from "@/components/chat/composer"
import type { ComposerTurnMetadata } from "@/lib/chat/turn-metadata"
import { turnMetadataSendOptions } from "@/lib/chat/turn-metadata"
import type { AttachmentManifestEntry } from "@/lib/chat/attachments/dispatch"
import { useAgentChat, useSessions, useTeamChat } from "@/hooks/chat"
import { useCredentialStatus } from "@/hooks/chat/use-credential-status"
import { useSessionRunStatusMap } from "@/hooks/chat/use-session-run-status-map"
import { branchWholeConversation } from "@/lib/chat/branch-whole-conversation"
import { useChatRuntimeGate } from "@/hooks/chat/use-chat-runtime-gate"
import { useClientLiveQuery, useDexieFirstQuery } from "@/hooks/data"
import { useMobileUnread } from "@/hooks/shell/use-unread-sessions"
import { markMobileChatShellReady } from "@/lib/runtime/mobile-chat-ready"
import { useChatStore } from "@/stores/chat"
import { takeNewChatDraft } from "@/lib/chat/take-new-chat-draft"
import type { ChatTemplateRun } from "@/lib/chat/template/run"
import { useSettingsStore } from "@/stores/settings"
import { useUIStore } from "@/stores/ui"
import { whenSeeded } from "@/lib/db/schema"
import { openSessionForReading } from "@/lib/chat/unread-marker"
import { listResolvedCharacters } from "@/lib/db/characters"
import { getTeam } from "@/lib/db/teams"
import { followSessionWorkspace } from "@/lib/chat/focus-session"
import { guildFromSession } from "@/lib/chat/session-guild"
import { useGuildSessionReconcile } from "@/hooks/shell/use-guild-session-reconcile"
import { MobileWelcomeModelNotice } from "@/components/mobile/chat/welcome-model-notice"
import { usePickWelcomeCharacter } from "@/hooks/chat/use-pick-welcome-character"
import { resolveConversationGroupBy } from "@/lib/chat/conversation-grouping"
import {
  needsCrossWorkspaceSessions,
  resolveConversationSearchOptions,
} from "@/lib/chat/conversation-search-scope"
import { NewChatExecutionPicker } from "@/components/chat/new-chat-execution-picker"
import { useNewChatExecution } from "@/hooks/chat/use-new-chat-execution"
import { loggers } from "@cognia/logging"
import type { Character, ChatSession, SendContent, Team } from "@cognia/agent-config-types"
import { onComposerMentionRequest } from "@/lib/chat/composer-mention-request"
import { impact, notify } from "@/lib/capacitor/haptics"
import { SETTINGS_ROUTE, settingsHref } from "@/lib/settings/deep-link"
import type { SettingsSectionId } from "@/components/settings/settings-nav-config"
import { PerfCaptureShellStatus } from "@/components/performance/perf-capture-shell-status"
import { getAppRegistration } from "@/lib/shortcuts/app-runtime"

const log = loggers.shell

/**
 * Width tiers for the app bar's secondary controls.
 *
 * The bar's fixed cost at 375px was measured at 259px — burger, workspace
 * chip, search, ⋮, their gaps and the row's own padding. ✎ (ADR-0270 §12)
 * joined the action group since, at 44px with no gap below `sm`, which leaves
 * about 72px for the session title. The job centre takes 44px of that only
 * while it has work to count. Every control beyond that has to earn its place
 * by width, so the ones with a cheap menu equivalent (a route push, a store
 * toggle, the Glance drawer) are the ones that fold.
 *
 * Viewport queries rather than a container query on the header: the ⋮ menu is
 * portaled to `document.body`, so a container ancestor cannot reach the folded
 * copies and the two halves of the decision would drift apart. The header spans
 * the viewport on this shell, which makes the two measurements the same number.
 */
const APPBAR_INBOX_QUERY = "(min-width: 26rem)"
/**
 * Global search on narrow phones (`< 26rem`, e.g. 390px): fold into the `⋮`
 * menu so the right cluster stays at two controls (`✎` + `⋮`), giving the
 * conversation title ~44px more room (`O1`).
 */
const APPBAR_SEARCH_QUERY = "(min-width: 26rem)"
/**
 * The Glance button (ADR-0225 §9). Phones fold it into ⋮, dot and all (the ⋮
 * trigger carries the dot, so something waiting or failed is still one glance
 * away): the home screen under the bar already shows the pinned modules, and
 * a bar of six icons on a 390px phone read as a toolbar rather than a title.
 * It stays in the bar from small-tablet width up.
 */
const APPBAR_GLANCE_QUERY = "(min-width: 30rem)"
const APPBAR_ARTIFACTS_QUERY = "(min-width: 30rem)"
/**
 * The missing-credential warning's text label. Below this the warning is a key
 * icon (see `MobileCredentialWarning`): at 375px a shrinkable label pill was
 * clipped to "o API k", and a blocking warning that cannot be read is worse
 * than an icon that can.
 */
const APPBAR_KEY_LABEL_QUERY = "(min-width: 36rem)"

/**
 * While the drawer is open it answers only to gestures that start on it or on
 * its own overlay. A sheet or dialog opened from inside it (a row's action
 * sheet, the delete confirm, the filter drawer) is portaled outside, and a
 * sideways drag there is not a request to put the drawer away underneath it.
 */
const NAV_DRAWER_GESTURE_SURFACE = '[data-mobile-nav-sheet], [data-slot="sheet-overlay"]'

export function AppShellMobile() {
  useEffect(() => {
    markMobileChatShellReady()
  }, [])
  const t = useTranslations("desktop.shell")
  const tShell = useTranslations("mobile.shell")
  const tChatRuntime = useTranslations("desktop.chatRuntime")
  const tRail = useTranslations("desktop.guildRail")
  const tSharedChat = useTranslations("chatCollaboration")
  const tInlineErr = useTranslations("chat.inlineError")
  const tChat = useTranslations("chat")
  const router = useRouter()
  // Same reach contract as the desktop sidebar: grouping by workspace, or a
  // search told to reach every workspace, loads the cross-workspace list.
  const sidebarSettings = useSettingsStore((s) => s.settings?.conversationSidebar)
  const sidebarGroupBy = resolveConversationGroupBy(sidebarSettings)
  const sidebarSearch = resolveConversationSearchOptions(sidebarSettings)
  const {
    sessions,
    isLoadingSessions,
    activeSessionId,
    activeSession,
    activeSessionState,
    select,
    create,
    remove,
    rename,
    archive,
    unarchive,
    bulkRemove,
    bulkSetPinned,
    bulkArchive,
    bulkUnarchive,
    assignToFolder,
    bulkAssignToFolder,
    folders,
  } = useSessions({
    listOnly: true,
    crossWorkspace: needsCrossWorkspaceSessions(sidebarGroupBy, sidebarSearch),
  })
  // The drawer rows' turn glyphs and its `running` filter, as on desktop.
  const runStatusById = useSessionRunStatusMap()
  const directChat = useAgentChat()
  const teamChat = useTeamChat()

  const chatStatus = useChatStore((s) => s.status)

  const loadSettings = useSettingsStore((s) => s.load)
  const selectedGuild = useUIStore((s) => s.selectedGuild)
  const setSelectedGuild = useUIStore((s) => s.setSelectedGuild)
  const requestChatHome = useUIStore((s) => s.requestChatHome)
  const pickWelcomeCharacter = usePickWelcomeCharacter()
  const pendingSettingsRequest = useUIStore((s) => s.pendingSettingsRequest)
  const clearPendingSettings = useUIStore((s) => s.clearPendingSettings)

  const { keyOk } = useCredentialStatus()

  const [navOpen, setNavOpen] = useState(false)
  // The drawer's rail offers the same guilds as the desktop column: DM, the
  // teams, Canvas and plugin view containers. The last two replace a surface
  // rather than scoping the list — Canvas takes the main pane (the shell's
  // `CanvasShell` has its own phone layout), a plugin container takes the
  // drawer's list slot the way it takes the desktop sidebar column.
  const canvasGuild = selectedGuild.kind === "canvas"
  const pluginViewContainerId =
    selectedGuild.kind === "plugin-view" ? selectedGuild.containerId : null
  // Picking Canvas in the drawer means "show me the canvas", which the drawer
  // covers — close it on the switch, as picking a conversation does. Adjusted
  // during render (the previous kind is state) rather than in an effect, so
  // the drawer never paints one frame over the surface it just opened.
  const [prevGuildKind, setPrevGuildKind] = useState(selectedGuild.kind)
  if (prevGuildKind !== selectedGuild.kind) {
    setPrevGuildKind(selectedGuild.kind)
    if (selectedGuild.kind === "canvas" && navOpen) setNavOpen(false)
  }
  const [memberSheetOpen, setMemberSheetOpen] = useState(false)
  const [sessionSettingsOpen, setSessionSettingsOpen] = useState(false)
  // Which section the sheet should land on: the missing-key warning opens it
  // on "Model & account", the ⋮ menu on the top as usual.
  const [sessionSettingsFocus, setSessionSettingsFocus] = useState<"account" | undefined>()
  const [searchOpen, setSearchOpen] = useState(false)
  // The Job Center leaves the bar while it has nothing to count (see
  // `hideIdleTrigger`); the ⋮ menu opens the same sheet meanwhile.
  const [jobCenterOpen, setJobCenterOpen] = useState(false)
  const [jobsIdle, setJobsIdle] = useState(true)
  const [characterPickerOpen, setCharacterPickerOpen] = useState(false)
  const [homeLayoutOpen, setHomeLayoutOpen] = useState(false)
  const [mounted, setMounted] = useState(false)

  // App-bar width tiers (see the query constants above). `useMediaQuery`
  // answers `false` before hydration, so the first paint is the narrow bar and
  // a wider device widens it on mount — never the other way round, which is the
  // direction that would flash an overflowing row.
  const inboxInBar = useMediaQuery(APPBAR_INBOX_QUERY)
  const searchInBar = useMediaQuery(APPBAR_SEARCH_QUERY)
  const glanceInBar = useMediaQuery(APPBAR_GLANCE_QUERY)
  const artifactsInBar = useMediaQuery(APPBAR_ARTIFACTS_QUERY)
  const keyLabelInBar = useMediaQuery(APPBAR_KEY_LABEL_QUERY)
  const toggleArtifactDock = useArtifactDockLayoutStore((s) => s.toggleDock)
  const dockCollapsed = useArtifactDockLayoutStore((s) => s.dockCollapsed)
  const unreadArtifact = useArtifactDockLayoutStore((s) => s.unreadArtifact) && dockCollapsed

  const composerRef = useRef<ComposerHandle | null>(null)
  // The members sheet asks for an `@mention` over the shared seam (it renders
  // the same host-agnostic panel the desktop workbench does); inserting into
  // the composer means the sheet has done its job and should get out of the
  // way (`lib/chat/composer-mention-request.ts`).
  useEffect(
    () =>
      onComposerMentionRequest((name) => {
        composerRef.current?.insertMention(name)
        setMemberSheetOpen(false)
      }),
    []
  )

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setMounted(true)
    void whenSeeded()
  }, [])

  useEffect(() => {
    if (typeof document === "undefined") return
    document.body.setAttribute("data-app-shell", "true")
    return () => document.body.removeAttribute("data-app-shell")
  }, [])

  useEffect(() => {
    void loadSettings()
  }, [loadSettings])

  // IM panes own read capture on every host, including embedded surfaces.
  const shellReadSessionId = sessions.find(
    (session) => session.id === activeSessionId && !session.platformBinding
  )?.id
  useEffect(() => {
    if (!shellReadSessionId) return
    void openSessionForReading(shellReadSessionId).catch((err) => {
      log.warn("markSessionRead failed", {
        sessionId: shellReadSessionId,
        error: err instanceof Error ? err.message : String(err),
      })
    })
  }, [shellReadSessionId])

  // Keep the open conversation in lockstep with the selected chat scope — the
  // desktop's rule: a cold start lands on the welcome, a New-chat request
  // clears the open conversation, a conversation opened elsewhere pulls the
  // scope over.
  useGuildSessionReconcile({
    enabled: mounted,
    sessions,
    activeSession,
    activeSessionState,
    select,
  })

  // The chat pane renders the active session's failure as an inline card with
  // its actions, so while it is mounted a toast would announce the same failure
  // twice (surface-router rule 1). The Canvas guild unmounts that pane — only
  // then is a toast the one place the failure can show up. Same rule as
  // `DesktopChatWorkspace`.
  const chatErrorMessage = useChatStore((s) => s.errorMessage)
  // The last message seen, toasted or not: a failure that arrived while the
  // chat pane was on screen was already shown inline, and switching to Canvas
  // afterwards must not announce it again.
  const seenChatErrorRef = useRef<string | null>(null)
  useEffect(() => {
    if (!chatErrorMessage) {
      seenChatErrorRef.current = null
      return
    }
    if (seenChatErrorRef.current === chatErrorMessage) return
    seenChatErrorRef.current = chatErrorMessage
    if (canvasGuild) {
      log.warn("chat error surfaced over canvas", { message: chatErrorMessage })
      toast.error(chatErrorMessage)
    }
  }, [chatErrorMessage, canvasGuild])

  const [exportOpen, setExportOpen] = useState(false)
  // The private conversation's share sheet, opened from the ⋮ menu's Share…
  // through the chooser below.
  const [sharePanelOpen, setSharePanelOpen] = useState(false)
  // Share… (ADR-0270 §12): invite people live, or export a copy.
  const [shareChooserOpen, setShareChooserOpen] = useState(false)

  // The drawer's second way in and out. The hamburger stays where it is, but a
  // phone reaches the leading edge far more easily than the top-left corner of
  // a tall screen, and every other drawer on the platform answers to the same
  // drag. Vertical intent still wins, so scrolling the conversation cannot
  // summon it (`hooks/ui/use-edge-swipe.ts`).
  //
  // Disarmed while any other sheet or dialog owns the screen. A gesture aimed
  // at the surface in front cannot be told apart from one aimed at the shell
  // behind it, and answering both stacks the navigation drawer under a sheet
  // the user is still reading. The close half is guarded on the drawer being
  // open for the same reason `ChannelList` guards its own: an outward swipe is
  // a gesture anywhere on screen, and a carousel or a swipeable row must not
  // spend it on a drawer that was never out.
  const modalSurfaceOpen =
    memberSheetOpen ||
    sessionSettingsOpen ||
    searchOpen ||
    characterPickerOpen ||
    exportOpen ||
    shareChooserOpen
  useEdgeSwipe({
    edge: "left",
    enabled: !modalSurfaceOpen,
    onOpen: () => setNavOpen(true),
    onClose: () => {
      if (navOpen) setNavOpen(false)
    },
    ignore: (target) => navOpen && target.closest(NAV_DRAWER_GESTURE_SURFACE) === null,
  })

  const isTeamSession = activeSession?.kind === "team" && Boolean(activeSession.teamId)
  const activeRoomKind = roomKindOf(activeSession)

  // A second tap on the 对话 tab (ADR-0270 §12): with a conversation on screen
  // it shows the list; on the welcome there is nothing to go back to.
  const conversationOnScreen = Boolean(activeSession) && !canvasGuild
  // The welcome's density (ADR-0270 §6, §12): minimal by default, and the
  // Glance home — with its layout editor in ⋮ — only on the rich one.
  const richWelcome = useSettingsStore((s) => s.settings?.welcomeStyle) === "rich"
  const homeLayoutInMenu = !activeSession && !canvasGuild && richWelcome
  const pageActionsInMenu = homeLayoutInMenu || conversationOnScreen
  useEffect(
    () =>
      onChatTabReselect(() => {
        if (conversationOnScreen) setNavOpen(true)
      }),
    [conversationOnScreen]
  )
  // Not offered → the share action stays in the menu, inert, with the reason.
  const sharedChatInertKey = sharedChatInertMessageKey(useSharedChatAvailability())
  const sharedChatEnabled = sharedChatInertKey === null

  // Was a count of `inboundLedger` rows newer than `lastInboxViewedAt`. That
  // ledger is host-only and never syncs, so the dot was permanently dark on a
  // paired device. `sessionState` does sync, and restricting it to
  // IM/integration-bound conversations keeps this dot about the Inbox rather
  // than about all chat (the Chat tab badge is the all-chat number).
  const inboxUnread = useMobileUnread().inbox

  // Attention carried by whichever controls the current width folded into ⋮.
  // Computed from the same two signals their in-bar dots read, so folding a
  // control moves its dot rather than deleting it.
  const foldedAttention =
    (!inboxInBar && (inboxUnread ?? 0) > 0) || (!artifactsInBar && unreadArtifact)

  // Dexie-first, with the one sync kick for the table, and shared with the
  // drawer's conversation list through its source provider below — which is
  // mounted outside the drawer, so opening it no longer re-reads and re-syncs
  // characters every time.
  const { data: characters } = useDexieFirstQuery<Character[]>({
    query: () => listResolvedCharacters(),
    deps: [],
    initial: [],
    table: "characters",
  })
  const activeCharacter = useMemo(() => {
    if (!activeSession || activeSession.kind === "team" || !activeSession.characterId) return null
    return (characters ?? []).find((c) => c.id === activeSession.characterId) ?? null
  }, [characters, activeSession])
  const activeTeam = useClientLiveQuery<Team | undefined>(
    () =>
      isTeamSession && activeSession?.teamId
        ? getTeam(activeSession.teamId)
        : Promise.resolve(undefined),
    [isTeamSession, activeSession?.teamId],
    undefined
  )
  const headerSubject = isTeamSession ? (activeTeam ?? null) : activeCharacter

  const stop = isTeamSession ? teamChat.stop : directChat.stop

  // Kind lookup for an explicit session id, as the desktop workspace does it:
  // the resolved active row first, else the list row. While a switch is still
  // reading the new row there is no active row, and the list is what still
  // knows a team room is one.
  const isTeamSessionId = useCallback(
    (sid: string) => {
      const s =
        (activeSession?.id === sid ? activeSession : null) ?? sessions.find((x) => x.id === sid)
      return s?.kind === "team" && Boolean(s.teamId)
    },
    [activeSession, sessions]
  )

  // Every send this shell makes, addressed to one conversation by id — never
  // to whichever is active when the send finally runs. Resolves `false` when
  // the turn was refused before delivery (admission, a busy or unknown room,
  // no conversation), which is what tells the composer to give the draft back.
  //
  // Tactile confirmation for the primary chat action: a light impact once the
  // turn is really delivered, an error notification for a refusal or a throw.
  // Both no-op off-mobile (the haptics wrapper resolves `unsupported`).
  const sendTo = useCallback(
    async (
      target: { sessionId: string; team: boolean } | null,
      content: SendContent,
      manifest?: readonly AttachmentManifestEntry[],
      templateRun?: ChatTemplateRun | null,
      turnMetadata?: ComposerTurnMetadata
    ): Promise<boolean> => {
      let delivered = false
      try {
        if (!target) {
          useChatStore.getState().setError(tInlineErr("noSession"))
          return false
        }
        const outcome = target.team
          ? await teamChat.send(content, {
              templateRun: templateRun ?? undefined,
              sessionId: target.sessionId,
              attachmentManifest: manifest,
              ...turnMetadataSendOptions(turnMetadata),
            })
          : await directChat.send(content, undefined, {
              sessionId: target.sessionId,
              attachmentManifest: manifest,
              templateRun,
              ...turnMetadataSendOptions(turnMetadata),
            })
        delivered = outcome !== false
        return delivered
      } finally {
        void (delivered ? impact("light") : notify("error"))
      }
    },
    [directChat, teamChat, tInlineErr]
  )

  // The pane's send, bound to the conversation the pane's composer is rendered
  // for. The composer awaits attachment and reference preparation before it
  // calls this, and keeps the callback it started with: a switch to B
  // meanwhile must not deliver A's message into B. The desktop binds each pane
  // the same way (`paneSend`).
  const paneTeam = activeSessionId ? isTeamSessionId(activeSessionId) : false
  const teamTarget = activeSessionId ? paneTeam : selectedGuild.kind === "team"
  const chatRuntime = useChatRuntimeGate(teamTarget ? "room_send" : "agent_send")
  const handleSend = useCallback(
    (
      content: SendContent,
      manifest?: readonly AttachmentManifestEntry[],
      templateRun?: ChatTemplateRun | null,
      turnMetadata?: ComposerTurnMetadata
    ) =>
      sendTo(
        activeSessionId ? { sessionId: activeSessionId, team: paneTeam } : null,
        content,
        manifest,
        templateRun,
        turnMetadata
      ),
    [activeSessionId, paneTeam, sendTo]
  )
  // Where a new conversation runs: the local checkout, or an isolated worktree.
  // Mobile created every session with a bare `create({ kind: "direct" })`, so
  // it always took the workspace default and a phone had no way to say
  // otherwise. Same hook as the desktop, so the defaulting rules cannot drift.
  const {
    value: newChatExecution,
    setValue: setNewChatExecution,
    rootDir: newChatExecutionRoot,
  } = useNewChatExecution()

  // First turn from the welcome screen's hero composer. `handleSend` above is
  // bound to the pane's conversation, and on the welcome screen there is none.
  // Resolve the destination once — the conversation that became active
  // meanwhile, or a new one in the welcome's scope (a group chat's welcome
  // starts it there, ADR-0270 §5) — and pin the send to it, as the desktop's
  // `handleFirstTurn` does (the store pointer has not reached this closure).
  const handleFirstTurn = useCallback(
    async (
      content: SendContent,
      manifest?: readonly AttachmentManifestEntry[],
      templateRun?: ChatTemplateRun | null,
      turnMetadata?: ComposerTurnMetadata
    ) => {
      const active = useChatStore.getState().activeSessionId
      if (active) {
        return sendTo(
          { sessionId: active, team: isTeamSessionId(active) },
          content,
          manifest,
          templateRun,
          turnMetadata
        )
      }
      if (selectedGuild.kind === "team" && chatRuntime.composerDisabled) return false
      // What the welcome composer was set to for this conversation (ADR-0270 §7).
      const draft = await takeNewChatDraft()
      // The scope the welcome on screen was drawn for, as the desktop reads it.
      const teamId = selectedGuild.kind === "team" ? selectedGuild.teamId : null
      const s = await create({
        ...(teamId ? { kind: "team" as const, teamId } : { kind: "direct" as const }),
        executionLocation: newChatExecution.location,
        executionBase: newChatExecution.base,
        draft,
      })
      select(s.id)
      if (!teamId) setSelectedGuild({ kind: "dm" })
      return sendTo(
        { sessionId: s.id, team: teamId !== null },
        content,
        manifest,
        templateRun,
        turnMetadata
      )
    },
    [
      create,
      select,
      selectedGuild,
      setSelectedGuild,
      sendTo,
      isTeamSessionId,
      newChatExecution,
      chatRuntime.composerDisabled,
    ]
  )

  const openSettings = (tab?: string, params?: Readonly<Record<string, string>>) => {
    log.info("open settings (mobile)", { tab: tab ?? "general" })
    router.push(tab ? settingsHref(tab as SettingsSectionId, { params }) : SETTINGS_ROUTE)
  }

  useEffect(() => {
    if (!pendingSettingsRequest) return
    const tab = pendingSettingsRequest.tab
    clearPendingSettings()
    if (tab === "updates" || tab === "about") {
      router.push(tab === "updates" ? "/me/updates" : "/me/about")
      return
    }
    openSettings(tab)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingSettingsRequest])

  // ✎, the command palette's New conversation and the Glance quick tile:
  // the direct-chat welcome, whichever scope the shell was in (ADR-0270 §5).
  // The reconcile clears the open conversation once the intent is newest.
  const handleNewDirect = useCallback(() => {
    setNavOpen(false)
    requestChatHome({ kind: "dm" })
  }, [requestChatHome])
  // The pane's own "new conversation" (composer /clear): home in the current
  // scope, so a group chat's /clear lands on that group chat's welcome — the
  // desktop's `handleCreate`.
  const handleCreate = useCallback(() => {
    requestChatHome()
  }, [requestChatHome])
  // The welcome composer's More (ADR-0270 §6, §12): the character the
  // conversation starts as, as on the desktop. Its picker is mounted below.
  const welcomeComposerMore = useMemo<readonly ComposerMoreItem[]>(
    () => [
      {
        id: "character",
        label: tChat("composer.toolbar.moreMenu.character"),
        control: <WelcomeCharacterControl onChoose={() => setCharacterPickerOpen(true)} />,
      },
    ],
    [tChat]
  )
  const welcomeExtras = useMemo(
    () => ({
      // The bar's ✎ and the composer right above it (the first send creates
      // the conversation) already start one; a button that also threw away
      // whatever had been typed was one too many.
      hideNewChatAction: true,
      // The home screen's glance: the modules pinned to it, in one container
      // (ADR-0225 §9). The pane draws it on the rich welcome only (ADR-0270 §12).
      quickActions: <MobileGlanceHome />,
    }),
    []
  )
  // A group chat's "+" in the drawer: its welcome (ADR-0270 §5).
  const handleNewTeamConversation = useCallback(
    (teamId: string) => {
      setNavOpen(false)
      requestChatHome({ kind: "team", teamId })
    },
    [requestChatHome]
  )

  const switchToSession = (
    id: string,
    { closeNav, session }: { closeNav: boolean; session?: ChatSession }
  ): boolean => {
    const target = session ?? sessions.find((s) => s.id === id)
    // Follow the conversation into its workspace before focusing it — see the
    // desktop counterpart in `desktop-chat-workspace.tsx`. One that cannot be
    // opened leaves the pane, and the drawer, where they are.
    if (!followSessionWorkspace(target)) return false
    select(id)
    if (!target) return true
    setSelectedGuild(guildFromSession(target))
    if (closeNav) setNavOpen(false)
    return true
  }
  // Picking a conversation (a row, the palette, the welcome's Continue)
  // shows it: the drawer gets out of the way.
  const handleSwitchToSession = (id: string, session?: ChatSession) =>
    switchToSession(id, { closeNav: true, session })
  // The drawer's own follow-ups — the row that takes the open conversation's
  // place after it is archived or deleted there, an archive undo reopening it
  // — switch the pane behind the drawer and leave the drawer where the user is
  // working.
  const handleSwitchInDrawer = (id: string) => switchToSession(id, { closeNav: false })

  // The doors glance modules need from this shell (ADR-0225 §9). Stable
  // across renders, so the provider's value does not churn with the shell's;
  // the session switch reads the current closure through a ref.
  const switchToSessionRef = useRef(handleSwitchToSession)
  useEffect(() => {
    switchToSessionRef.current = handleSwitchToSession
  })
  const glanceActions = useMemo<MobileGlanceShellActions>(
    () => ({
      newChat: handleNewDirect,
      search: () => setSearchOpen(true),
      openSession: (id) => switchToSessionRef.current(id),
      editLayout: () => setHomeLayoutOpen(true),
    }),
    [handleNewDirect]
  )

  const headerTitle = activeSession?.title ?? t("emptyTitle", { default: "cognia" })

  return (
    <MobileGlanceProvider actions={glanceActions}>
      <div
        // `h-full min-h-0 flex-1`, not `h-[100dvh]`. `MobileShellWrapper` now
        // gives `/` the full-viewport branch, a definite-height flex column that
        // has ALREADY subtracted the tab-bar reserve, so re-asserting a whole
        // viewport here would add that reserve back and push the last 56px of the
        // shell under the bar again. `flex-1` rather than height alone because
        // the wrapper puts the offline banner and the first-run setup bar in that
        // same column above us: a plain `h-full` would claim the WHOLE column and
        // overflow it by however tall those rows are on the day they appear.
        // Same three-class idiom as `FeaturePageShell`'"'"'s compact branch.
        className="relative flex h-full min-h-0 w-full flex-1 flex-col bg-background text-foreground safe-area-pt safe-area-px"
        data-testid="app-shell-mobile"
      >
        {/* ── Top bar ────────────────────────────────────────────────────── */}
        <header
          // `overflow-hidden` + shrinkable middle items is the whole horizontal
          // contract: the action group on the right is `shrink-0`, so anything
          // that grows (session title, workspace name, credential warning) gives
          // up width instead of pushing the row past the viewport. Without it the
          // bar measured 403px inside a 375px shell, the ⋮ menu — the only way to
          // reach a conversation's settings, Share… and Delete — sat off-screen, and the
          // document gained a horizontal scroll that dragged every `position:
          // fixed` layer (the tab bar included) out of alignment with it.
          // `gap-1`, not `gap-2`: every control on this row is already a 44px
          // touch box whose glyph sits 12px inside it, so a wider gap only
          // spread the action cluster and took width from the title.
          className="flex h-14 shrink-0 items-center gap-1 overflow-hidden border-b border-border px-1"
          data-app-chrome
        >
          {/* The list's long-lived state (characters, teams, unread, search,
            scroll position) lives here, outside the drawer: Radix unmounts
            closed SheetContent, and the list used to rebuild all of it on
            every open. */}
          <MobileChannelListSourceProvider characters={characters}>
            <Sheet open={navOpen} onOpenChange={setNavOpen}>
              <SheetTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="touch-target"
                  aria-label={tShell("openNav")}
                  data-testid="mobile-nav-trigger"
                >
                  <MenuIcon className="size-5" />
                </Button>
              </SheetTrigger>

              <SheetContent
                side="left"
                // No corner close button: it sat on top of the list's New chat
                // "+" (the overlay, Escape and the edge swipe all close the
                // drawer). The drawer is portaled out of the shell, so the shell's
                // own safe-area padding never reached it — it reserves the notch,
                // the home indicator and a landscape left inset itself.
                showCloseButton={false}
                className="flex w-[85vw] max-w-sm flex-col gap-0 p-0 pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] sm:max-w-md md:max-w-lg"
                data-testid="mobile-nav-sheet"
                data-mobile-nav-sheet=""
              >
                <SheetHeader className="sr-only">
                  <SheetTitle>{tShell("navSheetTitle")}</SheetTitle>
                </SheetHeader>
                {/* The overlay, Escape and the edge swipe are gestures a screen
                reader cannot always reach, so the drawer still owns an
                explicit close control — just not one painted over the list's
                "+". Hidden until keyboard focus lands on it, then shown in
                the corner the old button used. */}
                <SheetClose asChild>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    className="sr-only focus-visible:not-sr-only focus-visible:absolute focus-visible:top-[calc(env(safe-area-inset-top)+0.5rem)] focus-visible:right-2 focus-visible:z-10"
                    data-testid="mobile-nav-close"
                  >
                    {tShell("closeNav")}
                  </Button>
                </SheetClose>
                <div className="flex flex-1 overflow-hidden">
                  {/* `variant="sheet"` drops the rail's `md:` breakpoint gate. A
                  phone viewport never reaches `md`, so the default rail variant
                  rendered this whole column — workspace switcher,
                  Conversations/Canvas, pinned destinations, "More", Settings — as
                  `display:none`, leaving the drawer with only the session
                  list. */}
                  <GuildRail
                    variant="sheet"
                    onOpenSettings={() => {
                      setNavOpen(false)
                      openSettings()
                    }}
                  />
                  {/* `min-w-0`: without it this flex item's minimum width is
                  its content's, and a nowrap title stretched the list to
                  842px inside a 262px slot. */}
                  <div
                    className="flex min-w-0 flex-1 overflow-hidden"
                    data-testid="mobile-nav-list-slot"
                  >
                    {/* The list surfaces its own failures; the writers are
                    handed over un-voided so it can await them. */}
                    {pluginViewContainerId ? (
                      <PluginViewContainerPanel containerId={pluginViewContainerId} />
                    ) : (
                      <MobileChannelList
                        sessions={sessions}
                        isLoadingSessions={isLoadingSessions}
                        activeSessionId={activeSessionId}
                        onSelect={handleSwitchToSession}
                        onSelectInPlace={handleSwitchInDrawer}
                        onNewTeamConversation={handleNewTeamConversation}
                        onDelete={remove}
                        onRename={rename}
                        onArchive={archive}
                        onUnarchive={unarchive}
                        onSetPinned={bulkSetPinned}
                        onAssignToFolder={assignToFolder}
                        onBulkDelete={bulkRemove}
                        onBulkArchive={bulkArchive}
                        onBulkUnarchive={bulkUnarchive}
                        onBulkAssignToFolder={bulkAssignToFolder}
                        folders={folders}
                        runStatusById={runStatusById}
                        onBranch={branchWholeConversation}
                      />
                    )}
                  </div>
                </div>
              </SheetContent>
            </Sheet>
          </MobileChannelListSourceProvider>

          {/* On the home screen the workspace IS the title: the brand name
            said nothing the greeting below did not, and which workspace a
            send runs in is the one thing worth reading up here. With no
            workspace the brand comes back. In a conversation its title leads
            and the workspace shrinks to an icon. */}
          {!activeSession && !canvasGuild ? (
            <MobileWorkspaceChip
              variant="title"
              className="min-w-0 shrink"
              fallback={<CharacterHeader subject={null} fallbackTitle={headerTitle} />}
            />
          ) : (
            <>
              <CharacterHeader
                subject={canvasGuild ? null : headerSubject}
                fallbackTitle={canvasGuild ? tRail("canvas") : headerTitle}
                streaming={chatStatus === "streaming"}
              />

              {/* No `ml-2`: the header's own gap already spaces it, and the
                doubled margin came straight out of the title's width. */}
              <MobileWorkspaceChip className="min-w-0 shrink" />
            </>
          )}

          {/* A phone shows one conversation, so turns started and navigated away
            from had no representation at all here. Tapping goes to one. */}
          <BackgroundRunsChip
            className="ml-2 min-w-0 shrink"
            onSelect={(id) => {
              setNavOpen(false)
              void select(id)
            }}
          />

          <div className="ml-auto flex shrink-0 items-center gap-0 sm:gap-1">
            {/* Missing-credential warning stays visible (blocking issue): a tap
              opens the session sheet whose Account section resolves it. Never
              buried in the overflow menu, and never shrunk. It heads the
              action cluster rather than sitting between the title and the
              chips: there it split the bar's identity half in two and took its
              width out of the title. */}
            {keyOk === false && activeSession ? (
              <MobileCredentialWarning
                showLabel={keyLabelInBar}
                onResolve={() => {
                  setSessionSettingsFocus("account")
                  setSessionSettingsOpen(true)
                }}
              />
            ) : null}
            {/* The artifact dock's only standing affordance on a phone. The copy
              in `chat-header` never mounts here (the chat pane below is given
              `showHeader={false}`), so without this the Sheet could only be
              reached by tapping an artifact card that happened to be in the
              thread — and once closed there was no way back to the session
              panels (artifact library, browser, workspace) at all. It also
              carries the unread dot, which had no host on this breakpoint.

              Folded into the ⋮ menu below the width tier — see
              `APPBAR_ARTIFACTS_QUERY`. */}
            {artifactsInBar ? <ArtifactDockToggle className="touch-target" /> : null}
            <JobCenterPanel
              compact
              hideIdleTrigger
              open={jobCenterOpen}
              onOpenChange={setJobCenterOpen}
              onIdleChange={setJobsIdle}
            />

            {/* The Glance drawer's door (ADR-0225 §9). Folded into ⋮ below
              `APPBAR_GLANCE_QUERY`, dot and all. */}
            {glanceInBar ? <MobileGlanceTrigger /> : null}

            {inboxInBar ? (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="relative touch-target"
                aria-label={tShell("inbox")}
                onClick={() => router.push("/inbox/all")}
                data-testid="mobile-inbox-trigger"
              >
                <InboxIcon className="size-5" />
                {(inboxUnread ?? 0) > 0 ? (
                  <span
                    className="absolute right-1 top-1 size-2 rounded-full bg-primary"
                    aria-hidden="true"
                    data-testid="mobile-inbox-unread-dot"
                  />
                ) : null}
              </Button>
            ) : null}

            {searchInBar ? (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="touch-target"
                aria-label={tShell("search")}
                onClick={() => setSearchOpen(true)}
                data-testid="mobile-search-trigger"
              >
                <SearchIcon className="size-5" />
              </Button>
            ) : null}

            {/* New conversation, on every screen of this shell (ADR-0270 §12):
              the direct-chat welcome, where the first message creates it. */}
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="touch-target"
              aria-label={tShell("newConversation")}
              onClick={handleNewDirect}
              data-testid="mobile-new-conversation"
            >
              <SquarePenIcon className="size-5" />
            </Button>

            {isTeamSession || activeRoomKind ? (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="touch-target"
                aria-label={tShell(isTeamSession ? "openMembers" : "openRoomSettings")}
                onClick={() => setMemberSheetOpen(true)}
                data-testid="mobile-members-trigger"
              >
                {isTeamSession ? (
                  <UsersIcon className="size-5" />
                ) : (
                  <Settings2Icon className="size-5" />
                )}
              </Button>
            ) : null}

            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="relative touch-target"
                  aria-label={tShell("sessionMenu")}
                  data-testid="mobile-actions-trigger"
                >
                  <MoreVerticalIcon className="size-5" />
                  {/* A folded control keeps its attention signal. Without this the
                    inbox / artifact dots simply vanished at phone width, which
                    is a worse outcome than the crowded bar they came from. */}
                  {foldedAttention ? (
                    <span
                      className="absolute right-1 top-1 size-2 rounded-full bg-primary"
                      aria-hidden="true"
                      data-testid="mobile-actions-unread-dot"
                    />
                  ) : glanceInBar ? null : (
                    <MobileGlanceFoldedDot className="absolute right-1 top-1" />
                  )}
                </Button>
              </DropdownMenuTrigger>
              {/* The current page's actions only (ADR-0270 §12), and the bar
                controls the width folded in. New conversation is the bar's ✎,
                Settings the drawer's gear and the Me tab. */}
              <DropdownMenuContent align="end">
                {/* The conversation's find bar opens on Ctrl/⌘F everywhere
                  else, and a phone has no keyboard to press it with. The bar
                  above searches every chat; this one searches this one. The
                  list registers the toggle while it is the pane on screen. */}
                {conversationOnScreen ? (
                  <DropdownMenuItem
                    onSelect={() =>
                      getAppRegistration("chat.search.toggle")?.handler(
                        new KeyboardEvent("keydown")
                      )
                    }
                    data-testid="mobile-action-find-in-conversation"
                  >
                    <TextSearchIcon className="size-4" />
                    <span>{tShell("findInConversation")}</span>
                  </DropdownMenuItem>
                ) : null}
                {/* The width-folded halves of the app bar. Rendered here ONLY when
                  the bar could not hold them, so neither control is ever
                  reachable twice on the same screen. */}
                {searchInBar ? null : (
                  <DropdownMenuItem
                    onSelect={() => setTimeout(() => setSearchOpen(true), 0)}
                    data-testid="mobile-action-search"
                  >
                    <SearchIcon className="size-4" />
                    <span>{tShell("search")}</span>
                  </DropdownMenuItem>
                )}
                {inboxInBar ? null : (
                  <DropdownMenuItem
                    onSelect={() => router.push("/inbox/all")}
                    data-testid="mobile-action-inbox"
                  >
                    <InboxIcon className="size-4" />
                    <span>{tShell("inbox")}</span>
                    {(inboxUnread ?? 0) > 0 ? (
                      <span
                        className="ms-auto size-2 rounded-full bg-primary"
                        aria-hidden="true"
                        data-testid="mobile-action-inbox-unread-dot"
                      />
                    ) : null}
                  </DropdownMenuItem>
                )}
                {glanceInBar ? null : <MobileGlanceTrigger variant="menu" />}
                {jobsIdle ? (
                  <DropdownMenuItem
                    onSelect={() => {
                      // Defer so the menu can close before the sheet grabs focus.
                      setTimeout(() => setJobCenterOpen(true), 0)
                    }}
                    data-testid="mobile-action-job-center"
                  >
                    <BriefcaseBusinessIcon className="size-4" />
                    <span>{tShell("jobCenter")}</span>
                  </DropdownMenuItem>
                ) : null}
                {artifactsInBar ? null : (
                  <DropdownMenuItem
                    onSelect={() => toggleArtifactDock()}
                    data-testid="mobile-action-artifacts"
                  >
                    <PanelRightOpenIcon className="size-4" />
                    <span>{tShell("artifacts")}</span>
                    {unreadArtifact ? (
                      <span
                        className="ms-auto size-2 rounded-full bg-primary"
                        aria-hidden="true"
                        data-testid="mobile-action-artifacts-unread-dot"
                      />
                    ) : null}
                  </DropdownMenuItem>
                )}
                {pageActionsInMenu ? <DropdownMenuSeparator /> : null}
                {/* The welcome's own action, on the rich welcome that draws the
                  Glance home: the layout editor's always-reachable entry. Its
                  other door, the quick module's "Edit", renders nothing once
                  that module is hidden. */}
                {homeLayoutInMenu ? (
                  <DropdownMenuItem
                    onSelect={() => {
                      // Defer so the menu can close before the sheet grabs focus.
                      setTimeout(() => setHomeLayoutOpen(true), 0)
                    }}
                    data-testid="mobile-action-home-layout"
                  >
                    <LayoutGridIcon className="size-4" />
                    <span>{tShell("homeLayout")}</span>
                  </DropdownMenuItem>
                ) : null}
                {conversationOnScreen ? (
                  <>
                    <DropdownMenuItem
                      onSelect={() => {
                        // Defer so the menu can close before the sheet grabs focus.
                        setTimeout(() => {
                          setSessionSettingsFocus(undefined)
                          setSessionSettingsOpen(true)
                        }, 0)
                      }}
                      data-testid="mobile-action-session-settings"
                    >
                      <Settings2Icon className="size-4" />
                      <span>{tShell("sessionSettings")}</span>
                    </DropdownMenuItem>
                    {/* Sharing and export are one entry (ADR-0270 §12). A
                      conversation that is already shared manages its people
                      from its own strip, so Share… goes straight to export. */}
                    <DropdownMenuItem
                      onSelect={() => {
                        // Defer so the menu can close before the sheet grabs focus.
                        setTimeout(() => {
                          if (activeSession?.collaboration) setExportOpen(true)
                          else setShareChooserOpen(true)
                        }, 0)
                      }}
                      data-testid="mobile-action-share"
                    >
                      <Share2Icon className="size-4" />
                      <span>{tShell("share")}</span>
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onSelect={() => {
                        if (!activeSessionId) return
                        void remove(activeSessionId).catch((err) =>
                          toast.error(err instanceof Error ? err.message : String(err))
                        )
                      }}
                      data-testid="mobile-action-delete"
                      className="text-destructive focus:text-destructive"
                    >
                      <XIcon className="size-4" />
                      <span>{tShell("deleteSession")}</span>
                    </DropdownMenuItem>
                  </>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </header>
        {/* A row of its own only for a conversation that IS shared — then it
          carries something live (the sync state, Request AI, the members
          trigger). A private one used to get the same bordered row for a
          single lock button; its way in is the ⋮ menu's Share… now, whose
          "Invite people" drives the same sheet. */}
        {/* A shared conversation keeps its strip whatever detection says: its
          panel trigger turns inert and names the reason itself. */}
        {activeSession && (sharedChatEnabled || activeSession.collaboration) ? (
          activeSession.collaboration ? (
            <div
              className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-b px-3 py-1"
              data-testid="mobile-shared-session-strip"
            >
              <SharedSessionPanel session={activeSession} />
            </div>
          ) : sharePanelOpen ? (
            <SharedSessionPanel
              session={activeSession}
              trigger="none"
              open={sharePanelOpen}
              onOpenChange={setSharePanelOpen}
            />
          ) : null
        ) : null}

        <PerfCaptureShellStatus className="flex min-h-8 shrink-0 items-center gap-2 border-b border-border bg-destructive/5 px-3 text-xs" />

        {/* Share… (ADR-0270 §12): invite people live, or export a copy. The
          invite row stays, inert, with the reason when live sharing is not
          offered. */}
        {activeSession && !activeSession.collaboration ? (
          <MobileShareSheet
            open={shareChooserOpen}
            onOpenChange={setShareChooserOpen}
            inviteUnavailableReason={sharedChatInertKey ? tSharedChat(sharedChatInertKey) : null}
            // Defer so the chooser can close before the next surface grabs focus.
            onInvite={() => setTimeout(() => setSharePanelOpen(true), 0)}
            onExport={() => setTimeout(() => setExportOpen(true), 0)}
          />
        ) : null}

        {/* Conversation export / share-link dialog (reuses the desktop flow;
          its download now writes to the device Files app on Capacitor). */}
        {activeSession && exportOpen ? (
          <SingleExportDialog
            session={activeSession}
            open={exportOpen}
            onOpenChange={setExportOpen}
          />
        ) : null}

        {/* Per-session settings (mobile relocates the inner ChatHeader here via
          `showHeader={false}` below). `showAmbientStatus` surfaces the live
          cost badge, plan-mode tasks, and the `chat.header` plugin slot at the
          top of the sheet — the affordances the dropped header used to host. */}
        {activeSession && sessionSettingsOpen ? (
          <SessionSettingsSheet
            session={activeSession}
            open={sessionSettingsOpen}
            onOpenChange={setSessionSettingsOpen}
            focusSection={sessionSettingsFocus}
            showAmbientStatus
          />
        ) : null}

        {/* ── Chat pane (single column) ─────────────────────────────────── */}
        <main
          // No bottom reserve here. `MobileShellWrapper` owns the one and only
          // <MobileTabBar /> reservation; this used to re-assert it because the
          // shell root was `h-[100dvh]` and escaped the wrapper's padding. The
          // root is `h-full` now, so the padding above already applies and a
          // second copy showed up as a 56px band of bare background between the
          // composer and the bar.
          className="relative flex min-w-0 flex-1 flex-col overflow-hidden"
          data-bg-target="chat"
        >
          {!mounted ? null : canvasGuild ? (
            <CanvasShell />
          ) : (
            // gap11 — wrap the chat in the artifact dock (mirrors the desktop
            // workspace + /inbox/c). On mobile the dock renders an `ArtifactPanel`
            // bottom Sheet that opens automatically when an artifact is created;
            // without this mount an `ArtifactPart` tap had nothing to open.
            <ArtifactWorkspaceDock>
              {/* Reports the missing-model notice to the welcome; renders nothing. */}
              <MobileWelcomeModelNotice />
              <ChatPane
                activeSession={activeSession}
                // Between a switch and the new row's read, hold the current
                // conversation instead of flashing the home surface.
                sessionPending={activeSessionState === "pending"}
                sessionId={activeSessionId ?? undefined}
                // The mobile shell renders its own top bar (CharacterHeader) +
                // relocates the inner ChatHeader's affordances into the session
                // settings sheet, so suppress the duplicate inner header.
                showHeader={false}
                onSend={handleSend}
                onStop={stop}
                // Steer parity with desktop: without these the RunStatusBar's
                // "steer now" button never renders and an errored settle would
                // strand the queued steer with no flush affordance.
                onSteerNow={
                  isTeamSession ? teamChat.interruptAndSteer : directChat.interruptAndSteer
                }
                onSteerFlush={isTeamSession ? teamChat.flushSteer : directChat.flushSteer}
                onRegenerate={
                  isTeamSession
                    ? () => teamChat.regenerate()
                    : (options) => directChat.regenerate(undefined, undefined, options)
                }
                onResumeInterrupted={
                  isTeamSession
                    ? undefined
                    : async () => {
                        await directChat.resumeInterrupted()
                      }
                }
                onEditResend={isTeamSession ? teamChat.editAndResend : directChat.editAndResend}
                onCreate={handleCreate}
                onHeroSend={handleFirstTurn}
                // Where `handleFirstTurn` delivers: into the open conversation,
                // or a new one in the welcome's scope. A team room routes `@Name`
                // itself and its send carries no runtime route, so the hero must
                // not offer one there.
                heroRouting={!teamTarget}
                // A group chat's welcome names it and hides the engine (ADR-0270 §5).
                welcomeRoomTeamId={selectedGuild.kind === "team" ? selectedGuild.teamId : undefined}
                welcomeComposerMore={welcomeComposerMore}
                // The welcome draws the notice queue (ADR-0270 amendment A1);
                // the missing-model source is mounted beside this pane.
                welcomeNotices
                onOpenSettings={openSettings}
                composerRef={composerRef}
                runtimeNotice={
                  chatRuntime.composerDisabled ? (
                    <MobileChatRuntimeNotice
                      gate={chatRuntime}
                      onNavigate={(href) => router.push(href)}
                      onOpenSettings={openSettings}
                    />
                  ) : null
                }
                // With history the card would push the transcript down; the
                // same report rides the composer's top edge as one line instead.
                runtimeStrip={
                  chatRuntime.composerDisabled ? (
                    <MobileChatRuntimeStrip
                      gate={chatRuntime}
                      onNavigate={(href) => router.push(href)}
                      onOpenSettings={openSettings}
                    />
                  ) : null
                }
                composerDisabledPlaceholder={tChatRuntime(
                  chatRuntime.roomMessageKey ? "strip.states.readOnly" : "strip.placeholder"
                )}
                composerDisabled={chatRuntime.composerDisabled}
                // Same guard as the desktop: only offered when the workspace has
                // a directory, because "Local" means nothing without one.
                newChatExecutionControls={
                  newChatExecutionRoot ? (
                    <NewChatExecutionPicker
                      rootDir={newChatExecutionRoot}
                      value={newChatExecution}
                      onChange={setNewChatExecution}
                    />
                  ) : undefined
                }
                welcomeExtras={welcomeExtras}
              />
            </ArtifactWorkspaceDock>
          )}
        </main>

        {/* ── Right-side sheets ─────────────────────────────────────────── */}
        {isTeamSession || activeRoomKind ? (
          <Sheet open={memberSheetOpen} onOpenChange={setMemberSheetOpen}>
            <SheetContent
              side="right"
              className="flex w-[85vw] max-w-sm flex-col gap-0 p-0 sm:max-w-md md:max-w-lg"
              data-testid="mobile-members-sheet"
            >
              <SheetHeader>
                <SheetTitle>
                  {tShell(isTeamSession ? "memberSheetTitle" : "roomSheetTitle")}
                </SheetTitle>
              </SheetHeader>
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                {/* The same panel the desktop workbench shows — one roster, one
                  set of member actions. Opening a member's own chat navigates
                  away, so the sheet closes behind it. An IM or shared room
                  gets its room settings instead (ADR-0177 batch 4). */}
                {isTeamSession ? (
                  <TeamMembersPanel
                    teamSessionId={activeSession?.id ?? null}
                    teamId={activeSession?.teamId ?? null}
                    onNavigated={() => setMemberSheetOpen(false)}
                  />
                ) : (
                  <RoomSettingsPanel sessionId={activeSession?.id ?? null} />
                )}
              </div>
            </SheetContent>
          </Sheet>
        ) : null}

        {/* ── Cross-cutting dialogs (mirrored from DesktopChatWorkspace) ── */}
        {characterPickerOpen ? (
          <CharacterPicker
            open={characterPickerOpen}
            onOpenChange={setCharacterPickerOpen}
            // The character the next conversation starts as (ADR-0270 §7).
            onPick={pickWelcomeCharacter}
          />
        ) : null}

        <MobileCommandPalette
          open={searchOpen}
          onOpenChange={setSearchOpen}
          onNewChat={handleNewDirect}
          onSelectSession={handleSwitchToSession}
          onOpenSettings={openSettings}
        />

        {/* Home-layout editor. Mounted by the shell rather than by the grid it
          edits, so the ⋮ entry can still reach it after every home section has
          been dismissed. */}
        <MobileHomeLayoutSheet open={homeLayoutOpen} onOpenChange={setHomeLayoutOpen} />

        {/* The phone's tray panel. Mounted by the shell, like the layout sheet,
          so the app bar's button reaches it from every screen. */}
        <MobileGlanceDrawer />
      </div>
    </MobileGlanceProvider>
  )
}
