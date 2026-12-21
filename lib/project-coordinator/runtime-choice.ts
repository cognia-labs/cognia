/**
 * Execution runtime (builtin engine vs external CLI harness) helpers for
 * project coordinator sessions and worker threads (ADR-0204 / ADR-0268).
 *
 * Centralizes runtime key formatting, coordinator tool runtime resolution, and
 * role session seeding so external harnesses never inherit conflicting builtin
 * provider overrides and builtin model choices are never silently hijacked by
 * whatever external agent the user last spoke to.
 */

import type {
  AgentRuntimeRef,
  BuiltinEngine,
} from "@cognia/plugin-contract/types/agent-config/runtime-ref"
import type { ProjectCoordinatorModelChoice } from "@cognia/plugin-contract/types/plugin/_compat"
import type { ExternalRuntimeOption } from "./host-adapter"

/** Selectable runtime option shown in coordinator settings and project status digest. */
export interface AvailableThreadRuntime {
  key: string
  ref: AgentRuntimeRef
  label: string
  kind: "builtin" | "external"
}

export const BUILTIN_RUNTIME_OPTIONS: readonly AvailableThreadRuntime[] = Object.freeze([
  {
    key: "builtin:claude-agent-sdk",
    ref: { kind: "builtin", engine: "claude-agent-sdk" },
    label: "Cognia (Claude Agent SDK)",
    kind: "builtin",
  },
  {
    key: "builtin:ai-sdk",
    ref: { kind: "builtin", engine: "ai-sdk" },
    label: "Cognia (AI SDK)",
    kind: "builtin",
  },
])

/** Build the full selectable runtime list from enabled local external harnesses. */
export function listAvailableThreadRuntimes(
  externals: readonly ExternalRuntimeOption[]
): AvailableThreadRuntime[] {
  const seen = new Set<string>()
  const externalOptions: AvailableThreadRuntime[] = []
  for (const agent of externals) {
    const id = agent.agentId.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    externalOptions.push({
      key: `external:${id}`,
      ref: { kind: "external", agentId: id },
      label: agent.name.trim() || id,
      kind: "external",
    })
  }
  externalOptions.sort((a, b) => a.label.localeCompare(b.label) || a.key.localeCompare(b.key))
  return [...BUILTIN_RUNTIME_OPTIONS, ...externalOptions]
}

/** Stable string key for a runtime ref (`"default"` when absent). */
export function runtimeChoiceKey(ref: AgentRuntimeRef | undefined): string {
  if (!ref) return "default"
  switch (ref.kind) {
    case "builtin":
      return `builtin:${ref.engine}`
    case "external":
      return `external:${ref.agentId}`
    case "host":
      return `host:${ref.configId}`
  }
}

/** Parse a select value key back into an `AgentRuntimeRef` (`undefined` for `"default"`). */
export function parseRuntimeChoiceKey(key: string): AgentRuntimeRef | undefined {
  const trimmed = key.trim()
  if (!trimmed || trimmed === "default") return undefined
  if (trimmed === "builtin:claude-agent-sdk") {
    return { kind: "builtin", engine: "claude-agent-sdk" }
  }
  if (trimmed === "builtin:ai-sdk") {
    return { kind: "builtin", engine: "ai-sdk" }
  }
  if (trimmed.startsWith("external:")) {
    const agentId = trimmed.slice("external:".length).trim()
    return agentId ? { kind: "external", agentId } : undefined
  }
  return undefined
}

/** Compact display label for a session's `runtimeRef` in coordinator digests and tool output. */
export function formatRuntimeRefLabel(
  ref: AgentRuntimeRef | undefined,
  externals: readonly ExternalRuntimeOption[] = []
): string | undefined {
  if (!ref) return undefined
  if (ref.kind === "builtin") return ref.engine
  if (ref.kind === "external") {
    const match = externals.find((entry) => entry.agentId === ref.agentId)
    return match?.name?.trim() || ref.agentId
  }
  return ref.name?.trim() || `host:${ref.configId}`
}

export type ResolvedRuntimeSpec =
  { ok: true; ref: AgentRuntimeRef; label: string } | { ok: false; error: string }

/**
 * Resolve a coordinator tool's `runtime` argument (`"builtin"`,
 * `"builtin:ai-sdk"`, `"external:codex"`, `"codex"`, or an enabled external
 * harness name) into a validated `AgentRuntimeRef`. Never silently substitutes
 * an unknown or disabled harness.
 */
export function resolveThreadRuntimeSpec(
  rawSpec: string,
  externals: readonly ExternalRuntimeOption[],
  defaultBuiltinEngine: BuiltinEngine = "claude-agent-sdk"
): ResolvedRuntimeSpec {
  const spec = rawSpec.trim()
  if (!spec) {
    return { ok: false, error: "runtime must be a non-empty string when provided" }
  }
  const lower = spec.toLowerCase()
  if (lower === "builtin") {
    const option =
      BUILTIN_RUNTIME_OPTIONS.find(
        (entry) => entry.ref.kind === "builtin" && entry.ref.engine === defaultBuiltinEngine
      ) ?? BUILTIN_RUNTIME_OPTIONS[0]
    return { ok: true, ref: option.ref, label: option.label }
  }
  if (lower === "builtin:claude-agent-sdk" || lower === "claude-agent-sdk") {
    return {
      ok: true,
      ref: { kind: "builtin", engine: "claude-agent-sdk" },
      label: "Cognia (Claude Agent SDK)",
    }
  }
  if (lower === "builtin:ai-sdk" || lower === "ai-sdk") {
    return {
      ok: true,
      ref: { kind: "builtin", engine: "ai-sdk" },
      label: "Cognia (AI SDK)",
    }
  }

  const normalizedExternalId = lower.startsWith("external:")
    ? spec.slice("external:".length).trim()
    : spec
  const exactId = externals.find(
    (agent) =>
      agent.agentId === normalizedExternalId ||
      agent.agentId.toLowerCase() === normalizedExternalId.toLowerCase()
  )
  if (exactId) {
    return {
      ok: true,
      ref: { kind: "external", agentId: exactId.agentId },
      label: exactId.name.trim() || exactId.agentId,
    }
  }

  const byName = externals.filter((agent) => agent.name.trim().toLowerCase() === lower)
  if (byName.length === 1) {
    return {
      ok: true,
      ref: { kind: "external", agentId: byName[0].agentId },
      label: byName[0].name.trim() || byName[0].agentId,
    }
  }
  if (byName.length > 1) {
    const ids = byName.map((agent) => `external:${agent.agentId}`).join(", ")
    return {
      ok: false,
      error: `Runtime "${spec}" matches multiple enabled external agents (${ids}); pass the exact agent id.`,
    }
  }

  const available = listAvailableThreadRuntimes(externals)
    .map((entry) => entry.key)
    .join(", ")
  return {
    ok: false,
    error: `Unknown or disabled runtime "${spec}". Available runtimes: ${available}`,
  }
}

export type RuntimeRefValidationResult =
  { ok: true; ref: AgentRuntimeRef } | { ok: false; error: string }

/**
 * Validate a persisted or caller-supplied `AgentRuntimeRef` before creating a
 * coordinator or thread session. Rejects disabled/removed external agents and
 * remote host configurations (which require fresh host-admission stamps).
 */
export function validateCoordinatorRuntimeRef(
  ref: AgentRuntimeRef,
  externals: readonly ExternalRuntimeOption[]
): RuntimeRefValidationResult {
  if (ref.kind === "builtin") {
    if (ref.engine === "claude-agent-sdk" || ref.engine === "ai-sdk") {
      return { ok: true, ref }
    }
    return { ok: false, error: `Unsupported builtin engine "${String(ref.engine)}"` }
  }
  if (ref.kind === "external") {
    const id = ref.agentId.trim()
    const match = externals.find((agent) => agent.agentId === id)
    if (!match) {
      const available = listAvailableThreadRuntimes(externals)
        .map((entry) => entry.key)
        .join(", ")
      return {
        ok: false,
        error: `External runtime "${id}" is not available or disabled. Available runtimes: ${available}`,
      }
    }
    return { ok: true, ref: { kind: "external", agentId: match.agentId } }
  }
  return {
    ok: false,
    error:
      "Remote host runtime configurations cannot be pinned directly on project coordinator threads; choose a builtin engine or locally enabled external agent.",
  }
}

/** Normalized session creation seed derived from role defaults plus an optional per-thread runtime override. */
export interface RoleSessionSeed {
  runtimeRef?: AgentRuntimeRef
  model?: string
  providerOverride?: string
  effort?: ProjectCoordinatorModelChoice["effort"]
}

function sameRuntimeRef(a: AgentRuntimeRef | undefined, b: AgentRuntimeRef | undefined): boolean {
  return runtimeChoiceKey(a) === runtimeChoiceKey(b)
}

/**
 * Compute consistent `startNewSession` + row patch fields for a coordinator or
 * thread role. Prevents hybrid sessions where an external CLI harness receives
 * a stale builtin `providerOverride` or a configured builtin model gets
 * silently hijacked by an unrelated external default.
 */
export function resolveRoleSessionSeed(
  choice: ProjectCoordinatorModelChoice | undefined,
  overrideRuntimeRef: AgentRuntimeRef | undefined,
  defaultBuiltinEngine: BuiltinEngine = "claude-agent-sdk"
): RoleSessionSeed {
  const effectiveRef = overrideRuntimeRef ?? choice?.runtimeRef
  if (effectiveRef) {
    if (effectiveRef.kind === "external") {
      // External CLI harnesses own their provider/model configuration unless a
      // model was explicitly paired with that exact runtime. Never attach a
      // builtin `providerOverride` to an external lane.
      const keepModel =
        Boolean(choice?.modelId) &&
        choice?.runtimeRef?.kind === "external" &&
        sameRuntimeRef(choice.runtimeRef, effectiveRef)
      return {
        runtimeRef: effectiveRef,
        ...(keepModel && choice?.modelId ? { model: choice.modelId } : {}),
        ...(choice?.effort ? { effort: choice.effort } : {}),
      }
    }
    if (effectiveRef.kind === "builtin") {
      const choiceWasExternal = choice?.runtimeRef?.kind === "external"
      return {
        runtimeRef: effectiveRef,
        ...(!choiceWasExternal && choice?.modelId ? { model: choice.modelId } : {}),
        ...(!choiceWasExternal && choice?.modelId && choice?.providerId
          ? { providerOverride: choice.providerId }
          : {}),
        ...(choice?.effort ? { effort: choice.effort } : {}),
      }
    }
    return {
      runtimeRef: effectiveRef,
      ...(choice?.effort ? { effort: choice.effort } : {}),
    }
  }

  // No explicit runtimeRef: if a builtin provider+model was configured, pin a
  // builtin lane so `newThreadRuntimeChoice` cannot silently route it onto an
  // external harness the user happened to use in another chat.
  if (choice?.modelId && choice?.providerId) {
    return {
      runtimeRef: { kind: "builtin", engine: defaultBuiltinEngine },
      model: choice.modelId,
      providerOverride: choice.providerId,
      ...(choice.effort ? { effort: choice.effort } : {}),
    }
  }

  return {
    ...(choice?.modelId ? { model: choice.modelId } : {}),
    ...(choice?.effort ? { effort: choice.effort } : {}),
  }
}
