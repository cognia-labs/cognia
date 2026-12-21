import type { HookEvent, HookHandlerType } from "@/lib/ai/agent/execution/hooks/types"
import {
  externalHookEffects,
  runtimeHookEffects,
} from "@/lib/ai/agent/external/capability/capability-manifest"
import { HOOK_EVENTS } from "./event-catalog"

/**
 * The events the capability table (`protocol/agent-capabilities.json`,
 * `hookEntryPoints`) says fire on one of Cognia's runtimes, in catalog order.
 */
function firingEvents(runtime: string): HookEvent[] {
  const row = runtimeHookEffects(runtime)
  if (!row) return []
  return HOOK_EVENTS.filter((event) => (row.events[event]?.effects.length ?? 0) > 0)
}

function firingExternalEvents(protocol: string): HookEvent[] {
  const row = externalHookEffects(protocol)
  return HOOK_EVENTS.filter((event) => (row.events[event]?.effects.length ?? 0) > 0)
}

export const HOOK_CAPABILITY_CONTRACT_VERSION = 1 as const

export type HookProvider = "claude" | "codex" | "opencode" | "unknown"
export type HookExecutionOwner = "sdk" | "provider" | "host" | "none"

export interface HookRuntimeProbe {
  runtimeVersion?: string
  events?: readonly string[]
  handlerTypes?: readonly string[]
}

export interface HookRuntimeCapabilities {
  contractVersion: typeof HOOK_CAPABILITY_CONTRACT_VERSION
  provider: HookProvider
  runtimeVersion?: string
  events: readonly HookEvent[]
  handlerTypes: readonly HookHandlerType[]
  executionOwner: HookExecutionOwner
  probed: boolean
  degraded: boolean
  degradedReason?: "not-probed" | "unknown-runtime" | "probe-intersection"
}

/**
 * The Cognia events Codex runs natively from `~/.codex/hooks.json`: the
 * entries of `hooks/codex-hook-events.json` with a Cognia equivalent, in its
 * order. Codex also runs `PreModelRequest` and `PostModelRequest`, which
 * Cognia has no event for. The test pins this to the table.
 */
export const CODEX_HOOK_EVENTS: readonly HookEvent[] = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PermissionRequest",
  "Stop",
  "Interrupt",
  "SessionEnd",
  "SubagentStart",
  "SubagentStop",
  "PreCompact",
  "PostCompact",
]

const CLAUDE_HANDLER_TYPES: readonly HookHandlerType[] = [
  "command",
  "http",
  "mcp_tool",
  "prompt",
  "agent",
  // Runs an installed plugin's in-process hook handler. Sidecar-only: it needs
  // the renderer round-trip (`sidecar/dispatch/plugin-hook-exec.mjs`), which is
  // why the codex/opencode manifests below do not list it.
  "plugin",
]

const MANIFESTS: Record<HookProvider, Omit<HookRuntimeCapabilities, "runtimeVersion">> = {
  claude: {
    contractVersion: HOOK_CAPABILITY_CONTRACT_VERSION,
    provider: "claude",
    events: firingEvents("claude-agent-sdk"),
    handlerTypes: CLAUDE_HANDLER_TYPES,
    executionOwner: "sdk",
    probed: false,
    degraded: false,
    degradedReason: "not-probed",
  },
  codex: {
    contractVersion: HOOK_CAPABILITY_CONTRACT_VERSION,
    provider: "codex",
    events: CODEX_HOOK_EVENTS,
    handlerTypes: ["command", "mcp_tool"],
    executionOwner: "provider",
    probed: false,
    degraded: false,
    degradedReason: "not-probed",
  },
  opencode: {
    contractVersion: HOOK_CAPABILITY_CONTRACT_VERSION,
    provider: "opencode",
    events: firingExternalEvents("opencode-v2"),
    handlerTypes: ["command"],
    executionOwner: "host",
    probed: false,
    degraded: false,
    degradedReason: "not-probed",
  },
  unknown: {
    contractVersion: HOOK_CAPABILITY_CONTRACT_VERSION,
    provider: "unknown",
    events: [],
    handlerTypes: [],
    executionOwner: "none",
    probed: false,
    degraded: true,
    degradedReason: "unknown-runtime",
  },
}

export function knownHookRuntimeCapabilities(provider: HookProvider): HookRuntimeCapabilities {
  const manifest = MANIFESTS[provider]
  return {
    ...manifest,
    events: [...manifest.events],
    handlerTypes: [...manifest.handlerTypes],
  }
}

/**
 * A probe may only remove capabilities from the audited manifest. It can never
 * promote an unknown event or handler based on an untrusted runtime response.
 */
export function resolveHookRuntimeCapabilities(
  provider: HookProvider,
  probe?: HookRuntimeProbe | null
): HookRuntimeCapabilities {
  const baseline = knownHookRuntimeCapabilities(provider)
  if (!probe) return baseline

  const reportedEvents = new Set(probe.events ?? [])
  const reportedHandlers = new Set(probe.handlerTypes ?? [])
  const events = baseline.events.filter((event) => reportedEvents.has(event))
  const handlerTypes = baseline.handlerTypes.filter((type) => reportedHandlers.has(type))
  const degraded =
    events.length !== baseline.events.length || handlerTypes.length !== baseline.handlerTypes.length

  return {
    ...baseline,
    runtimeVersion: probe.runtimeVersion,
    events,
    handlerTypes,
    probed: true,
    degraded,
    degradedReason: degraded ? "probe-intersection" : undefined,
  }
}
