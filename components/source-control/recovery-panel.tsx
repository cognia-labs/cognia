"use client"

/**
 * Ways back: what was kept before it was thrown away (discarded files, dropped
 * stashes, deleted branches, commits a hard reset left behind), and the places
 * HEAD has been according to Git itself.
 *
 * Nothing here rewrites a branch. Files and stashes go back where they were; a
 * commit comes back as a new branch the person names, next to everything that
 * is there now.
 */

import { useState, type ReactNode } from "react"
import { useFormatter, useTranslations } from "next-intl"
import {
  ArchiveIcon,
  ChevronRightIcon,
  GitBranchIcon,
  GitBranchPlusIcon,
  HistoryIcon,
  Trash2Icon,
  Undo2Icon,
} from "lucide-react"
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
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet"
import { Spinner } from "@/components/ui/spinner"
import { useGitRead } from "@/hooks/git/use-git-read"
import type { UseGitActionsResult } from "@/hooks/git/use-git-actions"
import { useTimeAgo } from "@/hooks/ui/use-time-ago"
import { gitRecoveryList, gitReflog } from "@/lib/git/commands"
import { repoFolderName } from "@/lib/git/repo-label"
import { HOVER_REVEAL_CONTROL_CLASS } from "@/lib/ui/hover-reveal"
import { cn } from "@/lib/utils"
import type {
  GitRecoveryEntry,
  GitRecoveryKind,
  GitReflogEntry,
} from "@cognia/plugin-contract/types/git/index"
import { ReadError } from "./read-error"

const REFLOG_PAGE = 50

const KIND_ICON = {
  discard: Undo2Icon,
  reset: HistoryIcon,
  branchDelete: GitBranchIcon,
  stashDrop: ArchiveIcon,
} as const satisfies Record<GitRecoveryKind, unknown>

type RecoveryActions = Pick<
  UseGitActionsResult,
  "restoreDiscarded" | "dropRecovery" | "createBranch"
> &
  Partial<Pick<UseGitActionsResult, "can">>

/** "Create a branch here" for a commit; `quiet` shows it with its row's hover. */
type BranchAtSlot = (oid: string, suggestion: string, quiet?: boolean) => ReactNode

interface RecoveryPanelProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  rootDir: string
  actions: RecoveryActions
  /** Show a commit in the host's detail view, which is behind this sheet. */
  onPickCommit?: (sha: string) => void
  density?: "compact" | "touch"
}

export function RecoveryPanel({
  open,
  onOpenChange,
  rootDir,
  actions,
  onPickCommit,
  density = "compact",
}: RecoveryPanelProps) {
  const t = useTranslations("sourceControl")
  const can = actions.can ?? (() => true)
  const ago = useTimeAgo()
  const [limit, setLimit] = useState(REFLOG_PAGE)
  const [forgetting, setForgetting] = useState<GitRecoveryEntry | null>(null)

  const kept = useGitRead(`${rootDir}\u0000recovery`, () => gitRecoveryList(rootDir), {
    enabled: open,
  })
  const reflog = useGitRead(`${rootDir}\u0000reflog`, () => gitReflog(rootDir, limit), {
    enabled: open,
    revision: limit,
  })
  const entries = kept.data ?? []
  const places = reflog.data ?? []

  const branchAt: BranchAtSlot = (oid, suggestion, quiet = false) => (
    <BranchAt
      quiet={quiet}
      oid={oid}
      suggestion={suggestion}
      actions={actions}
      disabled={!can("git_create_branch")}
      density={density}
    />
  )

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="w-full sm:max-w-md" data-testid="recovery-panel">
        <SheetHeader>
          <SheetTitle>{t("recovery.title")}</SheetTitle>
          <SheetDescription>{t("recovery.description")}</SheetDescription>
        </SheetHeader>

        <ScrollArea className="min-h-0 flex-1 border-t">
          <Section title={t("recovery.kept")}>
            {entries.map((entry) => (
              <KeptEntry
                key={entry.id}
                entry={entry}
                rootDir={rootDir}
                canRestore={can("git_recovery_restore")}
                canForget={can("git_recovery_drop")}
                onRestore={async (paths) => {
                  const failure = await actions.restoreDiscarded(entry.id, paths)
                  if (!failure) kept.retry()
                }}
                onForget={() => setForgetting(entry)}
                branchAt={branchAt}
                ago={ago}
                density={density}
              />
            ))}
            <ListState
              read={kept}
              empty={entries.length === 0}
              emptyText={t("recovery.nothingKept")}
              testId="recovery-kept"
            />
          </Section>

          <Section title={t("recovery.places")}>
            {places.map((place, index) => (
              <Place
                key={`${index}-${place.oid}`}
                place={place}
                ago={ago}
                onPickCommit={onPickCommit}
                branchAt={branchAt}
              />
            ))}
            <ListState
              read={reflog}
              empty={places.length === 0}
              emptyText={t("recovery.noPlaces")}
              testId="recovery-reflog"
            />
            {places.length >= limit ? (
              <li className="p-2">
                <Button
                  variant="ghost"
                  size="sm"
                  className={cn("w-full", density === "touch" && "h-11")}
                  onClick={() => setLimit((current) => current + REFLOG_PAGE)}
                  data-testid="recovery-more"
                >
                  {t("timeline.loadMore")}
                </Button>
              </li>
            ) : null}
          </Section>
        </ScrollArea>

        <AlertDialog
          open={forgetting !== null}
          onOpenChange={(next) => !next && setForgetting(null)}
        >
          <AlertDialogContent data-testid="recovery-forget-confirm">
            <AlertDialogHeader>
              <AlertDialogTitle>{t("recovery.forgetTitle")}</AlertDialogTitle>
              <AlertDialogDescription>{t("recovery.forgetDescription")}</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{t("actions.cancel")}</AlertDialogCancel>
              <AlertDialogAction
                className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                onClick={() => {
                  const entry = forgetting
                  setForgetting(null)
                  if (!entry) return
                  void actions.dropRecovery(entry.id).then((failure) => {
                    if (!failure) kept.retry()
                  })
                }}
                data-testid="recovery-forget-action"
              >
                {t("recovery.forget")}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </SheetContent>
    </Sheet>
  )
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="p-2">
      <h3 className="px-2 py-1 text-xs font-medium text-muted-foreground">{title}</h3>
      <ul className="flex flex-col">{children}</ul>
    </section>
  )
}

function ListState({
  read,
  empty,
  emptyText,
  testId,
}: {
  read: { error: string | null; loading: boolean; retry: () => void }
  empty: boolean
  emptyText: string
  testId: string
}) {
  const t = useTranslations("sourceControl")
  if (read.error) {
    return (
      <li>
        <ReadError message={read.error} onRetry={read.retry} testId={`${testId}-error`} />
      </li>
    )
  }
  if (!empty) return null
  return (
    <li
      role={read.loading ? "status" : undefined}
      className="flex items-center gap-2 px-2 py-2 text-sm text-muted-foreground"
      data-testid={`${testId}-empty`}
    >
      {read.loading ? <Spinner className="size-3.5" /> : null}
      {read.loading ? t("read.loading") : emptyText}
    </li>
  )
}

function KeptEntry({
  entry,
  rootDir,
  canRestore,
  canForget,
  onRestore,
  onForget,
  branchAt,
  ago,
  density,
}: {
  entry: GitRecoveryEntry
  rootDir: string
  canRestore: boolean
  canForget: boolean
  onRestore: (paths?: string[]) => Promise<void>
  onForget: () => void
  branchAt: BranchAtSlot
  ago: (at: number) => string
  density: "compact" | "touch"
}) {
  const t = useTranslations("sourceControl")
  const format = useFormatter()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const Icon = KIND_ICON[entry.kind]
  const touch = density === "touch"
  const branch = entry.branch ?? t("branches.detached")
  const isFiles = entry.kind === "discard"
  const title = isFiles
    ? t("recovery.kind.discard", { count: entry.files.length })
    : t(`recovery.kind.${entry.kind}`, { branch })
  const elsewhere = entry.rootDir !== rootDir ? repoFolderName(entry.rootDir) : null
  const restore = (paths?: string[]) => {
    setBusy(true)
    void onRestore(paths).finally(() => setBusy(false))
  }

  return (
    <li
      className="rounded-lg px-2 py-1.5 text-[13px] hover:bg-accent/50"
      data-testid={`recovery-entry-${entry.id}`}
      data-kind={entry.kind}
    >
      <div className="flex flex-wrap items-start gap-x-1">
        <Icon className="mt-0.5 mr-1 size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <div className="min-w-0 flex-1 basis-40">
          <p className="break-words">{title}</p>
          {entry.subject ? (
            <p className="truncate text-xs text-muted-foreground" title={entry.subject}>
              {entry.subject}
            </p>
          ) : null}
          <p className="text-[11px] text-muted-foreground">
            {[
              elsewhere,
              entry.oid?.slice(0, 7),
              ago(entry.createdAtMs),
              t("recovery.until", {
                date: format.dateTime(entry.expiresAtMs, { month: "short", day: "numeric" }),
              }),
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
        </div>
        {isFiles || entry.kind === "stashDrop" ? (
          <Button
            size="sm"
            variant="ghost"
            className={cn("text-xs", touch ? "h-11" : "h-6")}
            disabled={!canRestore || busy}
            onClick={() => restore()}
            data-testid={`recovery-restore-${entry.id}`}
          >
            {t("recovery.putBack")}
          </Button>
        ) : entry.oid ? (
          branchAt(
            entry.oid,
            entry.kind === "branchDelete" && entry.branch
              ? entry.branch
              : `recovered-${entry.oid.slice(0, 7)}`
          )
        ) : null}
        <Button
          size="icon"
          variant="ghost"
          className={cn(
            "text-muted-foreground hover:text-destructive",
            touch ? "size-11" : "size-6"
          )}
          aria-label={t("recovery.forget")}
          title={t("recovery.forget")}
          disabled={!canForget || busy}
          onClick={onForget}
          data-testid={`recovery-forget-${entry.id}`}
        >
          <Trash2Icon className="size-3.5" />
        </Button>
      </div>
      {isFiles ? (
        <>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className={cn("gap-1 px-1 text-xs text-muted-foreground", touch && "min-h-11")}
            aria-expanded={open}
            onClick={() => setOpen((was) => !was)}
            data-testid={`recovery-files-${entry.id}`}
          >
            <ChevronRightIcon
              className={cn("size-3 transition-transform", open && "rotate-90")}
              aria-hidden
            />
            {t("recovery.showFiles")}
          </Button>
          {open ? (
            <ul className="pl-4">
              {entry.files.map((file) => (
                <li key={file.path} className="flex items-center gap-2 text-xs">
                  <span className="min-w-0 flex-1 truncate font-mono" title={file.path}>
                    {file.path}
                  </span>
                  <Button
                    size="xs"
                    variant="ghost"
                    className={cn(touch && "min-h-11 px-3")}
                    disabled={!canRestore || busy}
                    aria-label={t("recovery.putBackFile", { path: file.path })}
                    onClick={() => restore([file.path])}
                    data-testid={`recovery-restore-file-${file.path}`}
                  >
                    {t("recovery.putBack")}
                  </Button>
                </li>
              ))}
            </ul>
          ) : null}
        </>
      ) : null}
    </li>
  )
}

function Place({
  place,
  ago,
  onPickCommit,
  branchAt,
}: {
  place: GitReflogEntry
  ago: (at: number) => string
  onPickCommit?: (sha: string) => void
  branchAt: BranchAtSlot
}) {
  const t = useTranslations("sourceControl")
  const short = place.oid.slice(0, 7)
  const text = (
    <>
      <span className="line-clamp-1 text-[13px]">{place.subject ?? t("recovery.commitGone")}</span>
      <span className="line-clamp-1 text-[11px] text-muted-foreground">
        {[short, place.action, ago(place.atMs)].filter(Boolean).join(" · ")}
      </span>
    </>
  )
  return (
    <li
      className="group flex flex-wrap items-center gap-x-1 rounded-lg px-2 py-1 hover:bg-accent/50"
      data-testid="recovery-place"
    >
      {onPickCommit && place.subject !== null ? (
        <Button
          type="button"
          variant="ghost"
          className="h-auto min-w-0 flex-1 basis-40 flex-col items-start gap-0 rounded px-0 py-0.5 text-left font-normal hover:bg-transparent dark:hover:bg-transparent"
          aria-label={t("recovery.showCommit", { commit: short })}
          onClick={() => onPickCommit(place.oid)}
          data-testid={`recovery-show-${short}`}
        >
          {text}
        </Button>
      ) : (
        <div className="flex min-w-0 flex-1 flex-col py-0.5">{text}</div>
      )}
      {place.subject !== null ? branchAt(place.oid, `recovered-${short}`, true) : null}
    </li>
  )
}

/** "Create a branch here", opening to a name to confirm. */
function BranchAt({
  oid,
  suggestion,
  actions,
  disabled,
  density,
  quiet,
}: {
  oid: string
  suggestion: string
  actions: RecoveryActions
  disabled: boolean
  density: "compact" | "touch"
  quiet: boolean
}) {
  const t = useTranslations("sourceControl")
  const [name, setName] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const touch = density === "touch"
  const short = oid.slice(0, 7)

  if (name === null) {
    return (
      <Button
        type="button"
        variant="ghost"
        size="xs"
        className={cn(
          "gap-1 px-1.5 text-xs text-muted-foreground",
          touch && "min-h-11",
          quiet && HOVER_REVEAL_CONTROL_CLASS
        )}
        disabled={disabled}
        onClick={() => setName(suggestion)}
        data-testid={`recovery-branch-${short}`}
      >
        <GitBranchPlusIcon className="size-3" aria-hidden />
        {t("recovery.branchHere")}
      </Button>
    )
  }
  const create = async () => {
    const wanted = name.trim()
    if (!wanted || busy) return
    setBusy(true)
    const failure = await actions.createBranch(wanted, false, oid)
    setBusy(false)
    if (!failure) setName(null)
  }
  return (
    <form
      // On a line of its own, under the row it opened from.
      className="order-last flex basis-full items-center gap-1 py-1"
      onSubmit={(event) => {
        event.preventDefault()
        void create()
      }}
    >
      <Input
        value={name}
        onChange={(event) => setName(event.target.value)}
        aria-label={t("branches.newName")}
        className={cn("text-xs", touch ? "h-11" : "h-7")}
        data-testid={`recovery-branch-name-${short}`}
      />
      <Button
        type="submit"
        size="sm"
        className={cn("text-xs", touch ? "h-11" : "h-7")}
        disabled={!name.trim() || busy}
        data-testid={`recovery-branch-create-${short}`}
      >
        {t("branches.create")}
      </Button>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className={cn("text-xs", touch ? "h-11" : "h-7")}
        onClick={() => setName(null)}
      >
        {t("actions.cancel")}
      </Button>
    </form>
  )
}
