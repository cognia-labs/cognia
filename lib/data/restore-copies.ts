/**
 * The one id mapping a "duplicate" restore follows, shared by the package and
 * the stream reader.
 *
 * A row that already exists here is restored as a copy under a new id. Every
 * row that names it has to name the copy, or the copy arrives without its
 * files and history while the original gains someone else's. The ids are
 * planned from the whole backup before the first write, because a stream can
 * carry a row before the one it names.
 *
 * Sites, eval datasets, memories and the authored tables plan their own ids
 * (`apply-package.ts`, `authored-content.ts`); their references to the rows
 * planned here still resolve through this file.
 */
import type { CogniaDB } from "@/lib/db/schema"
import type { ContextCommentRow } from "@cognia/plugin-contract/types/context-comment"
import type { LibraryItemRow } from "@/lib/db/files-library-types"
import type { TwinChunk, TwinProfile } from "@cognia/plugin-contract/types/twin/index"
import type { AuthoredContentTable, AuthoredIdMaps } from "./authored-content"
import type { BackupPayloadV3, ImportOptions } from "./types"
import { newRowId } from "@/lib/db/row-id"

/** Sections whose rows other rows name, with the prefix of a copy's id. */
const COPY_PREFIX = {
  characters: "char",
  skills: "skill",
  teams: "team",
  promptPresets: "preset",
  mcpServers: "mcp",
  scheduledTasks: "task",
  artifacts: "art",
  canvasDocuments: "doc",
  canvasVersions: "ver",
  contextComments: "cmt",
  twins: "twin",
  twinSources: "tsrc",
  twinChunks: "tchk",
  twinDrafts: "tdr",
  twinJobs: "twj",
  botDefinitions: "botdef",
  agentPlans: "plan",
  sessions: "s",
  messages: "m",
} as const

export type CopiedSection = keyof typeof COPY_PREFIX

/** A local built-in is never replaced or copied, so references to it stay. */
const WITH_BUILT_INS: ReadonlySet<CopiedSection> = new Set([
  "characters",
  "skills",
  "teams",
  "promptPresets",
])
const CONVERSATION_SECTIONS: ReadonlySet<CopiedSection> = new Set(["sessions", "messages"])

function isCopiedSection(section: string): section is CopiedSection {
  return Object.hasOwn(COPY_PREFIX, section)
}

/** The ids a backup carries for the rows other rows name. */
export class CopyCandidates {
  readonly ids = new Map<CopiedSection, Set<string>>()

  add(section: string, rows: unknown): void {
    // A backup carries canvas comments twice, under the same ids.
    const name = section === "canvasComments" ? "contextComments" : section
    if (!isCopiedSection(name) || !Array.isArray(rows)) return
    const ids = this.ids.get(name) ?? new Set<string>()
    for (const row of rows) {
      const id = (row as { id?: unknown } | null)?.id
      if (typeof id === "string") ids.add(id)
    }
    this.ids.set(name, ids)
  }
}

/** The new id of every row a restore copies. Empty unless it duplicates. */
export class RestoreCopies {
  private readonly maps = new Map<CopiedSection, Map<string, string>>()

  /** Live: a row copied without being planned is recorded here as it is written. */
  ids(section: CopiedSection): Map<string, string> {
    let map = this.maps.get(section)
    if (!map) {
      map = new Map()
      this.maps.set(section, map)
    }
    return map
  }

  copyOf(section: CopiedSection, id: string): string | undefined {
    return this.maps.get(section)?.get(id)
  }

  get empty(): boolean {
    for (const map of this.maps.values()) if (map.size > 0) return false
    return true
  }
}

const LOOKUP_BATCH = 500

/** Decide which rows are copied, and their ids, before anything is written. */
export async function planRestoreCopies(
  db: CogniaDB,
  candidates: CopyCandidates,
  options: Pick<ImportOptions, "mergeStrategy" | "includeSessions">
): Promise<RestoreCopies> {
  const copies = new RestoreCopies()
  if (options.mergeStrategy !== "duplicate") return copies
  for (const [section, ids] of candidates.ids) {
    if (!options.includeSessions && CONVERSATION_SECTIONS.has(section)) continue
    const planned = copies.ids(section)
    const table = db.table<{ id: string; isBuiltIn?: boolean }, string>(section)
    const all = [...ids]
    for (let offset = 0; offset < all.length; offset += LOOKUP_BATCH) {
      const batch = all.slice(offset, offset + LOOKUP_BATCH)
      const existing = WITH_BUILT_INS.has(section)
        ? (await table.bulkGet(batch)).flatMap((row) => (row && !row.isBuiltIn ? [row.id] : []))
        : await table.where(":id").anyOf(batch).primaryKeys()
      for (const id of existing) planned.set(id, newRowId(COPY_PREFIX[section]))
    }
  }
  return copies
}

/** The same plan for a package that is already in memory. */
export function planPackageCopies(
  db: CogniaDB,
  payload: BackupPayloadV3,
  options: Pick<ImportOptions, "mergeStrategy" | "includeSessions">
): Promise<RestoreCopies> {
  const candidates = new CopyCandidates()
  if (options.mergeStrategy === "duplicate") {
    for (const [section, rows] of Object.entries(payload)) candidates.add(section, rows)
  }
  return planRestoreCopies(db, candidates, options)
}

type Parent = CopiedSection | AuthoredContentTable
/**
 * A path to one id or a list of ids. `[]` steps into every element of an
 * array, `{}` into a value stored as a JSON string.
 */
type Reference = readonly [path: string, ...parents: Parent[]]

const REFERENCES: Readonly<Record<string, readonly Reference[]>> = {
  skillResources: [["skillId", "skills"]],
  characters: [
    ["skillIds", "skills"],
    ["mcpServerIds", "mcpServers"],
    ["twinId", "twins"],
  ],
  teams: [
    ["supervisorCharacterId", "characters"],
    ["mcpServerIds", "mcpServers"],
    ["members[].characterId", "characters"],
    ["members[].handoffTargets", "characters"],
    ["members[].mcpServerIdsOverride", "mcpServers"],
  ],
  promptPresets: [
    ["skillIds", "skills"],
    ["mcpServerIds", "mcpServers"],
  ],
  chatTemplates: [
    ["launchSpec.skillIds", "skills"],
    ["launchSpec.mcpServerIds", "mcpServers"],
    ["launchSpec.characterId", "characters"],
    ["launchSpec.squadId", "agentTeams"],
    ["launchSpec.workspace.projectId", "projects"],
  ],
  artifacts: [["messageId", "messages"]],
  artifactVersions: [["artifactId", "artifacts"]],
  canvasDocuments: [
    ["currentVersionId", "canvasVersions"],
    ["sourceArtifactId", "artifacts"],
    ["returnContext.activeArtifactId", "artifacts"],
  ],
  canvasVersions: [["documentId", "canvasDocuments"]],
  canvasSessions: [["documentId", "canvasDocuments"]],
  contextComments: [["parentId", "contextComments"]],
  twinSources: [["twinId", "twins"]],
  twinChunks: [
    ["twinId", "twins"],
    ["sourceId", "twinSources"],
  ],
  twinProfile: [
    ["twinId", "twins"],
    ["styleSamples[].sourceChunkId", "twinChunks"],
    ["playbooks[].examples[].sourceChunkIds", "twinChunks"],
    ["playbooks[].promotedToSkillId", "skills"],
    ["entities[].firstSeenChunkId", "twinChunks"],
    ["decisions[].sourceChunkIds", "twinChunks"],
  ],
  twinDrafts: [
    ["twinId", "twins"],
    ["jobId", "twinJobs"],
    ["provenance.chunkIds", "twinChunks"],
    ["acceptedAsId", "characters", "skills"],
  ],
  twinJobs: [
    ["twinId", "twins"],
    ["sourceIds", "twinSources"],
    ["outputDraftIds", "twinDrafts"],
  ],
  botDefinitions: [
    ["character", "characters"],
    ["team", "agentTeams"],
    ["workflow", "workflows"],
  ],
  botInstallations: [
    ["definitionId", "botDefinitions"],
    ["projectId", "projects"],
  ],
  workflowApps: [["workflowId", "workflows"]],
  petState: [
    ["characterId", "characters"],
    ["conversationId", "sessions"],
  ],
  petCharacterBindings: [["characterId", "characters"]],
  scheduledTasks: [
    ["trigger{}.dependsOn", "scheduledTasks"],
    ["payload{}.executionContext.projectId", "projects"],
    ["payload{}.executionContext.workspaceBinding.projectId", "projects"],
    ["onSuccessTaskIds{}", "scheduledTasks"],
    ["onFailureTaskIds{}", "scheduledTasks"],
    ["createdBy{}.sessionId", "sessions"],
    ["payload{}.sessionId", "sessions"],
    ["payload{}.characterId", "characters"],
    ["payload{}.teamId", "teams", "agentTeams"],
    ["payload{}.skillId", "skills"],
    ["payload{}.disabledSkillIds", "skills"],
    ["payload{}.mcpServerIds", "mcpServers"],
    ["payload{}.twinId", "twins"],
    ["payload{}.sourceIds", "twinSources"],
    ["payload{}.planId", "agentPlans"],
    ["payload{}.workflowId", "workflows"],
  ],
  memories: [
    ["characterId", "characters"],
    ["sourceSessionId", "sessions"],
    ["sourceMessageId", "messages"],
  ],
  memoryEvidence: [
    ["sessionId", "sessions"],
    ["messageId", "messages"],
    ["sourceId", "messages"],
  ],
  memoryJobs: [
    ["characterId", "characters"],
    ["sessionId", "sessions"],
    ["checkpoint.firstMessageId", "messages"],
    ["checkpoint.lastMessageId", "messages"],
  ],
  memoryAuditEvents: [["sessionId", "sessions"]],
  sessions: [
    ["characterId", "characters"],
    ["teamId", "teams"],
    ["activePresetId", "promptPresets"],
    ["disabledSkillIds", "skills"],
    ["trialSkillId", "skills"],
  ],
  messages: [["senderId", "characters"]],
  chatGoals: [["characterId", "characters"]],
  agentPlans: [["characterId", "characters"]],
  loops: [["scheduledTaskId", "scheduledTasks"]],
}

type Resolve = (id: string) => string

function mapIds(value: unknown, resolve: Resolve): unknown {
  if (typeof value === "string") return resolve(value)
  if (!Array.isArray(value)) return value
  const next = value.map((entry) => (typeof entry === "string" ? resolve(entry) : entry))
  return next.some((entry, index) => entry !== value[index]) ? next : value
}

/** Rewrite the ids at `path`, copying only what changes. */
function rewrite(value: unknown, path: readonly string[], resolve: Resolve): unknown {
  const [step, ...rest] = path
  if (step === undefined) return mapIds(value, resolve)
  if (!value || typeof value !== "object") return value
  const each = step.endsWith("[]")
  const json = step.endsWith("{}")
  const key = each || json ? step.slice(0, -2) : step
  if (!Object.hasOwn(value, key)) return value
  const current = (value as Record<string, unknown>)[key]
  let next: unknown
  if (json) {
    if (typeof current !== "string") return value
    let parsed: unknown
    try {
      parsed = JSON.parse(current)
    } catch {
      return value
    }
    const rewritten = rewrite(parsed, rest, resolve)
    next = rewritten === parsed ? current : JSON.stringify(rewritten)
  } else if (each) {
    if (!Array.isArray(current)) return value
    const entries = current.map((entry) => rewrite(entry, rest, resolve))
    next = entries.some((entry, index) => entry !== current[index]) ? entries : current
  } else {
    next = rewrite(current, rest, resolve)
  }
  return next === current ? value : { ...value, [key]: next }
}

const COMMENT_PARENTS: Partial<Record<ContextCommentRow["resourceKind"], readonly Parent[]>> = {
  "canvas-document": ["canvasDocuments"],
  artifact: ["artifacts"],
  session: ["sessions"],
  workflow: ["workflows"],
}

/**
 * Point rows of `section` at the copies this restore makes. `authored` holds
 * the ids the authored tables got, which plan their own copies.
 */
export function remapToCopies<T>(
  section: string,
  rows: readonly T[],
  copies: RestoreCopies,
  authored: AuthoredIdMaps = {}
): T[] {
  const resolve = (parents: readonly Parent[], id: string): string => {
    for (const parent of parents) {
      const copy = isCopiedSection(parent)
        ? copies.copyOf(parent, id)
        : authored[parent as AuthoredContentTable]?.get(id)
      if (copy) return copy
    }
    return id
  }
  const references = (REFERENCES[section] ?? []).map(
    ([path, ...parents]) => [path.split("."), parents] as const
  )
  if (references.length === 0 && section !== "libraryItems") return [...rows]
  return rows.map((row) => {
    let next: unknown = row
    for (const [path, parents] of references) {
      next = rewrite(next, path, (id) => resolve(parents, id))
    }
    if (section === "contextComments") {
      const comment = next as ContextCommentRow
      const resourceId = resolve(COMMENT_PARENTS[comment.resourceKind] ?? [], comment.resourceId)
      if (resourceId !== comment.resourceId) next = { ...comment, resourceId }
    } else if (section === "libraryItems") {
      const item = next as LibraryItemRow
      const parents: readonly Parent[] =
        item.kind === "artifact" ? ["artifacts"] : item.kind === "canvas" ? ["canvasDocuments"] : []
      const sourceId = resolve(parents, item.sourceId)
      // The key names the source, so the copy gets an item of its own.
      if (sourceId !== item.sourceId) next = { ...item, sourceId, key: `${item.kind}:${sourceId}` }
    } else if (section === "twinProfile") {
      const profile = next as TwinProfile
      const id = resolve(["twins"], profile.id)
      if (id !== profile.id) next = { ...profile, id }
    } else if (section === "twinChunks") {
      next = detachTwinVector(row as TwinChunk, next as TwinChunk, copies)
    }
    return next as T
  })
}

/**
 * A copied fragment has no vector yet. Left with the original's vector id and
 * collection, removing or re-indexing the copied twin would delete vectors the
 * original twin still searches.
 */
function detachTwinVector(source: TwinChunk, chunk: TwinChunk, copies: RestoreCopies): TwinChunk {
  const copyId = copies.copyOf("twinChunks", source.id)
  if (!copyId && chunk.twinId === source.twinId) return chunk
  const collection = source.vectorCollection ?? ""
  const shared = collection.endsWith(source.twinId)
    ? collection.slice(0, -source.twinId.length)
    : `${collection}_`
  return {
    ...chunk,
    ...(collection && chunk.twinId !== source.twinId
      ? { vectorCollection: shared + chunk.twinId }
      : {}),
    ...(copyId ? { vectorDocId: copyId } : {}),
  }
}
