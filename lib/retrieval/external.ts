/**
 * The `retrieval_*` tools for a caller outside any conversation: the External
 * Bridge's MCP clients (ADR-0115 §12, D13, D26–D29).
 *
 * In a conversation the tools answer from what the `reader` contribution
 * captured for the run (`./tools-state.ts`): its workspace, its agent's
 * knowledge bases and twin, its working directory. An external caller has
 * none of these, so the bridge decides what it reaches from its grants and
 * hands it over as a selection, one entry per domain its scopes open:
 *
 * - **code**: the Code Graph index of a workspace root granted to the client;
 * - **project**: the knowledge files of the project that root belongs to;
 * - **kb**: knowledge bases, every source checked by the `mcp` entrypoint's
 *   ACL rule, so only public sources are readable (D29);
 * - **twin**: a twin the client names; hits are its redacted text (D20). No
 *   session proves who reads the results, so a search that includes the twin
 *   is not reranked by a model (the twin's guard drops the reranker).
 *
 * The same domain members then build the same scopes from a context made of
 * that selection, and the same tool code answers, so the bridge offers
 * nothing a conversation could not. A domain the selection names but cannot
 * reach (no granted root, no such twin, a scope not granted) is reported
 * under `degraded` with its reason, and the others still answer (D27). Each
 * call captures afresh, on its own reading budget: a client's later calls see
 * the project's current files, and a long-running client is never locked out
 * by a budget that only an idle hour would reset.
 */

import { getSettings } from "@/lib/db/settings"
import type { ContextTurnContext, ToolCallContext } from "@/lib/modules/manifest-types"
import type { Character } from "@cognia/agent-config-types"
import type { Project } from "@/types"
import type { RetrievalDomainId } from "@/types/modules/ports/retrieval-domain"
import { RETRIEVAL_TOOL_NAMES, runRetrievalTool } from "./agent-tools"
import { captureRetrievalToolsState, type RetrievalToolsState } from "./tools-state"

/** Why a selected domain cannot answer this call; reported under `degraded`. */
export interface ExternalRetrievalUnavailable {
  unavailable: string
}

/** What each domain the caller may reach reaches; a domain left out is not searched. */
export interface ExternalRetrievalSelection {
  code?: { cwd: string } | ExternalRetrievalUnavailable
  project?: { project: Readonly<Project> } | ExternalRetrievalUnavailable
  kb?: { knowledgeBaseIds: readonly string[] } | ExternalRetrievalUnavailable
  twin?: { twinId: string } | ExternalRetrievalUnavailable
}

export interface ExternalRetrievalCall {
  /** One of `RETRIEVAL_TOOL_NAMES`. */
  tool: string
  /** The tool's own arguments, as a conversation's tool takes them. */
  args: Record<string, unknown>
  selection: ExternalRetrievalSelection
  /** Domains the caller asked for that its grants do not open, with why (D27). */
  refused?: Partial<Record<RetrievalDomainId, string>>
  signal?: AbortSignal
}

type Answer = { ok: boolean; [key: string]: unknown }

const DOMAINS: readonly RetrievalDomainId[] = ["code", "project", "kb", "twin"]

function reachOf(selection: ExternalRetrievalSelection) {
  const reached = <T extends object>(entry: T | ExternalRetrievalUnavailable | undefined) =>
    entry && !("unavailable" in entry) ? entry : undefined
  return {
    code: reached(selection.code),
    project: reached(selection.project),
    kb: (() => {
      const kb = reached(selection.kb)
      return kb && kb.knowledgeBaseIds.length > 0 ? kb : undefined
    })(),
    twin: reached(selection.twin),
  }
}

/** The run context a conversation would have had, made of the selection alone. */
async function contextFor(selection: ExternalRetrievalSelection): Promise<ContextTurnContext> {
  const reach = reachOf(selection)
  // Only the fields the retrieval domain members read: knowledge bases and the
  // twin hang off the agent in a conversation.
  const agent = {
    knowledgeBaseIds: reach.kb ? [...reach.kb.knowledgeBaseIds] : [],
    ...(reach.twin ? { twinId: reach.twin.twinId } : {}),
  } as unknown as Character
  return {
    // The bridge answers on the desktop, whose sidecar holds the code index.
    host: "desktop",
    activeProject: reach.project?.project ?? null,
    agent,
    session: null,
    settings: await getSettings(),
    activeGoal: null,
    prompts: { snapshot: null, context: {} },
    query: { text: null, embedding: null },
    hostDeps: {
      ...(reach.code ? { codeScope: { cwd: reach.code.cwd } } : {}),
      ...(reach.kb
        ? {
            knowledgeAccess: {
              allowedKnowledgeBaseIds: [...reach.kb.knowledgeBaseIds],
              entrypoint: "mcp" as const,
            },
          }
        : {}),
      // No session shows who reads the results: a search with the twin in it
      // is not reranked by a model.
      ...(reach.twin ? { twinRerankerGuard: () => undefined } : {}),
    },
    grant: null,
    kernelRetrieval: { identityTexts: [] },
  } as unknown as ContextTurnContext
}

/** The capture, narrowed to the selection, with every reason a selected domain cannot answer. */
async function stateFor(call: ExternalRetrievalCall): Promise<RetrievalToolsState> {
  const captured = await captureRetrievalToolsState(await contextFor(call.selection))
  const reach = reachOf(call.selection)
  const reached = new Set(DOMAINS.filter((domain) => reach[domain]))
  const unavailable: Partial<Record<RetrievalDomainId, string>> = {}
  for (const domain of DOMAINS) {
    const entry = call.selection[domain]
    if (entry && "unavailable" in entry) unavailable[domain] = entry.unavailable
    else if (reached.has(domain) && captured.unavailable[domain])
      unavailable[domain] = captured.unavailable[domain]
  }
  for (const [domain, reason] of Object.entries(call.refused ?? {}) as Array<
    [RetrievalDomainId, string]
  >)
    unavailable[domain] = reason
  const domains = captured.domains.filter((domain) => reached.has(domain.domain))
  // A selected domain whose member found nothing to search (an empty project, a
  // switched-off Project Knowledge) says so rather than vanish.
  for (const domain of reached)
    if (!domains.some((entry) => entry.domain === domain) && !unavailable[domain])
      unavailable[domain] = "nothing to search here"
  return { ...captured, domains, unavailable }
}

/** A call made by no conversation: nothing to fence, no session state but this capture. */
function callContext(state: RetrievalToolsState, signal?: AbortSignal): ToolCallContext {
  const toolUseId = crypto.randomUUID()
  return {
    sessionId: "",
    toolUseId,
    executionRunId: "",
    outboundAuthorization: { kind: "tool-call", sessionId: "", toolUseId },
    ...(signal ? { signal } : {}),
    sessionState: (id) => (id === "reader" ? state : undefined),
  }
}

function degradedOf(state: RetrievalToolsState, domains: readonly RetrievalDomainId[]) {
  return domains.flatMap((domain) =>
    state.unavailable[domain] ? [{ domain, reason: state.unavailable[domain]! }] : []
  )
}

async function search(call: ExternalRetrievalCall, state: RetrievalToolsState): Promise<Answer> {
  const searchable = new Set(state.domains.map((domain) => domain.domain))
  const asked = Array.isArray(call.args.domains)
    ? (call.args.domains as RetrievalDomainId[])
    : DOMAINS
  const askedKnown = asked.filter((domain) => DOMAINS.includes(domain))
  const domains = askedKnown.filter((domain) => searchable.has(domain))
  const degraded = degradedOf(
    state,
    askedKnown.filter((domain) => !searchable.has(domain))
  )
  if (domains.length === 0) return { ok: true, hits: [], degraded }
  const answer = (await runRetrievalTool(
    "retrieval_search",
    { ...call.args, domains },
    callContext(state, call.signal)
  )) as Answer
  if (!answer.ok) return answer
  return {
    ...answer,
    degraded: [...degraded, ...((answer.degraded as unknown[] | undefined) ?? [])],
  }
}

async function read(call: ExternalRetrievalCall, state: RetrievalToolsState): Promise<Answer> {
  const domain = call.args.domain as RetrievalDomainId | undefined
  if (domain === "code")
    return {
      ok: false,
      code: "code_read_unavailable",
      hint: "A code hit cites its file and lines; read the file with workspace_read (scope workspace:read).",
    }
  const entry = state.domains.find((candidate) => candidate.domain === domain)
  if (!entry?.reader) {
    const reason = domain ? state.unavailable[domain] : undefined
    return { ok: false, code: "domain_unavailable", ...(reason ? { reason } : {}) }
  }
  return (await runRetrievalTool(call.tool, call.args, callContext(state, call.signal))) as Answer
}

/** One `retrieval_*` call for an external caller, answered as a conversation's tool would. */
export async function runExternalRetrievalTool(call: ExternalRetrievalCall): Promise<Answer> {
  if (!(RETRIEVAL_TOOL_NAMES as readonly string[]).includes(call.tool))
    return { ok: false, code: "invalid_arguments" }
  const state = await stateFor(call)
  return call.tool === "retrieval_search" ? search(call, state) : read(call, state)
}
