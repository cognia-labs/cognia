"use client"

/**
 * Stash management Sheet: push (message + options) and a list of existing
 * stashes, each of which opens to its files and can be popped, applied,
 * dropped or taken back in part.
 *
 * Every action names the stash commit. An entry's number moves as soon as
 * anything else pushes a stash.
 */

import { useState } from "react"
import { useTranslations } from "next-intl"
import { ArchiveIcon, ChevronRightIcon, Trash2Icon } from "lucide-react"
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet"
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
import { Checkbox } from "@/components/ui/checkbox"
import { Label } from "@/components/ui/label"
import { ScrollArea } from "@/components/ui/scroll-area"
import type { GitStashEntry } from "@cognia/plugin-contract/types/git/index"
import type { UseGitActionsResult } from "@/hooks/git/use-git-actions"
import { cn } from "@/lib/utils"
import { StashPreview } from "./stash-preview"

interface StashPanelProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  rootDir: string
  stashes: GitStashEntry[]
  actions: StashActions
}

type StashActions = Pick<
  UseGitActionsResult,
  "stashPush" | "stashPop" | "stashApply" | "stashDrop" | "restore"
> &
  Partial<Pick<UseGitActionsResult, "can">>

export function StashPanel({ open, onOpenChange, rootDir, stashes, actions }: StashPanelProps) {
  const t = useTranslations("sourceControl")
  const [message, setMessage] = useState("")
  const [includeUntracked, setIncludeUntracked] = useState(false)
  const [keepIndex, setKeepIndex] = useState(false)
  const [dropping, setDropping] = useState<GitStashEntry | null>(null)
  const can = actions.can ?? (() => true)

  const doPush = async () => {
    const failure = await actions.stashPush({
      message: message.trim() || undefined,
      includeUntracked,
      keepIndex,
    })
    if (failure) return
    setMessage("")
  }

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="w-full sm:max-w-md" data-testid="stash-panel">
        <SheetHeader>
          <SheetTitle>{t("stash.title")}</SheetTitle>
          <SheetDescription>{t("stash.description")}</SheetDescription>
        </SheetHeader>

        <div className="flex flex-col gap-2 p-4">
          <Input
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            placeholder={t("stash.pushMessage")}
            data-testid="stash-message"
          />
          <label className="flex items-center gap-2 text-sm">
            <Checkbox
              checked={includeUntracked}
              onCheckedChange={(v) => setIncludeUntracked(Boolean(v))}
              data-testid="stash-untracked"
            />
            {t("stash.includeUntracked")}
          </label>
          <label className="flex items-center gap-2 text-sm">
            <Checkbox
              checked={keepIndex}
              onCheckedChange={(v) => setKeepIndex(Boolean(v))}
              data-testid="stash-keep-index"
            />
            <Label className="cursor-pointer">{t("stash.keepIndex")}</Label>
          </label>
          <Button
            onClick={() => void doPush()}
            disabled={!can("git_stash_push")}
            className="gap-1.5"
            data-testid="stash-push"
          >
            <ArchiveIcon className="size-3.5" />
            {t("stash.push")}
          </Button>
        </div>

        <ScrollArea className="min-h-0 flex-1 border-t">
          <ul className="flex flex-col p-2">
            {stashes.map((entry) => (
              <StashRow
                key={entry.oid ?? entry.index}
                rootDir={rootDir}
                entry={entry}
                actions={actions}
                onDrop={() => setDropping(entry)}
              />
            ))}
            {stashes.length === 0 && (
              <li className="px-2 py-3 text-sm text-muted-foreground">{t("stash.empty")}</li>
            )}
          </ul>
        </ScrollArea>

        <AlertDialog open={dropping !== null} onOpenChange={(next) => !next && setDropping(null)}>
          <AlertDialogContent data-testid="stash-drop-confirm">
            <AlertDialogHeader>
              <AlertDialogTitle>{t("stash.dropTitle")}</AlertDialogTitle>
              <AlertDialogDescription>{t("stash.dropDescription")}</AlertDialogDescription>
              {dropping ? <p className="text-sm break-words">{dropping.message}</p> : null}
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{t("actions.cancel")}</AlertDialogCancel>
              <AlertDialogAction
                className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                onClick={() => {
                  if (dropping) void actions.stashDrop(dropping.index, dropping.oid)
                  setDropping(null)
                }}
                data-testid="stash-drop-confirm-action"
              >
                {t("stash.drop")}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </SheetContent>
    </Sheet>
  )
}

function StashRow({
  rootDir,
  entry,
  actions,
  onDrop,
}: {
  rootDir: string
  entry: GitStashEntry
  actions: StashActions
  onDrop: () => void
}) {
  const t = useTranslations("sourceControl")
  const [open, setOpen] = useState(false)
  const can = actions.can ?? (() => true)
  const { oid, index } = entry
  return (
    <li data-testid={`stash-entry-${index}`}>
      <div className="flex items-center gap-1 rounded py-1 pr-1 text-sm hover:bg-accent">
        <Button
          type="button"
          variant="ghost"
          className="h-auto min-w-0 flex-1 justify-start gap-1 px-1 py-0.5 text-left text-sm font-normal"
          title={entry.message}
          aria-expanded={open}
          disabled={!oid || !can("git_commit_files")}
          onClick={() => setOpen((was) => !was)}
          data-testid={`stash-open-${index}`}
        >
          <ChevronRightIcon
            className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")}
          />
          <span className="min-w-0 flex-1 truncate">{entry.message}</span>
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="h-6 text-xs"
          onClick={() => void actions.stashPop(index, oid)}
          data-testid={`stash-pop-${index}`}
          disabled={!can("git_stash_pop")}
        >
          {t("stash.pop")}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="h-6 text-xs"
          onClick={() => void actions.stashApply(index, oid)}
          data-testid={`stash-apply-${index}`}
          disabled={!can("git_stash_apply")}
        >
          {t("stash.apply")}
        </Button>
        <Button
          size="icon"
          variant="ghost"
          className="size-6 text-destructive"
          aria-label={t("stash.drop")}
          title={t("stash.drop")}
          onClick={onDrop}
          data-testid={`stash-drop-${index}`}
          disabled={!can("git_stash_drop")}
        >
          <Trash2Icon className="size-3" />
        </Button>
      </div>
      {open && oid ? (
        <StashPreview rootDir={rootDir} entry={{ ...entry, oid }} actions={actions} />
      ) : null}
    </li>
  )
}
