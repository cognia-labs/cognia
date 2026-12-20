/**
 * MCP registrations for the `retrieval_*` tools (ADR-0115 §12, D13, D26–D29).
 *
 * The same five tools an in-app agent has, gated per domain: a call names
 * the domains it reaches (`domains` on a search, `domain` on a read), and each
 * needs its own `retrieval:<domain>` scope. A search proceeds with the domains
 * its scopes open and reports the rest under `degraded`; it is refused only
 * when none is open. On top of the in-app arguments a call names what
 * its domains reach, since a client has no conversation to take it from:
 * `root` (a workspace root granted to it) for code and project, `twinId` for
 * the twin, `knowledgeBaseIds` to narrow the knowledge bases.
 *
 * Envelope split, as for the workspace tools: `structuredContent` carries only
 * control fields; hits and read text travel in the `<untrusted_content>`-fenced
 * text block. Execution is `../handlers/retrieval`, which the MCP sidecar
 * bundle swaps for the orchestration-proxy forwarder.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"

import {
  RETRIEVAL_BRIDGE_DOMAINS,
  type BridgeScope,
  type ExternalBridgeSettings,
  type RetrievalBridgeDomain,
} from "@cognia/plugin-contract/types/external-bridge/index"
import { retrievalTool, type RetrievalToolOutput } from "../handlers/retrieval"
import { checkRetrievalCall } from "../permission-gate"
import { MAX_RETRIEVAL_KNOWLEDGE_BASE_IDS } from "../types"
import { wrapUntrusted } from "../untrusted"

type Extra = { _meta?: Record<string, unknown> }

type Envelope = {
  content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>
  structuredContent?: Record<string, unknown>
  isError?: boolean
  [key: string]: unknown
}

/** The pieces of `server.ts` a registration needs. */
export interface RetrievalToolRuntime {
  run(input: {
    tool: string
    scope: BridgeScope
    check: { allowed: true } | { allowed: false; reason: string }
    body: () => Promise<RetrievalToolOutput>
    present: (result: RetrievalToolOutput) => Envelope
    audit: () => Record<string, unknown>
  }): Promise<Envelope>
  settingsFor(extra: Extra): Promise<ExternalBridgeSettings | undefined>
  caller(extra: Extra): string
}

export const BRIDGE_RETRIEVAL_TOOL_NAMES = [
  "retrieval_search",
  "retrieval_list_sources",
  "retrieval_read_outline",
  "retrieval_read",
  "retrieval_locate",
] as const
type RetrievalToolName = (typeof BRIDGE_RETRIEVAL_TOOL_NAMES)[number]

/** Domains whose sources the reading tools read; code is read with `workspace_read`. */
const READABLE_DOMAINS = ["project", "kb", "twin"] as const

/** Fields safe to hand a client as trusted JSON. Everything else is data. */
export function presentRetrievalTool(output: RetrievalToolOutput): Envelope {
  return {
    content: [{ type: "text", text: wrapUntrusted(JSON.stringify(output)) }],
    structuredContent: {
      ok: output.ok,
      ...(typeof output.code === "string" ? { code: output.code } : {}),
    },
    ...(output.ok ? {} : { isError: true }),
  }
}

// ---- schemas ----------------------------------------------------------------

const id = z.string().min(1).max(512)
const offset = z.number().int().min(0).max(1_000_000)
const selectors = {
  root: id
    .optional()
    .describe(
      "Workspace root id (workspace_roots lists them) for the code and project domains; needed only when several roots are granted"
    ),
  twinId: id
    .optional()
    .describe("The twin to search or read; retrieval_list_sources with domain twin lists them"),
  knowledgeBaseIds: z
    .array(id)
    .min(1)
    .max(MAX_RETRIEVAL_KNOWLEDGE_BASE_IDS)
    .optional()
    .describe("Search or read only these knowledge bases (default: all)"),
}
const readableDomain = z.enum(READABLE_DOMAINS)
const range = {
  hit: id.optional().describe("A hit id from retrieval_search"),
  generationId: id.optional(),
  documentVersion: id.optional(),
  sectionId: id.optional(),
  pageStart: z.number().int().min(1).max(1_000_000).optional(),
  pageEnd: z.number().int().min(1).max(1_000_000).optional(),
  charStart: offset.optional(),
  charEnd: offset.optional(),
}

interface ToolSpec {
  title: string
  description: string
  inputSchema: z.ZodRawShape
  /** The domains this call reaches. */
  domains: (args: Record<string, unknown>) => RetrievalBridgeDomain[]
}

const SCOPES =
  "Each domain needs its own scope: retrieval:code and retrieval:project follow the workspace roots granted to this client, retrieval:kb reads only knowledge sources that are public to MCP, retrieval:twin returns redacted text."

const searchDomains = (args: Record<string, unknown>) =>
  Array.isArray(args.domains) && args.domains.length > 0
    ? (args.domains as RetrievalBridgeDomain[])
    : [...RETRIEVAL_BRIDGE_DOMAINS]
const readDomain = (args: Record<string, unknown>) => [args.domain as RetrievalBridgeDomain]

const SPECS: Record<RetrievalToolName, ToolSpec> = {
  retrieval_search: {
    title: "Retrieval: search",
    description: `Search Cognia's sources in one ranking: code (symbols and Markdown sections) of a granted workspace root, the knowledge files of its project, knowledge bases and a twin (redacted). Each hit names its domain and source, with a snippet, score and citation; domains that cannot answer are listed under degraded with why. ${SCOPES}`,
    inputSchema: {
      query: z.string().min(1).max(1_000),
      domains: z
        .array(z.enum(RETRIEVAL_BRIDGE_DOMAINS as unknown as [string, ...string[]]))
        .min(1)
        .optional()
        .describe("Search only these domains (default: every domain this client may reach)"),
      topK: z.number().int().min(1).max(20).optional(),
      ...selectors,
    },
    domains: searchDomains,
  },
  retrieval_list_sources: {
    title: "Retrieval: list sources",
    description: `List a domain's readable sources, or rank them for a query; follow pagination. With domain twin and no twinId it lists the twins this client may name. No source text is returned. ${SCOPES}`,
    inputSchema: {
      domain: readableDomain,
      query: z.string().max(1_000).optional(),
      offset: offset.optional(),
      limit: z.number().int().min(1).max(100).optional(),
      ...selectors,
    },
    domains: readDomain,
  },
  retrieval_read_outline: {
    title: "Retrieval: read outline",
    description: `Read a source's section tree for navigation; read the original sections before answering. Pin the returned generationId on later calls. ${SCOPES}`,
    inputSchema: {
      domain: readableDomain,
      source: id,
      generationId: id.optional(),
      offset: offset.optional(),
      limit: z.number().int().min(1).max(1_000).optional(),
      ...selectors,
    },
    domains: readDomain,
  },
  retrieval_read: {
    title: "Retrieval: read",
    description: `Read a source's original text: a search hit, a section, an inclusive page range or a half-open UTF-16 character range; continue with nextCharStart and the same generationId. A twin source returns only a hit's redacted fragment and its neighbours. Read a code hit's file with workspace_read. ${SCOPES}`,
    inputSchema: {
      domain: readableDomain,
      source: id,
      ...range,
      maxChars: z.number().int().min(1).max(100_000).optional(),
      ...selectors,
    },
    domains: readDomain,
  },
  retrieval_locate: {
    title: "Retrieval: locate",
    description: `Resolve a versioned location (characters, section, page) for a citation, without returning text. ${SCOPES}`,
    inputSchema: { domain: readableDomain, source: id, ...range, ...selectors },
    domains: readDomain,
  },
}

const s = (value: unknown) => (typeof value === "string" ? value : undefined)

/** Audit: which domains a call reached and what it named, never a query or text. */
function audit(name: RetrievalToolName, args: Record<string, unknown>, domains: string[]) {
  return {
    domains: domains.join(","),
    root: s(args.root),
    twinId: s(args.twinId),
    ...(name === "retrieval_search" ? {} : { source: s(args.source) }),
  }
}

export function registerRetrievalTools(server: McpServer, runtime: RetrievalToolRuntime): void {
  for (const [name, spec] of Object.entries(SPECS) as Array<[RetrievalToolName, ToolSpec]>) {
    server.registerTool(
      name,
      {
        title: spec.title,
        description: spec.description,
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        inputSchema: spec.inputSchema,
      },
      async (args: Record<string, unknown>, extra: Extra) => {
        const input = args ?? {}
        const requested = [...new Set(spec.domains(input))]
        const gate = checkRetrievalCall(await runtime.settingsFor(extra), requested)
        return runtime.run({
          tool: name,
          scope: gate.scope,
          check: gate.check,
          body: () =>
            retrievalTool({
              caller: runtime.caller(extra),
              tool: name,
              args: input,
              granted: gate.granted,
              notGranted: gate.notGranted,
            }),
          present: presentRetrievalTool,
          audit: () => audit(name, input, gate.granted),
        })
      }
    )
  }
}
