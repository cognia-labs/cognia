/**
 * Scoped memory portability: bundle export (JSON + Markdown) and reviewed
 * import preview with duplicate/conflict detection, PII gating, and conservative
 * trust/sensitivity quarantine (`G7`).
 *
 * Pure and dependency-injected so both `@cognia/memory` tests and the `/memory`
 * portability wizard run identical logic without touching Dexie during preview.
 */

import { classifySensitiveMemoryTopic } from "../control-plane/sensitive-topics"
import { sameMemoryNamespace, type MemoryConsolidationNamespace } from "../consolidate/consolidator"
import { meaningfulTerms } from "../retrieve/retriever"
import {
  isMemoryType,
  isProjectMemoryKind,
  type Memory,
  type MemoryProvenance,
  type MemoryReviewStatus,
  type MemoryScope,
  type MemorySensitivity,
  type MemoryTrustState,
  type MemoryType,
  type ProjectMemoryKind,
  type SensitiveMemoryCategory,
} from "../types/memory"

export const MEMORY_EXPORT_SCHEMA = "cognia-memory-export-v1" as const

export type MemoryExportFormat = "json" | "markdown"

export interface MemoryPortableItem {
  text: string
  type: MemoryType
  scope: MemoryScope
  importance: number
  key?: string
  tags: string[]
  projectId?: string
  characterId?: string
  agentId?: string
  branch?: string
  pathPattern?: string
  projectMemoryKind?: ProjectMemoryKind
  observedAt?: number
  sensitivity?: MemorySensitivity
  provenance?: MemoryProvenance
  /** The memory had been archived: history, not something to recall. */
  archived?: boolean
}

export interface MemoryExportBundleV1 {
  schema: typeof MEMORY_EXPORT_SCHEMA
  exportedAt: number
  count: number
  scopeSummary: Partial<Record<MemoryScope, number>>
  items: MemoryPortableItem[]
}

export interface ExportMemoriesBundleOptions {
  format?: MemoryExportFormat
  exportedAt?: number
  /** Include invalidated (archived) rows; false by default. */
  includeArchived?: boolean
  /** Optional scope filter applied before serialization. */
  scopes?: readonly MemoryScope[]
}

/** `needs_target`: the workspace, character or agent it belongs to is not known here. */
export type MemoryImportDisposition =
  "add" | "duplicate" | "conflict" | "blocked_pii" | "needs_target"

export type MemoryImportConflictChoice = "skip" | "keep-both" | "overwrite"

export interface MemoryImportTarget {
  scope: MemoryScope
  projectId?: string
  characterId?: string
  agentId?: string
}

export type MemoryImportTrustPosture =
  "unreviewed" | "pending_instruction" | "quarantined_sensitive"

export interface MemoryImportPreviewItem {
  index: number
  candidate: MemoryPortableItem
  disposition: MemoryImportDisposition
  /** The stored memory it repeats or contradicts. */
  existingId?: string
  existingVersion?: number
  /** The earlier entry of the same file it repeats or contradicts. */
  matchedIndex?: number
  /** Text of whichever of the two it matched. */
  existingText?: string
  trustPosture: MemoryImportTrustPosture
  sensitiveCategories: SensitiveMemoryCategory[]
  effectiveReviewStatus: MemoryReviewStatus
  effectiveTrustState: MemoryTrustState
  effectiveSensitivity: MemorySensitivity
}

export interface MemoryImportPreview {
  ok: boolean
  /**
   * Workspaces the file names that do not exist here, with how many entries
   * wait for a target. `id` is empty when the file does not say which.
   */
  unknownProjects: Array<{ id: string; count: number }>
  format: "json" | "markdown" | "invalid"
  error?: string
  items: MemoryImportPreviewItem[]
  counts: {
    total: number
    add: number
    duplicate: number
    conflict: number
    blockedPii: number
    needsTarget: number
    pendingReview: number
    sensitive: number
  }
}

export interface PreviewMemoryImportOptions {
  /**
   * Move every entry here, whatever namespace the file says. Absent: each entry
   * keeps the namespace it came from.
   */
  redirectTo?: MemoryImportTarget
  /** Workspaces that exist here. Unset accepts any id the file names. */
  knownProjectIds?: readonly string[]
  /** Where entries of an unknown workspace go, by the id the file gives it. */
  projectTargets?: Readonly<Record<string, string>>
  /** PII safety predicate (e.g. `hasNoLeakingPii`). */
  isPiiSafe?: (text: string) => boolean
  /** Mirrors `MemoryConfig.allowSensitiveTopics` (default false). */
  allowSensitiveTopics?: boolean
}

const VALID_SCOPES: readonly MemoryScope[] = ["global", "workspace", "character", "agent"]

function isMemoryScope(value: unknown): value is MemoryScope {
  return typeof value === "string" && (VALID_SCOPES as readonly string[]).includes(value)
}

function clampImportance(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 6
  return Math.min(10, Math.max(1, Math.round(value)))
}

function normalizeTextForComparison(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase()
}

function toPortableItem(memory: Memory): MemoryPortableItem {
  return {
    text: memory.text,
    type: memory.type,
    scope: memory.scope,
    importance: memory.importance,
    ...(memory.key ? { key: memory.key } : {}),
    tags: [...memory.tags],
    ...(memory.projectId ? { projectId: memory.projectId } : {}),
    ...(memory.characterId ? { characterId: memory.characterId } : {}),
    ...(memory.agentId ? { agentId: memory.agentId } : {}),
    ...(memory.branch ? { branch: memory.branch } : {}),
    ...(memory.pathPattern ? { pathPattern: memory.pathPattern } : {}),
    ...(memory.projectMemoryKind ? { projectMemoryKind: memory.projectMemoryKind } : {}),
    ...(memory.observedAt !== undefined ? { observedAt: memory.observedAt } : {}),
    ...(memory.sensitivity && memory.sensitivity !== "unknown"
      ? { sensitivity: memory.sensitivity }
      : {}),
    provenance: memory.provenance,
    ...(memory.status === "invalidated" ? { archived: true } : {}),
  }
}

export function exportMemoriesBundle(
  memories: readonly Memory[],
  options: ExportMemoriesBundleOptions = {}
): string {
  const format = options.format ?? "json"
  const exportedAt = options.exportedAt ?? Date.now()
  const scopeAllow = options.scopes && options.scopes.length > 0 ? new Set(options.scopes) : null

  const eligible = memories.filter((memory) => {
    if (memory.revisionOf !== undefined) return false
    if (!options.includeArchived && memory.status !== "active") return false
    if (scopeAllow && !scopeAllow.has(memory.scope)) return false
    return Boolean(memory.text.trim())
  })

  const items = eligible.map(toPortableItem)
  const scopeSummary: Partial<Record<MemoryScope, number>> = {}
  for (const item of items) {
    scopeSummary[item.scope] = (scopeSummary[item.scope] ?? 0) + 1
  }

  if (format === "json") {
    const bundle: MemoryExportBundleV1 = {
      schema: MEMORY_EXPORT_SCHEMA,
      exportedAt,
      count: items.length,
      scopeSummary,
      items,
    }
    return JSON.stringify(bundle, null, 2)
  }

  const lines: string[] = [
    "# Cognia Memory Export",
    `<!-- schema: ${MEMORY_EXPORT_SCHEMA}; exportedAt: ${new Date(exportedAt).toISOString()}; count: ${items.length} -->`,
    "",
  ]
  const grouped = new Map<string, { heading: string; rows: MemoryPortableItem[] }>()
  for (const item of items) {
    const groupKey =
      item.scope === "workspace"
        ? `workspace:${item.projectId ?? ""}`
        : item.scope === "character"
          ? `character:${item.characterId ?? ""}`
          : item.scope === "agent"
            ? `agent:${item.agentId ?? ""}`
            : "global"
    const heading =
      item.scope === "workspace"
        ? `## Workspace${item.projectId ? ` (${item.projectId})` : ""}`
        : item.scope === "character"
          ? `## Character${item.characterId ? ` (${item.characterId})` : ""}`
          : item.scope === "agent"
            ? `## Agent${item.agentId ? ` (${item.agentId})` : ""}`
            : "## Global"
    const bucket = grouped.get(groupKey) ?? { heading, rows: [] }
    bucket.rows.push(item)
    grouped.set(groupKey, bucket)
  }

  for (const { heading, rows } of grouped.values()) {
    lines.push(heading, "")
    for (const row of rows) {
      const metaParts = [`importance=${row.importance}`]
      if (row.key) metaParts.push(`key=${encodeURIComponent(row.key)}`)
      if (row.tags.length > 0) metaParts.push(`tags=${encodeURIComponent(row.tags.join(","))}`)
      if (row.projectMemoryKind) metaParts.push(`kind=${row.projectMemoryKind}`)
      if (row.branch) metaParts.push(`branch=${encodeURIComponent(row.branch)}`)
      if (row.pathPattern) metaParts.push(`path=${encodeURIComponent(row.pathPattern)}`)
      if (row.projectId && row.scope !== "workspace") {
        metaParts.push(`project=${encodeURIComponent(row.projectId)}`)
      }
      if (row.observedAt !== undefined) metaParts.push(`observed=${row.observedAt}`)
      if (row.archived) metaParts.push("archived=true")
      const singleLineText = row.text.replace(/\r?\n/g, " ").trim()
      lines.push(`- [${row.type}] ${singleLineText} <!-- ${metaParts.join("; ")} -->`)
    }
    lines.push("")
  }
  return lines.join("\n").trimEnd() + "\n"
}

function parseJsonCandidates(raw: string): MemoryPortableItem[] | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { items?: unknown }).items)
      ? (parsed as { items: unknown[] }).items
      : parsed &&
          typeof parsed === "object" &&
          Array.isArray((parsed as { memories?: unknown }).memories)
        ? (parsed as { memories: unknown[] }).memories
        : null
  if (!list) return null

  const out: MemoryPortableItem[] = []
  for (const entry of list) {
    if (typeof entry === "string") {
      const text = entry.trim()
      if (text) {
        out.push({ text, type: "semantic", scope: "global", importance: 6, tags: [] })
      }
      continue
    }
    if (!entry || typeof entry !== "object") continue
    const record = entry as Record<string, unknown>
    const text = typeof record.text === "string" ? record.text.trim() : ""
    if (!text) continue
    const type: MemoryType = isMemoryType(record.type) ? record.type : "semantic"
    const scope: MemoryScope = isMemoryScope(record.scope) ? record.scope : "global"
    const tags = Array.isArray(record.tags)
      ? record.tags
          .filter((tag): tag is string => typeof tag === "string")
          .map((tag) => tag.trim())
          .filter(Boolean)
      : []
    out.push({
      text,
      type,
      scope,
      importance: clampImportance(record.importance),
      ...(typeof record.key === "string" && record.key.trim() ? { key: record.key.trim() } : {}),
      tags,
      ...(typeof record.projectId === "string" && record.projectId.trim()
        ? { projectId: record.projectId.trim() }
        : {}),
      ...(typeof record.characterId === "string" && record.characterId.trim()
        ? { characterId: record.characterId.trim() }
        : {}),
      ...(typeof record.agentId === "string" && record.agentId.trim()
        ? { agentId: record.agentId.trim() }
        : {}),
      ...(typeof record.branch === "string" && record.branch.trim()
        ? { branch: record.branch.trim() }
        : {}),
      ...(typeof record.pathPattern === "string" && record.pathPattern.trim()
        ? { pathPattern: record.pathPattern.trim() }
        : {}),
      ...(isProjectMemoryKind(record.projectMemoryKind)
        ? { projectMemoryKind: record.projectMemoryKind }
        : {}),
      ...(typeof record.observedAt === "number" && Number.isFinite(record.observedAt)
        ? { observedAt: record.observedAt }
        : {}),
      ...(record.archived === true || record.status === "invalidated" ? { archived: true } : {}),
    })
  }
  return out
}

function parseMarkdownCandidates(raw: string): MemoryPortableItem[] {
  const out: MemoryPortableItem[] = []
  let currentScope: MemoryScope = "global"
  let currentTargetId: string | undefined

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const headingMatch = /^##\s+(Global|Workspace|Character|Agent)(?:\s*\(([^)]+)\))?/i.exec(line)
    if (headingMatch) {
      const label = headingMatch[1]!.toLowerCase()
      currentScope =
        label === "workspace"
          ? "workspace"
          : label === "character"
            ? "character"
            : label === "agent"
              ? "agent"
              : "global"
      currentTargetId = headingMatch[2]?.trim() || undefined
      continue
    }

    const bulletMatch = /^[-*]\s+(.+)$/.exec(line)
    if (!bulletMatch) continue

    let body = bulletMatch[1]!.trim()
    let importance = 6
    let key: string | undefined
    let tags: string[] = []
    let projectMemoryKind: ProjectMemoryKind | undefined
    let branch: string | undefined
    let pathPattern: string | undefined
    let projectId: string | undefined
    let observedAt: number | undefined
    let archived = false

    const commentMatch = /^(.*?)\s*<!--\s*(.*?)\s*-->$/.exec(body)
    if (commentMatch) {
      body = commentMatch[1]!.trim()
      for (const pair of commentMatch[2]!.split(";")) {
        const [rawK, rawV] = pair.split("=")
        const k = rawK?.trim()
        const v = rawV?.trim()
        if (!k || !v) continue
        if (k === "importance") importance = clampImportance(Number(v))
        else if (k === "key") key = decodeURIComponent(v)
        else if (k === "tags") {
          tags = decodeURIComponent(v)
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean)
        } else if (k === "kind" && isProjectMemoryKind(v)) projectMemoryKind = v
        else if (k === "branch") branch = decodeURIComponent(v)
        else if (k === "path") pathPattern = decodeURIComponent(v)
        else if (k === "project") projectId = decodeURIComponent(v)
        else if (k === "observed" && Number.isFinite(Number(v))) observedAt = Number(v)
        else if (k === "archived") archived = v === "true"
      }
    }

    let type: MemoryType = "semantic"
    const typeMatch = /^\[(semantic|episodic|procedural)\]\s+(.+)$/i.exec(body)
    if (typeMatch) {
      type = typeMatch[1]!.toLowerCase() as MemoryType
      body = typeMatch[2]!.trim()
    }
    if (!body) continue

    out.push({
      text: body,
      type,
      scope: currentScope,
      importance,
      ...(key ? { key } : {}),
      tags,
      ...(currentScope === "workspace" && currentTargetId
        ? { projectId: currentTargetId }
        : projectId
          ? { projectId }
          : {}),
      ...(currentScope === "character" && currentTargetId ? { characterId: currentTargetId } : {}),
      ...(currentScope === "agent" && currentTargetId ? { agentId: currentTargetId } : {}),
      ...(projectMemoryKind ? { projectMemoryKind } : {}),
      ...(branch ? { branch } : {}),
      ...(pathPattern ? { pathPattern } : {}),
      ...(observedAt !== undefined ? { observedAt } : {}),
      ...(archived ? { archived } : {}),
    })
  }
  return out
}

/**
 * Where an entry lands. A redirect replaces the whole namespace the file gives;
 * otherwise only a workspace unknown here is replaced, by what the user picked.
 */
function placeCandidate(
  raw: MemoryPortableItem,
  options: PreviewMemoryImportOptions
): { candidate: MemoryPortableItem; placed: boolean } {
  const { projectId, characterId, agentId, projectMemoryKind, ...rest } = raw
  const target: MemoryImportTarget = options.redirectTo ?? {
    scope: raw.scope,
    // Kept on every scope: on a global memory it says "recall this only there".
    projectId: isUnknownProject(raw, options)
      ? options.projectTargets?.[projectId ?? ""]
      : projectId,
    characterId,
    agentId,
  }
  const { scope } = target
  const candidate: MemoryPortableItem = {
    ...rest,
    scope,
    ...(target.projectId ? { projectId: target.projectId } : {}),
    ...(scope === "character" && target.characterId ? { characterId: target.characterId } : {}),
    ...(scope === "agent" && target.agentId ? { agentId: target.agentId } : {}),
    // A project claim is about a workspace; anywhere else it is a plain memory.
    ...(scope === "workspace" && projectMemoryKind ? { projectMemoryKind } : {}),
  }
  const placed =
    (scope !== "workspace" || Boolean(candidate.projectId)) &&
    (scope !== "character" || Boolean(candidate.characterId)) &&
    (scope !== "agent" || Boolean(candidate.agentId)) &&
    (Boolean(options.redirectTo) || !projectId || Boolean(candidate.projectId))
  return { candidate, placed }
}

function isUnknownProject(raw: MemoryPortableItem, options: PreviewMemoryImportOptions): boolean {
  if (!raw.projectId) return raw.scope === "workspace"
  return options.knownProjectIds !== undefined && !options.knownProjectIds.includes(raw.projectId)
}

/** Something an entry can repeat or contradict: a stored memory or an earlier entry. */
interface ComparableMemory extends MemoryConsolidationNamespace {
  text: string
  key?: string
  archived: boolean
  stored?: Pick<Memory, "id" | "version" | "type">
  index?: number
  /** Computed on first use: most memories are in another namespace. */
  terms?: Set<string>
}

function termOverlap(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size < 2 || b.size < 2) return 0
  let shared = 0
  for (const term of a) if (b.has(term)) shared += 1
  return shared / (a.size + b.size - shared)
}

/**
 * `pool` is searched in order, so of two memories with the same key the first
 * wins. An archived entry is history: it can only repeat archived history, and
 * contradicts nothing.
 */
function findMatch(
  candidate: MemoryPortableItem,
  pool: readonly ComparableMemory[]
): { kind: "duplicate" | "conflict"; memory: ComparableMemory } | undefined {
  const archived = Boolean(candidate.archived)
  const peers = pool.filter(
    (memory) => memory.archived === archived && sameMemoryNamespace(memory, candidate)
  )
  const wording = normalizeTextForComparison(candidate.text)
  const duplicate = peers.find((memory) => normalizeTextForComparison(memory.text) === wording)
  if (duplicate) return { kind: "duplicate", memory: duplicate }
  if (archived) return undefined

  const key = candidate.key?.trim().toLowerCase()
  const sameKey = key && peers.find((memory) => memory.key?.trim().toLowerCase() === key)
  if (sameKey) return { kind: "conflict", memory: sameKey }

  const terms = meaningfulTerms(candidate.text)
  let best: { memory: ComparableMemory; overlap: number } | undefined
  for (const memory of peers) {
    memory.terms ??= meaningfulTerms(memory.text)
    const overlap = termOverlap(terms, memory.terms)
    if (overlap >= 0.5 && (!best || overlap > best.overlap)) best = { memory, overlap }
  }
  return best && { kind: "conflict", memory: best.memory }
}

export function previewMemoryImport(
  raw: string,
  existing: readonly Memory[],
  options: PreviewMemoryImportOptions = {}
): MemoryImportPreview {
  const trimmed = raw.trim()
  const emptyCounts = {
    total: 0,
    add: 0,
    duplicate: 0,
    conflict: 0,
    blockedPii: 0,
    needsTarget: 0,
    pendingReview: 0,
    sensitive: 0,
  }
  if (!trimmed) {
    return {
      ok: false,
      format: "invalid",
      error: "empty_input",
      items: [],
      unknownProjects: [],
      counts: emptyCounts,
    }
  }

  const looksJson = trimmed.startsWith("{") || trimmed.startsWith("[")
  let format: "json" | "markdown" = looksJson ? "json" : "markdown"
  let parsedCandidates = looksJson ? parseJsonCandidates(trimmed) : null
  if (looksJson && parsedCandidates === null) {
    return {
      ok: false,
      format: "invalid",
      error: "invalid_json",
      items: [],
      unknownProjects: [],
      counts: emptyCounts,
    }
  }
  if (!parsedCandidates) {
    format = "markdown"
    parsedCandidates = parseMarkdownCandidates(trimmed)
  }

  if (parsedCandidates.length === 0) {
    return {
      ok: false,
      format: "invalid",
      error: "no_memories_found",
      items: [],
      unknownProjects: [],
      counts: emptyCounts,
    }
  }

  const items: MemoryImportPreviewItem[] = []
  const counts = { ...emptyCounts, total: parsedCandidates.length }

  const unknownProjects = new Map<string, number>()
  const stored: ComparableMemory[] = existing
    .filter((row) => row.revisionOf === undefined)
    .map((row) => ({ ...row, archived: row.status !== "active", stored: row }))
  // Entries already accepted from this file, latest first: they will be stored
  // before the next one, so it has to be compared with them too.
  const accepted: ComparableMemory[] = []

  parsedCandidates.forEach((rawCandidate, index) => {
    const { candidate, placed } = placeCandidate(rawCandidate, options)
    if (!options.redirectTo && isUnknownProject(rawCandidate, options)) {
      const source = rawCandidate.projectId ?? ""
      unknownProjects.set(source, (unknownProjects.get(source) ?? 0) + 1)
    }

    const sensitivity = classifySensitiveMemoryTopic(candidate.text)
    const quarantineSensitive = sensitivity.sensitive && !options.allowSensitiveTopics
    const match = placed ? findMatch(candidate, [...accepted, ...stored]) : undefined
    const isProcedural =
      candidate.type === "procedural" || match?.memory.stored?.type === "procedural"
    const trustPosture: MemoryImportTrustPosture = quarantineSensitive
      ? "quarantined_sensitive"
      : isProcedural
        ? "pending_instruction"
        : "unreviewed"
    const effectiveReviewStatus: MemoryReviewStatus = isProcedural
      ? "pending_instruction"
      : "unreviewed"
    const effectiveTrustState: MemoryTrustState =
      quarantineSensitive || isProcedural ? "quarantined" : "untrusted"
    const effectiveSensitivity: MemorySensitivity = sensitivity.sensitive ? "sensitive" : "normal"

    const disposition: MemoryImportDisposition =
      options.isPiiSafe && !options.isPiiSafe(candidate.text)
        ? "blocked_pii"
        : placed
          ? (match?.kind ?? "add")
          : "needs_target"
    if (disposition === "add") counts.add += 1
    else if (disposition === "duplicate") counts.duplicate += 1
    else if (disposition === "conflict") counts.conflict += 1
    else if (disposition === "needs_target") counts.needsTarget += 1
    else counts.blockedPii += 1

    if (disposition === "add" || disposition === "conflict") {
      counts.pendingReview += 1
      if (sensitivity.sensitive) counts.sensitive += 1
      accepted.unshift({ ...candidate, archived: Boolean(candidate.archived), index })
    }

    items.push({
      index,
      candidate,
      disposition,
      ...(match && disposition !== "blocked_pii"
        ? {
            existingText: match.memory.text,
            ...(match.memory.stored
              ? { existingId: match.memory.stored.id, existingVersion: match.memory.stored.version }
              : { matchedIndex: match.memory.index }),
          }
        : {}),
      trustPosture,
      sensitiveCategories: sensitivity.categories,
      effectiveReviewStatus,
      effectiveTrustState,
      effectiveSensitivity,
    })
  })

  return {
    ok: true,
    format,
    items,
    unknownProjects: [...unknownProjects].map(([id, count]) => ({ id, count })),
    counts,
  }
}

export type MemoryImportStep =
  | {
      kind: "create"
      item: MemoryImportPreviewItem
      /** Kept next to what it contradicts: a stored memory, or an earlier entry. */
      conflictsWith?: { memoryId: string } | { index: number }
    }
  | {
      kind: "replace"
      item: MemoryImportPreviewItem
      memoryId: string
      /** The version the user compared the entry with. */
      expectedVersion: number
    }

/**
 * Exactly what applying a reviewed preview does, in order. Entries that are
 * duplicates, blocked or without a target take no step.
 */
export function planMemoryImport(
  preview: MemoryImportPreview,
  choose: (item: MemoryImportPreviewItem) => MemoryImportConflictChoice
): MemoryImportStep[] {
  const steps = new Map<number, MemoryImportStep>()
  for (const item of preview.items) {
    if (item.disposition === "add") {
      steps.set(item.index, { kind: "create", item })
      continue
    }
    if (item.disposition !== "conflict") continue
    const choice = choose(item)
    if (choice === "skip") continue
    const { existingId, existingVersion, matchedIndex } = item
    if (existingId !== undefined && existingVersion !== undefined) {
      steps.set(
        item.index,
        choice === "overwrite"
          ? { kind: "replace", item, memoryId: existingId, expectedVersion: existingVersion }
          : { kind: "create", item, conflictsWith: { memoryId: existingId } }
      )
      continue
    }
    // It contradicts an earlier entry, which the user may have skipped.
    const earlier = matchedIndex === undefined ? undefined : steps.get(matchedIndex)
    if (matchedIndex === undefined || !earlier) {
      steps.set(item.index, { kind: "create", item })
    } else if (choice === "keep-both") {
      steps.set(item.index, { kind: "create", item, conflictsWith: { index: matchedIndex } })
    } else {
      // The later entry takes the earlier one's place, whatever that was doing.
      steps.delete(matchedIndex)
      steps.set(item.index, { ...earlier, item })
    }
  }
  return [...steps.values()]
}
