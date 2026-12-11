import type { ImportedConversation } from "@/lib/data/importers/types"
import type { SessionFidelity } from "@cognia/agent-config-types/canonical-session"

import { conversationToCanonical, type SessionCodec } from "./codec-types"
import type { ImportedSessionGraph, ImportedSessionGraphNode } from "./types"

interface GraphBuildOptions {
  sourceRuntime: string
  sourceVersion?: string
  verifiedAt?: string
  importFidelity: SessionFidelity
  codec?: SessionCodec
}

interface FlatConversation {
  conversation: ImportedConversation
  parentSessionId?: string
}

function flatten(
  root: ImportedConversation,
  parentSessionId?: string,
  out: FlatConversation[] = []
): FlatConversation[] {
  if (parentSessionId && !root.session.parentSessionId)
    root.session.parentSessionId = parentSessionId
  out.push({ conversation: root, parentSessionId: root.session.parentSessionId ?? parentSessionId })
  for (const nested of root.nested ?? []) flatten(nested, root.session.id, out)
  return out
}

function normalizeForHash(value: unknown, seen = new WeakSet<object>()): unknown {
  if (!value || typeof value !== "object") return value
  if (seen.has(value)) return "[Circular]"
  seen.add(value)
  if (Array.isArray(value)) return value.map((item) => normalizeForHash(item, seen))
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, normalizeForHash(item, seen)])
  )
}

function graphRevision(nodes: readonly ImportedSessionGraphNode[]): string {
  let hash = 0x811c9dc5
  const feed = (value: string): void => {
    for (let index = 0; index < value.length; index += 1) {
      hash ^= value.charCodeAt(index)
      hash = Math.imul(hash, 0x01000193) >>> 0
    }
  }
  for (const node of nodes) {
    const { session } = node
    const { header } = session
    feed(header.canonicalSessionId)
    feed("\u001f")
    feed(header.sequenceDigest)
    feed("\u001f")
    feed(JSON.stringify(normalizeForHash(header.lineage ?? null)))
    feed("\u001f")
    feed(JSON.stringify(normalizeForHash(header.lifecycle ?? null)))
    feed("\u001f")
    // Include structured canonical state so goal/plan/task/checkpoint/history
    // mutations bump the source revision and surface mirror divergence (A27).
    feed(
      JSON.stringify(
        normalizeForHash({
          goals: session.goals ?? null,
          plans: session.plans ?? null,
          tasks: session.tasks ?? null,
          checkpoints: session.checkpoints ?? null,
          history: session.history ?? null,
          interAgentMessages: session.interAgentMessages ?? null,
        })
      )
    )
    feed("\u001e")
  }
  return `graph1-${hash.toString(16).padStart(8, "0")}`
}

/**
 * Recompute and stamp `sourceRevision` after an adapter enriches graph nodes
 * with structured state (`goals`, `plans`, `tasks`, `history`, etc.) (A27).
 */
export function refreshImportedSessionGraphRevision(
  graph: ImportedSessionGraph
): ImportedSessionGraph {
  const sourceRevision = graphRevision(graph.nodes)
  graph.sourceRevision = sourceRevision
  for (const node of graph.nodes) {
    node.conversation.session.importSourceRevision = sourceRevision
    node.session.header.source = {
      ...(node.session.header.source ?? {}),
      revision: sourceRevision,
    }
  }
  return graph
}

/** Convert one legacy conversation tree into the loss-aware canonical graph. */
export function buildImportedSessionGraph(
  root: ImportedConversation,
  options: GraphBuildOptions
): ImportedSessionGraph {
  const flat = flatten(root)
  const canonicalIdBySessionId = new Map<string, string>()
  const bindingBySessionId = new Map(
    flat.map(({ conversation }) => [
      conversation.session.id,
      conversation.session.importRuntimeBinding,
    ])
  )
  const nodes = flat.map(({ conversation }) => {
    if (options.sourceVersion) conversation.session.importSourceVersion = options.sourceVersion
    const withoutNested: ImportedConversation = {
      session: conversation.session,
      messages: conversation.messages,
    }
    const conversion = options.codec
      ? options.codec.toCanonical(withoutNested)
      : conversationToCanonical(withoutNested, {
          sourceRuntime: options.sourceRuntime,
          importFidelity: options.importFidelity,
        })
    if (conversation.session.importCanonicalState) {
      Object.assign(conversion.session, conversation.session.importCanonicalState)
    }
    canonicalIdBySessionId.set(
      conversation.session.id,
      conversion.session.header.canonicalSessionId
    )
    return { conversation: withoutNested, ...conversion }
  })

  for (const node of nodes) {
    const parentSessionId = node.conversation.session.parentSessionId
    if (!parentSessionId) continue
    const current = node.session.header.lineage ?? node.conversation.session.importRelation
    node.session.header.lineage = {
      kind:
        current?.kind ?? (node.conversation.session.kind === "subagent" ? "subagent" : "branch"),
      ...current,
      parentCanonicalSessionId:
        current?.parentCanonicalSessionId ?? canonicalIdBySessionId.get(parentSessionId),
      parentNativeSessionId:
        current?.parentNativeSessionId ?? bindingBySessionId.get(parentSessionId)?.nativeSessionId,
    }
  }

  const sourceRevision = graphRevision(nodes)
  for (const node of nodes) {
    node.conversation.session.importSourceRevision = sourceRevision
    node.session.header.source = {
      ...(node.session.header.source ?? {}),
      ...(options.sourceVersion ? { version: options.sourceVersion } : {}),
      revision: sourceRevision,
      ...(options.verifiedAt ? { verifiedAt: options.verifiedAt } : {}),
    }
  }

  return {
    rootCanonicalSessionId: nodes[0]?.session.header.canonicalSessionId ?? "",
    sourceRevision,
    ...(options.sourceVersion ? { sourceVersion: options.sourceVersion } : {}),
    nodes,
  }
}
