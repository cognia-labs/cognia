import type { Skill, SkillResource } from "@cognia/agent-config-types"
import { getSkill as getStoredSkill } from "@/lib/db/skills"
import { listResourcesForSkill } from "@/lib/db/skill-resources"
import { getSkill as getPluginSkill } from "@/lib/plugin/registries/skill-registry"
import { validateResourcePath } from "@/lib/skills/bundle/limits"
import { getCatalogSkill, resolveBuiltinSkillIdentity } from "@/lib/skills/built-in-catalog"
import { loadBuiltInResourceOverlay } from "@/lib/skills/built-in-resource-overlay"
import { countDeliveredSkills } from "@/lib/skills/usage"

export const MAX_SKILL_RESOURCE_TEXT_BYTES = 64 * 1024

interface SkillLoadContext {
  turnId?: string
  attemptId?: string
  /** Canonical ids: the key for bodies, resources, usage and fork chains alike. */
  allowedSkillIds: Set<string>
  aliasToSkillId: Map<string, string>
  deliveredSkillIds: Set<string>
  allowDisabledSkillIds: Set<string>
  allowScriptMaterialization: boolean
  forkDepth: number
  forkChain: string[]
  getSkill(id: string): Promise<Skill | undefined>
  listResources(skillId: string): Promise<SkillResource[]>
  recordUsage?: (ids: string[]) => Promise<void>
  materializeSkill?: (
    skill: Skill,
    resources: readonly SkillResource[]
  ) => Promise<{ baseDir: string } | undefined>
}

export interface RuntimeLoaderDeps {
  listResources?: (skillId: string) => Promise<SkillResource[]>
  recordUsage?: (ids: string[]) => Promise<void>
  materializeSkill?: (
    skill: Skill,
    resources: readonly SkillResource[]
  ) => Promise<{ baseDir: string } | undefined>
}

export interface CreateSkillLoadContextInput {
  sessionId: string
  /** Optional frozen send identity. When supplied, every load must match it. */
  turnId?: string
  /** Optional retry identity. A retry keeps turnId and replaces attemptId. */
  attemptId?: string
  allowedSkillIds: Iterable<string>
  /** Other names the model may use, each for one of `allowedSkillIds`. */
  aliases?: ReadonlyMap<string, string>
  /** Skills whose body this run's prompt already carries: loading one is no new use. */
  deliveredSkillIds?: Iterable<string>
  /**
   * Skills in scope although their stored row is switched off: turned on for
   * this workspace, on trial, or authorized for this request.
   */
  allowDisabledSkillIds?: Iterable<string>
  /**
   * True ONLY when the session has local host shell access (desktop Tauri or
   * CLI with local cwd). Enables lazy `scripts/` materialization + `baseDir`.
   */
  allowScriptMaterialization?: boolean
  /** Current `context: fork` nesting depth (0 for top-level chat). */
  forkDepth?: number
  /** Active `context: fork` ancestor skill ids for cycle detection. */
  forkChain?: readonly string[]
  getSkill?: SkillLoadContext["getSkill"]
  listResources?: SkillLoadContext["listResources"]
  recordUsage?: SkillLoadContext["recordUsage"]
  materializeSkill?: SkillLoadContext["materializeSkill"]
}

export interface SkillResourceManifestEntry {
  path: string
  kind: SkillResource["kind"]
  encoding: "utf-8" | "base64"
  mimeType?: string
  size: number
  inline: boolean
}

const contexts = new Map<string, SkillLoadContext>()

export interface SkillLoadScope {
  sessionId: string
  turnId?: string
  attemptId?: string
}

type SkillLoadScopeInput = string | SkillLoadScope

function normalizeBuiltInStorageId(id: string): string {
  return resolveBuiltinSkillIdentity(id)?.storageId ?? id
}

function normalizedResourcePath(path: string): string {
  return path.replace(/\\/g, "/")
}

/**
 * Dexie SkillResource rows predate generated resource roles. Join by path to
 * the content-free authoritative manifest before exposing anything to a model.
 */
export function modelReadableResources(
  skillId: string,
  resources: readonly SkillResource[]
): SkillResource[] {
  const identity = resolveBuiltinSkillIdentity(skillId)
  const entry = identity ? getCatalogSkill(identity.bundleId) : undefined
  if (!entry?.resourceManifest?.length) return [...resources]
  const compliancePaths = new Set(
    entry.resourceManifest
      .filter((resource) => resource.role === "compliance")
      .map((resource) => normalizedResourcePath(resource.path))
  )
  return resources.filter((resource) => !compliancePaths.has(normalizedResourcePath(resource.path)))
}

export async function builtInCatalogResources(skillId: string): Promise<SkillResource[]> {
  return (await loadBuiltInResourceOverlay(skillId, { includeCompliance: false })) ?? []
}

/**
 * A skill's resources as a run reads them: its stored rows, the files in its
 * plugin's package, or the built-in catalog's. Exported so a playbook compiles
 * from the same `references/flow.yaml` its skill run would load.
 */
export async function listRuntimeResources(skillId: string): Promise<SkillResource[]> {
  const stored = await listResourcesForSkill(skillId)
  if (stored.length > 0) return modelReadableResources(skillId, stored)
  const plugin = getPluginSkill(skillId)
  if (plugin) {
    const { resolvePluginSkillResources } = await import("@/lib/skills/markdown-io")
    return await resolvePluginSkillResources(plugin)
  }
  return await builtInCatalogResources(skillId)
}

export function createSkillLoadContext(input: CreateSkillLoadContextInput): void {
  const allowedSkillIds = new Set([...input.allowedSkillIds].map(normalizeBuiltInStorageId))
  const aliasToSkillId = new Map<string, string>()
  for (const id of allowedSkillIds) {
    const identity = resolveBuiltinSkillIdentity(id)
    for (const alias of identity ? [identity.bundleId, identity.canonicalId] : [])
      aliasToSkillId.set(alias, id)
  }
  for (const [alias, id] of input.aliases ?? []) {
    // A name two skills share keeps its first holder; an id always wins over it.
    if (!allowedSkillIds.has(alias) && !aliasToSkillId.has(alias))
      aliasToSkillId.set(alias, normalizeBuiltInStorageId(id))
  }
  contexts.set(input.sessionId, {
    turnId: input.turnId,
    attemptId: input.attemptId,
    allowedSkillIds,
    aliasToSkillId,
    deliveredSkillIds: new Set([...(input.deliveredSkillIds ?? [])].map(normalizeBuiltInStorageId)),
    allowDisabledSkillIds: new Set(
      [...(input.allowDisabledSkillIds ?? [])].map(normalizeBuiltInStorageId)
    ),
    allowScriptMaterialization: input.allowScriptMaterialization === true,
    forkDepth: input.forkDepth ?? 0,
    forkChain: [...(input.forkChain ?? [])],
    getSkill: input.getSkill ?? getStoredSkill,
    listResources: input.listResources ?? listRuntimeResources,
    recordUsage: input.recordUsage,
    materializeSkill: input.materializeSkill,
  })
}

export function getSkillLoadForkState(scopeInput: SkillLoadScopeInput): {
  forkDepth: number
  forkChain: string[]
} {
  const scope = typeof scopeInput === "string" ? { sessionId: scopeInput } : scopeInput
  const context = contexts.get(scope.sessionId)
  return {
    forkDepth: context?.forkDepth ?? 0,
    forkChain: [...(context?.forkChain ?? [])],
  }
}

export function releaseSkillLoadContext(sessionId: string): void {
  contexts.delete(sessionId)
}

/**
 * A skill a run may load. `readContent` stands in for a body that is opened
 * only when the model asks for it.
 */
export interface LoadableSkill extends Omit<Skill, "content"> {
  content?: string
  readContent?: () => Promise<string | undefined>
}

/** Registers rows the send resolver already holds, so a load reads none of them again. */
export function registerSkillLoadContext(
  sessionId: string,
  input: {
    skills: readonly LoadableSkill[]
    /**
     * Resources for skills that exist only in memory for this run (Harness
     * Evolution probes, ADR-0237). Looked up before the skill library.
     */
    resourcesBySkillId?: ReadonlyMap<string, SkillResource[]>
  } & Pick<
    CreateSkillLoadContextInput,
    | "deliveredSkillIds"
    | "allowDisabledSkillIds"
    | "allowScriptMaterialization"
    | "forkDepth"
    | "forkChain"
    | "materializeSkill"
    | "turnId"
    | "attemptId"
  >
): void {
  const { skills, resourcesBySkillId, ...context } = input
  const byId = new Map(skills.map((skill) => [skill.id, skill]))
  const aliases = new Map<string, string>()
  for (const skill of skills) {
    for (const alias of [skill.slug, skill.canonicalId])
      if (alias && !aliases.has(alias)) aliases.set(alias, skill.id)
  }
  createSkillLoadContext({
    ...context,
    sessionId,
    allowedSkillIds: byId.keys(),
    aliases,
    getSkill: async (id) => {
      const skill = byId.get(id)
      if (!skill) return undefined
      const { readContent, ...row } = skill
      const content = row.content ?? (await readContent?.())
      return content === undefined ? undefined : { ...row, content }
    },
    ...(resourcesBySkillId?.size
      ? {
          listResources: async (id: string) =>
            resourcesBySkillId.get(id) ?? (await listRuntimeResources(id)),
        }
      : {}),
  })
}

export const clearSkillLoadContext = releaseSkillLoadContext

class SkillLoadContextError extends Error {
  constructor(
    readonly code: "missing_context" | "out_of_scope" | "stale_context",
    message: string
  ) {
    super(message)
  }
}

function requireContext(
  scopeInput: SkillLoadScopeInput,
  skillId: string
): { context: SkillLoadContext; skillId: string; sessionId: string } {
  const scope = typeof scopeInput === "string" ? { sessionId: scopeInput } : scopeInput
  const context = contexts.get(scope.sessionId)
  if (!context) {
    throw new SkillLoadContextError(
      "missing_context",
      `No active skill load context for session "${scope.sessionId}".`
    )
  }
  if (
    (context.turnId !== undefined && scope.turnId !== context.turnId) ||
    (context.attemptId !== undefined && scope.attemptId !== context.attemptId)
  ) {
    throw new SkillLoadContextError(
      "stale_context",
      `Skill load context does not match the active turn attempt for session "${scope.sessionId}".`
    )
  }
  const resolvedSkillId = context.aliasToSkillId.get(skillId) ?? normalizeBuiltInStorageId(skillId)
  if (!context.allowedSkillIds.has(resolvedSkillId)) {
    throw new SkillLoadContextError(
      "out_of_scope",
      `Skill "${skillId}" is not available in this session.`
    )
  }
  return { context, skillId: resolvedSkillId, sessionId: scope.sessionId }
}

async function readResources(
  context: SkillLoadContext,
  skillId: string,
  deps: RuntimeLoaderDeps | undefined
): Promise<SkillResource[]> {
  return modelReadableResources(
    skillId,
    await (deps?.listResources ?? context.listResources)(skillId)
  )
}

/** Count a skill as used by this run, unless the run already had its body. */
export async function markSkillDelivered(
  sessionId: string,
  skillId: string,
  deps?: RuntimeLoaderDeps
): Promise<void> {
  const context = contexts.get(sessionId)
  if (!context || context.deliveredSkillIds.has(skillId)) return
  context.deliveredSkillIds.add(skillId)
  await countDeliveredSkills(
    { sessionId, turnId: context.turnId },
    [skillId],
    deps?.recordUsage ?? context.recordUsage
  ).catch(() => undefined)
}

/** Whether a rendered skill names files only `load_skill_resource` can open. */
export function hasLoadableResources(resources: readonly SkillResource[]): boolean {
  return resources.some((resource) => !resource.inline || resource.encoding === "base64")
}

function byteSize(text: string): number {
  return new TextEncoder().encode(text).byteLength
}

function manifestEntry(resource: SkillResource): SkillResourceManifestEntry {
  return {
    path: resource.path,
    kind: resource.kind,
    encoding: resource.encoding ?? "utf-8",
    mimeType: resource.mimeType,
    size: resource.size ?? byteSize(resource.content),
    inline: resource.inline === true,
  }
}

export function renderSkillWithResources(
  skill: Skill,
  resources: readonly SkillResource[]
): string {
  resources = modelReadableResources(skill.id, resources)
  let remaining = MAX_SKILL_RESOURCE_TEXT_BYTES
  const inlineSections: string[] = []
  for (const resource of resources) {
    if (!resource.inline || (resource.encoding ?? "utf-8") !== "utf-8") continue
    const bytes = byteSize(resource.content)
    if (bytes > remaining) continue
    remaining -= bytes
    inlineSections.push(`## Resource: ${resource.path}\n\n${resource.content}`)
  }
  const manifest = resources.map(manifestEntry)
  return [
    `## ${skill.name}`,
    skill.content.trim(),
    manifest.length > 0
      ? `### Resources\n\n${manifest
          .map((entry) => `- ${entry.path} (${entry.encoding}, ${entry.size} bytes)`)
          .join("\n")}`
      : "",
    ...inlineSections,
  ]
    .filter(Boolean)
    .join("\n\n")
}

export async function loadSkillForSession(
  scope: SkillLoadScopeInput,
  skillId: string,
  deps?: RuntimeLoaderDeps
): Promise<
  | {
      ok: true
      skill: Skill
      resources: SkillResourceManifestEntry[]
      content: string
      baseDir?: string
    }
  | {
      ok: false
      code: "missing_context" | "out_of_scope" | "stale_context" | "not_found"
      error: string
    }
> {
  let context: SkillLoadContext
  let resolvedSkillId: string
  let sessionId: string
  try {
    const resolved = requireContext(scope, skillId)
    context = resolved.context
    resolvedSkillId = resolved.skillId
    sessionId = resolved.sessionId
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      ok: false,
      code: error instanceof SkillLoadContextError ? error.code : "missing_context",
      error: message,
    }
  }
  const skill = await context.getSkill(resolvedSkillId)
  if (!skill) {
    return {
      ok: false,
      code: "not_found",
      error: `Skill "${skillId}" no longer exists or cannot be read here.`,
    }
  }
  if (
    skill.status !== undefined &&
    skill.status !== "enabled" &&
    !context.allowDisabledSkillIds.has(resolvedSkillId)
  ) {
    return {
      ok: false,
      code: "out_of_scope",
      error: `Skill "${skillId}" is ${skill.status} and is not available in this session.`,
    }
  }
  // The instructions are worth having without their files; the model is told
  // which is which, and asking for a file reports the same failure.
  let resources: SkillResource[] = []
  let resourceError: string | undefined
  try {
    resources = await readResources(context, resolvedSkillId, deps)
  } catch (error) {
    resourceError = error instanceof Error ? error.message : String(error)
  }
  // A forked skill's body goes to a run that may still be refused.
  if (skill.context !== "fork") await markSkillDelivered(sessionId, resolvedSkillId, deps)
  let baseDir: string | undefined
  const shouldMaterialize =
    context.allowScriptMaterialization &&
    (Boolean(skill.nativeDirectory?.trim()) ||
      resources.some((resource) => resource.kind === "script"))
  if (shouldMaterialize) {
    try {
      const materializer =
        deps?.materializeSkill ??
        context.materializeSkill ??
        (async (s: Skill, res: readonly SkillResource[]) =>
          (await import("@/lib/skills/materialize")).materializeSkillResources(s, res))
      const materialized = await materializer(skill, resources)
      if (materialized?.baseDir) baseDir = materialized.baseDir
    } catch {
      // Best-effort materialization — never fail skill loading if disk write is unavailable.
    }
  }
  const content = [
    renderSkillWithResources(skill, resources).replace(/^## /, "# "),
    resourceError ? `The files bundled with this skill cannot be read: ${resourceError}` : "",
    baseDir ? `Base directory for scripts and bundled files: ${baseDir}` : "",
    hasLoadableResources(resources)
      ? "Use load_skill_resource to read non-inline UTF-8 resources when needed."
      : "",
  ]
    .filter(Boolean)
    .join("\n\n")
  return {
    ok: true,
    skill,
    resources: resources.map(manifestEntry),
    content,
    ...(baseDir ? { baseDir } : {}),
  }
}

function sliceUtf8(text: string, offset: number, limit: number): { text: string; end: number } {
  const bytes = new TextEncoder().encode(text)
  let start = Math.min(offset, bytes.byteLength)
  while (start < bytes.byteLength && (bytes[start] & 0xc0) === 0x80) start += 1
  let end = Math.min(start + limit, bytes.byteLength)
  while (end > start && end < bytes.byteLength && (bytes[end] & 0xc0) === 0x80) end -= 1
  if (end === start && start < bytes.byteLength) {
    end = Math.min(start + 1, bytes.byteLength)
    while (end < bytes.byteLength && (bytes[end] & 0xc0) === 0x80) end += 1
  }
  return { text: new TextDecoder("utf-8").decode(bytes.slice(start, end)), end }
}

export async function loadSkillResourceForSession(
  scope: SkillLoadScopeInput,
  skillId: string,
  path: string,
  offset = 0,
  requestedLimit = MAX_SKILL_RESOURCE_TEXT_BYTES,
  deps?: RuntimeLoaderDeps
): Promise<
  | {
      ok: true
      path: string
      binary: boolean
      content?: string
      nextOffset?: number
      mimeType?: string
      size: number
    }
  | { ok: false; code: string; error: string }
> {
  let context: SkillLoadContext
  let resolvedSkillId: string
  try {
    const resolved = requireContext(scope, skillId)
    context = resolved.context
    resolvedSkillId = resolved.skillId
  } catch (error) {
    return {
      ok: false,
      code: error instanceof SkillLoadContextError ? error.code : "missing_context",
      error: error instanceof Error ? error.message : String(error),
    }
  }
  const normalizedPath = normalizedResourcePath(path)
  const pathError = validateResourcePath(normalizedPath)
  if (pathError) return { ok: false, code: "invalid_path", error: pathError }
  let resources: SkillResource[]
  try {
    resources = await readResources(context, resolvedSkillId, deps)
  } catch (error) {
    return {
      ok: false,
      code: "unreadable",
      error: error instanceof Error ? error.message : String(error),
    }
  }
  const resource = resources.find((entry) => normalizedResourcePath(entry.path) === normalizedPath)
  if (!resource) return { ok: false, code: "not_found", error: `Resource "${path}" not found.` }
  if ((resource.encoding ?? "utf-8") === "base64") {
    const size = resource.size ?? byteSize(resource.content)
    return { ok: true, path: normalizedPath, binary: true, mimeType: resource.mimeType, size }
  }
  const size = byteSize(resource.content)
  offset = Math.max(0, Math.floor(offset))
  const limit = Math.min(MAX_SKILL_RESOURCE_TEXT_BYTES, Math.max(1, Math.floor(requestedLimit)))
  const slice = sliceUtf8(resource.content, offset, limit)
  return {
    ok: true,
    path: normalizedPath,
    binary: false,
    content: slice.text,
    nextOffset: slice.end < size ? slice.end : undefined,
    mimeType: resource.mimeType,
    size,
  }
}
