"use client"

/**
 * The left pane: commit box on top, then the Merge / Staged groups, the named
 * lists and the Changes in none of them, with per-file and group-level actions.
 *
 * Rows enter and leave with a short height-and-fade, so staging a file reads
 * as the row moving from Changes to Staged rather than two lists redrawing.
 * Only below `ROW_MOTION_LIMIT` files and never under reduced motion: a
 * 2,000-file checkout after a branch switch must not animate 2,000 heights.
 *
 * Above that limit the list is also virtualized: group headers and rows are
 * flattened into one windowed list, so a status refresh — which lands on every
 * agent write — renders the rows on screen, not two thousand context-menu
 * roots.
 */

import { Fragment, useMemo, useRef, useState, type ReactNode } from "react"
import { useVirtualizer } from "@tanstack/react-virtual"
import { useTranslations } from "next-intl"
import { AnimatePresence, motion, useReducedMotion, type Variants } from "motion/react"
import {
  CircleCheckIcon,
  EllipsisIcon,
  GitCommitHorizontalIcon,
  HistoryIcon,
  ListPlusIcon,
  MinusIcon,
  PlusIcon,
  Trash2Icon,
} from "lucide-react"
import { MOBILE_EASE, MOBILE_DURATION } from "@/lib/ui/motion"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import type {
  GitFileChange,
  GitStatus,
  GitStatusGroup,
} from "@cognia/plugin-contract/types/git/index"
import { useChangeLists } from "@/hooks/git/use-change-lists"
import type { UseGitActionsResult } from "@/hooks/git/use-git-actions"
import { useGitStore } from "@/stores/git/git-store"
import { groupChangesByList, type GitChangeList } from "@/lib/git/change-lists"
import { changePaths, collectPaths } from "@/lib/git/change-paths"
import { cn } from "@/lib/utils"
import { ChangeGroup, type GroupAction } from "./change-group"
import { ChangeItem } from "./change-item"
import { ChangeListDialog, type ChangeListDialogTarget } from "./change-list-dialog"
import { CommitBox } from "./commit-box"
import { useDiscardFlow } from "./use-discard-flow"

/** Above this many changed files, rows render without enter/exit motion, windowed. */
export const ROW_MOTION_LIMIT = 150

/** Row height estimates for the windowed list; real heights are measured. */
const ESTIMATED_ROW_HEIGHT = { compact: 24, touch: 44 } as const

/** One heading and its rows. A named list is a part of the unstaged changes. */
interface ChangeSection {
  id: GitStatusGroup | `list:${string}`
  group: GitStatusGroup
  list?: GitChangeList
  changes: GitFileChange[]
  expanded: boolean
}

type FlatEntry =
  | { kind: "section"; section: ChangeSection }
  | { kind: "row"; section: ChangeSection; change: GitFileChange }

/**
 * Height + fade. `overflow` is hidden only while the height moves and released
 * at rest, so a settled row's focus ring is never clipped.
 */
const ROW_VARIANTS: Variants = {
  hidden: {
    opacity: 0,
    height: 0,
    overflow: "hidden",
    transition: { duration: MOBILE_DURATION.fast, ease: MOBILE_EASE },
  },
  shown: {
    opacity: 1,
    height: "auto",
    transition: { duration: MOBILE_DURATION.fast, ease: MOBILE_EASE },
    transitionEnd: { overflow: "visible" },
  },
}

/** One group's rows, animated when `animate`, plain otherwise. */
function ChangeRows({
  animate,
  rows,
}: {
  animate: boolean
  rows: { key: string; node: ReactNode }[]
}) {
  if (!animate) {
    return (
      <>
        {rows.map((row) => (
          <Fragment key={row.key}>{row.node}</Fragment>
        ))}
      </>
    )
  }
  return (
    <AnimatePresence initial={false}>
      {rows.map((row) => (
        <motion.div
          key={row.key}
          variants={ROW_VARIANTS}
          initial="hidden"
          animate="shown"
          exit="hidden"
          data-testid="change-row-motion"
        >
          {row.node}
        </motion.div>
      ))}
    </AnimatePresence>
  )
}

interface ChangesViewProps {
  variant?: "panel" | "review"
  density?: "compact" | "touch"
  rootDir: string
  /**
   * What the list shows. A host that filters it passes the filtered status, and
   * every action here, "Discard All" included, covers what is listed and
   * nothing beyond it.
   */
  status: GitStatus
  actions: UseGitActionsResult
  committing: boolean
  selectedPath: string | null
  onSelectFile: (path: string, staged: boolean) => void
  onViewHistory?: (path: string) => void
  onViewBlame?: (path: string) => void
  onRestore?: (path: string, staged: boolean) => void
  /** Opens the repository's history; offered from the clean-tree state. */
  onOpenHistory?: () => void
  /** Start the commit box at one line, where the list has little height. */
  compactCommit?: boolean
}

/** A submodule's row stands for a commit, and what is done to files is not for it. */
const isFile = (change: GitFileChange) => change.submodule === undefined

export function ChangesView({
  variant = "panel",
  density = "compact",
  rootDir,
  status,
  actions,
  committing,
  selectedPath,
  onSelectFile,
  onViewHistory,
  onViewBlame,
  onRestore,
  onOpenHistory,
  compactCommit = false,
}: ChangesViewProps) {
  const t = useTranslations("sourceControl")
  const expandedGroups = useGitStore((s) => s.expandedGroups)
  const toggleGroup = useGitStore((s) => s.toggleGroup)
  const { requestDiscard, discardDialog } = useDiscardFlow({
    rootDir,
    branch: status.branch,
    actions,
  })
  const can = actions.can ?? (() => true)

  const copyPath = (path: string) => {
    void navigator.clipboard?.writeText(path)
  }

  const changeLists = useChangeLists(rootDir)
  const [listDialog, setListDialog] = useState<ChangeListDialogTarget | null>(null)
  const { lists } = changeLists
  const sections = useMemo<ChangeSection[]>(() => {
    const { listed, rest } = groupChangesByList(status.changes, lists)
    const plain = (group: GitStatusGroup, changes: GitFileChange[]): ChangeSection => ({
      id: group,
      group,
      changes,
      expanded: expandedGroups[group],
    })
    return [
      plain("merge", status.merge),
      plain("staged", status.staged),
      // An empty list stays, so that files can be put in it.
      ...listed.map(({ list, changes }): ChangeSection => ({
        id: `list:${list.id}`,
        group: "changes",
        list,
        changes,
        expanded: !list.collapsed,
      })),
      plain("changes", rest),
    ].filter((section) => section.list || section.changes.length > 0)
  }, [expandedGroups, lists, status.changes, status.merge, status.staged])

  const total = status.merge.length + status.staged.length + status.changes.length
  const hasChanges = total > 0
  const reduceMotion = useReducedMotion()
  const animateRows = !reduceMotion && total <= ROW_MOTION_LIMIT

  const groupActions = ({ group, list, changes }: ChangeSection): GroupAction[] => {
    if (group === "staged") {
      return [
        {
          key: "unstage-all",
          label: t("actions.unstageAll"),
          icon: <MinusIcon className="size-3.5" />,
          onClick: () => void actions.unstage(collectPaths(changes)),
          disabled: !can("git_unstage"),
        },
      ]
    }
    if (group === "changes") {
      return [
        list
          ? {
              key: "commit",
              label: t("lists.commit", { name: list.name }),
              icon: <GitCommitHorizontalIcon className="size-3.5" />,
              onClick: () => changeLists.setTarget(list.id),
              disabled: changes.length === 0 || !can("git_commit"),
            }
          : {
              key: "new-list",
              label: t("lists.new"),
              icon: <ListPlusIcon className="size-3.5" />,
              onClick: () => setListDialog({ kind: "create", paths: [] }),
            },
        {
          key: "stage-all",
          label: list ? t("lists.stage", { name: list.name }) : t("actions.stageAll"),
          icon: <PlusIcon className="size-3.5" />,
          onClick: () => void actions.stage(collectPaths(changes)),
          disabled: changes.length === 0 || !can("git_stage"),
        },
        {
          // Not the submodules: each is a repository of its own.
          key: "discard-all",
          label: list ? t("lists.discard", { name: list.name }) : t("actions.discardAll"),
          icon: <Trash2Icon className="size-3.5" />,
          destructive: true,
          onClick: () => requestDiscard({ paths: collectPaths(changes.filter(isFile)) }),
          disabled: !changes.some(isFile) || !can("git_discard"),
        },
      ]
    }
    return []
  }

  const renderItem = ({ group, list }: ChangeSection, c: GitFileChange) => {
    const shared = {
      change: c,
      selected: selectedPath === c.path,
      onSelect: () => onSelectFile(c.path, group === "staged"),
      onCopyPath: () => copyPath(c.path),
      onViewHistory: onViewHistory ? () => onViewHistory(c.path) : undefined,
      onViewBlame: onViewBlame && isFile(c) ? () => onViewBlame(c.path) : undefined,
      density,
    }
    if (group === "merge") return <ChangeItem {...shared} />
    if (group === "staged") {
      return (
        <ChangeItem
          {...shared}
          onUnstage={can("git_unstage") ? () => void actions.unstage(changePaths(c)) : undefined}
          onRestore={onRestore && isFile(c) ? () => onRestore(c.path, true) : undefined}
        />
      )
    }
    return (
      <ChangeItem
        {...shared}
        onStage={can("git_stage") ? () => void actions.stage(changePaths(c)) : undefined}
        onDiscard={
          can("git_discard") && isFile(c)
            ? () => requestDiscard({ fileName: c.path, paths: changePaths(c) })
            : undefined
        }
        onRestore={onRestore && isFile(c) ? () => onRestore(c.path, false) : undefined}
        onAddToGitignore={can("git_ignore_add") ? () => void actions.ignorePath(c.path) : undefined}
        listChoice={{
          lists,
          current: list?.id ?? null,
          onMove: (listId) => changeLists.move(changePaths(c), listId),
          onMoveToNew: () => setListDialog({ kind: "create", paths: changePaths(c) }),
        }}
      />
    )
  }

  const sectionHeader = (section: ChangeSection, children: ReactNode) => (
    <ChangeGroup
      group={section.id}
      label={section.list?.name}
      count={section.changes.length}
      expanded={section.expanded}
      onToggle={() =>
        section.list ? changeLists.toggle(section.list.id) : toggleGroup(section.group)
      }
      density={density}
      actions={groupActions(section)}
      menu={
        section.list ? (
          <ListMenu
            list={section.list}
            density={density}
            onRename={(listId) => setListDialog({ kind: "rename", listId })}
            onRemove={changeLists.remove}
          />
        ) : undefined
      }
    >
      {children}
    </ChangeGroup>
  )

  const windowed = total > ROW_MOTION_LIMIT

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="changes-view">
      {variant === "panel" && (
        <CommitBox
          rootDir={rootDir}
          status={status}
          committing={committing}
          actions={actions}
          openPullRequest={{}}
          compact={compactCommit}
        />
      )}
      {windowed ? (
        <WindowedChanges
          sections={sections}
          density={density}
          renderHeader={(section) => sectionHeader(section, null)}
          renderItem={renderItem}
        />
      ) : (
        // `!block`: Radix wraps the viewport's children in a `display:table`
        // div that grows to the longest path, so on a phone (and a 480px dock)
        // rows ran off the right edge with their Stage / Discard buttons.
        <ScrollArea
          className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:!block"
          data-testid="changes-scroll"
        >
          <div className="flex flex-col gap-1.5 px-2 pt-1 pb-4">
            {sections.map((section) => (
              <Fragment key={section.id}>
                {sectionHeader(
                  section,
                  section.changes.length > 0 ? (
                    <ChangeRows
                      animate={animateRows}
                      rows={section.changes.map((c) => ({
                        key: `${section.id}:${c.path}`,
                        node: renderItem(section, c),
                      }))}
                    />
                  ) : (
                    <p className="px-2 pb-1 text-[11px] text-muted-foreground">
                      {t("lists.empty")}
                    </p>
                  )
                )}
              </Fragment>
            ))}

            {/* A clean tree is a result, not an absence: say so, say what
                will appear here, and offer the one useful next step. */}
            {!hasChanges && (
              <Empty className="mt-6 gap-4 border-0 p-4" data-testid="no-changes">
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <CircleCheckIcon />
                  </EmptyMedia>
                  <EmptyTitle className="text-sm">{t("emptyState.noChanges")}</EmptyTitle>
                  <EmptyDescription className="text-xs">
                    {t("emptyState.noChangesDescription")}
                  </EmptyDescription>
                </EmptyHeader>
                {onOpenHistory && (
                  <EmptyContent>
                    <Button
                      variant="outline"
                      size="sm"
                      className="gap-1.5"
                      onClick={onOpenHistory}
                      data-testid="no-changes-history"
                    >
                      <HistoryIcon className="size-3.5" />
                      {t("emptyState.viewHistory")}
                    </Button>
                  </EmptyContent>
                )}
              </Empty>
            )}
          </div>
        </ScrollArea>
      )}

      {discardDialog}
      <ChangeListDialog
        target={listDialog}
        lists={changeLists}
        density={density}
        onClose={() => setListDialog(null)}
      />
    </div>
  )
}

/** What is rarely needed of a named list. */
function ListMenu({
  list,
  density,
  onRename,
  onRemove,
}: {
  list: GitChangeList
  density: "compact" | "touch"
  onRename: (listId: string) => void
  onRemove: (listId: string) => void
}) {
  const t = useTranslations("sourceControl.lists")
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className={cn("size-6", density === "touch" && "size-11")}
          aria-label={t("more", { name: list.name })}
          data-testid={`list-more-${list.id}`}
        >
          <EllipsisIcon className="size-3.5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-48">
        <DropdownMenuItem
          onSelect={(event) => {
            // See change-item: an overlay from a closing menu races its focus.
            event.preventDefault()
            onRename(list.id)
          }}
          data-testid={`list-rename-${list.id}`}
        >
          {t("rename.action")}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => onRemove(list.id)} data-testid={`list-remove-${list.id}`}>
          {t("remove")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * The windowed list: section headers and their rows (rows of a collapsed
 * section left out) flattened into one virtualizer. Rows are
 * measured, so a wrapped path or a touch-height row never overlaps its
 * neighbour.
 */
function WindowedChanges({
  sections,
  density,
  renderHeader,
  renderItem,
}: {
  sections: readonly ChangeSection[]
  density: "compact" | "touch"
  renderHeader: (section: ChangeSection) => ReactNode
  renderItem: (section: ChangeSection, change: GitFileChange) => ReactNode
}) {
  "use no memo"
  // TanStack Virtual's mutable instance is incompatible with compiler memoization.
  // Keep this windowed list uncompiled until the virtualizer supports the compiler.
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const entries = useMemo<FlatEntry[]>(() => {
    const out: FlatEntry[] = []
    for (const section of sections) {
      out.push({ kind: "section", section })
      if (!section.expanded) continue
      for (const change of section.changes) out.push({ kind: "row", section, change })
    }
    return out
  }, [sections])

  // eslint-disable-next-line react-hooks/incompatible-library -- This list explicitly opts out of compiler memoization above; keep the mutable virtualizer reactive.
  const virtualizer = useVirtualizer({
    count: entries.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) =>
      entries[index]?.kind === "section"
        ? density === "touch"
          ? 44
          : 28
        : ESTIMATED_ROW_HEIGHT[density],
    overscan: 12,
    getItemKey: (index) => {
      const entry = entries[index]
      if (!entry) return index
      return entry.kind === "section"
        ? `section:${entry.section.id}`
        : `${entry.section.id}:${entry.change.path}`
    },
  })

  return (
    <div
      ref={scrollRef}
      className="min-h-0 flex-1 overflow-y-auto px-2 pt-1 pb-4"
      data-testid="changes-windowed"
    >
      <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
        {virtualizer.getVirtualItems().map((item) => {
          const entry = entries[item.index]
          if (!entry) return null
          return (
            <div
              key={item.key}
              ref={virtualizer.measureElement}
              data-index={item.index}
              className="absolute left-0 w-full"
              style={{ transform: `translateY(${item.start}px)` }}
            >
              {entry.kind === "section"
                ? renderHeader(entry.section)
                : renderItem(entry.section, entry.change)}
            </div>
          )
        })}
      </div>
    </div>
  )
}
