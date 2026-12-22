import type { TerminalSessionRow } from "@/stores/terminal/terminal-store"

import { isRemoteTerminalSessionRow } from "./host-target"

/**
 * Whether a terminal tab belongs in the project open now (`""` for none).
 *
 * A Host's terminal can name a project this device has never heard of: a
 * device let into one shared terminal (ADR-0274) holds none of the Host's
 * projects. Filed under that id it would never appear, so it shows whichever
 * project is open.
 */
export function rowShowsInProject(
  row: Pick<TerminalSessionRow, "projectId" | "origin" | "remoteHost">,
  projectKey: string,
  knownProjectIds: ReadonlySet<string>
): boolean {
  if ((row.projectId ?? "") === projectKey) return true
  return !!row.projectId && !knownProjectIds.has(row.projectId) && isRemoteTerminalSessionRow(row)
}
