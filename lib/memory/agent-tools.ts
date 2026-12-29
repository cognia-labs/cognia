/**
 * The memory module's tool family (ADR-0250 §14 amendment): the deep path of
 * project continuity, `project_history_search` over this workspace's own
 * conversations (`./project-history-tool.ts`).
 *
 * It rides the same switch as the continuity section (`enableProjectContinuity`,
 * off by default) and the same recall policy (memory on, not temporary, this
 * chat and agent allowed to read workspace memory) rather than a second flag:
 * both are the one feature "let this chat see what earlier chats in this
 * workspace established", and a person who has not turned that on should not
 * find a tool that can read every conversation in the workspace. It needs a
 * workspace for the same reason the section does (the scope filter IS the
 * isolation).
 *
 * Calls run host-side: the resident search corpus, the chat result index and
 * Dexie all live here. The runner pre-filters PII per hit, so the relay's
 * output gate is a backstop rather than the gate.
 */

import type { ModuleToolFamily } from "@/lib/modules/manifest-types"
import type { ProjectHistoryEvidence } from "@/lib/chat/history-evidence-registry"
import {
  mergePersonalMarks,
  type PersonalMarkV1,
} from "@cognia/plugin-contract/types/execution/acting-identity"
import { resolveMemoryConfig, type MemoryConfig } from "@cognia/plugin-contract/types/memory/memory"
import {
  readProjectMemoryPolicy,
  resolveAgentMemoryPolicy,
  resolvePersistedAgentMemoryPolicy,
  type ResolvedAgentMemoryPolicy,
} from "./agent-policy"
import {
  projectHistoryToolEntries,
  runProjectHistorySearch,
  type ProjectHistoryToolDeps,
} from "./project-history-tool"

interface PersonalProjectHistoryDeps extends ProjectHistoryToolDeps {
  markEvidence?: (
    evidence: readonly ProjectHistoryEvidence[],
    context: { sessionId: string; executionRunId?: string }
  ) => Promise<void>
}
type ProjectHistoryDepsResolver = () =>
  Promise<PersonalProjectHistoryDeps> | PersonalProjectHistoryDeps

let depsOverride: ProjectHistoryDepsResolver | null = null

/** Inject project-history deps (tests / CLI host). Pass `null` to restore the default. */
export function __setProjectHistoryToolDepsForTesting(fn: ProjectHistoryDepsResolver | null): void {
  depsOverride = fn
}

/**
 * Build the project-history tool's host deps.
 *
 * Reuse the chat-search engine, result index, indexer drain and `@msg:` window
 * formatting. Host source receipts stay beside the reads until the returned
 * evidence determines which marks the consuming run must inherit.
 */
async function resolveProjectHistoryToolDeps(): Promise<PersonalProjectHistoryDeps> {
  if (depsOverride) return depsOverride()
  const [
    { searchChatHistory },
    { drainSearchIndex },
    { searchChatResultPage },
    { formatMessageWindow, readMessageWindowRows },
    { getDb },
  ] = await Promise.all([
    import("@/lib/chat/search/engine"),
    import("@/lib/chat/search/indexer"),
    import("@/lib/db/chat-result-index"),
    import("@/lib/chat/mentions/message-reference"),
    import("@/lib/db/schema"),
  ])
  const db = getDb()
  const messageMarks = new Map<string, PersonalMarkV1[]>()
  const titleMarks = new Map<string, PersonalMarkV1[]>()
  const windowMarks = new Map<string, PersonalMarkV1[]>()
  return {
    // Asked again at the call: the switch may have been turned off since the
    // run was offered the tool.
    isAllowed: async (sessionId) => {
      const { getSettings } = await import("@/lib/db/settings")
      const config = resolveMemoryConfig((await getSettings()).memory)
      return mayReadProjectHistory(
        config,
        await resolvePersistedAgentMemoryPolicy({ config, sessionId })
      )
    },
    markEvidence: async (evidence, context) => {
      if (getDb() !== db) throw new Error("Personal history database changed")
      const marks = mergePersonalMarks(
        ...evidence.flatMap((item) => [
          messageMarks.get(item.messageId),
          item.kind === "message" ? titleMarks.get(item.sessionId) : undefined,
          item.id === `window:${item.messageId}` ? windowMarks.get(item.messageId) : undefined,
        ])
      )
      const { addPersonalMarksToRun } = await import("@/lib/execution/personal-marks")
      await addPersonalMarksToRun(context, marks)
    },
    resolveProjectId: async (sessionId) => {
      const { getSession } = await import("@/lib/db/sessions")
      const session = await getSession(sessionId).catch(() => null)
      const projectId = session?.projectId?.trim()
      return projectId ? projectId : null
    },
    // `backfill: false`: the tool needs the DIRTY queue flushed so a message
    // sent moments ago is findable. Widening coverage into older history is
    // the idle scheduler's job and would make every call pay for a 500-row read.
    drainIndex: async () => {
      await drainSearchIndex(undefined, { backfill: false })
    },
    searchMessages: (query) => searchChatHistory(query),
    searchResults: (query) => searchChatResultPage(query),
    getSessions: (ids) => getDb().sessions.bulkGet(ids as string[]),
    locateMessage: async (messageId) => {
      const row = await getDb().messages.get(messageId)
      return row?.sessionId ?? null
    },
    canReadMessage: async (messageId, context) => {
      const row = await getDb().messages.get(messageId)
      if (!row) return false
      const { preparePersonalHistory } = await import("@/lib/execution/personal-visibility")
      const history = await preparePersonalHistory(context.sessionId, [row], {
        executionRunId: context.executionRunId,
        commitMarks: false,
      })
      if (!history.withheldMessageIds.length)
        messageMarks.set(
          messageId,
          (history.messages[0].metadata as { personalMarks?: PersonalMarkV1[] } | undefined)
            ?.personalMarks ?? []
        )
      return history.withheldMessageIds.length === 0
    },
    readSessionTitle: async (sessionId, context) => {
      const session = await getDb().sessions.get(sessionId)
      if (!session) return "Conversation"
      const { preparePersonalDerivedHistory } = await import("@/lib/execution/personal-visibility")
      const history = await preparePersonalDerivedHistory(
        context.sessionId,
        [{ id: session.id, text: session.title }],
        {
          sessionId,
          executionRunId: context.executionRunId,
          legacyOwnerArtifact: true,
          commitMarks: false,
        }
      )
      if (!history.withheldMessageIds.length)
        titleMarks.set(
          sessionId,
          (history.messages[0] as { metadata?: { personalMarks?: PersonalMarkV1[] } }).metadata
            ?.personalMarks ?? []
        )
      return history.withheldMessageIds.length ? "Conversation" : session.title
    },
    buildWindow: async (input) => {
      // The text-only reference builder drops source identities. Read the same
      // bounded, branch-aware window here and reuse its formatter so the Host
      // can receipt the exact readable messages that make the window.
      const window = await readMessageWindowRows(input.sessionId, input.messageId, input.span)
      if (!window) return null
      const selected = window.rows
      const anchorIndex = window.anchorIndex
      const { preparePersonalHistory } = await import("@/lib/execution/personal-visibility")
      const history = await preparePersonalHistory(input.readerSessionId, selected, {
        executionRunId: input.executionRunId,
        commitMarks: false,
      })
      const formatted = formatMessageWindow(history.messages, anchorIndex)
      if (!formatted) return null
      const withheld = new Set(history.withheldMessageIds)
      // Only the turns the formatted window kept: a neighbour that did not fit
      // the budget never reached the model, so it lends the run no marks.
      windowMarks.set(
        input.messageId,
        mergePersonalMarks(
          ...formatted.included
            .map((index) => history.messages[index]!)
            .filter((row) => !withheld.has(row.id))
            .map(
              (row) =>
                (row.metadata as { personalMarks?: PersonalMarkV1[] } | undefined)?.personalMarks
            )
        )
      )
      return formatted.text
    },
    now: () => Date.now(),
  }
}

/** The same answer the continuity section gets: is this chat reading this workspace's memory? */
function mayReadProjectHistory(config: MemoryConfig, policy: ResolvedAgentMemoryPolicy): boolean {
  return (
    config.enableProjectContinuity &&
    policy.canRecall &&
    policy.readableScopes.includes("workspace")
  )
}

export const toolFamily: ModuleToolFamily = {
  surface: (ctx) => {
    if (!ctx.session?.id) return null
    const projectId = ctx.session.projectId ?? ctx.activeProject?.id
    const config = resolveMemoryConfig(ctx.settings?.memory)
    const policy = resolveAgentMemoryPolicy({
      config,
      session: ctx.session,
      agentPolicy: ctx.agent?.memoryPolicy,
      projectPolicy: readProjectMemoryPolicy(ctx.activeProject),
    })
    if (!projectId || !mayReadProjectHistory(config, policy)) return null
    return { tools: projectHistoryToolEntries() }
  },
  run: async (_name, args, call) => {
    const { recordProjectHistoryEvidence } = await import("@/lib/chat/history-evidence-registry")
    const deps = await resolveProjectHistoryToolDeps()
    let consumed: readonly ProjectHistoryEvidence[] = []
    const result = await runProjectHistorySearch(
      args,
      {
        ...deps,
        // Bound per call rather than in the resolver: the evidence is keyed by
        // the CALLING session, which only the call carries.
        recordEvidence: (evidence) => {
          consumed = evidence
        },
      },
      { sessionId: call.sessionId, executionRunId: call.executionRunId }
    )
    if (result.ok) {
      await deps.markEvidence?.(consumed, {
        sessionId: call.sessionId,
        executionRunId: call.executionRunId,
      })
      recordProjectHistoryEvidence(call.sessionId, consumed)
    }
    return result
  },
}
