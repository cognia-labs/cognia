"use client"

/** The large files Git LFS keeps: which are really here, and what is in the way of the others. */

import { useTranslations } from "next-intl"
import { CloudDownloadIcon, PackageIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia } from "@/components/ui/empty"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet"
import { Spinner } from "@/components/ui/spinner"
import { ExternalLink } from "@/components/shared/external-link"
import type { UseGitActionsResult } from "@/hooks/git/use-git-actions"
import { useGitRead } from "@/hooks/git/use-git-read"
import { gitLfsStatus } from "@/lib/git/commands"
import { formatBytes } from "@/lib/storage/usage"
import { useGitStore } from "@/stores/git/git-store"
import type { GitLfsFile, GitLfsStatus } from "@cognia/plugin-contract/types/git/index"
import { ReadError } from "./read-error"

interface LfsPanelProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  rootDir: string
  actions: Pick<UseGitActionsResult, "can" | "lfsInstall" | "lfsPull">
}

export function LfsPanel({ open, onOpenChange, rootDir, actions }: LfsPanelProps) {
  const t = useTranslations("sourceControl.lfs")
  const revision = useGitStore((s) => s.status)
  const read = useGitRead(`${rootDir}\u0000lfs`, () => gitLfsStatus(rootDir), {
    enabled: open,
    revision,
  })
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="w-full sm:max-w-md" data-testid="lfs-panel">
        <SheetHeader>
          <SheetTitle>{t("title")}</SheetTitle>
          <SheetDescription>{t("description")}</SheetDescription>
        </SheetHeader>
        {read.error ? <ReadError message={read.error} onRetry={read.retry} /> : null}
        {read.data ? (
          <LfsFiles rootDir={rootDir} status={read.data} actions={actions} onDone={read.retry} />
        ) : null}
      </SheetContent>
    </Sheet>
  )
}

const LFS_SITE = "git-lfs.com"
const ABSENT = new Set<GitLfsFile["state"]>(["missing", "notCheckedOut"])

function LfsFiles({
  rootDir,
  status,
  actions,
  onDone,
}: {
  rootDir: string
  status: GitLfsStatus
  actions: LfsPanelProps["actions"]
  onDone: () => void
}) {
  const t = useTranslations("sourceControl.lfs")
  const busy = useGitStore((s) =>
    s.running.some((entry) => entry.op === "lfs" && entry.rootDir === rootDir)
  )
  const { client, filtersConfigured, total, absent, files } = status
  const canPull = client !== null && !busy && actions.can("git_lfs_pull")
  // Downloading into the working tree changes no row of the status.
  const pull = (paths?: string[]) => void actions.lfsPull(paths).then(onDone)

  if (total === 0) {
    return (
      <Empty className="border-0 py-16">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <PackageIcon aria-hidden />
          </EmptyMedia>
          <EmptyDescription>{t("none")}</EmptyDescription>
        </EmptyHeader>
      </Empty>
    )
  }
  return (
    <>
      <div className="space-y-2 px-4 text-[13px]">
        {client === null ? (
          <p className="text-xs text-warning-ink" data-testid="lfs-no-client">
            {t("noClient")}{" "}
            <ExternalLink href={`https://${LFS_SITE}`} className="underline">
              {LFS_SITE}
            </ExternalLink>
          </p>
        ) : !filtersConfigured ? (
          <div className="flex flex-wrap items-center gap-2 text-xs text-warning-ink">
            <span className="min-w-0 flex-1 basis-48">{t("notSetUp")}</span>
            <Button
              size="sm"
              className="h-7 px-2.5 text-xs pointer-coarse:h-11"
              disabled={busy || !actions.can("git_lfs_install")}
              onClick={() => void actions.lfsInstall().then(onDone)}
              data-testid="lfs-install"
            >
              {t("setUp")}
            </Button>
          </div>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          <p className="min-w-0 flex-1 basis-40 text-xs">
            {absent > 0
              ? t("absent", { count: absent, total, size: formatBytes(status.absentBytes) })
              : t("allHere", { count: total })}
          </p>
          {absent > 0 ? (
            <Button
              size="sm"
              className="h-7 gap-1.5 px-2.5 text-xs pointer-coarse:h-11"
              disabled={!canPull}
              onClick={() => pull()}
              data-testid="lfs-download-all"
            >
              {busy ? <Spinner className="size-3" /> : <CloudDownloadIcon className="size-3.5" />}
              {t("downloadAll")}
            </Button>
          ) : null}
        </div>
      </div>
      <ScrollArea className="min-h-0 flex-1 border-t">
        <ul className="p-2">
          {files.map((file) => (
            <li
              key={file.path}
              className="flex min-h-7 items-center gap-2 rounded-md px-2 text-[13px] hover:bg-accent/50 pointer-coarse:min-h-11"
              data-testid={`lfs-file-${file.path}`}
              data-state={file.state}
            >
              <span className="min-w-0 truncate" title={file.path}>
                {file.path}
              </span>
              <span className="ml-auto shrink-0 text-[11px] text-muted-foreground">
                {[
                  file.state === "present" ? null : t(`state.${file.state}`),
                  file.size === null ? null : formatBytes(file.size),
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
              {ABSENT.has(file.state) ? (
                <Button
                  size="icon"
                  variant="ghost"
                  className="size-6 shrink-0 text-muted-foreground hover:text-foreground pointer-coarse:size-11"
                  disabled={!canPull}
                  onClick={() => pull([file.path])}
                  aria-label={t("downloadFile", { path: file.path })}
                  title={t("download")}
                >
                  <CloudDownloadIcon className="size-3.5" />
                </Button>
              ) : null}
            </li>
          ))}
          {files.length < total ? (
            <li className="px-2 py-1 text-[11px] text-muted-foreground">
              {t("more", { count: total - files.length })}
            </li>
          ) : null}
        </ul>
      </ScrollArea>
    </>
  )
}
