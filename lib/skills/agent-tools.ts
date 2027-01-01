/**
 * First-class `Skill` tool, host-routed like the promoted web tools.
 *
 * Claude Code parity: lets the model load a skill's instructions into the
 * conversation mid-turn and then follow them, instead of relying solely on the
 * host's surface-based auto-activation or an explicit `@skill:` mention.
 *
 * Host-routed (renderer + CLI) because resolving skill content reaches the
 * built-in catalog (`lib/skills/built-in-catalog`) and the Dexie custom-skills
 * table (`lib/db/skills`) — TS the pure `.mjs` sidecar can't import.
 * `build-options` appends {@link buildSkillManifestEntries} when the
 * `selfInvokeTools.skill` setting is on (opt-in); `agent-tool-dispatch` resolves
 * the call via {@link runSkillBuiltinTool}.
 */

import {
  getSkillLoadForkState,
  loadSkillForSession,
  loadSkillResourceForSession,
  markSkillDelivered,
  type RuntimeLoaderDeps,
  type SkillLoadScope,
} from "@/lib/skills/runtime-loader"
import type { Skill } from "@cognia/agent-config-types"

export const MAX_FORK_SKILL_DEPTH = 3

export const SKILL_TOOL_NAME = "Skill"
export const LOAD_SKILL_TOOL_NAME = "load_skill"
export const LOAD_SKILL_RESOURCE_TOOL_NAME = "load_skill_resource"

/** Synthetic plugin id tagging the promoted built-in Skill manifest entry. */
export const SKILL_BUILTIN_PLUGIN_ID = "cognia-skill-builtin"

export interface SkillBuiltinManifestEntry {
  name: string
  description: string
  jsonSchema: Record<string, unknown>
  pluginId: string
}

const SKILL_SCHEMA = {
  type: "object",
  properties: {
    name: {
      type: "string",
      description: "The skill id (or name) to load — one of the listed skills, or a custom skill.",
    },
    input: {
      type: "string",
      description: "Optional context or arguments to pass along with the skill's instructions.",
    },
  },
  required: ["name"],
} as const

/**
 * Manifest entry for the Skill tool. The description embeds the built-in skill
 * catalog so the model can discover what's available (mirrors how dispatch_agent
 * embeds the dispatchable subagent list).
 */
export function buildSkillManifestEntries(): SkillBuiltinManifestEntry[] {
  const description =
    "Compatibility alias for load_skill. Load a Skill available in this send and follow its " +
    "instructions. The name must come from the scoped skills catalog; global catalog guessing is rejected."
  return [
    {
      name: SKILL_TOOL_NAME,
      description,
      jsonSchema: SKILL_SCHEMA as unknown as Record<string, unknown>,
      pluginId: SKILL_BUILTIN_PLUGIN_ID,
    },
  ]
}

/**
 * Scoped, non-side-effecting loader tools used by desktop progressive disclosure.
 *
 * The tool definitions stay 100% static (no duplicated unbudgeted catalog prose
 * and no volatile `enum: ids` array) so the provider's leading `tools[]` prompt
 * cache prefix never invalidates when contextual skills change. Available skills
 * are listed once in the budgeted system/turn catalog, and `loadSkillForSession`
 * validates every requested id against the active session scope.
 */
export function buildProgressiveSkillManifestEntries(
  includeResourceLoader: boolean
): SkillBuiltinManifestEntry[] {
  const entries: SkillBuiltinManifestEntry[] = [
    {
      name: LOAD_SKILL_TOOL_NAME,
      description:
        "Load one Skill listed in the scoped skills catalog for this session. Pass its `skill_id` (and optional `input` when invoking a forked skill). Unscoped skill ids are rejected.",
      jsonSchema: {
        type: "object",
        properties: {
          skill_id: {
            type: "string",
            description: "Skill id from the scoped skills catalog.",
          },
          input: {
            type: "string",
            description: "Optional arguments or task context for the skill.",
          },
        },
        required: ["skill_id"],
      },
      pluginId: SKILL_BUILTIN_PLUGIN_ID,
    },
  ]
  if (includeResourceLoader) {
    entries.push({
      name: LOAD_SKILL_RESOURCE_TOOL_NAME,
      description: "Read a paged UTF-8 resource from a Skill listed in the scoped skills catalog.",
      jsonSchema: {
        type: "object",
        properties: {
          skill_id: {
            type: "string",
            description: "Skill id from the scoped skills catalog.",
          },
          path: { type: "string" },
          offset: { type: "number", minimum: 0 },
          limit: { type: "number", minimum: 1, maximum: 65536 },
        },
        required: ["skill_id", "path"],
      },
      pluginId: SKILL_BUILTIN_PLUGIN_ID,
    })
  }
  return entries
}

/** Is this tool name the promoted Skill built-in? */
export function isSkillBuiltinTool(name: string): boolean {
  return (
    name === SKILL_TOOL_NAME ||
    name === LOAD_SKILL_TOOL_NAME ||
    name === LOAD_SKILL_RESOURCE_TOOL_NAME
  )
}

/** A resolved skill, narrowed to the fields the tool returns. */
export interface ResolvedSkill {
  id: string
  name: string
  content: string
}

export interface ForkSkillInvocation {
  skill: Skill
  renderedContent: string
  input?: string
  sessionId: string
  /** The tool call's turn, which names the run the fork is a child of. */
  turnId?: string
  attemptId?: string
  forkDepth: number
  forkChain: string[]
}

export type ForkSkillRunner = (
  invocation: ForkSkillInvocation
) => Promise<{ ok: true; text: string; runId?: string } | { ok: false; error: string }>

export interface SkillToolRunDeps {
  listSkillResources?: RuntimeLoaderDeps["listResources"]
  recordSkillUsage?: RuntimeLoaderDeps["recordUsage"]
  materializeSkill?: RuntimeLoaderDeps["materializeSkill"]
  /** Runs a `context: fork` skill inside an isolated subagent and returns only its final output. */
  forkSkill?: ForkSkillRunner
}

type LoadedSkill = Extract<Awaited<ReturnType<typeof loadSkillForSession>>, { ok: true }>

/**
 * What the model gets for a loaded skill: the rendered text once. The stored
 * row repeats the body, and the text already lists the files.
 */
export function loadedSkillToolResult(loaded: LoadedSkill, input?: string) {
  return {
    ok: true as const,
    skillId: loaded.skill.id,
    skillName: loaded.skill.name,
    content: input?.trim()
      ? `${loaded.content}\n\nCaller-provided input:\n${input}`
      : loaded.content,
    ...(loaded.baseDir ? { baseDir: loaded.baseDir } : {}),
  }
}

async function resolveLoadedOrForkedSkill(
  loaderScope: string | SkillLoadScope,
  loaded: LoadedSkill,
  inputText: string | undefined,
  deps: SkillToolRunDeps
): Promise<unknown> {
  if (loaded.skill.context !== "fork") return loadedSkillToolResult(loaded, inputText)
  const { forkDepth, forkChain } = getSkillLoadForkState(loaderScope)
  if (forkChain.includes(loaded.skill.id)) {
    return {
      ok: false,
      code: "fork_cycle",
      error: `Forked skill "${loaded.skill.id}" cannot invoke itself recursively.`,
    }
  }
  if (forkDepth >= MAX_FORK_SKILL_DEPTH) {
    return {
      ok: false,
      code: "fork_depth_exceeded",
      error: `Forked skill nesting depth limit (${MAX_FORK_SKILL_DEPTH}) reached.`,
    }
  }
  if (!deps.forkSkill) {
    return {
      ok: false,
      code: "fork_unavailable",
      error: `Skill "${loaded.skill.name}" requires context: fork execution, which is unavailable in this environment.`,
    }
  }
  const sessionId = typeof loaderScope === "string" ? loaderScope : loaderScope.sessionId
  const forked = await deps.forkSkill({
    skill: loaded.skill,
    renderedContent: loaded.content,
    ...(inputText?.trim() ? { input: inputText.trim() } : {}),
    sessionId,
    ...(typeof loaderScope === "object" && loaderScope.turnId !== undefined
      ? { turnId: loaderScope.turnId }
      : {}),
    ...(typeof loaderScope === "object" && loaderScope.attemptId !== undefined
      ? { attemptId: loaderScope.attemptId }
      : {}),
    forkDepth: forkDepth + 1,
    forkChain: [...forkChain, loaded.skill.id],
  })
  if (!forked.ok) {
    return { ok: false, code: "fork_failed", error: forked.error }
  }
  await markSkillDelivered(sessionId, loaded.skill.id, { recordUsage: deps.recordSkillUsage })
  return {
    ok: true,
    forked: true,
    skillId: loaded.skill.id,
    skillName: loaded.skill.name,
    ...(forked.runId ? { runId: forked.runId } : {}),
    content: forked.text,
  }
}

/**
 * Execute the Skill tool host-side: resolve the requested skill (built-in
 * catalog first, then custom skills) and return its instructions as text the
 * model follows. For `context: fork` skills, runs inside an isolated subagent
 * and returns only the final output summary.
 */
export async function runSkillBuiltinTool(
  name: string,
  args: Record<string, unknown>,
  deps: SkillToolRunDeps,
  context?: SkillLoadScope
): Promise<unknown> {
  const loaderScope: string | SkillLoadScope =
    context?.turnId !== undefined || context?.attemptId !== undefined
      ? (context ?? { sessionId: "" })
      : (context?.sessionId ?? "")
  const runtimeDeps: RuntimeLoaderDeps = {
    listResources: deps.listSkillResources,
    recordUsage: deps.recordSkillUsage,
    materializeSkill: deps.materializeSkill,
  }
  if (name === LOAD_SKILL_TOOL_NAME) {
    const skillId = String(args.skill_id ?? "").trim()
    if (!skillId) return { ok: false, code: "invalid_args", error: "skill_id is required." }
    const loaded = await loadSkillForSession(loaderScope, skillId, runtimeDeps)
    if (!loaded.ok) return loaded
    const inputText = typeof args.input === "string" ? args.input : undefined
    return resolveLoadedOrForkedSkill(loaderScope, loaded, inputText, deps)
  }
  if (name === LOAD_SKILL_RESOURCE_TOOL_NAME) {
    const skillId = String(args.skill_id ?? "").trim()
    const path = String(args.path ?? "").trim()
    if (!skillId || !path) {
      return { ok: false, code: "invalid_args", error: "skill_id and path are required." }
    }
    return loadSkillResourceForSession(
      loaderScope,
      skillId,
      path,
      typeof args.offset === "number" ? args.offset : 0,
      typeof args.limit === "number" ? args.limit : undefined,
      runtimeDeps
    )
  }
  if (name !== SKILL_TOOL_NAME) return `Error: unknown skill tool: ${name}`
  const key = String(args?.name ?? "").trim()
  if (!key) return "Error: the Skill tool requires a `name` (skill id or name)."
  const loaded = await loadSkillForSession(loaderScope, key, runtimeDeps)
  if (!loaded.ok) return loaded
  const inputText = typeof args?.input === "string" ? args.input : undefined
  return resolveLoadedOrForkedSkill(loaderScope, loaded, inputText, deps)
}
