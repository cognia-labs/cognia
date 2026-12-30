// Public surface for the external-agent session-history import subsystem.
// See ADR-0062.

import { buildHandoffContext } from "@/lib/chat/handoff-context"
import { applyImported } from "@/lib/data/import-registry"
import type { ImportedConversation } from "@/lib/data/importers/types"
import { activeDatabaseName, captureDatabaseScope, getDb } from "@/lib/db/schema"
import { resolveHome } from "@/lib/memory/external/home"
import { resolveVendorRoots } from "@/lib/agent-roots"
import { getRuntimeTargetScopeKey } from "@/lib/runtime/runtime-target-context"
import { readPiConfiguredSessionDir } from "./adapters/pi"
import { realSessionFs, recordFailedReads, unseenPaths } from "./fs"
import { everyBudget, mapBounded } from "./pacing"
import { buildImportedSessionGraph } from "./graph"
import { getSessionSource, getSessionSources } from "./registry"
import { normalizePickedSessionFiles } from "./scan"
import { importedSessionId } from "./to-parts"
import type {
  AgentSessionSourceAdapter,
  ImportedSessionGraphNode,
  ImportOptions,
  SessionRef,
  SessionImportFailure,
  SessionScanInput,
  SessionSummary,
} from "./types"
import type {
  CanonicalSessionLifecycleStatus,
  CanonicalSession,
} from "@cognia/agent-config-types/canonical-session"

/**
 * Default number of sessions parsed+persisted per transaction. Bounds peak
 * memory and transaction size for a large "import everything" run, instead of
 * buffering the whole selection and writing it in one giant `rw` transaction.
 */
export const DEFAULT_IMPORT_CHUNK = 25
const DEFAULT_IMPORT_MESSAGE_BUDGET = 2_000
const DEFAULT_IMPORT_BYTE_BUDGET = 4 * 1024 * 1024
const SCAN_SOURCE_CONCURRENCY = 4

/**
 * In-process write serialization keyed by database name so manual imports and
 * background Live Sync watch writes cannot interleave transactions.
 */
const importWriteLocks = new Map<string, Promise<void>>()

async function withSessionImportWriteLock<T>(lockKey: string, task: () => Promise<T>): Promise<T> {
  const prev = importWriteLocks.get(lockKey) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const chained = prev.then(() => gate)
  importWriteLocks.set(lockKey, chained)
  await prev
  try {
    return await task()
  } finally {
    release()
    if (importWriteLocks.get(lockKey) === chained) {
      importWriteLocks.delete(lockKey)
    }
  }
}

function estimateConversationBytes(conv: ImportedConversation): number {
  let bytes = 512 + (conv.session.branchSeed?.content?.length ?? 0) * 2
  for (const msg of conv.messages) {
    bytes += 128
    for (const part of msg.parts ?? []) {
      const p = part as Record<string, unknown>
      if (typeof p.text === "string") bytes += p.text.length * 2
      else bytes += 256
    }
  }
  return bytes
}

// Keep each picked corpus isolated for both listing and the later graph parse.
// The input object also owns adapters' run-scoped caches.
const pickedSourceInputs = new WeakMap<SessionScanInput, Map<string, SessionScanInput>>()

export function attributePickedFiles(input: SessionScanInput, sourceIds: string[]): void {
  if (!input.pickedFiles) return
  input.pickedFiles = normalizePickedSessionFiles(input.pickedFiles)
  if (sourceIds.length < 2) return
  const sources = sourceIds.map(getSessionSource).filter((source) => source !== undefined)
  const scoped = new Map<string, SessionScanInput>(
    sourceIds.map((id) => [id, { ...input, pickedFiles: [] }])
  )
  for (const file of input.pickedFiles) {
    const verdicts = sources.map((source) => ({ source, verdict: source.detect([file]) }))
    const match = verdicts.find((entry) => entry.verdict === "match")
    const auxiliary = /\/(?:teams|tasks)\//.test(file.path.replace(/\\/g, "/"))
    if (!match && auxiliary && scoped.has("claude-code")) {
      // Weak vendor names in task descriptions must not steal enrichment files.
      scoped.get("claude-code")!.pickedFiles!.push(file)
    } else {
      const owner = match ?? verdicts.find((entry) => entry.verdict === "maybe")
      if (owner) scoped.get(owner.source.id)!.pickedFiles!.push(file)
    }
  }
  pickedSourceInputs.set(input, scoped)
}

function inputForSource(input: SessionScanInput, sourceId: string): SessionScanInput {
  return pickedSourceInputs.get(input)?.get(sourceId) ?? input
}

function attachedStatusFromLifecycle(
  status: CanonicalSessionLifecycleStatus | undefined
): "staged" | "running" | "completed" | "interrupted" {
  if (status === "running") return "running"
  if (status === "completed") return "completed"
  if (status === "failed" || status === "cancelled" || status === "interrupted") {
    return "interrupted"
  }
  return "staged"
}

function canonicalStateFromSession(
  session: CanonicalSession
): NonNullable<ImportedConversation["session"]["importCanonicalState"]> {
  return {
    ...(session.permissions ? { permissions: session.permissions } : {}),
    ...(session.checkpoints ? { checkpoints: session.checkpoints } : {}),
    ...(session.tasks ? { tasks: session.tasks } : {}),
    ...(session.plans ? { plans: session.plans } : {}),
    ...(session.goals ? { goals: session.goals } : {}),
    ...(session.history ? { history: session.history } : {}),
    ...(session.interAgentMessages ? { interAgentMessages: session.interAgentMessages } : {}),
    ...(session.recordedEvents ? { recordedEvents: session.recordedEvents } : {}),
  }
}

export {
  registerSessionSource,
  unregisterSessionSourcesByPlugin,
  getSessionSources,
  getSessionSource,
  detectSourceForFiles,
  detectSourcesForFiles,
  detectSourceForPath,
  getAcceptedPickerExtensions,
  getPickerOnlySources,
  __resetDynamicSessionSourcesForTesting,
} from "./registry"
export { realSessionFs, walkFiles } from "./fs"
export { buildExternalSessionSupportMatrix } from "./support-matrix"
export type {
  AgentSessionSourceAdapter,
  PickedSessionFile,
  SessionFs,
  SessionRef,
  SessionScanInput,
  SessionSummary,
  ImportedConversation,
  ImportOptions,
  ImportPhase,
  ImportProgress,
  ImportedSessionGraph,
  ImportedSessionGraphNode,
  SessionImportDetail,
  SessionImportFailure,
} from "./types"

/**
 * Build the scan input, resolving the real fs + home + vendor roots unless
 * overridden. The roots carry `$CLAUDE_CONFIG_DIR` / `$CODEX_HOME` / `$XDG_*`
 * (see `lib/agent-roots/`), which the renderer cannot read on its own, and the
 * session directory of Pi's own settings, which every caller has to share: a
 * directory that is listed but not watched misses each change made in it.
 */
export async function resolveScanInput(
  partial: Partial<SessionScanInput> = {}
): Promise<SessionScanInput> {
  const fs = recordFailedReads(partial.fs ?? realSessionFs())
  const home = partial.home ?? (await resolveHome()) ?? ""
  // Local desktop history reads run against this machine's `session_import_fs`,
  // so always resolve local vendor roots instead of a paired remote Host's.
  const roots = partial.roots ?? (await resolveVendorRoots({ local: true }))
  const pickedFiles = partial.pickedFiles
    ? normalizePickedSessionFiles(partial.pickedFiles)
    : undefined
  const piConfiguredSessionDir = pickedFiles
    ? undefined
    : await readPiConfiguredSessionDir(fs, home, roots)
  return {
    fs,
    home,
    roots: piConfiguredSessionDir ? { ...roots, piConfiguredSessionDir } : roots,
    pickedFiles,
  }
}

/** One source's sessions, with what the scan is entitled to say about the rest. */
export interface SourceListing {
  summaries: SessionSummary[]
  /**
   * Every file, directory and store behind this source was read. Without it, a
   * session missing from `summaries` may only be hidden behind one that was
   * not, so nothing may be concluded from its absence.
   */
  complete: boolean
  /** Paths the scan expected and did not find. Nothing beneath one was looked at. */
  missing: string[]
}

/**
 * List one source and say whether the listing is complete. Rejects when the
 * source could not be listed at all.
 */
export async function listSource(
  source: AgentSessionSourceAdapter,
  input: SessionScanInput
): Promise<SourceListing> {
  const scoped = inputForSource(input, source.id)
  // Picked files are whatever the user chose; they say nothing about the
  // sessions they did not.
  if (scoped.pickedFiles) {
    return {
      summaries: scoped.pickedFiles.length === 0 ? [] : await source.listSessions(scoped),
      complete: false,
      missing: [],
    }
  }
  const fs = recordFailedReads(scoped.fs)
  const summaries = await source.listSessions(fs === scoped.fs ? scoped : { ...scoped, fs })
  const { unread, missing } = await unseenPaths(fs, source.scanRoots(input.home, input.roots))
  return { summaries, complete: unread.length === 0, missing }
}

/** List sessions for one source. Returns [] for an unknown source id. */
export async function listSessionsForSource(
  sourceId: string,
  input: SessionScanInput
): Promise<SessionSummary[]> {
  const source = getSessionSource(sourceId)
  return source ? (await listSource(source, input)).summaries : []
}

/** A source that threw during a scan, surfaced instead of silently swallowed. */
export interface SessionScanError {
  sourceId: string
  message: string
}

export interface ScanAllSourcesOptions {
  /** Called progressively as each source finishes scanning. */
  onSourceComplete?: (chunk: {
    sourceId: string
    summaries: SessionSummary[]
    error?: SessionScanError
  }) => void
}

/**
 * Scan every registered source with bounded concurrency, returning the
 * summaries AND per-source failures (a failing source must not sink the whole
 * scan, and callers can render progressive results via `onSourceComplete`, A21).
 * `listings` holds every source that could be listed, by id.
 */
export async function scanAllSources(
  input: SessionScanInput,
  opts: ScanAllSourcesOptions = {}
): Promise<{
  summaries: SessionSummary[]
  errors: SessionScanError[]
  listings: Map<string, SourceListing>
}> {
  const summaries: SessionSummary[] = []
  const errors: SessionScanError[] = []
  const listings = new Map<string, SourceListing>()
  const sources = getSessionSources()
  await mapBounded(sources, SCAN_SOURCE_CONCURRENCY, async (source) => {
    try {
      const listing = await listSource(source, input)
      listings.set(source.id, listing)
      summaries.push(...listing.summaries)
      opts.onSourceComplete?.({ sourceId: source.id, summaries: listing.summaries })
    } catch (err) {
      const error: SessionScanError = {
        sourceId: source.id,
        message: err instanceof Error ? err.message : String(err),
      }
      errors.push(error)
      opts.onSourceComplete?.({ sourceId: source.id, summaries: [], error })
    }
  })
  summaries.sort((a, b) => b.updatedAt - a.updatedAt)
  return { summaries, errors, listings }
}

/** List sessions across every registered source (scan mode). */
export async function listAllSessions(input: SessionScanInput): Promise<SessionSummary[]> {
  return (await scanAllSources(input)).summaries
}

/**
 * Parse ONE ref to its top-level conversations: the main thread plus any nested
 * subagent transcripts (ADR-0062), each stamped with `projectId`. Returns [] for
 * an unknown source, a parse failure, or an empty transcript.
 */
async function parseRefConversations(
  ref: SessionRef,
  input: SessionScanInput,
  projectId?: string,
  singleFile = false
): Promise<{
  conversations: ImportedConversation[]
  canonicalNodes: ImportedSessionGraphNode[]
  failure?: SessionImportFailure
}> {
  const source = getSessionSource(ref.sourceId)
  if (!source)
    return {
      conversations: [],
      canonicalNodes: [],
      failure: { ref, code: "source-unavailable" },
    }
  try {
    input = inputForSource(input, ref.sourceId)
    const richGraph = source.parseGraph
      ? await source.parseGraph(ref, input, { singleFile })
      : undefined
    const conv = richGraph ? undefined : await source.parseSession(ref, input)
    const legacyGraph = conv
      ? buildImportedSessionGraph(conv, {
          sourceRuntime: source.id,
          sourceVersion: source.verifiedVersion,
          verifiedAt: source.verifiedAt,
          // Read only when there is no codec — and a source with no codec has
          // no declared fidelity either, so this is always "summary-only".
          // The one intended downgrade for a legacy `parseSession` adapter is
          // applied once, per node, on `node.loss.fidelity` just below;
          // re-deriving it here decided nothing and risked downgrading twice.
          importFidelity: source.codec?.importFidelity ?? "summary-only",
          codec: source.codec,
        })
      : undefined
    if (legacyGraph) {
      for (const node of legacyGraph.nodes) {
        const fidelity =
          node.loss.fidelity === "native-exact"
            ? "structured"
            : node.loss.fidelity === "structured"
              ? "contextual"
              : node.loss.fidelity === "contextual"
                ? "summary-only"
                : node.loss.fidelity
        node.loss.fidelity = fidelity
        node.session.header.importFidelity = fidelity
        node.loss.losses.push({
          path: "graph.relationships",
          kind: "summarized",
          detail: "Legacy parseSession adapter does not expose a source session graph.",
        })
      }
    }
    const graph = richGraph ?? legacyGraph
    const conversations = graph?.nodes.map((node) => node.conversation) ?? []
    const canonicalNodes = graph?.nodes ?? []
    const canonicalSessionIds = new Map(
      canonicalNodes.map((node) => [
        node.session.header.canonicalSessionId,
        node.conversation.session.id,
      ])
    )
    const graphRootSessionId = graph
      ? canonicalSessionIds.get(graph.rootCanonicalSessionId)
      : undefined
    // Stamp the originating adapter id. The session id encodes it, but a plugin
    // source id may itself contain a colon, so `import:<source>:<originalId>`
    // cannot be parsed back apart — and the UI needs to name the agent a
    // conversation came from.
    for (const conversation of conversations) {
      conversation.session.importSource = source.id
      conversation.session.importSourceLabel = source.displayName
      conversation.session.importOwnership ??= "source-mirror"
      if (graph?.sourceVersion) conversation.session.importSourceVersion = graph.sourceVersion
      if (graph?.sourceRevision) conversation.session.importSourceRevision = graph.sourceRevision
      if (graphRootSessionId) conversation.session.importGraphRootId = graphRootSessionId
      if (projectId) {
        conversation.session.projectId = projectId
      }
      for (const message of conversation.messages) {
        if (projectId) message.projectId = projectId
        message.metadata = { ...message.metadata, importSourceOwned: true }
      }
    }

    for (const node of canonicalNodes) {
      const { header } = node.session
      const target = node.conversation.session
      if (header.runtimeBinding) target.importRuntimeBinding = header.runtimeBinding
      target.importCanonicalState = canonicalStateFromSession(node.session)
      if (target.kind !== "subagent" && header.lineage?.kind !== "subagent") {
        // Historical state is reference context only. Never restore permissions
        // or start imported tasks/goals merely because their records exist.
        const {
          permissions: _permissions,
          recordedEvents: _events,
          ...state
        } = target.importCanonicalState
        const activeMessages = node.conversation.messages.filter(
          (message) => message.metadata?.contextCleared !== true
        )
        const context = buildHandoffContext(activeMessages, {
          maxChars: 12_000,
          state: Object.values(state).some((entries) => entries?.length) ? state : undefined,
        })
        if (context.text) target.branchSeed = { kind: "transcript", content: context.text }
        else target.branchSeed = undefined
        for (const loss of context.losses) {
          node.loss.losses.push({
            path: `continuation.${loss.messageId}`,
            kind: "summarized",
            detail: loss.detail,
          })
        }
      }
      target.importLossReport = node.loss
      if (header.lineage) {
        target.importRelation = header.lineage
        const parentId = header.lineage.parentCanonicalSessionId
          ? canonicalSessionIds.get(header.lineage.parentCanonicalSessionId)
          : undefined
        if (parentId) target.parentSessionId = parentId
        if (header.lineage.kind === "subagent") target.kind = "subagent"
        if (
          parentId &&
          (header.lineage.kind === "background" || header.lineage.kind === "team-member")
        ) {
          const lifecycle = header.lifecycle
          const task = header.lineage.taskId
            ? node.session.tasks?.find((candidate) => candidate.taskId === header.lineage?.taskId)
            : node.session.tasks?.find((candidate) => candidate.summary)
          const createdAt = Date.parse(lifecycle?.startedAt ?? header.createdAt) || Date.now()
          const updatedAt =
            Date.parse(lifecycle?.updatedAt ?? lifecycle?.endedAt ?? header.updatedAt) || createdAt
          const completedAt = Date.parse(lifecycle?.endedAt ?? header.updatedAt) || updatedAt
          target.attachedChild = {
            parentSessionId: parentId,
            lifecycleOwnerSessionId: parentId,
            context: { mode: "none" },
            workspace: "shared",
            status: attachedStatusFromLifecycle(lifecycle?.status),
            createdAt,
            updatedAt,
            ...(task?.summary
              ? {
                  result: {
                    summary: task.summary,
                    completedAt,
                  },
                }
              : {}),
          }
          target.kind = "resource-workbench"
          target.visibility = "embedded"
          target.surfaceBinding = { kind: "session", sessionId: parentId }
        }
      }
      if (header.lifecycle) target.importLifecycle = header.lifecycle
    }

    // Graph nodes are meaningful even with no chat turns when a background task
    // is pending/failed and carries lifecycle/task/plan/goal/checkpoint state.
    // Empty initialization/mode-only nodes with neither turns nor structured
    // task/lifecycle state are excluded so zero-message ghost sessions are not
    // created while still preserving canonical loss projections.
    const hasGraphState = (conversation: ImportedConversation) => {
      const s = conversation.session
      const state = s.importCanonicalState
      return Boolean(
        s.importLifecycle ||
        state?.tasks?.length ||
        state?.plans?.length ||
        state?.goals?.length ||
        state?.checkpoints?.length
      )
    }
    const importable = richGraph
      ? conversations.filter(
          (conversation) => conversation.messages.length > 0 || hasGraphState(conversation)
        )
      : conversations.filter((conversation) => conversation.messages.length > 0)
    if (importable.length === 0) return { conversations: [], canonicalNodes }
    return {
      conversations: importable.map((conversation) => ({
        session: conversation.session,
        messages: conversation.messages,
      })),
      canonicalNodes,
    }
  } catch (error) {
    return {
      conversations: [],
      canonicalNodes: [],
      failure: {
        ref,
        code: "parse-failed",
        message: error instanceof Error ? error.message : String(error),
      },
    }
  }
}

/**
 * Parse the given session refs to conversations. `projectId` stamps the active
 * workspace onto every imported session/message. Failing refs are skipped.
 */
export async function parseSessions(
  refs: SessionRef[],
  input: SessionScanInput,
  projectId?: string
): Promise<ImportedConversation[]> {
  const conversations: ImportedConversation[] = []
  for (const ref of refs) {
    const parsed = await parseRefConversations(ref, input, projectId)
    conversations.push(...parsed.conversations)
  }
  return conversations
}

/**
 * Parse + persist, streamed. Parses one ref at a time and flushes to Dexie every
 * `chunkSize` sessions (default {@link DEFAULT_IMPORT_CHUNK}) so a large "import
 * everything" run never buffers the whole selection nor writes it in one giant
 * transaction. Reports `parsing`/`writing` progress and honors an `AbortSignal`
 * between refs and before each flush — aborting keeps the work already persisted
 * (ids are idempotent + merge-guarded). Returns the total counts written.
 */
/**
 * Fold one converted conversation's loss report into the per-source aggregate
 * the import returns (ADR-0090), which the fidelity report shows.
 */
function foldCanonicalLoss(
  conversion: import("./codec-types").SessionCodecConversion,
  aggregate: Record<
    string,
    import("@cognia/agent-config-types/canonical-session").SessionLossReport
  >,
  sourceId: string
): void {
  const { loss } = conversion
  const bucket = (aggregate[sourceId] ??= { fidelity: loss.fidelity, losses: [] })
  bucket.losses.push(...loss.losses)
}

/**
 * Where each session of this import was read. Keyed by session, not by the ref
 * being parsed: a rollout's parse also yields its parents and children, and
 * those are read from files of their own.
 */
function sessionLocators(refs: readonly SessionRef[]): Map<string, string> {
  return new Map(
    refs.flatMap((ref) =>
      ref.originalSessionId
        ? [[importedSessionId(ref.sourceId, ref.originalSessionId), ref.locator] as const]
        : []
    )
  )
}

export async function importSessions(
  refs: SessionRef[],
  input: SessionScanInput,
  projectId?: string,
  opts: ImportOptions = {}
): Promise<{
  sessions: number
  messages: number
  /** Per-source conversion fidelity of THIS import (codec-declaring sources only). */
  lossBySource: Record<
    string,
    import("@cognia/agent-config-types/canonical-session").SessionLossReport
  >
  /** Session-level provenance and fidelity; unlike lossBySource this preserves graph identity. */
  details: import("./types").SessionImportDetail[]
  failures?: SessionImportFailure[]
}> {
  const {
    signal,
    onProgress,
    chunkSize = DEFAULT_IMPORT_CHUNK,
    singleFile,
    conflictStrategy,
    maxMessagesPerChunk = DEFAULT_IMPORT_MESSAGE_BUDGET,
    maxBytesPerChunk = DEFAULT_IMPORT_BYTE_BUDGET,
  } = opts
  const total = refs.length
  const size = Math.max(1, chunkSize)
  const sourceSnapshotAt = Date.now()

  // Pin the active account database & runtime target scope at import start so
  // mid-import account switches can never split one import across two DBs.
  const pinnedRuntimeScope = getRuntimeTargetScopeKey()
  let pinnedDb: ReturnType<typeof getDb> | undefined
  let pinnedDbScope: ReturnType<typeof captureDatabaseScope> | undefined
  if (activeDatabaseName() !== null) {
    try {
      pinnedDb = getDb()
      pinnedDbScope = captureDatabaseScope()
    } catch {
      // Pure unit tests with a mocked `applyImported` and no initialized Dexie
      // runtime fall through without a live DB handle.
    }
  }
  const lockKey = pinnedDb?.name ?? "default"

  let sessions = 0
  let messages = 0
  let buffer: ImportedConversation[] = []
  let bufferedMessages = 0
  let bufferedBytes = 0
  let parsed = 0
  let flushed = 0
  const lossBySource: Record<
    string,
    import("@cognia/agent-config-types/canonical-session").SessionLossReport
  > = {}
  const details: import("./types").SessionImportDetail[] = []
  const failures: SessionImportFailure[] = []
  const locators = sessionLocators(refs)

  const assertScopeUnchanged = (): void => {
    pinnedDbScope?.assertActive()
    if (getRuntimeTargetScopeKey() !== pinnedRuntimeScope) {
      throw new Error("Active runtime target changed during session import")
    }
  }

  const flush = async () => {
    if (buffer.length === 0) return
    assertScopeUnchanged()
    const batch = buffer
    buffer = []
    bufferedMessages = 0
    bufferedBytes = 0
    const applyOpts =
      pinnedDb || singleFile || conflictStrategy
        ? {
            ...(pinnedDb ? { db: pinnedDb } : {}),
            ...(pinnedDbScope ? { expectedScope: pinnedDbScope } : {}),
            ...(singleFile ? { partialGraph: true } : {}),
            ...(conflictStrategy ? { conflictStrategy } : {}),
            sourceSnapshotAt,
            shouldContinue: () =>
              (pinnedDbScope ? pinnedDbScope.isActive() : true) &&
              getRuntimeTargetScopeKey() === pinnedRuntimeScope,
          }
        : undefined
    const counts = await withSessionImportWriteLock(lockKey, () =>
      applyOpts ? applyImported(batch, applyOpts) : applyImported(batch)
    )
    sessions += counts.sessions
    messages += counts.messages
    flushed = parsed
    onProgress?.({ phase: "writing", done: flushed, total })
  }

  // Corpus-cached adapters make the per-ref stretch mostly synchronous graph
  // work — a resolved-promise await never reaches a paint. Yield on a time
  // budget so progress ticks and input handling stay alive over a long run.
  const budget = everyBudget()
  for (const ref of refs) {
    if (signal?.aborted) break
    assertScopeUnchanged()
    await budget()
    if (signal?.aborted) break
    const parsedRef = await parseRefConversations(ref, input, projectId, singleFile)
    // Check abort AFTER the async parse returns so a cancelled in-flight read
    // never appends new writes to the buffer or Dexie.
    if (signal?.aborted) break
    assertScopeUnchanged()
    if (parsedRef.failure) failures.push(parsedRef.failure)
    const conversations = parsedRef.conversations
    if (!parsedRef.failure && conversations.length === 0) {
      failures.push({ ref, code: "empty-transcript" })
    }
    for (const conv of conversations) {
      const { session } = conv
      if (input.pickedFiles) {
        // A picked file can be a copy from anywhere; the source does not keep it.
        delete session.importLocator
      } else {
        session.importLocator ??=
          locators.get(session.id) ??
          // A single-file ref carries no id: its session is the graph's root.
          (!ref.originalSessionId && session.id === session.importGraphRootId
            ? ref.locator
            : undefined)
      }
      buffer.push(conv)
      bufferedMessages += conv.messages.length
      bufferedBytes += estimateConversationBytes(conv)
    }
    // Canonical fidelity (top-level conversation only; nested subagent
    // transcripts are the parent's loss entry, not sessions of their own).
    const source = getSessionSource(ref.sourceId)
    if (parsedRef.canonicalNodes.length > 0) {
      for (const node of parsedRef.canonicalNodes) {
        foldCanonicalLoss(node, lossBySource, ref.sourceId)
        const { header } = node.session
        details.push({
          sourceId: ref.sourceId,
          canonicalSessionId: header.canonicalSessionId,
          ...(header.title ? { title: header.title } : {}),
          ...(header.source?.version ? { sourceVersion: header.source.version } : {}),
          ...(header.source?.revision ? { sourceRevision: header.source.revision } : {}),
          ...(header.runtimeBinding ? { runtimeBinding: header.runtimeBinding } : {}),
          ...(header.lineage ? { lineage: header.lineage } : {}),
          ...(header.lifecycle ? { lifecycle: header.lifecycle } : {}),
          loss: node.loss,
        })
      }
    } else if (source?.codec) {
      for (const conversation of conversations) {
        const conversion = source.codec.toCanonical(conversation)
        foldCanonicalLoss(conversion, lossBySource, ref.sourceId)
        const { header } = conversion.session
        details.push({
          sourceId: ref.sourceId,
          canonicalSessionId: header.canonicalSessionId,
          ...(header.title ? { title: header.title } : {}),
          ...(header.source?.version ? { sourceVersion: header.source.version } : {}),
          ...(header.source?.revision ? { sourceRevision: header.source.revision } : {}),
          ...(header.runtimeBinding ? { runtimeBinding: header.runtimeBinding } : {}),
          ...(header.lineage ? { lineage: header.lineage } : {}),
          ...(header.lifecycle ? { lifecycle: header.lifecycle } : {}),
          loss: conversion.loss,
        })
      }
    }
    parsed += 1
    onProgress?.({ phase: "parsing", done: parsed, total })
    // Chunk by ref count AND message/byte budgets so one huge session flushes
    // promptly without ballooning a single Dexie transaction.
    if (
      parsed - flushed >= size ||
      bufferedMessages >= maxMessagesPerChunk ||
      bufferedBytes >= maxBytesPerChunk
    ) {
      await flush()
    }
  }
  // Persist work already parsed and buffered BEFORE cancellation; any in-flight
  // parse that completed after abort was discarded above.
  await flush()
  return { sessions, messages, lossBySource, details, ...(failures.length ? { failures } : {}) }
}
