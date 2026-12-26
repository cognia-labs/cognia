/** Adapt the CLI's canonical JSONL records to the Host's one visibility filter. */
import fs from "node:fs"
import type { SendOptions } from "@cognia/agent-config-types"
import { createLogger } from "@cognia/logging"
import {
  effectivePersonalMarks,
  withholdForReaders,
} from "@cognia/plugin-contract/types/execution/personal-visibility"
import { preparePersonalHistory } from "@/lib/execution/personal-visibility"
import type { runAndCaptureAssistantReply } from "@/lib/ai/agent/execution/run-and-capture"
import { RunAndCaptureError } from "@/lib/ai/agent/execution/capture-types"
import {
  iterStoredTranscript,
  TranscriptSnapshots,
  realTranscriptFs,
  sessionTranscriptPath,
  type TranscriptEntry,
  type TranscriptFs,
} from "./transcript"

/**
 * A stream's runId correlates events, but has no execution row. Bind capture
 * to an actual Host-owned run so egress guards can verify its provenance.
 * The CLI owns its transcript in JSONL, including marks on imported messages.
 */
export async function captureCliReply(
  home: string,
  entries: readonly TranscriptEntry[],
  ...[sessionId, prompt, options, cap]: Parameters<typeof runAndCaptureAssistantReply>
) {
  const [{ ensureCliDb }, { startToolExecutionRun, finishToolExecutionRun }, capture] =
    await Promise.all([
      import("../db/bootstrap"),
      import("@/lib/execution/acting-authority"),
      import("@/lib/ai/agent/execution/run-and-capture"),
    ])
  await ensureCliDb({ home })
  const { id: executionRunId } = await startToolExecutionRun(sessionId, { title: "CLI agent turn" })
  let outcome: boolean | "cancelled" = true
  try {
    const marks = entries.flatMap((row) => effectivePersonalMarks(row, {}, {}))
    if (marks.length) {
      const { addPersonalMarksToRun } = await import("@/lib/execution/personal-marks")
      await addPersonalMarksToRun({ sessionId, executionRunId }, marks)
    }
    const result = await capture.runAndCaptureAssistantReply(sessionId, prompt, options, {
      ...cap,
      outboundPolicy: { unattended: false, ...cap?.outboundPolicy, executionRunId },
    })
    outcome = false
    return result
  } catch (error) {
    if (cap?.signal?.aborted || (error instanceof RunAndCaptureError && error.code === "aborted"))
      outcome = "cancelled"
    throw error
  } finally {
    try {
      await finishToolExecutionRun(executionRunId, outcome)
    } catch (error) {
      // Another process can take over the store mid-turn. That must not replace
      // the reply, or the turn's own error, with a write error.
      createLogger("cli.turn").warn("the turn's run could not be closed", {
        executionRunId,
        error: String(error),
      })
    }
  }
}

// Provider snapshots contain every earlier turn. Canonical visibility only
// needs the message, its marks and the last digest. Keep the snapshots on disk
// for resume and rewind, never in the active session's history projection.
function canonicalRow(entry: TranscriptEntry): TranscriptEntry {
  const runtime = entry.meta?.runtimeHistory
  if (!runtime || typeof runtime !== "object") return entry
  const { messages: _snapshot, ...identity } = runtime as Record<string, unknown>
  if (identity.version === 2 && identity.runtime === "ai-sdk") {
    delete identity.addedMessages
    delete identity.base
  }
  return { ...entry, meta: { ...entry.meta, runtimeHistory: identity } }
}

/**
 * Every stored row with its provider snapshot dropped: linear in the file size.
 * Expanding the rows instead copies the whole conversation into each reply,
 * which grows with the square of the turn count. For readers that need the
 * canonical messages, marks and resume identity, never the provider state.
 */
export function readCanonicalTranscript(
  home: string,
  sessionId: string,
  fsx: TranscriptFs = realTranscriptFs
): TranscriptEntry[] {
  return Array.from(iterStoredTranscript(home, sessionId, fsx), canonicalRow)
}

/** Refuse to hand a conversation that carries personal content to another program. */
export async function assertNoPersonalTranscript(home: string, sessionId: string): Promise<void> {
  const marked = readCanonicalTranscript(home, sessionId).some(
    (row) => effectivePersonalMarks(row, {}, {}).length > 0
  )
  if (!marked) return
  const { PersonalEgressDeniedError } = await import("@/lib/execution/personal-egress")
  throw new PersonalEgressDeniedError()
}

export function createTurnHistory(home: string, sessionId: string) {
  const file = sessionTranscriptPath(home, sessionId)
  const revision = () => {
    const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false })
    return stat ? [stat.ino, stat.size, stat.ctimeNs].join(":") : "missing"
  }
  let snapshots = new TranscriptSnapshots()
  let version: string | undefined
  let rows: TranscriptEntry[] = []
  const writer: TranscriptFs = {
    ...realTranscriptFs,
    appendEntry(target, row) {
      if (target !== file || version !== revision())
        return realTranscriptFs.append(target, JSON.stringify(row) + "\n")
      version = undefined
      const stored = snapshots.encode(row)
      realTranscriptFs.append(target, JSON.stringify(stored) + "\n")
      rows = [...rows, canonicalRow(row)]
      version = revision()
    },
  }
  return {
    fs: writer,
    prepare() {
      const current = revision()
      if (current !== version) {
        snapshots = new TranscriptSnapshots()
        rows = Array.from(iterStoredTranscript(home, sessionId), (row) =>
          canonicalRow(snapshots.read(row, false))
        )
        version = current
      }
      // Re-evaluate readers and marks even on a cache hit.
      return prepareCliPersonalMessages(sessionId, rows, home)
    },
  }
}

export async function prepareCliPersonalHistory(
  home: string,
  sessionId: string,
  fsx?: TranscriptFs
) {
  return prepareCliPersonalMessages(sessionId, readCanonicalTranscript(home, sessionId, fsx), home)
}

/**
 * Imported desktop handoffs pass this boundary before formatting or summarizing.
 *
 * Who may read a session is a question for the CLI's own store. It is opened
 * here, because a caller can reach this before any turn did.
 */
export async function prepareCliPersonalMessages(
  sessionId: string,
  records: readonly TranscriptEntry[],
  home?: string
) {
  const entries = records.map((entry, index) => ({
    ...entry,
    // Older JSONL records predate message ids. Position and timestamp remain
    // stable across restart, and do not expose content in the visibility key.
    id: entry.id ?? `cli:${index}:${entry.ts}`,
    createdAt: entry.ts,
  }))
  // A standalone CLI without IndexedDB has no Host identity or adapter binding.
  // Imported records already carry portable marks; none can grant a reader.
  if (typeof indexedDB === "undefined") {
    return { ...withholdForReaders(entries, []), entries: records }
  }
  const { ensureCliDb } = await import("../db/bootstrap")
  await ensureCliDb(home ? { home } : {})
  return { ...(await preparePersonalHistory(sessionId, entries)), entries: records }
}

/** Discard opaque provider memory and seed only filtered canonical messages. */
export function rebuildCliPersonalHistory(
  options: SendOptions,
  messages: readonly Pick<TranscriptEntry, "role" | "content">[],
  appendSystemPrompt: string | undefined
): void {
  delete options.resumeSessionId
  delete options.forkFromSessionId
  if (options.claudeAgentSdk) {
    options.claudeAgentSdk = {
      ...options.claudeAgentSdk,
      sessionId: undefined,
      continue: undefined,
    }
  }
  // Both rails use initialConversation as the existing live-loop replacement
  // fence. The native SDK receives the canonical text in its system preamble.
  const native =
    (options.execution?.runtimeAdapter ??
      (options.provider === "anthropic" ? "claude-agent-sdk" : "ai-sdk")) === "claude-agent-sdk"
  options.initialConversation = native
    ? []
    : messages.map(({ role, content }) => ({ role, content }))
  if (native) {
    const seed = messages.map(({ role, content }) => `${role}: ${content}`).join("\n\n")
    options.appendSystemPrompt = [
      appendSystemPrompt,
      seed ? `[Conversation history]\n\n${seed}` : "",
    ]
      .filter(Boolean)
      .join("\n\n")
  }
}
