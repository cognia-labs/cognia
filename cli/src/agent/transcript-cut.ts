/**
 * Cutting a session transcript back to an earlier turn, together with the
 * runtime conversation a later turn continues from.
 *
 * The transcript keeps every entry before its `keepUserTurns + 1`-th user
 * entry. The model's own record of the conversation must end at the same
 * place, or the next turn still sees what the cut dropped:
 *
 * - The AI SDK rail resumes from the provider snapshot saved on the last kept
 *   reply, which already ends there.
 * - The Claude Agent SDK keeps the conversation in its own session. The last
 *   kept reply records the entry it ended on (`sdkEntryId`); the cut marks it
 *   `resumeAt`, and the next turn forks the session right after that entry
 *   (`resumeSessionAt`). A reply saved without its entry cannot be cut there.
 */
import {
  iterStoredTranscript,
  realTranscriptFs,
  sessionTranscriptPath,
  writeTranscript,
  type TranscriptEntry,
  type TranscriptFs,
} from "./transcript"

export type TranscriptCut =
  | { ok: true; entries: TranscriptEntry[] }
  /** The last kept reply ran in a native session that did not say where it ended. */
  | { ok: false; reason: "native-entry-missing" }

interface SavedRuntimeHistory {
  runtime?: unknown
  sdkEntryId?: unknown
}

/** The entries a cut to `keepUserTurns` user turns keeps, the last reply marked. */
export function planTranscriptCut(
  entries: Iterable<TranscriptEntry>,
  keepUserTurns: number
): TranscriptCut {
  const kept: TranscriptEntry[] = []
  let users = 0
  let lastReply = -1
  for (const entry of entries) {
    if (entry.role === "user") {
      if (users >= keepUserTurns) break
      users += 1
    }
    if (entry.role === "assistant") lastReply = kept.length
    kept.push(entry)
  }
  const reply = kept[lastReply]
  const history = reply?.meta?.runtimeHistory as SavedRuntimeHistory | undefined
  if (!reply || history?.runtime !== "claude-agent-sdk") return { ok: true, entries: kept }
  if (typeof history.sdkEntryId !== "string" || !history.sdkEntryId)
    return { ok: false, reason: "native-entry-missing" }
  kept[lastReply] = {
    ...reply,
    meta: { ...reply.meta, runtimeHistory: { ...history, resumeAt: history.sdkEntryId } },
  }
  return { ok: true, entries: kept }
}

/** Cut a session's transcript to its first `keepUserTurns` user turns, when it can be. */
export function cutTranscript(
  home: string,
  sessionId: string,
  keepUserTurns: number,
  fsx: TranscriptFs = realTranscriptFs
): TranscriptCut {
  const cut = planTranscriptCut(iterStoredTranscript(home, sessionId, fsx), keepUserTurns)
  if (cut.ok) writeTranscript(home, sessionId, cut.entries, fsx)
  return cut
}

export type TranscriptFork =
  { ok: true; entries: number } | { ok: false; reason: "empty" | "exists" | "native-entry-missing" }

/**
 * Copy a session transcript into a new session that continues on its own: the
 * whole of it, or its first `keepUserTurns` user turns (an edited earlier
 * message branches off right before itself). The source is only read.
 *
 * A plain file copy would carry the source's runtime handle: the Claude Agent
 * SDK rail resumes the native session a saved reply names, so the fork's next
 * turn would append to the source's own conversation. The copy marks its last
 * reply `resumeAt` instead (exactly what a cut to the same turn does), so the
 * fork forks the native session right after that reply, and the source never
 * sees the fork's turns. The AI SDK rail resumes from the provider snapshot on
 * that reply, which the copy keeps as is.
 */
export function forkTranscript(
  home: string,
  sourceId: string,
  targetId: string,
  fsx: TranscriptFs = realTranscriptFs,
  keepUserTurns = Infinity
): TranscriptFork {
  if (fsx.read(sessionTranscriptPath(home, targetId)) !== null)
    return { ok: false, reason: "exists" }
  const cut = planTranscriptCut(iterStoredTranscript(home, sourceId, fsx), keepUserTurns)
  if (!cut.ok) return cut
  if (cut.entries.length === 0) return { ok: false, reason: "empty" }
  writeTranscript(home, targetId, cut.entries, fsx)
  return { ok: true, entries: cut.entries.length }
}
