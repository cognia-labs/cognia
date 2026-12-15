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
