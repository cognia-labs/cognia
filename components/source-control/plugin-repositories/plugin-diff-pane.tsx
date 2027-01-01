"use client"

/** What changed in a file, as its provider answers it, to read only. */

import { useMemo, type ReactNode } from "react"
import { useGitRead } from "@/hooks/git/use-git-read"
import { useDeferredLoading } from "@/hooks/ui/use-deferred-loading"
import type { PluginRepositoryRow } from "@/lib/scm/provider-watch"
import type { GitDiff } from "@cognia/plugin-contract/types/git/index"
import { DiffLoading, DiffViewer } from "../diff-viewer"
import { FileIdentity } from "../file-identity"
import { ReadError } from "../read-error"
import type { PluginFileSelection } from "./plugin-repository-list"

interface PluginDiffPaneProps {
  row: PluginRepositoryRow
  selection: PluginFileSelection
  density?: "compact" | "touch"
  leading?: ReactNode
}

export function PluginDiffPane({
  row: { key, provider, repository, snapshot },
  selection: { groupId, path },
  density = "compact",
  leading,
}: PluginDiffPaneProps) {
  const readKey = [key, groupId, path].join("\u0000")
  const read = useGitRead(
    provider.readDiff ? readKey : null,
    () =>
      provider.readDiff!(
        { repositoryId: repository.id, groupId, path },
        // An answer nobody waits for is dropped by the read itself.
        new AbortController().signal
      ),
    // The file was written again, so its row was read again.
    { revision: snapshot }
  )
  const waiting = useDeferredLoading(read.loading, { key: readKey })
  const { data } = read
  const diff = useMemo<GitDiff | null>(() => {
    if (!data || "hunks" in data) return data ?? null
    return {
      path,
      oldContent: data.before ?? "",
      newContent: data.after ?? "",
      hunks: [],
      isBinary: data.binary ?? false,
    }
  }, [path, data])
  const toolbar = (
    <>
      {leading}
      <FileIdentity path={path} />
    </>
  )
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="plugin-diff-pane">
      {diff ? (
        <DiffViewer diff={diff} staged={false} readOnly density={density} toolbarStart={toolbar} />
      ) : (
        <>
          <div className="@container/diff flex min-h-9 shrink-0 items-center gap-1 border-b px-2">
            {toolbar}
          </div>
          {read.error ? (
            <ReadError variant="block" message={read.error} onRetry={read.retry} />
          ) : waiting ? (
            <DiffLoading />
          ) : null}
        </>
      )}
    </div>
  )
}
