"use client"

/** What the diff pane shows for a submodule: commits, where a file has lines. */

import type { ReactNode } from "react"
import { useTranslations } from "next-intl"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { useDeferredLoading } from "@/hooks/ui/use-deferred-loading"
import { useGitRead } from "@/hooks/git/use-git-read"
import { gitSubmodules } from "@/lib/git/commands"
import { useGitStore } from "@/stores/git/git-store"
import { FileIdentity } from "./file-identity"
import { ReadError } from "./read-error"
import { SubmoduleCard, type SubmoduleActions } from "./submodule-card"

interface SubmoduleChangeProps {
  rootDir: string
  path: string
  actions: SubmoduleActions
  leading?: ReactNode
}

export function SubmoduleChange({ rootDir, path, actions, leading }: SubmoduleChangeProps) {
  const t = useTranslations("sourceControl.submodules")
  const revision = useGitStore((s) => s.status)
  const read = useGitRead(`${rootDir}\u0000submodules`, () => gitSubmodules(rootDir), { revision })
  const waiting = useDeferredLoading(read.loading, { key: path })
  const submodule = read.data?.find((candidate) => candidate.path === path)
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="submodule-change">
      <div className="@container/diff flex min-h-9 shrink-0 items-center gap-1 border-b px-2">
        {leading}
        <FileIdentity path={path} />
      </div>
      {read.error ? (
        <ReadError
          variant={submodule ? "inline" : "block"}
          message={read.error}
          onRetry={read.retry}
        />
      ) : null}
      <ScrollArea className="min-h-0 flex-1">
        <div className="max-w-2xl p-3">
          {submodule ? (
            <SubmoduleCard rootDir={rootDir} submodule={submodule} actions={actions} />
          ) : waiting ? (
            <Skeleton className="h-16 w-full" />
          ) : read.data ? (
            // The row was for a submodule that the parent no longer has.
            <p className="text-xs text-muted-foreground">{t("gone")}</p>
          ) : null}
        </div>
      </ScrollArea>
    </div>
  )
}
