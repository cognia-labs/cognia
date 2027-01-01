/**
 * The `load_skill` tool — the second half of name-only skill loading
 * (progressive disclosure). In `skillLoadMode: "name"` the system prompt carries
 * only a name + description CATALOG of the enabled skills (see
 * `renderSkillsCatalog`); this tool lets the model pull a skill's FULL
 * instructions on demand instead of paying every body's token weight up front.
 *
 * It rides the SAME plugin-tool round-trip as `dispatch_agent` (no sidecar/Rust
 * changes): a manifest entry surfaces it to the sidecar's `cognia-plugin-tools`
 * MCP server, the model's call comes back as a `plugin_tool_exec` event, and
 * {@link handleCliLoadSkill} resolves it through the same scoped, resource-aware
 * runtime loader as desktop. Works on BOTH dispatch channels (Anthropic +
 * ai-sdk), exactly like the dispatch tool.
 */
import type { Skill } from "@cognia/agent-config-types"
import type { PluginToolManifestEntry } from "@/lib/plugin/bridge/sidecar-tools-bridge"
import type {
  PluginToolExecRequest,
  PluginToolExecResponse,
} from "@/lib/plugin/bridge/agent-tool-types"
import { getSkill } from "@/lib/db/skills"
import { getCatalogSkill } from "@/lib/skills/built-in-catalog"
import { builtInDescriptorSkill } from "@/lib/skills/delivery"
import {
  createSkillLoadContext,
  getSkillLoadForkState,
  loadSkillForSession,
  loadSkillResourceForSession,
  markSkillDelivered,
  releaseSkillLoadContext,
  type CreateSkillLoadContextInput,
  type SkillLoadScope,
} from "@/lib/skills/runtime-loader"
import {
  loadedSkillToolResult,
  MAX_FORK_SKILL_DEPTH,
  type ForkSkillRunner,
} from "@/lib/skills/agent-tools"
import { resolvePluginSkills } from "@/lib/skills/character-skills"
import { countDeliveredSkills } from "@/lib/skills/usage"

export const LOAD_SKILL_TOOL_NAME = "load_skill"
export const LOAD_SKILL_RESOURCE_TOOL_NAME = "load_skill_resource"

/** Synthetic plugin id namespacing the tool in the manifest / audit trail. */
export const LOAD_SKILL_PLUGIN_ID = "cognia-load-skill"

/** A skill the model may load (drives the `skill_id` enum + the description list). */
export interface LoadableSkill {
  id: string
  name: string
  description?: string
}

/** Build the static JSON schema for `load_skill` (scope enforcement happens in `loadSkillForSession`). */
export function buildLoadSkillSchema(_available: LoadableSkill[] = []): object {
  return {
    type: "object",
    properties: {
      skill_id: {
        type: "string",
        description: "Id of the skill whose full instructions to load (see the skills catalog).",
      },
      input: {
        type: "string",
        description: "Optional arguments or task context for the skill.",
      },
    },
    required: ["skill_id"],
  }
}

/** Compact, cache-stable description referencing the budgeted skills catalog. */
function buildDescription(_available: LoadableSkill[]): string {
  return (
    "Load the full instructions for one of the available skills by its id. Call this when a " +
    "skill listed in your system prompt's skills catalog is relevant to the task, then follow " +
    "the instructions it returns. Pass `{skill_id}` (and optional `input` for forked skills); " +
    "unscoped skill ids are rejected."
  )
}

/** The manifest entry that surfaces `load_skill` to the sidecar tool server. */
export function buildLoadSkillManifestEntry(available: LoadableSkill[]): PluginToolManifestEntry {
  return {
    name: LOAD_SKILL_TOOL_NAME,
    description: buildDescription(available),
    jsonSchema: buildLoadSkillSchema(available),
    pluginId: LOAD_SKILL_PLUGIN_ID,
  }
}

/** Build the complete read-only progressive loader surface for the CLI. */
export function buildLoadSkillManifestEntries(
  available: LoadableSkill[],
  _additionalResourceSkillIds: Iterable<string> = []
): PluginToolManifestEntry[] {
  return [
    buildLoadSkillManifestEntry(available),
    {
      name: LOAD_SKILL_RESOURCE_TOOL_NAME,
      description: "Read a paged UTF-8 resource from a Skill available in this send.",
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
      pluginId: LOAD_SKILL_PLUGIN_ID,
    },
  ]
}

/** Parse the model's args into a skill id (accepts a few common aliases). */
export function parseLoadSkillArgs(args: Record<string, unknown>): string | null {
  const raw =
    (args as { skill_id?: unknown }).skill_id ??
    (args as { skillId?: unknown }).skillId ??
    (args as { id?: unknown }).id ??
    (args as { name?: unknown }).name
  return typeof raw === "string" && raw.trim() ? raw.trim() : null
}

/** Render a loaded skill into the tool-result text the model reads. */
export function renderLoadedSkill(skill: Skill): string {
  const body = skill.content.trim() || "_(this skill has an empty body)_"
  return `# ${skill.name}\n\n${body}`
}

export interface LoadSkillDeps {
  get?: CreateSkillLoadContextInput["getSkill"]
  listResources?: CreateSkillLoadContextInput["listResources"]
  recordUsage?: CreateSkillLoadContextInput["recordUsage"]
  materializeSkill?: CreateSkillLoadContextInput["materializeSkill"]
  forkSkill?: ForkSkillRunner
}

// The runtime loader checks session scope before this lookup. Older CLI
// snapshots replace the seeded table and can omit a newly offered skill.
// Saved instructions and disabled states always take precedence.
async function getCliSkill(id: string): Promise<Skill | undefined> {
  const [plugin] = resolvePluginSkills([id], () => true).usable
  if (plugin) {
    const { readContent, ...row } = plugin
    const content = await readContent()
    return content === undefined ? undefined : { ...row, content }
  }
  const stored = await getSkill(id)
  if (stored) return stored
  const entry = getCatalogSkill(id)
  if (entry?.delivery !== "catalog" || !entry.defaultEnabled) return undefined
  return builtInDescriptorSkill({
    bundleId: entry.id,
    canonicalId: entry.canonicalId,
    storageId: id,
    delivery: entry.delivery,
    entry,
  })
}

/** Register the exact enabled skill set for one resolved CLI session. */
export function registerCliSkillLoadContext(
  sessionId: string,
  input: LoadSkillDeps & {
    allowedSkillIds: Iterable<string>
    deliveredSkillIds?: Iterable<string>
    allowDisabledSkillIds?: Iterable<string>
    allowScriptMaterialization?: boolean
    forkDepth?: number
    forkChain?: readonly string[]
    turnId?: string
    attemptId?: string
  }
): void {
  createSkillLoadContext({
    sessionId,
    turnId: input.turnId,
    attemptId: input.attemptId,
    allowedSkillIds: input.allowedSkillIds,
    deliveredSkillIds: input.deliveredSkillIds,
    allowDisabledSkillIds: input.allowDisabledSkillIds,
    allowScriptMaterialization: input.allowScriptMaterialization ?? true,
    forkDepth: input.forkDepth,
    forkChain: input.forkChain,
    getSkill: input.get ?? getCliSkill,
    listResources: input.listResources,
    recordUsage: input.recordUsage,
    materializeSkill: input.materializeSkill,
  })
  // The session's prompt is resolved once and sent with every turn.
  if (input.turnId && input.deliveredSkillIds) {
    void countDeliveredSkills(
      { sessionId, turnId: input.turnId },
      input.deliveredSkillIds,
      input.recordUsage
    ).catch(() => undefined)
  }
}

export function releaseCliSkillLoadContext(sessionId: string): void {
  releaseSkillLoadContext(sessionId)
}

function requestScope(req: PluginToolExecRequest): SkillLoadScope {
  return {
    sessionId: req.sessionId,
    turnId: req.turnId,
    attemptId: req.attemptId,
  }
}

/**
 * Resolve a `load_skill` `plugin_tool_exec` request within the registered send
 * scope. Never throws — every failure mode collapses onto a readable
 * `result`/`error` value so the model's tool call always settles.
 */
export async function handleCliLoadSkill(
  req: PluginToolExecRequest,
  deps: LoadSkillDeps = {}
): Promise<PluginToolExecResponse> {
  const base = {
    type: "plugin_tool_response" as const,
    sessionId: req.sessionId,
    toolUseId: req.toolUseId,
  }
  const id = parseLoadSkillArgs(req.args)
  if (!id) {
    return {
      ...base,
      result: "load_skill: provide `{skill_id}` — the id of a skill from the catalog.",
    }
  }
  try {
    const scope = requestScope(req)
    const loaded = await loadSkillForSession(scope, id)
    if (!loaded.ok) return { ...base, result: loaded }
    if (loaded.skill.context !== "fork") {
      const input = typeof req.args.input === "string" ? req.args.input : undefined
      return { ...base, result: loadedSkillToolResult(loaded, input) }
    }
    const { forkDepth, forkChain } = getSkillLoadForkState(scope)
    if (forkChain.includes(loaded.skill.id)) {
      return {
        ...base,
        result: {
          ok: false,
          code: "fork_cycle",
          error: `Forked skill "${loaded.skill.id}" cannot invoke itself recursively.`,
        },
      }
    }
    if (forkDepth >= MAX_FORK_SKILL_DEPTH) {
      return {
        ...base,
        result: {
          ok: false,
          code: "fork_depth_exceeded",
          error: `Forked skill nesting depth limit (${MAX_FORK_SKILL_DEPTH}) reached.`,
        },
      }
    }
    if (!deps.forkSkill) {
      return {
        ...base,
        result: {
          ok: false,
          code: "fork_unavailable",
          error: `Skill "${loaded.skill.name}" requires context: fork execution, which is unavailable in this CLI runner.`,
        },
      }
    }
    const inputText = typeof req.args.input === "string" ? req.args.input.trim() : undefined
    const forked = await deps.forkSkill({
      skill: loaded.skill,
      renderedContent: loaded.content,
      ...(inputText ? { input: inputText } : {}),
      sessionId: req.sessionId,
      forkDepth: forkDepth + 1,
      forkChain: [...forkChain, loaded.skill.id],
    })
    if (!forked.ok) {
      return { ...base, result: { ok: false, code: "fork_failed", error: forked.error } }
    }
    await markSkillDelivered(req.sessionId, loaded.skill.id)
    return {
      ...base,
      result: {
        ok: true,
        forked: true,
        skillId: loaded.skill.id,
        skillName: loaded.skill.name,
        ...(forked.runId ? { runId: forked.runId } : {}),
        content: forked.text,
      },
    }
  } catch (err) {
    return {
      ...base,
      error: `load_skill failed: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}

/** Resolve a scoped, paged Skill resource over the same CLI host-tool path. */
export async function handleCliLoadSkillResource(
  req: PluginToolExecRequest
): Promise<PluginToolExecResponse> {
  const base = {
    type: "plugin_tool_response" as const,
    sessionId: req.sessionId,
    toolUseId: req.toolUseId,
  }
  const skillId = parseLoadSkillArgs(req.args)
  const path = typeof req.args.path === "string" ? req.args.path.trim() : ""
  if (!skillId || !path) {
    return {
      ...base,
      result: "load_skill_resource: provide `{skill_id, path}` from a loaded Skill manifest.",
    }
  }
  try {
    return {
      ...base,
      result: await loadSkillResourceForSession(
        requestScope(req),
        skillId,
        path,
        typeof req.args.offset === "number" ? req.args.offset : 0,
        typeof req.args.limit === "number" ? req.args.limit : undefined
      ),
    }
  } catch (err) {
    return {
      ...base,
      error: `load_skill_resource failed: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}
