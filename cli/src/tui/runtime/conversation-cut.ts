/**
 * Where a conversation can be cut, in the terms the session transcript uses.
 *
 * `/rewind` and edit-and-resend drop every turn from some point on. The cut is
 * defined by the persisted transcript, never by the cells on screen: a turn that
 * failed before it was written has a user cell but no transcript entry. So each user cell carries `turn`, the
 * number of user entries the transcript held when its turn began, and a
 * checkpoint records the same number. Cutting at `n` keeps the transcript's
 * first `n` user entries (and what followed them), and shows the cells before
 * the first user cell at or past `n`.
 */
import {
  iterStoredTranscript,
  iterTranscriptLines,
  realTranscriptFs,
  sessionTranscriptPath,
  type TranscriptFs,
} from "../../agent/transcript"
import { cutTranscript, planTranscriptCut } from "../../agent/transcript-cut"
import { transcriptToCells, type TranscriptReplayOptions } from "../format/transcript"
import type { Cell } from "../state/types"

/** The complete lines of a transcript already counted, per store and file. */
interface CountedPrefix {
  /** Offset just past the last complete line counted. */
  length: number
  /** The text right before `length`, to notice a rewrite (a cut) of the prefix. */
  tail: string
  users: number
}
const COUNTED_TAIL = 256
const countedPrefixes = new WeakMap<TranscriptFs, Map<string, CountedPrefix>>()

/**
 * How many user entries a session's transcript holds. Runs before every turn,
 * so it parses only what was appended since its last count; a transcript whose
 * counted prefix changed (a cut or a rewrite) is counted again from the start.
 */
export function persistedUserTurns(
  home: string,
  sessionId: string,
  fsx: TranscriptFs = realTranscriptFs
): number {
  const file = sessionTranscriptPath(home, sessionId)
  let counted = countedPrefixes.get(fsx)
  if (!counted) {
    counted = new Map()
    countedPrefixes.set(fsx, counted)
  }
  const raw = fsx.read(file)
  if (raw === null) {
    counted.delete(file)
    return 0
  }
  const previous = counted.get(file)
  const reusable =
    previous !== undefined &&
    raw.length >= previous.length &&
    raw.slice(previous.length - previous.tail.length, previous.length) === previous.tail
  let users = reusable ? previous.users : 0
  const from = reusable ? previous.length : 0
  // Only whole lines are remembered: a row still being written is counted now
  // and read again next time. A reused prefix ends in a newline, so `complete`
  // never falls before it.
  const complete = raw.lastIndexOf("\n") + 1
  for (const entry of iterTranscriptLines(raw, from, complete)) {
    if (entry.role === "user") users += 1
  }
  counted.set(file, {
    length: complete,
    tail: raw.slice(Math.max(0, complete - COUNTED_TAIL), complete),
    users,
  })
  for (const entry of iterTranscriptLines(raw, complete)) {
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
  replay: TranscriptReplayOptions,
  fsx: TranscriptFs = realTranscriptFs
): Cell[] | null {
  const cut = cutTranscript(home, sessionId, userTurns, fsx)
  if (!cut.ok) return null
  return cellsBefore(cells, userTurns) ?? transcriptToCells(cut.entries, replay)
}
