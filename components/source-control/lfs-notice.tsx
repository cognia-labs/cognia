"use client"

/**
 * Above the diff of a file Git LFS keeps: the lines below are its pointer, how
 * the real file changed, and whether that file is on this machine.
 */

import { useTranslations } from "next-intl"
import { CloudDownloadIcon, PackageIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import type { UseGitActionsResult } from "@/hooks/git/use-git-actions"
import { useGitRead } from "@/hooks/git/use-git-read"
import { gitLfsStatus } from "@/lib/git/commands"
import type { LfsPointerChange } from "@/lib/git/lfs"
import { formatBytes } from "@/lib/storage/usage"
import { useGitStore } from "@/stores/git/git-store"

interface LfsNoticeProps {
  rootDir: string
  path: string
  change: LfsPointerChange
  actions: Pick<UseGitActionsResult, "lfsPull"> & Partial<Pick<UseGitActionsResult, "can">>
}

export function LfsNotice({ rootDir, path, change, actions }: LfsNoticeProps) {
  const t = useTranslations("sourceControl.lfs")
  const revision = useGitStore((s) => s.status)
  const busy = useGitStore((s) =>
    s.running.some((entry) => entry.op === "lfs" && entry.rootDir === rootDir)
  )
  const can = actions.can ?? (() => true)
  // Only whether to offer a download hangs on it, so a failure stays quiet:
  // the large files panel says what is wrong.
  const { data: status } = useGitRead(`${rootDir}\u0000lfs`, () => gitLfsStatus(rootDir), {
    enabled: can("git_lfs_status"),
    revision,
  })
  const state = status?.files.find((file) => file.path === path)?.state
  const absent = state === "missing" || state === "notCheckedOut"
  const { before, after } = change
  return (
    <div
      role="note"
      className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b bg-(--control-fill) px-3 py-1.5 text-xs"
      data-testid="lfs-notice"
    >
      <PackageIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 basis-48">
        {before !== null && after !== null
          ? t("changed", { before: formatBytes(before), after: formatBytes(after) })
          : after !== null
            ? t("added", { size: formatBytes(after) })
            : t("removed", { size: formatBytes(before) })}{" "}
        {absent ? t(state === "missing" ? "isMissing" : "isNotCheckedOut") : null}
      </span>
      {absent && status?.client ? (
        <Button
          size="xs"
          variant="ghost"
          className="shrink-0 gap-1 pointer-coarse:h-11"
          disabled={busy || !can("git_lfs_pull")}
          onClick={() => void actions.lfsPull([path])}
          data-testid="lfs-notice-download"
        >
          {busy ? <Spinner className="size-3" /> : <CloudDownloadIcon className="size-3.5" />}
          {t("download")}
        </Button>
      ) : null}
    </div>
  )
}
