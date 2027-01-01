"use client"

/**
 * Which file a toolbar is about: its type icon, its name, the folder dimmed
 * after it and, for a diff, how much it changes. The folder gives way long
 * before the name does, so the one thing the reader looks for stays readable.
 *
 * The folder shows only inside a container named `diff` that has room for it.
 */

import { FileTypeIcon } from "@/components/shared/file-type-icon"
import { splitPath } from "./status-decoration"

export function FileIdentity({
  path,
  added = null,
  removed = null,
}: {
  path: string
  added?: number | null
  removed?: number | null
}) {
  const { dir, name } = splitPath(path)
  return (
    <div
      className="flex min-w-0 items-baseline gap-1.5 px-1"
      title={path}
      data-testid="diff-file-identity"
    >
      <FileTypeIcon path={path} className="size-4 shrink-0 self-center" />
      <span className="min-w-0 truncate text-[13px] font-medium">{name}</span>
      {dir ? (
        <span className="hidden min-w-0 shrink-[100] truncate text-[11px] text-muted-foreground @xl/diff:inline">
          {dir}
        </span>
      ) : null}
      {added !== null && removed !== null ? (
        <span
          className="ml-1 shrink-0 font-mono text-[11px] tabular-nums"
          data-testid="diff-file-stats"
        >
          <span className="text-success-ink">+{added}</span>{" "}
          <span className="text-destructive">−{removed}</span>
        </span>
      ) : null}
    </div>
  )
}
