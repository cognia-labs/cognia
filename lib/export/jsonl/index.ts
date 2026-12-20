// JSONL exporters — two industry conventions, different purposes:
//
//  • per-message ("jsonl")     — one line per message, archival. Carries role,
//    parts, timestamp and regeneration-branch metadata, so the export round-
//    trips every branch losslessly (matches Claude Code / SillyTavern logs).
//
//  • per-conversation ("jsonl-chat") — one line per conversation as
//    `{"messages":[{role,content}]}`, the OpenAI fine-tuning / Anthropic
//    Messages shape, for training and interop. `content` is the message's
//    plain-text projection. When the message set contains regeneration
//    branches and `allBranches` is on, one line is emitted per distinct
//    root→leaf path.

import { projectRemoteDocumentData } from "@/lib/chat/attachments/remote-document"
import { visibleThread } from "@/lib/chat/branch-visibility"
import type { StoredMessage } from "@cognia/agent-config-types"
import { extractPlainText } from "@/lib/inbox/extract-plain-text"

interface BranchMeta {
  branchGroupId?: string
  branchIndex?: number
  branchOwnerId?: string
}

function branchMeta(m: StoredMessage): BranchMeta {
  const meta = (m.metadata ?? {}) as BranchMeta
  return {
    branchGroupId: typeof meta.branchGroupId === "string" ? meta.branchGroupId : undefined,
    branchIndex: typeof meta.branchIndex === "number" ? meta.branchIndex : undefined,
    branchOwnerId: typeof meta.branchOwnerId === "string" ? meta.branchOwnerId : undefined,
  }
}

export interface JsonlExportOptions {
  /** Active branch selections from `session.activeBranchByGroup`. */
  activeBranchByGroup?: Record<string, string>
  /** When false, omit `createdAt` from per-message JSONL rows. Default true. */
  includeTimestamps?: boolean
  /** Public/anonymous audience mode: strip sender identity and provider metadata. */
  anonymous?: boolean
}

/** Whether a message carries a `source: "withheld"` personal mark. */
export function isWithheldMessage(message: StoredMessage): boolean {
  const marks = (message.metadata as { personalMarks?: unknown } | undefined)?.personalMarks
  return (
    Array.isArray(marks) &&
    marks.some(
      (mark) =>
        typeof mark === "object" &&
        mark !== null &&
        (mark as { source?: unknown }).source === "withheld"
    )
  )
}

/** Strip provider/tool metadata fields from message parts for anonymous export. */
export function stripAnonymousPartFields(parts: StoredMessage["parts"]): StoredMessage["parts"] {
  if (!Array.isArray(parts)) return parts
  return parts.map((part) => {
    if (!part || typeof part !== "object") return part
    const record = part as Record<string, unknown>
    if (
      !("providerMetadata" in record) &&
      !("callProviderMetadata" in record) &&
      !("rawInput" in record) &&
      !("rawOutput" in record)
    ) {
      return part
    }
    const {
      providerMetadata: _pm,
      callProviderMetadata: _cpm,
      rawInput: _ri,
      rawOutput: _ro,
      ...rest
    } = record
    return rest as StoredMessage["parts"][number]
  })
}

/**
 * Per-message archival JSONL. Emits one JSON object per line in chronological
 * order. When `allBranches` is true every passed row is emitted (preserving
 * regeneration/edit siblings AND `branchOwnerId` follow-up attribution, F3);
 * when false the list is collapsed with `visibleThread` using the session's
 * selected branches (`activeBranchByGroup`).
 */
export function exportToJsonlPerMessage(
  messages: StoredMessage[],
  allBranches = true,
  options: JsonlExportOptions = {}
): string {
  const rows = allBranches ? messages : visibleThread(messages, options.activeBranchByGroup ?? {})
  const includeTimestamps = options.includeTimestamps !== false
  const anonymous = options.anonymous === true
  return rows
    .map((m) => {
      const { branchGroupId, branchIndex, branchOwnerId } = branchMeta(m)
      const stripIdentity = anonymous || isWithheldMessage(m)
      const projectedParts = projectRemoteDocumentData(m.parts, false)
      return JSON.stringify({
        id: m.id,
        role: m.role,
        ...(includeTimestamps ? { createdAt: m.createdAt } : {}),
        parts: anonymous ? stripAnonymousPartFields(projectedParts) : projectedParts,
        ...(!stripIdentity && m.senderId !== undefined ? { senderId: m.senderId } : {}),
        ...(branchGroupId !== undefined ? { branchGroupId } : {}),
        ...(branchIndex !== undefined ? { branchIndex } : {}),
        ...(branchOwnerId !== undefined ? { branchOwnerId } : {}),
      })
    })
    .join("\n")
}

/** Hard cap on enumerated branch paths — realistic chats never approach it. */
export const MAX_JSONL_BRANCH_PATHS = 200

export interface EnumeratedBranchPaths {
  paths: StoredMessage[][]
  /** True when the conversation contains more reachable paths than `maxPaths`. */
  truncated: boolean
  maxPaths: number
}

/**
 * Collapse a flat message list (which may interleave edit and regeneration
 * branches) into reachable linear root→leaf paths.
 *
 * When `allBranches` is false, returns the single UI-visible path resolved via
 * `visibleThread(messages, activeBranchByGroup ?? {})` so hidden edit follow-ups
 * never leak in. When `allBranches` is true, walks branch groups via DFS while
 * pruning groups whose `branchOwnerId` is not on the current prefix, avoiding
 * impossible cross-branch combinations, and reports `truncated: true` if the
 * `MAX_JSONL_BRANCH_PATHS` ceiling is exceeded.
 */
export function enumerateBranchPathsDetailed(
  messages: StoredMessage[],
  allBranches: boolean,
  activeBranchByGroup?: Record<string, string>,
  maxPaths = MAX_JSONL_BRANCH_PATHS
): EnumeratedBranchPaths {
  if (!allBranches) {
    return {
      paths: [visibleThread(messages, activeBranchByGroup ?? {})],
      truncated: false,
      maxPaths,
    }
  }

  const groups = new Map<string, StoredMessage[]>()
  for (const m of messages) {
    const gid = branchMeta(m).branchGroupId
    if (!gid) continue
    const arr = groups.get(gid)
    if (arr) arr.push(m)
    else groups.set(gid, [m])
  }

  if (groups.size === 0) {
    return { paths: [messages], truncated: false, maxPaths }
  }

  const sortByIndex = (a: StoredMessage, b: StoredMessage) =>
    (branchMeta(a).branchIndex ?? 0) - (branchMeta(b).branchIndex ?? 0)
  const groupIds = [...groups.keys()]
  const choices = groupIds.map((gid) => [...groups.get(gid)!].sort(sortByIndex))

  // Index each message's ancestor owner chain so we can tell whether a group is
  // reachable under a partial branch assignment without expanding dead subtrees.
  const msgById = new Map(messages.map((m) => [m.id, m] as const))
  const isReachable = (msg: StoredMessage, chosen: Record<string, string>): boolean => {
    const visited = new Set<string>()
    let ownerId = branchMeta(msg).branchOwnerId
    while (ownerId && !visited.has(ownerId)) {
      visited.add(ownerId)
      const owner = msgById.get(ownerId)
      if (!owner) return false
      const ownerGid = branchMeta(owner).branchGroupId
      if (ownerGid && chosen[ownerGid] !== undefined && chosen[ownerGid] !== owner.id) {
        return false
      }
      ownerId = branchMeta(owner).branchOwnerId
    }
    return true
  }

  const paths: StoredMessage[][] = []
  let truncated = false

  const walk = (groupIdx: number, chosen: Record<string, string>) => {
    if (groupIdx >= groupIds.length) {
      if (paths.length >= maxPaths) {
        truncated = true
        return
      }
      paths.push(visibleThread(messages, chosen))
      return
    }
    const gid = groupIds[groupIdx]!
    const reachableSiblings = choices[groupIdx]!.filter((sib) => isReachable(sib, chosen))
    if (reachableSiblings.length === 0) {
      // Group sits inside an unselected branch — skip without multiplying combos.
      walk(groupIdx + 1, chosen)
      return
    }
    for (const sib of reachableSiblings) {
      if (truncated) return
      walk(groupIdx + 1, { ...chosen, [gid]: sib.id })
    }
  }

  walk(0, {})
  return { paths: paths.length > 0 ? paths : [[]], truncated, maxPaths }
}

export function enumerateBranchPaths(
  messages: StoredMessage[],
  allBranches: boolean,
  activeBranchByGroup?: Record<string, string>
): StoredMessage[][] {
  return enumerateBranchPathsDetailed(messages, allBranches, activeBranchByGroup).paths
}

export interface JsonlChatExportResult {
  content: string
  truncatedPaths?: { emitted: number; limit: number }
}

export function exportToJsonlChatWithMeta(
  messages: StoredMessage[],
  allBranches = false,
  options: JsonlExportOptions = {}
): JsonlChatExportResult {
  const { paths, truncated, maxPaths } = enumerateBranchPathsDetailed(
    messages,
    allBranches,
    options.activeBranchByGroup
  )
  const content = paths
    .map((path) => {
      const msgs = path
        .map((m) => ({ role: m.role, content: extractPlainText(m.parts) }))
        .filter((m) => m.content.length > 0)
      return JSON.stringify({ messages: msgs })
    })
    .join("\n")
  return {
    content,
    ...(truncated ? { truncatedPaths: { emitted: paths.length, limit: maxPaths } } : {}),
  }
}

/**
 * Per-conversation training/interop JSONL. One line per root→leaf path:
 * `{"messages":[{role,content}]}` with `content` the plain-text projection of
 * each message's parts. Empty messages (tool-only turns) are dropped.
 */
export function exportToJsonlChat(
  messages: StoredMessage[],
  allBranches = false,
  options: JsonlExportOptions = {}
): string {
  return exportToJsonlChatWithMeta(messages, allBranches, options).content
}
