// OpenCode session-history source.
//
// The record format itself is read by `@cognia/agent-opencode/history`
// (ADR-0217): this module owns only what the host decides. Current OpenCode
// persists to SQLite (`~/.local/share/opencode/opencode.db`), which the host
// reads through `opencode-db.ts` (the Rust `opencode_sessions_read` command on
// desktop, `node:sqlite` in the CLI) into normalized sessions; the picker
// fallback accepts an OpenCode share export. This module owns where those
// live, how one import run caches the read, and how a parsed session becomes
// app rows, a nested subagent tree and an imported session graph.

import type { ImportedConversation } from "@/lib/data/importers/types"
import {
  detectOpencodeExport,
  OPENCODE_HISTORY_FORMAT,
  opencodeSessionRevision,
  opencodeSessionTree,
  parseOpencodeExport,
  readOpencodeSession,
  type OpencodeSession,
} from "@cognia/agent-opencode/history"
import { buildImportedSessionGraph, refreshImportedSessionGraphRevision } from "../graph"
import { historyMessagesToStored } from "../history-to-stored"
import { pickedFileLocator } from "../scan"
import { buildSession, importedSessionId } from "../to-parts"
import type {
  AgentSessionSourceAdapter,
  PickedSessionFile,
  SessionRef,
  SessionScanInput,
  SessionSummary,
} from "../types"
import {
  opencodeDataDirs,
  readOpencodeSessions,
  readOpencodeSessionsByIds,
  readOpencodeSessionSummaries,
} from "./opencode-db"

export { parseOpencodeExport }

export function opencodeToConversation(
  session: OpencodeSession,
  projectId?: string
): ImportedConversation {
  const parsed = readOpencodeSession(session)
  const id = importedSessionId(parsed.sourceId, parsed.originalSessionId)
  const messages = historyMessagesToStored(id, parsed.messages, projectId)
  const built = buildSession({
    id,
    projectId,
    title: parsed.title,
    model: parsed.model,
    workingDir: parsed.cwd,
    createdAt: parsed.createdAt,
    updatedAt: parsed.updatedAt,
    seedMessages: messages,
    ...(parsed.parentNativeSessionId ? { kind: "subagent" } : {}),
    suppressSeed: parsed.parentNativeSessionId !== undefined,
  })
  if (parsed.parentNativeSessionId) {
    built.parentSessionId = importedSessionId(parsed.sourceId, parsed.parentNativeSessionId)
    built.importRelation = {
      kind: "subagent",
      parentNativeSessionId: parsed.parentNativeSessionId,
    }
  }
  return { session: built, messages }
}

function summarize(
  session: OpencodeSession,
  locator: string,
  descendants: OpencodeSession[],
  updatedAt = session.updatedAt
): SessionSummary {
  return {
    ref: { sourceId: "opencode", originalSessionId: session.id, locator },
    title: session.title,
    sourceId: "opencode",
    messageCount: session.messages.length,
    updatedAt,
    watchRevision: opencodeSessionRevision(session, descendants),
    cwd: session.cwd,
  }
}

// One import run reuses the same `SessionScanInput` object for every ref, so a
// per-input cache turns the previous O(selected sessions × full-DB read) into a
// single DB read per run. Keyed weakly: a fresh scan builds a fresh input, so
// there is no staleness across runs and no explicit invalidation needed.
interface IndexedOpencodeSession {
  locator: string
  session: OpencodeSession
}

interface SessionIndex {
  entries: IndexedOpencodeSession[]
  sessions: OpencodeSession[]
  byLocator: Map<string, OpencodeSession>
  /** Single coherent winner per native ID so conversation and structured state never mix versions (A02). */
  byId: Map<string, OpencodeSession>
  locatorBySession: Map<OpencodeSession, string>
  childrenByParent: Map<string, OpencodeSession[]>
}

const sessionCache = new WeakMap<SessionScanInput, Promise<SessionIndex>>()

async function collectSessions(input: SessionScanInput): Promise<SessionIndex> {
  const cached = sessionCache.get(input)
  if (cached) return cached
  const promise: Promise<IndexedOpencodeSession[]> = input.pickedFiles?.length
    ? Promise.resolve(
        (() => {
          const entries: IndexedOpencodeSession[] = []
          const seenLocators = new Map<string, number>()
          const pickedFiles = input.pickedFiles!
          for (let fileIndex = 0; fileIndex < pickedFiles.length; fileIndex += 1) {
            const file = pickedFiles[fileIndex]!
            if (!file.name.toLowerCase().endsWith(".json")) continue
            const baseLocator = pickedFileLocator(file, fileIndex, pickedFiles)
            for (const session of parseOpencodeExport(file.content)) {
              const raw = `${baseLocator}#${session.id}`
              const count = seenLocators.get(raw) ?? 0
              seenLocators.set(raw, count + 1)
              entries.push({
                locator: count === 0 ? raw : `${raw}#${count}`,
                session,
              })
            }
          }
          return entries
        })()
      )
    : readOpencodeSessions(input.home).then((sessions) => {
        const seen = new Map<string, number>()
        return sessions.map((session) => {
          const count = seen.get(session.id) ?? 0
          seen.set(session.id, count + 1)
          return {
            locator: count === 0 ? session.id : `${session.id}#${count}`,
            session,
          }
        })
      })
  const guarded = promise
    .then((entries): SessionIndex => {
      const sessions = entries.map((entry) => entry.session)
      const byLocator = new Map<string, OpencodeSession>()
      const byId = new Map<string, OpencodeSession>()
      const locatorBySession = new Map<OpencodeSession, string>()
      const childrenByParent = new Map<string, OpencodeSession[]>()
      for (const { locator, session } of entries) {
        byLocator.set(locator, session)
        locatorBySession.set(session, locator)
        const existing = byId.get(session.id)
        if (!existing || session.updatedAt >= existing.updatedAt) {
          byId.set(session.id, session)
        }
        if (session.messages.length === 0 || !session.parentId) continue
        const children = childrenByParent.get(session.parentId) ?? []
        children.push(session)
        childrenByParent.set(session.parentId, children)
      }
      return { entries, sessions, byLocator, byId, locatorBySession, childrenByParent }
    })
    .catch((error: unknown) => {
      sessionCache.delete(input)
      throw error
    })
  sessionCache.set(input, guarded)
  return guarded
}

function buildOpencodeConversationTree(
  root: OpencodeSession,
  childrenByParent: ReadonlyMap<string, OpencodeSession[]>
): { conversation: ImportedConversation; selectedById: Map<string, OpencodeSession> } {
  const selectedById = new Map<string, OpencodeSession>()
  const buildTree = (session: OpencodeSession, seen: Set<string>): ImportedConversation => {
    const conversation = opencodeToConversation(session)
    if (!selectedById.has(session.id)) selectedById.set(session.id, session)
    if (seen.has(session.id)) return conversation
    const nextSeen = new Set(seen).add(session.id)
    const nested = (childrenByParent.get(session.id) ?? [])
      .filter((child) => !nextSeen.has(child.id))
      .map((child) => buildTree(child, nextSeen))
    if (nested.length > 0) conversation.nested = nested
    return conversation
  }
  return { conversation: buildTree(root, new Set()), selectedById }
}

import { opencodeCodec } from "@/lib/session-import/codecs/opencode-codec"

export const opencodeSessionSource: AgentSessionSourceAdapter = {
  codec: opencodeCodec,
  id: "opencode",
  displayName: "OpenCode",
  labelKey: "opencode",
  verifiedVersion: OPENCODE_HISTORY_FORMAT.verifiedVersion,
  verifiedAt: OPENCODE_HISTORY_FORMAT.verifiedAt,
  acceptedExtensions: [...OPENCODE_HISTORY_FORMAT.acceptedExtensions],

  // The scan itself goes through the Rust SQLite reader (keyed by home), not a
  // dir walk — but the roots still matter: they feed the fs-watcher
  // (`collectWatchRoots`), and the watcher already recognizes `.db` files. An
  // empty list here meant OpenCode never got incremental re-imports.
  scanRoots(home, roots) {
    return opencodeDataDirs(home, roots?.opencodeDataDir, roots?.opencodePlatformDataDir)
  },

  detect(files: PickedSessionFile[]) {
    return detectOpencodeExport(files)
  },

  async listSessions(input: SessionScanInput) {
    if (!input.pickedFiles?.length) {
      // On desktop without a custom reader, list from lightweight SQLite
      // summaries so discovery and watch checks skip the `part` table (A23).
      const lightweight = await readOpencodeSessionSummaries(input.home)
      if (lightweight !== null) {
        const byId = new Map(lightweight.map((row) => [row.id, row]))
        const childrenByParent = new Map<string, typeof lightweight>()
        for (const row of lightweight) {
          if (!row.parentId || row.messageCount === 0) continue
          const children = childrenByParent.get(row.parentId) ?? []
          children.push(row)
          childrenByParent.set(row.parentId, children)
        }
        const roots = lightweight.filter(
          (row) => row.messageCount > 0 && (!row.parentId || !byId.has(row.parentId))
        )
        const seenLocator = new Map<string, number>()
        return roots
          .map((row): SessionSummary => {
            const count = seenLocator.get(row.id) ?? 0
            seenLocator.set(row.id, count + 1)
            const locator = count === 0 ? row.id : `${row.id}#${count}`
            const descendants: typeof lightweight = []
            const visited = new Set<string>([row.id])
            const stack = [...(childrenByParent.get(row.id) ?? [])]
            while (stack.length > 0) {
              const child = stack.pop()!
              if (visited.has(child.id)) continue
              visited.add(child.id)
              descendants.push(child)
              stack.push(...(childrenByParent.get(child.id) ?? []))
            }
            const updatedAt = descendants.reduce(
              (newest, d) => Math.max(newest, d.updatedAt),
              row.updatedAt
            )
            const watchRevision = [
              row.watchRevision ?? `${row.id}:${row.updatedAt}:${row.messageCount}`,
              ...descendants
                .map((d) => d.watchRevision ?? `${d.id}:${d.updatedAt}:${d.messageCount}`)
                .sort(),
            ].join("|")
            return {
              ref: { sourceId: "opencode", originalSessionId: row.id, locator },
              title: row.title,
              sourceId: "opencode",
              messageCount: row.messageCount,
              updatedAt,
              watchRevision,
              cwd: row.cwd,
            }
          })
          .sort((a, b) => b.updatedAt - a.updatedAt)
      }
    }
    const { sessions, locatorBySession } = await collectSessions(input)
    const tree = opencodeSessionTree(sessions)
    return tree.roots
      .map((session) => {
        const descendants = tree.descendantsOf(session.id)
        const updatedAt = descendants.reduce(
          (newest, descendant) => Math.max(newest, descendant.updatedAt),
          session.updatedAt
        )
        return summarize(
          session,
          locatorBySession.get(session) ?? session.id,
          descendants,
          updatedAt
        )
      })
      .sort((a, b) => b.updatedAt - a.updatedAt)
  },

  async parseSession(ref: SessionRef, input: SessionScanInput) {
    if (!input.pickedFiles?.length && !sessionCache.has(input)) {
      const targeted = await readOpencodeSessionsByIds(input.home, [ref.originalSessionId])
      if (targeted !== null && targeted.length > 0) {
        const childrenByParent = new Map<string, OpencodeSession[]>()
        for (const s of targeted) {
          if (s.messages.length === 0 || !s.parentId) continue
          const children = childrenByParent.get(s.parentId) ?? []
          children.push(s)
          childrenByParent.set(s.parentId, children)
        }
        const found = targeted.find((s) => s.id === ref.originalSessionId) ?? targeted[0]
        return buildOpencodeConversationTree(found, childrenByParent).conversation
      }
    }
    const { byLocator, byId, childrenByParent } = await collectSessions(input)
    const found = byLocator.get(ref.locator) ?? byId.get(ref.originalSessionId)
    if (!found) {
      // Empty shell rather than throwing — keeps a multi-import batch resilient.
      return opencodeToConversation({
        id: ref.originalSessionId,
        title: "OpenCode session",
        createdAt: Date.now(),
        updatedAt: Date.now(),
        messages: [],
      })
    }
    return buildOpencodeConversationTree(found, childrenByParent).conversation
  },
  async parseGraph(ref: SessionRef, input: SessionScanInput) {
    const { byLocator, byId, childrenByParent } = await collectSessions(input)
    const found = byLocator.get(ref.locator) ?? byId.get(ref.originalSessionId)
    const { conversation, selectedById } = found
      ? buildOpencodeConversationTree(found, childrenByParent)
      : {
          conversation: await this.parseSession(ref, input),
          selectedById: new Map<string, OpencodeSession>(),
        }
    const graph = buildImportedSessionGraph(conversation, {
      sourceRuntime: this.id,
      sourceVersion: this.verifiedVersion,
      verifiedAt: this.verifiedAt,
      importFidelity: this.codec?.importFidelity ?? "structured",
      codec: this.codec,
    })
    for (const node of graph.nodes) {
      const nativeId = node.conversation.session.id.replace(/^import:opencode:/, "")
      const native = selectedById.get(nativeId) ?? byId.get(nativeId)
      if (!native) continue
      const state = readOpencodeSession(native)
      if (state.tasks.length > 0) node.session.tasks = state.tasks
      if (state.history.length > 0) node.session.history = state.history
      if (state.recordedEvents.length > 0) node.session.recordedEvents = state.recordedEvents
      node.loss.losses.push(...state.losses.map((loss) => ({ ...loss })))
    }
    return refreshImportedSessionGraphRevision(graph)
  },
}
