"use client"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/components/ui/input-group"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { buttonVariants } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Separator } from "@/components/ui/separator"
import { Kbd } from "@/components/ui/kbd"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@/components/ui/context-menu"
import { CONTEXT_MENU_KIT, DROPDOWN_MENU_KIT, type MenuKit } from "@/components/shared/menu-kit"
import { SessionListLoading } from "@/components/ui/loading-states"
import { PluginViewContainerPanel } from "@/components/shell/plugin-view-container-panel"
import {
  ConversationListEmptyState,
  ConversationNarrowedEmptyState,
  type SearchWidening,
} from "@/components/chat/conversation-list-empty-state"
import {
  ConversationListToggle,
  LIST_CONTROL_CLASS,
} from "@/components/shell/conversation-list-toggle"
import { EmptyArchiveDialog } from "@/components/chat/empty-archive-dialog"
import {
  collapseKeyForView,
  collapseOverridesForView,
  everywhereSearchQuery,
} from "@/lib/chat/conversation-archive-view"
import { conversationManagerHref } from "@/lib/conversations/conversation-manager"
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet"
import { useIsNarrow, useMediaQuery, useRangeSelection, useEdgeResize } from "@/hooks/ui"
import { useEdgeSwipe } from "@/hooks/ui/use-edge-swipe"
import { useBulkMoveSessionWorkspace } from "@/hooks/workspace/use-move-session-workspace"
import { useWorkspaceNames } from "@/hooks/workspace/use-workspace-names"
import {
  contentHitsBySession,
  NO_CONTENT_HITS,
  type ContentHit,
} from "@/lib/chat/search/content-hits"
import { useDebouncedCallback } from "@/hooks/workflow/use-debounced-callback"
import {
  useConversationDayClock,
  useConversationListModel,
} from "@/hooks/chat/use-conversation-list-model"
import { useConversationAttention } from "@/hooks/chat/use-conversation-attention"
import { useNeedsYouLines } from "@/hooks/chat/use-needs-you-lines"
import {
  conversationRowAttention,
  type ConversationAttention,
  type ConversationRowAttention,
} from "@/lib/chat/conversation-attention"
import { useConversationOrderFreeze } from "@/hooks/chat/use-conversation-order-freeze"
import {
  useConversationReveal,
  type ConversationRevealStep,
} from "@/hooks/chat/use-conversation-reveal"
import { useChatHistorySearch } from "@/hooks/chat/use-chat-history-search"
import { useClientLiveQuery } from "@/hooks/data"
import { useOrderedTeams } from "@/hooks/shell/use-ordered-teams"
import { applyDragReorder } from "@/lib/shell/sidebar-nav"
import { listResolvedCharacters } from "@/lib/db/characters"
import { listUnreadSessionStates } from "@/lib/db/session-state"
import { loggers } from "@cognia/logging"
import { avatarColor, type AvatarSubject } from "@/lib/ui/avatar"
import { SHELL_DOCK_TIMING_CLASS } from "@/lib/ui/shell-dock-motion"
import { HOVER_REVEAL_CONTROL_BASE_CLASS } from "@/lib/ui/hover-reveal"
import { isImeComposing } from "@/lib/ui/ime"
import { cn } from "@/lib/utils"
import {
  useUIStore,
  SIDEBAR_WIDTH_DEFAULT,
  SIDEBAR_WIDTH_MIN,
  SIDEBAR_WIDTH_MAX,
  type ChannelListView,
} from "@/stores/ui"
import { useSettingsStore } from "@/stores/settings"
import { DEFAULT_SIDEBAR_SIDE, type SidebarSide } from "@cognia/plugin-contract/types/shell/sidebar"
import { createPortal } from "react-dom"
import {
  useTitleBarProjection,
  useTitleBarProjectionScope,
} from "@/components/shell/title-bar-outlets"
import { useEdgePanelTransition } from "@/hooks/shell/use-edge-panel-transition"
import { usePlatform } from "@/hooks/use-platform"
import { useSidebarPeekStore } from "@/stores/ui/sidebar-peek-store"
import { formatKeybinding, toAriaKeyShortcuts } from "@/lib/shortcuts/utils"
import type { Chord } from "@/lib/shortcuts/types"
import { useShellHasTitleBar } from "@/hooks/shell/use-shell-has-title-bar"
import { useSidebarPeek } from "@/hooks/shell/use-sidebar-peek"
import { SidebarPeekEdge, SidebarPeekFrame } from "@/components/shell/sidebar-peek-panel"
import { useReportShellColumn } from "@/hooks/shell/use-report-shell-column"
import { useMutedTeamIds } from "@/hooks/shell/use-team-mute"
import { useAppShortcut } from "@/hooks/shortcuts/use-app-shortcut"
import { SidebarRowsScope } from "@/components/shell/sidebar-row-roving"
import {
  GuildMutedGlyph,
  GuildScopeMenuItems,
  SidebarCreateTeamRow,
  SidebarGuildSectionRows,
  TEAM_SETTINGS_ROUTE,
  activeGuildKey,
  guildSectionRows,
} from "@/components/shell/sidebar-guild-sections"
import {
  aggregateGuildUnread,
  browsedUnreadScope,
  type GuildUnreadScope,
} from "@/hooks/shell/use-guild-unread"
import { AvatarBadge } from "@/components/shared/avatar-badge"
import { WorkspaceContextBar } from "@/components/workspace/workspace-context-bar"
import { requestCommandPalette } from "@/lib/shell/command-palette-request"
import { densitySurfaceProps } from "@/lib/appearance/density-applier"
import { useProjectStore } from "@/stores/project/project-store"
import { PerfBoundary } from "@/lib/perf"
import {
  projectPendingReorder,
  resolveConversationDrop,
  resolveConversationDropPreview,
  type ConversationDropPreview,
  type PendingReorder,
} from "@/lib/chat/conversation-dnd"
import { useJumpFlash } from "@/hooks/chat/use-jump-flash"
import {
  trackConversationLayoutChanged,
  trackConversationOpened,
  trackConversationReordered,
  trackConversationSearched,
  trackConversationSectionToggled,
  trackConversationViewChanged,
} from "@/lib/telemetry/conversation-list-events"
import { useFlowMotion } from "@/components/chat/motion/motion-reveal"
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  KeyboardSensor,
  closestCenter,
  pointerWithin,
  defaultDropAnimationSideEffects,
  useSensor,
  useSensors,
  useDroppable,
  type CollisionDetection,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
  type DropAnimation,
} from "@dnd-kit/core"
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable"
import { CSS } from "@dnd-kit/utilities"
import type {
  ConversationGroupBy,
  ConversationSidebarMetadata,
  ConversationSidebarSettings,
  ConversationSidebarDensity,
  ConversationSidebarTitleMotion,
  ConversationSortBy,
} from "@cognia/agent-config-types"
import {
  buildConversationSections,
  conversationReach,
  conversationSectionKey,
  dateBucketOrderFor,
  inBrowsedWorkspace,
  isLiveBandSection,
  owningGroupSectionKey,
  sectionOrderToPersist,
  UNGROUPED_ID,
} from "@/lib/chat/conversation-list-model"
import type {
  ConversationDateSection,
  ConversationGroupAxis,
  DateBucket,
} from "@/lib/chat/conversation-list-model"
import { conversationReorderUnits } from "@/lib/chat/conversation-date-runs"
import {
  applyTeamGroupPreviewCaps,
  isChatsScopeGroup,
  teamGroupPreviewExpanded,
} from "@/lib/chat/conversation-group-preview"
import {
  CONVERSATION_GROUP_AXIS_ICON,
  CONVERSATION_UNGROUPED_LABEL_KEY,
} from "@/lib/chat/conversation-group-axis"
import {
  CONTENT_SEARCH_MIN_QUERY,
  describeConversationSearchScope,
  resolveConversationSearchOptions,
  type ResolvedConversationSearchOptions,
} from "@/lib/chat/conversation-search-scope"
import {
  CONVERSATION_GROUP_BY_OPTIONS,
  CONVERSATION_SIDEBAR_METADATA_OPTIONS,
  resolveConversationGroupBy,
  resolveConversationSidebarMetadata,
  toggleConversationSidebarMetadata,
} from "@/lib/chat/conversation-grouping"
import {
  CONVERSATION_SORT_BY_OPTIONS,
  resolveConversationSortBy,
  sortSupportsDateBuckets,
  sortSupportsManualOrder,
} from "@/lib/chat/conversation-filters"
import {
  ConversationFilterChips,
  ConversationFilterMenu,
  ConversationSearchScopeControl,
  conversationFilterChipsVisible,
} from "@/components/chat/conversation-filter-controls"
import { NeedsYouElsewhere } from "@/components/chat/needs-you-elsewhere"
import { ChannelListPinnedViews } from "./channel-list/pinned-views"
import {
  resolveConversationSidebarPatch,
  useConversationFilterController,
  type ConversationSidebarPatch,
} from "@/hooks/chat/use-conversation-filter-controller"
import { useOpenContentHit } from "@/hooks/chat/use-open-content-hit"
import { resolveSessionModelIdentity, sessionModelLabels } from "@/lib/chat/session-model-identity"
import { recordedRuntimeRef, useSessionModelLanes } from "@/hooks/chat/use-session-model-lanes"
import type { Character, ChatSession, SessionFolder, Team } from "@cognia/agent-config-types"
import { filterExposedSessions, isSessionExposed } from "@/lib/chat/session-exposure"
import {
  ArchiveIcon,
  ArrowDownIcon,
  ArrowDownUpIcon,
  ArrowUpIcon,
  ChevronRightIcon,
  FolderIcon,
  FolderPlusIcon,
  LayoutListIcon,
  ListChecksIcon,
  ListTreeIcon,
  MenuIcon,
  MessagesSquareIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PinIcon,
  PlusIcon,
  SearchIcon,
  SlidersHorizontalIcon,
  TextSearchIcon,
  Trash2Icon,
  UsersIcon,
  XIcon,
} from "lucide-react"
import { useTimeZone, useTranslations } from "next-intl"
import { useRouter } from "next/navigation"
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
} from "react"
import { ChannelListBulkActions } from "./channel-list-bulk-actions"
import { useChannelListActions } from "./channel-list/use-channel-list-actions"
import { NewFolderNameDialog } from "./channel-list/new-folder-name-dialog"
import type { ConversationRowExtraActions } from "@/hooks/chat/use-conversation-row-actions"
import { ConversationExportDialog } from "@/components/chat/conversation-export-dialog"
import { CountPill } from "@/components/shared/count-pill"
import { createRowDecorations } from "./channel-list/row-decorations"
import {
  RowRunList,
  RowWindow,
  ROW_WINDOW_THRESHOLD,
  useRowsWindowed,
  type RowPlacement,
} from "./channel-list/row-window"
import {
  SessionRow,
  sessionRowPropsEqual,
  type SectionMove,
  type SessionRowMetadataItem,
} from "./session-row"
import type { ChatStatus } from "@/stores/chat/chat-store"
import { inFlightIdSet } from "@/lib/chat/aggregate-run-state"

import { useAfterMenuClose } from "@/hooks/ui/use-after-menu-close"
import { useInlineRename } from "@/hooks/ui/use-inline-rename"

const log = loggers.ui

/**
 * Stable empty-folders identity. Passing an inline `folders ?? []` would mint a
 * fresh array every render and, since it's forwarded to every memoized
 * <SessionRow>, bust their memo on any sidebar re-render. Hoisting the
 * fallback keeps the reference constant.
 */
const EMPTY_FOLDERS: SessionFolder[] = []
const NO_TEAMS: readonly Team[] = []

/** Shared identity for the scope tree's "Show more" expansions before any exist. */
const EMPTY_GROUP_PREVIEWS: ReadonlySet<string> = new Set<string>()

/**
 * How the dragged clone lands: a short ease onto the source row's final rect.
 * The source row is dimmed only while the overlay is up (`sideEffects`), so the
 * moment the clone arrives the real row is already at full strength — no
 * second fade to wait through before the landing mark shows.
 */
const CONVERSATION_DROP_ANIMATION: DropAnimation = {
  duration: 220,
  easing: "cubic-bezier(0.2, 0.8, 0.2, 1)",
  sideEffects: defaultDropAnimationSideEffects({ styles: { active: { opacity: "0.35" } } }),
}

/**
 * Flipping a display switch is not firing a command — the user is usually
 * flipping two or three. Radix closes the whole menu on select, which two
 * levels down means re-opening and re-walking for every one of them.
 */
const keepMenuOpen = (event: Event) => event.preventDefault()

/**
 * Names the accordion's drag context so it is distinguishable from the session
 * list's — the two are nested, and dnd-kit hands `id` straight to its own
 * accessibility ids as well.
 */
const TEAM_DND_CONTEXT_ID = "sidebar-team-order"

/**
 * Sticky treatment shared by every section header (date bucket, folder, group).
 *
 * A near-opaque `background-color`: rows scrolling underneath must not bleed
 * through, and a wallpaper still tints it faintly. No `backdrop-filter` — a
 * blur makes every stuck header its own compositor layer, one per group, for a
 * 28px strip whose job is to hide what is under it anyway. And a colour, not a
 * gradient: the tonality rules only swap colors, so a gradient would paint
 * over the wallpaper the chat pane beside it is showing (globals.css §4d).
 */
const STICKY_SECTION_HEADER = "sticky top-0 z-10 bg-background/95"

/**
 * Collapsible section trigger (workspace / agent group, folder). The whole
 * header row is the hit target — a 24px-tall ghost button with its own hover
 * wash — rather than just the label glyphs, and the chevron rotates in place
 * instead of swapping icons so the toggle reads as one control.
 */
const SECTION_TRIGGER_CLASS =
  "h-6 min-w-0 flex-1 justify-start gap-1.5 rounded-md px-1.5 text-left font-normal text-muted-foreground hover:bg-accent/60 hover:text-foreground data-[state=open]:text-foreground/80"
const SECTION_LABEL_CLASS = "truncate text-xs font-normal"
const SECTION_COUNT_CLASS = "shrink-0 text-xs font-normal tabular-nums"

/** Chevron for a collapsible section: points right when folded, down when open. */
function SectionChevron({ collapsed }: { collapsed: boolean }) {
  return (
    <ChevronRightIcon
      aria-hidden
      data-testid="section-chevron"
      data-collapsed={collapsed || undefined}
      className={cn(
        "size-3.5 shrink-0 text-muted-foreground/70 transition-transform duration-200 motion-reduce:transition-none",
        !collapsed && "rotate-90"
      )}
    />
  )
}

/**
 * Where a windowed list places its rows before they have measured themselves:
 * the row's padding and text line for its density, plus the optional preview
 * and metadata lines. Measurement corrects every row as it mounts; a close
 * estimate is what keeps the scrollbar from jumping while that happens.
 */
function estimateRowHeight(
  density: ConversationSidebarDensity,
  showPreview: boolean,
  hasMetadata: boolean
): number {
  const line = 16
  return (density === "compact" ? 24 : 30) + (showPreview ? line : 0) + (hasMetadata ? line : 0)
}

/** A row with no hand order to step through offers no Move up / Move down. */
const NO_SECTION_MOVES = {
  onMoveInSection: undefined,
  canMoveUp: false,
  canMoveDown: false,
  canMoveToTop: false,
  canMoveToBottom: false,
}

/** What ↓ / Enter in the search field asks of the results: reach the first, or open it. */
type SearchResultsIntent = "focus" | "open"

/** Whether two id lists hold the same ids in the same order. */
function sameIdList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

/**
 * A section's row ids, keeping the previous array while the ids are the same.
 *
 * The list model rebuilds every section whenever any session changes, so a
 * `sessions.map(...)` here was a new array per section per change — and a new
 * `items` array is a new `SortableContext` value, which re-renders every
 * sortable row in that section. The adjust-during-render swap costs one extra
 * render of this section only when its ids really changed.
 */
function useStableIdList(sessions: readonly ChatSession[]): string[] {
  const ids = useMemo(() => sessions.map((session) => session.id), [sessions])
  const [stable, setStable] = useState(ids)
  if (stable !== ids && !sameIdList(stable, ids)) {
    setStable(ids)
    return ids
  }
  return stable
}

/** Draws one conversation row; `placement` comes with it when the list is windowed. */
type RenderRow = (session: ChatSession, placement?: RowPlacement) => ReactNode

/**
 * One section's rows, inside a sortable context when they can be dragged. The
 * context holds every row's id whether or not the row is mounted
 * (`RowRunList`): dnd-kit reads the order from the ids and measures the rows
 * that are there, and the list scrolls the others in under the pointer.
 */
function SectionRows({
  sectionKey,
  sessions,
  sortable,
  renderRow,
  className,
  empty,
}: {
  sectionKey: string
  sessions: readonly ChatSession[]
  /** The rows are drag-reorderable here (recency sort, not a search). */
  sortable: boolean
  renderRow: RenderRow
  className?: string
  /** Rendered inside the list when the section holds no rows. */
  empty?: ReactNode
}) {
  const ids = useStableIdList(sessions)
  const list = (
    <RowRunList
      runKey={sectionKey}
      rows={sessions}
      renderRow={renderRow}
      className={className}
      empty={empty}
    />
  )
  return sortable ? (
    <SortableContext id={sectionKey} items={ids} strategy={verticalListSortingStrategy}>
      {list}
    </SortableContext>
  ) : (
    list
  )
}

/**
 * A section's foldable body. In a windowed list it opens and closes at once:
 * animating the height would lay the whole list out on every frame, and for its
 * length rows the window counts as on screen would be clipped away.
 */
function SectionBody({ children }: { children: ReactNode }) {
  const windowed = useRowsWindowed()
  return (
    <CollapsibleContent
      className={cn(
        "overflow-hidden pt-0.5",
        !windowed &&
          "data-[state=closed]:animate-collapsible-up data-[state=open]:animate-collapsible-down motion-reduce:animate-none"
      )}
    >
      {children}
    </CollapsibleContent>
  )
}

/** Maps a date bucket to its `desktop.channelList` label key. */

const BUCKET_LABEL_KEY: Record<DateBucket, string> = {
  today: "bucketToday",
  yesterday: "bucketYesterday",
  prev7: "bucketPrev7",
  prev30: "bucketPrev30",
  older: "bucketOlder",
}

interface Props {
  sessions: ChatSession[]
  /**
   * True while the Dexie session query hasn't resolved yet (cold start). Lets
   * the list show a skeleton instead of flashing the empty state before the
   * first read lands. Defaults to false.
   */
  loading?: boolean
  onRetryLoad?: () => void
  activeSessionId: string | null
  /**
   * Open a conversation. `false` when it was refused (its workspace is
   * archived): nothing opened, so nothing that depends on it follows. The row
   * comes along when it is not one of `sessions`.
   */
  onSelect: (id: string, session?: ChatSession) => boolean | void
  onNewDirect: () => void
  onNewTeamConversation: (teamId: string) => void
  onDelete: (id: string) => void | Promise<unknown>
  onRename: (id: string, title: string) => void | Promise<unknown>
  onTogglePinned?: (id: string, pinned: boolean) => void | Promise<unknown>
  onArchive?: (id: string) => void | Promise<unknown>
  onUnarchive?: (id: string) => void | Promise<unknown>
  onBulkDelete?: (ids: string[]) => void | Promise<unknown>
  onBulkSetPinned?: (ids: string[], pinned: boolean) => void | Promise<unknown>
  onBulkArchive?: (ids: string[]) => void | Promise<unknown>
  onBulkUnarchive?: (ids: string[]) => void | Promise<unknown>
  /** Conversation folders for this workspace (conversation-list overhaul). */
  folders?: SessionFolder[]
  /**
   * Create a folder and resolve with it. The list opens the new folder's name
   * for editing straight away, so the created row is never left sitting under
   * the placeholder name.
   */
  onCreateFolder?: (name: string) => void | Promise<SessionFolder | unknown>
  onRenameFolder?: (id: string, name: string) => void | Promise<unknown>
  onDeleteFolder?: (id: string) => void | Promise<unknown>
  /**
   * Persist a manual folder order. Without it the folder header's move
   * up / down items are hidden — `SessionFolder.order` is the field they
   * write, and it is the axis the list model sorts sections by.
   */
  onReorderFolders?: (ids: string[]) => void | Promise<unknown>
  onAssignToFolder?: (sessionId: string, folderId: string | null) => void | Promise<unknown>
  /**
   * File a whole multi-selection into a folder (or out of one, `null`) in one
   * write. Without it the bulk bar falls back to `onAssignToFolder` per row.
   */
  onBulkAssignToFolder?: (ids: string[], folderId: string | null) => void | Promise<unknown>
  /**
   * Persist a manual ordering of one conversation section (drag-reorder).
   * `sectionKey` is the `conversationSectionKey` of the section dragged in.
   */
  onReorderSessions?: (ids: string[], sectionKey: string) => void | Promise<unknown>
  /**
   * Branch a whole conversation into a new, linked one and resolve with it
   * (`null` when there is nothing to branch). The row menus' "Branch
   * conversation"; the list opens the branch and confirms it. Absent, the item
   * is not offered.
   */
  onBranch?: (id: string) => Promise<ChatSession | null>
  /**
   * Live turn state per conversation, non-idle entries only — read once by the
   * owner from the chat store, so the rows can show a reply streaming, a turn
   * waiting on an approval, or a failed last turn without a selector each.
   */
  runStatusById?: ReadonlyMap<string, ChatStatus>
  /**
   * The desktop pet's conversation (ADR-0273 §2), from the `pet.conversation`
   * topic (`usePetConversationRows`). It leads the list in every workspace
   * (`pinnedLeadId`), wears the pet's badge, offers Clear conversation instead
   * of Delete and is never dragged. `null` or absent: no pet in this window.
   */
  petConversationId?: string | null
}

/**
 * The mid sidebar (~260px). Lists sessions filtered by the currently selected
 * guild from `useUIStore`. On narrow viewports it collapses to a sheet
 * triggered by a hamburger button at the very top-left.
 */
export function ChannelList(props: Props) {
  const t = useTranslations("desktop.channelList")
  const isNarrow = useIsNarrow()
  const [openMobile, setOpenMobile] = useState(false)
  const storedWidth = useUIStore((s) => s.sidebarWidth)
  const setSidebarWidth = useUIStore((s) => s.setSidebarWidth)
  const resetWidth = useCallback(() => setSidebarWidth(SIDEBAR_WIDTH_DEFAULT), [setSidebarWidth])
  // The width a drag is previewing, local until the pointer lets go. Writing
  // the store on every pointer move persisted the whole UI slice to storage
  // each frame; now the store (and storage) take one write per gesture, and
  // the memoized list body sits out the frames in between.
  const [draftWidth, setDraftWidth] = useState<number | null>(null)
  const width = draftWidth ?? storedWidth
  const commitWidth = useCallback(
    (next: number) => {
      setSidebarWidth(next)
      setDraftWidth(null)
    },
    [setSidebarWidth]
  )

  // Conversation-sidebar collapse. Single source of truth in the ui-store,
  // shared with the title bar's sidebar toggle, the status bar, the View menu,
  // and ⌘B, so every surface stays in lockstep. The rail stays mounted and
  // animates its width to 0 — collapsing is smooth and reclaims the WHOLE
  // column (no leftover strip); the list header exposes the quick-collapse
  // action while the global shortcut and View menu share the same state.
  const sidebarCollapsed = useUIStore((s) => s.sidebarCollapsed)
  const setSidebarCollapsed = useUIStore((s) => s.setSidebarCollapsed)
  // Edge peek: hovering the seam a collapsed rail folded into floats it back
  // over the content. Off on touch-only pointers, where there is no hover to
  // read and the swipe gesture below is the way in instead.
  const peekPreference = useUIStore((s) => s.sidebarPeekEnabled)
  const hasHover = useMediaQuery("(hover: hover) and (pointer: fine)")
  // Which edge the sidebar takes — the same preference the nav rail follows
  // (`types/shell/sidebar.ts`), so the two chat columns stay together instead
  // of the navigation jumping sides when the user lands on `/`.
  const sidebarSide = useSettingsStore((s) => s.settings?.sidebarSide ?? DEFAULT_SIDEBAR_SIDE)
  const asideRef = useRef<HTMLElement | null>(null)
  // Enable the width transition ONLY for the brief collapse/expand animation —
  // never while the user drag-resizes (resize mutates the same `width`, and a
  // live transition would make the drag rubber-band). Shared with the nav rail,
  // the status bar and the terminal dock, which have the same problem for the
  // same reason — including the part where the flag has to be raised during
  // render so the class and the new width reach the DOM in one commit.
  const animatingCollapse = useEdgePanelTransition(sidebarCollapsed, { element: asideRef })
  // The expanded rail's branch chip renders into the title bar's *start*
  // outlet, the leading column's zone. On the right edge there is no such zone
  // to take (the end zone belongs to the artifact dock's header), and with no
  // bar the outlet stays `null`: the rail then draws no header of its own
  // above the row of controls every placement starts with. The bar sizes the
  // outlet from the width reported below.
  const headerOutlet = useTitleBarProjection("start", {
    // Keep the header projected for the length of the collapse animation, not
    // just while the rail is open: the bar's start outlet clips it
    // progressively as the column beneath shrinks, which is what lets the
    // workspace bar ride the gesture instead of vanishing on its first frame.
    active: (!sidebarCollapsed || animatingCollapse) && !isNarrow && sidebarSide === "left",
  })
  const shellHasTitleBar = useShellHasTitleBar()
  // In the chat workspace the rail is one list wherever it stands: open on
  // either edge, or floating as the collapsed rail's peek. It draws every chat
  // scope as one tree, beside the icon column that carries the shell
  // navigation on every route (ADR-0270 §2). A list mounted outside the
  // workspace (or with the scope turned off, like the mobile Sheet) keeps the
  // compact reading.
  const merged = useTitleBarProjectionScope()
  // The title bar has the toggle when there is one. Without it the rail's own
  // first row carries it, in the place the chat header's toggle takes once the
  // rail is gone; in the peek that control is how the float is kept.
  const toggle: RailToggle | null = sidebarCollapsed
    ? "expand"
    : shellHasTitleBar
      ? null
      : "collapse"
  useReportShellColumn(
    "sidebar",
    asideRef,
    animatingCollapse ? (sidebarCollapsed ? 0 : width) : null
  )

  // Armed only once the collapse has finished playing. Switching the inner
  // layer out of the flex row mid-collapse would fling the list sideways
  // instead of letting the aside clip it, which is the whole point of the
  // fixed-width layer.
  const peekArmed =
    sidebarCollapsed && !animatingCollapse && peekPreference && hasHover && !isNarrow
  const peek = useSidebarPeek({ enabled: peekArmed })
  const { close: closePeek, edgeHandlers: peekHandle } = peek
  // The rail's conversations button floats the list as its edge does.
  const setPeekHandle = useSidebarPeekStore((s) => s.setHandle)
  useEffect(() => {
    if (!peekArmed) return
    setPeekHandle(peekHandle)
    return () => setPeekHandle(null)
  }, [peekArmed, peekHandle, setPeekHandle])
  const toggleRail = useCallback(() => {
    closePeek()
    setSidebarCollapsed(!sidebarCollapsed)
  }, [closePeek, setSidebarCollapsed, sidebarCollapsed])

  // Passed down as `onSelect`, this feeds `handleSessionSelect` and from there
  // every memoized <SessionRow>, so its identity is the rows' identity. It is
  // only as stable as its inputs: the owner's `onSelect` must itself be stable
  // (the workspace reads its session list through a ref for exactly this), and
  // `isNarrow` flips only on a breakpoint.
  const { onSelect } = props
  const handleSelect = useCallback(
    (...target: Parameters<Props["onSelect"]>) => {
      const opened = onSelect(...target)
      if (isNarrow && opened !== false) setOpenMobile(false)
      return opened
    },
    [onSelect, isNarrow]
  )

  const handleSheetChange = useCallback((next: boolean) => {
    log.info("channel-list sheet toggle", { open: next })
    setOpenMobile(next)
  }, [])

  // Touch shells have no ⌘B and no window chrome to hang a toggle off, so the
  // rail is summoned the way every mobile drawer is. The sheet lives on the
  // leading edge whichever side the desktop rail took, because a drawer that
  // swaps edges with a desktop-only preference would be unlearnable.
  useEdgeSwipe({
    edge: "left",
    enabled: isNarrow,
    onOpen: () => handleSheetChange(true),
    onClose: () => {
      if (openMobile) handleSheetChange(false)
    },
  })

  if (isNarrow) {
    return (
      <Sheet open={openMobile} onOpenChange={handleSheetChange}>
        <SheetTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            aria-label={t("openSessions")}
            className="absolute top-2 left-2 z-10 md:hidden"
          >
            <MenuIcon className="size-5" />
          </Button>
        </SheetTrigger>
        <SheetContent side="left" className="w-72 bg-transparent p-0">
          <div
            className="flex h-full min-h-0 flex-col bg-background"
            data-bg-target="chat"
            data-slot="sidebar-inner"
          >
            <SheetHeader className="px-3 pt-3 pb-1">
              <SheetTitle className="text-sm">{t("conversationsTitle")}</SheetTitle>
            </SheetHeader>
            <ChannelListBody
              {...props}
              onSelect={handleSelect}
              onSelectInPlace={props.onSelect}
              surface="sheet"
            />
          </div>
        </SheetContent>
      </Sheet>
    )
  }

  return (
    <aside
      ref={asideRef}
      id="conversation-sidebar"
      data-slot="conversation-sidebar"
      className={cn(
        "relative hidden h-full shrink-0 flex-col bg-muted/15 md:flex",
        // The seam goes on the side facing the chat pane, which flips with the
        // edge the sidebar takes.
        sidebarCollapsed
          ? "border-r-0 border-l-0"
          : sidebarSide === "right"
            ? "border-l"
            : "border-r",
        // The chat pane beside it is a stacking context of its own (wallpaper,
        // `globals.css`) and comes later, so the flyout has to outrank it.
        peekArmed && "z-20",
        // Clip during collapse (and while animating) so the fixed-width inner
        // layer is hidden rather than spilling; leave it un-clipped when idle
        // so the resize handle can protrude past the right edge. Armed for a
        // peek the clip has to come off: the flyout and its hover strip are
        // children of this zero-width box on purpose, and clipping is exactly
        // what would keep them off screen.
        (sidebarCollapsed || animatingCollapse) && !peekArmed && "overflow-hidden",
        // One clock for every shell edge panel — this rail, the artifact dock
        // and the terminal dock all collapse at `SHELL_DOCK_TIMING_CLASS`'s
        // pace. They used to claim parity in a comment while running 200ms
        // `ease-in-out` against the dock's 280ms `MOBILE_EASE`.
        animatingCollapse && `transition-[width] ${SHELL_DOCK_TIMING_CLASS}`
      )}
      style={{ width: sidebarCollapsed ? 0 : width }}
      aria-label={t("conversationsTitle")}
      // Armed, the box is still zero wide but no longer empty: the flyout it
      // holds carries its own `inert` while parked, so hiding the whole
      // element here would take the peek with it.
      aria-hidden={(sidebarCollapsed && !peekArmed) || undefined}
      inert={(sidebarCollapsed && !peekArmed) || undefined}
      data-bg-target="chat"
      // Deliberately NOT `data-slot="sidebar-inner"`. That slot's wallpaper
      // rule (globals.css, "when a wallpaper is painting under a shadcn
      // sidebar") tints with `--sidebar` at a hardcoded 55% / 8px blur — a
      // second slab stacked under the body's own `data-tonality` surface, and
      // keyed to a different base colour than the header and message area. The
      // rail carries one tint now, owned by `ChannelListBody` below.
      data-collapsed={sidebarCollapsed || undefined}
    >
      {peekArmed ? (
        <SidebarPeekEdge
          side={sidebarSide}
          active={peek.open}
          onMouseEnter={peek.edgeHandlers.onMouseEnter}
          onMouseLeave={peek.edgeHandlers.onMouseLeave}
        />
      ) : null}
      {/* One list, two placements. In flow it is the fixed-width inner layer
          that keeps the rail from reflowing as the aside animates to 0; armed,
          the same node becomes the flyout. Moving it by class rather than
          re-rendering it somewhere else is what keeps a peek free. */}
      <SidebarPeekFrame
        armed={peekArmed}
        open={peek.open}
        side={sidebarSide}
        width={width}
        onMouseEnter={peek.panelHandlers.onMouseEnter}
        onMouseLeave={peek.panelHandlers.onMouseLeave}
      >
        <ChannelListBody
          {...props}
          onSelect={handleSelect}
          headerOutlet={headerOutlet}
          merged={merged}
          side={sidebarSide}
          toggle={toggle}
          onToggle={toggleRail}
        />
      </SidebarPeekFrame>
      {!sidebarCollapsed && (
        <SidebarResizeHandle
          width={width}
          onChange={setDraftWidth}
          onCommit={commitWidth}
          onReset={resetWidth}
          // The handle lives on the inboard edge — the one facing the chat
          // pane — so dragging it always widens toward the content.
          side={sidebarSide}
        />
      )}
    </aside>
  )
}

/**
 * Draggable divider on the right edge of the conversation sidebar. Controlled
 * width lives in `useUIStore`; a11y mirrors `ResizableHandle` (focusable
 * `role="separator"` with value + orientation). Double-click / Enter resets.
 * `onChange` previews a drag, `onCommit` settles it (see `useEdgeResize`).
 */
function SidebarResizeHandle({
  width,
  onChange,
  onCommit,
  onReset,
  side = "left",
}: {
  width: number
  onChange: (width: number) => void
  onCommit: (width: number) => void
  onReset: () => void
  /** Which edge of the window the sidebar occupies. */
  side?: SidebarSide
}) {
  const t = useTranslations("desktop.channelList")
  const onRight = side === "right"
  const {
    dragging,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel,
    onLostPointerCapture,
    onKeyDown,
    onDoubleClick,
  } = useEdgeResize({
    width,
    min: SIDEBAR_WIDTH_MIN,
    max: SIDEBAR_WIDTH_MAX,
    onChange,
    onCommit,
    onReset,
    // A right-docked sidebar grows as the pointer moves *left*, so the hook
    // has to invert the delta — that is exactly what its `edge` option is.
    edge: onRight ? "left" : "right",
  })
  return (
    <div
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label={t("resizeHandle")}
      aria-valuenow={width}
      aria-valuemin={SIDEBAR_WIDTH_MIN}
      aria-valuemax={SIDEBAR_WIDTH_MAX}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onLostPointerCapture={onLostPointerCapture}
      data-edge-resize-handle=""
      data-dragging={dragging || undefined}
      onKeyDown={onKeyDown}
      onDoubleClick={onDoubleClick}
      className={cn(
        "absolute inset-y-0 z-10 flex w-2.5 touch-none select-none items-center justify-center cursor-col-resize",
        onRight ? "left-0 -translate-x-1/2" : "right-0 translate-x-1/2",
        "focus-visible:outline-none"
      )}
    >
      <span aria-hidden className="edge-resize-line h-full w-0.5" />
      <span aria-hidden className="edge-resize-grip" />
    </div>
  )
}

/**
 * Memoized so a sidebar drag-resize — which re-renders `ChannelList` with a
 * new draft width every frame — leaves the list itself alone: every prop it
 * takes is stable across those renders.
 */
const ChannelListBody = memo(ChannelListBodyImpl)

/**
 * What the toggle in the rail's first row does: fold the open rail away, or
 * keep the one that is only floating as the collapsed rail's peek.
 */
type RailToggle = "collapse" | "expand"

function ChannelListBodyImpl({
  headerOutlet = null,
  merged = false,
  side = "left",
  toggle = null,
  onToggle,
  surface = "rail",
  sessions,
  loading,
  onRetryLoad,
  activeSessionId,
  onSelect,
  onSelectInPlace,
  onNewDirect,
  onNewTeamConversation,
  onDelete,
  onRename,
  onTogglePinned,
  onArchive,
  onUnarchive,
  onBulkDelete,
  onBulkSetPinned,
  onBulkArchive,
  onBulkUnarchive,
  folders,
  onCreateFolder,
  onRenameFolder,
  onDeleteFolder,
  onReorderFolders,
  onAssignToFolder,
  onBulkAssignToFolder,
  onReorderSessions,
  onBranch,
  runStatusById,
  petConversationId = null,
}: Props & {
  /**
   * Open a conversation without closing the drawer. The narrow-window Sheet
   * closes itself on `onSelect` — right for a row the reader tapped, wrong for
   * the row an archive or delete opens in its place: triage happens inside the
   * drawer, and slamming it shut after each archive interrupted it. Absent
   * (the rail, which never closes), `onSelect` serves both.
   */
  onSelectInPlace?: (id: string) => boolean | void
  /**
   * Title-bar outlet for the header, or `null` to draw it inline. Only the
   * desktop rail passes one; the mobile Sheet keeps its header where it is.
   */
  headerOutlet?: HTMLElement | null
  /**
   * "This is the desktop workspace's rail" — it draws every chat scope as one
   * tree under its own row of controls, and its header is the branch row
   * (projected into the bar when one exists, absent otherwise). Computed by
   * the outer `ChannelList`; the Sheet never passes it.
   */
  merged?: boolean
  /** The window edge the rail stands on: its toggle sits at that end of the row. */
  side?: SidebarSide
  /** The toggle the merged rail's first row carries; `null` when the title bar has it. */
  toggle?: RailToggle | null
  onToggle?: () => void
  /**
   * `rail` (default) — the desktop aside, which can be collapsed to a 0-width
   * column and is what the app-wide focus-search shortcut expands. `sheet` —
   * the narrow-viewport Sheet, which is never collapsed and must not touch the
   * desktop collapse preference.
   */
  surface?: "rail" | "sheet"
}) {
  const t = useTranslations("desktop.channelList")
  const selectedGuild = useUIStore((s) => s.selectedGuild)

  // Behavior preferences (Settings → Conversation). Absent settings fall back
  // to today's defaults so the sidebar renders identically before load.
  const sidebarSettings = useSettingsStore((s) => s.settings?.conversationSidebar)
  // ADR-0127: appearance-level density (Settings → Appearance → Density →
  // "sidebar"), distinct from the conversation-sidebar row density below. The
  // list root is the `sidebar` density surface so `--density-*` resolve here.
  const appearanceDensity = useSettingsStore((s) => s.settings?.density)
  const { sessionRuntimeRefs, modelContext } = useSessionModelLanes()
  const saveSettings = useSettingsStore((s) => s.save)
  const density: ConversationSidebarDensity = sidebarSettings?.density ?? "comfortable"
  const showPreview = sidebarSettings?.showPreview ?? false
  const showCustomIcons = sidebarSettings?.showCustomIcons ?? true
  const showTimestamps = sidebarSettings?.showTimestamps ?? true
  const groupBy = resolveConversationGroupBy(sidebarSettings)
  const teamDateHeadings = sidebarSettings?.teamDateHeadings ?? true
  const sortBy = resolveConversationSortBy(sidebarSettings)
  const showUnreadBadges = sidebarSettings?.showUnreadBadges ?? true
  // What a query is allowed to reach: workspaces, archived rows, message
  // content. One resolved object rather than three settings read from three
  // unrelated places — see `lib/chat/conversation-search-scope.ts`.
  const searchOptions = useMemo(
    () => resolveConversationSearchOptions(sidebarSettings),
    [sidebarSettings]
  )
  const metadataFields = useMemo(
    () => resolveConversationSidebarMetadata(sidebarSettings),
    [sidebarSettings]
  )
  const titleMotion: ConversationSidebarTitleMotion = sidebarSettings?.titleMotion ?? "hover"
  const sidebarSettingsRef = useRef(sidebarSettings)
  const sidebarSaveQueueRef = useRef<Promise<void>>(Promise.resolve())
  const pendingSidebarSavesRef = useRef(0)
  useEffect(() => {
    // Ignore intermediate store snapshots while optimistic writes are queued.
    // The queue's final write already carries the complete merged value; an
    // earlier snapshot must not roll the merge base back between user clicks.
    if (pendingSidebarSavesRef.current === 0) {
      sidebarSettingsRef.current = sidebarSettings
    }
  }, [sidebarSettings])
  const saveSidebarSettings = useCallback(
    (change: ConversationSidebarPatch) => {
      const patch = resolveConversationSidebarPatch(change, sidebarSettingsRef.current)
      if (!patch) return
      const next = { ...sidebarSettingsRef.current, ...patch }
      // Advance the merge base before the async store write resolves. A user
      // can reopen the menu and toggle another option immediately; merging
      // against the optimistic value prevents that second write from
      // restoring the first option's stale value.
      sidebarSettingsRef.current = next
      pendingSidebarSavesRef.current += 1
      void trackConversationLayoutChanged(patch)
      sidebarSaveQueueRef.current = sidebarSaveQueueRef.current
        .then(() => saveSettings({ conversationSidebar: next }))
        .catch((error) => {
          log.warn("channel-list display settings save failed", { error: String(error) })
        })
        .finally(() => {
          pendingSidebarSavesRef.current -= 1
        })
    },
    [saveSettings]
  )
  // Narrow once: this component is only ever rendered for the chat
  // (DM/team) guilds. The shell branches on `kind === "canvas"`
  // upstream and renders the CanvasDocumentRail instead.
  const chatGuild = useMemo(
    () =>
      selectedGuild.kind === "canvas" || selectedGuild.kind === "plugin-view"
        ? ({ kind: "dm" } as const)
        : selectedGuild,
    [selectedGuild]
  )
  const characters = useClientLiveQuery<Character[]>(() => listResolvedCharacters(), [], [])
  const characterById = useMemo(() => {
    const map = new Map<string, Character>()
    for (const c of characters ?? []) map.set(c.id, c)
    return map
  }, [characters])

  const sessionStates = useClientLiveQuery(listUnreadSessionStates, [], [])
  // Two derivations of the same table on purpose: `unreadIds` drives the unread
  // *filter* and *sort*, which must keep working when the user has turned the
  // per-row badges off — hiding a badge is a display choice, not a statement
  // that unread no longer exists.
  const unreadIds = useMemo(() => {
    const ids = new Set<string>()
    for (const s of sessionStates ?? []) if (s.unreadCount > 0) ids.add(s.sessionId)
    return ids
  }, [sessionStates])
  const unreadById = useMemo(() => {
    const map = new Map<string, number>()
    if (!showUnreadBadges) return map
    for (const s of sessionStates ?? []) {
      if (s.unreadCount > 0) map.set(s.sessionId, s.unreadCount)
    }
    return map
  }, [sessionStates, showUnreadBadges])

  // Ordered by the user's own drag, not by name — the same reading the icon
  // column uses, so the two states of the navigation agree
  // (`hooks/shell/use-ordered-teams.ts`).
  const { teams, teamIds, reorderTeams, moveTeam } = useOrderedTeams()
  const teamById = useMemo(() => new Map((teams ?? []).map((item) => [item.id, item])), [teams])
  const team = chatGuild.kind === "team" ? teamById.get(chatGuild.teamId) : undefined

  // Filter the session list by the selected guild — but only on the compact
  // surfaces. The merged rail draws the *scope tree*: every scope at once,
  // Chats as the first group and one collapsible group per squad, so there is
  // no selected scope left for the list to obey. The Sheet and the peeked
  // rail keep the scoped reading — their guild rows are the only way to pick
  // which conversations show, so a list that ignored them would look broken.
  //
  // `kind === "workflow-editor"` sessions are scoped to the workflow editor's
  // chat tab and never surface in the main channel list; `kind === "subagent"`
  // sessions (ADR-0062) are hidden inner transcripts reachable only by
  // drilling in from a parent turn's SubagentPart.
  const filtered = useMemo(() => {
    // The owner usually hands over an already-exposed list (`useSessions`
    // filters it), so keep its identity rather than copy it on every emit.
    const visible = sessions.every((s) => isSessionExposed(s, "main-list"))
      ? sessions
      : filterExposedSessions(sessions, "main-list")
    if (merged) return visible
    if (chatGuild.kind === "team") {
      return visible.filter((s) => s.kind === "team" && s.teamId === chatGuild.teamId)
    }
    // Chats: anything that isn't a team session.
    return visible.filter((s) => s.kind !== "team")
  }, [sessions, chatGuild, merged])

  // Search owns only the debounced model query here. The immediate field value
  // lives inside `ChannelListSearch`, so each keystroke repaints the input
  // without traversing the grouping model, DnD contexts, and every row.
  const searchInputRef = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState("")

  // Active ⇄ Archived view — read straight from the persisted UI store, like
  // `collapsedFolderIds` below. A local mirror seeded once at mount could not
  // see another writer switch the view (the mobile list, or the reveal ladder
  // that has to bring a freshly created conversation back into sight) and wrote
  // its stale copy back over theirs.
  const view = useUIStore((s) => s.channelListView)
  const setPersistedView = useUIStore((s) => s.setChannelListView)
  // The guild band folds down to the active scope row; persisted, because it
  // is a standing answer to "how much of this rail do the teams get".
  const teamsCollapsed = useUIStore((s) => s.sidebarTeamsCollapsed)
  const toggleTeams = useUIStore((s) => s.toggleSidebarTeams)
  const setView = useCallback(
    (next: ChannelListView) => {
      setPersistedView(next)
      void trackConversationViewChanged(next)
    },
    [setPersistedView]
  )

  // Folder collapse lives in the UI store, and is read straight from it — no
  // local mirror. A copy seeded once at mount could not see the mobile list
  // (or any other surface) collapsing a folder, and its write-back then
  // overwrote that surface's value with the stale snapshot. One source of
  // truth, one writer.
  const persistedCollapsed = useUIStore((s) => s.collapsedFolderIds)
  const toggleCollapsedFolder = useUIStore((s) => s.toggleCollapsedFolder)
  const collapsedFolderIds = useMemo<ReadonlySet<string>>(
    () => new Set(persistedCollapsed),
    [persistedCollapsed]
  )
  // Drops a deleted folder's collapse flag. Only on an explicit delete: the
  // folder list here is one workspace's, so pruning "ids not in the list" would
  // forget every other workspace's folded folders.
  const forgetFolderCollapse = useCallback(
    (id: string) => {
      if (collapsedFolderIds.has(id)) toggleCollapsedFolder(id)
    },
    [collapsedFolderIds, toggleCollapsedFolder]
  )
  const toggleFolderCollapsed = useCallback(
    (id: string) => {
      // Read the outcome before the write: telemetry is a side effect and the
      // store action is the thing that flips it.
      void trackConversationSectionToggled(`folder:${id}`, !collapsedFolderIds.has(id))
      toggleCollapsedFolder(id)
    },
    [collapsedFolderIds, toggleCollapsedFolder]
  )

  // Folders only group the active view (archived chats stay in date buckets).
  const modelFolders = view === "archived" ? undefined : folders

  // Group axes the model can't resolve on its own — it stays pure, so the
  // display names come from here.
  const projects = useProjectStore((s) => s.projects)
  const activeProjectId = useProjectStore((s) => s.activeProjectId)
  // The `groupBy` preference applies on every surface (ADR-0270 §3). Grouped
  // by group chat, the merged rail draws it as the scope tree — Direct, then
  // one collapsible header per group chat, each dated inside
  // (`applyTeamGroupPreviewCaps` caps each one); on any other axis it draws
  // plain group or date sections like the compact surfaces.
  const drawsScopeTree = merged && groupBy === "team"
  const dateRunsOn = drawsScopeTree && teamDateHeadings
  // The order the date headers run in — where a held (hovered) group slots a
  // run the live list only just grew. A module constant per sort.
  const dateBucketOrder = dateBucketOrderFor(sortBy)
  // What the list *browses*: the active workspace, unless the grouping is by
  // workspace. A search told to reach every workspace loads them all, but that
  // reach is the query's — with nothing typed the list, its counts, "mark all
  // read" and "Empty archive…" stay in this workspace.
  const browseWorkspaceId = groupBy === "workspace" ? null : (activeProjectId ?? null)
  // The pet's conversation is browsed from every workspace (it leads them all).
  const browsed = useMemo(
    () =>
      browseWorkspaceId
        ? filtered.filter(
            (session) =>
              inBrowsedWorkspace(session, browseWorkspaceId) || session.id === petConversationId
          )
        : filtered,
    [filtered, browseWorkspaceId, petConversationId]
  )
  // The browsing reach as a guild-unread scope, for the scope headers' "mark
  // all read" — it clears exactly what these rows could show.
  const listUnreadScope = useMemo<GuildUnreadScope>(
    () => browsedUnreadScope(groupBy, searchOptions, activeProjectId),
    [groupBy, searchOptions, activeProjectId]
  )
  const contentSearch = useChatHistorySearch(query, {
    enabled: searchOptions.content,
    // The query's own reach, however the list is grouped — the same workspaces
    // the title hits come from (`conversationReach`), with the conversations of
    // no workspace that every workspace lists.
    projectId: searchOptions.workspace === "all" ? undefined : (activeProjectId ?? undefined),
    includeUnscoped: true,
    // Restrict candidate collection to the view's archive partition unless the
    // user explicitly widened search across both active and archived history.
    includeArchived: searchOptions.includeArchived || view === "archived",
    archivedFilter: searchOptions.includeArchived
      ? "all"
      : view === "archived"
        ? "archived"
        : "active",
    collapseBySession: true,
    limit: 200,
  })
  const contentMatchIds = useMemo<ReadonlySet<string> | undefined>(() => {
    if (!searchOptions.content || query.trim().length < CONTENT_SEARCH_MIN_QUERY) return undefined
    return new Set(contentSearch.results.map((result) => result.sessionId))
  }, [searchOptions.content, query, contentSearch.results])
  // The message each conversation matched in (`collapseBySession`: its best
  // hit). A content-only row shows that excerpt and opens at that message
  // (sidebar audit item 6) — the same snippet and jump ⌘K's message hits use.
  const contentHits = useMemo(
    () => (contentMatchIds ? contentHitsBySession(contentSearch.results) : NO_CONTENT_HITS),
    [contentMatchIds, contentSearch.results]
  )
  // Message search needs two characters (`useChatHistorySearch`'s
  // `minQueryLength`); titles match from one. Without saying so, a one-character
  // query silently degrades to title-only and reads as a broken index.
  const contentBelowMinQuery =
    searchOptions.content &&
    query.trim().length > 0 &&
    query.trim().length < CONTENT_SEARCH_MIN_QUERY
  // A content query resolves a beat after the title hits. Until it settles the
  // result set is incomplete, so the list must not claim there is nothing.
  const contentPending = searchOptions.content && contentSearch.loading && query.trim().length > 0
  const contentTruncated =
    contentSearch.moreOlderHistory || contentSearch.indexIncomplete || contentSearch.error !== null
  // A failed content query is its own line: "refine your search" would send
  // the reader after a query that was never the problem.
  const contentFailed = searchOptions.content && contentSearch.error !== null
  const { groups: workspaceGroups, byId: workspaceById } = useWorkspaceNames()
  const agentGroups = useMemo(
    () => (characters ?? []).map((c) => ({ id: c.id, name: c.name })),
    [characters]
  )
  // The scope tree's squad order is the user's own drag order, the same one
  // the icon column and the compact band read (`use-ordered-teams.ts`).
  const teamGroups = useMemo(
    () => (teams ?? []).map((item) => ({ id: item.id, name: item.name })),
    [teams]
  )
  const storedCollapseOverrides = useUIStore((s) => s.groupCollapseOverrides)
  const setGroupCollapsedInStore = useUIStore((s) => s.setGroupCollapsed)
  // The archive keeps its own fold state. Section keys do not say which view
  // they were folded in, so folding a squad while browsing the archive used to
  // fold it in the active list too; the archive's choices are stored under a
  // prefix and read back without it.
  const groupCollapseOverrides = useMemo(
    () => collapseOverridesForView(storedCollapseOverrides, view),
    [storedCollapseOverrides, view]
  )
  const setGroupCollapsed = useCallback(
    (key: string, collapsed: boolean) => {
      setGroupCollapsedInStore(collapseKeyForView(key, view), collapsed)
      void trackConversationSectionToggled(key, collapsed)
    },
    [setGroupCollapsedInStore, view]
  )

  // Filters, sort, saved presets and the per-facet option candidates all come
  // from one controller shared with the mobile list. Active filters live in
  // the UI store (layout state, like the archive view) so the choice survives
  // reloads; presets ride in the settings blob so they follow the profile. The
  // chip row below keeps a narrowed list from ever looking like a lost one.
  //
  // The candidates are the rows the filters narrow: this side of the archive
  // split, or everything a typed query may reach.
  const filterableSessions = useMemo(
    () =>
      conversationReach(filtered, {
        query,
        view,
        browseWorkspaceId,
        activeWorkspaceId: activeProjectId,
        searchIncludesArchived: searchOptions.includeArchived,
        searchIncludesAllWorkspaces: searchOptions.workspace === "all",
        pinnedLeadId: petConversationId,
      }).pool,
    [filtered, query, view, browseWorkspaceId, activeProjectId, searchOptions, petConversationId]
  )
  const filterController = useConversationFilterController({
    sessions: filterableSessions,
    workspaces: workspaceGroups,
    folders: modelFolders,
    characters: characters ?? undefined,
    teams: teams ?? undefined,
    sidebarSettings,
    saveSidebarSettings,
    // On the compact surfaces the guild rows own the direct-vs-team axis: they
    // scope it (see `filtered`), so the `kind` facet could only ever repeat a
    // choice already on screen — or, left over from another surface, hide every
    // row with no control anywhere to undo it. The merged rail has no selected
    // scope, so there the facet is a real narrowing the menu both offers and
    // applies.
    scopeOwnsKind: !merged,
  })
  const { filters, activeFilters, filterContext } = filterController
  // Conversations with a turn in flight, for the `running` quick filter. The
  // row indicator reads the same map, so the filter and the glyphs agree.
  const runningIds = useMemo(() => inFlightIdSet(runStatusById), [runStatusById])
  // What needs you and what is working, lifted above Pinned (ADR-0270 §4).
  const attention = useConversationAttention()
  const rowAttention = useMemo(() => conversationRowAttention(attention), [attention])
  const waitingFor = useNeedsYouLines(attention.needsYou)
  const resetConversationFilters = filterController.actions.reset

  // One clock for the whole list, in the zone the rows print their times in:
  // it moves only when that calendar day turns, which is exactly when the
  // "Today / Yesterday" buckets and the rows' "14:32 → Mon" stamps must.
  const timeZone = useTimeZone()
  const dayNow = useConversationDayClock(timeZone)

  // Grouping/filtering/sorting/search now live in the shared headless model
  // (pinned → folders → the chosen axis, or a flat result list while searching).
  const { sections, total, viewEmpty, filteredCount, contentOnlyIds, activeFilterCount } =
    useConversationListModel({
      sessions: filtered,
      folders: modelFolders,
      query,
      now: dayNow,
      timeZone,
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
      // Scope-tree groups are navigation entities: every squad keeps a header
      // even with nothing under it (its context menu and "+" still work), and
      // the Chats group is always drawn. Archived browsing only lists what the
      // archive holds, so there empty headers would be noise.
      emitEmptyGroups: drawsScopeTree && view === "active",
      // The scope tree's second level: each group chat split by date. Only
      // the merged rail draws the tree.
      dateRunsInGroups: dateRunsOn,
      contentMatchIds: searchOptions.content ? contentMatchIds : undefined,
      searchIncludesArchived: searchOptions.includeArchived,
      browseWorkspaceId,
      searchIncludesAllWorkspaces: searchOptions.workspace === "all",
      liveBand: attention,
      pinnedLeadId: petConversationId,
    })

  // "Show more" previews on the scope tree: every group opens capped
  // (`TEAM_GROUP_PREVIEW_LIMIT`) so a dozen squads never push the rail's own
  // footer off screen. Lifting a cap is a transient disclosure — the answer to
  // "show me the rest right now", not a standing layout answer — so it lives
  // in local state rather than the persisted collapse map.
  const [expandedGroupPreviews, setExpandedGroupPreviews] =
    useState<ReadonlySet<string>>(EMPTY_GROUP_PREVIEWS)
  const toggleGroupPreview = useCallback((key: string) => {
    setExpandedGroupPreviews((current) => {
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }, [])
  // Capping happens *before* the pending-reorder / freeze chain below so every
  // downstream consumer — drop targets, the selection order, the reveal ladder
  // — reasons about the rows actually on screen, not the ones behind "Show
  // more". On the compact surfaces the capped set is just the model's. The
  // open conversation survives every cut: reached from search, a link or ⌘K it
  // is usually older than a group's newest few, and capped away it left the
  // rail with no row saying where the reader is.
  //
  // Not in the archive: browsing it is the reason it was opened, and a cap
  // there made "Select all" quietly mean "the first few of each group".
  const cappedSections = useMemo(
    () =>
      merged && view === "active"
        ? applyTeamGroupPreviewCaps(sections, expandedGroupPreviews, activeSessionId)
        : sections,
    [merged, view, sections, expandedGroupPreviews, activeSessionId]
  )
  // The order the user just dropped, projected over the model until the live
  // query re-emits with it persisted (see `projectPendingReorder`). Without
  // this the drop lands a few frames *before* the store: @dnd-kit resets its
  // transforms, every row glides back to where it started, and the real
  // reorder then arrives as an instant DOM swap — two similar rows read as
  // "nothing happened". Rendering the dropped order in the same tick as the
  // drop lets the overlay's drop animation carry the row into its final slot.
  const [pendingReorder, setPendingReorder] = useState<PendingReorder | null>(null)
  // Counts the hand reorders, so the hover hold below lets each one through.
  const [reorderRevision, setReorderRevision] = useState(0)
  // The row being dragged — drives the DragOverlay clone that follows the
  // pointer while the source row stays put as a placeholder.
  const [activeDragId, setActiveDragId] = useState<string | null>(null)
  const projectedReorder = useMemo(
    () => projectPendingReorder(cappedSections, pendingReorder),
    [cappedSections, pendingReorder]
  )
  // Hold the order still while the pointer is in the list — the one moment a
  // moving row costs something. Read from the DOM rather than derived: whether
  // the pointer is over the list is a fact about the surface, not the model.
  const {
    sections: displaySections,
    onPointerEnter: holdOrder,
    onPointerLeave: releaseOrder,
    onPointerOver: watchPointer,
  } = useConversationOrderFreeze({
    sections: projectedReorder.sections,
    // Search results are ranked by relevance and a drag already owns the order
    // it is previewing; a freeze on top of either would be a third story about
    // where a row is.
    disabled: query.trim().length > 0 || activeDragId !== null,
    // In the scope tree an emptied squad group is still its header — fold
    // handle, context menu, "+" — so the freeze must not drop it.
    preserveEmptyGroups: merged,
    // Picking a grouping or sort from the menu inside this list, or moving a
    // row by its menu, is the reader re-arranging it on purpose; the hold must
    // follow, not pin the old order.
    orderKey: `${groupBy}:${sortBy}:${dateRunsOn ? "dated" : "flat"}:${reorderRevision}`,
    dateBucketOrder,
  })
  // Drop the projection the moment it stops being needed: `settled` means the
  // store now carries the dropped order; `stale` means the store moved
  // elsewhere and the snapshot must not override it. Either way it must not
  // linger and re-apply later against an order it never saw. Reset during
  // render (React's "adjust state from props" pattern) rather than in an
  // effect, so the frame that shows the store's order is the same frame that
  // forgets the projection — no cascade, no one-frame flash of a dead override.
  if (pendingReorder && projectedReorder.status !== "applied") setPendingReorder(null)
  // The rows on screen, top to bottom. Range selection, the arrow keys, "open
  // the next row" after an archive and the reveal ladder all read this one
  // order, so it is derived from the sections being drawn: capped, with a drop
  // projected and the hover hold applied. The model's own `orderedIds` is the
  // live order, which can differ from the rows under the pointer.
  const renderedOrderedIds = useMemo(() => {
    const ids: string[] = []
    for (const section of displaySections) {
      if ((section.kind === "folder" || section.kind === "group") && section.collapsed) continue
      for (const s of section.sessions) ids.push(s.id)
    }
    return ids
  }, [displaySections])

  // Remount token for the search field: it owns the immediate input value, so
  // clearing `query` from out here (the reveal ladder below) has to reach it.
  const [searchResetToken, setSearchResetToken] = useState(0)
  // A conversation that was just created has to be visible in this list. The
  // narrowing state is sticky and persisted — Archived view, a search still in
  // the field, a quick filter left on since yesterday — so without this the new
  // chat opens in the pane while the sidebar shows no trace of it. One rung is
  // undone per pass, cheapest first, and only while the row is genuinely
  // off screen.
  const revealListed = useCallback(
    (id: string) => filtered.some((session) => session.id === id),
    [filtered]
  )
  const revealVisible = useCallback(
    (id: string) => renderedOrderedIds.includes(id),
    [renderedOrderedIds]
  )
  const revealSteps = useCallback(
    (id: string): ConversationRevealStep[] => {
      // Last rung: the row is in a section the user folded away.
      const holder = sections.find(
        (section) =>
          (section.kind === "folder" || section.kind === "group") &&
          section.collapsed &&
          section.sessions.some((session) => session.id === id)
      )
      // First rung: the view the row lives in. A new conversation is always
      // active; a conversation reached from ⌘K or the Control Center may be
      // archived, and switching to the active view for it would only lead the
      // ladder on to clear the search and filters for a row they never hid.
      const target = filtered.find((session) => session.id === id)
      const targetView: ChannelListView = target?.archivedAt != null ? "archived" : "active"
      return [
        { active: view !== targetView, undo: () => setView(targetView) },
        {
          active: query.length > 0,
          undo: () => {
            setQuery("")
            setSearchResetToken((token) => token + 1)
          },
        },
        { active: activeFilterCount > 0, undo: resetConversationFilters },
        {
          active: holder != null,
          undo: () => {
            if (holder?.kind === "folder") toggleFolderCollapsed(holder.folder.id)
            else if (holder?.kind === "group")
              setGroupCollapsed(conversationSectionKey(holder), false)
          },
        },
        // No rung for a "Show more" cut: the cap never hides the open
        // conversation (`applyTeamGroupPreviewCaps`), and the row being
        // revealed is always the open one.
      ]
    },
    [
      sections,
      filtered,
      view,
      setView,
      query,
      setQuery,
      setSearchResetToken,
      activeFilterCount,
      resetConversationFilters,
      toggleFolderCollapsed,
      setGroupCollapsed,
    ]
  )
  const containerRef = useRef<HTMLDivElement>(null)
  const rowButton = useCallback(
    (id: string) =>
      Array.from(
        containerRef.current?.querySelectorAll<HTMLElement>("[data-session-row-select]") ?? []
      ).find((element) => element.dataset.sessionRowSelect === id) ?? null,
    []
  )
  // Scrolls only, and only as far as it must: a jump from elsewhere has put the
  // focus where the reader is going to type.
  const showRow = useCallback(
    (id: string) => {
      const show = () => {
        const row = rowButton(id)?.closest("li")
        row?.scrollIntoView({ block: "nearest" })
        return row
      }
      const row = show()
      if (!row) {
        // A list that has just mounted (the jump came from another page) draws
        // its rows once it knows its height, within this frame.
        requestAnimationFrame(show)
        return
      }
      // A section opened to show it may still be unfolding, which leaves the row
      // outside the page until it is done.
      const unfolding = row.closest("[data-slot=collapsible-content]")?.getAnimations?.() ?? []
      if (unfolding.length === 0) return
      void Promise.allSettled(unfolding.map((animation) => animation.finished)).then(show)
    },
    [rowButton]
  )
  useConversationReveal({
    activeSessionId,
    listed: revealListed,
    visible: revealVisible,
    steps: revealSteps,
    onVisible: showRow,
  })

  // One search event per settled query (debounced upstream, so this is per
  // pause in typing, not per keystroke): waits for the content index when that
  // scope is on, and reports the length of the query, never its text.
  const reportedSearchRef = useRef<string | null>(null)
  useEffect(() => {
    const trimmed = query.trim()
    if (!trimmed) {
      reportedSearchRef.current = null
      return
    }
    if (contentPending) return
    // Names the reach, never the text: which axes were widened is the useful
    // signal, and it is not derived from anything the user typed.
    const scope = describeConversationSearchScope(searchOptions)
    const stamp = `${scope}:${trimmed}`
    if (reportedSearchRef.current === stamp) return
    reportedSearchRef.current = stamp
    void trackConversationSearched({
      scope,
      query: trimmed,
      resultCount: filteredCount,
      truncated: contentTruncated,
    })
  }, [query, searchOptions, contentPending, filteredCount, contentTruncated])

  // Per-row decorations: the avatar (team sessions wear their team, direct
  // ones their character), the accent colour, and the metadata line. One
  // resolver per set of inputs, so every call inside its lifetime hands back
  // the same objects for the same answer — see `row-decorations.ts` for why
  // that is what keeps the memoized rows from re-rendering. Computed lazily,
  // per rendered row: a collapsed group or a windowed-away row costs nothing.
  const searching = query.trim().length > 0
  // Search results are one flat list, so there a list grouped by workspace has
  // no header left to say whose a row is: the active workspace is home.
  const homeWorkspaceId = searching ? (activeProjectId ?? null) : browseWorkspaceId
  const decorations = useMemo(
    () =>
      createRowDecorations({
        characterById,
        teamById,
        workspaceNameById: workspaceById,
        metadataFields,
        homeWorkspaceId,
        showCustomIcons,
        // In the merged rail a team session already sits under its squad's
        // section header, which carries the squad's avatar and name —
        // printing the name again on the row's detail line is noise.
        merged,
        // Lane-aware, and the same resolver the filter controller's model /
        // provider facets use, so a filter matches exactly the rows naming it.
        modelLabelsOf: (session, character) =>
          sessionModelLabels(
            resolveSessionModelIdentity(session, {
              ...modelContext,
              character,
              sessionRuntimeRef: recordedRuntimeRef(sessionRuntimeRefs, session.id),
            }),
            modelContext
          ),
      }),
    [
      characterById,
      teamById,
      workspaceById,
      metadataFields,
      homeWorkspaceId,
      showCustomIcons,
      merged,
      sessionRuntimeRefs,
      modelContext,
    ]
  )

  // "Move to workspace" for a selection (sidebar audit item 10).
  const workspaceMove = useBulkMoveSessionWorkspace()
  const selection = useRangeSelection(renderedOrderedIds)
  const {
    selected,
    handleClick,
    selectAll,
    selectIds,
    clear,
    isSelected,
    lastInteractionWasModified,
  } = selection

  // Explicit selection mode — "Select conversations" in the ⋯ menu, a row
  // menu's "Select", Space on a row. A modifier-built selection is a
  // file-manager gesture and stays one (a plain click opens a row and drops
  // it); a selection entered on purpose is a mode, so there a plain click
  // toggles the row instead of throwing the selection away, and the bar stays
  // up with nothing selected until "Done" or Escape. Read through a ref by the
  // click handler, which every memoized row holds.
  const [selectionMode, setSelectionMode] = useState(false)
  const selectionModeRef = useRef(false)
  useEffect(() => {
    selectionModeRef.current = selectionMode
  }, [selectionMode])
  const enterSelection = useCallback(() => setSelectionMode(true), [])
  const exitSelection = useCallback(() => {
    clear()
    setSelectionMode(false)
  }, [clear])
  // "Deselect all" empties the selection without leaving it — the bar a
  // modifier selection raised would otherwise vanish with its last row.
  const deselectAll = useCallback(() => {
    setSelectionMode(true)
    clear()
  }, [clear])

  // "Select conversations here" on a folder or scope header: selection mode,
  // pre-filled with every row of that section. A row has to be on screen to
  // stay selected (`useRangeSelection` reads through the rendered order), so
  // the section is opened first — unfolded, and past its "Show more" cut.
  // The model's sections are read through a ref: the handler rides in the
  // memoized scope-tree config and must not change with every session write.
  const sectionsRef = useRef(sections)
  useEffect(() => {
    sectionsRef.current = sections
  }, [sections])
  const selectSection = useCallback(
    (sectionKey: string) => {
      const section = sectionsRef.current.find(
        (candidate) =>
          (candidate.kind === "folder" || candidate.kind === "group") &&
          conversationSectionKey(candidate) === sectionKey
      )
      if (!section || section.sessions.length === 0) return
      if (section.kind === "folder" && section.collapsed) toggleFolderCollapsed(section.folder.id)
      if (section.kind === "group") {
        if (section.collapsed) setGroupCollapsed(sectionKey, false)
        setExpandedGroupPreviews((current) =>
          current.has(sectionKey) ? current : new Set(current).add(sectionKey)
        )
      }
      log.info("channel-list select section", { count: section.sessions.length })
      setSelectionMode(true)
      selectIds(section.sessions.map((session) => session.id))
    },
    [toggleFolderCollapsed, setGroupCollapsed, selectIds]
  )

  // Keyboard-navigation focus ring (independent of the multi-selection).
  const [focusedId, setFocusedId] = useState<string | null>(null)

  // Clear the multi-selection AND the keyboard focus whenever the user pivots
  // to a different guild/view — the visual context changes and stale state
  // would confuse the bulk-toolbar count / focus ring. `clear` is a stable
  // callback (`useCallback(..., [])` inside the hook) so it never trips this.
  useEffect(() => {
    clear()
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setFocusedId(null)
    setSelectionMode(false)
  }, [chatGuild, view, clear])

  // What the action boundary reads at call time: the rows (a handoff lock is
  // checked before a write runs, and a toast or an undo names the row) and the
  // rendered order (the open conversation's neighbour takes over when it is
  // deleted or archived). Refs, so the handlers built on them stay stable.
  const sessionsByIdRef = useRef<ReadonlyMap<string, ChatSession>>(new Map())
  const renderedOrderRef = useRef<readonly string[]>(renderedOrderedIds)
  useEffect(() => {
    sessionsByIdRef.current = new Map(sessions.map((session) => [session.id, session]))
    renderedOrderRef.current = renderedOrderedIds
  }, [sessions, renderedOrderedIds])
  const resolveSessions = useCallback(
    (ids: readonly string[]) =>
      ids.flatMap((id) => {
        const session = sessionsByIdRef.current.get(id)
        return session ? [session] : []
      }),
    []
  )
  const getRenderedOrder = useCallback(() => renderedOrderRef.current, [])

  const {
    handleNewDirect,
    handleNewTeamConversation,
    rowActions,
    extraActions,
    exportSessionId,
    closeExport,
    renamingFolderId,
    handleNewFolder,
    handleNewFolderWith,
    handleFolderRenameSettled,
    handleMoveFolder,
  } = useChannelListActions({
    folders: folders ?? EMPTY_FOLDERS,
    newFolderName: t("newFolderName"),
    resolveSessions,
    getRenderedOrder,
    activeSessionId,
    onSelect: onSelectInPlace ?? onSelect,
    onNewDirect,
    onNewTeamConversation,
    onDelete,
    onRename,
    onTogglePinned,
    onArchive,
    onUnarchive,
    onBulkDelete,
    onBulkSetPinned,
    onBulkArchive,
    onBulkUnarchive,
    onCreateFolder,
    onRenameFolder,
    onDeleteFolder,
    onReorderFolders,
    onAssignToFolder,
    onBulkAssignToFolder,
    onReorderSessions,
    onBranch,
    onFolderDeleted: forgetFolderCollapse,
  })
  // Whether the list draws folder headers right now: a search is one flat
  // result list, and a list narrowed to nothing is an empty state. A folder made
  // then has nowhere to be renamed in place, so its name is asked for first —
  // "New folder" in the ⋯ menu and "Move to folder → New folder…" alike.
  // `newFolderWith` resolves like `handleNewFolderWith`, so a cancelled dialog
  // keeps a bulk selection for another try.
  const folderHeadersDrawn = !searching && (filteredCount > 0 || (merged && activeFilters === 0))
  const [folderNameRequest, setFolderNameRequest] = useState<{
    ids: readonly string[]
    resolve: (ok: boolean) => void
  } | null>(null)
  const newFolderWith = useMemo(
    () =>
      handleNewFolderWith
        ? (ids: readonly string[]): Promise<boolean> =>
            folderHeadersDrawn
              ? handleNewFolderWith(ids)
              : new Promise<boolean>((resolve) => setFolderNameRequest({ ids, resolve }))
        : undefined,
    [handleNewFolderWith, folderHeadersDrawn]
  )
  const newEmptyFolder = useCallback(() => {
    if (folderHeadersDrawn) handleNewFolder()
    else setFolderNameRequest({ ids: [], resolve: () => {} })
  }, [folderHeadersDrawn, handleNewFolder])
  const confirmFolderName = useCallback(
    (name: string) => {
      const request = folderNameRequest
      if (!request) return
      setFolderNameRequest(null)
      if (request.ids.length === 0) handleNewFolder(name)
      else void handleNewFolderWith?.(request.ids, name).then(request.resolve)
    },
    [folderNameRequest, handleNewFolder, handleNewFolderWith]
  )
  const cancelFolderName = useCallback(() => {
    folderNameRequest?.resolve(false)
    setFolderNameRequest(null)
  }, [folderNameRequest])
  // A row's "Move to folder → New folder…". Archived rows stay in date
  // buckets (folders only group the active view), so it is not offered there.
  const handleRowNewFolder = useMemo(
    () =>
      newFolderWith && view === "active"
        ? (sessionId: string) => void newFolderWith([sessionId])
        : undefined,
    [newFolderWith, view]
  )
  // The export / share-link dialog's row, resolved while it is open.
  const exportSession = exportSessionId
    ? (sessions.find((session) => session.id === exportSessionId) ?? null)
    : null

  // Opening a row. One that surfaced only through its message content opens
  // at the message it matched.
  const openRow = useOpenContentHit({ onSelect, hits: contentHits, contentOnlyIds })
  // One that needs the reader but is not in this list (`NeedsYouElsewhere`).
  // The list keeps its search, filters and view.
  const openElsewhere = useCallback(
    (session: ChatSession) => {
      void trackConversationOpened(session.id, "click")
      onSelect(session.id, session)
    },
    [onSelect]
  )

  const handleSessionSelect = useCallback(
    (id: string, e: ReactMouseEvent) => {
      const modified = e.ctrlKey || e.metaKey || e.shiftKey
      if (selectionModeRef.current && !modified) {
        // In selection mode a plain click is the checkbox: it toggles the row
        // and opens nothing. Shift still extends a range from the anchor.
        handleClick(id, { ctrlKey: true, metaKey: false, shiftKey: false })
        return
      }
      handleClick(id, e)
      // Plain click activates the session in the chat panel; modifier-bearing
      // clicks only mutate the selection. This mirrors Explorer / Finder.
      if (!modified) {
        void trackConversationOpened(id, "click")
        openRow(id)
      }
    },
    [handleClick, openRow]
  )
  // The row menu's "Select" and Space on a row: a deliberate selection, so it
  // enters the mode as well as toggling the row.
  const handleToggleSelection = useCallback(
    (id: string) => {
      setSelectionMode(true)
      handleClick(id, { ctrlKey: true, metaKey: false, shiftKey: false })
    },
    [handleClick]
  )

  // Branched sessions show a small lineage chip; clicking it activates the
  // parent conversation in the chat panel (no selection-mutation).
  const handleJumpToParent = useCallback(
    (parentId: string) => {
      void trackConversationOpened(parentId, "parent-link")
      onSelect(parentId)
    },
    [onSelect]
  )

  const railCollapsed = useUIStore((s) => surface === "rail" && s.sidebarCollapsed)
  const setSidebarCollapsed = useUIStore((s) => s.setSidebarCollapsed)
  // Whether the controls beside the rail's search field may fold away while
  // the field is in use. A preference rather than a constant: a user who
  // searches constantly can pin them out permanently instead of paying the
  // fold per query.
  const searchCollapsible = useUIStore((s) => s.sidebarSearchCollapsible)
  // A request is answered once, when the rail is there to take the focus. An
  // answered one left standing would steal it again on every later expand.
  const [searchFocusRequest, setSearchFocusRequest] = useState(0)
  const answeredSearchFocusRef = useRef(0)
  useEffect(() => {
    if (searchFocusRequest === answeredSearchFocusRef.current || railCollapsed) return
    answeredSearchFocusRef.current = searchFocusRequest
    searchInputRef.current?.focus()
    searchInputRef.current?.select()
  }, [searchFocusRequest, railCollapsed])
  const openSearch = useCallback(() => {
    log.info("channel-list focus-search shortcut", { expand: railCollapsed })
    if (railCollapsed) setSidebarCollapsed(false)
    setSearchFocusRequest((n) => n + 1)
  }, [railCollapsed, setSidebarCollapsed])
  // The rail's field is always drawn, so "close" is just letting go of it:
  // blur returns `expanded` to false and the controls slide back out — there
  // is no trigger to hand focus to, and the app-wide `/` still works from
  // <body>.
  const closeSearch = useCallback(() => {
    searchInputRef.current?.blur()
  }, [])
  const handleContainerKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      const target = e.target as HTMLElement
      const typing =
        target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.isContentEditable ||
        target.closest('[role="menu"],[role="dialog"]') != null

      if (e.key === "Escape") {
        // An Escape that closes a menu or a dialog is spent on that: their
        // content is portaled out of this element in the DOM but not in React's
        // tree, so the key still bubbles here — and used to drop the whole
        // selection along with the ⋯ menu or the delete confirm it closed.
        if (target.closest('[role="menu"],[role="dialog"],[role="alertdialog"]') != null) return
        if (selected.size > 0 || selectionMode) {
          e.preventDefault()
          exitSelection()
        } else if (focusedId) {
          e.preventDefault()
          setFocusedId(null)
        }
        return
      }
      // Row navigation is disabled while typing in the search box / inside a
      // menu or dialog (mirrors the log-panel shortcut guards). Select-all
      // included: ⌘A in the search field or a rename box selects its text.
      if (typing) return

      // The rest acts only where the list itself holds focus — the container
      // or a row's own button. Any other control inside it (a row's ⋯ trigger,
      // a folder or group header, "Show more", a drag handle mid keyboard-drag)
      // keeps its own Enter / arrow behaviour instead of having it spent on a
      // stale focus ring.
      const rowButton = target.closest<HTMLElement>("[data-session-row-select]")
      const onList = target === e.currentTarget || (rowButton !== null && rowButton === target)
      if (!onList) return

      const isCtrlA = (e.ctrlKey || e.metaKey) && (e.key === "a" || e.key === "A")
      if (isCtrlA && renderedOrderedIds.length > 0) {
        e.preventDefault()
        selectAll()
        return
      }
      if (e.key === "/") {
        e.preventDefault()
        openSearch()
        return
      }
      if (renderedOrderedIds.length === 0) return
      // A row's button knows which row it is even before the ring caught up.
      const fromId = rowButton?.dataset.sessionRowSelect ?? focusedId
      const current = fromId ? renderedOrderedIds.indexOf(fromId) : -1
      const focusAt = (index: number) => {
        e.preventDefault()
        const next =
          renderedOrderedIds[Math.min(renderedOrderedIds.length - 1, Math.max(0, index))]!
        // Shift+arrow grows the selection from its anchor, file-manager style.
        // With nothing selected yet the row being left is the anchor.
        if (e.shiftKey) {
          if (selected.size === 0 && fromId) {
            handleClick(fromId, { ctrlKey: true, metaKey: false, shiftKey: false })
          }
          handleClick(next, { ctrlKey: false, metaKey: false, shiftKey: true })
        }
        setFocusedId(next)
      }
      if (e.key === "ArrowDown" || e.key === "j") focusAt(current < 0 ? 0 : current + 1)
      else if (
        e.key === "ArrowUp" &&
        !e.shiftKey &&
        current === 0 &&
        query.trim().length > 0 &&
        searchInputRef.current
      ) {
        // Above the first hit is the field that produced them: ↑ goes back
        // to it, the way ↓ came down (`handleSearchResultsKey`).
        e.preventDefault()
        searchInputRef.current.focus()
      } else if (e.key === "ArrowUp" || e.key === "k")
        focusAt(current < 0 ? renderedOrderedIds.length - 1 : current - 1)
      else if (e.key === "Home") focusAt(0)
      else if (e.key === "End") focusAt(renderedOrderedIds.length - 1)
      else if (e.key === "Enter" && !rowButton && focusedId) {
        // On a row's button Enter is the button's own click, which opens the
        // row through `handleSessionSelect`; only the bare container needs it.
        e.preventDefault()
        void trackConversationOpened(focusedId, "keyboard")
        openRow(focusedId)
      }
    },
    [
      exitSelection,
      selectionMode,
      renderedOrderedIds,
      selectAll,
      selected.size,
      focusedId,
      openRow,
      openSearch,
      handleClick,
      query,
    ]
  )

  // A row's button took keyboard focus (Tab, or the ring moving onto it): the
  // ring follows, so the arrows continue from where focus actually is.
  const handleRowFocus = useCallback((id: string) => setFocusedId(id), [])
  // The single tab stop among the rows: where the ring is, else the open
  // conversation, else the first row — so tabbing in lands on something
  // meaningful and the rest of the list is one arrow key away.
  // ↓ / Enter in the search field (sidebar audit item 7): the field keeps
  // focus while it types, and without a hand-over the only ways from the words
  // to a hit were Tab or ⌘Enter, which leaves for the palette. The field has
  // already flushed its debounced query; when the list has not rendered that
  // query yet, the intent waits here for it (and for message hits still on
  // their way), so the first result is the first result of what was typed.
  const takeFocusRef = useRef<string | null>(null)
  const pendingResultsIntentRef = useRef<{ intent: SearchResultsIntent; query: string } | null>(
    null
  )
  const latestSearchRef = useRef({ query, ids: renderedOrderedIds, pending: false })
  useEffect(() => {
    latestSearchRef.current = { query, ids: renderedOrderedIds, pending: contentPending }
  }, [query, renderedOrderedIds, contentPending])
  const actOnFirstResult = useCallback(
    (intent: SearchResultsIntent, ids: readonly string[]) => {
      const first = ids[0]
      if (!first) return
      if (intent === "open") {
        log.info("channel-list open first search result")
        void trackConversationOpened(first, "keyboard")
        openRow(first)
        return
      }
      // The row's own focus handler moves the ring (`handleRowFocus`). A row
      // windowed out of the page gets the ring first, which mounts it, and the
      // focus once it is there.
      const button = rowButton(first)
      if (button) {
        button.focus()
        return
      }
      takeFocusRef.current = first
      setFocusedId(first)
    },
    [openRow, rowButton]
  )
  // Only for the row that was asked for: a ring that moves for any other reason
  // (⌘⌥] steps the open conversation) leaves the focus where the reader is.
  useLayoutEffect(() => {
    const wanted = takeFocusRef.current
    if (wanted === null || wanted !== focusedId) return
    takeFocusRef.current = null
    rowButton(wanted)?.focus()
  }, [focusedId, rowButton])
  const handleSearchResultsKey = useCallback(
    (intent: SearchResultsIntent, value: string) => {
      const latest = latestSearchRef.current
      if (latest.query === value && !(latest.ids.length === 0 && latest.pending)) {
        actOnFirstResult(intent, latest.ids)
        return
      }
      pendingResultsIntentRef.current = { intent, query: value }
    },
    [actOnFirstResult]
  )
  useEffect(() => {
    const pending = pendingResultsIntentRef.current
    if (!pending) return
    // Typed on since: that intent was for words no longer in the field.
    if (pending.query !== query) {
      pendingResultsIntentRef.current = null
      return
    }
    if (renderedOrderedIds.length === 0 && contentPending) return
    pendingResultsIntentRef.current = null
    actOnFirstResult(pending.intent, renderedOrderedIds)
  }, [query, renderedOrderedIds, contentPending, actOnFirstResult])

  const tabStopId =
    focusedId && renderedOrderedIds.includes(focusedId)
      ? focusedId
      : activeSessionId && renderedOrderedIds.includes(activeSessionId)
        ? activeSessionId
        : (renderedOrderedIds[0] ?? null)

  // App-wide shortcuts for the list, live while it is mounted (`useAppShortcut`
  // is mount-scoped, so `/settings` and the other routes never see them):
  //
  // - `/` (`app.search.focus`) focuses the conversation search from anywhere on
  //   the chat route, not only once focus is already inside the rail (which is
  //   all the container handler above can do). A collapsed rail is expanded
  //   first — the field is `inert` while collapsed, so the focus has to wait
  //   for the frame that renders it back.
  // - ⌘⌥[ / ⌘⌥] step the *active* conversation through the list's visible
  //   order (`orderedIds`, after grouping / filters / search), so the composer
  //   never has to lose focus to move between chats.
  useAppShortcut("app.search.focus", openSearch, { preventDefault: true })
  const stepActiveConversation = useCallback(
    (delta: 1 | -1) => {
      if (renderedOrderedIds.length === 0) return
      const current = activeSessionId ? renderedOrderedIds.indexOf(activeSessionId) : -1
      // No active conversation (or one the current view hides): start from
      // the end the step comes from, the way the arrow keys do.
      const target =
        current === -1
          ? delta === 1
            ? 0
            : renderedOrderedIds.length - 1
          : Math.min(renderedOrderedIds.length - 1, Math.max(0, current + delta))
      const next = renderedOrderedIds[target]
      if (!next || next === activeSessionId) return
      log.info("channel-list step conversation", { delta })
      void trackConversationOpened(next, "keyboard")
      setFocusedId(next)
      onSelect(next)
    },
    [renderedOrderedIds, activeSessionId, onSelect]
  )
  const stepNext = useCallback(() => stepActiveConversation(1), [stepActiveConversation])
  const stepPrevious = useCallback(() => stepActiveConversation(-1), [stepActiveConversation])
  useAppShortcut("shell.conversation.next", stepNext, {
    allowInEditable: true,
    preventDefault: true,
  })
  useAppShortcut("shell.conversation.previous", stepPrevious, {
    allowInEditable: true,
    preventDefault: true,
  })
  // ⌘⇧⌫ archives — or, on an archived conversation, restores — the row the
  // keyboard is on, else the open conversation. Routed through the same row
  // actions as the menu, so it gets the same lock gate, toast, Undo and "open
  // the next row" (ADR-0213). Not live in text fields: it must never eat an
  // edit chord, and the composer is where the open conversation is read. Nor
  // from inside a dialog or menu, which is asking about something else — except
  // on a row, since the narrow-window drawer holding the rows is a dialog too.
  const toggleArchiveByKeyboard = useCallback(() => {
    const focus = document.activeElement
    const focused = focus
      ?.closest("[data-session-row-select]")
      ?.getAttribute("data-session-row-select")
    if (!focused && focus?.closest('[role="dialog"],[role="alertdialog"],[role="menu"]')) return
    const id = focused ?? activeSessionId
    if (!id) return
    const [row] = resolveSessions([id])
    if (!row) return
    log.info("channel-list toggle archive by keyboard", { archived: row.archivedAt != null })
    if (row.archivedAt != null) void rowActions.onUnarchive?.(id)
    else void rowActions.onArchive?.(id)
  }, [activeSessionId, resolveSessions, rowActions])
  useAppShortcut("shell.conversation.toggleArchive", toggleArchiveByKeyboard, {
    preventDefault: true,
  })

  // Drag-and-drop: reorder any conversation section or drop a conversation onto
  // a folder. Only under the default recency sort — every other mode derives its
  // order from session data, so a persisted manual order would be ignored and
  // the grip would be promising something the list cannot keep.
  // Never inside the archive: its order is recency, and a rank written there
  // lands under the same section keys the active list reads.
  const reorderable = sortSupportsManualOrder(sortBy) && view === "active"
  const dndSensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  )
  // The team accordion's own sensors. Pointer only: a dnd-kit keyboard sensor
  // activates on Space/Enter, and on these rows those already mean "open this
  // section" — the keyboard reorder is the rows' context menu instead
  // (`onMoveTeam`). 4px rather than the list's 6px because the rows are 32px
  // tall and stacked with a 1px gap; a longer threshold read as unresponsive.
  const teamDndSensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } })
  )
  const handleTeamDragEnd = useCallback(
    (event: DragEndEvent) => {
      const next = applyDragReorder(
        teamIds,
        String(event.active.id),
        event.over ? String(event.over.id) : null
      )
      if (next) reorderTeams(next)
    },
    [reorderTeams, teamIds]
  )
  // Maps each session id to the ordered ids of the section it renders in (and
  // that section's stable key), so a drop can reorder that section (pinned /
  // date bucket / folder / recent) and tag the persisted order with the
  // section it belongs to. In a group split by date the unit is the date run
  // (`conversationReorderUnits`): a row's run follows from its timestamp, so
  // a drop into another run has no order to keep and is refused. Search
  // results aren't reorderable and are intentionally excluded. Built from the
  // *displayed* order so a second drag that starts before the store caught up
  // still reasons about what is on screen.
  const sectionIdsBySession = useMemo(() => {
    const map = new Map<string, { ids: string[]; key: string }>()
    for (const section of displaySections) {
      // Neither search results nor the live band hold an order a drag could
      // keep: one is ranked, the other is only passing through.
      if (section.kind === "search" || isLiveBandSection(section)) continue
      for (const unit of conversationReorderUnits(section)) {
        // The pet's conversation leads by being the pet's, not by a hand
        // order: it neither moves nor gives up its place to a neighbour.
        const ids = unit.sessions.map((s) => s.id).filter((id) => id !== petConversationId)
        for (const id of ids) map.set(id, { ids, key: unit.key })
      }
    }
    return map
  }, [displaySections, petConversationId])
  const pinDropHostRef = useRef<HTMLDivElement>(null)
  const [dropPreview, setDropPreview] = useState<ConversationDropPreview | null>(null)
  // "This is the row you just moved": the same landing mark conversation
  // jumps use, so a reorder between look-alike rows still answers which one
  // moved once the drop animation has finished.
  const {
    flash: flashSettled,
    flashId: settledId,
    flashNonce: settledNonce,
    holdMs: settleHoldMs,
  } = useJumpFlash()
  // One object per landing, not per render: it is a prop of the memoized list.
  const settled = useMemo(
    () => (settledId ? { id: settledId, nonce: settledNonce, holdMs: settleHoldMs } : null),
    [settledId, settledNonce, settleHoldMs]
  )
  const handleDragStart = useCallback(
    (e: DragStartEvent) => {
      setActiveDragId(String(e.active.id))
    },
    [setActiveDragId]
  )
  const handleDragCancel = useCallback(() => {
    setActiveDragId(null)
    setDropPreview(null)
  }, [setActiveDragId])
  const handleDragOver = useCallback(
    (e: DragOverEvent) => {
      // A scope-tree header drag never produces a conversation drop preview —
      // it reorders groups, handled wholesale in `handleDragEnd`.
      if (e.active.data?.current?.type === "team") {
        setDropPreview(null)
        return
      }
      const activeId = String(e.active.id)
      const overId = e.over ? String(e.over.id) : null
      const overSection = overId ? sectionIdsBySession.get(overId) : undefined
      setDropPreview(
        overId && overSection
          ? resolveConversationDropPreview(activeId, overId, overSection.ids)
          : null
      )
    },
    [sectionIdsBySession]
  )
  // Every row of the section keyed `key`, in stored order — what a filter, a
  // "Show more" cut and the live band leave out of the rows on screen included.
  // Built when a reorder is made, never per render.
  const wholeSection = useCallback(
    (key: string): readonly ChatSession[] =>
      buildConversationSections(filtered, modelFolders ?? EMPTY_FOLDERS, {
        query: "",
        view,
        now: dayNow,
        timeZone,
        collapsedFolderIds,
        groupBy,
        sortBy,
        workspaces: workspaceGroups,
        agents: agentGroups,
        teams: teamGroups,
        dateRunsInGroups: dateRunsOn,
        browseWorkspaceId,
        pinnedLeadId: petConversationId,
      })
        .sections.flatMap(conversationReorderUnits)
        .find((unit) => unit.key === key)
        ?.sessions.filter((session) => session.id !== petConversationId) ?? [],
    [
      filtered,
      modelFolders,
      view,
      dayNow,
      timeZone,
      collapsedFolderIds,
      groupBy,
      sortBy,
      workspaceGroups,
      agentGroups,
      teamGroups,
      dateRunsOn,
      browseWorkspaceId,
      petConversationId,
    ]
  )
  // Write a section's new hand order and show it until the store catches up.
  const persistSectionOrder = useCallback(
    (
      section: { key: string; ids: readonly string[] },
      ids: string[],
      movedId: string,
      via: "keyboard" | "pointer" | "menu"
    ) => {
      if (!rowActions.onReorderSessions) return
      void trackConversationReordered({
        sectionKey: section.key,
        before: [...section.ids],
        after: ids,
        via,
      })
      // Snapshot the *store's* order for this section (not the displayed one):
      // the projection overrides exactly that snapshot and steps aside the
      // moment the live query moves. Persist first so a synchronous throw
      // never leaves a projection with nothing behind it.
      const stored = cappedSections
        .flatMap(conversationReorderUnits)
        .find((unit) => unit.key === section.key)
      const baseIds = stored ? stored.sessions.map((s) => s.id) : [...section.ids]
      const pending: PendingReorder = { sectionKey: section.key, baseIds, ids }
      const persisted = rowActions.onReorderSessions(
        sectionOrderToPersist(wholeSection(section.key), ids, section.key),
        section.key
      )
      setPendingReorder(pending)
      setReorderRevision((revision) => revision + 1)
      flashSettled(movedId)
      // A refused or failed write (already toasted by the action boundary)
      // means the store will never catch up — let go rather than keep showing
      // an order that does not exist.
      void persisted.then((ok) => {
        if (ok) return
        log.warn("channel-list reorder persist failed")
        setPendingReorder((current) => (current === pending ? null : current))
        setReorderRevision((revision) => revision + 1)
      })
    },
    [cappedSections, rowActions, flashSettled, wholeSection, setPendingReorder, setReorderRevision]
  )
  const handleDragEnd = useCallback(
    (e: DragEndEvent) => {
      setActiveDragId(null)
      setDropPreview(null)
      // A scope-tree header drag is a *group* reorder, not a conversation
      // drop: the squads re-sort among themselves, through the same
      // persistence the compact band's rows use.
      if (e.active.data?.current?.type === "team") {
        // Landing on another squad's header targets that squad; landing on a
        // conversation row targets the squad its group belongs to (its
        // section key is `team:<id>`, or `team:<id>/date:<bucket>` for a row
        // in one of the group's date runs), so the whole block is a drop zone.
        const overId = e.over ? String(e.over.id) : null
        const overRowKey = overId ? sectionIdsBySession.get(overId)?.key : undefined
        const overKey = overRowKey ? owningGroupSectionKey(overRowKey) : undefined
        const targetId =
          e.over?.data?.current?.type === "team"
            ? overId
            : overKey?.startsWith("team:")
              ? overKey.slice("team:".length)
              : null
        const next = applyDragReorder(teamIds, String(e.active.id), targetId)
        if (next) reorderTeams(next)
        return
      }
      // Reorder is scoped to the section the drop target lives in.
      const overId = e.over ? String(e.over.id) : null
      const overSection = overId ? sectionIdsBySession.get(overId) : undefined
      const action = resolveConversationDrop(
        e.active ? { id: String(e.active.id), data: e.active.data.current } : null,
        e.over ? { id: overId!, data: e.over.data.current } : null,
        overSection?.ids ?? []
      )
      if (!action) return
      if (action.type === "assign") {
        void rowActions.onAssignToFolder?.(action.sessionId, action.folderId)
        return
      }
      if (action.type === "pin") {
        // The same pin writer as the row menu: lock refusal, failure toast and
        // the "Pinned" confirmation all come from the action boundary.
        void rowActions.onTogglePinned?.(action.sessionId, true)
        return
      }
      if (!overSection) return
      persistSectionOrder(
        overSection,
        action.ids,
        String(e.active.id),
        e.activatorEvent instanceof KeyboardEvent ? "keyboard" : "pointer"
      )
    },
    [sectionIdsBySession, rowActions, persistSectionOrder, teamIds, reorderTeams, setActiveDragId]
  )
  // The row menu's Move up / down / to top / to bottom: the same reorder a
  // drop makes, without a pointer drag — one place at a time, or straight to
  // the end a drag would have to scroll a long section for.
  const moveInSection = useCallback(
    (id: string, move: SectionMove) => {
      const unit = sectionIdsBySession.get(id)
      if (!unit) return
      const index = unit.ids.indexOf(id)
      const target = move === "first" ? 0 : move === "last" ? unit.ids.length - 1 : index + move
      if (index < 0 || target < 0 || target >= unit.ids.length) return
      const next = [...unit.ids]
      next.splice(target, 0, ...next.splice(index, 1))
      persistSectionOrder(unit, next, id, "menu")
    },
    [sectionIdsBySession, persistSectionOrder]
  )
  // Handed to every row through a ref: the section map is rebuilt on every
  // list change, and a fresh callback would re-render each memoized row.
  const moveInSectionRef = useRef(moveInSection)
  useEffect(() => {
    moveInSectionRef.current = moveInSection
  }, [moveInSection])
  const handleMoveInSection = useCallback(
    (id: string, move: SectionMove) => moveInSectionRef.current(id, move),
    []
  )

  // Toolbar visibility: always in selection mode; otherwise when ≥2 are
  // selected OR when a single row was selected via a modifier (so the user
  // can still pin/unpin/delete just that one row without round-tripping
  // through the per-row menu). Plain single click — the normal "open this
  // conversation" gesture — never pops the toolbar so it stays out of the way.
  const toolbarVisible =
    selectionMode || selected.size >= 2 || (selected.size === 1 && lastInteractionWasModified)
  // The rows wear the selection ring only while a selection is actually in
  // play — the same predicate as the toolbar. A plain click also records the
  // row as the range anchor (`useRangeSelection`), and ringing it then put a
  // second highlight on the open conversation.
  const isSelectionShown = useCallback(
    (id: string) => toolbarVisible && isSelected(id),
    [toolbarVisible, isSelected]
  )
  // While the search field is expanded (focused or holding text — see
  // `ChannelListSearch`) it owns its row: the scope and filter controls
  // beside it fold under its right edge until it lets go. Sheet and merged
  // rail play the same gesture on the same signal; the always-open
  // preference (`sidebarSearchCollapsible` off) pins the merged row's
  // controls out permanently.
  const [searchExpanded, setSearchExpanded] = useState(false)
  const searchControlsFolded = merged && searchCollapsible && searchExpanded
  // …but only the controls' place in the row is given up, not the controls: a
  // held query gets them back on a line of its own, with what it searches
  // spelled out, so its reach can be read and changed without clearing it.
  const searchReachVisible = searching && (merged ? searchControlsFolded : searchExpanded)
  // Filter chips self-hide when nothing is set; this is the same predicate so
  // the chrome block (and its divider) only renders when a chip could.
  const chipsVisible = conversationFilterChipsVisible(filterController, true)
  // The status lines under the field (content-search hints) are chrome too.
  const searchStatusVisible = contentBelowMinQuery || (contentTruncated && query.trim().length > 0)
  // Everything under the field slot that is not the field: the archived chip,
  // the filter chips, the bulk bar, the status lines. In the merged rail this
  // is what opens the strip below New chat — the field itself no longer does.
  const secondaryChromeVisible =
    view === "archived" ||
    searchReachVisible ||
    chipsVisible ||
    toolbarVisible ||
    searchStatusVisible

  // Per-scope unread counts for the scope tree's group headers, aggregated from
  // the unread read the rows already hold — the headers used to run a second
  // live query over the same table (`useGuildUnread`). Over *this* list, too:
  // a header now counts exactly the unread conversations that sit under it,
  // never one from a workspace the tree is not showing.
  const scopeUnread = useMemo(
    () => (drawsScopeTree ? aggregateGuildUnread(browsed, unreadById) : null),
    [drawsScopeTree, browsed, unreadById]
  )
  const mutedTeamIds = useMutedTeamIds()
  // One object per change, not per render — it is a prop of the memoized list.
  const scopeTree = useMemo<ScopeTreeConfig | undefined>(
    () =>
      drawsScopeTree && scopeUnread
        ? {
            archived: view === "archived",
            teamById,
            unreadDm: scopeUnread.dm,
            unreadTeams: scopeUnread.teams,
            mutedTeamIds,
            teamOrderIds: teamIds,
            teamCount: teamById.size,
            previewExpanded: expandedGroupPreviews,
            onTogglePreview: toggleGroupPreview,
            onNewConversation: handleNewTeamConversation,
            onMoveTeam: moveTeam,
            unreadScope: listUnreadScope,
            onSelectSection: selectSection,
          }
        : undefined,
    [
      drawsScopeTree,
      scopeUnread,
      mutedTeamIds,
      view,
      teamById,
      teamIds,
      expandedGroupPreviews,
      toggleGroupPreview,
      handleNewTeamConversation,
      moveTeam,
      listUnreadScope,
      selectSection,
    ]
  )
  // Whether the conversation list scroll viewport is off the top — drives
  // the hairline under the pinned upper chrome in the merged rail.
  const [listScrolled, setListScrolled] = useState(false)
  // Rows are placed at this height before they measure themselves (windowed
  // sections only).
  const rowEstimate = estimateRowHeight(density, showPreview, metadataFields.length > 0)
  const handleListScroll = useCallback((event: React.UIEvent<HTMLElement>) => {
    const target = event.target as HTMLElement
    // Only the viewport's own scroll — a nested scroller (a long menu) must
    // not flip the hairline.
    if (target.dataset.slot !== "scroll-area-viewport") return
    setListScrolled(target.scrollTop > 0)
  }, [])

  // The exits a search that found nothing offers. Clearing reaches into the
  // field the same way the reveal ladder does (a remount drops its own
  // value); "search everywhere" hands the words to the command palette, as the
  // field's own button does; and each axis the search scope leaves closed is
  // offered as one click — the scope control is folded away under a held
  // query, which is exactly when a reader needs it.
  const clearSearchFromList = useCallback(() => {
    setQuery("")
    setSearchResetToken((token) => token + 1)
  }, [setQuery, setSearchResetToken])
  const multipleWorkspaces = projects.length > 1
  const searchEverywhere = useCallback(() => {
    requestCommandPalette({
      query: everywhereSearchQuery(query, { multipleWorkspaces }),
      scope: "chats",
    })
  }, [query, multipleWorkspaces])
  // Merged against the optimistic settings, not the rendered ones: two
  // widenings clicked before the store echoes the first must both stick.
  const widenSearch = useCallback(
    (patch: Partial<ResolvedConversationSearchOptions>) => {
      saveSidebarSettings({
        search: { ...resolveConversationSearchOptions(sidebarSettingsRef.current), ...patch },
      })
    },
    [saveSidebarSettings]
  )
  const markArchivedRows =
    view === "active" || (query.trim().length > 0 && searchOptions.includeArchived)
  // Every archived conversation in the list's scope — not the rendered ones:
  // the count on the way in and "Empty archive" both mean all of it.
  const archivedInScope = useMemo(() => browsed.filter((s) => s.archivedAt != null), [browsed])
  const [emptyArchiveOpen, setEmptyArchiveOpen] = useState(false)
  const tArchiveScope = useTranslations("conversations.archive")
  const router = useRouter()
  const openConversationManager = useCallback(() => {
    log.info("channel-list open conversation manager", { view })
    router.push(conversationManagerHref(view))
  }, [router, view])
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

  // Canvas guild has its own dedicated rail; do not render the chat
  // session list when the user is in canvas mode.
  if (selectedGuild.kind === "canvas") {
    return null
  }
  // A plugin view container owns the middle column — render its panel
  // (B1) instead of the chat session list.
  if (selectedGuild.kind === "plugin-view") {
    return <PluginViewContainerPanel containerId={selectedGuild.containerId} />
  }
  // The list's own actions (display options, archived toggle, new). Drawn in
  // the title row when that row is inline; when the title is projected into
  // the title bar they move down beside the search field instead — three
  // list-management buttons in the window chrome read as clutter.
  const headerActionProps: HeaderActionsProps = {
    selectedGuild: chatGuild,
    team: team ?? null,
    view,
    density,
    showPreview,
    showCustomIcons,
    showTimestamps,
    groupBy,
    teamDateHeadings,
    sortBy,
    showUnreadBadges,
    searchOptions,
    metadataFields,
    titleMotion,
    onUpdateDisplay: saveSidebarSettings,
    onToggleView: () => setView(view === "active" ? "archived" : "active"),
    archivedCount: archivedInScope.length,
    onManageConversations: openConversationManager,
    onEmptyArchive: archivedInScope.length > 0 ? () => setEmptyArchiveOpen(true) : undefined,
    onNewFolder: view === "active" && onCreateFolder ? newEmptyFolder : undefined,
    onSelectConversations: enterSelection,
    // Nothing on screen to select, or a selection already in play.
    selectConversationsDisabled: renderedOrderedIds.length === 0 || toolbarVisible,
    onNewDirect: handleNewDirect,
    onNewTeamConversation: handleNewTeamConversation,
    groupChats: teams ?? NO_TEAMS,
  }
  // The guild group under the list: Chats first, then every team in the user's
  // own order. One block, always in the same place — selecting a scope must
  // not move the search field or the list (`sidebar-guild-sections.tsx`).
  const guildRows = guildSectionRows(teams ?? [])
  const activeGuild = activeGuildKey(chatGuild)

  // The one field instance, wherever it is drawn: the rail row morph keeps it
  // mounted (hidden) so closing is the opening played backwards — unmounting
  // at either end is what made the toggle read as a glitch.
  const searchField = (
    <ChannelListSearch
      key={searchResetToken}
      inputRef={searchInputRef}
      onQueryChange={setQuery}
      onExpandedChange={setSearchExpanded}
      compact={merged}
      resting={merged && searchCollapsible && !searchExpanded}
      multipleWorkspaces={projects.length > 1}
      onResultsKey={handleSearchResultsKey}
      onRequestClose={merged ? closeSearch : undefined}
    />
  )
  // The rail's first row: the toggle (or, where the title bar has that, the
  // list's name) at the window edge, then search, filter and the list's own
  // menu. Search rests as an icon; the moment it wakes (a click, `/`, text
  // already in it) the field takes the row from the name and the filter, on
  // the shared shell clock, and gives it back when it rests. Nothing below
  // moves. Pinned open by preference, the field and the controls that tune it
  // are always out.
  const searchAwake = searchExpanded || !searchCollapsible
  const railTopRow = merged ? (
    <div
      className={cn(
        "flex h-[var(--chrome-h)] shrink-0 items-center gap-0.5 px-2",
        side === "right" && "flex-row-reverse"
      )}
      data-testid="channel-list-top-row"
    >
      {toggle && onToggle ? (
        <ConversationListToggle
          action={toggle}
          side={side}
          onToggle={onToggle}
          testId={toggle === "collapse" ? "sidebar-collapse" : "sidebar-peek-pin"}
        />
      ) : null}
      <div
        className={cn(
          "flex min-w-0 items-center overflow-hidden",
          `transition-[flex-grow,opacity] ${SHELL_DOCK_TIMING_CLASS}`,
          searchAwake ? "flex-[0_1_0px] opacity-0" : "flex-[1_1_0px] opacity-100"
        )}
      >
        {toggle ? null : (
          <h2 className="truncate px-2.5 text-[13px] font-semibold">{t("conversationsTitle")}</h2>
        )}
      </div>
      <div
        data-testid="channel-list-search-shell"
        data-awake={searchAwake || undefined}
        title={searchAwake ? undefined : t("searchShortcutHint")}
        className={cn(
          "flex h-7 min-w-7 items-center overflow-hidden rounded-md",
          `transition-[flex-grow,background-color] ${SHELL_DOCK_TIMING_CLASS}`,
          searchAwake
            ? "flex-[1_1_1.75rem] bg-foreground/[0.045] hover:bg-foreground/[0.07] has-[input:focus-visible]:bg-background has-[input:focus-visible]:shadow-[inset_0_0_0_1px_var(--border)]"
            : "flex-[0_0_1.75rem] hover:bg-foreground/[0.07]"
        )}
      >
        {searchField}
        {searchCollapsible ? null : (
          // Inside the field it governs: how far a query looks is not a
          // display preference and does not belong in a settings page. A
          // resting field shows it once there is a query to reach with
          // (`searchReachVisible`).
          <ConversationSearchScopeControl
            model={filterController}
            side="right"
            triggerClassName={SEARCH_SHELL_CONTROL_CLASS}
            testId="channel-list-search-scope"
            view={view}
          />
        )}
      </div>
      <div
        data-testid="channel-list-search-controls"
        className={cn(
          "flex shrink-0 items-center overflow-hidden",
          `transition-[max-width,opacity] ${SHELL_DOCK_TIMING_CLASS}`,
          searchControlsFolded ? "max-w-0 opacity-0" : "max-w-7 opacity-100"
        )}
        inert={searchControlsFolded || undefined}
        aria-hidden={searchControlsFolded || undefined}
      >
        <ConversationFilterMenu
          model={filterController}
          side="right"
          triggerClassName={LIST_CONTROL_CLASS}
          testId="channel-list-filter-trigger"
        />
      </div>
      {/* The list's own actions keep the row's end whatever state the field
          is in — reachable while it is awake and while it rests. */}
      <HeaderActions
        layout="compact"
        className="text-muted-foreground hover:text-foreground"
        {...headerActionProps}
      />
    </div>
  ) : null
  // The field as a row of its own — the Sheet only; the merged rail draws it
  // inside `railTopRow` instead.
  const searchFieldRow = (
    <div className="flex items-center gap-1.5 px-3 pt-2.5 pb-2.5">
      {searchField}
      {/* Collapsed rather than unmounted, on the same clock the field
          grows on: the two are one gesture, and swapping these out in a
          single frame made the field's opening read as a glitch. They
          keep their box while it plays, which is what stops the row from
          reflowing under the pointer. */}
      <div
        data-testid="channel-list-search-actions"
        data-hidden={searchExpanded || undefined}
        aria-hidden={searchExpanded || undefined}
        inert={searchExpanded || undefined}
        className={cn(
          "flex items-center gap-1.5 overflow-hidden",
          `transition-[max-width,opacity] ${SHELL_DOCK_TIMING_CLASS}`,
          searchExpanded ? "max-w-0 opacity-0" : "max-w-40 opacity-100"
        )}
      >
        <ConversationSearchScopeControl
          model={filterController}
          side="bottom"
          triggerClassName="size-8 rounded-md"
          testId="channel-list-search-scope"
          view={view}
        />
        <ConversationFilterMenu
          model={filterController}
          side="bottom"
          triggerClassName="size-8 rounded-md"
          testId="channel-list-filter-trigger"
        />
      </div>
    </div>
  )
  // The chrome that is not the field: the archived-view chip, the filter
  // chips, the bulk bar and the search status lines. The compact surfaces pin
  // it above their scoped list; the merged rail slides it open under "New
  // chat" only while it has something to say.
  const secondaryChrome = (
    <>
      {searchReachVisible ? (
        <div
          className="flex min-w-0 items-center gap-1 px-2 pb-1"
          data-testid="channel-list-search-reach"
        >
          <ConversationSearchScopeControl
            model={filterController}
            labelled
            side="bottom"
            triggerClassName="flex-1"
            testId="channel-list-search-reach-scope"
            view={view}
          />
          <ConversationFilterMenu
            model={filterController}
            side={merged ? "right" : "bottom"}
            triggerClassName={merged ? SEARCH_SHELL_CONTROL_CLASS : "size-8 rounded-md"}
            testId="channel-list-search-reach-filter"
          />
        </div>
      ) : null}
      {merged && view === "archived" ? (
        // Where you are, now that neither a heading row nor the archived
        // toggle is on screen: a chip that says it and takes you back.
        <div className="px-2 pb-2">
          <button
            type="button"
            onClick={() => setView("active")}
            // The name starts with what the chip shows ("Archived") and then
            // says what pressing it does.
            aria-label={t("archivedChipAria")}
            title={t("viewActive")}
            data-testid="channel-list-archived-chip"
            className="inline-flex h-6 max-w-full items-center gap-1.5 rounded-full border border-border/60 bg-muted/50 pr-1.5 pl-2 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <ArchiveIcon className="size-3 shrink-0" aria-hidden />
            <span className="truncate">{t("archivedTitleSuffix")}</span>
            <XIcon className="size-3 shrink-0" aria-hidden />
          </button>
        </div>
      ) : null}
      <ConversationFilterChips
        model={filterController}
        // What is on screen, so folding a group moves the number. The empty
        // state below still branches on `filteredCount` — collapsing
        // everything is not "your filters matched nothing".
        shown={renderedOrderedIds.length}
        total={total}
        pinnedViewsShown
        className="px-3 pb-2"
        testId="channel-list-filter-chips"
      />
      <ChannelListBulkActions
        visible={toolbarVisible}
        selected={selected}
        orderedIds={renderedOrderedIds}
        sessions={filtered}
        archived={view === "archived"}
        onDelete={rowActions.onBulkDelete}
        onSetPinned={rowActions.onBulkSetPinned}
        onArchive={rowActions.onBulkArchive}
        onUnarchive={rowActions.onBulkUnarchive}
        onMarkRead={rowActions.onBulkMarkRead}
        onMarkUnread={rowActions.onBulkMarkUnread}
        unreadIds={unreadIds}
        folders={modelFolders}
        onMoveToFolder={view === "active" ? rowActions.onBulkAssignToFolder : undefined}
        onNewFolder={view === "active" ? newFolderWith : undefined}
        newFolderProjectId={activeProjectId}
        workspaceTargets={workspaceMove.workspaceTargets}
        onMoveToWorkspace={workspaceMove.offered ? workspaceMove.moveMany : undefined}
        movingWorkspace={workspaceMove.busy}
        onSelectAll={selectAll}
        // The rows on screen: folded groups and "Show more" cuts stay out.
        selectAllCovers="shown"
        onDeselectAll={deselectAll}
        onClear={exitSelection}
      />
      {contentBelowMinQuery ? (
        <p className="px-3 pb-1 text-[11px] text-muted-foreground" role="status">
          {t("searchContentMinQuery", { count: CONTENT_SEARCH_MIN_QUERY })}
        </p>
      ) : contentFailed && query.trim() ? (
        <p
          className="px-3 pb-1 text-[11px] text-destructive"
          role="status"
          data-testid="channel-list-search-content-failed"
        >
          {t("searchContentFailed")}
        </p>
      ) : contentTruncated && query.trim() ? (
        <p className="px-3 pb-1 text-[11px] text-muted-foreground" role="status">
          {t("searchTruncated")}
        </p>
      ) : null}
    </>
  )
  const searchChrome = (
    <>
      <ChannelListPinnedViews model={filterController} />
      {/* The Sheet's field is a permanent row — there is no rail morph on
          this path, only the field's own expanded fold above. */}
      {searchFieldRow}
      {secondaryChrome}
      <Separator className="opacity-60" />
    </>
  )

  const rows = (
    // Permanent, like the chat surfaces' own boundaries (`chat:list`,
    // `chat:message`): the sidebar re-renders on every session write, every
    // unread tick and every filter change, so `react:sidebar:channel-list` in
    // the PerfHud is how a regression here is seen at all. It was added as a
    // one-off diagnostic; the question it asked (does the history list churn?)
    // is exactly the one that keeps coming back.
    <PerfBoundary id="sidebar:channel-list">
      <div
        ref={containerRef}
        // Flat `bg-background/70`, not a gradient. `bg-gradient-to-b
        // from-background/70 to-background/35` is a `background-image`, and the
        // tonality rules only swap `background-color` — so the gradient painted
        // over the wallpaper the chat pane beside it was showing (the same
        // defect as the composer bar, see globals.css §4d). One flat surface
        // also matches the chat header, which is on this same tier.
        // The container is a tab stop (the arrow keys drive the rows from it),
        // so it has to show when it holds focus; inset, because the rail's
        // edges clip anything drawn outside it.
        className="flex h-full min-h-0 flex-1 flex-col bg-background/70 outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset"
        data-tonality="translucent"
        data-slot="conversation-list"
        // With rows on screen the tab stop is a row (`tabStopId`); the bare
        // container only takes one when there is no row to land on.
        tabIndex={renderedOrderedIds.length > 0 ? -1 : 0}
        data-testid="channel-list-keyboard-root"
        onKeyDown={handleContainerKeyDown}
        {...densitySurfaceProps("sidebar", appearanceDensity)}
      >
        <Header
          outlet={headerOutlet}
          // No bar above (the web shell's default) but this rail is still the
          // expanded workspace sidebar — no guild title row either.
          workspaceChrome={merged}
          {...headerActionProps}
        />
        {merged ? (
          // Fixed upper chrome above the conversation list: the row of
          // controls and New conversation stay outside the list viewport so
          // scrolling moves only the conversation / team list below. The
          // shell navigation is never here (ADR-0270 §2): the icon rail
          // carries it on every route. Once the list is off the top, a
          // hairline marks the divide.
          <div
            className={cn(
              "relative z-20 flex max-h-[55%] min-h-0 shrink-0 flex-col transition-shadow duration-150",
              listScrolled && "shadow-[0_1px_0_0_var(--border)]"
            )}
            data-testid="channel-list-pinned-strip"
            data-scrolled={listScrolled || undefined}
          >
            {railTopRow}
            <SidebarNewConversationButton onNewDirect={handleNewDirect} />
            <ChannelListPinnedViews model={filterController} />
            {/* What the search and the filters surface (archived chip, filter
                chips, the bulk bar, status hints) slides open right above the
                rows it is about instead of shoving them down in one frame. */}
            <div className="shrink-0" data-testid="channel-list-sticky-chrome">
              <Collapsible open={secondaryChromeVisible}>
                <CollapsibleContent className="overflow-hidden data-[state=open]:animate-collapsible-down data-[state=closed]:animate-collapsible-up motion-reduce:animate-none">
                  {secondaryChrome}
                </CollapsibleContent>
              </Collapsible>
            </div>
          </div>
        ) : (
          searchChrome
        )}
        {loading ? null : (
          <NeedsYouElsewhere
            needsYou={attention.needsYou}
            shownIds={renderedOrderedIds}
            onOpen={openElsewhere}
            className="shrink-0 px-2 py-1"
            testId="channel-list-needs-you-elsewhere"
          />
        )}
        {/* Where "drop here to pin" shows during a drag (`PinDropZone`): over the
            foot of the chrome above, taking no room of its own. */}
        <div ref={pinDropHostRef} className="relative z-30 h-0 shrink-0" />
        <ScrollArea
          // Dedicated scrolling region for the conversation / team list only.
          // Expanding a team header or lifting a "Show more" cap stays inside
          // this viewport without moving the fixed upper chrome or footer.
          className={cn(
            merged ? "min-h-0" : "min-h-[30%]",
            "flex-1 [&_[data-slot=scroll-area-viewport]>div]:!block",
            // A thin scrollbar that shows while scrolling or hovering (Radix's
            // default `hover` type) — hidden outright, a long history gave no
            // sign of where in it you were.
            "[&_[data-slot=scroll-area-scrollbar]]:w-1.5",
            // Keyboard-scrolled rows stop clear of one stuck section header.
            "[&_[data-slot=scroll-area-viewport]]:scroll-pt-7"
          )}
          // `scroll` does not bubble, and React delegates it to the element
          // that scrolled — the Radix viewport inside, not this root. The
          // capture phase does reach the root, which is what the hairline
          // under the pinned chrome needs.
          onScrollCapture={handleListScroll}
          onMouseEnter={holdOrder}
          onMouseLeave={releaseOrder}
          onMouseOver={watchPointer}
        >
          {onRetryLoad ? (
            <div role="alert" className="flex flex-col items-center gap-2 px-4 py-6 text-center">
              <p className="text-xs text-muted-foreground">{t("loadFailed")}</p>
              <Button size="sm" variant="outline" onClick={onRetryLoad}>
                {t("retryLoad")}
              </Button>
            </div>
          ) : loading && total === 0 ? (
            <SessionListLoading />
          ) : viewEmpty && view === "archived" ? (
            <ConversationListEmptyState
              archived
              team={chatGuild.kind === "team"}
              onShowActive={() => setView("active")}
            />
          ) : viewEmpty && !merged ? (
            // One line, not a second New button: the list's own "+" heads it
            // (ADR-0270 §5).
            <p
              className="px-4 py-6 text-center text-xs text-muted-foreground"
              data-testid="channel-list-empty-state"
            >
              {chatGuild.kind === "team" ? t("emptyLine.team") : t("emptyLine.dm")}
            </p>
          ) : filteredCount === 0 && contentPending ? (
            // Message hits land a beat after the title hits, so until the index
            // answers the result set is incomplete. Claiming "no results for X"
            // here and then filling the list a moment later is the worst of both
            // — it reads as a miss and then contradicts itself.
            <p
              className="px-4 py-6 text-center text-xs text-muted-foreground"
              role="status"
              data-testid="channel-list-search-pending"
            >
              {t("searchingMessages")}
            </p>
          ) : filteredCount === 0 && (!merged || query.trim().length > 0 || activeFilters > 0) ? (
            // Three different reasons a non-empty view can show nothing, and
            // they need different exits: refine the query, drop the filters, or
            // both. A single "no results" line leaves the user hunting for the
            // filter they forgot they set. In the merged rail, though, an
            // unnarrowed zero means the account simply has no conversations —
            // the scope tree below draws that itself (a quiet hint row under
            // each header), which is also how the squads stay reachable.
            <ConversationNarrowedEmptyState
              query={query.trim()}
              activeFilters={activeFilters}
              onClearFilters={resetConversationFilters}
              onClearSearch={clearSearchFromList}
              onSearchEverywhere={searchEverywhere}
              widenings={searchWidenings}
              onWiden={widenSearch}
            />
          ) : (
            <DndContext
              sensors={dndSensors}
              collisionDetection={conversationCollision}
              onDragStart={handleDragStart}
              onDragOver={handleDragOver}
              onDragEnd={handleDragEnd}
              onDragCancel={handleDragCancel}
            >
              <ConversationSections
                sections={displaySections}
                scopeTree={scopeTree}
                dropPreview={dropPreview}
                activeDragId={activeDragId}
                pinDropHostRef={pinDropHostRef}
                settled={settled}
                activeSessionId={activeSessionId}
                focusedId={focusedId}
                density={density}
                showPreview={showPreview}
                showTimestamps={showTimestamps}
                now={dayNow}
                rowEstimate={rowEstimate}
                searchQuery={query.trim()}
                contentOnlyIds={contentOnlyIds}
                contentHits={contentHits}
                reorderable={reorderable}
                reorderUnits={sectionIdsBySession}
                petConversationId={petConversationId}
                onMoveInSection={rowActions.onReorderSessions ? handleMoveInSection : undefined}
                metadataFor={decorations.metadataFor}
                titleMotion={titleMotion}
                unreadById={unreadById}
                markArchivedRows={markArchivedRows}
                archivedView={view === "archived"}
                isSelected={isSelectionShown}
                selectable={toolbarVisible}
                onToggleSelection={handleToggleSelection}
                onNewFolderWith={handleRowNewFolder}
                newFolderProjectId={activeProjectId}
                accentFor={decorations.accentFor}
                iconFor={decorations.iconFor}
                folders={folders ?? EMPTY_FOLDERS}
                onSelect={handleSessionSelect}
                onDelete={rowActions.onDelete}
                onRename={rowActions.onRename}
                onTogglePinned={rowActions.onTogglePinned}
                onArchive={rowActions.onArchive}
                onUnarchive={rowActions.onUnarchive}
                onAssignToFolder={rowActions.onAssignToFolder}
                onToggleFolder={toggleFolderCollapsed}
                onToggleGroup={setGroupCollapsed}
                onRenameFolder={rowActions.onRenameFolder}
                onDeleteFolder={rowActions.onDeleteFolder}
                onMoveFolder={handleMoveFolder}
                renamingFolderId={renamingFolderId}
                onFolderRenameSettled={handleFolderRenameSettled}
                onJumpToParent={handleJumpToParent}
                extraActions={extraActions}
                runStatusById={runStatusById}
                rowAttention={rowAttention}
                needsYou={attention.needsYou}
                waitingFor={waitingFor}
                unreadIds={unreadIds}
                tabStopId={tabStopId}
                onRowFocus={handleRowFocus}
                onSelectSection={selectSection}
              />
            </DndContext>
          )}
        </ScrollArea>
        {/* The scope-switching band exists only on the compact surfaces — the
            mobile Sheet and the peeked rail — where the list above is still
            scoped to one guild and these rows are the way to change which.
            The merged rail draws every scope at once inside the list, so the
            band has no job there.

            The drag context wraps exactly this band — every row a team can be
            dropped on is inside it, and it stays clear of the session list's
            own `DndContext` above. */}
        {!merged ? (
          <DndContext
            id={TEAM_DND_CONTEXT_ID}
            sensors={teamDndSensors}
            collisionDetection={closestCenter}
            onDragEnd={handleTeamDragEnd}
          >
            <SortableContext items={teamIds} strategy={verticalListSortingStrategy}>
              <div
                className={cn(
                  "flex flex-col overflow-y-auto border-t py-0.5",
                  // Folded it is one row and must not stretch; unfolded it is a
                  // bounded band that scrolls its own overflow.
                  teamsCollapsed ? "shrink-0" : "max-h-[30%] min-h-16 shrink"
                )}
                data-testid="sidebar-guild-band"
              >
                <SidebarGuildSectionRows
                  rows={guildRows}
                  activeKey={activeGuild}
                  testId="sidebar-guild-rows"
                  sortable
                  onMoveTeam={moveTeam}
                  collapsed={teamsCollapsed}
                  onToggleCollapsed={toggleTeams}
                  // The archive's rows carry no unread state, so its scope rows
                  // offer nothing to clear in the active list (ADR-0213).
                  showMarkRead={view === "active"}
                />
                {/* Folded, the band is exactly "where the list is scoped" — one
                    row. Creating a team is a settings trip, not something the
                    fold owes you a permanent row for; the context menu on the
                    row still reaches team management. */}
                {teamsCollapsed ? null : <SidebarCreateTeamRow />}
              </div>
            </SortableContext>
          </DndContext>
        ) : null}
        <ConversationExportDialog session={exportSession} onClose={closeExport} />
        <NewFolderNameDialog
          open={folderNameRequest !== null}
          count={folderNameRequest?.ids.length ?? 0}
          defaultName={t("newFolderName")}
          onConfirm={confirmFolderName}
          onCancel={cancelFolderName}
        />
        <EmptyArchiveDialog
          open={emptyArchiveOpen}
          onOpenChange={setEmptyArchiveOpen}
          sessions={archivedInScope}
          scopeLabel={
            browseWorkspaceId
              ? workspaceById.get(browseWorkspaceId)
              : listUnreadScope.kind === "all-workspaces"
                ? tArchiveScope("scopeAllWorkspaces")
                : undefined
          }
        />
      </div>
    </PerfBoundary>
  )
  // Merged mode stacks three row groups around the list (nav, the guild group,
  // the footer). One tab stop and arrow keys for all of them — and the scope
  // is what stops a row's ArrowDown from reaching the list's own focus ring
  // below (`sidebar-row-roving.tsx`). The scope takes this component's root
  // rather than adding a wrapper, which would break the flex column the layout
  // depends on.
  return merged ? <SidebarRowsScope containerRef={containerRef}>{rows}</SidebarRowsScope> : rows
}

function ChannelListSearch({
  inputRef,
  onQueryChange,
  onExpandedChange,
  onRequestClose,
  compact = false,
  resting = false,
  multipleWorkspaces = false,
  onResultsKey,
}: {
  inputRef: React.RefObject<HTMLInputElement | null>
  onQueryChange: (query: string) => void
  /**
   * Fires as the field takes / gives back the row. It is "expanded" while
   * focused or holding text; the row's other controls hide meanwhile so the
   * field has the rail's full width to type in. Focus is what `/` gives it,
   * so the shortcut expands it too.
   */
  onExpandedChange?: (expanded: boolean) => void
  /**
   * Escape on an empty field asks the parent to end the gesture — the merged
   * rail's answer is a blur, which is what lets the folded controls slide
   * back out. Undefined where nothing about the row folds (the Sheet): Esc
   * there just blurs the input.
   */
  onRequestClose?: () => void
  /**
   * The merged sidebar's row: the field is one of its 28px controls, in the
   * rows' 13px type, instead of a form control's own proportions. The mobile Sheet (`compact: false`)
   * keeps the roomier field — nothing is stacked above it there to match, and
   * shrinking its text would walk into the iOS auto-zoom rule below.
   */
  compact?: boolean
  /**
   * The field is down to its icon: 28px that still take the click, the Tab
   * stop and `/`, with no room for the words it would show.
   */
  resting?: boolean
  /**
   * More than one workspace exists: "Search everywhere" then names every one
   * of them in the query it hands on (`everywhereSearchQuery`).
   */
  multipleWorkspaces?: boolean
  /**
   * ↓ and Enter from a field holding a query: carry on into the results —
   * move to the first one, or open it. Handed the field's value, which the
   * list may not have caught up with yet (the query is debounced).
   */
  onResultsKey?: (intent: SearchResultsIntent, value: string) => void
}) {
  const t = useTranslations("desktop.channelList")
  const [value, setValue] = useState("")
  // The `/` hint only earns its slot while the shortcut still does something:
  // once the field is focused (or holds text) it is noise, so it yields to the
  // caret / the clear button.
  const [focused, setFocused] = useState(false)
  const expanded = focused || value.length > 0
  useEffect(() => {
    onExpandedChange?.(expanded)
  }, [expanded, onExpandedChange])
  // Global search: hand the words already typed to the command palette, which
  // searches every conversation's history, commands and files — the rail's
  // field only narrows this list.
  const openGlobalSearch = useCallback(() => {
    // Land on the *Chats* tab: the words came from a conversation search, so
    // that is the scope they were meant for (ADR-0129).
    requestCommandPalette({
      query: everywhereSearchQuery(value, { multipleWorkspaces }),
      scope: "chats",
    })
  }, [value, multipleWorkspaces])
  const { call: debouncedQueryChange, cancel: cancelQueryChange } = useDebouncedCallback(
    onQueryChange,
    150
  )

  const updateValue = useCallback(
    (next: string) => {
      setValue(next)
      debouncedQueryChange(next)
    },
    [debouncedQueryChange]
  )
  const clear = useCallback(() => {
    setValue("")
    cancelQueryChange()
    onQueryChange("")
  }, [cancelQueryChange, onQueryChange])

  return (
    <div
      className="relative min-w-0 flex-1"
      data-testid="channel-list-search"
      data-expanded={expanded || undefined}
      // The field is in use until focus leaves it altogether. Ending it when
      // the input alone blurs took the button a Tab was moving to off screen,
      // and the focus with it.
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false)
      }}
    >
      <InputGroup
        // Compact: the merged rail's search shell (`railTopRow`) draws the
        // fill, hover and focus around the field AND the controls inside it,
        // so the group itself is bare — no border, no fill, no halo of its
        // own. The Sheet's field keeps the muted fill and hairline that say
        // "type here" on their own.
        className={cn(
          compact
            ? "h-7 rounded-md border-0 bg-transparent shadow-none has-[[data-slot=input-group-control]:focus-visible]:ring-0"
            : cn(
                "h-9 rounded-lg border-border/40 bg-muted/40 shadow-none transition-colors hover:bg-muted/60",
                // Softer focus treatment than the form default — this sits in
                // a rail, not a form, so a 3px halo reads as an alarm rather
                // than a caret.
                "has-[[data-slot=input-group-control]:focus-visible]:border-ring/50 has-[[data-slot=input-group-control]:focus-visible]:bg-background/60 has-[[data-slot=input-group-control]:focus-visible]:ring-2 has-[[data-slot=input-group-control]:focus-visible]:ring-ring/25"
              )
        )}
      >
        {/* Compact: 6px either side of a 16px glyph, which is the whole 28px
            control while the field rests. */}
        <InputGroupAddon
          align="inline-start"
          className={cn(compact ? "pr-0 pl-1.5" : "pr-0.5 pl-2.5")}
        >
          <SearchIcon
            className={cn(
              compact ? "size-4" : "size-3.5",
              "transition-colors",
              focused ? "text-foreground/80" : "text-muted-foreground"
            )}
            aria-hidden
          />
        </InputGroupAddon>
        <InputGroupInput
          ref={inputRef}
          type="search"
          value={value}
          onChange={(event) => updateValue(event.target.value)}
          onFocus={() => setFocused(true)}
          onKeyDown={(event) => {
            // Escape, Enter and the arrows all belong to the input method while
            // it is composing: Escape drops the candidate, not the whole query.
            if (isImeComposing(event)) return
            if (event.key === "Escape") {
              // Text → clear it; empty → leave the search mode (or just blur
              // where the row is permanent).
              event.preventDefault()
              event.stopPropagation()
              if (value) clear()
              else if (onRequestClose) onRequestClose()
              else event.currentTarget.blur()
            } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              // ⌘/Ctrl+Enter from the field: take this query global.
              event.preventDefault()
              openGlobalSearch()
            } else if (
              onResultsKey &&
              (event.key === "ArrowDown" || event.key === "Enter") &&
              !event.shiftKey &&
              !event.altKey &&
              !event.metaKey &&
              !event.ctrlKey &&
              value.trim().length > 0
            ) {
              // From the words to the hits: ↓ lands on the first result, Enter
              // opens it. The debounced query is flushed first, so the list
              // answers for exactly what is in the field.
              event.preventDefault()
              cancelQueryChange()
              onQueryChange(value)
              onResultsKey(event.key === "Enter" ? "open" : "focus", value)
            }
          }}
          placeholder={t("searchPlaceholder")}
          aria-label={t("searchAria")}
          aria-keyshortcuts="/"
          // `text-[13px]!` is the nav rows' type size, and it has to be
          // important: globals.css sets `input[type=search] { font-size:
          // max(16px, 1rem) }` unlayered (iOS auto-zoom prevention), and
          // unlayered rules beat every Tailwind utility no matter the
          // specificity — the plain class was inert here, as it is on every
          // other input in the app. Overriding it is safe only because the
          // merged rail is desktop-only; the Sheet keeps the 16px.
          className={cn(
            compact ? "h-7 pr-2 text-[13px]!" : "h-9 px-2 text-sm",
            resting && "cursor-pointer placeholder:text-transparent",
            "[&::-webkit-search-cancel-button]:hidden"
          )}
        />
        <InputGroupAddon
          align="inline-end"
          className={cn("gap-0.5 pl-0", resting ? "pr-0" : "pr-1.5")}
        >
          {expanded ? (
            // The escape hatch out of "narrow this list": the same words, but
            // across every conversation. Sits at the field's end so it reads
            // as part of the search, and only while the field is in use.
            <InputGroupButton
              size="icon-xs"
              aria-label={t("globalSearch")}
              title={t("globalSearchHint")}
              // The press must not blur the field first: on an empty field
              // blur collapses the row and this button unmounts before its
              // click can fire — the pointer lands on nothing.
              onPointerDown={(event) => event.preventDefault()}
              onClick={openGlobalSearch}
              className="rounded-md"
              data-testid="channel-list-global-search"
            >
              <TextSearchIcon className="size-3.5" />
            </InputGroupButton>
          ) : null}
          {value ? (
            <InputGroupButton
              size="icon-xs"
              aria-label={t("clearSearch")}
              onClick={clear}
              className="rounded-md"
            >
              <XIcon className="size-3.5" />
            </InputGroupButton>
          ) : focused || resting ? null : (
            // Decorative shortcut hint (the input carries `aria-keyshortcuts`),
            // drawn as a keycap outline so it doesn't read as a badge or a
            // literal slash inside the field.
            <span title={t("searchShortcutHint")} className="flex">
              <Kbd aria-hidden className={SIDEBAR_KEYCAP_CLASS}>
                /
              </Kbd>
            </span>
          )}
        </InputGroupAddon>
      </InputGroup>
    </div>
  )
}

/**
 * The scope and filter triggers inside the merged rail's search shell: small,
 * muted glyphs at the field's end, the size of its own clear button, so they
 * read as part of the field rather than as buttons parked beside it.
 */
const SEARCH_SHELL_CONTROL_CLASS =
  "size-6 rounded-[5px] text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground [&_svg]:size-3.5"

/**
 * The sidebar's keycap hint: an outline keycap, so a chord never reads as a
 * badge or as literal text in the row. Shared by the search field's `/` and
 * New chat's accelerator so the two hints are one visual language.
 */
const SIDEBAR_KEYCAP_CLASS =
  "h-[18px] min-w-[18px] rounded-[5px] border border-border/60 bg-background/70 px-1 text-[10px] leading-none font-medium text-muted-foreground/80 shadow-[inset_0_-1px_0_0_color-mix(in_oklab,var(--border)_60%,transparent)]"

/**
 * File → New Chat's native accelerator (`src-tauri/src/menu.rs`, `new-chat`,
 * `CmdOrCtrl+N`), in the shortcut catalog's chord form so `formatKeybinding`
 * prints it per platform (⌘N / Ctrl+N).
 *
 * Desktop only, on purpose. It is not an app-scope DOM shortcut: the native
 * menu owns the key there, and a browser never hands ⌘N / Ctrl+N to a page
 * (it opens a new window first) — so the web shell prints no chord rather
 * than one that cannot fire.
 */
const NEW_CHAT_ACCELERATOR: Chord = "ctrl+n"

/**
 * "New conversation" — a plain row under the controls, set apart by its plus
 * and its weight. Not a filled one: a solid button outshouts the live band,
 * and a soft fill is what the open conversation's row looks like.
 *
 * Always a direct conversation (ADR-0270 §5): the scope tree shows every
 * group chat at once, so there is no selected scope for the button to
 * inherit — a group chat's conversation starts from the "+" on its header.
 * Joining through an invitation is a ⌘K action and a File menu item.
 *
 * The trailing chord names the desktop accelerator.
 */
function SidebarNewConversationButton({ onNewDirect }: { onNewDirect: () => void }) {
  const t = useTranslations("desktop.channelList")
  const tRail = useTranslations("desktop.guildRail")
  const desktop = usePlatform() === "tauri"
  const label = t("newChat")
  const shortcut = desktop ? formatKeybinding(NEW_CHAT_ACCELERATOR) : ""
  return (
    <div className="shrink-0 px-2 pb-1">
      <Button
        type="button"
        variant="ghost"
        onClick={onNewDirect}
        title={shortcut ? tRail("shortcutHint", { label, shortcut }) : undefined}
        aria-keyshortcuts={desktop ? toAriaKeyShortcuts(NEW_CHAT_ACCELERATOR) : undefined}
        className="h-8 w-full justify-start gap-2 rounded-md px-2.5 text-[13px] font-medium hover:bg-accent/60 has-[>svg]:px-2.5"
        data-testid="sidebar-new-conversation"
      >
        <PlusIcon className="size-4" aria-hidden />
        <span className="min-w-0 flex-1 truncate text-left">{label}</span>
        {shortcut ? (
          <span
            aria-hidden
            className="shrink-0 text-[11px] font-normal tracking-wide opacity-70"
            data-testid="sidebar-new-conversation-shortcut"
          >
            {shortcut}
          </span>
        ) : null}
      </Button>
    </div>
  )
}

/**
 * The rail's title row: which guild the list is showing. Inline it also carries
 * `HeaderActions`; projected into the title bar (`title-bar-outlets.tsx`) it
 * carries the title alone — the bar is chrome, and three list-management
 * buttons up there read as clutter beside the window controls. The actions
 * then sit in the search row, next to the field they act on.
 */
function Header({
  outlet,
  workspaceChrome,
  selectedGuild,
  team,
  ...actions
}: {
  outlet: HTMLElement | null
  /**
   * The expanded rail is the workspace sidebar but there is no title bar to
   * project into — the web shell's default (`webTitleBarEnabled` off). The
   * header then draws nothing: the workspace is switched from the icon rail.
   */
  workspaceChrome: boolean
} & HeaderActionsProps) {
  const t = useTranslations("desktop.channelList")
  const isTeam = selectedGuild.kind === "team"
  const title = (
    <div className="flex min-w-0 items-center gap-2">
      {isTeam ? (
        <UsersIcon
          className="size-4 shrink-0"
          style={{
            color: team ? avatarColor(team) : undefined,
          }}
        />
      ) : (
        <MessagesSquareIcon className="size-4 shrink-0 text-muted-foreground" />
      )}
      <span className="truncate text-sm font-semibold tracking-tight">
        {isTeam ? (team?.name ?? t("teamFallback")) : t("directMessages")}
      </span>
      {/* Where you are when the archived toggle lives behind ⋯: the title says
          so, and the same menu item is the way back. */}
      {actions.view === "archived" ? (
        <span
          className="truncate text-sm text-muted-foreground"
          data-testid="channel-list-archived-suffix"
        >
          · {t("archivedTitleSuffix")}
        </span>
      ) : null}
    </div>
  )
  // What the bar's start outlet carries when it exists: the branch chip the
  // workspace is on. The workspace itself is switched from the icon rail, the
  // desktop's only switcher (ADR-0270 §2), and the guild accordion inside the
  // rail already names the open section. Search and the list's ⋯ actions are
  // not here — they head the conversation list itself, next to the rows they
  // act on.
  const workspaceRow = (
    <div
      data-testid="channel-list-workspace-chrome"
      className="flex min-w-0 flex-1 items-center self-stretch p-0.5"
    >
      <WorkspaceContextBar />
    </div>
  )
  // Projected: the bar's start outlet is already sized to this rail, so the
  // row only lays its content out. The compact rail (mobile Sheet, a
  // right-edge or collapsed rail — never the workspace sidebar) keeps the
  // plain guild title with its actions beside it, 40px tall with the bottom
  // rule the chat and workbench headers draw.
  //
  // No bar above (the web shell): no header row at all. The rail starts at New
  // conversation; the workspace is switched from the icon rail.
  if (!outlet && workspaceChrome) return null
  return outlet ? (
    createPortal(
      <div
        data-testid="channel-list-header"
        className="flex h-full min-w-0 flex-1 items-center gap-2 px-2"
      >
        {workspaceRow}
      </div>,
      outlet
    )
  ) : (
    <div
      data-testid="channel-list-header"
      className="flex h-[var(--chrome-h)] shrink-0 items-center justify-between gap-2 border-b px-3"
    >
      {title}
      <HeaderActions selectedGuild={selectedGuild} team={team} {...actions} />
    </div>
  )
}

interface HeaderActionsProps {
  className?: string
  /**
   * `row` — the inline title row (the mobile Sheet): display-options menu ·
   * archived toggle · new, three buttons. `compact` — the ⋯ button beside the
   * search field in the merged sidebar, with the archived toggle and the same
   * display options folded into it. "New" is not here in that mode: it heads
   * the sidebar (`SidebarNewConversationButton`), so a 296px rail keeps a
   * full-width search field and one button beside it.
   */
  layout?: "row" | "compact"
  selectedGuild: { kind: "dm" } | { kind: "team"; teamId: string }
  team: Team | null
  view: "active" | "archived"
  density: ConversationSidebarDensity
  showPreview: boolean
  showCustomIcons: boolean
  showTimestamps: boolean
  groupBy: ConversationGroupBy
  /** Date headings inside the expanded sidebar's group chats. */
  teamDateHeadings: boolean
  sortBy: ConversationSortBy
  showUnreadBadges: boolean
  searchOptions: ResolvedConversationSearchOptions
  metadataFields: ConversationSidebarMetadata[]
  titleMotion: ConversationSidebarTitleMotion
  onUpdateDisplay: (patch: Partial<ConversationSidebarSettings>) => void
  onToggleView: () => void
  /**
   * Archived conversations in the list's scope — said on the way in, so the
   * archive is not a door with no hint of what is behind it.
   */
  archivedCount: number
  /** Open the conversation manager (`/conversations`) on the view in use. */
  onManageConversations: () => void
  /** Offered inside a non-empty archive: delete everything in it, after a confirm. */
  onEmptyArchive?: () => void
  onNewFolder?: () => void
  /**
   * Enter selection mode — the discoverable way into managing several
   * conversations at once, for a reader who does not know the ⌘/Shift-click
   * gesture.
   */
  onSelectConversations?: () => void
  selectConversationsDisabled?: boolean
  onNewDirect: () => void
  onNewTeamConversation: (teamId: string) => void
  /**
   * The group chats a conversation can be started in, in the rail's order. The
   * expanded sidebar's own door is the "+" on a group chat's header, and those
   * headers are only drawn when the list is grouped by group chat and nothing
   * narrows it — so the menu always carries the same doors.
   */
  groupChats: readonly Team[]
}

/** Display options · archived toggle · new — the list's own actions. */
function HeaderActions({
  className,
  layout = "row",
  selectedGuild,
  view,
  density,
  showPreview,
  showCustomIcons,
  showTimestamps,
  groupBy,
  teamDateHeadings,
  sortBy,
  showUnreadBadges,
  searchOptions,
  metadataFields,
  titleMotion,
  onUpdateDisplay,
  onToggleView,
  archivedCount,
  onManageConversations,
  onEmptyArchive,
  onNewFolder,
  onSelectConversations,
  selectConversationsDisabled = false,
  onNewDirect,
  onNewTeamConversation,
  groupChats,
}: HeaderActionsProps) {
  const t = useTranslations("desktop.channelList")
  const isTeam = selectedGuild.kind === "team"
  const ctaLabel = isTeam ? t("newConversation") : t("newChat")
  const tArchive = useTranslations("conversations.archive.empty")
  const isArchived = view === "archived"
  // What the switch does next. The menu item and the tooltip say it; the
  // inline toggle button keeps one stable name (`archivedToggle`) and reports
  // its state through `aria-pressed`, as a toggle button must.
  const viewLabel = isArchived
    ? t("viewActive")
    : archivedCount > 0
      ? t("viewArchivedCount", { count: archivedCount })
      : t("viewArchived")
  const compact = layout === "compact"
  const { afterMenuClose, onCloseAutoFocus } = useAfterMenuClose()
  // One table for the row's six switches: they differ only in which key they
  // write, and a checkbox block per switch is how the submenu would drift from
  // the flat list it replaced.
  const displayToggles: {
    key: string
    label: string
    checked: boolean
    onChange: (checked: boolean) => void
  }[] = [
    {
      key: "density",
      label: t("compactDensity"),
      checked: density === "compact",
      onChange: (checked) => onUpdateDisplay({ density: checked ? "compact" : "comfortable" }),
    },
    {
      key: "preview",
      label: t("showPreview"),
      checked: showPreview,
      onChange: (checked) => onUpdateDisplay({ showPreview: checked }),
    },
    {
      key: "custom-icons",
      label: t("showCustomIcons"),
      checked: showCustomIcons,
      onChange: (checked) => onUpdateDisplay({ showCustomIcons: checked }),
    },
    {
      key: "timestamps",
      label: t("showTimestamps"),
      checked: showTimestamps,
      onChange: (checked) => onUpdateDisplay({ showTimestamps: checked }),
    },
    {
      key: "unread-badges",
      label: t("showUnreadBadges"),
      checked: showUnreadBadges,
      onChange: (checked) => onUpdateDisplay({ showUnreadBadges: checked }),
    },
    {
      key: "title-motion",
      label: t("titleMotion"),
      checked: titleMotion === "hover",
      onChange: (checked) => onUpdateDisplay({ titleMotion: checked ? "hover" : "off" }),
    },
  ]
  // The fold's price is a closed row saying nothing about what is inside it, so
  // the row pays it back: the fields that are on, in the order they are drawn.
  const metadataSummary = CONVERSATION_SIDEBAR_METADATA_OPTIONS.filter((field) =>
    metadataFields.includes(field)
  )
    .map((field) => t(`metadata.${field}`))
    .join(", ")
  const metadataLabel = metadataSummary || t("metadata.none")
  const menu = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          size="icon"
          variant="ghost"
          className={cn(compact ? LIST_CONTROL_CLASS : "size-7", className)}
          aria-label={compact ? t("listActions") : t("displayOptions")}
          title={compact ? t("listActions") : t("displayOptions")}
          data-testid="channel-list-actions-menu"
        >
          {compact ? (
            <MoreHorizontalIcon className="size-4" />
          ) : (
            <SlidersHorizontalIcon className="size-4" />
          )}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        // Compact (the merged rail's search row) flies `right`, off the rail
        // and over the chat, so a long menu is never clipped by the rail's
        // edge. Inline (the Sheet's title row): a plain drop-down.
        side={compact ? "right" : "bottom"}
        align={compact ? "start" : "end"}
        className="w-60"
        onCloseAutoFocus={onCloseAutoFocus}
      >
        {compact ? (
          <DropdownMenuItem onSelect={onToggleView} data-testid="channel-list-toggle-view">
            <ArchiveIcon className="size-4" />
            {viewLabel}
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem onSelect={onManageConversations} data-testid="channel-list-manage">
          <LayoutListIcon className="size-4" />
          {t("manageConversations")}
        </DropdownMenuItem>
        {isArchived && onEmptyArchive ? (
          <DropdownMenuItem
            variant="destructive"
            onSelect={onEmptyArchive}
            data-testid="channel-list-empty-archive"
          >
            <Trash2Icon className="size-4" />
            {tArchive("action")}
          </DropdownMenuItem>
        ) : null}
        {compact && groupChats.length > 0 ? (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger className="gap-2" data-testid="channel-list-new-in-group">
              <UsersIcon className="size-4 text-muted-foreground" aria-hidden />
              <span className="flex-1 truncate">{t("newGroupConversation")}</span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="max-h-[min(70vh,480px)] w-56 overflow-y-auto">
              {groupChats.map((groupChat) => (
                <DropdownMenuItem
                  key={groupChat.id}
                  onSelect={() => onNewTeamConversation(groupChat.id)}
                  data-testid={`channel-list-new-in-group-${groupChat.id}`}
                >
                  <UsersIcon
                    className="size-4"
                    style={{ color: avatarColor(groupChat) }}
                    aria-hidden
                  />
                  <span className="truncate">{groupChat.name}</span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        ) : null}
        <DropdownMenuSeparator />
        {onSelectConversations || onNewFolder ? (
          <>
            {onSelectConversations ? (
              <DropdownMenuItem
                onSelect={onSelectConversations}
                disabled={selectConversationsDisabled}
                data-testid="channel-list-select-mode"
              >
                <ListChecksIcon className="size-4" />
                {t("selectConversations")}
              </DropdownMenuItem>
            ) : null}
            {onNewFolder ? (
              <DropdownMenuItem onSelect={() => afterMenuClose(onNewFolder)}>
                <FolderPlusIcon className="size-4" />
                {t("newFolder")}
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuSeparator />
          </>
        ) : null}
        {/* Four questions, one row each. Flat, the menu asked all of them at
            once and ran past the rail — 22 rows to scroll for the one switch
            you came for. Every row still reads out its own answer, so the
            readout the flat list gave is not paid for by the fold; the sibling
            filter menu is folded exactly this way. */}
        <DropdownMenuSub>
          <DropdownMenuSubTrigger className="gap-2" data-testid="channel-list-menu-display">
            <SlidersHorizontalIcon className="size-4 text-muted-foreground" aria-hidden />
            <span className="flex-1 truncate">{t("displayOptions")}</span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="max-h-[min(70vh,480px)] w-60 overflow-y-auto">
            {displayToggles.map((toggle) => (
              <DropdownMenuCheckboxItem
                key={toggle.key}
                checked={toggle.checked}
                onCheckedChange={(checked) => toggle.onChange(Boolean(checked))}
                onSelect={keepMenuOpen}
                data-testid={`channel-list-display-${toggle.key}`}
              >
                {toggle.label}
              </DropdownMenuCheckboxItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger className="gap-2" data-testid="channel-list-menu-metadata">
            <LayoutListIcon className="size-4 text-muted-foreground" aria-hidden />
            <span className="flex-1 truncate">{t("metadata.label")}</span>
            <span className="max-w-24 truncate text-xs text-muted-foreground">{metadataLabel}</span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-56">
            {CONVERSATION_SIDEBAR_METADATA_OPTIONS.map((field) => (
              <DropdownMenuCheckboxItem
                key={field}
                checked={metadataFields.includes(field)}
                onCheckedChange={(checked) =>
                  onUpdateDisplay({
                    metadata: toggleConversationSidebarMetadata(
                      metadataFields,
                      field,
                      Boolean(checked)
                    ),
                  })
                }
                onSelect={keepMenuOpen}
                data-testid={`channel-list-metadata-${field}`}
              >
                {t(`metadata.${field}`)}
              </DropdownMenuCheckboxItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        {/* Grouped by group chat, the merged rail's second level — date
            headings inside each group chat — is the switch at the top of this
            submenu; the axis itself applies on every surface (ADR-0270 §3). */}
        <DropdownMenuSub>
          <DropdownMenuSubTrigger className="gap-2" data-testid="channel-list-menu-group">
            <ListTreeIcon className="size-4 text-muted-foreground" aria-hidden />
            <span className="flex-1 truncate">{t("groupBy.label")}</span>
            <span className="max-w-24 truncate text-xs text-muted-foreground">
              {t(`groupBy.options.${groupBy}`)}
            </span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-56">
            {compact && groupBy === "team" ? (
              <>
                <DropdownMenuCheckboxItem
                  checked={teamDateHeadings}
                  onCheckedChange={(checked) =>
                    onUpdateDisplay({ teamDateHeadings: Boolean(checked) })
                  }
                  onSelect={keepMenuOpen}
                  disabled={!sortSupportsDateBuckets(sortBy)}
                  data-testid="channel-list-group-date-headings"
                >
                  {t("groupBy.teamDateHeadings")}
                </DropdownMenuCheckboxItem>
                {sortSupportsDateBuckets(sortBy) ? null : (
                  <DropdownMenuLabel
                    className="text-[11px] font-normal text-muted-foreground"
                    data-testid="channel-list-group-date-headings-note"
                  >
                    {t("groupBy.teamDateHeadingsSortNote")}
                  </DropdownMenuLabel>
                )}
                <DropdownMenuSeparator />
              </>
            ) : null}
            <DropdownMenuRadioGroup
              value={groupBy}
              onValueChange={(value) => onUpdateDisplay({ groupBy: value as ConversationGroupBy })}
            >
              {CONVERSATION_GROUP_BY_OPTIONS.map((option) => (
                <DropdownMenuRadioItem
                  key={option}
                  value={option}
                  data-testid={`channel-list-group-${option}`}
                >
                  {t(`groupBy.options.${option}`)}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        {/* Sort sits beside grouping, the setting it pairs with — the filter
            menu carries the same radio group, because that is where a narrowed
            list is being shaped. Both write `conversationSidebar.sortBy`. */}
        <DropdownMenuSub>
          <DropdownMenuSubTrigger className="gap-2" data-testid="channel-list-menu-sort">
            <ArrowDownUpIcon className="size-4 text-muted-foreground" aria-hidden />
            <span className="flex-1 truncate">{t("sortBy.label")}</span>
            <span className="max-w-24 truncate text-xs text-muted-foreground">
              {t(`sortBy.options.${sortBy}`)}
            </span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-56">
            <DropdownMenuRadioGroup
              value={sortBy}
              onValueChange={(value) => onUpdateDisplay({ sortBy: value as ConversationSortBy })}
            >
              {CONVERSATION_SORT_BY_OPTIONS.map((option) => (
                <DropdownMenuRadioItem
                  key={option}
                  value={option}
                  data-testid={`channel-list-sort-${option}`}
                >
                  {t(`sortBy.options.${option}`)}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSeparator />
        {/* Not a display switch: this one widens what the search field reads,
            so it stays out in the open where the field is. */}
        <DropdownMenuCheckboxItem
          checked={searchOptions.content}
          onCheckedChange={(checked) =>
            onUpdateDisplay({ search: { ...searchOptions, content: Boolean(checked) } })
          }
          onSelect={keepMenuOpen}
          data-testid="channel-list-search-content"
        >
          {t("searchMessageContent")}
        </DropdownMenuCheckboxItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
  // The compact list heads one scope: in a group chat its "+" is that group
  // chat's door, which opens its welcome; anywhere else it starts a direct
  // conversation (ADR-0270 §5).
  const newButton = (
    <Button
      size="icon"
      variant="ghost"
      className="size-7"
      aria-label={ctaLabel}
      title={ctaLabel}
      onClick={() => {
        if (selectedGuild.kind === "team") onNewTeamConversation(selectedGuild.teamId)
        else onNewDirect()
      }}
      data-testid="channel-list-new"
    >
      <PlusIcon className="size-4" />
    </Button>
  )
  return (
    <div className={cn("flex shrink-0 items-center gap-0.5", className)}>
      {compact ? (
        menu
      ) : (
        <>
          {menu}
          <Button
            size="icon"
            variant="ghost"
            className={cn("size-7", isArchived && "text-primary")}
            onClick={onToggleView}
            aria-label={t("archivedToggle")}
            aria-pressed={isArchived}
            title={viewLabel}
            data-testid="channel-list-archived-toggle"
          >
            <ArchiveIcon className="size-4" />
          </Button>
          {newButton}
        </>
      )}
    </div>
  )
}

/**
 * Everything the merged rail's scope tree needs beyond plain sections. Absent
 * on the compact surfaces, where the guild band still owns scope switching.
 */
interface ScopeTreeConfig {
  /**
   * Browsing the archive borrows the grouping but not the furniture: the
   * SQUADS label and "Create team" row only head the active list.
   */
  archived: boolean
  /** Squad id → entity, for the header's avatar and context menu. */
  teamById: ReadonlyMap<string, Team>
  /** Unread conversations under the Chats scope. */
  unreadDm: number
  /** Unread conversations per squad id. */
  unreadTeams: ReadonlyMap<string, number>
  /**
   * Muted squads (`useMutedTeamIds`): their header shows the muted glyph in
   * place of the unread pill, as the rail and the guild band do.
   */
  mutedTeamIds: ReadonlySet<string>
  /** Squad ids in the user's drag order — the headers' sortable items. */
  teamOrderIds: readonly string[]
  /** How many teams the label counts. */
  teamCount: number
  /** Section keys whose "Show more" cap is lifted this session. */
  previewExpanded: ReadonlySet<string>
  onTogglePreview: (sectionKey: string) => void
  /** A group chat header's "+": open that group chat's welcome. */
  onNewConversation: (teamId: string) => void
  /** Keyboard reorder for squad headers — the headers spend Enter on folding. */
  onMoveTeam: (teamId: string, delta: number) => void
  /**
   * The workspace reach the rows were loaded with — what a header's "mark all
   * read" clears, so it never touches a workspace the tree is not showing.
   */
  unreadScope: GuildUnreadScope
  /** "Select conversations here" on a scope header. */
  onSelectSection: (sectionKey: string) => void
}

function ConversationSectionsImpl({
  sections,
  scopeTree,
  dropPreview,
  activeDragId,
  pinDropHostRef,
  settled,
  activeSessionId,
  focusedId,
  density,
  showPreview,
  showTimestamps,
  now,
  rowEstimate,
  searchQuery,
  contentOnlyIds,
  contentHits,
  reorderable,
  reorderUnits,
  petConversationId,
  onMoveInSection,
  metadataFor,
  titleMotion,
  unreadById,
  markArchivedRows,
  archivedView,
  isSelected,
  selectable,
  onToggleSelection,
  onNewFolderWith,
  newFolderProjectId,
  accentFor,
  iconFor,
  folders,
  onSelect,
  onDelete,
  onRename,
  onTogglePinned,
  onArchive,
  onUnarchive,
  onAssignToFolder,
  onToggleFolder,
  onToggleGroup,
  onRenameFolder,
  onDeleteFolder,
  onMoveFolder,
  renamingFolderId,
  onFolderRenameSettled,
  onJumpToParent,
  extraActions,
  runStatusById,
  rowAttention,
  needsYou,
  waitingFor,
  unreadIds,
  tabStopId,
  onRowFocus,
  onSelectSection,
}: {
  sections: readonly import("@/lib/chat/conversation-list-model").ConversationSection[]
  /**
   * Set in the merged rail only: the list is a scope tree, so team-axis
   * groups render as collapsible squad headers (avatar, unread pill, hover
   * "+", context menu, drag reorder) instead of plain section labels.
   */
  scopeTree?: ScopeTreeConfig
  dropPreview: ConversationDropPreview | null
  /** Row currently being dragged — rendered again as the pointer-following overlay. */
  activeDragId: string | null
  /** Where the pin target shows while an unpinned row is dragged. */
  pinDropHostRef: RefObject<HTMLElement | null>
  /** Row that was just dropped into a new slot; carries the landing mark for `holdMs`. */
  settled: { id: string; nonce: number; holdMs: number } | null
  activeSessionId: string | null
  focusedId: string | null
  density: ConversationSidebarDensity
  showPreview: boolean
  showTimestamps: boolean
  /** The list's day clock — rows format their stamp against it. */
  now: number
  /** Pre-measurement row height for a windowed list. */
  rowEstimate: number
  /** Trimmed active query — emphasized inside matching titles. */
  searchQuery: string
  /** Hits that matched message content only; they get an explanatory marker. */
  contentOnlyIds: ReadonlySet<string>
  /** Where each content hit matched — the excerpt a content-only row shows. */
  contentHits: ReadonlyMap<string, ContentHit>
  /** False under a non-recency sort: no grip handles, no sortable contexts. */
  reorderable: boolean
  /** Each row's hand-ordered unit (search results have none). */
  reorderUnits: ReadonlyMap<string, { ids: string[]; key: string }>
  /** The desktop pet's conversation: its badge and Clear, and never dragged. */
  petConversationId: string | null
  /** The row menu's Move up / Move down — offered where `reorderable`. */
  onMoveInSection?: (id: string, move: SectionMove) => void
  metadataFor: (session: ChatSession) => SessionRowMetadataItem[]
  titleMotion: ConversationSidebarTitleMotion
  unreadById: Map<string, number>
  /**
   * Draw the archived marker on archived rows: true wherever active and
   * archived rows can share the list (the active view, which only shows an
   * archived row through a search that reaches the archive, or the archive
   * under a search that reaches the active list).
   */
  markArchivedRows: boolean
  /**
   * The list is the Archived view, on any surface — the scope tree's own
   * `archived` flag exists only in the merged rail, and the compact surfaces
   * (the narrow-window drawer, the collapsed rail's peek) browse the archive
   * too.
   */
  archivedView: boolean
  isSelected: (id: string) => boolean
  /** A selection is in play: rows draw their checkbox. */
  selectable: boolean
  onToggleSelection: (id: string) => void
  /** A row's "Move to folder → New folder…"; absent where it is not offered. */
  onNewFolderWith?: (sessionId: string) => void
  /** The workspace a folder made from a row lands in (the active one). */
  newFolderProjectId: string | null
  accentFor: (session: ChatSession) => string | undefined
  iconFor: (session: ChatSession) => AvatarSubject | undefined
  folders: SessionFolder[]
  onSelect: (id: string, e: ReactMouseEvent) => void
  onDelete: (id: string) => void | Promise<unknown>
  onRename: (id: string, title: string) => void | Promise<unknown>
  onTogglePinned?: (id: string, pinned: boolean) => void | Promise<unknown>
  onArchive?: (id: string) => void | Promise<unknown>
  onUnarchive?: (id: string) => void | Promise<unknown>
  onAssignToFolder?: (sessionId: string, folderId: string | null) => void | Promise<unknown>
  onToggleFolder: (id: string) => void
  onToggleGroup: (key: string, collapsed: boolean) => void
  onRenameFolder?: (id: string, name: string) => void | Promise<unknown>
  onDeleteFolder?: (id: string) => void | Promise<unknown>
  /** Move a folder one place up or down the manual order; absent = not offered. */
  onMoveFolder?: (id: string, delta: -1 | 1) => void
  /** Folder whose name opens for editing on mount — the one just created. */
  renamingFolderId?: string | null
  /** Fired once that folder's inline editor has been committed or dismissed. */
  onFolderRenameSettled?: (id: string) => void
  onJumpToParent?: (parentSessionId: string) => void
  /** Read state, duplicate, copy link, export — one stable object for every row. */
  extraActions?: ConversationRowExtraActions
  /** Non-idle turn state per conversation. */
  runStatusById?: ReadonlyMap<string, ChatStatus>
  /** Each band (or snoozed) row's part in the live band, for its menu. */
  rowAttention: ReadonlyMap<string, ConversationRowAttention>
  /** Why each Needs-you row is there: an error alone reads as failed. */
  needsYou: ConversationAttention["needsYou"]
  /** The line each of those rows says it with (`useNeedsYouLines`). */
  waitingFor: ReadonlyMap<string, string>
  /** Conversations with unread messages, badges on or off. */
  unreadIds: ReadonlySet<string>
  /**
   * The row that owns the list's single tab stop (the focused row, else the
   * open one, else the first). Every other row's controls leave the Tab order;
   * the arrow keys move between rows.
   */
  tabStopId: string | null
  /** A row's button took focus — the list moves its focus ring there. */
  onRowFocus?: (id: string) => void
  /**
   * Select every row of one section (`conversationSectionKey`) — "Select
   * conversations here" on a folder or scope header.
   */
  onSelectSection?: (sectionKey: string) => void
}) {
  const t = useTranslations("desktop.channelList")

  // Rows nested inside a named squad's scope group sit under a collapsible
  // header that already wears the squad's avatar — repeating the same badge
  // on every row is the same duplication the `agent` metadata line drops.
  // Rows without that header over them keep the icon: search results, the
  // pinned section, foldered rows, and every row on the compact surfaces
  // where the scope tree never renders. `kind` gates it because a session
  // filed under a squad but not *of* it wears its character, not the squad.
  const scopeTreeOn = scopeTree != null
  const squadScopedIds = useMemo(() => {
    if (!scopeTreeOn) return null
    const ids = new Set<string>()
    for (const section of sections) {
      if (section.kind === "group" && section.axis === "team" && !isChatsScopeGroup(section)) {
        for (const session of section.sessions) ids.add(session.id)
      }
    }
    return ids
  }, [scopeTreeOn, sections])

  // Rows inside the Pinned section drop their pin glyph — the header above
  // them already says it. A pinned row anywhere else (search results) keeps it.
  const pinnedSectionIds = useMemo(() => {
    const ids = new Set<string>()
    for (const section of sections) {
      if (section.kind === "pinned") for (const session of section.sessions) ids.add(session.id)
    }
    return ids
  }, [sections])

  // Where a row can step to inside its hand-ordered unit, for its menu.
  const moveProps = (id: string) => {
    const unit = reorderable && onMoveInSection ? reorderUnits.get(id) : undefined
    if (!unit || unit.ids.length < 2) return NO_SECTION_MOVES
    return {
      onMoveInSection,
      canMoveUp: unit.ids[0] !== id,
      canMoveDown: unit.ids.at(-1) !== id,
      // Only where it is further than one place: next to the end it would be
      // the same entry twice.
      canMoveToTop: unit.ids[0] !== id && unit.ids[1] !== id,
      canMoveToBottom: unit.ids.at(-1) !== id && unit.ids.at(-2) !== id,
    }
  }
  const rowProps = (s: ChatSession): ComponentProps<typeof SessionRow> => ({
    session: s,
    active: s.id === activeSessionId,
    selected: isSelected(s.id),
    selectable,
    showPinGlyph: !pinnedSectionIds.has(s.id),
    onNewFolderWith,
    newFolderProjectId,
    focused: s.id === focusedId,
    density,
    showPreview,
    showTimestamp: showTimestamps,
    now,
    searchQuery: searchQuery || undefined,
    ...moveProps(s.id),
    contentMatch: contentOnlyIds.has(s.id),
    contentSnippet: contentOnlyIds.has(s.id) ? contentHits.get(s.id)?.snippet : undefined,
    metadata: metadataFor(s),
    titleMotion,
    // The group chat's header above these rows already wears its identity.
    accentColor: s.kind === "team" && squadScopedIds?.has(s.id) ? undefined : accentFor(s),
    iconSubject: s.kind === "team" && squadScopedIds?.has(s.id) ? undefined : iconFor(s),
    // An archived row carries no unread state (`isBadgeableUnread`): the
    // archive is where things go to stop asking for attention.
    unread: s.archivedAt != null ? undefined : unreadById.get(s.id),
    archivedMarker: s.archivedAt != null && markArchivedRows,
    settleFlash:
      settled?.id === s.id ? { nonce: settled.nonce, holdMs: settled.holdMs } : undefined,
    folders,
    onSelect,
    onToggleSelection,
    onDelete,
    onRename,
    onTogglePinned,
    onArchive,
    onUnarchive,
    onAssignToFolder,
    onJumpToParent,
    extraActions,
    runStatus: runStatusById?.get(s.id),
    attention: rowAttention.get(s.id),
    isUnread: s.archivedAt == null && unreadIds.has(s.id),
    tabbable: s.id === tabStopId,
    onRowFocus,
    petConversation: s.id === petConversationId,
  })
  const renderStaticRow: RenderRow = (s, placement) => (
    <SessionRow key={s.id} {...rowProps(s)} {...placement} />
  )
  const renderWorkingRow: RenderRow = (s, placement) => (
    <SessionRow key={s.id} {...rowProps(s)} band="running" {...placement} />
  )
  const renderNeedsYouRow: RenderRow = (s, placement) => (
    <SessionRow
      key={s.id}
      {...rowProps(s)}
      band={needsYou.get(s.id)?.[0] === "error" ? "failed" : "waiting"}
      waitingFor={waitingFor.get(s.id)}
      {...placement}
    />
  )
  const renderSortableRow: RenderRow = (s, placement) =>
    reorderable && s.id !== petConversationId ? (
      <SortableSessionRow
        key={s.id}
        {...rowProps(s)}
        {...placement}
        dropPosition={dropPreview?.targetId === s.id ? dropPreview.position : undefined}
      />
    ) : (
      renderStaticRow(s, placement)
    )
  // The pointer-following clone. The source row stays in the list as a
  // dimmed placeholder (see `SortableSessionRow`) and shifts into the target
  // slot with its neighbours, so on drop the overlay only has to glide onto
  // it — a row visibly *travels* to where it now lives, which is the whole
  // difference between "moved" and "nothing happened" for two similar rows.
  const activeDragSession = activeDragId
    ? (sections.flatMap((section) => section.sessions).find((s) => s.id === activeDragId) ?? null)
    : null
  // Folder sections in render order — the move up / down items grey out at the
  // two ends rather than silently doing nothing.
  const folderIds = sections.flatMap((section) =>
    section.kind === "folder" ? [section.folder.id] : []
  )
  // The scope tree's team run starts at the first named team group (the
  // ungrouped "Chats" bucket leads). The TEAMS label is drawn before it — or
  // after the sections entirely when there are no teams, where it still
  // heads the "Create team" row.
  const teamsStartIndex = sections.findIndex(
    (section) => section.kind === "group" && section.axis === "team" && !isChatsScopeGroup(section)
  )
  // What the window places: the rows of every section that shows its rows. The
  // decision to window counts the folded ones too, so opening or closing a
  // section never switches the whole list between the two ways of drawing it.
  const windowed =
    sections.reduce((count, section) => count + section.sessions.length, 0) > ROW_WINDOW_THRESHOLD
  const rowRuns = useMemo(
    () =>
      windowed
        ? sections
            .filter((section) => !("collapsed" in section && section.collapsed))
            .flatMap(conversationReorderUnits)
            .map((unit) => ({ key: unit.key, ids: unit.sessions.map((session) => session.id) }))
        : [],
    [windowed, sections]
  )
  // The list's way in by keyboard, the open conversation (a jump from elsewhere
  // scrolls to it), and the row being dragged.
  const pinnedIds = useMemo(
    () => [tabStopId, activeSessionId, activeDragId].filter((id): id is string => id !== null),
    [tabStopId, activeSessionId, activeDragId]
  )
  const searching = searchQuery.length > 0
  // `SortableContext` wants a mutable array; copying the readonly order inline
  // made a new one — a new context value for every squad header — per render.
  const teamOrderIds = scopeTree?.teamOrderIds
  const teamOrderItems = useMemo(() => (teamOrderIds ? [...teamOrderIds] : []), [teamOrderIds])

  // Dragging an unpinned row while nothing is pinned: there is no Pinned
  // header to drop on yet, so the sidebar offers one for the length of the drag.
  // Never in the archive: an archived row's pin is frozen (ADR-0213).
  const pinDropEnabled = Boolean(onTogglePinned) && !searching && !archivedView
  const showPinDropZone =
    pinDropEnabled &&
    activeDragSession !== null &&
    activeDragSession.pinned !== true &&
    !sections.some((section) => section.kind === "pinned")

  const body = (
    <>
      {showPinDropZone ? <PinDropZone hostRef={pinDropHostRef} /> : null}
      {sections.map((section, index) => {
        if (section.kind === "folder") {
          const { folder, collapsed } = section
          return (
            <FolderSection
              key={`folder:${folder.id}`}
              folder={folder}
              collapsed={collapsed}
              sessions={section.sessions}
              onToggle={() => onToggleFolder(folder.id)}
              onRename={onRenameFolder}
              onDelete={onDeleteFolder}
              onMove={onMoveFolder}
              first={folderIds[0] === folder.id}
              last={folderIds[folderIds.length - 1] === folder.id}
              autoRename={renamingFolderId === folder.id}
              onRenameSettled={onFolderRenameSettled}
              onSelectConversations={
                onSelectSection ? () => onSelectSection(`folder:${folder.id}`) : undefined
              }
              sortable={reorderable}
              renderRow={renderSortableRow}
            />
          )
        }

        if (section.kind === "group") {
          const key = conversationSectionKey(section)
          // The SQUADS label precedes the first named team group — the seam
          // between the Chats bucket and the team run.
          const teamsLabel =
            scopeTree && !scopeTree.archived && !searching && index === teamsStartIndex ? (
              <TeamsGroupLabel key="teams-label" count={scopeTree.teamCount} />
            ) : null
          if (scopeTree && section.axis === "team") {
            const chatsGroup = isChatsScopeGroup(section)
            const group = (
              <ScopeTreeGroupSection
                key={key}
                sectionKey={key}
                // The scope identity (who the context menu and "+" act on) is
                // the group id; the entity only supplies the avatar. A squad
                // whose entity is gone keeps its name and its menu — only the
                // avatar degrades to the generic icon.
                scopeTeamId={chatsGroup ? null : section.group.id}
                team={chatsGroup ? undefined : scopeTree.teamById.get(section.group.id)}
                name={
                  section.group.id === UNGROUPED_ID
                    ? t(CONVERSATION_UNGROUPED_LABEL_KEY[section.axis])
                    : section.group.name
                }
                collapsed={section.collapsed}
                sessions={section.sessions}
                dateRuns={section.dateRuns}
                previewHidden={section.previewHidden ?? 0}
                previewExpanded={teamGroupPreviewExpanded(section, scopeTree.previewExpanded)}
                archived={scopeTree.archived}
                unreadCount={
                  scopeTree.archived
                    ? 0
                    : chatsGroup
                      ? scopeTree.unreadDm
                      : (scopeTree.unreadTeams.get(section.group.id) ?? 0)
                }
                onToggle={() => onToggleGroup(key, !section.collapsed)}
                onTogglePreview={() => scopeTree.onTogglePreview(key)}
                onNewConversation={scopeTree.onNewConversation}
                onMoveTeam={scopeTree.onMoveTeam}
                teamPosition={
                  chatsGroup ? undefined : teamPositionOf(scopeTree.teamOrderIds, section.group.id)
                }
                muted={!chatsGroup && scopeTree.mutedTeamIds.has(section.group.id)}
                unreadScope={scopeTree.unreadScope}
                onSelectConversations={() => scopeTree.onSelectSection(key)}
                sortable={reorderable}
                renderRow={renderSortableRow}
              />
            )
            return teamsLabel ? (
              <Fragment key={key}>
                {teamsLabel}
                {group}
              </Fragment>
            ) : (
              group
            )
          }
          const groupSection = (
            <GroupSection
              key={key}
              sectionKey={key}
              axis={section.axis}
              name={
                section.group.id === UNGROUPED_ID
                  ? t(CONVERSATION_UNGROUPED_LABEL_KEY[section.axis])
                  : section.group.name
              }
              collapsed={section.collapsed}
              sessions={section.sessions}
              onToggle={() => onToggleGroup(key, !section.collapsed)}
              sortable={reorderable}
              renderRow={renderSortableRow}
            />
          )
          return teamsLabel ? (
            <Fragment key={key}>
              {teamsLabel}
              {groupSection}
            </Fragment>
          ) : (
            groupSection
          )
        }

        const label =
          section.kind === "needs-you"
            ? t("sectionNeedsYou")
            : section.kind === "working"
              ? t("sectionWorking")
              : section.kind === "pinned"
                ? t("sectionPinned")
                : section.kind === "recent"
                  ? t("sectionRecent")
                  : section.kind === "date"
                    ? t(BUCKET_LABEL_KEY[section.bucket])
                    : t("sectionResults")
        const key = conversationSectionKey(section)
        const searchSection = section.kind === "search"
        // Search results are ranked by relevance and the live band's rows are
        // only passing through: neither holds an order a drag could keep.
        const staticRows = searchSection || isLiveBandSection(section)
        const renderRow =
          section.kind === "needs-you"
            ? renderNeedsYouRow
            : section.kind === "working"
              ? renderWorkingRow
              : staticRows
                ? renderStaticRow
                : renderSortableRow
        return (
          <section
            key={key}
            aria-label={searchSection ? t("searchAria") : label}
            data-testid={isLiveBandSection(section) ? `channel-list-${section.kind}` : undefined}
          >
            {section.kind === "pinned" && pinDropEnabled ? (
              <PinDropHeading label={label} count={section.sessions.length} />
            ) : (
              <SectionHeading label={label} count={section.sessions.length} />
            )}
            <SectionRows
              sectionKey={key}
              sessions={section.sessions}
              sortable={!staticRows && reorderable}
              renderRow={renderRow}
            />
          </section>
        )
      })}
      {scopeTree && !scopeTree.archived && !searching ? (
        <>
          {/* No named team groups → the label still heads "Create team". */}
          {teamsStartIndex === -1 ? <TeamsGroupLabel count={scopeTree.teamCount} /> : null}
          <SidebarCreateTeamRow className="px-0" />
        </>
      ) : null}
      <ConversationDragOverlay
        session={activeDragSession}
        rowProps={activeDragSession ? rowProps(activeDragSession) : null}
      />
    </>
  )

  return (
    <RowWindow
      runs={rowRuns}
      enabled={windowed}
      pinnedIds={pinnedIds}
      estimateRowSize={rowEstimate}
      // 8px parts two sections; a one-line entry (a group chat with nothing
      // shown under it, the label over the group chats) stacks like rows do.
      className="flex flex-col gap-2 p-2 [&>[data-one-line]+*]:-mt-1.5"
    >
      {/* The squad headers share one sortable list inside the session DnD
          context — a different draggable `type`, so a header drag reorders
          groups while a row drag still reorders within its section. */}
      {scopeTree ? (
        <SortableContext
          id="scope-tree-teams"
          items={teamOrderItems}
          strategy={verticalListSortingStrategy}
        >
          {body}
        </SortableContext>
      ) : (
        body
      )}
    </RowWindow>
  )
}

/**
 * Memoized: the body re-renders for reasons the list does not care about —
 * the search field waking and resting, the pointer entering the rail, a drag
 * overlay's own state — and every one of them used to walk every section and
 * row. Every prop is held stable upstream (memoized maps and configs,
 * `useCallback`'d handlers), so it now re-renders only when the list does.
 */
const ConversationSections = memo(ConversationSectionsImpl)

/**
 * Pointer-following clone of the dragged conversation row, portaled to the
 * body so the sidebar's own overflow / width animation never clips it.
 *
 * `dropAnimation` is what makes a reorder legible: on release the clone glides
 * from wherever the pointer let go onto the source row — which, thanks to the
 * synchronous projection in `ChannelListBody`, is already sitting in the slot
 * the row will keep. Under reduced motion the clone simply disappears and the
 * landing mark alone says where the row went.
 */
function ConversationDragOverlay({
  session,
  rowProps,
}: {
  session: ChatSession | null
  rowProps: ComponentProps<typeof SessionRow> | null
}) {
  const { reduce } = useFlowMotion()
  // The desktop shell is client-only (`dynamic({ ssr: false })`), so there is
  // no server pass to disagree with; guard anyway so a bare render never throws.
  if (typeof document === "undefined") return null
  return createPortal(
    <DragOverlay dropAnimation={reduce ? null : CONVERSATION_DROP_ANIMATION} zIndex={60}>
      {session && rowProps ? (
        <ul
          data-testid="conversation-drag-overlay"
          className="cursor-grabbing rounded-lg bg-background/95 shadow-(--elevation-2) ring-1 ring-border/60 supports-[backdrop-filter]:bg-background/80 supports-[backdrop-filter]:backdrop-blur-sm"
        >
          <SessionRow
            {...rowProps}
            // The clone is a picture of the row, not a second instance of it:
            // no landing mark, no drop edge, no drag handle to grab.
            settleFlash={undefined}
            dropPosition={undefined}
            focused={false}
          />
        </ul>
      ) : null}
    </DragOverlay>,
    document.body
  )
}

/**
 * One date run of a scope-tree group: a quiet "Today" / "Yesterday" label
 * over the rows it holds, indented with them.
 *
 * Inside a group chat the label is deliberately *not* sticky: the group header
 * above it already sticks at the same offset, and a second stuck strip would
 * cover the one that says which group the rows belong to. The direct
 * conversations have no header of their own, so their date labels are the
 * section headings and do stick (`heading`). The run is its own sortable block
 * under its own section key, so a drag reorders inside it and a manual order
 * made here stays here when a row ages into the next run.
 */
function DateRunRows({
  run,
  nested,
  sortable,
  renderRow,
  heading,
}: {
  run: ConversationDateSection
  nested: boolean
  sortable: boolean
  renderRow: RenderRow
  /** Draws the run's label; the quiet in-group label when omitted. */
  heading?: (label: string) => ReactNode
}) {
  const t = useTranslations("desktop.channelList")
  const runKey = conversationSectionKey(run)
  const label = t(BUCKET_LABEL_KEY[run.bucket])
  return (
    <div role="group" aria-label={label} data-testid={`sidebar-date-run-${runKey}`}>
      {heading ? (
        heading(label)
      ) : (
        <div
          className={cn(
            "flex h-5 items-center text-[11px] text-muted-foreground",
            nested ? "pl-6.5" : "pl-2.5"
          )}
          aria-hidden
        >
          <span className="truncate">{label}</span>
        </div>
      )}
      <SectionRows
        sectionKey={runKey}
        sessions={run.sessions}
        sortable={sortable}
        renderRow={renderRow}
        className={nested ? "pl-4" : undefined}
      />
    </div>
  )
}

/**
 * Section label. Sticky against the ScrollArea viewport so the bucket a row
 * belongs to stays on screen while scrolling a long history — without it, a
 * date-grouped list loses its only orientation cue after the first screenful.
 */
function SectionHeading({ label, count }: { label: string; count: number }) {
  return (
    <div
      className={cn(
        "flex h-7 items-center gap-1.5 px-2.5 text-muted-foreground",
        STICKY_SECTION_HEADER
      )}
    >
      <span className={SECTION_LABEL_CLASS}>{label}</span>
      {count > 0 ? <span className={SECTION_COUNT_CLASS}>{count}</span> : null}
    </div>
  )
}

/** A squad's slot in the team order, or `undefined` when it is not in it. */
function teamPositionOf(
  order: readonly string[],
  teamId: string
): { index: number; count: number } | undefined {
  const index = order.indexOf(teamId)
  return index === -1 ? undefined : { index, count: order.length }
}

/** The Pinned section's drop target — shared by its header and the empty zone. */
const PIN_DROP_ID = "pin-drop:pinned"

/**
 * A sticky header's drop cue, as an opaque tint of the sticky ground — a
 * translucent wash would let the rows scrolling under the stuck header show.
 */
const HEADER_DROP_CUE =
  "bg-[color-mix(in_oklab,var(--primary)_10%,var(--background))] ring-1 ring-primary/40 ring-inset"

/**
 * The Pinned section's header as a drop target: dropping an unpinned row on it
 * pins the row (`resolveConversationDrop`'s `pin` action).
 */
function PinDropHeading({ label, count }: { label: string; count: number }) {
  const { setNodeRef, isOver } = useDroppable({ id: PIN_DROP_ID, data: { type: "pin" } })
  return (
    <div
      ref={setNodeRef}
      className={cn(
        "flex h-7 items-center gap-1.5 rounded-md px-2.5 pb-0.5 text-muted-foreground",
        STICKY_SECTION_HEADER,
        isOver && HEADER_DROP_CUE
      )}
      data-testid="channel-list-pin-drop-heading"
      data-drop-active={isOver || undefined}
    >
      <span className={SECTION_LABEL_CLASS}>{label}</span>
      {count > 0 ? <span className={SECTION_COUNT_CLASS}>{count}</span> : null}
    </div>
  )
}

/**
 * A row over the pin target is dropped there, whatever lies nearer: the target
 * is drawn above rows that are scrolled under it. Everywhere else the nearest
 * row or header takes the drop.
 */
const conversationCollision: CollisionDetection = (args) => {
  const pin = args.droppableContainers.filter((container) => container.id === PIN_DROP_ID)
  const onPin = pin.length > 0 ? pointerWithin({ ...args, droppableContainers: pin }) : []
  return onPin.length > 0 ? onPin : closestCenter(args)
}

/**
 * Stands in for the Pinned header while an unpinned row is dragged and nothing
 * is pinned yet — otherwise the first pin could never be made by drag.
 *
 * Over the list, not in it: a strip inserted above the rows pushed them down as
 * the drag began. dnd-kit scrolled them back under the pointer, which put the
 * strip itself out of sight and left the list a strip further down after every
 * drag. Here nothing moves, and it is in reach wherever the list is scrolled.
 */
function PinDropZone({ hostRef }: { hostRef: RefObject<HTMLElement | null> }) {
  const [host, setHost] = useState<HTMLElement | null>(null)
  useLayoutEffect(() => setHost(hostRef.current), [hostRef])
  return host ? createPortal(<PinDropTarget />, host) : null
}

function PinDropTarget() {
  const t = useTranslations("desktop.channelList")
  const { setNodeRef, isOver } = useDroppable({ id: PIN_DROP_ID, data: { type: "pin" } })
  return (
    <div
      ref={setNodeRef}
      className={cn(
        "absolute inset-x-2 bottom-0.5 flex h-9 items-center justify-center gap-1.5 rounded-md border border-dashed text-[11px] text-muted-foreground shadow-(--elevation-1)",
        isOver ? HEADER_DROP_CUE : "border-border bg-background"
      )}
      data-testid="channel-list-pin-drop-zone"
      data-drop-active={isOver || undefined}
    >
      <PinIcon className="size-3" aria-hidden />
      {t("pinDropZone")}
    </div>
  )
}

/**
 * A conversation row wired for @dnd-kit sorting: draggable (grip handle) and a
 * drop target so pinned rows can be reordered. Dropping onto a folder header is
 * handled by that header's own droppable — see {@link FolderSection}.
 *
 * Memoized with the row's own comparison: this wrapper re-renders with the
 * list, and every pass through `useSortable` costs a context read and a
 * listener rebuild. Its style is memoized too — a fresh `{ transform,
 * transition }` object per render used to bust the row's memo on its own.
 */
const SortableSessionRow = memo(SortableSessionRowImpl, sessionRowPropsEqual)

function SortableSessionRowImpl(props: ComponentProps<typeof SessionRow>) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({
    id: props.session.id,
    // `projectId` rides along so a drop onto a folder header can reject a
    // cross-workspace assignment (`resolveConversationDrop`).
    data: {
      type: "session",
      folderId: props.session.folderId ?? null,
      projectId: props.session.projectId ?? null,
      // A drop onto the Pinned target is a no-op for a row already pinned.
      pinned: props.session.pinned === true,
    },
  })
  const transformCss = CSS.Transform.toString(transform)
  // A windowed row is also placed and measured by the window (`RowPlacement`):
  // it sets where the row lies, the drag what it is moved by.
  const { nodeRef: measureRef, nodeStyle: placedStyle } = props
  const style = useMemo<CSSProperties>(
    () => ({ ...placedStyle, transform: transformCss, transition }),
    [placedStyle, transformCss, transition]
  )
  const nodeRef = useCallback(
    (el: HTMLElement | null) => {
      setNodeRef(el)
      measureRef?.(el)
    },
    [setNodeRef, measureRef]
  )
  return (
    <SessionRow
      {...props}
      nodeRef={nodeRef}
      dragListeners={listeners as unknown as Record<string, unknown>}
      dragAttributes={attributes as unknown as Record<string, unknown>}
      dragActivatorRef={setActivatorNodeRef}
      nodeStyle={style}
      dragging={isDragging}
    />
  )
}

/**
 * A workspace / agent / team group. Deliberately not a drop target: dragging a
 * conversation into another workspace would have to re-scope every row it owns
 * (artifacts, terminals, memories), which is a move operation, not a reorder.
 */
function GroupSection({
  sectionKey,
  axis,
  name,
  collapsed,
  sessions,
  onToggle,
  sortable,
  renderRow,
}: {
  sectionKey: string
  axis: ConversationGroupAxis
  name: string
  collapsed: boolean
  sessions: ChatSession[]
  onToggle: () => void
  sortable: boolean
  renderRow: RenderRow
}) {
  const Icon = CONVERSATION_GROUP_AXIS_ICON[axis]
  return (
    <Collapsible asChild open={!collapsed} onOpenChange={onToggle}>
      <section aria-label={name} className="rounded-md">
        <div className={cn("flex h-7 items-center px-1 pb-0.5", STICKY_SECTION_HEADER)}>
          <CollapsibleTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className={SECTION_TRIGGER_CLASS}
              aria-label={name}
            >
              <SectionChevron collapsed={collapsed} />
              <Icon className="size-3.5 shrink-0 opacity-70" aria-hidden />
              <span className={SECTION_LABEL_CLASS}>{name}</span>
              {sessions.length > 0 ? (
                <span className={SECTION_COUNT_CLASS}>{sessions.length}</span>
              ) : null}
            </Button>
          </CollapsibleTrigger>
        </div>
        <SectionBody>
          <SectionRows
            sectionKey={sectionKey}
            sessions={sessions}
            sortable={sortable}
            renderRow={renderRow}
          />
        </SectionBody>
      </section>
    </Collapsible>
  )
}

/**
 * The micro-label that heads the team run of the scope tree — the seam
 * between the Chats group and the teams. A label only, deliberately not
 * sticky: the group headers themselves already stick, and a second pinned
 * strip would just sit underneath them.
 *
 * It reads "Teams", never "Squads": these are chat Teams (character groups a
 * conversation is scoped to), and a Squad is the different, runnable thing on
 * `/squads`. One word for both made the sidebar list "Squads" that the Squads
 * page then did not have.
 */
function TeamsGroupLabel({ count }: { count: number }) {
  const railT = useTranslations("desktop.guildRail")
  const router = useRouter()
  return (
    <div
      className="group/teams-label flex h-7 items-center gap-1.5 px-2.5 text-muted-foreground"
      data-one-line
      data-testid="sidebar-teams-label"
    >
      <span className={SECTION_LABEL_CLASS}>{railT("teamsGroup")}</span>
      {count > 0 ? <span className={SECTION_COUNT_CLASS}>{count}</span> : null}
      {/* Same destination the trailing "Create team" row has — the hover "+"
          on the label is the shortcut, the row is the discoverable one. */}
      <button
        type="button"
        onClick={() => router.push(TEAM_SETTINGS_ROUTE)}
        aria-label={railT("createTeam")}
        title={railT("createTeam")}
        data-testid="sidebar-teams-create-team"
        className={cn(
          "ml-auto grid size-5 place-items-center rounded-sm hover:bg-accent hover:text-foreground",
          HOVER_REVEAL_CONTROL_BASE_CLASS,
          "group-hover/teams-label:opacity-100"
        )}
      >
        <PlusIcon className="size-3.5" />
      </button>
    </div>
  )
}

/**
 * A scope-tree group — the merged rail's replacement for the scope-switcher
 * band. Chats first (the ungrouped team bucket), then one collapsible group
 * per squad. The header is a navigation entity, not just a label: it folds
 * the group, serves the scope's context menu, offers a hover "+" for a new
 * conversation there, and counts the scope's unread conversations.
 *
 * Squad headers are also the groups' reorder handles — a second `type` of
 * draggable inside the session list's DndContext. Pointer listeners only: the
 * header's Enter/Space fold the group, so the shared keyboard sensor must
 * never arm on them (the menu's Move up/down covers that path — the same
 * split the compact band used). Chats is the fixed first group, never
 * sortable.
 *
 * Rows inside a squad group indent under the header's name — the tree's one
 * level of nesting. The header itself is a plain button, not a `SidebarRow`:
 * it *discloses* rather than navigates, like the folder headers it sits
 * among.
 */
function ScopeTreeGroupSection({
  sectionKey,
  scopeTeamId,
  team,
  name,
  collapsed,
  sessions,
  dateRuns,
  previewHidden,
  previewExpanded,
  archived = false,
  unreadCount,
  onToggle,
  onTogglePreview,
  onNewConversation,
  onMoveTeam,
  teamPosition,
  muted = false,
  unreadScope,
  onSelectConversations,
  sortable,
  renderRow,
}: {
  sectionKey: string
  /** The group this header acts on; `null` = the Chats bucket. */
  scopeTeamId: string | null
  /** The squad entity — avatar only; absent for Chats or a deleted team. */
  team: Team | undefined
  name: string
  collapsed: boolean
  /** The preview slice — `previewHidden` more rows sit behind "Show more". */
  sessions: ChatSession[]
  /**
   * The same rows split by date ("Today", "Yesterday", …) when the tree's
   * date headings are on; each run is its own reorder block.
   */
  dateRuns?: readonly ConversationDateSection[]
  previewHidden: number
  /** The cap was lifted AND the group is long enough that it matters. */
  previewExpanded: boolean
  /**
   * The list is browsing the archive: the header neither starts a
   * conversation (a new one would land in the active list, out of sight) nor
   * offers to mark anything read (archived rows carry no unread state).
   */
  archived?: boolean
  unreadCount: number
  onToggle: () => void
  onTogglePreview: () => void
  onNewConversation: (teamId: string) => void
  onMoveTeam: (teamId: string, delta: number) => void
  /** Where the squad sits in the order — Move up / down grey out at the ends. */
  teamPosition?: { index: number; count: number }
  /** The squad is muted: its unread pill gives way to the muted glyph. */
  muted?: boolean
  unreadScope: GuildUnreadScope
  /** Select every conversation in the group, past its "Show more" cut too. */
  onSelectConversations: () => void
  sortable: boolean
  renderRow: RenderRow
}) {
  const t = useTranslations("desktop.channelList")
  const railT = useTranslations("desktop.guildRail")
  const scopeKey = scopeTeamId ?? "chats"
  const {
    setNodeRef: setScopeNodeRef,
    transform: scopeTransform,
    transition: scopeTransition,
    isDragging: scopeDragging,
    listeners: scopeListeners,
  } = useSortable({
    id: scopeTeamId ?? "scope:chats",
    disabled: scopeTeamId === null,
    data: { type: "team", teamId: scopeTeamId },
  })
  // Drop the keyboard sensor's listener — the header's Enter/Space belong to
  // the fold. Pointer listeners are what make it a drag handle.
  const { onKeyDown: _headerKeyDown, ...headerDragListeners } = (scopeListeners ?? {}) as Record<
    string,
    unknown
  >
  const nested = scopeTeamId !== null
  const total = sessions.length + previewHidden
  const newLabel = scopeTeamId ? t("newConversationIn", { name }) : t("newChat")
  // A group chat with nothing in it has nothing to fold: its header is the
  // whole section, and pressing it starts the group's first conversation.
  const startsFirst = nested && total === 0 && !archived

  const rowsList =
    sessions.length === 0 ? (
      // A quiet line, not a door: New conversation heads the sidebar. An empty
      // group chat never gets here: it is its header alone.
      <p
        className="px-2.5 py-1 text-[11px] text-muted-foreground"
        data-testid={`sidebar-scope-empty-${scopeKey}`}
      >
        {t("chatsEmpty")}
      </p>
    ) : dateRuns ? (
      dateRuns.map((run) => (
        <DateRunRows
          key={run.bucket}
          run={run}
          nested={nested}
          sortable={sortable}
          renderRow={renderRow}
        />
      ))
    ) : (
      <SectionRows
        sectionKey={sectionKey}
        sessions={sessions}
        sortable={sortable}
        renderRow={renderRow}
        className={nested ? "pl-4" : undefined}
      />
    )
  const moreRow =
    previewHidden > 0 || previewExpanded ? (
      <Button
        type="button"
        variant="ghost"
        size="xs"
        onClick={onTogglePreview}
        data-testid={`sidebar-scope-more-${scopeKey}`}
        className={cn(
          "h-7 w-full justify-start rounded-md text-xs font-normal text-muted-foreground hover:bg-accent/60 hover:text-foreground",
          nested ? "pl-6.5" : "px-2.5",
          // The way back from a long history stays on screen while it is open.
          !nested && previewExpanded && "sticky bottom-0 z-10 bg-background/95 hover:bg-accent"
        )}
      >
        {previewExpanded
          ? t("groupShowLess")
          : scopeTeamId
            ? t("groupShowMore", { count: previewHidden })
            : t("groupShowAll", { count: total })}
      </Button>
    ) : null

  // The Chats bucket is the tree's fixed first section, and the list is a list
  // of conversations: with date headings on, those are its headings and no
  // second label says "Conversations" above them. Each one sticks in its turn
  // and carries the scope menu the group chats' headers do, so "Mark all read"
  // stays one right-click away ("Show less" rides the section's foot instead,
  // in reach however long the opened history is). Without dates the bucket
  // keeps one label for its name.
  if (!nested) {
    const heading = (text: string, testId: string, count: number) => (
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div
            className={cn(
              "flex h-7 items-center gap-1.5 px-2.5 text-muted-foreground",
              STICKY_SECTION_HEADER
            )}
            data-testid={testId}
          >
            <span className={SECTION_LABEL_CLASS}>{text}</span>
            {count > 0 ? <span className={SECTION_COUNT_CLASS}>{count}</span> : null}
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent data-testid={`sidebar-scope-menu-${scopeKey}`}>
          <GuildScopeMenuItems
            teamId={null}
            unreadCount={unreadCount}
            showMarkRead={!archived}
            unreadScope={unreadScope}
            onSelectConversations={onSelectConversations}
            selectConversationsDisabled={total === 0}
          />
        </ContextMenuContent>
      </ContextMenu>
    )
    const labelTestId = `sidebar-scope-label-${scopeKey}`
    const dated = sessions.length > 0 && dateRuns ? dateRuns : null
    return (
      <section aria-label={name} data-testid={`sidebar-scope-${scopeKey}`}>
        {dated ? (
          <div className="flex flex-col gap-2">
            {dated.map((run, index) => (
              <DateRunRows
                key={run.bucket}
                run={run}
                nested={false}
                sortable={sortable}
                renderRow={renderRow}
                heading={(label) =>
                  heading(label, index === 0 ? labelTestId : `${labelTestId}-${run.bucket}`, 0)
                }
              />
            ))}
          </div>
        ) : (
          <>
            {heading(name, labelTestId, total)}
            {rowsList}
          </>
        )}
        {moreRow}
      </section>
    )
  }

  const headButton = (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      className="h-7 min-w-0 flex-1 justify-start gap-2 rounded-md px-1.5 hover:bg-transparent"
      aria-label={muted ? railT("teamMuted", { name }) : name}
      title={startsFirst ? newLabel : undefined}
      onClick={startsFirst ? () => onNewConversation(scopeTeamId) : undefined}
      data-testid={`sidebar-scope-toggle-${scopeKey}`}
    >
      {team ? (
        <AvatarBadge subject={team} size={16} textClassName="text-[9px]" />
      ) : (
        <UsersIcon className="size-4 shrink-0 opacity-70" aria-hidden />
      )}
      <span className="min-w-0 flex-1 truncate text-left text-[13px] font-normal text-foreground">
        {name}
      </span>
    </Button>
  )

  return (
    <Collapsible asChild open={!collapsed && !startsFirst} onOpenChange={onToggle}>
      <section
        ref={setScopeNodeRef}
        style={{
          transform: CSS.Transform.toString(scopeTransform),
          transition: scopeTransition,
        }}
        aria-label={name}
        data-testid={`sidebar-scope-${scopeKey}`}
        data-one-line={collapsed || startsFirst || undefined}
        className={cn("rounded-md", scopeDragging && "z-10 opacity-50")}
      >
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <div
              className={cn(
                "group/scope-head flex h-7.5 items-center gap-0.5 rounded-md pr-1 pl-1 hover:bg-accent",
                STICKY_SECTION_HEADER,
                "cursor-grab active:cursor-grabbing"
              )}
              {...headerDragListeners}
            >
              {startsFirst ? (
                headButton
              ) : (
                <CollapsibleTrigger asChild>{headButton}</CollapsibleTrigger>
              )}
              {archived ? null : (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  // The header is the drag handle — without this, pressing "+"
                  // would arm a group drag.
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation()
                    if (scopeTeamId) onNewConversation(scopeTeamId)
                  }}
                  aria-label={newLabel}
                  title={newLabel}
                  data-testid={`sidebar-scope-new-${scopeKey}`}
                  className={cn(
                    "size-5 shrink-0 rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground",
                    HOVER_REVEAL_CONTROL_BASE_CLASS,
                    "group-hover/scope-head:opacity-100"
                  )}
                >
                  <PlusIcon className="size-3.5" />
                </Button>
              )}
              {muted ? (
                <GuildMutedGlyph testId={`sidebar-scope-muted-${scopeKey}`} />
              ) : (
                <CountPill count={unreadCount} testId={`sidebar-scope-unread-${scopeKey}`} />
              )}
              {/* The fold affordance sits at the row's end (Codex-style), a
                  second trigger on the same disclosure — pointer-only: the
                  main header button already owns Enter/Space, so this one
                  stays out of the tab order and the a11y tree. */}
              {startsFirst ? null : (
                <CollapsibleTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    tabIndex={-1}
                    aria-hidden
                    // Same drag-handle guard as the "+": a press here must not
                    // arm a group drag.
                    onPointerDown={(event) => event.stopPropagation()}
                    data-testid={`sidebar-scope-chevron-${scopeKey}`}
                    className="size-5 shrink-0 rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    <SectionChevron collapsed={collapsed} />
                  </Button>
                </CollapsibleTrigger>
              )}
            </div>
          </ContextMenuTrigger>
          <ContextMenuContent data-testid={`sidebar-scope-menu-${scopeKey}`}>
            <GuildScopeMenuItems
              teamId={scopeTeamId}
              unreadCount={unreadCount}
              showMarkRead={!archived}
              onMoveTeam={onMoveTeam}
              teamPosition={teamPosition}
              unreadScope={unreadScope}
              onSelectConversations={onSelectConversations}
              selectConversationsDisabled={total === 0}
            />
          </ContextMenuContent>
        </ContextMenu>
        <SectionBody>
          {rowsList}
          {moreRow}
        </SectionBody>
      </section>
    </Collapsible>
  )
}

/**
 * Folder group whose header is a drop target: dragging a conversation onto it
 * assigns the session to the folder (@dnd-kit `useDroppable`).
 */
function FolderSection({
  folder,
  collapsed,
  sessions,
  onToggle,
  onRename,
  onDelete,
  onMove,
  first,
  last,
  autoRename,
  onRenameSettled,
  onSelectConversations,
  sortable,
  renderRow,
}: {
  folder: SessionFolder
  collapsed: boolean
  sessions: ChatSession[]
  onToggle: () => void
  onRename?: (id: string, name: string) => void | Promise<unknown>
  onDelete?: (id: string) => void | Promise<unknown>
  /** Move this folder one place up / down the manual order. */
  onMove?: (id: string, delta: -1 | 1) => void
  first?: boolean
  last?: boolean
  /** Open the name for editing right away (a folder just created here). */
  autoRename?: boolean
  onRenameSettled?: (id: string) => void
  /** Select every conversation in the folder (selection mode). */
  onSelectConversations?: () => void
  sortable: boolean
  renderRow: RenderRow
}) {
  const t = useTranslations("desktop.channelList")
  const { setNodeRef, isOver } = useDroppable({
    id: `folder:${folder.id}`,
    data: { type: "folder", folderId: folder.id, projectId: folder.projectId ?? null },
  })
  return (
    <Collapsible asChild open={!collapsed} onOpenChange={onToggle}>
      <section aria-label={folder.name} className="rounded-md">
        {/* The header is the drop target itself, not a wrapper around it: a
            sticky element sticks only within its parent, and a wrapper exactly
            the header's height left it nowhere to stick — folder headers were
            the only section headers that scrolled away. */}
        <FolderSectionHeader
          nodeRef={setNodeRef}
          dropActive={isOver}
          folder={folder}
          collapsed={collapsed}
          count={sessions.length}
          onRename={onRename}
          onDelete={onDelete}
          onMove={onMove}
          first={first}
          last={last}
          autoRename={autoRename}
          onRenameSettled={onRenameSettled}
          onSelectConversations={onSelectConversations}
        />
        <SectionBody>
          <SectionRows
            sectionKey={`folder:${folder.id}`}
            sessions={sessions}
            sortable={sortable}
            renderRow={renderRow}
            empty={
              <li className="px-3 py-1 text-[11px] text-muted-foreground">{t("emptyFolder")}</li>
            }
          />
        </SectionBody>
      </section>
    </Collapsible>
  )
}

function FolderSectionHeader({
  nodeRef,
  dropActive = false,
  folder,
  collapsed,
  count,
  onRename,
  onDelete,
  onMove,
  first = false,
  last = false,
  autoRename = false,
  onRenameSettled,
  onSelectConversations,
}: {
  /** The folder's drop target (`useDroppable`) — this header is it. */
  nodeRef?: (el: HTMLElement | null) => void
  /** A conversation is being dragged over the header. */
  dropActive?: boolean
  folder: SessionFolder
  collapsed: boolean
  count: number
  onRename?: (id: string, name: string) => void | Promise<unknown>
  onDelete?: (id: string) => void | Promise<unknown>
  onMove?: (id: string, delta: -1 | 1) => void
  first?: boolean
  last?: boolean
  autoRename?: boolean
  onRenameSettled?: (id: string) => void
  /** Select every conversation in the folder (selection mode). */
  onSelectConversations?: () => void
}) {
  const t = useTranslations("desktop.channelList")
  // A just-created folder mounts straight into its editor, with the
  // placeholder name selected so typing replaces it.
  const [editing, setEditing] = useState(autoRename)
  const [confirmOpen, setConfirmOpen] = useState(false)
  // …or opens it once asked, if it mounted first: the live query can deliver
  // the new folder's row before the request to name it lands (a folder made
  // for a selection is filed into before it is named), and reading the flag
  // at mount alone left that folder sitting under its placeholder name.
  const [prevAutoRename, setPrevAutoRename] = useState(autoRename)
  if (autoRename !== prevAutoRename) {
    setPrevAutoRename(autoRename)
    if (autoRename) setEditing(true)
  }

  const settle = () => {
    setEditing(false)
    if (autoRename) onRenameSettled?.(folder.id)
  }
  const rename = useInlineRename({
    active: editing,
    initial: folder.name,
    onCommit: (next) => {
      void onRename?.(folder.id, next)
      settle()
    },
    onCancel: settle,
  })

  const hasMenu = Boolean(onRename || onDelete || onMove || onSelectConversations)
  const { afterMenuClose, onCloseAutoFocus } = useAfterMenuClose()
  // One item list for the ⋯ button and the right-click menu, as the rows and
  // the squad headers have — a folder header was the one section header a
  // right-click did nothing on.
  const menuItemsProps: Omit<FolderMenuItemsProps, "kit" | "surface"> = {
    folderId: folder.id,
    count,
    first,
    last,
    onSelectConversations,
    onMove,
    onRename: onRename
      ? () =>
          afterMenuClose((event) => {
            event.preventDefault()
            setEditing(true)
          })
      : undefined,
    onDelete: onDelete ? () => setConfirmOpen(true) : undefined,
  }

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild disabled={editing || !hasMenu}>
        <div
          ref={nodeRef}
          className={cn(
            "group/folder flex h-7 items-center gap-0.5 rounded-md px-1 pb-0.5",
            STICKY_SECTION_HEADER,
            dropActive && HEADER_DROP_CUE
          )}
          data-drop-active={dropActive || undefined}
          data-testid={`folder-header-${folder.id}`}
        >
          {editing ? (
            <div className="flex min-w-0 flex-1 items-center gap-1.5 px-1.5 text-muted-foreground">
              <SectionChevron collapsed={collapsed} />
              <FolderIcon className="size-3.5 shrink-0 opacity-70" aria-hidden />
              <Input
                // Focused with the name selected, so the first keystroke replaces
                // a new folder's placeholder (`useInlineRename`).
                {...rename.inputProps}
                className="h-5 px-1 py-0 text-[11px]"
                aria-label={t("renameFolder")}
              />
            </div>
          ) : (
            <CollapsibleTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className={SECTION_TRIGGER_CLASS}
                aria-label={folder.name}
              >
                <SectionChevron collapsed={collapsed} />
                <FolderIcon className="size-3.5 shrink-0 opacity-70" aria-hidden />
                <span className={SECTION_LABEL_CLASS}>{folder.name}</span>
                {count > 0 ? <span className={SECTION_COUNT_CLASS}>{count}</span> : null}
              </Button>
            </CollapsibleTrigger>
          )}
          {hasMenu && !editing ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className={cn(
                    "size-6 shrink-0 text-muted-foreground",
                    HOVER_REVEAL_CONTROL_BASE_CLASS,
                    "group-hover/folder:opacity-100"
                  )}
                  aria-label={t("folderActions")}
                >
                  <MoreHorizontalIcon className="size-3.5" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" onCloseAutoFocus={onCloseAutoFocus}>
                <FolderMenuItems kit={DROPDOWN_MENU_KIT} surface="dropdown" {...menuItemsProps} />
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}

          <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
            <AlertDialogContent className="max-w-[90vw] sm:max-w-md">
              <AlertDialogHeader>
                <AlertDialogTitle>
                  {t("deleteFolderConfirmTitle", { name: folder.name })}
                </AlertDialogTitle>
                <AlertDialogDescription>{t("deleteFolderConfirmBody")}</AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter className="flex-col gap-2 sm:flex-row">
                <AlertDialogCancel className="w-full sm:w-auto">{t("cancel")}</AlertDialogCancel>
                <AlertDialogAction
                  className={buttonVariants({
                    variant: "destructive",
                    className: "w-full sm:w-auto",
                  })}
                  onClick={() => {
                    setConfirmOpen(false)
                    void onDelete?.(folder.id)
                  }}
                >
                  {t("deleteFolder")}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent
        className="w-52"
        data-testid={`folder-context-menu-${folder.id}`}
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <FolderMenuItems kit={CONTEXT_MENU_KIT} surface="context" {...menuItemsProps} />
      </ContextMenuContent>
    </ContextMenu>
  )
}

interface FolderMenuItemsProps {
  kit: MenuKit
  /** Keeps the two renders' test ids apart. */
  surface: "dropdown" | "context"
  folderId: string
  /** Conversations in the folder — nothing to select in an empty one. */
  count: number
  first: boolean
  last: boolean
  onSelectConversations?: () => void
  onMove?: (id: string, delta: -1 | 1) => void
  onRename?: () => void
  onDelete?: () => void
}

/**
 * A folder header's actions, in the order every surface offers them: act on
 * what is inside it, then where it sits, then the folder itself.
 */
function FolderMenuItems({
  kit,
  surface,
  folderId,
  count,
  first,
  last,
  onSelectConversations,
  onMove,
  onRename,
  onDelete,
}: FolderMenuItemsProps) {
  const t = useTranslations("desktop.channelList")
  const { Item, Separator } = kit
  // The dropdown keeps the ids it always had; the context menu gets its own.
  const testId = (name: string) =>
    surface === "dropdown" ? `folder-${name}-${folderId}` : `folder-context-${name}-${folderId}`
  return (
    <>
      {onSelectConversations ? (
        <>
          <Item
            disabled={count === 0}
            onSelect={onSelectConversations}
            data-testid={testId("select")}
          >
            <ListChecksIcon className="mr-2 size-4" />
            {t("selectConversationsHere")}
          </Item>
          {onMove || onRename || onDelete ? <Separator /> : null}
        </>
      ) : null}
      {onMove ? (
        <>
          <Item
            disabled={first}
            onSelect={() => onMove(folderId, -1)}
            data-testid={testId("move-up")}
          >
            <ArrowUpIcon className="mr-2 size-4" />
            {t("moveFolderUp")}
          </Item>
          <Item
            disabled={last}
            onSelect={() => onMove(folderId, 1)}
            data-testid={testId("move-down")}
          >
            <ArrowDownIcon className="mr-2 size-4" />
            {t("moveFolderDown")}
          </Item>
          {onRename || onDelete ? <Separator /> : null}
        </>
      ) : null}
      {onRename ? (
        <Item onSelect={onRename} data-testid={testId("rename")}>
          <PencilIcon className="mr-2 size-4" />
          {t("renameFolder")}
        </Item>
      ) : null}
      {onDelete ? (
        <Item
          onSelect={onDelete}
          className="text-destructive focus:text-destructive"
          data-testid={testId("delete")}
        >
          <Trash2Icon className="mr-2 size-4" />
          {t("deleteFolder")}
        </Item>
      ) : null}
    </>
  )
}
