/**
 * Where a conversation can be cut, in the terms the session transcript uses.
 *
 * `/rewind` and edit-and-resend drop every turn from some point on. The cut is
 * defined by the persisted transcript, never by the cells on screen: a resumed
 * view holds no tool cells, and a turn that failed before it was written has a
 * user cell but no transcript entry. So each user cell carries `turn`, the
 * number of user entries the transcript held when its turn began, and a
 * checkpoint records the same number. Cutting at `n` keeps the transcript's
 * first `n` user entries (and what followed them), and shows the cells before
 * the first user cell at or past `n`.
 */
import { iterStoredTranscript, realTranscriptFs, type TranscriptFs } from "../../agent/transcript"
import { cutTranscript, planTranscriptCut } from "../../agent/transcript-cut"
import { transcriptToCells } from "../format/transcript"
import type { Cell } from "../state/types"

/** How many user entries a session's transcript holds. */
export function persistedUserTurns(
  home: string,
  sessionId: string,
  fsx: TranscriptFs = realTranscriptFs
): number {
  let users = 0
  for (const entry of iterStoredTranscript(home, sessionId, fsx)) {
    if (entry.role === "user") users += 1
  }
  return users
}

/**
 * The cells shown once the conversation keeps `userTurns` user entries, or
 * `null` when this view cannot say where that is (a user cell with no
 * recorded position, such as a Host projection's).
 */
export function cellsBefore(cells: readonly Cell[], userTurns: number): Cell[] | null {
  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i]!
    if (cell.kind !== "user") continue
    if (cell.turn === undefined) return null
    if (cell.turn >= userTurns) return cells.slice(0, i)
  }
  return cells.slice()
}

/**
 * Whether the conversation can be cut to `userTurns` user entries, the model's
 * own record of it included (`planTranscriptCut`).
 */
export function conversationCuttable(
  home: string,
  sessionId: string,
  userTurns: number,
  fsx: TranscriptFs = realTranscriptFs
): boolean {
  return planTranscriptCut(iterStoredTranscript(home, sessionId, fsx), userTurns).ok
}

/**
 * Cut a session's transcript to its first `userTurns` user entries and return
 * the cells to show: the current view's prefix when it can be cut, else the
 * view rebuilt from the cut transcript. `null` when the conversation cannot be
 * cut there; nothing was written.
 */
export function cutConversation(
  home: string,
  sessionId: string,
  userTurns: number,
  cells: readonly Cell[],
  fsx: TranscriptFs = realTranscriptFs
): Cell[] | null {
  const cut = cutTranscript(home, sessionId, userTurns, fsx)
  if (!cut.ok) return null
  return cellsBefore(cells, userTurns) ?? transcriptToCells(cut.entries)
}
