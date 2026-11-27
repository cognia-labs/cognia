"use client"

/**
 * "Save to team files" for a Files item (ADR-0262 S5): the page's dialog host
 * hands the item's bytes to the team files module's dialog (through its port),
 * which picks the workspace and folder and uploads them. The bytes are read
 * only when the person confirms, from the library the item is in.
 */

import { useMemo } from "react"
import { useTranslations } from "next-intl"

import { useFilesOps } from "@/hooks/files-library/files-backend"
import { usePort } from "@/hooks/modules/use-port"
import { documentFilenameFor, mediaFilenameFor } from "@/lib/files-library/download"
import type { FilesOps } from "@/lib/files-library/ops"
import type { FilesEntry } from "@/lib/files-library/types"
import { SAVE_SOURCE_FAILURE, type SaveToTeamFilesSource } from "@/types/modules/ports/team-files"
import { useFilesLibraryStore } from "@/stores/files-library"

/** The name a saved item gets: what "Download" would name it, extension included. */
export function saveNameForEntry(entry: FilesEntry): string {
  if (entry.kind === "artifact" || entry.kind === "canvas") return documentFilenameFor(entry)
  if (entry.workspace) return entry.title || entry.workspace.relPath.split("/").pop() || "file"
  return mediaFilenameFor(entry, entry.mediaType ?? "application/octet-stream")
}

/**
 * What the dialog uploads for an entry: its name and its bytes, read on demand.
 * Bytes gone by then fail with `missingMessage` as the reason.
 */
export function saveSourceForEntry(
  entry: FilesEntry,
  ops: Pick<FilesOps, "payloadFor">,
  missingMessage: string
): SaveToTeamFilesSource {
  return {
    name: saveNameForEntry(entry),
    ...(entry.mediaType ? { mediaType: entry.mediaType } : {}),
    ...(entry.byteSize !== undefined ? { byteSize: entry.byteSize } : {}),
    read: async (signal) => {
      const payload = await ops.payloadFor(entry, { signal })
      if (!payload) throw new Error(missingMessage, { cause: SAVE_SOURCE_FAILURE })
      return payload.blob
    },
  }
}

export function FilesSaveToTeamDialog({ entries }: { entries: readonly FilesEntry[] }) {
  const t = useTranslations("files")
  const ops = useFilesOps()
  const teamFiles = usePort("team-files")
  const target = useFilesLibraryStore((s) => s.saveToTeamTarget)
  const close = useFilesLibraryStore((s) => s.closeSaveToTeam)
  const entry = target ? entries.find((candidate) => candidate.key === target) : undefined
  const missing = t("errors.files_source_missing")
  const source = useMemo(
    () => (entry ? saveSourceForEntry(entry, ops, missing) : null),
    [entry, ops, missing]
  )
  if (!teamFiles) return null
  return (
    <teamFiles.SaveDialog
      open={source !== null}
      onOpenChange={(open) => {
        if (!open) close()
      }}
      source={source}
    />
  )
}
