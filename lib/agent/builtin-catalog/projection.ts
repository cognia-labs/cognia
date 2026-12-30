/**
 * How the host's own subagents reach a turn.
 *
 * WHICH agents ship is not decided here. That list is
 * `lib/agent/builtin-catalog` (ADR-0161), shared with the CLI so `Explore` and
 * `Plan` stop being two different agents wearing one name. This module owns the
 * projections: which surface gets which entry, how a plugin subagent and a user
 * template are namespaced beside them, and which precedence wins on a collision.
 *
 * Each projected entry matches the `AgentDefinition` shape declared at
 * `sidecar/.../claude-agent-sdk/sdk.d.ts:38` and is passed to the SDK via
 * `SendOptions.agents`, keyed by the value the dispatcher uses to invoke it.
 */

export { workflowDesignerAgent } from "./workflow-agents/workflow-designer"
export { workflowDebuggerAgent } from "./workflow-agents/workflow-debugger"
export { workflowRefactorerAgent } from "./workflow-agents/workflow-refactorer"
export { workflowDocWriterAgent } from "./workflow-agents/workflow-doc-writer"
export type { AgentDefinition } from "./agent-definition"
import type { AgentDefinition } from "./agent-definition"

import {
  BUILTIN_AGENT_IDS,
  builtinAgentDefinition,
  builtinAgentsForSurface,
} from "@/lib/agent/builtin-catalog/catalog"
import { listSubagentEntries } from "@/lib/plugin/registries/subagent-registry"
import { resolvePluginSubagentPrompt } from "@/lib/prompts/plugin-subagent-prompts"
import type { PluginSubagentDef } from "@cognia/plugin-contract/types/plugin/plugin-subagent"
import { useSubagentRuntimeStore } from "@/stores/agent/subagent-runtime-store"
import type { SubAgentTemplate } from "@cognia/plugin-contract/types/agent/sub-agent"
import { assertSubagentContextPolicy } from "@cognia/plugin-contract/types/agent/sub-agent"

/**
 * Single map keyed by the dispatcher-agent name (lowercase-with-dashes)
 * so the build-options branch can spread it directly into
 * `SendOptions.agents` (typed `Record<string, AgentDefinition>`
 * by the shared wire contract).
 *
 * Used by the workflow-editor session injection in `resolveSendOptions`.
 */
export function workflowEditorSubagents(): Record<string, AgentDefinition> {
  return nativeAgentsForSurface("workflow-editor")
}

/** The catalog entries one session surface injects, as an SDK agents map. */
function nativeAgentsForSurface(
  surface: "workflow-editor" | "team"
): Record<string, AgentDefinition> {
  const out: Record<string, AgentDefinition> = {}
  for (const entry of builtinAgentsForSurface(surface)) {
    out[entry.id] = builtinAgentDefinition(entry)
  }
  return out
}

/**
 * Project a plugin subagent def into the Claude SDK `AgentDefinition`
 * shape. The runtime id is `<pluginId>:<id>` so plugin subagents cannot
 * collide with the bare built-in dispatcher names.
 */
function projectPluginSubagent(entry: {
  id: string
  entry: PluginSubagentDef
  pluginId?: string
}): { id: string; def: AgentDefinition } {
  const def: AgentDefinition = {
    description: entry.entry.description,
    // An account override from the Prompt Center, else the plugin's own text.
    prompt: resolvePluginSubagentPrompt(entry.pluginId, entry.entry),
  }
  if (entry.entry.tools) def.tools = entry.entry.tools
  if (entry.entry.disallowedTools) def.disallowedTools = entry.entry.disallowedTools
  if (entry.entry.model) def.model = entry.entry.model
  if (entry.entry.maxTurns !== undefined) def.maxTurns = entry.entry.maxTurns
  if (entry.entry.contextPolicy) def.contextPolicy = { ...entry.entry.contextPolicy }
  if (entry.entry.effort) def.effort = entry.entry.effort
  if (entry.entry.color) def.color = entry.entry.color
  if (entry.entry.externalPresetId) def.externalPresetId = entry.entry.externalPresetId
  if (entry.entry.mcpServerIds?.length) def.mcpServerIds = entry.entry.mcpServerIds
  if (entry.entry.hidden) def.hidden = true
  // Anonymous plugins (no pluginId tag) are still legal — emit the bare id
  // so the dispatcher can address them, but flag the empty namespace
  // segment so a malicious plugin cannot masquerade as another's id.
  const id = entry.pluginId ? `${entry.pluginId}:${entry.id}` : entry.id
  return { id, def }
}

function slugifySubagentName(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "subagent"
  )
}

/**
 * The dispatcher id a user template is addressed by.
 *
 * A template whose name slugifies onto a built-in's id CLAIMS that id and the
 * built-in steps aside, which is the precedence rule ADR-0161 froze: a built-in
 * is a default you can replace, and naming your own agent `Explore` should
 * replace `Explore` rather than sit next to it under a second name. Plugin ids
 * stay namespaced under `<pluginId>:` because namespace isolation there is a
 * security property, not a naming convention.
 *
 * Everything else keeps the `template:` prefix so it cannot collide by accident.
 */
function projectedTemplateId(name: string): string {
  const slug = slugifySubagentName(name)
  const shadowed = BUILTIN_AGENT_IDS.find((id) => slugifySubagentName(id) === slug)
  return shadowed ?? `template:${slug}`
}

/**
 * Project a user `SubAgentTemplate` (imported via the subagent-importers or
 * authored in Settings) into the Claude SDK `AgentDefinition` shape. The
 * dispatcher id is namespaced under `template:` so it cannot collide with the
 * bare built-in dispatcher names (workflow-*) or plugin ids (`<pluginId>:<id>`).
 */
function projectSubagentTemplate(tpl: SubAgentTemplate): {
  id: string
  def: AgentDefinition
} {
  assertSubagentContextPolicy(tpl.config)
  const def: AgentDefinition & Pick<PluginSubagentDef, "cogniaModel" | "modelRoles"> = {
    description: tpl.description,
    prompt: tpl.config.systemPrompt ?? tpl.taskTemplate ?? tpl.description,
  }
  if (tpl.config.tools) def.tools = tpl.config.tools
  if (tpl.config.model) def.model = tpl.config.model
  if (tpl.config.provider) def.provider = tpl.config.provider
  if (tpl.config.maxSteps !== undefined) def.maxTurns = tpl.config.maxSteps
  if (tpl.config.contextPolicy) def.contextPolicy = { ...tpl.config.contextPolicy }
  // External-CLI backing: route this subagent to an external agent when the
  // template names a preset, so the dispatching model runs it on Claude Code /
  // Codex / … instead of the built-in executor.
  if (tpl.config.externalPresetId) {
    def.externalPresetId = tpl.config.externalPresetId
    if (tpl.config.cogniaModel !== undefined) def.cogniaModel = tpl.config.cogniaModel
    if (tpl.config.modelRoles) def.modelRoles = tpl.config.modelRoles
  }
  if (tpl.config.mcpServerIds?.length) def.mcpServerIds = tpl.config.mcpServerIds
  return { id: projectedTemplateId(tpl.name), def }
}

/**
 * Surface every subagent visible to a given session context.
 *
 * - `"workflow-editor"`: 4 built-in workflow-* subagents only. Plugins
 *   contributing subagents that should appear here can still ride
 *   `"team"` resolution because workflow-editor surfaces are deliberately
 *   scope-clamped to host primitives.
 * - `"team"`: 4 built-in workflow-* subagents UNIONED with every plugin-
 *   registered subagent. Plugin ids are namespaced as `<pluginId>:<id>`
 *   to avoid clashing with built-in dispatcher names.
 * - `"direct"`: the user's OWN subagents — every plugin-registered subagent
 *   UNIONED with user-authored / imported templates (`isBuiltIn !== true`).
 *   The workflow-* built-ins (editor-specific) and the seeded built-in
 *   templates (Settings starting points) are deliberately NOT auto-injected
 *   into every direct-chat turn.
 */
/**
 * ADR-0090 (delegation-mode): a NATIVE (SDK Task) subagent runs
 * inside the parent's process and inherits its route/provider/credential —
 * only a frozen model role may differ. A def that pins a DIFFERENT provider
 * or an external backing therefore may NOT ride the native agents map: the
 * SDK would silently run it on the parent's runtime, ignoring the pinned
 * intent. Such defs stay reachable through the orchestrated `dispatch_agent`
 * rail, which honors them.
 */
function isNativeDelegationEligible(def: {
  provider?: string
  externalPresetId?: string
}): boolean {
  return !def.provider && !def.externalPresetId
}

export function resolveAllSubagents(opts: {
  context: "workflow-editor" | "team" | "direct"
}): Record<string, AgentDefinition> {
  if (opts.context === "direct") {
    const result: Record<string, AgentDefinition> = {}
    for (const entry of listSubagentEntries()) {
      if (entry.entry.disabled) continue
      if (!isNativeDelegationEligible(entry.entry)) continue
      const { id, def } = projectPluginSubagent(entry)
      result[id] = def
    }
    for (const tpl of Object.values(useSubagentRuntimeStore.getState().templates)) {
      if (tpl.isBuiltIn || tpl.disabled) continue
      if (!isNativeDelegationEligible(tpl.config ?? {})) continue
      const { id, def } = projectSubagentTemplate(tpl)
      result[id] = def
    }
    return result
  }
  if (opts.context === "workflow-editor") {
    return nativeAgentsForSurface("workflow-editor")
  }
  // Team context: the catalog's team surface, unioned with plugin entries.
  const result: Record<string, AgentDefinition> = nativeAgentsForSurface("team")
  for (const entry of listSubagentEntries()) {
    if (entry.entry.disabled) continue
    if (!isNativeDelegationEligible(entry.entry)) continue
    const { id, def } = projectPluginSubagent(entry)
    result[id] = def
  }
  return result
}

/**
 * Every subagent id a `requires.subagentIds[]` may name on `surface`: the
 * catalog's built-ins offered there, and each plugin-registered subagent both
 * bare and as `<pluginId>:<id>`.
 *
 * The one set the workflow template registry and the Squad capability audit
 * check against, so neither keeps its own copy of the built-in names. It asks
 * whether the id exists, not whether it is dispatchable natively: a disabled
 * or provider-pinned subagent still counts, because the settings and
 * `dispatch_agent` decide those, not a template's requirement check.
 */
export function knownSubagentIds(surface: "workflow-editor" | "team"): ReadonlySet<string> {
  const ids = new Set<string>(builtinAgentsForSurface(surface).map((entry) => entry.id))
  for (const entry of listSubagentEntries()) {
    ids.add(entry.id)
    if (entry.pluginId) ids.add(`${entry.pluginId}:${entry.id}`)
  }
  return ids
}

/** A subagent as the host dispatches it. */
export type DispatchableSubagentDef = PluginSubagentDef & {
  /** How long one run may take, retries and recovery included. Only a template sets it. */
  timeoutMs?: number
}

/**
 * Project the catalog's `dispatch` surface into dispatchable defs so
 * `dispatch_agent` can target them directly, not only via `SendOptions.agents`
 * in workflow-editor and team sessions. They keep their bare dispatcher ids (no
 * `<pluginId>:` or `template:` prefix) and stay leaves (`allowNesting`
 * omitted). The dispatcher self-selects by `description`, so a general chat will
 * not pick a workflow-specific agent unless the task fits.
 */
function builtInDispatchableSubagents(): Array<{ id: string; def: DispatchableSubagentDef }> {
  return builtinAgentsForSurface("dispatch").map((entry) => {
    const def = builtinAgentDefinition(entry)
    return {
      id: entry.id,
      def: {
        id: entry.id,
        name: entry.name,
        description: def.description,
        prompt: def.prompt,
        ...(def.tools ? { tools: def.tools } : {}),
        ...(def.maxTurns !== undefined ? { maxTurns: def.maxTurns } : {}),
        ...(def.color ? { color: def.color } : {}),
      },
    }
  })
}

/**
 * Resolve the subagents the `dispatch_agent` host tool can target, as FULL
 * {@link PluginSubagentDef} objects keyed by their projected dispatcher id:
 * the 4 host-bundled workflow-* built-ins, UNIONED with plugin-registered
 * subagents and the user's own templates.
 *
 * Distinct from {@link resolveAllSubagents} (which returns the bare SDK
 * `AgentDefinition` map for `SendOptions.agents`): the nested-dispatch path
 * dispatches via an inline def — `getSubagent` can't resolve projected ids
 * (`<pluginId>:<id>`, `template:<slug>`) — so it needs the full def, including
 * the `allowNesting` / `maxDepth` fields that gate whether the dispatched child
 * may itself nest.
 */
export function resolveDispatchableSubagents(): Array<{
  id: string
  def: DispatchableSubagentDef
}> {
  // `disabled` defs are excluded everywhere; `hidden` defs stay dispatchable
  // (UI pickers filter them out on their side — OpenCode semantics).
  // A user template that claimed a built-in's id replaces it rather than racing
  // it, so the built-in is dropped before the template is appended.
  const shadowedIds = new Set(
    Object.values(useSubagentRuntimeStore.getState().templates)
      .filter((tpl) => !tpl.isBuiltIn && !tpl.disabled)
      .map((tpl) => projectedTemplateId(tpl.name))
  )
  const out: Array<{ id: string; def: DispatchableSubagentDef }> =
    builtInDispatchableSubagents().filter((x) => !x.def.disabled && !shadowedIds.has(x.id))
  for (const entry of listSubagentEntries()) {
    if (entry.entry.disabled) continue
    const id = entry.pluginId ? `${entry.pluginId}:${entry.id}` : entry.id
    out.push({
      id,
      def: { ...entry.entry, id, prompt: resolvePluginSubagentPrompt(entry.pluginId, entry.entry) },
    })
  }
  for (const tpl of Object.values(useSubagentRuntimeStore.getState().templates)) {
    if (tpl.isBuiltIn || tpl.disabled) continue
    const id = projectedTemplateId(tpl.name)
    out.push({
      id,
      def: {
        id,
        name: tpl.name,
        description: tpl.description,
        prompt: tpl.config.systemPrompt ?? tpl.taskTemplate ?? tpl.description,
        ...(tpl.config.tools ? { tools: tpl.config.tools } : {}),
        ...(tpl.config.model ? { model: tpl.config.model } : {}),
        ...(tpl.config.provider ? { provider: tpl.config.provider } : {}),
        ...(tpl.config.externalPresetId && tpl.config.cogniaModel !== undefined
          ? { cogniaModel: tpl.config.cogniaModel }
          : {}),
        ...(tpl.config.externalPresetId && tpl.config.modelRoles
          ? { modelRoles: tpl.config.modelRoles }
          : {}),
        ...(tpl.config.maxSteps !== undefined ? { maxTurns: tpl.config.maxSteps } : {}),
        ...(tpl.config.timeout ? { timeoutMs: tpl.config.timeout } : {}),
        ...(tpl.config.contextPolicy ? { contextPolicy: { ...tpl.config.contextPolicy } } : {}),
        // External-CLI backing: a template naming a preset dispatches to
        // that external agent, with its declared MCP servers forwarded into the
        // ACP session. Without these two, `dispatch_agent` would silently route
        // the template to the built-in executor instead.
        ...(tpl.config.externalPresetId ? { externalPresetId: tpl.config.externalPresetId } : {}),
        // The exact-config pin only means something next to its preset; a
        // stray pin on a template without one is dropped, not dispatched.
        ...(tpl.config.externalPresetId && tpl.config.externalAgentConfigId
          ? { externalAgentConfigId: tpl.config.externalAgentConfigId }
          : {}),
        ...(tpl.config.mcpServerIds?.length ? { mcpServerIds: tpl.config.mcpServerIds } : {}),
        ...(tpl.config.allowNesting ? { allowNesting: true } : {}),
        ...(tpl.config.maxNestingDepth !== undefined
          ? { maxDepth: tpl.config.maxNestingDepth }
          : {}),
        ...(tpl.hidden ? { hidden: true } : {}),
      },
    })
  }
  return out
}

/** Resolve a single dispatchable subagent def by its projected id. */
export function getDispatchableSubagentDef(id: string): DispatchableSubagentDef | undefined {
  return resolveDispatchableSubagents().find((x) => x.id === id)?.def
}

/**
 * Enumerate ALL known subagent definitions (built-in + plugin + user templates),
 * including `hidden`, `disabled`, and provider/external-pinned ones, with the
 * exact display names `resolveDispatchableSubagents` uses. Used at send time so
 * an explicit `@handle` either routes (`hidden`) or fails closed with a typed
 * `TargetAgentUnavailableError` instead of silently running as normal chat.
 */
export function resolveKnownSubagentCandidates(): Array<{
  id: string
  def: {
    name: string
    description: string
    model?: string
    disabled?: boolean
    hidden?: boolean
    provider?: string
    externalPresetId?: string
  }
}> {
  const shadowedIds = new Set(
    Object.values(useSubagentRuntimeStore.getState().templates)
      .filter((tpl) => !tpl.isBuiltIn)
      .map((tpl) => projectedTemplateId(tpl.name))
  )
  const out: Array<{
    id: string
    def: {
      name: string
      description: string
      model?: string
      disabled?: boolean
      hidden?: boolean
      provider?: string
      externalPresetId?: string
    }
  }> = builtInDispatchableSubagents()
    .filter((x) => !shadowedIds.has(x.id))
    .map(({ id, def }) => ({
      id,
      def: {
        name: def.name,
        description: def.description,
        model: def.model,
        disabled: def.disabled,
        hidden: def.hidden,
        provider: def.provider,
        externalPresetId: def.externalPresetId,
      },
    }))

  for (const entry of listSubagentEntries()) {
    const id = entry.pluginId ? `${entry.pluginId}:${entry.id}` : entry.id
    out.push({
      id,
      def: {
        name: entry.entry.name,
        description: entry.entry.description,
        model: entry.entry.model,
        disabled: entry.entry.disabled,
        hidden: entry.entry.hidden,
        provider: entry.entry.provider,
        externalPresetId: entry.entry.externalPresetId,
      },
    })
  }

  for (const tpl of Object.values(useSubagentRuntimeStore.getState().templates)) {
    if (tpl.isBuiltIn) continue
    const id = projectedTemplateId(tpl.name)
    out.push({
      id,
      def: {
        name: tpl.name,
        description: tpl.description,
        model: tpl.config?.model,
        disabled: tpl.disabled,
        hidden: tpl.hidden,
        provider: tpl.config?.provider,
        externalPresetId: tpl.config?.externalPresetId,
      },
    })
  }
  return out
}

/** Classify why a known projected subagent id is unavailable for native `@agent` routing. */
export function inspectSubagentAvailability(
  targetId: string
): "eligible" | "disabled" | "runtime_incompatible" | "not_found" {
  const match = resolveKnownSubagentCandidates().find((c) => c.id === targetId)
  if (!match) return "not_found"
  if (match.def.disabled) return "disabled"
  if (match.def.provider || match.def.externalPresetId) return "runtime_incompatible"
  return "eligible"
}
