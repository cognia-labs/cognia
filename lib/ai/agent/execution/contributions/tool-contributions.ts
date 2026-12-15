import { copyPersonalOperation } from "@/lib/execution/personal-operation"
/**
 * In-process tools that feature modules contribute (ADR-0250 §14 amendment).
 *
 * A module declares each tool's consent and effect in its manifest's
 * `tools.declare` and names a file exporting `toolFamily`. The generated
 * registry `lib/modules/generated/tools.ts` lists the declarations as data
 * and each family lazily, so the resolver and the dispatcher import no
 * module.
 *
 * - Resolution: {@link collectContributedTools} asks every active family's
 *   `surface` what this run is offered, concurrently and under one deadline,
 *   and returns the manifest entries, the consent tier derived from the
 *   declarations of exactly the offered tools, and their instructions. A
 *   tier can therefore never be offered apart from its tools.
 * - Failure: a family whose file does not load, whose `surface` throws or
 *   misses the deadline, or which offers a tool it did not declare (or
 *   another module's) is left out of the run and reported. Tools only add,
 *   so no failure refuses the turn.
 * - Dispatch: {@link findContributedTool} and {@link runContributedTool}
 *   route a call by name to the family that declared it.
 */

import { loggers } from "@cognia/logging"
import { MODULE_TOOLS } from "@/lib/modules/generated/tools"
import type {
  ModuleToolDeclaration,
  ModuleToolEntry,
  ModuleToolFamily,
  ModuleToolsEntry,
  ToolCallContext,
  ToolSurfaceContext,
  ToolSurfaceHost,
} from "@/lib/modules/manifest-types"
import { findDeclaredModuleTool, type DeclaredModuleTool } from "@/lib/modules/tool-declarations"
import { detectPlatform, isCliHost, isHeadlessHost } from "@/lib/platform/detect"
import { readContextSessionState } from "@/lib/ai/agent/execution/contributions/context-session-state"
import type {
  PermissionVerdict,
  Ruleset,
} from "@cognia/plugin-contract/lib/claude/permissions/ruleset"

/** How long all families together may take to say what a run is offered. */
export const TOOL_SURFACE_DEADLINE_MS = 2_000

/** The MCP server the sidecar mounts plugin tools on; rules carry both spellings. */
const PLUGIN_TOOLS_SERVER_NAME = "cognia-plugin-tools"

/** A contributed tool as `SendOptions.pluginTools` carries it. */
export interface ContributedPluginTool {
  name: string
  description: string
  jsonSchema: Record<string, unknown>
  /** `cognia-<module>-builtin`: the id the built-in families have always used. */
  pluginId: string
  /** Set for `consent: "per-call"`: every call asks a human. */
  requiresApproval?: true
  timeoutMs?: number
  pathParams?: string[]
  access?: "read" | "write"
}

/** A family left out of a run, and why. */
export interface SkippedToolFamily {
  module: string
  error: unknown
}

export interface ContributedTools {
  tools: ContributedPluginTool[]
  /** The lowest ruleset layer for exactly the offered tools; empty when none are. */
  ruleset: Ruleset
  /** Each offering family's instructions, in module id order. */
  instructions: string[]
  skipped: SkippedToolFamily[]
}

/** The host a run is being resolved on, as a family sees it. */
export function toolSurfaceHost(): ToolSurfaceHost {
  // The CLI's serve command installs both markers, but owns a brain session store.
  if (isHeadlessHost()) return "brain"
  if (isCliHost()) return "cli"
  const platform = detectPlatform()
  if (platform === "tauri") return "desktop"
  if (platform === "mobile") return "mobile"
  return "web"
}

/** The plugin id a module's tools travel under. */
export function contributedToolPluginId(module: string): string {
  return `cognia-${module}-builtin`
}

// Host tools not owned by a module declaration. Keep discovery, registration
// and dispatch on the same precedence without loading any tool implementation.
const HOST_TOOL_OWNERS: Readonly<Record<string, string>> = {
  web_search: "cognia-web-builtin",
  web_fetch: "cognia-web-builtin",
  ask_user: "cognia-ask-user",
  create_plan: "cognia-plan",
  update_plan: "cognia-plan",
  dispatch_agent: "cognia-dispatch-agent",
  Task: "cognia-dispatch-agent",
  Skill: "cognia-skill-builtin",
  load_skill: "cognia-skill-builtin",
  load_skill_resource: "cognia-skill-builtin",
  list_sessions: "cognia-session-peer-builtin",
  send_session_message: "cognia-session-peer-builtin",
  attachment_list: "cognia-attachment-builtin",
  attachment_search: "cognia-attachment-builtin",
  attachment_read: "cognia-attachment-builtin",
  deliver_file: "cognia-deliverable-builtin",
  working_set: "cognia-working-set-builtin",
}

// Host-owned built-ins that only read.
const HOST_LOCAL_READS: ReadonlySet<string> = new Set([
  "list_sessions",
  "attachment_list",
  "attachment_search",
  "attachment_read",
  "Skill",
  "load_skill",
  "load_skill_resource",
])

/**
 * Whether a bare tool name is a read the Host owns: a tool its module owns
 * and declares `effect: "read"`, or one of the Host's read built-ins. These
 * are the only Host tools a run carrying personal content may call (ADR-0243
 * 3C §4); every tool host and the dispatcher ask this one question.
 */
export function isHostOwnedReadTool(
  name: string,
  entries: readonly ModuleToolsEntry[] = MODULE_TOOLS
): boolean {
  const owner = toolOwnerBeforePlugin(name, entries)
  if (!owner) return false
  const declared = findContributedTool(name, entries)
  return declared && owner === contributedToolPluginId(declared.module)
    ? declared.declaration.effect === "read"
    : HOST_LOCAL_READS.has(name)
}

/** The owner that precedes plugins; a fallback declaration leaves plugins first. */
export function toolOwnerBeforePlugin(
  name: string,
  entries: readonly ModuleToolsEntry[] = MODULE_TOOLS
): string | undefined {
  const declared = findDeclaredModuleTool(
    name,
    entries.filter((entry) => Object.hasOwn(entry.declare, name))
  )
  if (declared && declared.declaration.precedence !== "fallback")
    return contributedToolPluginId(declared.module)
  return Object.hasOwn(HOST_TOOL_OWNERS, name) ? HOST_TOOL_OWNERS[name] : undefined
}

/** Merge advertised entries with exactly the ownership rule used at dispatch. */
export function mergeContributedTools<T extends { name: string; pluginId: string }>(
  existing: readonly T[],
  contributed: readonly T[]
): T[] {
  const tools = new Map(existing.map((tool) => [tool.name, tool]))
  for (const tool of contributed) {
    if (!tools.has(tool.name) || toolOwnerBeforePlugin(tool.name) === tool.pluginId)
      tools.set(tool.name, tool)
  }
  return [...tools.values()]
}

/**
 * The consent tier of a declaration: `"per-call"` asks, and more (see
 * `requiresApproval`); `"default"` has none, so no rule is written for it.
 */
export function verdictFor(declaration: ModuleToolDeclaration): PermissionVerdict | null {
  if (declaration.consent === "default") return null
  return declaration.consent === "allow" ? "allow" : "ask"
}

/** The ruleset layer for offered tools: both the bare and the MCP-prefixed spelling. */
export function rulesetForTools(
  tools: readonly { name: string; declaration: ModuleToolDeclaration }[]
): Ruleset {
  const rules: Ruleset = {}
  for (const { name, declaration } of tools) {
    const verdict = verdictFor(declaration)
    if (verdict === null) continue
    rules[name] = verdict
    rules[`mcp__${PLUGIN_TOOLS_SERVER_NAME}__${name}`] = verdict
  }
  return rules
}

const loaded = new Map<string, ModuleToolFamily>()
const loading = new Map<string, Promise<ModuleToolFamily>>()

function checkFamily(module: string, family: unknown): ModuleToolFamily {
  const candidate = family as Partial<ModuleToolFamily> | null | undefined
  if (!candidate || typeof candidate !== "object")
    throw new Error(`${module}: \`toolFamily\` is not an object`)
  if (typeof candidate.surface !== "function")
    throw new Error(`${module}: toolFamily.surface is not a function`)
  if (typeof candidate.run !== "function")
    throw new Error(`${module}: toolFamily.run is not a function`)
  return candidate as ModuleToolFamily
}

/** A module's family, loaded once; a failed load is retried by the next caller. */
function loadFamily(entry: ModuleToolsEntry): Promise<ModuleToolFamily> {
  const known = loaded.get(entry.module)
  if (known) return Promise.resolve(known)
  let pending = loading.get(entry.module)
  if (!pending) {
    pending = entry
      .load()
      .then(({ toolFamily }) => {
        const family = checkFamily(entry.module, toolFamily)
        loaded.set(entry.module, family)
        return family
      })
      .finally(() => loading.delete(entry.module))
    loading.set(entry.module, pending)
  }
  return pending
}

/** The manifest entry for one offered tool, or the reason the family is refused. */
function checkEntry(
  entry: ModuleToolsEntry,
  tool: ModuleToolEntry,
  seen: Set<string>
): ContributedPluginTool {
  if (!tool || typeof tool.name !== "string")
    throw new Error(`${entry.module}: an offered tool has no name`)
  const declaration = entry.declare[tool.name]
  if (!declaration)
    throw new Error(`${entry.module}: offers ${tool.name}, which its manifest does not declare`)
  if (seen.has(tool.name)) throw new Error(`${entry.module}: offers ${tool.name} twice`)
  if (typeof tool.description !== "string" || tool.description.trim() === "")
    throw new Error(`${entry.module}/${tool.name}: no description`)
  if (!tool.jsonSchema || typeof tool.jsonSchema !== "object" || Array.isArray(tool.jsonSchema))
    throw new Error(`${entry.module}/${tool.name}: jsonSchema is not an object`)
  seen.add(tool.name)
  return {
    name: tool.name,
    description: tool.description,
    jsonSchema: tool.jsonSchema,
    pluginId: contributedToolPluginId(entry.module),
    ...(declaration.consent === "per-call" ? { requiresApproval: true as const } : {}),
    ...(tool.timeoutMs !== undefined ? { timeoutMs: tool.timeoutMs } : {}),
    ...(tool.pathParams !== undefined ? { pathParams: [...tool.pathParams] } : {}),
    ...(tool.access !== undefined ? { access: tool.access } : {}),
  }
}

/** Filter only declared prerequisites, before paying for the family import. */
function appliesToTurn(entry: ModuleToolsEntry, ctx: ToolSurfaceContext): boolean {
  if (entry.stage === "experimental") return false
  const { when } = entry
  if (!when) return true
  if (when.hosts && !when.hosts.includes(ctx.host)) return false
  if (when.selfInvoke && ctx.settings?.selfInvokeTools?.[when.selfInvoke] !== true) return false
  for (const requirement of when.requires ?? []) {
    if (requirement === "session" && !ctx.session?.id) return false
    if (requirement === "project" && !ctx.activeProject) return false
    if (requirement === "a2ui" && ctx.a2ui !== true) return false
    if (requirement === "nonIm" && ctx.session?.platformBinding?.adapterId) return false
  }
  return true
}

/**
 * What every active module offers this run, in module id order and then the
 * order each family offers its tools.
 */
export async function collectContributedTools(
  ctx: ToolSurfaceContext,
  entries: readonly ModuleToolsEntry[] = MODULE_TOOLS,
  deadlineMs: number = TOOL_SURFACE_DEADLINE_MS
): Promise<ContributedTools> {
  const active = entries.filter((entry) => appliesToTurn(entry, ctx))
  const result: ContributedTools = { tools: [], ruleset: {}, instructions: [], skipped: [] }
  if (active.length === 0) return result

  const controller = new AbortController()
  const durationsMs: Record<string, number> = {}
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const reason = new Error(`no answer within ${deadlineMs} ms`)
      reject(reason)
      controller.abort(reason)
    }, deadlineMs)
  })
  deadline.catch(() => undefined)
  try {
    const surfaces = await Promise.allSettled(
      active.map((entry) => {
        const start = performance.now()
        return Promise.race([
          loadFamily(entry).then((family) => {
            controller.signal.throwIfAborted()
            return family.surface({
              ...ctx,
              signal: controller.signal,
              sessionState: (contributionId) =>
                ctx.session
                  ? readContextSessionState(ctx.session.id, `${entry.module}.${contributionId}`)
                  : undefined,
            })
          }),
          deadline,
        ]).finally(() => {
          durationsMs[entry.module] = performance.now() - start
        })
      })
    )
    loggers.agent.debug("tool surface timings", { host: ctx.host, durationsMs })
    const offered: { name: string; declaration: ModuleToolDeclaration }[] = []
    const taken = new Set<string>()
    surfaces.forEach((outcome, index) => {
      const entry = active[index]
      try {
        if (outcome.status === "rejected") throw outcome.reason
        const surface = outcome.value
        if (!surface) return
        if (!Array.isArray(surface.tools))
          throw new Error(`${entry.module}: surface.tools is not a list`)
        if (surface.instructions !== undefined && typeof surface.instructions !== "string")
          throw new Error(`${entry.module}: surface.instructions is not text`)
        const seen = new Set<string>()
        const tools = surface.tools.map((tool) => checkEntry(entry, tool, seen))
        const clash = tools.find((tool) => taken.has(tool.name))
        if (clash)
          throw new Error(`${entry.module}: ${clash.name} is already offered by another module`)
        if (tools.length === 0) return
        for (const tool of tools) {
          taken.add(tool.name)
          offered.push({ name: tool.name, declaration: entry.declare[tool.name] })
        }
        result.tools.push(...tools)
        const instructions = surface.instructions?.trim()
        if (instructions) result.instructions.push(instructions)
      } catch (error) {
        result.skipped.push({ module: entry.module, error })
      }
    })
    result.ruleset = rulesetForTools(offered)
    return result
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * The declared tool a call names, when an active module declares it. Calls
 * arrive with bare names; an `experimental` module's tools are never routed.
 */
export function findContributedTool(
  name: string,
  entries: readonly ModuleToolsEntry[] = MODULE_TOOLS
): DeclaredModuleTool | undefined {
  const tool = findDeclaredModuleTool(name, entries)
  return tool && tool.entry.stage !== "experimental" && tool.name === name ? tool : undefined
}

/**
 * Run one call through the family that declared its tool. The call reads the
 * session state its own module's context contributions left, never another
 * module's.
 */
export async function runContributedTool(
  tool: DeclaredModuleTool,
  args: Record<string, unknown>,
  call: ToolCallContext
): Promise<unknown> {
  const { assertPersonalToolEgress } = await import("@/lib/execution/personal-egress")
  const family = await loadFamily(tool.entry)
  await assertPersonalToolEgress(tool.name, call, tool.declaration.effect === "read")
  const owner = tool.entry.module
  return family.run(
    tool.name,
    args,
    copyPersonalOperation(call, {
      ...call,
      sessionState: (contributionId) =>
        readContextSessionState(call.sessionId, `${owner}.${contributionId}`),
    })
  )
}

/** Test helper: forget every loaded family. */
export function __resetContributedToolsForTests(): void {
  loaded.clear()
  loading.clear()
}
