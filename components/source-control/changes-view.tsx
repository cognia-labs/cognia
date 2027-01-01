"use client"

/**
 * The left pane: commit box on top, then the Merge / Staged / Changes groups
 * with per-file and group-level actions.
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

import { Fragment, useMemo, useRef, type ReactNode } from "react"
import { useVirtualizer } from "@tanstack/react-virtual"
import { useTranslations } from "next-intl"
import { AnimatePresence, motion, useReducedMotion, type Variants } from "motion/react"
import { CircleCheckIcon, HistoryIcon, MinusIcon, PlusIcon, Trash2Icon } from "lucide-react"
import { MOBILE_EASE, MOBILE_DURATION } from "@/lib/ui/motion"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Button } from "@/components/ui/button"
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
import type { UseGitActionsResult } from "@/hooks/git/use-git-actions"
import { useGitStore } from "@/stores/git/git-store"
import { changePaths, collectPaths } from "@/lib/git/change-paths"
import { ChangeGroup, type GroupAction } from "./change-group"
import { ChangeItem } from "./change-item"
import { CommitBox } from "./commit-box"
import { useDiscardFlow } from "./use-discard-flow"

/** Above this many changed files, rows render without enter/exit motion, windowed. */
export const ROW_MOTION_LIMIT = 150

/** Row height estimates for the windowed list; real heights are measured. */
const ESTIMATED_ROW_HEIGHT = { compact: 24, touch: 44 } as const

type FlatEntry =
  | { kind: "group"; group: GitStatusGroup; count: number }
  | { kind: "row"; group: GitStatusGroup; change: GitFileChange }

const GROUP_ORDER: readonly GitStatusGroup[] = ["merge", "staged", "changes"]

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

  const isExpanded = (g: GitStatusGroup) => expandedGroups[g]
  const total = status.merge.length + status.staged.length + status.changes.length
  const hasChanges = total > 0
  const reduceMotion = useReducedMotion()
  const animateRows = !reduceMotion && total <= ROW_MOTION_LIMIT

  const groupActions = (group: GitStatusGroup): GroupAction[] => {
    if (group === "staged") {
      return [
        {
          key: "unstage-all",
          label: t("actions.unstageAll"),
          icon: <MinusIcon className="size-3.5" />,
          onClick: () => void actions.unstage(collectPaths(status.staged)),
          disabled: !can("git_unstage"),
        },
      ]
    }
    if (group === "changes") {
      return [
        {
          key: "stage-all",
          label: t("actions.stageAll"),
          icon: <PlusIcon className="size-3.5" />,
          onClick: () => void actions.stage(collectPaths(status.changes)),
          disabled: !can("git_stage"),
        },
        {
          key: "discard-all",
          label: t("actions.discardAll"),
          icon: <Trash2Icon className="size-3.5" />,
          destructive: true,
          onClick: () => requestDiscard({ paths: collectPaths(status.changes) }),
          disabled: !can("git_discard"),
        },
      ]
    }
    return []
  }

  const renderItem = (group: GitStatusGroup, c: GitFileChange) => {
    const shared = {
      change: c,
      selected: selectedPath === c.path,
      onSelect: () => onSelectFile(c.path, group === "staged"),
      onCopyPath: () => copyPath(c.path),
      onViewHistory: onViewHistory ? () => onViewHistory(c.path) : undefined,
      onViewBlame: onViewBlame ? () => onViewBlame(c.path) : undefined,
      density,
    }
    if (group === "merge") return <ChangeItem {...shared} />
    if (group === "staged") {
      return (
        <ChangeItem
          {...shared}
          onUnstage={can("git_unstage") ? () => void actions.unstage(changePaths(c)) : undefined}
          onRestore={onRestore ? () => onRestore(c.path, true) : undefined}
        />
      )
    }
    return (
      <ChangeItem
        {...shared}
        onStage={can("git_stage") ? () => void actions.stage(changePaths(c)) : undefined}
        onDiscard={
          can("git_discard")
            ? () => requestDiscard({ fileName: c.path, paths: changePaths(c) })
            : undefined
        }
        onRestore={onRestore ? () => onRestore(c.path, false) : undefined}
        onAddToGitignore={can("git_ignore_add") ? () => void actions.ignorePath(c.path) : undefined}
      />
    )
  }

  const groupHeader = (group: GitStatusGroup, children: ReactNode) => (
    <ChangeGroup
      group={group}
      count={status[group].length}
      expanded={isExpanded(group)}
      onToggle={() => toggleGroup(group)}
      density={density}
      actions={groupActions(group)}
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
          status={status}
          expandedGroups={expandedGroups}
          density={density}
          renderHeader={(group) => groupHeader(group, null)}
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
            {GROUP_ORDER.map((group) =>
              status[group].length > 0 ? (
                <Fragment key={group}>
                  {groupHeader(
                    group,
                    <ChangeRows
                      animate={animateRows}
                      rows={status[group].map((c) => ({
                        key: `${group}:${c.path}`,
                        node: renderItem(group, c),
                      }))}
                    />
                  )}
                </Fragment>
              ) : null
            )}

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
    </div>
  )
}

/**
 * The windowed list: Merge / Staged / Changes headers and their rows (rows of
 * a collapsed group left out) flattened into one virtualizer. Rows are
 * measured, so a wrapped path or a touch-height row never overlaps its
 * neighbour.
 */
function WindowedChanges({
  status,
  expandedGroups,
  density,
  renderHeader,
  renderItem,
}: {
  status: GitStatus
  expandedGroups: Record<GitStatusGroup, boolean>
  density: "compact" | "touch"
  renderHeader: (group: GitStatusGroup) => ReactNode
  renderItem: (group: GitStatusGroup, change: GitFileChange) => ReactNode
}) {
  "use no memo"
  // TanStack Virtual's mutable instance is incompatible with compiler memoization.
  // Keep this windowed list uncompiled until the virtualizer supports the compiler.
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const entries = useMemo<FlatEntry[]>(() => {
    const out: FlatEntry[] = []
    for (const group of GROUP_ORDER) {
      const changes = status[group]
      if (changes.length === 0) continue
      out.push({ kind: "group", group, count: changes.length })
      if (!expandedGroups[group]) continue
      for (const change of changes) out.push({ kind: "row", group, change })
    }
    return out
  }, [status, expandedGroups])

  // eslint-disable-next-line react-hooks/incompatible-library -- This list explicitly opts out of compiler memoization above; keep the mutable virtualizer reactive.
  const virtualizer = useVirtualizer({
    count: entries.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) =>
      entries[index]?.kind === "group"
        ? density === "touch"
          ? 44
          : 28
        : ESTIMATED_ROW_HEIGHT[density],
    overscan: 12,
    getItemKey: (index) => {
      const entry = entries[index]
      if (!entry) return index
      return entry.kind === "group" ? `group:${entry.group}` : `${entry.group}:${entry.change.path}`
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
              {entry.kind === "group"
                ? renderHeader(entry.group)
                : renderItem(entry.group, entry.change)}
            </div>
          )
        })}
      </div>
    </div>
  )
}
