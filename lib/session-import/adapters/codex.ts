// OpenAI Codex CLI session-history source.
//
// The rollout format itself is read by `@cognia/agent-codex/history`
// (ADR-0217): this module owns only what the host decides — where rollouts
// live (`<codexHome>/sessions/…`, with `codexHome` resolved in Rust and
// delivered through `SessionScanInput.roots`, because the renderer cannot read
// environment variables), how the corpus is read and budgeted, and how a
// parsed rollout becomes app rows and an imported session graph.

import { joinPath } from "@/lib/agents/instructions/paths"
import { presetIdsForSessionSource } from "@/lib/agent-ecosystem/runtime-link"
import type { ImportedConversation } from "@/lib/data/importers/types"
import type { StoredMessage } from "@cognia/agent-config-types"
import { redactText } from "@cognia/redact"
import type { HistoryReaderHost, ParsedHistorySession } from "@cognia/agent-contracts/history"
import {
  CODEX_HISTORY_FORMAT,
  dedupeCodexRolloutPaths,
  detectCodexRollouts,
  isCodexRolloutFileName,
  parseCodexRollout as readCodexRollout,
  parseCodexRolloutAsync as readCodexRolloutAsync,
  summarizeCodexRollout,
} from "@cognia/agent-codex/history"
import { codexCodec } from "@/lib/session-import/codecs/codex-codec"
import { findPickedFile, pickedFileLocator } from "../scan"
import { walkFiles } from "../fs"
import { everyBudget, mapBounded } from "../pacing"
import { buildImportedSessionGraph, refreshImportedSessionGraphRevision } from "../graph"
import { historyMessagesToStored, historySummaryToSessionSummary } from "../history-to-stored"
import { buildSession, importedSessionId } from "../to-parts"
import type {
  AgentSessionSourceAdapter,
  PickedSessionFile,
  SessionRef,
  SessionScanInput,
  SessionSummary,
} from "../types"

/** A parsed rollout with its transcript already mapped to app rows. */
type ParsedSession = Omit<ParsedHistorySession, "messages"> & { messages: StoredMessage[] }

/** Diagnostics a reader keeps are passed through the app's PII redactor. */
const readerHost: HistoryReaderHost = { redactText: (text) => redactText(text).redacted }

export function parseCodexRollout(
  content: string,
  locatorId: string,
  projectId?: string
): ParsedSession {
  const parsed = readCodexRollout(content, locatorId, readerHost)
  return {
    ...parsed,
    messages: historyMessagesToStored(
      importedSessionId(parsed.sourceId, parsed.originalSessionId),
      parsed.messages,
      projectId
    ),
  }
}

async function parseCodexRolloutYielding(
  content: string,
  locatorId: string,
  projectId?: string
): Promise<ParsedSession> {
  const parsed = await readCodexRolloutAsync(content, locatorId, readerHost, everyBudget())
  return {
    ...parsed,
    messages: historyMessagesToStored(
      importedSessionId(parsed.sourceId, parsed.originalSessionId),
      parsed.messages,
      projectId
    ),
  }
}

export function summarizeCodexFile(content: string, locator: string): SessionSummary | null {
  const summary = summarizeCodexRollout(content, locator)
  return summary ? historySummaryToSessionSummary(summary, locator) : null
}

function toConversation(parsed: ParsedSession, projectId?: string): ImportedConversation {
  const id = importedSessionId("codex", parsed.originalSessionId)
  const session = buildSession({
    id,
    projectId,
    title: parsed.title,
    model: parsed.model,
    workingDir: parsed.cwd,
    createdAt: parsed.createdAt,
    updatedAt: parsed.updatedAt,
    seedMessages: parsed.messages,
    kind: parsed.relationKind === "subagent" ? "subagent" : "direct",
    suppressSeed: parsed.relationKind === "subagent",
  })
  session.importRuntimeBinding = {
    // The ecosystem's primary preset, from the runtime catalog; native resume
    // widens it to every runtime that reads the same session store.
    presetId: presetIdsForSessionSource(CODEX_HISTORY_FORMAT.sourceId)[0],
    nativeSessionId: parsed.originalSessionId,
    cwd: parsed.cwd,
    resumeMethod: "cli",
    verifiedAt: codexSessionSource.verifiedAt,
  }
  if (parsed.relationKind && parsed.parentNativeSessionId) {
    session.parentSessionId = importedSessionId("codex", parsed.parentNativeSessionId)
    session.importRelation = {
      kind: parsed.relationKind,
      parentNativeSessionId: parsed.parentNativeSessionId,
    }
  }
  if (parsed.lifecycle) session.importLifecycle = parsed.lifecycle
  return { session, messages: parsed.messages }
}

async function readRolloutContent(ref: SessionRef, input: SessionScanInput): Promise<string> {
  if (input.pickedFiles?.length) {
    return findPickedFile(input.pickedFiles, ref.locator)?.content ?? ""
  }
  return input.fs.readTextFile(ref.locator)
}

/**
 * In-flight rollout reads during scanning / connected-component parsing —
 * same IPC-latency overlap as `SCAN_READ_LANES` in `scan.ts`.
 */
const CORPUS_READ_LANES = 8

interface CodexSummaryIndex {
  summaries: SessionSummary[]
  byLocator: Map<string, SessionSummary>
  byId: Map<string, SessionSummary[]>
  childrenByParentId: Map<string, SessionSummary[]>
}

function addSummaryToIndex(index: CodexSummaryIndex, summary: SessionSummary): void {
  if (index.byLocator.has(summary.ref.locator)) return
  index.summaries.push(summary)
  index.byLocator.set(summary.ref.locator, summary)
  const idGroup = index.byId.get(summary.ref.originalSessionId) ?? []
  idGroup.push(summary)
  index.byId.set(summary.ref.originalSessionId, idGroup)
  if (summary.parentNativeSessionId) {
    const children = index.childrenByParentId.get(summary.parentNativeSessionId) ?? []
    children.push(summary)
    index.childrenByParentId.set(summary.parentNativeSessionId, children)
  }
}

function buildSummaryIndex(summaries: SessionSummary[]): CodexSummaryIndex {
  const index: CodexSummaryIndex = {
    summaries: [],
    byLocator: new Map(),
    byId: new Map(),
    childrenByParentId: new Map(),
  }
  for (const summary of summaries) addSummaryToIndex(index, summary)
  return index
}

async function scanCodexSummaries(input: SessionScanInput): Promise<SessionSummary[]> {
  const summaries: SessionSummary[] = []
  const budget = everyBudget()

  if (input.pickedFiles?.length) {
    for (let index = 0; index < input.pickedFiles.length; index += 1) {
      const file = input.pickedFiles[index]!
      if (!isCodexRolloutFileName(file.name)) continue
      await budget()
      const locator = pickedFileLocator(file, index, input.pickedFiles)
      const summary = summarizeCodexFile(file.content, locator)
      if (summary) summaries.push(summary)
    }
    return summaries.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  const rawPaths: string[] = []
  for (const root of codexSessionSource.scanRoots(input.home, input.roots)) {
    rawPaths.push(...(await walkFiles(input.fs, root, isCodexRolloutFileName)))
  }
  // Drop `.jsonl.zst` siblings when a plain `.jsonl` copy already exists (A19).
  const files = dedupeCodexRolloutPaths(rawPaths)
  const scanned = await mapBounded(files, CORPUS_READ_LANES, async (file) => {
    await budget()
    try {
      const content = await input.fs.readTextFile(file)
      return summarizeCodexFile(content, file)
    } catch {
      return null
    }
  })
  for (const summary of scanned) {
    if (summary) summaries.push(summary)
  }
  return summaries.sort((a, b) => b.updatedAt - a.updatedAt)
}

const codexSummaryCache = new WeakMap<SessionScanInput, Promise<CodexSummaryIndex>>()
const codexParsedLocatorCache = new WeakMap<SessionScanInput, Map<string, Promise<ParsedSession>>>()

function loadCodexSummaryIndex(input: SessionScanInput): Promise<CodexSummaryIndex> {
  const cached = codexSummaryCache.get(input)
  if (cached) return cached
  const guarded = scanCodexSummaries(input)
    .then(buildSummaryIndex)
    .catch((error: unknown) => {
      codexSummaryCache.delete(input)
      throw error
    })
  codexSummaryCache.set(input, guarded)
  return guarded
}

function parseCodexLocatorCached(locator: string, input: SessionScanInput): Promise<ParsedSession> {
  let cache = codexParsedLocatorCache.get(input)
  if (!cache) {
    cache = new Map()
    codexParsedLocatorCache.set(input, cache)
  }
  const cached = cache.get(locator)
  if (cached) return cached
  const pending = readRolloutContent({ sourceId: "codex", originalSessionId: "", locator }, input)
    .then((content) => parseCodexRolloutYielding(content, locator))
    .catch((error: unknown) => {
      cache.delete(locator)
      throw error
    })
  cache.set(locator, pending)
  return pending
}

function chooseSummaryVersion(
  candidates: readonly SessionSummary[],
  pinnedLocator?: string
): SessionSummary | undefined {
  if (candidates.length === 0) return undefined
  if (pinnedLocator) {
    const pinned = candidates.find((candidate) => candidate.ref.locator === pinnedLocator)
    if (pinned) return pinned
  }
  return candidates.reduce((best, candidate) =>
    candidate.updatedAt > best.updatedAt ? candidate : best
  )
}

function conversationTree(
  parsed: ParsedSession,
  children: ReadonlyMap<string, ParsedSession[]>,
  visited = new Set<string>()
): ImportedConversation {
  const conversation = toConversation(parsed)
  if (visited.has(parsed.originalSessionId)) return conversation
  visited.add(parsed.originalSessionId)
  const nested = (children.get(parsed.originalSessionId) ?? []).map((child) =>
    conversationTree(child, children, visited)
  )
  if (nested.length > 0) conversation.nested = nested
  return conversation
}

function enrichCodexGraph(
  graph: ReturnType<typeof buildImportedSessionGraph>,
  parsedById: ReadonlyMap<string, ParsedSession>
): void {
  for (const node of graph.nodes) {
    const nativeId = node.session.header.runtimeBinding?.nativeSessionId
    const parsed = nativeId ? parsedById.get(nativeId) : undefined
    if (!parsed) continue
    if (parsed.goals.length > 0) node.session.goals = parsed.goals
    if (parsed.plans.length > 0) node.session.plans = parsed.plans
    if (parsed.tasks.length > 0) node.session.tasks = parsed.tasks
    if (parsed.history.length > 0) node.session.history = parsed.history
    if (parsed.interAgentMessages.length > 0) {
      node.session.interAgentMessages = parsed.interAgentMessages
    }
    if (parsed.recordedEvents.length > 0) node.session.recordedEvents = parsed.recordedEvents
    node.loss.losses.push(...parsed.losses)
  }
}

export const codexSessionSource: AgentSessionSourceAdapter = {
  codec: codexCodec,
  id: CODEX_HISTORY_FORMAT.sourceId,
  displayName: "Codex CLI",
  labelKey: "codex",
  verifiedVersion: CODEX_HISTORY_FORMAT.verifiedVersion,
  verifiedAt: CODEX_HISTORY_FORMAT.verifiedAt,
  acceptedExtensions: [...CODEX_HISTORY_FORMAT.acceptedExtensions],

  // `$CODEX_HOME` relocates the whole tree; `roots` carries it (the renderer
  // can't read env vars — see `lib/agent-roots/`). Include both active and
  // archived Codex rollout directories (A19).
  scanRoots(home, roots) {
    const base = roots?.codexHome || (home ? joinPath(home, ".codex") : "")
    return base ? [joinPath(base, "sessions"), joinPath(base, "archived_sessions")] : []
  },

  detect(files: PickedSessionFile[]) {
    return detectCodexRollouts(files)
  },

  summarizeFile: summarizeCodexFile,

  async listSessions(input: SessionScanInput) {
    // Cache the lightweight summary index on `input` so a subsequent
    // `parseGraph` knows parent/child edges without re-reading unrelated files.
    const index = await loadCodexSummaryIndex(input)
    const nativeIds = new Set(index.summaries.map((summary) => summary.ref.originalSessionId))
    return index.summaries.filter(
      (summary) => !summary.parentNativeSessionId || !nativeIds.has(summary.parentNativeSessionId)
    )
  },

  async parseSession(ref: SessionRef, input: SessionScanInput) {
    const content = await readRolloutContent(ref, input)
    return toConversation(await parseCodexRolloutYielding(content, ref.locator))
  },
  async parseGraph(ref: SessionRef, input: SessionScanInput, opts?: { singleFile?: boolean }) {
    // `singleFile` (fs-watch path): graph just the changed rollout. Children
    // are skipped — their own file events import them — so one append does
    // not cost a full corpus scan+parse.
    if (opts?.singleFile) {
      const singleArtifact = await parseCodexRolloutYielding(
        await readRolloutContent(ref, input),
        ref.locator
      )
      const parsedById = new Map<string, ParsedSession>([
        [singleArtifact.originalSessionId, singleArtifact],
      ])
      const graph = buildImportedSessionGraph(conversationTree(singleArtifact, new Map()), {
        sourceRuntime: this.id,
        sourceVersion: singleArtifact.sourceVersion || this.verifiedVersion,
        verifiedAt: this.verifiedAt,
        importFidelity: this.codec?.importFidelity ?? "structured",
        codec: this.codec,
      })
      enrichCodexGraph(graph, parsedById)
      return refreshImportedSessionGraphRevision(graph)
    }

    // Use the cached lightweight summary index (built during `listSessions` or
    // lazily on demand) so selecting 1 session only reads and parses its own
    // connected component rather than the entire corpus (A22), while always
    // pinning `ref.locator` so duplicate native IDs never resolve to the wrong
    // file version (A02).
    const summaryIndex = await loadCodexSummaryIndex(input)
    const selectedSummary = summaryIndex.byLocator.get(ref.locator)
    let directSelected: ParsedSession | undefined
    if (!selectedSummary) {
      directSelected = await parseCodexLocatorCached(ref.locator, input)
      addSummaryToIndex(summaryIndex, {
        ref: {
          sourceId: "codex",
          originalSessionId: directSelected.originalSessionId,
          locator: ref.locator,
        },
        title: directSelected.title,
        sourceId: "codex",
        messageCount: directSelected.messages.length,
        updatedAt: directSelected.updatedAt,
        cwd: directSelected.cwd,
        sourceVersion: directSelected.sourceVersion,
        relationKind: directSelected.relationKind,
        ...(directSelected.parentNativeSessionId
          ? { parentNativeSessionId: directSelected.parentNativeSessionId }
          : {}),
      })
    }

    // Walk up to the component root using lightweight summaries.
    let rootId = selectedSummary?.ref.originalSessionId ?? directSelected!.originalSessionId
    let rootLocator = selectedSummary?.ref.locator ?? ref.locator
    let parentId = selectedSummary?.parentNativeSessionId ?? directSelected?.parentNativeSessionId
    const seenAncestors = new Set<string>([rootId])
    while (parentId && !seenAncestors.has(parentId)) {
      const parentSummary = chooseSummaryVersion(summaryIndex.byId.get(parentId) ?? [])
      if (!parentSummary) break
      seenAncestors.add(parentSummary.ref.originalSessionId)
      rootId = parentSummary.ref.originalSessionId
      rootLocator = parentSummary.ref.locator
      parentId = parentSummary.parentNativeSessionId
    }

    // Collect only the locators belonging to this connected component (root +
    // descendants), keeping `ref.locator` authoritative for its native ID.
    const componentLocators: string[] = [rootLocator]
    const visitedIds = new Set<string>([rootId])
    const frontier: string[] = [rootId]
    while (frontier.length > 0) {
      const currentId = frontier.shift()!
      const rawChildren = summaryIndex.childrenByParentId.get(currentId) ?? []
      const childGroups = new Map<string, SessionSummary[]>()
      for (const child of rawChildren) {
        const list = childGroups.get(child.ref.originalSessionId) ?? []
        list.push(child)
        childGroups.set(child.ref.originalSessionId, list)
      }
      for (const [childId, candidates] of childGroups) {
        if (visitedIds.has(childId)) continue
        visitedIds.add(childId)
        const chosen = chooseSummaryVersion(candidates, ref.locator)
        if (!chosen) continue
        componentLocators.push(chosen.ref.locator)
        frontier.push(childId)
      }
    }
    if (!componentLocators.includes(ref.locator)) {
      componentLocators.push(ref.locator)
    }

    const parsedComponent = await mapBounded(
      componentLocators,
      CORPUS_READ_LANES,
      async (locator) => {
        if (locator === ref.locator && directSelected) return { locator, parsed: directSelected }
        try {
          return { locator, parsed: await parseCodexLocatorCached(locator, input) }
        } catch {
          return null
        }
      }
    )

    const parsedById = new Map<string, ParsedSession>()
    const children = new Map<string, ParsedSession[]>()
    let selectedParsed: ParsedSession | undefined
    for (const item of parsedComponent) {
      if (!item) continue
      if (item.locator === ref.locator) {
        selectedParsed = item.parsed
      }
      if (item.locator === ref.locator || !parsedById.has(item.parsed.originalSessionId)) {
        parsedById.set(item.parsed.originalSessionId, item.parsed)
      }
    }
    if (!selectedParsed) {
      selectedParsed = await parseCodexLocatorCached(ref.locator, input)
      parsedById.set(selectedParsed.originalSessionId, selectedParsed)
    }
    for (const artifact of parsedById.values()) {
      if (!artifact.parentNativeSessionId) continue
      const siblings = children.get(artifact.parentNativeSessionId) ?? []
      siblings.push(artifact)
      children.set(artifact.parentNativeSessionId, siblings)
    }

    let root = selectedParsed
    const visitedRoot = new Set<string>()
    while (root.parentNativeSessionId && !visitedRoot.has(root.originalSessionId)) {
      visitedRoot.add(root.originalSessionId)
      const parent = parsedById.get(root.parentNativeSessionId)
      if (!parent) break
      root = parent
    }

    const graph = buildImportedSessionGraph(conversationTree(root, children), {
      sourceRuntime: this.id,
      sourceVersion: root.sourceVersion || selectedParsed.sourceVersion || this.verifiedVersion,
      verifiedAt: this.verifiedAt,
      importFidelity: this.codec?.importFidelity ?? "structured",
      codec: this.codec,
    })
    enrichCodexGraph(graph, parsedById)
    return refreshImportedSessionGraphRevision(graph)
  },
}
