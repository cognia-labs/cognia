/**
 * Whether a team files folder is there (ADR-0262). An empty folder and no
 * folder list alike, so the Files page, the CLI and the agent tools all ask
 * here before they call a place empty or gone.
 */

import type { TeamFileListPage } from "@/types/team-files"

import type { TeamFilesClient } from "./client"
import { teamPathKey } from "./location"

/**
 * Whether there is a folder at `path`, with or without anything in it.
 * `listed` is an answer of its listing, when one is at hand.
 */
export async function teamFolderExists(
  client: Pick<TeamFilesClient, "list" | "listAll">,
  workspaceId: string,
  path: string,
  options: { listed?: Pick<TeamFileListPage, "items" | "folder">; signal?: AbortSignal } = {}
): Promise<boolean> {
  if (!path) return true
  const signal = options.signal ? { signal: options.signal } : {}
  const page =
    options.listed ?? (await client.list(workspaceId, { prefix: path, limit: 1, ...signal }))
  if (page.folder || page.items.length > 0) return true
  // An older server does not name the folder it listed; the one around it does.
  const key = teamPathKey(path)
  const parent = path.slice(0, Math.max(path.lastIndexOf("/"), 0))
  for await (const item of client.listAll(workspaceId, {
    foldersOnly: true,
    ...(parent ? { prefix: parent } : {}),
    ...signal,
  })) {
    if (item.kind === "folder" && teamPathKey(item.path) === key) return true
  }
  return false
}
