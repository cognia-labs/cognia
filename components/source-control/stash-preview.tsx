"use client"

/**
 * What one stash entry holds, and taking only some of it back.
 *
 * A stash is a commit: its tracked files are the commit's own changes, and the
 * untracked files it took along are a second commit. Both are read by their
 * ids, so the entry looked at is the entry restored whatever its place in the
 * list is by then.
 */

import { useCallback, useMemo, useState, type ReactNode } from "react"
import { useTranslations } from "next-intl"
import { LineDiffView } from "@/components/diff/line-diff-view"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Spinner } from "@/components/ui/spinner"
import { useGitRead } from "@/hooks/git/use-git-read"
import type { UseGitActionsResult } from "@/hooks/git/use-git-actions"
import { collectPaths } from "@/lib/git/change-paths"
import { gitCommitFiles, gitDiffCommit } from "@/lib/git/commands"
import { gitHunksToDiffRows } from "@/lib/git/diff-presentation"
import { cn } from "@/lib/utils"
import { useGitStore } from "@/stores/git/git-store"
import type { GitFileChange, GitHunk, GitStashEntry } from "@cognia/plugin-contract/types/git/index"
import { isWholeHunk } from "@/lib/git/hunk-review"
import { canPickLines, LineStageDialog } from "./line-stage-dialog"
import { ReadError } from "./read-error"
import { splitPath, statusDecoration } from "./status-decoration"

interface StashedFile {
  /** The commit it is read and restored from. */
  oid: string
  change: GitFileChange
}

type StashActions = Pick<UseGitActionsResult, "restore"> & Partial<Pick<UseGitActionsResult, "can">>

export function StashPreview({
  rootDir,
  entry,
  actions,
}: {
  rootDir: string
  entry: GitStashEntry & { oid: string }
  actions: StashActions
}) {
  const t = useTranslations("sourceControl")
  const status = useGitStore((s) => s.status)
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set())
  const [shown, setShown] = useState<StashedFile | null>(null)
  const [restoring, setRestoring] = useState(false)

  const read = useGitRead(`${rootDir}\u0000stash\u0000${entry.oid}`, async () => {
    const tracked = await gitCommitFiles(rootDir, entry.oid)
    const untracked = entry.untrackedOid ? await gitCommitFiles(rootDir, entry.untrackedOid) : []
    return [
      ...tracked.map((change): StashedFile => ({ oid: entry.oid, change })),
      ...untracked.map((change): StashedFile => ({
        oid: entry.untrackedOid!,
        change: { ...change, status: "untracked" },
      })),
    ]
  })
  const files = read.data ?? []
  const pickedFiles = files.filter((file) => picked.has(file.change.path))

  const dirty = new Set(
    collectPaths([...(status?.staged ?? []), ...(status?.changes ?? []), ...(status?.merge ?? [])])
  )
  const replaced = pickedFiles.filter((file) => dirty.has(file.change.path)).length

  const restore = async () => {
    setRestoring(true)
    try {
      for (const oid of new Set(pickedFiles.map((file) => file.oid))) {
        const failure = await actions.restore(
          pickedFiles.filter((file) => file.oid === oid).map((file) => file.change.path),
          { source: oid, worktree: true },
          rootDir
        )
        if (failure) return
      }
      setPicked(new Set())
    } finally {
      setRestoring(false)
    }
  }

  if (read.error) {
    return <ReadError message={read.error} onRetry={read.retry} testId="stash-files-error" />
  }
  if (read.loading) {
    return (
      <p
        role="status"
        className="flex items-center gap-2 px-2 py-2 text-xs text-muted-foreground"
        data-testid="stash-files-loading"
      >
        <Spinner className="size-3.5" />
        {t("read.loading")}
      </p>
    )
  }

  return (
    <div className="space-y-2 pb-2 pl-2" data-testid="stash-preview">
      <ul>
        {files.map((file) => {
          const { path } = file.change
          const { name, dir } = splitPath(path)
          const deco = statusDecoration(file.change.status)
          const open = shown?.change.path === path
          return (
            <li key={path}>
              <div className="flex items-center gap-1.5 rounded pr-1 hover:bg-accent">
                <Checkbox
                  className="ml-1"
                  checked={picked.has(path)}
                  onCheckedChange={(on) =>
                    setPicked((current) => {
                      const next = new Set(current)
                      if (on) next.add(path)
                      else next.delete(path)
                      return next
                    })
                  }
                  aria-label={t("stash.pickFile", { path })}
                  data-testid={`stash-pick-${path}`}
                />
                <Button
                  type="button"
                  variant="ghost"
                  className="h-auto min-w-0 flex-1 justify-start gap-1.5 rounded px-1 py-1 text-left text-xs font-normal"
                  aria-expanded={open}
                  title={path}
                  onClick={() => setShown(open ? null : file)}
                  data-testid={`stash-file-${path}`}
                >
                  <span className="min-w-0 flex-1 truncate">
                    {name}
                    {dir && <span className="ml-1 text-[10px] text-muted-foreground">{dir}</span>}
                  </span>
                  <span className={cn("font-mono", deco.colorClass)}>{deco.letter}</span>
                </Button>
              </div>
              {open ? <StashedFileDiff rootDir={rootDir} file={file} actions={actions} /> : null}
            </li>
          )
        })}
        {files.length === 0 ? (
          <li className="px-2 py-1 text-xs text-muted-foreground">{t("stash.noFiles")}</li>
        ) : null}
      </ul>
      {replaced > 0 ? (
        <p
          className="text-[11px] text-amber-700 dark:text-amber-300"
          data-testid="stash-restore-replaces"
        >
          {t("stash.replaces", { count: replaced })}
        </p>
      ) : null}
      {files.length > 0 ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 text-xs"
          disabled={
            pickedFiles.length === 0 || restoring || !(actions.can?.("git_restore") ?? true)
          }
          onClick={() => void restore()}
          data-testid="stash-restore-files"
        >
          {restoring ? <Spinner className="size-3.5" /> : null}
          {t("stash.restoreFiles", { count: pickedFiles.length })}
        </Button>
      ) : null}
    </div>
  )
}

function StashedFileDiff({
  rootDir,
  file,
  actions,
}: {
  rootDir: string
  file: StashedFile
  actions: StashActions
}) {
  const t = useTranslations("sourceControl")
  const { path, origPath, status } = file.change
  const read = useGitRead(`${rootDir}\u0000stash-diff\u0000${file.oid}\u0000${path}`, () =>
    gitDiffCommit(rootDir, file.oid, path, origPath && origPath !== path ? origPath : undefined)
  )
  const [busy, setBusy] = useState(false)
  const [lines, setLines] = useState<GitHunk | null>(null)
  const diff = read.data
  const rows = useMemo(() => (diff ? gitHunksToDiffRows(diff.hunks) : []), [diff])

  /** One part of the file goes in as a patch: the rest of the file stays. */
  const bringBack = useCallback(
    (hunkPatch: string) =>
      actions.restore([path], { source: file.oid, worktree: true, hunkPatch }, rootDir),
    [actions, file.oid, path, rootDir]
  )

  if (read.error) {
    return <ReadError message={read.error} onRetry={read.retry} testId="stash-diff-error" />
  }
  if (!diff) {
    return (
      <p role="status" className="px-2 py-1 text-xs text-muted-foreground">
        {t("diff.loading")}
      </p>
    )
  }
  if (diff.isBinary || diff.hunks.length === 0) {
    return (
      <p className="px-2 py-1 text-xs text-muted-foreground">
        {diff.isBinary ? t("diff.binary") : t("stash.onlyRenamed")}
      </p>
    )
  }

  // A file that came or went is one change, taken whole from the list above.
  const inParts = status === "modified" && (actions.can?.("git_restore") ?? true)
  const hunkActions = (key: string): ReactNode => {
    const index = Number(key.replace("hunk-", ""))
    const hunk = diff.hunks[index]
    if (!hunk || !isWholeHunk(hunk)) return null
    return (
      <>
        {canPickLines(hunk) ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="h-5 px-1.5 text-[11px]"
            disabled={busy}
            onClick={() => setLines(hunk)}
            data-testid={`stash-hunk-lines-${index}`}
          >
            {t("lines.restore.action")}
          </Button>
        ) : null}
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="h-5 px-1.5 text-[11px]"
          disabled={busy}
          onClick={() => {
            setBusy(true)
            void bringBack(hunk.patch).finally(() => setBusy(false))
          }}
          data-testid={`stash-hunk-restore-${index}`}
        >
          {t("stash.restoreHunk")}
        </Button>
      </>
    )
  }

  return (
    <div className="h-64 overflow-hidden rounded border" data-testid="stash-diff">
      {diff.hunksTruncated ? (
        <p className="border-b px-2 py-1 text-[11px] text-muted-foreground">
          {t("diff.large.truncated")}
        </p>
      ) : null}
      <LineDiffView
        rows={rows}
        layout="unified"
        wrap
        aria-label={path}
        headerActions={inParts ? hunkActions : undefined}
      />
      <LineStageDialog
        path={path}
        hunk={lines}
        direction="restore"
        onApply={bringBack}
        onClose={() => setLines(null)}
      />
    </div>
  )
}
