/**
 * Which stored rows a clear removes. Every place that runs or mirrors a clear
 * asks here, so the host, the device filter and a paired mirror agree.
 */

import { listMemories } from "@/lib/db/memories"
import type { Memory } from "@cognia/plugin-contract/types/memory/memory"
import type { ManageMemoryCommand } from "./manage"

export type ClearMemoryCommand = Extract<
  ManageMemoryCommand,
  { kind: "clear" } | { kind: "clear-history" }
>

export function isClearCommand(command: ManageMemoryCommand): command is ClearMemoryCommand {
  return command.kind === "clear" || command.kind === "clear-history"
}

/**
 * `clear` selects memories; deleting one takes its earlier wordings with it.
 * `clear-history` selects the earlier wordings of memories that stay.
 */
export async function listClearTargets(command: ClearMemoryCommand): Promise<Memory[]> {
  if (command.kind === "clear") return listMemories(command.query)
  const rows = await listMemories({ ...command.query, includeRevisions: true })
  const kept = new Set(
    rows.filter((row) => row.status === "active" && !row.revisionOf).map((row) => row.id)
  )
  return rows.filter((row) => row.revisionOf !== undefined && kept.has(row.revisionOf))
}
