/**
 * The address where a conversation's agent reaches Cognia's tools on this Host.
 *
 * An agent learns the address with its session, so it stays the same from turn
 * to turn while each turn brings its own tools and authority. A tool host per
 * turn left the agent with an address that no longer answered, or made it
 * start again for every message.
 */
import type { AppSettings, SendOptions } from "@cognia/agent-config-types"
import type { ExternalAgentCapabilityProfileV1 } from "@cognia/agent-config-types/external-agent-capability"
import type { ExternalAgentConfig } from "@cognia/plugin-contract/types/agent/external-agent"
import { bindToolCallRun } from "@/lib/execution/acting-authority"
import { deduplicateExternalBridgeBuiltins } from "../../capability/bridge-dedup"
import { buildDeclaredCapabilityProfile } from "../../capability/capability-profile"
import {
  createRendererToolHost,
  type RendererToolHost,
  type RendererToolHostStartOptions,
} from "../../session/renderer-tool-host"

type StartedTools = Awaited<ReturnType<RendererToolHost["start"]>>

export interface ConversationTools {
  mcpServers: StartedTools["mcpServers"]
  sandboxToolHostLeaseId?: string
  /** The agent's session, if it has one, was not started with these tools. */
  changed: boolean
  /** End the turn's hold; the address stays for the next one. */
  release: () => Promise<void>
}

interface Kept {
  host: RendererToolHost
  /** What the last turn offered, as the agent's session was told. */
  offered?: string
  inUse: boolean
}

/** Addresses kept between turns. Each is an open port and a renewal per minute. */
export const MAX_KEPT_TOOL_HOSTS = 64

/** By conversation and agent, the longest unused first. */
const kept = new Map<string, Kept>()

async function drop(key: string): Promise<void> {
  const entry = kept.get(key)
  kept.delete(key)
  await entry?.host.close().catch(() => undefined)
}

export async function startConversationTools(
  chatSessionId: string,
  options: RendererToolHostStartOptions & { agentId: string },
  create: (chatSessionId: string) => RendererToolHost = createRendererToolHost
): Promise<ConversationTools> {
  const key = JSON.stringify([chatSessionId, options.agentId])
  const held = kept.get(key)
  if (held?.inUse) throw new Error("The conversation's last turn still uses Cognia's tools")
  const start = async (entry: Kept) => {
    kept.delete(key)
    kept.set(key, entry)
    entry.inUse = true
    try {
      return { entry, started: await entry.host.start(options) }
    } catch (error) {
      await drop(key)
      throw error
    }
  }
  const { entry, started } = await start(
    held ?? { host: create(chatSessionId), inUse: true }
  ).catch((error) => {
    if (!held || options.signal?.aborted) throw error
    // An address ends when nothing renewed it, as on a computer that slept.
    return start({ host: create(chatSessionId), inUse: true })
  })
  const mcpServers = [...started.mcpServers, ...(started.proxiedMcpServers ?? [])]
  const offered = JSON.stringify([started.catalogFingerprint, mcpServers])
  const changed = entry.offered !== offered
  entry.offered = offered
  return {
    mcpServers,
    ...(started.sandboxToolHostLeaseId
      ? { sandboxToolHostLeaseId: started.sandboxToolHostLeaseId }
      : {}),
    changed,
    release: async () => {
      await entry.host.pause().catch(() => drop(key))
      entry.inUse = false
      for (const [oldest, { inUse }] of kept) {
        if (kept.size <= MAX_KEPT_TOOL_HOSTS) break
        if (!inUse) await drop(oldest)
      }
    },
  }
}

/** What the agent can do, when Cognia's tools can be offered to it. */
export function toolTakingProfile(
  protocol: ExternalAgentConfig["protocol"]
): ExternalAgentCapabilityProfileV1 | null {
  const profile = buildDeclaredCapabilityProfile({ protocol })
  const level = profile.effective.mcp.level
  return level === "native" || level === "equivalent" ? profile : null
}

export interface TurnToolsInput extends Pick<
  RendererToolHostStartOptions,
  "signal" | "onPermissionRequest" | "askUser"
> {
  chatSessionId: string
  executionRunId: string
  agentId: string
  profile: ExternalAgentCapabilityProfileV1
  /** The turn as `resolveSendOptions` answered it. */
  resolved: SendOptions
  settings: AppSettings | null | undefined
}

/** Offer the tools of a turn no chat page drives to its agent. */
export function startTurnTools(input: TurnToolsInput): Promise<ConversationTools> {
  const { chatSessionId, executionRunId, agentId, profile, resolved, settings, ...answers } = input
  // A call of these tools belongs to this turn's run: the guards that ask what
  // the run may do and which private content it holds refuse a call of no run.
  bindToolCallRun(
    chatSessionId,
    executionRunId,
    executionRunId,
    resolved.execution?.identity?.attemptId
  )
  return startConversationTools(chatSessionId, {
    agentId,
    deferSandbox: true,
    sendOptions: {
      ...resolved,
      turnId: executionRunId,
      builtinTools: deduplicateExternalBridgeBuiltins(
        resolved.builtinTools,
        profile,
        settings?.externalAgentBridgeFullBuiltins === true
      ),
    },
    ...answers,
  })
}

/** Test seam. */
export async function __dropConversationToolsForTests(): Promise<void> {
  await Promise.all([...kept.keys()].map(drop))
}
