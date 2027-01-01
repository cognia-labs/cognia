"use client"

import { create } from "zustand"
import { persist } from "zustand/middleware"
import {
  keepSavedState,
  oneOf,
  persistCoalescedLocalStorage,
  restoreFields,
} from "@/stores/persist-storage"
import { getPluginEventHooks } from "@/lib/plugin/messaging/hooks-system"
import { nextNavEpoch } from "@/lib/ui/nav-epoch"
import { runSidebarGesture } from "@/stores/ui/sidebar-gesture"
import type { SupportReportContext } from "@/lib/support-report/types"
import {
  EMPTY_CONVERSATION_FILTERS,
  resolveConversationFilters,
} from "@/lib/chat/conversation-filters"
import type { ActiveConversationView } from "@/lib/chat/conversation-views"
import type { ConversationFilters } from "@cognia/agent-config-types"
import { GUILD_RAIL_WIDTH_PX } from "@cognia/plugin-contract/types/shell/sidebar"

/** Conversation-sidebar (ChannelList) width bounds, in px. Shared by the
 *  edge-resize handle and the "reset width" settings action. */
export const SIDEBAR_WIDTH_DEFAULT = 256
export const SIDEBAR_WIDTH_MIN = 220
export const SIDEBAR_WIDTH_MAX = 420

/** Clamp a candidate ChannelList width into the allowed range. */
export function clampSidebarWidth(width: number): number {
  if (!Number.isFinite(width)) return SIDEBAR_WIDTH_DEFAULT
  return Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, Math.round(width)))
}

/** How post-reply follow-up suggestions are presented around the composer. */
export type FollowUpPresentation = "list" | "ghost" | "cards"

/** Where clicking a live tool name or recovery audit button opens its trace. */
export type RunInspectBehavior = "auto" | "dock" | "inline"

/** Which slice of conversations the ChannelList shows. */
export type ChannelListView = "active" | "archived"

/**
 * Which "guild" the user is currently looking at — either the synthetic
 * direct-messages bucket, a specific team, or the Canvas workspace.
 */
export type SelectedGuild =
  | { kind: "dm" }
  | { kind: "team"; teamId: string }
  | { kind: "canvas" }
  // A plugin-contributed view container (B1) is active: the middle column
  // renders that container's panel instead of the chat session list.
  | { kind: "plugin-view"; containerId: string }

/**
 * Live status of a team member during an in-flight team turn. Drives the dot
 * color in the member list and the skeleton in the message stream.
 */
export type MemberStatus = "idle" | "thinking" | "errored"

export interface UIState {
  /**
   * The chat scope (direct, a team, Canvas, a plugin view). Never persisted:
   * every run starts in the direct scope on the welcome (ADR-0270 §1), and a
   * deep link or a resumed conversation moves it from there.
   */
  selectedGuild: SelectedGuild
  setSelectedGuild: (g: SelectedGuild) => void
  /**
   * Navigation epoch stamped each time the guild is set. Compared against the
   * chat store's `activeSessionEpoch` so the desktop workspace knows whether
   * the guild or the active session was chosen more recently (and thus which
   * should win when they disagree). Transient — never persisted.
   */
  selectedGuildEpoch: number
  /**
   * Navigation epoch stamped by `requestChatHome` — the "New chat" intent.
   * While it is the newest navigation stamp, the chat surface shows the
   * welcome screen instead of auto-resuming the most recent conversation.
   * Any later guild pick or session select stamps a newer epoch and ends it.
   * Transient — never persisted; a reload simply resumes the latest session.
   */
  chatHomeEpoch: number
  /**
   * Navigate to the welcome surface (New chat). The active conversation is
   * cleared by the shell's reconcile — the intent is what matters: without it
   * the reconcile would immediately resume the most recent conversation and
   * the welcome screen would be unreachable once any conversation exists.
   * Pass `guild` to also switch scope first (e.g. File → New chat always lands
   * on the DM scope); omitted, the current guild stays selected.
   */
  requestChatHome: (guild?: SelectedGuild) => void

  /**
   * Member-status map keyed by `${teamSessionId}::${characterId}`. Transient
   * (not persisted) — resets on reload, since any in-flight team turn is gone
   * by then anyway.
   */
  memberStatus: Record<string, MemberStatus>
  setMemberStatus: (teamSessionId: string, characterId: string, status: MemberStatus) => void
  clearMemberStatusFor: (teamSessionId: string) => void
  /**
   * What each busy member is doing, keyed like `memberStatus` (ADR-0177
   * batch 2): the display title of the tool it is running, `Read · foo.ts`.
   * Transient, cleared with the status. `null` removes the entry.
   */
  memberActivity: Record<string, string>
  setMemberActivity: (teamSessionId: string, characterId: string, activity: string | null) => void

  /**
   * VSCode-style sidebar collapse. Drives the ChannelList visibility and the
   * status-bar toggle. Persisted across reloads.
   */
  sidebarCollapsed: boolean
  toggleSidebar: () => void
  setSidebarCollapsed: (collapsed: boolean) => void
  /**
   * The sidebar is folded because the chat row ran out of width, not because
   * the user folded it (ADR-0214, D5 — `lib/shell/chat-row-budget.ts`).
   *
   * `sidebarCollapsed` stays the one field every surface reads, so the rail,
   * the title bar's toggles and the status bar all show the fold without
   * learning a second flag; this only marks the fold as borrowed. It is never
   * persisted, and `partialize` writes the user's own value: a narrow window
   * must not turn into a collapsed sidebar on the next launch. No gesture
   * animation either — it follows a window resize, not a click.
   */
  sidebarAutoCollapsed: boolean
  /**
   * The user re-opened a sidebar the budget had folded. From then on the
   * budget floats the dock instead of folding again, until the window has room
   * for the open sidebar — an automatic rule that keeps re-folding a column
   * the user just opened is worse than none. Runtime-only.
   */
  sidebarAutoCollapseSuppressed: boolean
  /** Fold an open sidebar for the row budget; ignored once suppressed. */
  autoCollapseSidebar: () => void
  /** The row has room again: undo an auto fold and lift the suppression. */
  releaseSidebarAutoCollapse: () => void

  /**
   * The sidebar's guild band (Chats + the teams) folded down to the row that
   * names the current scope. The band is a fixed block under the conversation
   * list, so on a short rail it competes with the list for the same pixels —
   * folding it hands those back without hiding *where you are*. Persisted.
   */
  sidebarTeamsCollapsed: boolean
  toggleSidebarTeams: () => void

  /**
   * Draggable width (px) of the conversation sidebar (ChannelList). Clamped to
   * [{@link SIDEBAR_WIDTH_MIN}, {@link SIDEBAR_WIDTH_MAX}]. Persisted so the
   * choice sticks across reloads.
   */
  sidebarWidth: number
  setSidebarWidth: (width: number) => void

  /**
   * Collapsed sidebar only: hovering the window edge the rail sits on floats
   * it back over the content until the pointer leaves
   * (`components/shell/sidebar-peek-panel.tsx`). This is what makes "fully
   * collapsed" a usable resting state rather than a trip through ⌘B every
   * time the user wants one glance at the list. Persisted; the peek itself is
   * transient and lives in the component.
   */
  sidebarPeekEnabled: boolean
  setSidebarPeekEnabled: (enabled: boolean) => void

  /**
   * The rail's search field rests as a single icon button and expands into
   * the row when it is used (`ChannelListSearch`). Off = the field is always
   * open, which is the older behaviour and what a user who searches
   * constantly wants. Persisted.
   */
  sidebarSearchCollapsible: boolean
  setSidebarSearchCollapsible: (collapsible: boolean) => void

  /**
   * Active ⇄ Archived slice shown in the ChannelList. Persisted so the choice
   * survives reloads (previously an ephemeral component `useState`).
   */
  channelListView: ChannelListView
  setChannelListView: (view: ChannelListView) => void

  /**
   * Ids of conversation folders the user has collapsed in the ChannelList.
   * Stored as an array (Sets don't survive JSON) and persisted so folder
   * collapse state sticks across reloads (previously ephemeral).
   */
  collapsedFolderIds: string[]
  toggleCollapsedFolder: (id: string) => void
  setCollapsedFolders: (ids: string[]) => void

  /**
   * Explicit collapse choices for the ChannelList's grouping sections
   * (`workspace:<id>` / `agent:<id>`, keyed by `conversationSectionKey`).
   *
   * A map rather than the id array folders use, because a group's default is
   * not uniform: every workspace except the active one starts collapsed, so
   * "the user expanded this one" has to be representable. Absent key = default.
   */
  groupCollapseOverrides: Record<string, boolean>
  setGroupCollapsed: (key: string, collapsed: boolean) => void

  /**
   * Quick filters narrowing the ChannelList (unread / pinned / branched /
   * conversation kind).
   *
   * Layout state, so it lives here beside the archive view rather than in
   * `AppSettings.conversationSidebar` (which owns *behavior* preferences like
   * grouping and sort). Persisted so a filter survives a reload — the sidebar
   * pays for that with an always-visible chip row and a one-click reset, so a
   * narrowed list can never look like a lost one.
   */
  conversationFilters: ConversationFilters
  setConversationFilters: (filters: ConversationFilters) => void
  resetConversationFilters: () => void

  /**
   * The saved view the conversation list is currently sitting in, or `null` for
   * none.
   *
   * The view *definitions* live in `AppSettings.conversationSidebar.views` so
   * they follow the profile across devices; which one is *active* is layout
   * state and lives here, so a phone and a desktop can sit in different views
   * without overwriting each other.
   *
   * Kept rather than re-derived by comparing the current filters to each saved
   * view: that inference lost track of the view the instant the user nudged
   * anything, which is also why "update this view" could not be offered — by
   * then nothing knew which view was meant. The chip says "name · modified"
   * instead, and `conversationViewDrift` supplies the "modified".
   *
   * Its `origin` is what the view replaced, so leaving it after a reload still
   * puts the list back.
   */
  activeConversationView: ActiveConversationView | null
  setActiveConversationView: (view: ActiveConversationView | null) => void

  /**
   * A conversation the list still has to make visible — set by
   * `startNewSession` for every entry point that creates one (channel-list "+",
   * welcome CTA, command palette, Cmd+N, tray, CLI).
   *
   * The list's narrowing state is sticky and persisted: the Archived view, a
   * search still in the field, a quick filter left on since yesterday. Without
   * this marker a brand-new conversation opens in the chat pane while the
   * sidebar shows no trace of it — created, selected, and invisible. The
   * consumer undoes one narrowing dimension per pass and clears the marker as
   * soon as the row is on screen (`hooks/chat/use-conversation-reveal.ts`), so
   * nothing is reset when the row was visible all along.
   *
   * Deliberately NOT persisted: it describes one moment, not a preference.
   */
  pendingConversationReveal: string | null
  requestConversationReveal: (sessionId: string) => void
  clearConversationReveal: () => void

  /**
   * Desktop left guild rail (feature switcher) collapse. Persisted across
   * reloads, and driven by the View menu / the title bar's layout dropdown —
   * both of which flip it, so a toggle is the whole surface. (There is no
   * absolute setter: the one that used to sit here documented a plugin
   * "reserve the leftmost column" API that was never built, and nothing else
   * ever called it.)
   *
   * The preference is the visibility: the rail stays on screen on every
   * route, home included (ADR-0270 §2). Nothing else draws the navigation,
   * so a user who turns it off reaches destinations through ⌘K, the Go menu
   * and the new-conversation shortcut.
   */
  guildRailCollapsed: boolean
  toggleGuildRail: () => void

  /**
   * Focus: the chat workspace with neither the navigation rail nor the
   * conversation list. Non-null while it is on, holding how the list stood, so
   * leaving it puts that back. The rail's own preference is not touched
   * (`lib/shell/rail-hidden.ts` reads the two together).
   *
   * Opening the list or the rail leaves focus, and so does leaving the chat
   * workspace (`hooks/shell/use-focus-mode-scope.ts`). Runtime-only: a reload
   * comes back to the layout focus was entered from.
   */
  focusMode: FocusMode | null
  toggleFocusMode: () => void

  /**
   * Desktop bottom status bar collapse. Persisted across reloads. The
   * status bar carries permission-mode, zoom and locale controls — hiding it
   * recovers ~28px of vertical space without losing them (theme/zoom/locale
   * are also reachable from the title-bar View menu).
   */
  statusBarCollapsed: boolean
  toggleStatusBar: () => void
  setStatusBarCollapsed: (collapsed: boolean) => void

  /**
   * Whether the browser shell mounts the desktop-style top bar. On Tauri the
   * bar is the window chrome — the traffic-light / min-max-close controls
   * live there — so it is unconditional and this flag is ignored. In a
   * browser the tab already has chrome, so the bar defaults off and each
   * column draws its own header instead (`channel-list.tsx`, `chat-header.tsx`).
   * Persisted; toggled from Settings → Shell layout → Top bar.
   */
  webTitleBarEnabled: boolean
  setWebTitleBarEnabled: (enabled: boolean) => void

  /**
   * Transient (never persisted) open state for the in-app Find bar. Set by the
   * title bar's Edit → Find / Ctrl+F handler; read by the shell-mounted
   * `FindBar`. Reset on reload — a stale find query has no meaning after that.
   */
  findOpen: boolean
  openFind: () => void
  closeFind: () => void

  /** Local opt-out for prediction setup guidance; predictions stay enabled. */
  predictionSetupHintHidden: boolean
  hidePredictionSetupHint: () => void

  /** Presentation style for post-reply follow-up suggestions (default "list"). */
  followUpPresentation: FollowUpPresentation
  setFollowUpPresentation: (presentation: FollowUpPresentation) => void

  /**
   * How clicking a live tool name or recovery audit link opens run inspection:
   * - `auto` (default): dock on wide desktop with a dock host, sheet on mobile,
   *   bounded inline drawer on narrow / embedded hosts.
   * - `dock`: prefer the right-side dock / mobile drawer whenever mounted.
   * - `inline`: always unfold a bounded drawer inside the fused composer deck.
   */
  runInspectBehavior: RunInspectBehavior
  setRunInspectBehavior: (behavior: RunInspectBehavior) => void

  /** Show the idle "Last run" summary strip above the composer (default false). */
  runShowWhenIdle: boolean
  setRunShowWhenIdle: (show: boolean) => void

  /** Show measured live TTFT beside tok/s in the running bar (default true). */
  runShowTtft: boolean
  setRunShowTtft: (show: boolean) => void

  /** Session-local collapse toggle for the non-blocking AbovePrompt band. */
  abovePromptCollapsed: boolean
  setAbovePromptCollapsed: (collapsed: boolean) => void

  /**
   * Per-team-session collapsed state for the Shared notes (scratchpad) panel
   * in the right rail. Default expanded; persisted so the choice sticks.
   */
  scratchpadCollapsed: Record<string, boolean>
  setScratchpadCollapsed: (sessionId: string, collapsed: boolean) => void

  /**
   * One-shot stop requests from the user against a single member. The
   * orchestrator clears the entry once it has acted on it. Transient.
   */
  stopRequestedFor: Record<string, string[]>
  requestStopMember: (teamSessionId: string, characterId: string) => void
  clearStopRequest: (teamSessionId: string, characterId: string) => void
  clearStopRequestsFor: (teamSessionId: string) => void
  isStopRequested: (teamSessionId: string, characterId: string) => boolean

  /**
   * Request the shell to open the settings dialog at a given tab. Bumped on
   * each request so that repeated requests still trigger the shell's effect.
   * Consumers (the desktop shell) read it via `pendingSettingsRequest` and
   * call `clearPendingSettings()` after handling.
   */
  pendingSettingsRequest: { tab?: string; nonce: number } | null
  requestOpenSettings: (tab?: string) => void
  clearPendingSettings: () => void

  /**
   * One-shot "open the create-X dialog" signal. Same nonce-bump pattern as
   * `pendingSettingsRequest` — consumers (workflow library, squads settings)
   * observe `kind` matching their domain and call `clearPendingCreate()`
   * after opening their dialog.
   *
   * Drives the File menu's "New Workflow / Agent Team" items. Without this,
   * those items only navigate — the destination page can't tell the
   * navigation was initiated to create something. "New Agent" needs no signal:
   * `/agents?new=1` is itself the create view (ADR-0220).
   */
  pendingCreateRequest: {
    kind: "workflow" | "agentTeam"
    nonce: number
  } | null
  requestCreate: (kind: "workflow" | "agentTeam") => void
  clearPendingCreate: () => void

  /**
   * One-shot "open the Report a problem dialog" signal, same nonce pattern.
   * Raised by surfaces that have no dialog of their own — the tray's
   * "Report issue", the `/report` slash command — and consumed by the
   * root-mounted `ReportProblemHost`, which clears it on close. Transient.
   */
  pendingReportRequest: {
    context: Omit<SupportReportContext, "description">
    nonce: number
  } | null
  requestReportProblem: (context: Omit<SupportReportContext, "description">) => void
  clearPendingReport: () => void
}

function memberKey(teamSessionId: string, characterId: string) {
  return `${teamSessionId}::${characterId}`
}

const MAX_UI_COLLAPSE_ENTRIES = 200

function setBoundedBool(
  map: Record<string, boolean>,
  key: string,
  value: boolean
): Record<string, boolean> {
  const next = { ...map }
  delete next[key]
  next[key] = value
  const keys = Object.keys(next)
  if (keys.length > MAX_UI_COLLAPSE_ENTRIES) {
    for (const stale of keys.slice(0, keys.length - MAX_UI_COLLAPSE_ENTRIES)) {
      delete next[stale]
    }
  }
  return next
}

/** How the conversation list stood when focus was entered. */
export interface FocusMode {
  sidebarCollapsed: boolean
  sidebarAutoCollapsed: boolean
}

/**
 * What a reload keeps. Not member statuses (tied to in-flight requests that
 * died), stop requests (one-shot, transient) or `findOpen` (transient too).
 */
function savedFields(s: UIState) {
  return {
    scratchpadCollapsed: s.scratchpadCollapsed,
    predictionSetupHintHidden: s.predictionSetupHintHidden,
    followUpPresentation: s.followUpPresentation,
    runInspectBehavior: s.runInspectBehavior,
    runShowWhenIdle: s.runShowWhenIdle,
    runShowTtft: s.runShowTtft,
    // The user's value: a fold the row budget borrowed is not a preference.
    // Nor is the one focus borrowed.
    sidebarCollapsed: s.focusMode
      ? s.focusMode.sidebarCollapsed && !s.focusMode.sidebarAutoCollapsed
      : s.sidebarCollapsed && !s.sidebarAutoCollapsed,
    sidebarTeamsCollapsed: s.sidebarTeamsCollapsed,
    sidebarWidth: s.sidebarWidth,
    sidebarPeekEnabled: s.sidebarPeekEnabled,
    sidebarSearchCollapsible: s.sidebarSearchCollapsible,
    channelListView: s.channelListView,
    collapsedFolderIds: s.collapsedFolderIds,
    groupCollapseOverrides: s.groupCollapseOverrides,
    conversationFilters: s.conversationFilters,
    activeConversationView: s.activeConversationView,
    guildRailCollapsed: s.guildRailCollapsed,
    statusBarCollapsed: s.statusBarCollapsed,
    webTitleBarEnabled: s.webTitleBarEnabled,
  }
}

export const useUIStore = create<UIState>()(
  persist(
    (set, get) => ({
      selectedGuild: { kind: "dm" },
      selectedGuildEpoch: 0,
      setSelectedGuild: (g) => set({ selectedGuild: g, selectedGuildEpoch: nextNavEpoch() }),
      chatHomeEpoch: 0,
      requestChatHome: (guild) =>
        set((s) => {
          const epoch = nextNavEpoch()
          return {
            selectedGuild: guild ?? s.selectedGuild,
            // A scope switch counts as guild navigation too; without the bump
            // a stale `selectedGuildEpoch` would make the reconcile read the
            // home request as older than a guild pick that happened earlier.
            selectedGuildEpoch: guild ? epoch : s.selectedGuildEpoch,
            chatHomeEpoch: epoch,
          }
        }),

      memberStatus: {},
      setMemberStatus: (teamSessionId, characterId, status) =>
        set((s) => {
          const key = memberKey(teamSessionId, characterId)
          if (s.memberStatus[key] === status) return s
          return {
            memberStatus: {
              ...s.memberStatus,
              [key]: status,
            },
          }
        }),
      clearMemberStatusFor: (teamSessionId) =>
        set((s) => {
          const prefix = `${teamSessionId}::`
          const hasStatus = Object.keys(s.memberStatus).some((k) => k.startsWith(prefix))
          const hasActivity = Object.keys(s.memberActivity).some((k) => k.startsWith(prefix))
          if (!hasStatus && !hasActivity) return s
          let memberStatus = s.memberStatus
          if (hasStatus) {
            memberStatus = {}
            for (const [k, v] of Object.entries(s.memberStatus)) {
              if (!k.startsWith(prefix)) memberStatus[k] = v
            }
          }
          let memberActivity = s.memberActivity
          if (hasActivity) {
            memberActivity = {}
            for (const [k, v] of Object.entries(s.memberActivity)) {
              if (!k.startsWith(prefix)) memberActivity[k] = v
            }
          }
          return { memberStatus, memberActivity }
        }),
      memberActivity: {},
      setMemberActivity: (teamSessionId, characterId, activity) =>
        set((s) => {
          const key = memberKey(teamSessionId, characterId)
          if ((s.memberActivity[key] ?? null) === activity) return s
          const next = { ...s.memberActivity }
          if (activity === null) delete next[key]
          else next[key] = activity
          return { memberActivity: next }
        }),

      sidebarCollapsed: false,
      sidebarAutoCollapsed: false,
      sidebarAutoCollapseSuppressed: false,
      toggleSidebar: () => get().setSidebarCollapsed(!get().sidebarCollapsed),
      setSidebarCollapsed: (collapsed) => {
        // A user's choice replaces a borrowed fold either way. Opening one is
        // also a refusal of it, which the row budget honours for the session.
        const refusedAutoFold = get().sidebarAutoCollapsed && !collapsed
        // The gesture animates the row toward the width the sidebar is headed
        // for — `0` when collapsing, the persisted width when expanding. The
        // desktop shell installs the runner that animates it.
        runSidebarGesture(
          () => {
            set({
              sidebarCollapsed: collapsed,
              sidebarAutoCollapsed: false,
              // Asking for the list is leaving focus.
              ...(collapsed ? {} : { focusMode: null }),
              ...(refusedAutoFold ? { sidebarAutoCollapseSuppressed: true } : {}),
            })
            // Plugin host: dispatch sidebar visibility change. Visible === !collapsed.
            getPluginEventHooks().dispatchSidebarToggle(!collapsed)
          },
          collapsed ? 0 : get().sidebarWidth
        )
      },
      autoCollapseSidebar: () => {
        const state = get()
        if (state.sidebarCollapsed || state.sidebarAutoCollapseSuppressed) return
        set({ sidebarCollapsed: true, sidebarAutoCollapsed: true })
        getPluginEventHooks().dispatchSidebarToggle(false)
      },
      releaseSidebarAutoCollapse: () => {
        const state = get()
        if (state.sidebarAutoCollapsed) {
          set({
            sidebarCollapsed: false,
            sidebarAutoCollapsed: false,
            sidebarAutoCollapseSuppressed: false,
          })
          getPluginEventHooks().dispatchSidebarToggle(true)
        } else if (state.sidebarAutoCollapseSuppressed) {
          set({ sidebarAutoCollapseSuppressed: false })
        }
      },

      sidebarTeamsCollapsed: false,
      toggleSidebarTeams: () => set((s) => ({ sidebarTeamsCollapsed: !s.sidebarTeamsCollapsed })),

      sidebarWidth: SIDEBAR_WIDTH_DEFAULT,
      setSidebarWidth: (width) =>
        set((s) => {
          const clamped = clampSidebarWidth(width)
          return s.sidebarWidth === clamped ? s : { sidebarWidth: clamped }
        }),

      sidebarPeekEnabled: true,
      setSidebarPeekEnabled: (enabled) => set({ sidebarPeekEnabled: enabled }),

      sidebarSearchCollapsible: true,
      setSidebarSearchCollapsible: (collapsible) => set({ sidebarSearchCollapsible: collapsible }),

      channelListView: "active",
      setChannelListView: (view) => set({ channelListView: view }),

      collapsedFolderIds: [],
      toggleCollapsedFolder: (id) =>
        set((s) => ({
          collapsedFolderIds: s.collapsedFolderIds.includes(id)
            ? s.collapsedFolderIds.filter((f) => f !== id)
            : [...s.collapsedFolderIds, id],
        })),
      setCollapsedFolders: (ids) => set({ collapsedFolderIds: ids }),

      groupCollapseOverrides: {},
      setGroupCollapsed: (key, collapsed) =>
        set((s) =>
          s.groupCollapseOverrides[key] === collapsed
            ? s
            : { groupCollapseOverrides: setBoundedBool(s.groupCollapseOverrides, key, collapsed) }
        ),

      conversationFilters: EMPTY_CONVERSATION_FILTERS,
      setConversationFilters: (filters) =>
        // Normalize on write so a caller passing a partial (or a persisted blob
        // from an older build) can't leave an unreadable field in the store.
        set({ conversationFilters: resolveConversationFilters(filters) }),
      resetConversationFilters: () => set({ conversationFilters: EMPTY_CONVERSATION_FILTERS }),

      activeConversationView: null,
      setActiveConversationView: (activeConversationView) => set({ activeConversationView }),

      pendingConversationReveal: null,
      requestConversationReveal: (sessionId) => set({ pendingConversationReveal: sessionId }),
      clearConversationReveal: () =>
        set((s) =>
          s.pendingConversationReveal === null ? s : { pendingConversationReveal: null }
        ),

      guildRailCollapsed: false,
      toggleGuildRail: () => {
        // In focus the rail is hidden whatever its preference says, so the
        // toggle means "show it": leave focus and make sure it is there.
        if (get().focusMode) {
          set({ guildRailCollapsed: false })
          get().toggleFocusMode()
          return
        }
        set((s) => ({ guildRailCollapsed: !s.guildRailCollapsed }))
      },

      focusMode: null,
      toggleFocusMode: () => {
        const { focusMode, sidebarCollapsed, sidebarAutoCollapsed, sidebarWidth } = get()
        const list = focusMode ?? { sidebarCollapsed: true, sidebarAutoCollapsed: false }
        const railPx = focusMode && !get().guildRailCollapsed ? GUILD_RAIL_WIDTH_PX : 0
        runSidebarGesture(
          () => {
            set({
              ...list,
              focusMode: focusMode ? null : { sidebarCollapsed, sidebarAutoCollapsed },
            })
            if (list.sidebarCollapsed !== sidebarCollapsed) {
              getPluginEventHooks().dispatchSidebarToggle(!list.sidebarCollapsed)
            }
          },
          list.sidebarCollapsed ? 0 : sidebarWidth,
          railPx
        )
      },

      statusBarCollapsed: false,
      toggleStatusBar: () => set((s) => ({ statusBarCollapsed: !s.statusBarCollapsed })),
      setStatusBarCollapsed: (collapsed) => set({ statusBarCollapsed: collapsed }),

      webTitleBarEnabled: false,
      setWebTitleBarEnabled: (enabled) => set({ webTitleBarEnabled: enabled }),

      findOpen: false,
      openFind: () => set({ findOpen: true }),
      closeFind: () => set({ findOpen: false }),

      predictionSetupHintHidden: false,
      hidePredictionSetupHint: () => set({ predictionSetupHintHidden: true }),

      followUpPresentation: "list",
      setFollowUpPresentation: (presentation) => set({ followUpPresentation: presentation }),

      runInspectBehavior: "auto",
      setRunInspectBehavior: (behavior) => set({ runInspectBehavior: behavior }),

      runShowWhenIdle: false,
      setRunShowWhenIdle: (show) => set({ runShowWhenIdle: show }),

      runShowTtft: true,
      setRunShowTtft: (show) => set({ runShowTtft: show }),

      abovePromptCollapsed: false,
      setAbovePromptCollapsed: (collapsed) => set({ abovePromptCollapsed: collapsed }),

      scratchpadCollapsed: {},
      setScratchpadCollapsed: (sessionId, collapsed) =>
        set((s) =>
          s.scratchpadCollapsed[sessionId] === collapsed
            ? s
            : { scratchpadCollapsed: setBoundedBool(s.scratchpadCollapsed, sessionId, collapsed) }
        ),

      stopRequestedFor: {},
      requestStopMember: (teamSessionId, characterId) =>
        set((s) => {
          const cur = s.stopRequestedFor[teamSessionId] ?? []
          if (cur.includes(characterId)) return s
          return {
            stopRequestedFor: {
              ...s.stopRequestedFor,
              [teamSessionId]: [...cur, characterId],
            },
          }
        }),
      clearStopRequest: (teamSessionId, characterId) =>
        set((s) => {
          const cur = s.stopRequestedFor[teamSessionId]
          if (!cur || !cur.includes(characterId)) return s
          const next = cur.filter((id) => id !== characterId)
          const map = { ...s.stopRequestedFor }
          if (next.length === 0) delete map[teamSessionId]
          else map[teamSessionId] = next
          return { stopRequestedFor: map }
        }),
      clearStopRequestsFor: (teamSessionId) =>
        set((s) => {
          if (!(teamSessionId in s.stopRequestedFor)) return s
          const map = { ...s.stopRequestedFor }
          delete map[teamSessionId]
          return { stopRequestedFor: map }
        }),
      isStopRequested: (teamSessionId, characterId) => {
        const cur = get().stopRequestedFor[teamSessionId]
        return Boolean(cur?.includes(characterId))
      },

      pendingSettingsRequest: null,
      requestOpenSettings: (tab) =>
        set((s) => ({
          pendingSettingsRequest: {
            tab,
            nonce: (s.pendingSettingsRequest?.nonce ?? 0) + 1,
          },
        })),
      clearPendingSettings: () => set({ pendingSettingsRequest: null }),

      pendingCreateRequest: null,
      requestCreate: (kind) =>
        set((s) => ({
          pendingCreateRequest: {
            kind,
            nonce: (s.pendingCreateRequest?.nonce ?? 0) + 1,
          },
        })),
      clearPendingCreate: () => set({ pendingCreateRequest: null }),

      pendingReportRequest: null,
      requestReportProblem: (context) =>
        set((s) => ({
          pendingReportRequest: {
            context,
            nonce: (s.pendingReportRequest?.nonce ?? 0) + 1,
          },
        })),
      clearPendingReport: () => set({ pendingReportRequest: null }),
    }),
    {
      name: "cognia-ui",
      storage: persistCoalescedLocalStorage({ skipShallowEqual: true }),
      version: 3,
      // Before 3 every shell default was saved as if the person had chosen it,
      // so reading such a state would keep the old layout for good.
      migrate: keepSavedState({ startOverBefore: 3 }),
      merge: (persisted, current) =>
        restoreFields(savedFields(current), {
          followUpPresentation: oneOf(["list", "ghost", "cards"], current.followUpPresentation),
          runInspectBehavior: oneOf(["auto", "dock", "inline"], current.runInspectBehavior),
          sidebarWidth: clampSidebarWidth,
          channelListView: oneOf(["active", "archived"], current.channelListView),
          // A persisted filter blob written by another build (or hand-edited in
          // localStorage) must not be able to hide every conversation with no
          // visible cause — normalize it back into the known shape on rehydrate.
          conversationFilters: resolveConversationFilters,
          activeConversationView: (saved) => (typeof saved?.id === "string" ? saved : null),
        })(persisted, current),
      partialize: savedFields,
    }
  )
)

/** Selector helper: what a team member is doing right now, or `null`. */
export function useMemberActivity(
  teamSessionId: string | null,
  characterId: string
): string | null {
  return useUIStore((s) =>
    teamSessionId ? (s.memberActivity[memberKey(teamSessionId, characterId)] ?? null) : null
  )
}

/** Selector helper: read the live status of a team member. */
export function useMemberStatus(teamSessionId: string | null, characterId: string): MemberStatus {
  return useUIStore((s) =>
    teamSessionId ? (s.memberStatus[memberKey(teamSessionId, characterId)] ?? "idle") : "idle"
  )
}
