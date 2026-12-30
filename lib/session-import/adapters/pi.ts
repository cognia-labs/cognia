/**
 * Pi session-history source (ADR-0119, ADR-0062).
 *
 * The session format itself (a JSONL tree in three versions) is read by
 * `@cognia/agent-pi/history` (ADR-0217): this module owns only what the host
 * decides — where sessions live (`~/.pi/agent/sessions`, or the directory Rust
 * resolved from `$PI_CODING_AGENT_SESSION_DIR` / `$PI_CODING_AGENT_DIR`), how
 * the files are read, and how a parsed file becomes app rows: the active
 * transcript as the session, every alternate leaf as a nested branch
 * conversation, the `pi-rpc` resume binding, and the imported session graph.
 */

import type { ImportedConversation } from "@/lib/data/importers/types"
import type { SessionLossEntry } from "@cognia/agent-config-types/canonical-session"
import type { ParsedHistorySession } from "@cognia/agent-contracts/history"
import {
  detectPiSession,
  parsePiSessionFile,
  PI_HISTORY_FORMAT,
  readPiSession,
  summarizePiSession,
} from "@cognia/agent-pi/history"
import type { VendorRoots } from "@/lib/agent-roots"
import { isDescendant, joinPath, stripTrailingSep } from "@/lib/agents/instructions/paths"
import { findPickedFile, scanFileSummaries } from "../scan"
import { buildImportedSessionGraph } from "../graph"
import { historyMessagesToStored, historySummaryToSessionSummary } from "../history-to-stored"
import { buildSession, importedSessionId } from "../to-parts"
import type {
  AgentSessionSourceAdapter,
  PickedSessionFile,
  SessionDetectVerdict,
  SessionFs,
  SessionRef,
  SessionScanInput,
  SessionSummary,
} from "../types"
import { piCodec } from "../codecs/pi-codec"

export const PI_SOURCE_ID = PI_HISTORY_FORMAT.sourceId

export { parsePiSessionFile }

/** Cheap single-pass summary for the scan list (no message allocation). */
export function summarizePiFile(content: string, locator: string): SessionSummary | null {
  const summary = summarizePiSession(content, locator)
  return summary ? historySummaryToSessionSummary(summary, locator) : null
}

async function readFile(input: SessionScanInput, locator: string): Promise<string> {
  const picked = input.pickedFiles ? findPickedFile(input.pickedFiles, locator) : undefined
  if (picked) return picked.content
  return input.fs.readTextFile(locator)
}

function piResumeBinding(parsed: ParsedHistorySession) {
  return {
    presetId: "pi-rpc",
    nativeSessionId: parsed.originalSessionId,
    cwd: parsed.cwd,
    resumeMethod: "api" as const,
    verifiedAt: piSessionSource.verifiedAt,
  }
}

/** Apply Pi `context_edit` replacements (messages and toolResults) to continuation seed messages without mutating raw UI history. */
function seedMessagesForPi(
  messages: readonly ReturnType<typeof historyMessagesToStored>[number][]
) {
  return messages.map((message) => {
    const meta = message.metadata as Record<string, unknown> | undefined
    const replacement = meta?.piContextEditReplacement
    if (typeof replacement === "string") {
      return {
        ...message,
        parts: [{ type: "text" as const, text: replacement }],
      }
    }
    const toolEdits = meta?.piToolResultContextEdits as Record<string, string | null> | undefined
    if (toolEdits && typeof toolEdits === "object") {
      return {
        ...message,
        parts: message.parts.map((part) => {
          const record = part as Record<string, unknown>
          const callId = typeof record.toolCallId === "string" ? record.toolCallId : undefined
          if (!callId || !Object.hasOwn(toolEdits, callId)) return part
          const edited = toolEdits[callId]
          if (edited === null) {
            return {
              ...record,
              output: "[omitted by context_edit]",
              errorText: undefined,
            } as typeof part
          }
          return { ...record, output: edited, errorText: undefined } as typeof part
        }),
      }
    }
    return message
  })
}

/** One parsed Pi file as conversations, plus each conversation's losses by session id. */
function piConversation(
  ref: SessionRef,
  content: string
): { conversation: ImportedConversation; losses: Map<string, SessionLossEntry[]> } {
  const read = readPiSession(content, ref.originalSessionId)
  const main = read.session
  const sessionId = importedSessionId(PI_SOURCE_ID, main.originalSessionId)
  const losses = new Map<string, SessionLossEntry[]>([[sessionId, main.losses]])

  const messages = historyMessagesToStored(sessionId, main.messages)
  const session = buildSession({
    id: sessionId,
    title: main.title,
    ...(main.model ? { model: main.model } : {}),
    ...(main.cwd ? { workingDir: main.cwd } : {}),
    createdAt: main.createdAt,
    updatedAt: main.updatedAt,
    seedMessages: seedMessagesForPi(messages),
  })
  session.importRuntimeBinding = piResumeBinding(main)
  if (main.relationKind === "fork") {
    session.importRelation = {
      kind: "fork",
      ...(main.parentNativeSessionId ? { parentNativeSessionId: main.parentNativeSessionId } : {}),
    }
  }

  // Alternate leaves are branches the user can still reach in Pi's `/tree`.
  // They import as nested conversations rather than being discarded.
  const nested: ImportedConversation[] = []
  for (const branch of read.branches) {
    const branchSessionId = `${sessionId}:branch:${branch.leafId}`
    const branchMessages = historyMessagesToStored(branchSessionId, branch.session.messages)
    const branchSession = buildSession({
      id: branchSessionId,
      title: branch.session.title,
      ...(branch.session.model ? { model: branch.session.model } : {}),
      ...(branch.session.cwd ? { workingDir: branch.session.cwd } : {}),
      createdAt: branch.session.createdAt,
      updatedAt: branch.session.updatedAt,
      seedMessages: seedMessagesForPi(branchMessages),
    })
    branchSession.parentSessionId = sessionId
    branchSession.importRelation = {
      kind: "branch",
      parentNativeSessionId: main.originalSessionId,
    }
    branchSession.importRuntimeBinding = piResumeBinding(branch.session)
    nested.push({ session: branchSession, messages: branchMessages })
    losses.set(branchSessionId, branch.session.losses)
  }

  return {
    conversation: { session, messages, ...(nested.length > 0 ? { nested } : {}) },
    losses,
  }
}

export function parsePiSession(ref: SessionRef, content: string): ImportedConversation {
  return piConversation(ref, content).conversation
}

/** Pi's user settings, or "" when its agent directory cannot be located. */
export function piSettingsPath(home: string, roots?: VendorRoots): string {
  const agentDir = roots?.piAgentDir || (home ? joinPath(home, ".pi/agent") : "")
  return agentDir ? joinPath(agentDir, "settings.json") : ""
}

/**
 * The absolute or home-relative `sessionDir` in Pi's user settings, if any.
 *
 * The desktop lets the scan read that directory only when it finds the same one
 * itself (`configured_session_dir` in `crates/cognia-agents/src/pi_sessions.rs`),
 * so both sides accept the same values: a directory that is refused there would
 * read as one that is always locked.
 */
export async function readPiConfiguredSessionDir(
  fs: SessionFs,
  home: string,
  roots?: VendorRoots
): Promise<string | undefined> {
  const path = piSettingsPath(home, roots)
  if (!path) return undefined
  let configured: unknown
  try {
    configured = JSON.parse((await fs.readTextFile(path)).replace(/^\uFEFF/, ""))?.sessionDir
  } catch {
    // Missing or unparseable settings leave Pi's default directory.
    return undefined
  }
  const raw = typeof configured === "string" ? configured.trim() : ""
  const fromHome = /^~(?:[\\/]|$)/.test(raw)
  if (fromHome && !home) return undefined
  const dir = fromHome ? joinPath(home, raw.slice(2)) : raw
  const absolute = /^(?:[\\/]|[A-Za-z]:[\\/])/.test(dir)
  if (!absolute || dir.split(/[\\/]/).includes("..")) return undefined
  return home && isDescendant(dir, home) ? undefined : stripTrailingSep(dir)
}

export const piSessionSource: AgentSessionSourceAdapter = {
  id: PI_SOURCE_ID,
  displayName: "Pi",
  labelKey: "pi",
  verifiedVersion: PI_HISTORY_FORMAT.verifiedVersion,
  verifiedAt: PI_HISTORY_FORMAT.verifiedAt,
  acceptedExtensions: [...PI_HISTORY_FORMAT.acceptedExtensions],

  scanRoots(home, roots) {
    // `piSessionDir` already folds in both `$PI_CODING_AGENT_SESSION_DIR` and
    // `$PI_CODING_AGENT_DIR` (sessions hang off the agent dir), resolved in
    // Rust where the environment is actually visible. The home-relative
    // fallback is only for web mode / tests, which have no IPC.
    const sessions = roots?.piSessionDir || (home ? joinPath(home, ".pi/agent/sessions") : "")
    const configured = roots?.piConfiguredSessionDir
    if (!configured || (sessions && isDescendant(sessions, configured)))
      return sessions ? [sessions] : []
    return sessions && !isDescendant(configured, sessions) ? [configured, sessions] : [configured]
  },

  detect(files: PickedSessionFile[]): SessionDetectVerdict {
    return detectPiSession(files)
  },

  async listSessions(input: SessionScanInput): Promise<SessionSummary[]> {
    return scanFileSummaries(
      input,
      this.scanRoots(input.home, input.roots),
      (path) => path.endsWith(".jsonl"),
      summarizePiFile
    )
  },

  async parseSession(ref: SessionRef, input: SessionScanInput): Promise<ImportedConversation> {
    return parsePiSession(ref, await readFile(input, ref.locator))
  },
  async parseGraph(ref: SessionRef, input: SessionScanInput) {
    const { conversation, losses } = piConversation(ref, await readFile(input, ref.locator))
    const graph = buildImportedSessionGraph(conversation, {
      sourceRuntime: this.id,
      sourceVersion: this.verifiedVersion,
      verifiedAt: this.verifiedAt,
      importFidelity: this.codec?.importFidelity ?? "structured",
      codec: this.codec,
    })
    for (const node of graph.nodes) {
      const nodeLosses = losses.get(node.conversation.session.id) ?? []
      node.loss.losses.push(...nodeLosses.map((loss) => ({ ...loss })))
    }
    return graph
  },

  summarizeFile: summarizePiFile,
  codec: piCodec,
}
