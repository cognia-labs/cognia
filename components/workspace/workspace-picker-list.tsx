"use client"

/**
 * The workspace list, and the dialogs its footer opens.
 *
 * Two shells need this: the desktop rail/title-bar `WorkspaceSwitcher` inside a
 * Popover, and the mobile header chip inside a Drawer. It lived in the switcher
 * and could not be reached from the second one without copying it, which is how
 * two lists start disagreeing about what "recent" means.
 *
 * Split deliberately in two parts:
 *
 *  - {@link WorkspacePickerList} is CONTENT ONLY. It renders rows and calls
 *    back, and owns no dialog.
 *  - {@link useWorkspacePickerDialogs} owns the dialogs and their open state,
 *    and returns an element the caller mounts OUTSIDE the Popover or Drawer.
 *
 * That split is not stylistic. A Drawer unmounts its children when it closes,
 * and every footer action here closes the container before opening a dialog.
 * If the list owned the dialogs, tapping "New workspace" would unmount the
 * thing it had just asked to open, and nothing would appear.
 *
 * A switcher does NOT call {@link useWorkspacePickerDialogs} itself: it calls
 * {@link useWorkspacePickerRequests}, whose actions ask the shell's one
 * always-mounted `WorkspaceDialogHost` to open the editor. Each switcher used
 * to mount its own copy of all four dialogs, and three of them sit on the
 * desktop shell at once.
 */

import {
  Fragment,
  useEffect,
  useMemo,
  useState,
  useRef,
  useSyncExternalStore,
  type ReactElement,
} from "react"
import Link from "next/link"
import { useVirtualizer } from "@tanstack/react-virtual"
import { useTranslations } from "next-intl"
import {
  CheckIcon,
  FolderIcon,
  FolderOpenIcon,
  FolderSearchIcon,
  PlusIcon,
  SearchIcon,
  ShieldAlertIcon,
  SlidersHorizontalIcon,
  StarIcon,
  UsersRoundIcon,
  XIcon,
} from "lucide-react"

import { Surface } from "@/components/surface/surface"
import { Badge } from "@/components/ui/badge"
import { Input } from "@/components/ui/input"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Separator } from "@/components/ui/separator"
import { cn } from "@/lib/utils"
import { isTauri } from "@/lib/tauri"
import { useProjectStore } from "@/stores/project/project-store"
import { primaryRootOf, allRootPaths } from "@/lib/workspace/roots"
import { pinnedWorkspaces, recentWorkspaces } from "@/lib/workspace/quick-access"
import { toast } from "sonner"
import {
  getRuntimeTargetScopeKey,
  subscribeRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
import { registerApprovedWorkspaceOnHost } from "@/lib/workspace/host-approved-fs"
import { isDescendant } from "@/lib/agents/instructions/paths"
import {
  isHostTrusted,
  onHostTrustChange,
  hostTrustVersion,
  hostTrustChangedFolders,
} from "@/lib/workspace/host-trust"
import { openFolderAsWorkspace } from "@/lib/workspace/open-folder"
import { useAdoptionCandidates } from "@/hooks/workspace/use-adoption-candidates"
import { useCanOpenFolder } from "@/hooks/workspace/use-can-open-folder"
import { WorkspaceFolderPicker } from "@/components/shell/workspace-folder-picker"
import { WorkspaceManageDialog } from "@/components/shell/workspace-manage-dialog"
import { NewWorkspaceDialog } from "@/components/workspace/new-workspace-dialog"
import { AdoptWorkspacesDialog } from "@/components/workspace/adopt-workspaces-dialog"
import { requestWorkspaceDialog } from "@/lib/workspace/workspace-dialog-request"
import { useSharedWorkspaces } from "@/hooks/collab/use-shared-workspaces"
import { useIsPairedWorkspaceClient } from "@/lib/workspace/project-writes"
import { sharedWorkspaceHref, type SharedWorkspaceEntry } from "@/lib/collab/shared-workspaces"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"

// Above this count the flat list stops being scannable, so the search field and
// a "Recent" quick-access group appear. Below it the whole list fits in view and
// both would just be clutter. Which workspaces count as recent or pinned is
// `lib/workspace/quick-access.ts`, shared with the expanded sidebar.
const LARGE_THRESHOLD = 8

const NO_SHARED: SharedWorkspaceEntry[] = []

/** Above this many rows only those in view are mounted. */
const WINDOW_THRESHOLD = 60
/** Height the first frame windows against, before the list is measured. */
const ASSUMED_LIST_HEIGHT = 320

/** One line of the list: a heading or a workspace. */
interface PickerLine {
  key: string
  heading?: boolean
  render: () => ReactElement
}

/**
 * The windowed form of a long list. Its own component because `useVirtualizer`
 * opts whatever calls it out of React Compiler memoization.
 *
 * With no layout (jsdom, or a container that is not displayed) the list
 * measures 0 tall and a window would hold nothing, so it renders every row.
 */
function WindowedLines({ lines, rowHeight }: { lines: PickerLine[]; rowHeight: number }) {
  const listRef = useRef<HTMLDivElement>(null)
  // eslint-disable-next-line react-hooks/incompatible-library -- TanStack Virtual returns non-memoizable functions by design; isolated in this component
  const virtualizer = useVirtualizer({
    count: lines.length,
    getScrollElement: () =>
      listRef.current?.closest<HTMLElement>("[data-slot=scroll-area-viewport]") ?? null,
    estimateSize: (index) => (lines[index]?.heading ? 22 : rowHeight),
    getItemKey: (index) => lines[index]?.key ?? index,
    overscan: 6,
    gap: 2,
    initialRect: { width: 0, height: ASSUMED_LIST_HEIGHT },
  })
  if ((virtualizer.scrollRect?.height ?? ASSUMED_LIST_HEIGHT) <= 0) {
    return (
      <div ref={listRef} className="flex flex-col gap-0.5">
        {lines.map((line) => (
          <div key={line.key}>{line.render()}</div>
        ))}
      </div>
    )
  }
  return (
    <div
      ref={listRef}
      className="relative w-full"
      style={{ height: virtualizer.getTotalSize() }}
      data-windowed="true"
    >
      {virtualizer.getVirtualItems().map((item) => {
        const line = lines[item.index]
        return line ? (
          <div
            key={item.key}
            ref={virtualizer.measureElement}
            data-index={item.index}
            className="absolute inset-x-0 top-0"
            style={{ transform: `translateY(${item.start}px)` }}
          >
            {line.render()}
          </div>
        ) : null
      })}
    </div>
  )
}

/**
 * What the footer can do. {@link useWorkspacePickerRequests} for a switcher,
 * {@link useWorkspacePickerDialogs} for the one host that owns the dialogs.
 */
export interface WorkspacePickerActions {
  openFolder: () => void
  newWorkspace: () => void
  adopt: () => void
  /** Opens the manager on `workspaceId`, or on the active workspace. */
  manage: (workspaceId?: string) => void
  /** False on an unpaired browser: no native dialog and no host to walk. */
  canOpenFolder: boolean
}

/**
 * Footer actions for a switcher: each one asks `WorkspaceDialogHost` to open
 * the editor, so no switcher mounts dialogs of its own.
 */
export function useWorkspacePickerRequests(): WorkspacePickerActions {
  const canOpenFolder = useCanOpenFolder()
  return useMemo(
    () => ({
      openFolder: () => requestWorkspaceDialog("openFolder"),
      newWorkspace: () => requestWorkspaceDialog("newWorkspace"),
      adopt: () => requestWorkspaceDialog("adopt"),
      manage: (workspaceId?: string) =>
        requestWorkspaceDialog("manage", workspaceId ? { workspaceId } : {}),
      canOpenFolder,
    }),
    [canOpenFolder]
  )
}

export interface WorkspacePickerSelection {
  items: readonly Pick<Project, "id" | "name">[]
  activeId: string | null
  onSelect: (id: string) => void
}

interface WorkspacePickerAppearanceProps {
  /** Fired after the active workspace changes, so the container can close. */
  onSwitched?: () => void
  /** Touch targets are taller in a Drawer than in a Popover. */
  density?: "compact" | "comfortable"
  className?: string
}

/** Controlled rows are supplied by the caller's authority; this list grants no access. */
export type WorkspacePickerListProps = WorkspacePickerAppearanceProps &
  (
    | { actions: WorkspacePickerActions; selection?: never }
    | { selection: WorkspacePickerSelection; actions?: never }
  )

type PickerRow = Pick<Project, "id" | "name"> &
  Partial<Pick<Project, "roots" | "pinned" | "lastAccessedAt">>

/**
 * Everything the footer opens, owned above the Popover or Drawer. Mounted once
 * per shell, by `WorkspaceDialogMount`.
 */
export function useWorkspacePickerDialogs(): {
  actions: WorkspacePickerActions
  element: ReactElement
} {
  const t = useTranslations("workspace.switcher")
  const pairedClient = useIsPairedWorkspaceClient()
  const [manageOpen, setManageOpen] = useState(false)
  const [manageTarget, setManageTarget] = useState<string | undefined>(undefined)
  const [createOpen, setCreateOpen] = useState(false)
  const [adoptOpen, setAdoptOpen] = useState(false)
  const [folderPickerOpen, setFolderPickerOpen] = useState(false)
  const canOpenFolder = useCanOpenFolder()

  const actions: WorkspacePickerActions = {
    openFolder: () => {
      if (!pairedClient && isTauri()) {
        void openFolderAsWorkspace().catch(() => toast.error(t("openFailed")))
        return
      }
      setFolderPickerOpen(true)
    },
    newWorkspace: () => setCreateOpen(true),
    adopt: () => setAdoptOpen(true),
    manage: (workspaceId) => {
      setManageTarget(workspaceId)
      setManageOpen(true)
    },
    canOpenFolder,
  }

  const element = (
    <>
      <WorkspaceFolderPicker
        open={folderPickerOpen}
        onOpenChange={setFolderPickerOpen}
        onSelect={async (path) => {
          const opened = await registerApprovedWorkspaceOnHost(path, "").catch(() => null)
          if (!opened) toast.error(t("openFailed"))
        }}
      />
      <NewWorkspaceDialog open={createOpen} onOpenChange={setCreateOpen} />
      <AdoptWorkspacesDialog open={adoptOpen} onOpenChange={setAdoptOpen} />
      <WorkspaceManageDialog
        open={manageOpen}
        onOpenChange={setManageOpen}
        initialId={manageTarget}
      />
    </>
  )

  return { actions, element }
}

/**
 * "Detected folders (N)". Its own component so the host call behind the count
 * runs while the list is on screen, not for as long as a switcher is mounted.
 * Only shown when there is something to adopt: a permanent "(0)" row would
 * train the user to ignore the one time it matters. The count is the whole
 * affordance.
 */
function AdoptEntry({
  render,
}: {
  render: (count: number) => ReactElement | null
}): ReactElement | null {
  const { candidates } = useAdoptionCandidates()
  return candidates.length > 0 ? render(candidates.length) : null
}

export function WorkspacePickerList({
  actions,
  selection,
  onSwitched,
  density = "compact",
  className,
}: WorkspacePickerListProps) {
  const t = useTranslations("workspace.switcher")
  const projects = useProjectStore((s) => s.projects)
  const localActiveProjectId = useProjectStore((s) => s.activeProjectId)
  const activeProjectId = selection ? selection.activeId : localActiveProjectId
  const setActiveProject = useProjectStore((s) => s.setActiveProject)
  const updateProject = useProjectStore((s) => s.updateProject)
  const pairedClient = useIsPairedWorkspaceClient()

  const [query, setQuery] = useState("")
  // project id to "has any untrusted root".
  const [trust, setTrust] = useState<{ scope: string; version: number; restricted: Set<string> }>()
  // Workspaces somebody shared with this person that have no folder here
  //. Only the generic switcher lists them: a controlled list (the Lark
  // workbench) shows exactly the rows its caller's authority supplied.
  const sharedWorkspaces = useSharedWorkspaces()
  const shared = selection ? NO_SHARED : sharedWorkspaces

  const visible = useMemo<PickerRow[]>(
    () =>
      (selection
        ? selection.items.map(({ id, name }) => ({ id, name }))
        : projects.filter((p) => !p.isArchived)
      ).sort((a, b) => a.name.localeCompare(b.name)),
    [projects, selection]
  )
  const recent = useMemo(() => recentWorkspaces(visible), [visible])
  const pinned = useMemo(() => pinnedWorkspaces(visible), [visible])

  const isLarge = visible.length + shared.length >= LARGE_THRESHOLD || query.length > 0
  const trimmed = query.trim().toLowerCase()
  const filtered = useMemo(() => {
    if (!trimmed) return visible
    return visible.filter(
      (p) =>
        p.name.toLowerCase().includes(trimmed) ||
        allRootPaths(p).some((path) => path.toLowerCase().includes(trimmed))
    )
  }, [visible, trimmed])
  const sharedFiltered = useMemo(
    () => (trimmed ? shared.filter((entry) => entry.name.toLowerCase().includes(trimmed)) : shared),
    [shared, trimmed]
  )
  // Pin the Recent group only when the list is large and unfiltered.
  const showRecent = !selection && isLarge && !trimmed && recent.length > 0
  const showPinned = !selection && !trimmed && pinned.length > 0

  // A pin or a rename changes the project rows but leaves the Host's decision
  // for a path intact. Keep requests local to this picker and this trust version.
  const scope = useSyncExternalStore(
    subscribeRuntimeTargetContext,
    getRuntimeTargetScopeKey,
    () => ""
  )
  const trustVersion = useSyncExternalStore(onHostTrustChange, hostTrustVersion, () => 0)
  type Check = { promise: Promise<boolean>; canonical?: string }
  const cached = useRef<{ scope: string; version: number; checks: Map<string, Check> } | null>(null)
  useEffect(() => {
    if (selection) return
    let cancelled = false
    const previous = cached.current
    const sameHost = previous?.scope === scope
    const changed =
      sameHost && previous.version !== trustVersion ? hostTrustChangedFolders(previous.version) : []
    const checks = new Map<string, Check>()
    const restricted = new Set<string>()
    let queued = false
    const publish = () => {
      if (queued || cancelled) return
      queued = true
      queueMicrotask(() => {
        queued = false
        if (!cancelled) setTrust({ scope, version: trustVersion, restricted: new Set(restricted) })
      })
    }
    for (const path of new Set(visible.flatMap(allRootPaths))) {
      const prior = sameHost ? previous.checks.get(path) : undefined
      const reuse =
        prior &&
        changed &&
        (previous?.version === trustVersion ||
          (prior.canonical && !changed.some((root) => isDescendant(root, prior.canonical!))))
      const check: Check = reuse
        ? prior
        : {
            promise: isHostTrusted(path, (status) => {
              if (!status.error) check.canonical = status.canonical
            }),
          }
      checks.set(path, check)
      void check.promise.then((trusted) => {
        if (cancelled) return
        if (!trusted) restricted.add(path)
        publish()
      })
    }
    cached.current = { scope, version: trustVersion, checks }
    publish()
    return () => {
      cancelled = true
    }
  }, [visible, selection, scope, trustVersion])

  const roomy = density === "comfortable"
  const handleSwitch = (id: string) => {
    if (selection) selection.onSelect(id)
    else setActiveProject(id)
    setQuery("")
    onSwitched?.()
  }
  const runAction = (action: () => void) => {
    // Close the container FIRST. A Drawer unmounts its children, so a dialog
    // opened before the close would be torn down by it.
    onSwitched?.()
    action()
  }

  const renderRow = (p: PickerRow, keyPrefix = "") => {
    const primaryPath = primaryRootOf(p)?.path
    const rootCount = p.roots?.length ?? 0
    const isActive = activeProjectId === p.id
    return (
      <Surface
        key={`${keyPrefix}${p.id}`}
        className={cn(
          "group flex w-full min-w-0 items-center rounded-lg border border-transparent text-sm transition-colors hover:bg-accent/60",
          isActive && "border-border/70 bg-accent/70"
        )}
      >
        <button
          type="button"
          onClick={() => handleSwitch(p.id)}
          aria-current={isActive ? "true" : undefined}
          data-testid={`workspace-switch-${keyPrefix}${p.id}`}
          className={cn(
            "flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
            roomy ? "py-2.5" : "py-2"
          )}
        >
          <span
            className={cn(
              "flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/50 text-muted-foreground",
              isActive &&
                "bg-background text-foreground shadow-(--elevation-1) ring-1 ring-border/60"
            )}
          >
            {isActive ? (
              <FolderOpenIcon aria-hidden className="size-4" />
            ) : (
              <FolderIcon aria-hidden className="size-4" />
            )}
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-1.5">
              <span
                title={p.name}
                className={cn(
                  "truncate font-medium",
                  roomy ? "text-sm" : "text-[13px]",
                  isActive && "text-foreground"
                )}
              >
                {p.name}
              </span>
              {!selection &&
                trust?.scope === scope &&
                trust.version === trustVersion &&
                allRootPaths(p).some((path) => trust.restricted.has(path)) && (
                  <ShieldAlertIcon
                    aria-label={t("untrustedHint")}
                    className="size-3 shrink-0 text-amber-500"
                  />
                )}
            </span>
            {primaryPath && (
              <span
                title={primaryPath}
                className="mt-0.5 block truncate text-[11px] leading-4 text-muted-foreground/80"
              >
                {primaryPath}
                {rootCount > 1 && (
                  <span className="ml-1">· {t("folderCount", { count: rootCount })}</span>
                )}
              </span>
            )}
          </span>
          {isActive && (
            <span
              aria-hidden
              className="flex size-4 shrink-0 items-center justify-center rounded-full bg-foreground text-background"
            >
              <CheckIcon className="size-2.5" />
            </span>
          )}
        </button>
        {!selection && !pairedClient && (
          <button
            type="button"
            aria-label={p.pinned ? t("unpin", { name: p.name }) : t("pin", { name: p.name })}
            data-testid={`workspace-pin-${keyPrefix}${p.id}`}
            onClick={() => updateProject(p.id, { pinned: !p.pinned })}
            className={cn(
              "mr-1 flex shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none transition-[color,opacity] hover:bg-background/70 hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/50",
              roomy ? "size-9" : "size-7",
              !roomy &&
                !p.pinned &&
                "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 pointer-coarse:opacity-100"
            )}
          >
            <StarIcon className={cn("size-3.5", p.pinned && "fill-current text-amber-500")} />
          </button>
        )}
      </Surface>
    )
  }

  const renderSharedRow = (entry: SharedWorkspaceEntry) => (
    <Link
      key={`shared-${entry.orgId}-${entry.id}`}
      href={sharedWorkspaceHref(entry.orgId, entry.id)}
      onClick={() => {
        setQuery("")
        onSwitched?.()
      }}
      data-testid={`workspace-shared-${entry.id}`}
      className={cn(
        "flex w-full min-w-0 items-center gap-2.5 rounded-lg border border-transparent px-2 text-left text-sm outline-none transition-colors hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring/50",
        roomy ? "py-2.5" : "py-2",
        entry.state !== "active" && "text-muted-foreground"
      )}
    >
      <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/50 text-muted-foreground">
        <UsersRoundIcon aria-hidden className="size-4" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-1.5">
          <span
            title={entry.name}
            className={cn("truncate font-medium", roomy ? "text-sm" : "text-[13px]")}
          >
            {entry.name}
          </span>
          {entry.state !== "active" ? (
            <Badge
              variant="outline"
              className="shrink-0 px-1.5 py-0 text-[10px] font-normal"
              data-testid={`workspace-shared-state-${entry.id}`}
            >
              {t(`sharedState.${entry.state}`)}
            </Badge>
          ) : null}
        </span>
        <span className="mt-0.5 block truncate text-[11px] leading-4 text-muted-foreground/80">
          {t("sharedHint")}
        </span>
      </span>
    </Link>
  )

  const heading = (key: string, label: string, className: string, testId?: string): PickerLine => ({
    key,
    heading: true,
    render: () => (
      <div
        data-testid={testId}
        className={cn(
          "px-2 text-[10px] font-medium tracking-wide text-muted-foreground uppercase",
          className
        )}
      >
        {label}
      </div>
    ),
  })
  const rows = (projects: readonly PickerRow[], keyPrefix = ""): PickerLine[] =>
    projects.map((project) => ({
      key: `${keyPrefix}${project.id}`,
      render: () => renderRow(project, keyPrefix),
    }))

  const lines: PickerLine[] = []
  if (showPinned) {
    lines.push(heading("heading-pinned", t("pinnedHeading"), "pt-1"), ...rows(pinned, "pinned-"))
  }
  if (showRecent) {
    lines.push(
      heading("heading-recent", t("recentHeading"), "pt-1"),
      ...rows(recent, "recent-"),
      heading("heading-all", t("allHeading"), "mt-1")
    )
  }
  lines.push(...rows(filtered))
  if (filtered.length === 0 && sharedFiltered.length === 0) {
    lines.push({
      key: "nothing",
      render: () =>
        trimmed ? (
          <div className="px-2 py-6 text-center text-sm text-muted-foreground">
            {t("noMatches")}
          </div>
        ) : (
          <div className="px-2 py-1.5 text-sm text-muted-foreground">{t("empty")}</div>
        ),
    })
  }
  if (sharedFiltered.length > 0) {
    lines.push(
      heading("heading-shared", t("sharedHeading"), "mt-1 pt-1", "workspace-shared-heading"),
      ...sharedFiltered.map((entry) => ({
        key: `shared-${entry.orgId}-${entry.id}`,
        render: () => renderSharedRow(entry),
      }))
    )
  }

  const footerButton = (
    key: string,
    icon: ReactElement,
    label: string,
    onClick: () => void,
    trailing?: ReactElement
  ) => (
    <button
      type="button"
      onClick={onClick}
      data-testid={key}
      className={cn(
        "flex w-full shrink-0 items-center gap-2.5 rounded-md px-2 outline-none transition-colors hover:bg-accent/60 focus-visible:bg-accent focus-visible:ring-2 focus-visible:ring-ring/50",
        roomy ? "py-2.5 text-sm" : "min-h-8 py-1.5 text-xs"
      )}
    >
      {icon}
      <span className="min-w-0 flex-1 truncate text-left">{label}</span>
      {trailing}
    </button>
  )

  return (
    <div className={cn("flex min-h-0 flex-col", className)} data-testid="workspace-picker-list">
      <div className="flex shrink-0 items-center justify-between gap-2 px-2 py-2">
        <span className="text-[10px] font-semibold tracking-wider text-muted-foreground uppercase">
          {t("heading")}
        </span>
        {visible.length > 0 && (
          <Badge variant="secondary" className="px-1.5 py-0 text-[10px] font-medium tabular-nums">
            {visible.length}
          </Badge>
        )}
      </div>

      {isLarge && (
        <div className="relative px-1 pb-1">
          <SearchIcon className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-muted-foreground" />
          {/* The shared control rather than a hand-rolled `input`: it already
              carries the border, focus ring and disabled treatment this was
              restating by hand, and a style pack can reach it. */}
          <Input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("searchPlaceholder")}
            aria-label={t("searchPlaceholder")}
            data-testid="workspace-switcher-search"
            className="h-8 rounded-md border-border/60 bg-muted/30 pr-8 pl-8 text-xs shadow-none"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              aria-label={t("clearSearch")}
              data-testid="workspace-switcher-search-clear"
              className="absolute top-1/2 right-3 flex size-4 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground"
            >
              <XIcon className="size-3.5" />
            </button>
          )}
        </div>
      )}

      <ScrollArea
        className={cn(
          "min-h-0 [&_[data-slot=scroll-area-viewport]>div]:!block",
          roomy ? "max-h-[60vh]" : "max-h-[min(20rem,50vh)]"
        )}
      >
        {lines.length > WINDOW_THRESHOLD ? (
          <WindowedLines lines={lines} rowHeight={roomy ? 58 : 54} />
        ) : (
          <div className="flex flex-col gap-0.5">
            {lines.map((line) => (
              <Fragment key={line.key}>{line.render()}</Fragment>
            ))}
          </div>
        )}
      </ScrollArea>

      {actions && (
        <>
          <Separator className="my-1" />
          {actions.canOpenFolder &&
            footerButton(
              "workspace-switcher-open-folder",
              <FolderOpenIcon className="size-4 shrink-0 text-muted-foreground" />,
              t("openFolder"),
              () => runAction(actions.openFolder)
            )}
          {!pairedClient &&
            footerButton(
              "workspace-switcher-new",
              <PlusIcon className="size-4 shrink-0 text-muted-foreground" />,
              t("newWorkspace"),
              () => runAction(actions.newWorkspace)
            )}
          {!pairedClient && (
            <AdoptEntry
              render={(count) =>
                footerButton(
                  "workspace-switcher-adopt",
                  <FolderSearchIcon className="size-4 shrink-0 text-muted-foreground" />,
                  t("adoptEntry"),
                  () => runAction(actions.adopt),
                  <Badge variant="secondary" className="shrink-0 font-normal tabular-nums">
                    {count}
                  </Badge>
                )
              }
            />
          )}
          {footerButton(
            "workspace-switcher-manage",
            <SlidersHorizontalIcon className="size-4 shrink-0 text-muted-foreground" />,
            t("manage"),
            () => runAction(() => actions.manage())
          )}
        </>
      )}
    </div>
  )
}
