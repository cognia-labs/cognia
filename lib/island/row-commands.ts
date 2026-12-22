/**
 * Act on an island row from elsewhere in the main window (ADR-0273 §8).
 *
 * The pet's activity tray lists the island's rows, so opening one there must
 * validate, navigate and record "seen" exactly as a click in the island does.
 * `IslandInitializer` holds the live projection and its authorities; it
 * registers itself here, and the tray asks through this seam instead of
 * executing intents a second way.
 */

import type { IslandActionResult } from "./types"

export type IslandRowCommand = "open-owner" | "focus-terminal" | "acknowledge"

export type IslandRowRunner = (
  rowId: string,
  command: IslandRowCommand
) => Promise<IslandActionResult>

let runner: IslandRowRunner | null = null

/** Called by `IslandInitializer` only. Returns the unregister function. */
export function registerIslandRowRunner(next: IslandRowRunner): () => void {
  runner = next
  return () => {
    if (runner === next) runner = null
  }
}

/** Whether the command ran. False without an island, or when it was refused. */
export async function runIslandRow(rowId: string, command: IslandRowCommand): Promise<boolean> {
  if (!runner) return false
  try {
    return (await runner(rowId, command)).outcome === "completed"
  } catch {
    return false
  }
}
