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
import { externalLinkPath } from "../../agent/external-session-link"
import { cutTranscript, planTranscriptCut } from "../../agent/transcript-cut"
import { transcriptToCells, type TranscriptReplayOptions } from "../format/transcript"
import type { Cell } from "../state/types"

/** The complete lines of a transcript already counted, per store and file. */
interface CountedPrefix {
  /** Byte offset just past the last complete line counted. */
  bytes: number
  /** The bytes right before `bytes`, to notice a rewrite (a cut) of the prefix. */
  tail: Buffer
  users: number
}
const COUNTED_TAIL = 256
const countedPrefixes = new WeakMap<TranscriptFs, Map<string, CountedPrefix>>()

/** A store without ranged reads reads the whole file and drops the prefix. */
function readFrom(fsx: TranscriptFs, file: string, offset: number) {
  if (fsx.readFrom) return fsx.readFrom(file, offset)
  const raw = fsx.read(file)
  if (raw === null) return null
  const bytes = Buffer.from(raw)
  return { bytes: bytes.subarray(Math.min(offset, bytes.length)), size: bytes.length }
}

function countUsers(text: string): number {
  let users = 0
  for (const entry of iterTranscriptLines(text)) if (entry.role === "user") users += 1
  return users
}

/**
 * How many user entries a session's transcript holds. Runs before every turn,
 * so it reads and parses only what was appended since its last count (B04); a
 * transcript whose counted prefix changed (a cut or a rewrite) is counted
 * again from the start.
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
  const previous = counted.get(file)
  // Read from the counted prefix's last bytes: they show whether the prefix is
  // still the one counted.
  let start = previous ? previous.bytes - previous.tail.length : 0
  let chunk = readFrom(fsx, file, start)
  let users = 0
  let skip = 0
  if (
    chunk &&
    previous &&
    chunk.size >= previous.bytes &&
    chunk.bytes.subarray(0, previous.tail.length).equals(previous.tail)
  ) {
    users = previous.users
    skip = previous.tail.length
  } else if (chunk && start > 0) {
    start = 0
    chunk = readFrom(fsx, file, 0)
  }
  if (!chunk) {
    counted.delete(file)
    return 0
  }
  // Only whole lines are remembered: a row still being written is counted now
  // and read again next time. A prefix ends in a newline, so whole lines start
  // right after it and decode on their own.
  const fresh = chunk.bytes.subarray(skip)
  const complete = fresh.lastIndexOf(0x0a) + 1
  users += countUsers(fresh.subarray(0, complete).toString("utf8"))
  const end = skip + complete
  counted.set(file, {
    bytes: start + end,
    tail: Buffer.from(chunk.bytes.subarray(Math.max(0, end - COUNTED_TAIL), end)),
    users,
  })
  return users + countUsers(fresh.subarray(complete).toString("utf8"))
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

/** Preserve the original JSONL verbatim, including provider-specific records.
 * The companion link belongs to exactly that history in exactly that store. */
export function prepareConversationRedo(home: string, id: string, fs: TranscriptFs, cells: Cell[]) {
  const files = [sessionTranscriptPath(home, id), externalLinkPath(home, id)]
  const before = files.map((file) => fs.read(file))
  return () => {
    const expected = files.map((file) => fs.read(file))
    return {
      cells,
      conflicts: () => files.filter((file, i) => fs.read(file) !== expected[i]),
      restore() {
        files.forEach((file, i) => {
          const content = before[i]
          if (content === expected[i]) return
          if (content === null) fs.remove!(file)
          else fs.write!(file, content)
          countedPrefixes.get(fs)?.delete(file)
          // A failed link write must not invalidate the restored transcript.
          // Keep checking it for subsequent edits, but skip it on retry.
          expected[i] = content
        })
      },
    }
  }
}
