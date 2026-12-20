/**
 * External Bridge — the `retrieval_*` tools (ADR-0115 §12, D13, D26–D29).
 *
 * A local MCP client searches and reads the same domains an in-app agent
 * does, through the retrieval module's own tool code
 * (`lib/retrieval/external.ts`). What it reaches is decided here, from its
 * grants, never from what it asks for:
 *
 * - **code** and **project** follow the workspace grants: a root
 *   granted to the caller (`../workspace/grants`) is the repository the code
 *   domain searches and names the project whose knowledge files the project
 *   domain searches. No granted root reaches nothing; several need `root`.
 * - **kb** reaches the user's knowledge bases, or the ones `knowledgeBaseIds`
 *   names, each source checked by the `mcp` entrypoint's ACL rule.
 * - **twin** reaches the twin `twinId` names;
 *   `retrieval_list_sources` with domain `twin` and no `twinId` lists the
 *   twins a client may name. Hits are always the redacted text.
 *
 * The server's gate has already split the requested domains by the caller's
 * scopes (`checkRetrievalCall`); the refused ones come back under `degraded`
 *. The renderer runs the core; the Node MCP sidecar forwards
 * `retrieval_tool` over the orchestration proxy, like the workspace tools.
 */

import { hasNoLeakingPii } from "@cognia/redact"
import { listKnowledgeBases } from "@/lib/db/knowledge-bases"
import { getAllProjects } from "@/lib/db/projects"
import { getSettings } from "@/lib/db/settings"
import { getTwin, listTwins } from "@/lib/db/twins"
import { proxyToRenderer } from "@/lib/external-bridge/orchestration-proxy-client"
import { runExternalRetrievalTool, type ExternalRetrievalSelection } from "@/lib/retrieval/external"
import { isTauri } from "@/lib/tauri"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import {
  RETRIEVAL_SCOPE_BY_DOMAIN,
  type ExternalBridgeSettings,
  type RetrievalBridgeDomain,
} from "@cognia/plugin-contract/types/external-bridge/index"
import type { Twin } from "@cognia/plugin-contract/types/twin/index"
import { MAX_RETRIEVAL_KNOWLEDGE_BASE_IDS } from "../types"
import { resolveGrantedRoots, type GrantedRoot } from "../workspace/grants"

export interface RetrievalToolInput {
  /** `mcp:stdio` or `mcp:<clientId>`: resolved by the server, never by the client. */
  caller: string
  tool: string
  /** The client's arguments, the bridge's selectors (`root`, `twinId`, `knowledgeBaseIds`) included. */
  args: Record<string, unknown>
  /** The requested domains the caller's scopes open, and the ones they do not. */
  granted: RetrievalBridgeDomain[]
  notGranted: RetrievalBridgeDomain[]
}

export type RetrievalToolOutput = { ok: boolean; [key: string]: unknown }

export interface RetrievalToolDeps {
  loadSettings(): Promise<ExternalBridgeSettings | undefined>
  loadProjects(): Promise<Project[]>
  listKnowledgeBaseIds(): Promise<string[]>
  getTwin(id: string): Promise<Pick<Twin, "id" | "archived"> | undefined>
  listTwins(): Promise<Pick<Twin, "id" | "name">[]>
}

const defaultDeps: RetrievalToolDeps = {
  loadSettings: async () => (await getSettings()).externalBridge,
  loadProjects: getAllProjects,
  listKnowledgeBaseIds: async () => (await listKnowledgeBases()).map((base) => base.id),
  getTwin,
  listTwins: () => listTwins(),
}

const NO_ROOT =
  "no workspace root is granted to this client; grant one in Settings → External Bridge → Workspace"

export async function retrievalTool(input: RetrievalToolInput): Promise<RetrievalToolOutput> {
  if (isTauri()) return retrievalToolCore(input)
  return proxyToRenderer<RetrievalToolOutput>("retrieval_tool", { ...input })
}

type Selectors = { root?: string; twinId?: string; knowledgeBaseIds?: string[] }

const isId = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= 512

/** Split the bridge's selectors off the tool's own arguments; `null` when one is malformed. */
function selectorsOf(args: Record<string, unknown>) {
  const { root, twinId, knowledgeBaseIds, ...rest } = args
  const selectors: Selectors = {}
  if (root !== undefined) {
    if (!isId(root)) return null
    selectors.root = root
  }
  if (twinId !== undefined) {
    if (!isId(twinId)) return null
    selectors.twinId = twinId
  }
  if (knowledgeBaseIds !== undefined) {
    if (
      !Array.isArray(knowledgeBaseIds) ||
      knowledgeBaseIds.length === 0 ||
      knowledgeBaseIds.length > MAX_RETRIEVAL_KNOWLEDGE_BASE_IDS ||
      !knowledgeBaseIds.every(isId)
    )
      return null
    selectors.knowledgeBaseIds = knowledgeBaseIds
  }
  return { selectors, args: rest }
}

/** The granted root a call is about: the one it names, or the only one granted. */
function pickRoot(
  roots: readonly GrantedRoot[],
  requested: string | undefined
): { root: GrantedRoot } | { unavailable: string } | { refused: true } {
  if (requested !== undefined) {
    const root = roots.find((candidate) => candidate.id === requested)
    return root ? { root } : { refused: true }
  }
  if (roots.length === 1) return { root: roots[0]! }
  if (roots.length === 0) return { unavailable: NO_ROOT }
  return {
    unavailable: `several workspace roots are granted to this client; pass root, one of: ${roots
      .map((root) => `${root.id} (${root.label})`)
      .join(", ")}`,
  }
}

/** The twins a client may name, by id and, when it carries no personal data, name. */
async function twinsForClient(deps: RetrievalToolDeps): Promise<RetrievalToolOutput> {
  const twins = await deps.listTwins()
  return {
    ok: true,
    twins: twins.map((twin) => ({
      twinId: twin.id,
      ...(twin.name && hasNoLeakingPii(twin.name) ? { name: twin.name } : {}),
    })),
    hint: "Pass twinId to search or read one of these twins.",
  }
}

export async function retrievalToolCore(
  input: RetrievalToolInput,
  deps: RetrievalToolDeps = defaultDeps
): Promise<RetrievalToolOutput> {
  const split = selectorsOf(input.args)
  if (!split) return { ok: false, code: "invalid_arguments" }
  const { selectors, args } = split
  const granted = new Set(input.granted)

  if (
    input.tool === "retrieval_list_sources" &&
    args.domain === "twin" &&
    granted.has("twin") &&
    selectors.twinId === undefined
  )
    return twinsForClient(deps)

  const selection: ExternalRetrievalSelection = {}
  if (granted.has("code") || granted.has("project")) {
    const projects = await deps.loadProjects()
    const roots = await resolveGrantedRoots(input.caller, {
      loadSettings: deps.loadSettings,
      loadProjects: async () => projects,
    })
    const target = pickRoot(roots, selectors.root)
    if ("refused" in target) return { ok: false, code: "root_not_granted" }
    if (granted.has("code")) selection.code = "root" in target ? { cwd: target.root.path } : target
    if (granted.has("project")) {
      const project =
        "root" in target
          ? projects.find((candidate) =>
              candidate.roots?.some((root) => root.id === target.root.id)
            )
          : undefined
      selection.project = project
        ? { project }
        : "unavailable" in target
          ? target
          : { unavailable: "the granted root belongs to no project" }
    }
  }
  if (granted.has("kb")) {
    const known = await deps.listKnowledgeBaseIds()
    const knowledgeBaseIds = selectors.knowledgeBaseIds
      ? known.filter((id) => selectors.knowledgeBaseIds!.includes(id))
      : known
    selection.kb =
      knowledgeBaseIds.length > 0
        ? // Only sources public to MCP clients are readable.
          { knowledgeBaseIds, entrypoint: "mcp" }
        : {
            unavailable: selectors.knowledgeBaseIds
              ? "none of the named knowledge bases exists"
              : "there is no knowledge base",
          }
  }
  if (granted.has("twin")) {
    const twin = selectors.twinId ? await deps.getTwin(selectors.twinId) : undefined
    selection.twin = !selectors.twinId
      ? {
          unavailable:
            "name a twin: pass twinId (retrieval_list_sources with domain twin lists them)",
        }
      : twin && !twin.archived
        ? { twinId: twin.id }
        : { unavailable: "no such twin" }
  }
  const refused = Object.fromEntries(
    input.notGranted.map((domain) => [
      domain,
      `not granted to this client (${RETRIEVAL_SCOPE_BY_DOMAIN[domain]})`,
    ])
  )
  return runExternalRetrievalTool({ tool: input.tool, args, selection, refused })
}
