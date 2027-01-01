"use client"

/**
 * The repositories of plugins where there is no Git repository beside them.
 * What the page would say instead stays where a picked file opens.
 */

import { useState, type ReactNode } from "react"
import type { PluginRepositories } from "@/hooks/scm/use-plugin-repositories"
import { PluginDiffPane } from "./plugin-diff-pane"
import { PluginRepositoryList, type PluginFileSelection } from "./plugin-repository-list"

export function hasPluginRepositories({ rows, failures }: PluginRepositories): boolean {
  return rows.length > 0 || failures.length > 0
}

export function PluginRepositoriesView({
  repositories,
  children,
}: {
  repositories: PluginRepositories
  /** What the page says about Git. */
  children: ReactNode
}) {
  const [selection, setSelection] = useState<PluginFileSelection | null>(null)
  if (!hasPluginRepositories(repositories)) return children
  const row = selection && repositories.rows.find((candidate) => candidate.key === selection.key)
  return (
    <div className="@container h-full min-h-0" data-testid="plugin-repositories-view">
      <div className="flex h-full min-h-0 flex-col @3xl:flex-row">
        <div className="max-h-1/2 shrink-0 overflow-y-auto border-b @3xl:max-h-none @3xl:w-85 @3xl:border-r @3xl:border-b-0">
          <PluginRepositoryList
            repositories={repositories}
            selection={selection}
            onSelect={setSelection}
            startOpen
          />
        </div>
        <div className="min-h-0 min-w-0 flex-1">
          {row ? <PluginDiffPane row={row} selection={selection} /> : children}
        </div>
      </div>
    </div>
  )
}
