"use client"

/**
 * RestoreDialog — put one file back to what it is in a chosen source (HEAD, a
 * branch, a tag, or any commit-ish). This is what makes Restore distinct from
 * Discard, which only goes back to the index.
 *
 * A changed file has two copies, the one on disk and the staged one. The dialog
 * says which it replaces, starting with the one whose row it was opened from,
 * and leaves the other alone.
 */

import { useCallback, useState } from "react"
import { useTranslations } from "next-intl"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { gitRefs } from "@/lib/git/commands"
import { useGitRead } from "@/hooks/git/use-git-read"
import type { UseGitActionsResult } from "@/hooks/git/use-git-actions"
import { ReadError } from "./read-error"

const LAYERS = ["worktree", "index", "both"] as const
type RestoreLayer = (typeof LAYERS)[number]

export interface RestoreTarget {
  path: string
  /** Opened from the staged group. */
  staged: boolean
}

interface RestoreDialogProps {
  rootDir: string
  /** File to restore; `null` keeps the dialog closed. */
  target: RestoreTarget | null
  onOpenChange: (open: boolean) => void
  actions: Pick<UseGitActionsResult, "restore"> & Partial<Pick<UseGitActionsResult, "can">>
}

export function RestoreDialog({ rootDir, target, onOpenChange, actions }: RestoreDialogProps) {
  const t = useTranslations("sourceControl")
  const [source, setSource] = useState("HEAD")
  const [layer, setLayer] = useState<RestoreLayer>("worktree")
  const can = actions.can ?? (() => true)
  const path = target?.path ?? null

  // Start over when a file opens, and capture the repo root this confirmation
  // belongs to so switching repos closes/blocks the dialog.
  const [prevTarget, setPrevTarget] = useState<RestoreTarget | null>(null)
  const [boundRootDir, setBoundRootDir] = useState(rootDir)
  if (prevTarget !== target) {
    setPrevTarget(target)
    if (target) {
      setBoundRootDir(rootDir)
      setSource("HEAD")
      setLayer(target.staged ? "index" : "worktree")
    }
  }
  const rootChanged = path !== null && boundRootDir !== rootDir

  // Suggestions for the source field. The field takes any commit-ish, so a
  // failed read costs the suggestions, not the restore, and says so.
  const refsRead = useGitRead(`${rootDir}\u0000refs`, () => gitRefs(rootDir), {
    enabled: path !== null && !rootChanged,
  })
  const refs = refsRead.data ?? []

  const doRestore = useCallback(async () => {
    if (!path || rootChanged) {
      onOpenChange(false)
      return
    }
    const failure = await actions.restore(
      [path],
      {
        staged: layer !== "worktree",
        worktree: layer !== "index",
        source: source.trim() || "HEAD",
      },
      boundRootDir
    )
    if (failure) return
    onOpenChange(false)
  }, [path, rootChanged, layer, source, actions, boundRootDir, onOpenChange])

  return (
    <Dialog open={path !== null && !rootChanged} onOpenChange={onOpenChange}>
      <DialogContent data-testid="restore-dialog">
        <DialogHeader>
          <DialogTitle>{t("restore.title")}</DialogTitle>
          <DialogDescription className="truncate">
            {t("restore.description", { path: path ?? "" })}
          </DialogDescription>
          <p
            className="truncate font-mono text-xs text-muted-foreground"
            data-testid="restore-target-root"
          >
            {boundRootDir}
          </p>
        </DialogHeader>
        <RadioGroup
          value={layer}
          onValueChange={(value) => setLayer(value as RestoreLayer)}
          aria-label={t("restore.layer")}
          className="gap-3"
        >
          {LAYERS.map((option) => (
            <div key={option} className="flex items-start gap-2">
              <RadioGroupItem
                value={option}
                id={`restore-layer-${option}`}
                data-testid={`restore-layer-${option}`}
              />
              <Label
                htmlFor={`restore-layer-${option}`}
                className="flex flex-col items-start gap-0.5"
              >
                <span className="font-medium">{t(`restore.${option}`)}</span>
                <span className="text-xs font-normal text-muted-foreground">
                  {t(`restore.${option}Hint`)}
                </span>
              </Label>
            </div>
          ))}
        </RadioGroup>
        <div className="space-y-1.5">
          <Label htmlFor="restore-source">{t("restore.source")}</Label>
          <Input
            id="restore-source"
            list="restore-source-refs"
            value={source}
            onChange={(e) => setSource(e.target.value)}
            placeholder={t("restore.sourcePlaceholder")}
            data-testid="restore-source-input"
          />
          <datalist id="restore-source-refs">
            <option value="HEAD" />
            {refs.map((r) => (
              <option key={r.fullName ?? `${r.kind}:${r.name}`} value={r.name} />
            ))}
          </datalist>
          {refsRead.error ? (
            <ReadError
              message={refsRead.error}
              onRetry={refsRead.retry}
              className="px-0"
              testId="restore-refs-error"
            />
          ) : null}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {t("restore.cancel")}
          </Button>
          <Button
            onClick={() => void doRestore()}
            disabled={!can("git_restore")}
            data-testid="restore-confirm"
          >
            {t("restore.confirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
