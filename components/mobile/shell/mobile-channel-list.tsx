"use client"

/**
 * The phone shell's conversation list — the navigation drawer's main column,
 * also what a browser window narrower than 768px gets.
 *
 * Layout (a ~262px column at 375px, ~308px at 430px):
 *
 *   ┌───────────────────────────────┐
 *   │ [🔍 Search chats… ] [ + ] [⋯] │  search owns the row; New chat and the
 *   │                               │  list menu (Select, Empty archive…)
 *   │ [ Chats | Archived · 12 ][🔭][⚲]│  view (archive counted), reach, filter
 *   │ filter chips (only when set)  │
 *   ├───────────────────────────────┤
 *   │ PINNED                      2 │  windowed: headers + rows as one list
 *   │ (◉) Title…            14:32 3 │
 *   ├───────────────────────────────┤
 *   │ 2 selected · Archive · Delete │  bulk bar, only while selecting
 *   └───────────────────────────────┘
 *
 * Rendering contract:
 *   - The column is `min-w-0`. Titles are `nowrap`, and without it the
 *     column's min-content width was the longest title: the list measured
 *     842px in a 262px slot, the header controls and the swipe strip sat off
 *     screen, and titles clipped with no ellipsis.
 *   - Rows are windowed (`@tanstack/react-virtual`) over a flat item model
 *     (`mobile-channel-list-items.ts`) and memoized (`mobile-channel-row.tsx`).
 *     Opening the drawer on a 400-conversation profile used to mount every
 *     row in one ~700ms task; now it mounts a screenful.
 *   - Everything that outlives the drawer — characters, teams, unread state,
 *     the search, message-content search, scroll position — comes from
 *     `MobileChannelListSourceProvider`, which the shell mounts outside the
 *     drawer. Reopening does not refetch, re-sync or scroll back to the top.
 *   - No per-row entrance animation. The drawer's own slide is the entrance;
 *     the old uncapped stagger left row #200 of a search invisible for eight
 *     seconds and replayed on every open. Motion that remains (the swipe
 *     snap, chevrons) follows both the OS and the app's Reduce-motion setting
 *     through the global rules in `app/globals.css`.
 *   - Selection mode (ADR-0213, WP-Mobile): entered from the list menu or a
 *     row's action sheet. Rows show a check affordance and a tap toggles
 *     instead of opening; the shared bulk bar (`ChannelListBulkActions`,
 *     `layout="bar"`) sits at the foot of the drawer. The selection is local
 *     state of this component, so it ends with the drawer (the closed sheet
 *     unmounts the list), and it is dropped on a view switch and on Escape.
 *   - Archive actions from inside the drawer keep the drawer open: the row
 *     actions' "open what takes its place" goes through `onSelectInPlace`;
 *     only a branch (a new conversation the user asked to see) navigates
 *     through `onSelect`, which closes the drawer.
 */

import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react"
import { useTimeZone, useTranslations } from "next-intl"
import { useRouter } from "next/navigation"
import { browsedUnreadScope } from "@/hooks/shell/use-guild-unread"
import { useBulkMoveSessionWorkspace } from "@/hooks/workspace/use-move-session-workspace"
import { useWorkspaceNames } from "@/hooks/workspace/use-workspace-names"
import {
  ArchiveIcon,
  ChevronRightIcon,
  FolderIcon,
  HistoryIcon,
  ListChecksIcon,
  MessagesSquareIcon,
  MoreHorizontalIcon,
  PlusIcon,
  Trash2Icon,
  UsersIcon,
} from "lucide-react"
import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/react-virtual"

import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { LoadingRegion } from "@/components/ui/loading-region"
import { Skeleton } from "@/components/ui/skeleton"
import {
  ConversationFilterChips,
  ConversationFilterMenu,
  ConversationSearchScopeControl,
} from "@/components/chat/conversation-filter-controls"
import {
  ConversationListEmptyState,
  ConversationNarrowedEmptyState,
  type SearchWidening,
} from "@/components/chat/conversation-list-empty-state"
import { EmptyArchiveDialog } from "@/components/chat/empty-archive-dialog"
import { NeedsYouElsewhere } from "@/components/chat/needs-you-elsewhere"
import { ChannelListBulkActions } from "@/components/desktop/channel-list-bulk-actions"
import { ThreadHandoffSourceDialog } from "@/components/thread-handoff/thread-handoff-source-dialog"
import {
  useConversationDayClock,
  useConversationListModel,
} from "@/hooks/chat/use-conversation-list-model"
import {
  useConversationReveal,
  type ConversationRevealStep,
} from "@/hooks/chat/use-conversation-reveal"
import { useConversationAttention } from "@/hooks/chat/use-conversation-attention"
import { useOpenContentHit } from "@/hooks/chat/use-open-content-hit"
import { conversationRowAttention } from "@/lib/chat/conversation-attention"
import { contentHitsBySession, NO_CONTENT_HITS } from "@/lib/chat/search/content-hits"
import {
  resolveConversationSidebarPatch,
  useConversationFilterController,
  type ConversationSidebarPatch,
} from "@/hooks/chat/use-conversation-filter-controller"
import { enqueueConversationSidebarWrite } from "@/hooks/shell/use-ordered-teams"
import {
  CONVERSATION_GROUP_AXIS_ICON,
  CONVERSATION_UNGROUPED_LABEL_KEY,
} from "@/lib/chat/conversation-group-axis"
import {
  resolveConversationGroupBy,
  resolveConversationSidebarMetadata,
} from "@/lib/chat/conversation-grouping"
import { isChatsScopeGroup } from "@/lib/chat/conversation-group-preview"
import {
  conversationReach,
  conversationSectionKey,
  inBrowsedWorkspace,
  UNGROUPED_ID,
  type ConversationGroupAxis,
  type DateBucket,
} from "@/lib/chat/conversation-list-model"
import {
  resolveConversationSearchOptions,
  type ResolvedConversationSearchOptions,
} from "@/lib/chat/conversation-search-scope"
import { everywhereSearchQuery } from "@/lib/chat/conversation-archive-view"
import { conversationManagerHref } from "@/lib/conversations/conversation-manager"
import { requestCommandPalette } from "@/lib/shell/command-palette-request"
import { trackConversationViewChanged } from "@/lib/telemetry/conversation-list-events"
import { filterExposedSessions } from "@/lib/chat/session-exposure"
import { inFlightIdSet } from "@/lib/chat/aggregate-run-state"
import { useConversationRowActions } from "@/hooks/chat/use-conversation-row-actions"
import { ConversationExportDialog } from "@/components/chat/conversation-export-dialog"
import { avatarColor } from "@/lib/ui/avatar"
import { cn } from "@/lib/utils"
import { useProjectStore } from "@/stores/project/project-store"
import { useSettingsStore } from "@/stores/settings"
import { recordedRuntimeRef, useSessionModelLanes } from "@/hooks/chat/use-session-model-lanes"
import { useUIStore, type ChannelListView } from "@/stores/ui"
import type { ChatStatus } from "@/stores/chat/chat-store"
import type {
  Character,
  ChatSession,
  ConversationSidebarDensity,
  SessionFolder,
  Team,
} from "@cognia/agent-config-types"

import {
  MobileChannelListStandaloneSource,
  useMobileChannelListSource,
  useOptionalMobileChannelListSource,
  type MobileChannelScrollMemory,
} from "./mobile-channel-list-source"
import {
  buildMobileChannelListItems,
  findRowIndex,
  type MobileChannelListItem,
} from "./mobile-channel-list-items"
import {
  MobileChannelRow,
  type MobileChannelRowSettings,
  type MobileChannelSwipeActionId,
} from "./mobile-channel-row"
import { MobileChannelRowActions } from "./mobile-channel-row-actions"
import { ConversationDeleteConfirm } from "@/components/chat/conversation-delete-confirm"
import { MobileChannelSearchField } from "./mobile-channel-search-field"
import { MobilePinnedViews } from "./mobile-pinned-views"


export interface MobileChannelListProps {
  sessions: readonly ChatSession[]
  /**
   * The session query has not answered yet (`useSessions().isLoadingSessions`).
   * Without it a cold start flashed "No chats yet" before the list arrived.
   */
  isLoadingSessions?: boolean
  activeSessionId: string | null
  /**
   * Open a conversation the user picked — the shell also puts the drawer away,
   * unless it answers `false`: the conversation cannot be opened, and the list
   * stays for the reader to pick another. The row comes along when it is not
   * one of `sessions`.
   */
  onSelect: (id: string, session?: ChatSession) => boolean | void
  /**
   * Switch the open conversation without putting the drawer away: the row
   * actions' "open what takes its place" after archiving or deleting the open
   * conversation, and an archive undo reopening it. The user is still working
   * in the list then. Absent → `onSelect`.
   */
  onSelectInPlace?: (id: string) => boolean | void
  /**
   * A group chat's "+": its welcome, where the first message starts the
   * conversation in that group chat (ADR-0270 §5). The shell also puts the
   * drawer away.
   */
  onNewTeamConversation: (teamId: string) => void
  onDelete: (id: string) => void | Promise<void>
  onRename: (id: string, title: string) => void | Promise<void>
  onArchive: (id: string) => void | Promise<void>
  onUnarchive: (id: string) => void | Promise<void>
  /** `useSessions().bulkSetPinned` — the one pin writer both shells use. */
  onSetPinned: (ids: readonly string[], pinned: boolean) => void | Promise<void>
  /** `useSessions().assignToFolder`; `null` takes the conversation out of its folder. */
  onAssignToFolder: (sessionId: string, folderId: string | null) => void | Promise<void>
  /*
   * The selection's writers (`useSessions().bulk*`). Each verb the bulk bar
   * offers needs its writer; an absent one leaves the verb off the bar.
   */
  onBulkDelete?: (ids: readonly string[]) => void | Promise<void>
  onBulkArchive?: (ids: readonly string[]) => void | Promise<void>
  onBulkUnarchive?: (ids: readonly string[]) => void | Promise<void>
  onBulkAssignToFolder?: (ids: readonly string[], folderId: string | null) => void | Promise<void>
  /** Conversation folders (display, collapse, and "Move to folder"). */
  folders?: readonly SessionFolder[]
  /**
   * Live turn state per conversation (`useSessionRunStatusMap`): the row
   * glyphs and the `running` quick filter both read it, as on the desktop
   * sidebar. Absent → no conversation is shown as running.
   */
  runStatusById?: ReadonlyMap<string, ChatStatus>
  /**
   * Branch a whole conversation (`branchWholeConversation`); the list opens
   * the branch. Absent, the row sheet offers no Branch.
   */
  onBranch?: (id: string) => Promise<ChatSession | null>
}

/** Maps a date bucket to its `mobile.home` label key. */
const BUCKET_LABEL_KEY: Record<DateBucket, string> = {
  today: "bucketToday",
  yesterday: "bucketYesterday",
  prev7: "bucketPrev7",
  prev30: "bucketPrev30",
  older: "bucketOlder",
}

const NO_FOLDERS: readonly SessionFolder[] = []
const NO_IDS: ReadonlySet<string> = new Set()
const SKELETON_ROWS = 6

/** Selection mode: the view it was started in and what is selected. */
interface ListSelection {
  view: ChannelListView
  ids: ReadonlySet<string>
}

export function MobileChannelList(props: MobileChannelListProps) {
  // The shell provides the source from outside the drawer so it survives the
  // drawer closing. Rendered anywhere else (Storybook, an isolated test), the
  // list brings its own.
  const source = useOptionalMobileChannelListSource()
  if (source) return <MobileChannelListBody {...props} />
  return (
    <MobileChannelListStandaloneSource>
      <MobileChannelListBody {...props} />
    </MobileChannelListStandaloneSource>
  )
}

function MobileChannelListBody({
  sessions,
  isLoadingSessions = false,
  activeSessionId,
  onSelect,
  onSelectInPlace,
  onNewTeamConversation,
  onDelete,
  onRename,
  onArchive,
  onUnarchive,
  onSetPinned,
  onAssignToFolder,
  onBulkDelete,
  onBulkArchive,
  onBulkUnarchive,
  onBulkAssignToFolder,
  folders = NO_FOLDERS,
  runStatusById,
  onBranch,
}: MobileChannelListProps) {
  const t = useTranslations("mobile.home")
  // List vocabulary shared with the desktop sidebar, and the archive's own.
  const tList = useTranslations("desktop.channelList")
  const tArchive = useTranslations("conversations.archive.empty")
  const tArchiveScope = useTranslations("conversations.archive")
  const router = useRouter()
  const {
    characters,
    teams,
    sessionStates,
    query,
    hasSearchText,
    clearSearch,
    contentSearch,
    scrollMemory,
  } = useMobileChannelListSource()

  const exposedSessions = useMemo(() => filterExposedSessions(sessions, "main-list"), [sessions])
  const timeZone = useTimeZone()
  const dayNow = useConversationDayClock(timeZone)
  const sessionsById = useMemo(
    () => new Map(exposedSessions.map((session) => [session.id, session])),
    [exposedSessions]
  )

  // Active ⇄ Archived view + folder collapse — read straight from the persisted
  // UI store (shared with the desktop sidebar) so the choice survives reloads.
  // Straight, not mirrored: a local copy seeded once at mount could not see the
  // other surface — or the reveal ladder below — move the view, and wrote its
  // stale value back over theirs.
  const view = useUIStore((s) => s.channelListView)
  const setView = useUIStore((s) => s.setChannelListView)
  // A view switch the user asked for is counted, as on the desktop sidebar.
  // The reveal ladder below moves the view through the raw setter: bringing a
  // just-created conversation into sight is not the user choosing a view.
  const changeView = useCallback(
    (next: ChannelListView) => {
      if (next === view) return
      setView(next)
      void trackConversationViewChanged(next)
    },
    [view, setView]
  )
  const persistedCollapsed = useUIStore((s) => s.collapsedFolderIds)
  const toggleFolder = useUIStore((s) => s.toggleCollapsedFolder)
  const collapsedFolderIds = useMemo<ReadonlySet<string>>(
    () => new Set(persistedCollapsed),
    [persistedCollapsed]
  )
  const groupCollapseOverrides = useUIStore((s) => s.groupCollapseOverrides)
  const setGroupCollapsed = useUIStore((s) => s.setGroupCollapsed)

  // Behavior preferences (Settings → Conversation → sidebar), shared with the
  // desktop sidebar. Absent settings fall back to the same defaults it uses.
  const sidebarSettings = useSettingsStore((s) => s.settings?.conversationSidebar)
  const defaultModel = useSettingsStore((s) => s.settings?.defaultModel)
  const defaultProvider = useSettingsStore((s) => s.settings?.defaultProvider)
  const autoRouting = useSettingsStore((s) => s.settings?.autoRouting)
  const { sessionRuntimeRefs, defaultRuntimeRef, agentNameOf, agentDefaultOf } =
    useSessionModelLanes()
  const density: ConversationSidebarDensity = sidebarSettings?.density ?? "comfortable"
  const showPreview = sidebarSettings?.showPreview ?? false
  const showTimestamps = sidebarSettings?.showTimestamps ?? true
  const showCustomIcons = sidebarSettings?.showCustomIcons ?? true
  const groupBy = resolveConversationGroupBy(sidebarSettings)
  const showUnreadBadges = sidebarSettings?.showUnreadBadges !== false
  const searchOptions = useMemo(
    () => resolveConversationSearchOptions(sidebarSettings),
    [sidebarSettings]
  )
  const metadataFields = useMemo(
    () => resolveConversationSidebarMetadata(sidebarSettings),
    [sidebarSettings]
  )
  // The mobile list has no optimistic copy of the settings: each patch is
  // merged into the stored ones when its turn to be written comes.
  const saveSidebarSettings = useCallback(
    (patch: ConversationSidebarPatch) =>
      void enqueueConversationSidebarWrite((current) =>
        resolveConversationSidebarPatch(patch, current)
      ),
    []
  )

  const characterById = useMemo(() => {
    const map = new Map<string, Character>()
    for (const character of characters) map.set(character.id, character)
    return map
  }, [characters])
  const teamById = useMemo(() => {
    const map = new Map<string, Team>()
    for (const team of teams) map.set(team.id, team)
    return map
  }, [teams])
  // `unreadIds` feeds the unread filter/sort and must stay independent of the
  // badge display setting — hiding a badge is a display choice, not a claim
  // that nothing is unread.
  const unreadCountById = useMemo(() => {
    const map = new Map<string, number>()
    for (const state of sessionStates) {
      if (state.unreadCount > 0) map.set(state.sessionId, state.unreadCount)
    }
    return map
  }, [sessionStates])
  const unreadIds = useMemo<ReadonlySet<string>>(
    () => new Set(unreadCountById.keys()),
    [unreadCountById]
  )
  const runningIds = useMemo(() => inFlightIdSet(runStatusById), [runStatusById])
  // What needs you and what is working, lifted above Pinned (ADR-0270 §4).
  const attention = useConversationAttention()
  const rowAttention = useMemo(() => conversationRowAttention(attention), [attention])

  // Group axes the pure model can't resolve on its own.
  const projects = useProjectStore((s) => s.projects)
  const activeProjectId = useProjectStore((s) => s.activeProjectId)
  const { groups: workspaceGroups, byId: workspaceNameById } = useWorkspaceNames()
  const agentGroups = useMemo(
    () => characters.map((c) => ({ id: c.id, name: c.name })),
    [characters]
  )
  const teamGroups = useMemo(() => teams.map((team) => ({ id: team.id, name: team.name })), [teams])

  const searching = query.trim().length > 0
  // The message each conversation matched in, as on the desktop sidebar: a row
  // listed only for its content shows that excerpt and opens at that message.
  const contentHits = useMemo(
    () =>
      searchOptions.content && searching
        ? contentHitsBySession(contentSearch.results)
        : NO_CONTENT_HITS,
    [searchOptions.content, searching, contentSearch.results]
  )
  const contentMatchIds = useMemo<ReadonlySet<string>>(
    () => new Set(contentHits.keys()),
    [contentHits]
  )
  // A content query resolves a beat after the title hits; until it settles the
  // result set is incomplete and the list must not claim there is nothing.
  const contentPending = searchOptions.content && contentSearch.loading && searching
  const contentTruncated =
    contentSearch.moreOlderHistory ||
    contentSearch.indexIncomplete ||
    contentSearch.error !== null
  const contentFailed = searchOptions.content && contentSearch.error !== null

  // Sort, quick filters and saved presets are shared with the desktop sidebar —
  // one controller over the same settings blob and UI-store slice — so a phone
  // and a desktop looking at the same profile agree about which conversations
  // exist and in what order.
  // What the list *browses*, as on the desktop sidebar: the active workspace,
  // unless the grouping is by workspace. A search told to reach every
  // workspace loads them all (`needsCrossWorkspaceSessions`), but that reach is
  // the query's — with nothing typed the list and its counts stay here.
  const browseWorkspaceId = groupBy === "workspace" ? null : (activeProjectId ?? null)
  // Whose rows need no workspace name. Search results are one flat list, so
  // there a list grouped by workspace has no header left to say whose a row is:
  // the active workspace is home.
  const homeWorkspaceId = searching ? (activeProjectId ?? null) : browseWorkspaceId
  const browsedSessions = useMemo(
    () =>
      browseWorkspaceId
        ? exposedSessions.filter((s) => inBrowsedWorkspace(s, browseWorkspaceId))
        : exposedSessions,
    [exposedSessions, browseWorkspaceId]
  )
  // What the filters choose among: the rows on this side of the archive split,
  // or everything a typed query may reach.
  const filterableSessions = useMemo(
    () =>
      conversationReach(exposedSessions, {
        query,
        view,
        browseWorkspaceId,
        activeWorkspaceId: activeProjectId,
        searchIncludesArchived: searchOptions.includeArchived,
        searchIncludesAllWorkspaces: searchOptions.workspace === "all",
      }).pool,
    [exposedSessions, query, view, browseWorkspaceId, activeProjectId, searchOptions]
  )
  // Every archived conversation the list browses (the active workspace, or
  // every workspace when the list is grouped by them): the Archived tab's
  // count and what "Empty archive…" deletes. Counted before search and
  // filters, and not from the rendered rows: a collapsed group or the window
  // must not make "everything" mean "what is on screen".
  const archivedSessions = useMemo(
    () => browsedSessions.filter((s) => s.archivedAt != null && s.kind !== "subagent"),
    [browsedSessions]
  )
  const filterController = useConversationFilterController({
    sessions: filterableSessions,
    workspaces: workspaceGroups,
    // Folders are frozen inside the archive (ADR-0213): the archived view has
    // no folder sections, so it offers no Folder facet either.
    folders: view === "archived" ? NO_FOLDERS : folders,
    characters,
    teams: teamGroups,
    sidebarSettings,
    saveSidebarSettings,
  })
  const { filters, activeFilters, sortBy, filterContext } = filterController
  const resetConversationFilters = filterController.actions.reset

  // Shared grouping model: pinned → folders → the chosen axis, or a flat result
  // list while searching (mirrors the desktop sidebar via the same headless hook).
  const {
    sections,
    total,
    viewEmpty,
    filteredCount,
    visibleCount,
    activeFilterCount,
    orderedIds,
    contentOnlyIds,
  } = useConversationListModel({
    // Date buckets and row stamps judged by one clock in the formatter's zone,
    // as on the desktop sidebar: the list's "Today" and a row's clock face can
    // never disagree, and both roll over at the user's midnight.
    now: dayNow,
    timeZone,
    sessions: exposedSessions,
    folders: view === "archived" ? undefined : folders,
    query,
    view,
    collapsedFolderIds,
    groupBy,
    sortBy,
    filters,
    unreadIds,
    runningIds: filters.running ? runningIds : undefined,
    filterContext,
    workspaces: workspaceGroups,
    agents: agentGroups,
    teams: teamGroups,
    activeWorkspaceId: activeProjectId,
    groupCollapseOverrides,
    // A group chat keeps its header, and so its "+", with nothing under it
    // (every conversation pinned, filed or waiting above, or none at all), as
    // in the desktop sidebar's tree.
    emitEmptyGroups: groupBy === "team" && view === "active",
    contentMatchIds,
    searchIncludesArchived: searchOptions.includeArchived,
    browseWorkspaceId,
    searchIncludesAllWorkspaces: searchOptions.workspace === "all",
    liveBand: attention,
  })

  // Same contract as the desktop sidebar: a conversation that was just created
  // has to be visible here. The narrowing state (Archived view, the search
  // field, quick filters, a folded section) is persisted and would otherwise
  // leave the new chat open in the pane with no row to show for it.
  const revealListed = useCallback((id: string) => sessionsById.has(id), [sessionsById])
  // `orderedIds` is the model's own flattened render order, already excluding
  // the members of a collapsed folder or group — the same array the desktop
  // sidebar asks.
  const revealVisible = useCallback((id: string) => orderedIds.includes(id), [orderedIds])
  const revealSteps = useCallback(
    (id: string): ConversationRevealStep[] => {
      const holder = sections.find(
        (section) =>
          (section.kind === "folder" || section.kind === "group") &&
          section.collapsed &&
          section.sessions.some((session) => session.id === id)
      )
      // The view the row lives in: a conversation reached from ⌘K may be
      // archived (a new one never is).
      const targetView: ChannelListView =
        sessionsById.get(id)?.archivedAt != null ? "archived" : "active"
      return [
        { active: view !== targetView, undo: () => setView(targetView) },
        { active: hasSearchText, undo: clearSearch },
        { active: activeFilterCount > 0, undo: resetConversationFilters },
        {
          active: holder != null,
          undo: () => {
            if (holder?.kind === "folder") toggleFolder(holder.folder.id)
            else if (holder?.kind === "group")
              setGroupCollapsed(conversationSectionKey(holder), false)
          },
        },
      ]
    },
    [
      sections,
      sessionsById,
      view,
      setView,
      hasSearchText,
      clearSearch,
      activeFilterCount,
      resetConversationFilters,
      toggleFolder,
      setGroupCollapsed,
    ]
  )
  useConversationReveal({
    activeSessionId,
    listed: revealListed,
    visible: revealVisible,
    steps: revealSteps,
  })

  // ---- Narrowed-to-nothing exits ------------------------------------------

  // The words go to the command palette, which searches every conversation's
  // history. From the archive they stay in the archive (`is:archived`).
  const searchEverywhere = useCallback(() => {
    requestCommandPalette({
      query: everywhereSearchQuery(query, { multipleWorkspaces: projects.length > 1 }),
      scope: "chats",
    })
  }, [query, projects.length])
  const widenSearch = useCallback(
    (patch: Partial<ResolvedConversationSearchOptions>) => {
      saveSidebarSettings((current) => ({
        search: { ...resolveConversationSearchOptions(current), ...patch },
      }))
    },
    [saveSidebarSettings]
  )
  // Each axis the search scope leaves closed, offered as one tap — the same
  // rule as the desktop sidebar.
  const searchWidenings = useMemo<SearchWidening[]>(() => {
    const out: SearchWidening[] = []
    if (!searchOptions.content) out.push({ key: "content", patch: { content: true } })
    // The archived view already searches the archive.
    if (!searchOptions.includeArchived && view === "active") {
      out.push({ key: "archived", patch: { includeArchived: true } })
    }
    if (searchOptions.workspace === "current" && projects.length > 1) {
      out.push({ key: "workspaces", patch: { workspace: "all" } })
    }
    return out
  }, [searchOptions, view, projects.length])
  // A search that reaches past the archive split lists both kinds; the
  // archived rows are marked then.
  const mixedKinds = searching && searchOptions.includeArchived
  // Where "Empty archive…" reaches: the workspace the list browses, or every
  // workspace when the list is grouped by them.
  const archiveScopeLabel = browseWorkspaceId
    ? workspaceNameById.get(browseWorkspaceId)
    : browsedUnreadScope(groupBy, searchOptions, activeProjectId).kind === "all-workspaces"
      ? tArchiveScope("scopeAllWorkspaces")
      : undefined

  const items = useMemo(
    () =>
      buildMobileChannelListItems({
        sections,
        narrowed: searching || activeFilterCount > 0,
        truncated: contentTruncated && searching,
        contentFailed: contentFailed && searching,
        pending: filteredCount === 0 && contentPending,
        empty: filteredCount === 0 && !contentPending,
      }),
    [
      sections,
      searching,
      activeFilterCount,
      contentTruncated,
      contentFailed,
      filteredCount,
      contentPending,
    ]
  )

  // ---- Row state and actions ---------------------------------------------

  const [actionsId, setActionsId] = useState<string | null>(null)
  const [deleteId, setDeleteId] = useState<string | null>(null)
  const [handoffId, setHandoffId] = useState<string | null>(null)
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [emptyArchiveOpen, setEmptyArchiveOpen] = useState(false)
  // "Move to workspace" for a selection, as the desktop sidebar offers it.
  const workspaceMove = useBulkMoveSessionWorkspace()
  const actionsSession = actionsId ? (sessionsById.get(actionsId) ?? null) : null
  const deleteSession = deleteId ? (sessionsById.get(deleteId) ?? null) : null
  const handoffSession = handoffId ? (sessionsById.get(handoffId) ?? null) : null
  const renaming = renamingId && sessionsById.has(renamingId) ? renamingId : null

  // ---- Selection -------------------------------------------------------------

  // `null` = not selecting. The selection belongs to the view it was started
  // in: switching views (a tab, the empty archive's way back, the reveal
  // ladder, another surface) ends it, adjusted during render so no frame shows
  // one view's selection over the other's rows.
  const [selection, setSelection] = useState<ListSelection | null>(null)
  if (selection && selection.view !== view) setSelection(null)
  const selecting = selection !== null && selection.view === view
  // What is selected and still listed: a row deleted or moved out of this
  // list's sessions elsewhere drops out of the count and the writes.
  const selectedIds = useMemo<ReadonlySet<string>>(() => {
    if (!selection || selection.view !== view) return NO_IDS
    const live = [...selection.ids].filter((id) => sessionsById.has(id))
    return live.length === selection.ids.size ? selection.ids : new Set(live)
  }, [selection, view, sessionsById])
  const startSelecting = useCallback(
    (firstId?: string) =>
      setSelection({ view, ids: firstId ? new Set([firstId]) : new Set<string>() }),
    [view]
  )
  const toggleSelected = useCallback(
    (id: string) =>
      setSelection((current) => {
        const ids = new Set(current && current.view === view ? current.ids : [])
        if (ids.has(id)) ids.delete(id)
        else ids.add(id)
        return { view, ids }
      }),
    [view]
  )
  const clearSelection = useCallback(() => setSelection(null), [])
  // Every row of the view — the model's whole order, not the rows the window
  // happens to have mounted.
  const selectAll = useCallback(
    () => setSelection({ view, ids: new Set(orderedIds) }),
    [view, orderedIds]
  )
  const deselectAll = useCallback(() => setSelection({ view, ids: new Set<string>() }), [view])

  // Escape leaves selection mode — and only that: the drawer stays open. The
  // listener runs on `window` in the capture phase, ahead of the drawer's own
  // Escape handling (Radix listens on the document), and marks the event
  // handled so the drawer does not also close. A key from a dialog opened over
  // the list (the bulk delete confirm, the row sheet) or from a text field is
  // left to its owner.
  const rootRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!selecting) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return
      const target = event.target
      const root = rootRef.current
      if (!root || !(target instanceof Node) || !root.contains(target)) return
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable || target.tagName === "INPUT" || target.tagName === "TEXTAREA")
      ) {
        return
      }
      event.preventDefault()
      setSelection(null)
    }
    window.addEventListener("keydown", onKeyDown, true)
    return () => window.removeEventListener("keydown", onKeyDown, true)
  }, [selecting])

  // ---- Write boundary ------------------------------------------------------

  // The row actions open a conversation on three paths: the row that takes
  // the open one's place after it is archived or deleted, the open one again
  // when an archive is undone, and a fresh branch. The first two happen while
  // the user is working in the list, so the drawer must stay open
  // (`onSelectInPlace`); a branch is a new conversation the user asked to see,
  // so it navigates (`onSelect`, which puts the drawer away). The branch is
  // told apart by its id: the branch writer below records the row it created,
  // and the hook opens exactly that id once the write lands.
  const navigation = useRef({ onSelect, onSelectInPlace })
  useEffect(() => {
    navigation.current = { onSelect, onSelectInPlace }
  })
  const createdBranchId = useRef<string | null>(null)
  const branchWriter = useMemo(
    () =>
      onBranch
        ? async (id: string) => {
            const branch = await onBranch(id)
            createdBranchId.current = branch?.id ?? null
            return branch
          }
        : undefined,
    [onBranch]
  )
  const openFromRowActions = useCallback((id: string) => {
    const { onSelect: open, onSelectInPlace: openInPlace } = navigation.current
    if (createdBranchId.current === id) {
      createdBranchId.current = null
      open(id)
      return
    }
    ;(openInPlace ?? open)(id)
  }, [])

  // Every row write goes through the list boundary the desktop sidebar uses
  // (`useConversationRowActions`): the same lock refusal, failure and success
  // toasts, archive undo, telemetry — and deleting or archiving the open
  // conversation opens the one that takes its place.
  const { rowActions, extraActions, exportSessionId, closeExport } = useConversationRowActions({
    onDelete,
    onRename,
    onTogglePinned: (id, pinned) => onSetPinned([id], pinned),
    onArchive,
    onUnarchive,
    onAssignToFolder,
    onBulkDelete,
    onBulkSetPinned: (ids, pinned) => onSetPinned(ids, pinned),
    onBulkArchive,
    onBulkUnarchive,
    onBulkAssignToFolder,
    onBranch: branchWriter,
    resolveSessions: (ids) => ids.flatMap((id) => sessionsById.get(id) ?? []),
    getRenderedOrder: () => orderedIds,
    activeSessionId,
    onSelect: openFromRowActions,
  })
  const exportSession = exportSessionId ? (sessionsById.get(exportSessionId) ?? null) : null

  const confirmDelete = useCallback(
    (session: ChatSession) => {
      setDeleteId(null)
      void rowActions.onDelete(session.id)
    },
    [rowActions]
  )
  const commitRename = useCallback(
    (id: string, title: string) => {
      setRenamingId(null)
      void rowActions.onRename(id, title)
    },
    [rowActions]
  )

  // Rows get id-taking callbacks whose identity never changes, read through a
  // ref that is refreshed after every commit. A callback that closed over the
  // session map would change on every session write and re-render every
  // memoized row on screen for a change to one of them.
  const openRow = useOpenContentHit({ onSelect, hits: contentHits, contentOnlyIds })
  const latest = useRef({ openRow, sessionsById, rowActions, commitRename, selecting, toggleSelected })
  useEffect(() => {
    latest.current = { openRow, sessionsById, rowActions, commitRename, selecting, toggleSelected }
  })
  // A tap opens the conversation — or, while selecting, flips its check.
  const handleRowSelect = useCallback((id: string) => {
    if (latest.current.selecting) latest.current.toggleSelected(id)
    else latest.current.openRow(id)
  }, [])
  // One that needs the reader but is not in this list (`NeedsYouElsewhere`).
  const openElsewhere = useCallback(
    (session: ChatSession) => void onSelect(session.id, session),
    [onSelect]
  )
  const handleOpenActions = useCallback((id: string) => setActionsId(id), [])
  const handleSwipeAction = useCallback((id: string, action: MobileChannelSwipeActionId) => {
    const session = latest.current.sessionsById.get(id)
    if (!session) return
    if (action === "more") setActionsId(id)
    else if (action === "delete") setDeleteId(id)
    else if (action === "pin") void latest.current.rowActions.onTogglePinned?.(id, !session.pinned)
    else if (session.archivedAt != null) void latest.current.rowActions.onUnarchive?.(id)
    else void latest.current.rowActions.onArchive?.(id)
  }, [])
  const handleCommitRename = useCallback(
    (id: string, title: string) => latest.current.commitRename(id, title),
    []
  )
  const handleCancelRename = useCallback(
    (id: string) => setRenamingId((current) => (current === id ? null : current)),
    []
  )

  // ---- Rendering -----------------------------------------------------------

  const groupAxis: ConversationGroupAxis | null =
    !searching && (groupBy === "workspace" || groupBy === "agent" || groupBy === "team")
      ? groupBy
      : null
  const rowSettings = useMemo<MobileChannelRowSettings>(
    () => ({
      density,
      showPreview,
      showTimestamps,
      showCustomIcons,
      metadataFields,
      defaultModel,
      defaultProvider,
      autoRouting,
      defaultRuntimeRef,
      agentNameOf,
      agentDefaultOf,
      groupAxis,
    }),
    [
      density,
      showPreview,
      showTimestamps,
      showCustomIcons,
      metadataFields,
      defaultModel,
      defaultProvider,
      autoRouting,
      defaultRuntimeRef,
      agentNameOf,
      agentDefaultOf,
      groupAxis,
    ]
  )

  const actionsHintId = useId()
  const archived = view === "archived"

  const renderItem = useCallback(
    (item: MobileChannelListItem): ReactNode => {
      switch (item.kind) {
        case "notice":
          if (item.notice === "contentFailed") {
            return (
              <p
                className="px-4 pt-2 pb-1 text-center text-[11px] text-destructive"
                role="status"
                data-testid="mobile-channel-search-content-failed"
              >
                {t("searchContentFailed")}
              </p>
            )
          }
          if (item.notice === "truncated") {
            return (
              <p
                className="px-4 pt-2 pb-1 text-center text-[11px] text-muted-foreground"
                role="status"
                data-testid="mobile-channel-search-truncated"
              >
                {t("searchTruncated")}
              </p>
            )
          }
          if (item.notice === "pending") {
            // Message hits land a beat after the title hits. Saying "nothing
            // matched" here and then filling the list contradicts itself.
            return (
              <p
                className="px-4 py-8 text-center text-xs text-muted-foreground"
                role="status"
                data-testid="mobile-channel-search-pending"
              >
                {t("searchingMessages")}
              </p>
            )
          }
          return (
            // The shared empty states (`conversation-list-empty-state.tsx`),
            // their buttons raised to the 44px touch floor. An empty list is
            // one line pointing at the top bar's ✎, the phone's way to start a
            // conversation (ADR-0270 §5, §12); an empty archive offers the way
            // back; a view that a search or the filters narrowed to nothing
            // offers one exit per cause.
            <div
              className="[&_button]:min-h-11"
              data-testid="mobile-channel-empty"
              data-empty-kind={viewEmpty ? "view" : "narrowed"}
            >
              {viewEmpty ? (
                archived ? (
                  <ConversationListEmptyState
                    archived
                    team={false}
                    onShowActive={() => changeView("active")}
                    className="min-h-0 py-8"
                  />
                ) : (
                  <p
                    className="px-6 py-8 text-center text-xs text-muted-foreground"
                    data-testid="mobile-channel-empty-line"
                  >
                    {t("emptyLine")}
                  </p>
                )
              ) : (
                <ConversationNarrowedEmptyState
                  query={query.trim()}
                  activeFilters={activeFilters}
                  onClearFilters={resetConversationFilters}
                  onClearSearch={clearSearch}
                  onSearchEverywhere={searchEverywhere}
                  widenings={searchWidenings}
                  onWiden={widenSearch}
                />
              )}
            </div>
          )
        case "folder-empty":
          return (
            <p
              className="py-2 pr-3 pl-10 text-xs text-muted-foreground"
              data-testid={`mobile-channel-folder-empty-${item.folderId}`}
            >
              {t("folderEmpty")}
            </p>
          )
        case "header":
          return (
            <SectionHeader
              item={item}
              label={sectionLabel(item, t)}
              countLabel={t("sectionCount", { count: item.count })}
              onToggleFolder={toggleFolder}
              onToggleGroup={setGroupCollapsed}
              // Not in the archive: it starts nothing there, as on desktop.
              onNewInGroup={archived ? undefined : onNewTeamConversation}
            />
          )
        case "row": {
          const session = item.session
          return (
            <MobileChannelRow
              session={session}
              active={session.id === activeSessionId}
              unread={showUnreadBadges ? (unreadCountById.get(session.id) ?? 0) : 0}
              contentMatch={contentOnlyIds.has(session.id)}
              contentSnippet={
                contentOnlyIds.has(session.id) ? contentHits.get(session.id)?.snippet : undefined
              }
              runStatus={runStatusById?.get(session.id)}
              character={session.characterId ? characterById.get(session.characterId) : undefined}
              team={session.teamId ? teamById.get(session.teamId) : undefined}
              workspaceName={session.projectId ? workspaceNameById.get(session.projectId) : undefined}
              foreignWorkspace={!inBrowsedWorkspace(session, homeWorkspaceId)}
              runtimeRef={recordedRuntimeRef(sessionRuntimeRefs, session.id)}
              settings={rowSettings}
              markArchived={mixedKinds}
              selecting={selecting}
              selected={selectedIds.has(session.id)}
              renaming={renaming === session.id}
              actionsHintId={actionsHintId}
              onSelect={handleRowSelect}
              onOpenActions={handleOpenActions}
              onSwipeAction={handleSwipeAction}
              onCommitRename={handleCommitRename}
              onCancelRename={handleCancelRename}
              now={dayNow}
            />
          )
        }
      }
    },
    [
      t,
      query,
      viewEmpty,
      activeFilters,
      archived,
      changeView,
      clearSearch,
      searchEverywhere,
      searchWidenings,
      widenSearch,
      mixedKinds,
      selecting,
      selectedIds,
      resetConversationFilters,
      toggleFolder,
      setGroupCollapsed,
      onNewTeamConversation,
      activeSessionId,
      showUnreadBadges,
      unreadCountById,
      contentOnlyIds,
      contentHits,
      runStatusById,
      characterById,
      teamById,
      workspaceNameById,
      homeWorkspaceId,
      sessionRuntimeRefs,
      rowSettings,
      renaming,
      actionsHintId,
      handleRowSelect,
      handleOpenActions,
      handleSwipeAction,
      handleCommitRename,
      handleCancelRename,
      dayNow,
    ]
  )

  const estimateSize = useCallback(
    (item: MobileChannelListItem) => estimateItemSize(item, rowSettings),
    [rowSettings]
  )

  return (
    <div
      // `min-w-0` + `flex-1`: this column sits in a flex row beside the guild
      // rail and must take the width it is given, not its content's.
      ref={rootRef}
      className="flex h-full min-h-0 w-full min-w-0 flex-1 flex-col"
      data-testid="mobile-channel-list"
      data-selecting={selecting ? "true" : undefined}
    >
      <div className="flex shrink-0 flex-col gap-1 border-b border-border px-3 pt-2 pb-1">
        <div className="flex min-w-0 items-center gap-2">
          {/* No "+" here: the top bar's ✎ starts a conversation, a group
            chat's own "+" starts one there, and joining by invitation is in
            the command palette (ADR-0270 §5, §12). */}
          <MobileChannelSearchField />
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                aria-label={t("listActions")}
                data-testid="mobile-channel-list-menu"
                className="size-11 shrink-0"
              >
                <MoreHorizontalIcon className="size-5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-52">
              {selecting ? null : (
                <DropdownMenuItem
                  className="min-h-11"
                  disabled={isLoadingSessions || orderedIds.length === 0}
                  onSelect={() => startSelecting()}
                  data-testid="mobile-channel-select"
                >
                  <ListChecksIcon className="size-4" />
                  {tList("selectConversations")}
                </DropdownMenuItem>
              )}
              {/* The full manager (ADR-0213), on the tab this list shows. */}
              <DropdownMenuItem
                className="min-h-11"
                onSelect={() => router.push(conversationManagerHref(view))}
                data-testid="mobile-channel-manage"
              >
                <HistoryIcon className="size-4" />
                {tList("manageConversations")}
              </DropdownMenuItem>
              {/* The header's "+" for every group chat, whatever the list is
                  grouped by or narrowed to. Not in the archive: it starts
                  nothing there, as on the headers. */}
              {!archived && teams.length > 0 ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
                    {tList("newGroupConversation")}
                  </DropdownMenuLabel>
                  {teams.map((team) => (
                    <DropdownMenuItem
                      key={team.id}
                      className="min-h-11"
                      onSelect={() => onNewTeamConversation(team.id)}
                      data-testid={`mobile-channel-new-in-group-${team.id}`}
                    >
                      <UsersIcon className="size-4" style={{ color: avatarColor(team) }} />
                      <span className="truncate">{team.name}</span>
                    </DropdownMenuItem>
                  ))}
                </>
              ) : null}
              {archived ? (
                <DropdownMenuItem
                  className="min-h-11"
                  variant="destructive"
                  disabled={archivedSessions.length === 0}
                  // Deferred so the menu can hand focus back before the
                  // dialog takes it.
                  onSelect={() => setTimeout(() => setEmptyArchiveOpen(true), 0)}
                  data-testid="mobile-channel-empty-archive"
                >
                  <Trash2Icon className="size-4" />
                  {tArchive("action")}
                </DropdownMenuItem>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        <div className="flex min-w-0 items-center gap-1">
          <ViewTabs view={view} onChange={changeView} archivedCount={archivedSessions.length} />
          {/* Same pair as the desktop sidebar, in the same order: reach, then
              narrowing. */}
          <ConversationSearchScopeControl
            model={filterController}
            triggerClassName="size-11 shrink-0"
            testId="mobile-channel-search-scope"
            view={view}
          />
          <ConversationFilterMenu
            model={filterController}
            triggerClassName="size-11"
            testId="mobile-channel-filter"
          />
        </div>
        <MobilePinnedViews model={filterController} />
      </div>

      <ConversationFilterChips
        model={filterController}
        // Rows on screen, not rows that survived the filters — same contract as
        // the desktop sidebar.
        shown={visibleCount}
        total={total}
        pinnedViewsShown
        className="shrink-0 border-b border-border px-3 py-1.5"
        testId="mobile-channel-filter-chips"
      />

      {isLoadingSessions ? null : (
        <NeedsYouElsewhere
          needsYou={attention.needsYou}
          shownIds={orderedIds}
          onOpen={openElsewhere}
          className="shrink-0 border-b border-border px-1"
          triggerClassName="h-11"
          itemClassName="min-h-11 justify-center"
          testId="mobile-channel-needs-you-elsewhere"
        />
      )}

      <p id={actionsHintId} className="sr-only">
        {selecting ? t("selectionRowHint") : t("rowActionsHint")}
      </p>

      <LoadingRegion
        loading={isLoadingSessions}
        label={t("loadingChats")}
        className="flex min-h-0 flex-1 flex-col"
        fallback={<ChannelListSkeleton density={density} />}
      >
        {isLoadingSessions ? null : (
          <VirtualItems
            items={items}
            renderItem={renderItem}
            estimateSize={estimateSize}
            scrollMemory={scrollMemory}
            activeSessionId={activeSessionId}
            keepMountedId={renaming}
          />
        )}
      </LoadingRegion>

      {/* The selection's verbs, pinned to the foot of the drawer (which
          already reserves the home indicator). One labelled row that wraps,
          every control raised to the 44px touch floor. Each verb acts on the
          selected rows it applies to; a failed write keeps the selection. */}
      {selecting ? (
        <div
          className="shrink-0 border-t border-border bg-background px-2 py-1.5 [&_button]:min-h-11"
          data-testid="mobile-channel-bulk-bar"
        >
          <ChannelListBulkActions
            visible
            layout="bar"
            selected={selectedIds}
            orderedIds={orderedIds}
            sessions={exposedSessions}
            archived={archived}
            onDelete={rowActions.onBulkDelete}
            onSetPinned={rowActions.onBulkSetPinned}
            onArchive={rowActions.onBulkArchive}
            onUnarchive={rowActions.onBulkUnarchive}
            onMarkRead={rowActions.onBulkMarkRead}
            onMarkUnread={rowActions.onBulkMarkUnread}
            unreadIds={unreadIds}
            folders={folders}
            onMoveToFolder={rowActions.onBulkAssignToFolder}
            workspaceTargets={workspaceMove.workspaceTargets}
            onMoveToWorkspace={workspaceMove.offered ? workspaceMove.moveMany : undefined}
            movingWorkspace={workspaceMove.busy}
            onSelectAll={selectAll}
            // Folded sections stay out of it: the rows on screen.
            selectAllCovers="shown"
            onDeselectAll={deselectAll}
            onClear={clearSelection}
          />
        </div>
      ) : null}

      <MobileChannelRowActions
        session={actionsSession}
        unread={actionsSession ? (unreadCountById.get(actionsSession.id) ?? 0) : 0}
        attention={actionsSession ? rowAttention.get(actionsSession.id) : undefined}
        selected={actionsSession ? selectedIds.has(actionsSession.id) : false}
        onToggleSelection={(session) =>
          selecting ? toggleSelected(session.id) : startSelecting(session.id)
        }
        folders={folders}
        onClose={() => setActionsId(null)}
        onRename={(session) => setRenamingId(session.id)}
        onContinueOnDevice={(session) => setHandoffId(session.id)}
        onDelete={(session) => setDeleteId(session.id)}
        rowActions={rowActions}
        extraActions={extraActions}
      />
      <ConversationExportDialog session={exportSession} onClose={closeExport} />
      <EmptyArchiveDialog
        open={emptyArchiveOpen}
        onOpenChange={setEmptyArchiveOpen}
        sessions={archivedSessions}
        scopeLabel={archiveScopeLabel}
        onEmptied={clearSelection}
      />
      <ConversationDeleteConfirm
        session={deleteSession}
        onCancel={() => setDeleteId(null)}
        onConfirm={confirmDelete}
      />
      {/* Mounted only while open: the dialog holds live queries over paired
          devices, handoff tickets and the dispatch queue. */}
      {handoffSession ? (
        <ThreadHandoffSourceDialog
          session={handoffSession}
          open
          onOpenChange={(open) => {
            if (!open) setHandoffId(null)
          }}
        />
      ) : null}
    </div>
  )
}

function sectionLabel(
  item: Extract<MobileChannelListItem, { kind: "header" }>,
  t: (key: string) => string
): string {
  const section = item.section
  switch (section.kind) {
    case "needs-you":
      return t("needsYou")
    case "working":
      return t("working")
    case "pinned":
      return t("pinned")
    case "date":
      return t(BUCKET_LABEL_KEY[section.bucket])
    case "recent":
      return t("recent")
    case "search":
      return t("results")
    case "folder":
      return section.folder.name
    case "group":
      return section.group.id === UNGROUPED_ID
        ? t(CONVERSATION_UNGROUPED_LABEL_KEY[section.axis])
        : section.group.name
  }
}

/** Header test ids, kept from the sectioned list so the seams stay stable. */
function headerTestId(item: Extract<MobileChannelListItem, { kind: "header" }>): string {
  const section = item.section
  switch (section.kind) {
    case "needs-you":
      return "mobile-channel-needs-you"
    case "working":
      return "mobile-channel-working"
    case "pinned":
      return "mobile-channel-pinned"
    case "date":
      return `mobile-channel-bucket-${section.bucket}`
    case "recent":
      return "mobile-channel-recent"
    case "search":
      return "mobile-channel-results"
    case "folder":
      return `mobile-channel-folder-${section.folder.id}`
    case "group":
      return `mobile-channel-group-${item.sectionKey}`
  }
}

function SectionHeader({
  item,
  label,
  countLabel,
  onToggleFolder,
  onToggleGroup,
  onNewInGroup,
}: {
  item: Extract<MobileChannelListItem, { kind: "header" }>
  label: string
  countLabel: string
  onToggleFolder: (folderId: string) => void
  onToggleGroup: (key: string, collapsed: boolean) => void
  /** A group chat's "+" (ADR-0270 §5); absent → no "+" on any header. */
  onNewInGroup?: (teamId: string) => void
}) {
  const t = useTranslations("mobile.home")
  const section = item.section
  const count = (
    <>
      <span className="ml-auto shrink-0 pl-2 text-[11px] text-muted-foreground tabular-nums" aria-hidden>
        {item.count}
      </span>
      <span className="sr-only">{countLabel}</span>
    </>
  )
  const text = (
    <span className="min-w-0 truncate text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">
      {label}
    </span>
  )

  if (section.kind === "folder" || section.kind === "group") {
    const Icon = section.kind === "folder" ? FolderIcon : CONVERSATION_GROUP_AXIS_ICON[section.axis]
    const expanded = !section.collapsed
    // A group chat's header: every team group but the "Chats" bucket of
    // conversations that belong to none.
    const groupChatId =
      section.kind === "group" && section.axis === "team" && !isChatsScopeGroup(section)
        ? section.group.id
        : null
    const toggle = (
      <button
        type="button"
        onClick={() =>
          section.kind === "folder"
            ? onToggleFolder(section.folder.id)
            : onToggleGroup(item.sectionKey, !section.collapsed)
        }
        aria-expanded={expanded}
        data-testid={headerTestId(item)}
        className="flex min-h-11 w-full min-w-0 items-center gap-1.5 px-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset active:bg-accent/60"
      >
        <ChevronRightIcon
          aria-hidden
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none",
            expanded && "rotate-90"
          )}
        />
        <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        {text}
        {count}
      </button>
    )
    if (!groupChatId || !onNewInGroup) return toggle
    const newLabel = t("newConversationIn", { name: label })
    return (
      <div className="flex min-w-0 items-center pr-1">
        {toggle}
        <Button
          type="button"
          size="icon"
          variant="ghost"
          aria-label={newLabel}
          onClick={() => onNewInGroup(groupChatId)}
          data-testid={`mobile-channel-group-new-${groupChatId}`}
          className="size-11 shrink-0 text-muted-foreground"
        >
          <PlusIcon className="size-4" aria-hidden />
        </Button>
      </div>
    )
  }
  return (
    <h2
      className="flex h-8 min-w-0 items-end px-3 pb-1"
      data-testid={headerTestId(item)}
    >
      {text}
      {count}
    </h2>
  )
}

function ViewTabs({
  view,
  onChange,
  archivedCount,
}: {
  view: ChannelListView
  onChange: (next: ChannelListView) => void
  /** Archived conversations in the list's scope; counted on the tab once there are any. */
  archivedCount: number
}) {
  const t = useTranslations("mobile.home")
  const options: { value: ChannelListView; label: string; hint: string; Icon: typeof ArchiveIcon }[] =
    [
      {
        value: "active",
        label: t("viewTabActive"),
        hint: t("viewActive"),
        Icon: MessagesSquareIcon,
      },
      {
        value: "archived",
        label:
          archivedCount > 0
            ? t("viewTabArchivedCount", { count: archivedCount })
            : t("viewTabArchived"),
        hint: t("viewArchived"),
        Icon: ArchiveIcon,
      },
    ]
  const refs = useRef<Record<ChannelListView, HTMLButtonElement | null>>({
    active: null,
    archived: null,
  })
  return (
    <div
      role="radiogroup"
      aria-label={t("viewTabsLabel")}
      className="flex h-10 min-w-0 flex-1 items-center gap-0.5 rounded-lg bg-muted p-0.5"
      data-testid="mobile-channel-view-tabs"
      onKeyDown={(e) => {
        // Radio-group keys: the arrows move the choice and the focus together.
        if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) return
        e.preventDefault()
        const next: ChannelListView = view === "active" ? "archived" : "active"
        onChange(next)
        refs.current[next]?.focus()
      }}
    >
      {options.map(({ value, label, hint, Icon }) => {
        const checked = view === value
        return (
          <button
            key={value}
            ref={(el) => {
              refs.current[value] = el
            }}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={checked ? 0 : -1}
            title={hint}
            onClick={() => onChange(value)}
            data-testid={`mobile-channel-view-${value}`}
            className={cn(
              // Painted at 36px inside the 40px track; `touch-hit` extends the
              // hit area to the 44px floor on a touch screen.
              "touch-hit flex h-9 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-md px-2 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring",
              checked
                ? "bg-background text-foreground shadow-(--elevation-1)"
                : "text-muted-foreground active:bg-background/60"
            )}
          >
            <Icon className="size-3.5 shrink-0" aria-hidden />
            <span className="truncate">{label}</span>
          </button>
        )
      })}
    </div>
  )
}

function ChannelListSkeleton({ density }: { density: ConversationSidebarDensity }) {
  const compact = density === "compact"
  return (
    <div className="flex flex-col py-1" data-testid="mobile-channel-loading">
      {Array.from({ length: SKELETON_ROWS }, (_, index) => (
        <div
          key={index}
          className={cn("flex items-center gap-3 px-3", compact ? "h-11" : "h-14")}
        >
          <Skeleton className={cn("shrink-0 rounded-full", compact ? "size-8" : "size-10")} />
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <Skeleton className="h-3.5 w-3/5" />
            <Skeleton className="h-3 w-2/5" />
          </div>
        </div>
      ))}
    </div>
  )
}

/** First-paint size guess per item; real sizes are measured once mounted. */
function estimateItemSize(item: MobileChannelListItem, settings: MobileChannelRowSettings): number {
  switch (item.kind) {
    case "notice":
      return item.notice === "truncated" || item.notice === "contentFailed" ? 32 : 96
    case "folder-empty":
      return 32
    case "header":
      return item.section.kind === "folder" || item.section.kind === "group" ? 44 : 32
    case "row": {
      const compact = settings.density === "compact"
      let size = compact ? 44 : 56
      if (settings.metadataFields.length > 0) size += 16
      if (settings.showPreview && item.session.lastMessagePreview) size += 16
      return size
    }
  }
}

/**
 * The windowed scroll area. Its own component so a scroll frame re-renders the
 * positioned wrappers and nothing else: the rows inside are memoized, and the
 * list above does not observe the virtualizer.
 */
function VirtualItems({
  items,
  renderItem,
  estimateSize,
  scrollMemory,
  activeSessionId,
  keepMountedId,
}: {
  items: MobileChannelListItem[]
  renderItem: (item: MobileChannelListItem) => ReactNode
  estimateSize: (item: MobileChannelListItem) => number
  scrollMemory: MobileChannelScrollMemory
  activeSessionId: string | null
  /** A row that must stay mounted even when scrolled out of the window. */
  keepMountedId: string | null
}) {
  const scrollRef = useRef<HTMLDivElement>(null)
  // Where the drawer was left, read once per open.
  const [restored] = useState(() => scrollMemory.read())
  const keepMountedIndex = keepMountedId ? findRowIndex(items, keepMountedId) : -1
  // The row being renamed holds focus and an on-screen keyboard; unmounting it
  // because the keyboard shrank the viewport would drop the edit.
  const rangeExtractor = useCallback(
    (range: Range) => {
      const indexes = defaultRangeExtractor(range)
      if (keepMountedIndex < 0 || indexes.includes(keepMountedIndex)) return indexes
      return [...indexes, keepMountedIndex].sort((a, b) => a - b)
    },
    [keepMountedIndex]
  )
  const getItemKey = useCallback((index: number) => items[index]!.key, [items])
  const estimate = useCallback((index: number) => estimateSize(items[index]!), [items, estimateSize])
  // TanStack Virtual returns non-memoizable functions; nothing to fix here.
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: estimate,
    getItemKey,
    overscan: 8,
    rangeExtractor,
    initialOffset: restored.offset,
    initialMeasurementsCache: restored.measurements,
  })

  // Keep the measurements for the next open so the restored offset lands on
  // the same row rather than on an estimate of where it was.
  useEffect(
    () => () => scrollMemory.saveMeasurements(virtualizer.takeSnapshot()),
    [virtualizer, scrollMemory]
  )

  // Bring the open conversation into view — on open, and whenever it changes
  // while the drawer is up. `auto` alignment leaves a row that is already on
  // screen where it is, so a restored scroll position is not overridden.
  const activeIndex = activeSessionId ? findRowIndex(items, activeSessionId) : -1
  const revealedRef = useRef<string | null>(null)
  useEffect(() => {
    if (!activeSessionId || activeIndex < 0) return
    if (revealedRef.current === activeSessionId) return
    revealedRef.current = activeSessionId
    virtualizer.scrollToIndex(activeIndex, { align: "auto" })
  }, [activeSessionId, activeIndex, virtualizer])

  const virtualItems = virtualizer.getVirtualItems()
  return (
    <div
      ref={scrollRef}
      className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
      onScroll={(e) => scrollMemory.saveOffset(e.currentTarget.scrollTop)}
      data-mobile-channel-scroll=""
      data-testid="mobile-channel-scroll"
    >
      <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
        {virtualItems.map((virtualItem) => {
          const item = items[virtualItem.index]!
          return (
            <div
              key={virtualItem.key}
              ref={virtualizer.measureElement}
              data-index={virtualItem.index}
              data-item-kind={item.kind}
              data-section={
                item.kind === "row" || item.kind === "header" ? item.sectionKey : undefined
              }
              className="absolute inset-x-0 top-0"
              style={{ transform: `translateY(${virtualItem.start}px)` }}
            >
              {renderItem(item)}
            </div>
          )
        })}
      </div>
    </div>
  )
}
