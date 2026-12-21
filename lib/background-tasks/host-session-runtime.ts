/**
 * Resolve which runtime actually owns a conversation on this Host Brain
 * (ADR-0249 §6, ADR-0268 §9).
 *
 * `ChatSession.runtimeRef` for non-builtin lanes (`external` / `host`) is kept
 * device-local across sync (`deviceLane` in `lib/sync/handlers/sessions.ts`).
 * When a paired phone or browser runs a conversation against a Host-mounted
 * external configuration (`kind: "host"`), the Host's own `sessions` row still
 * holds `kind: "builtin"` — while `remote-run-service.ts` persists the real
 * external owner in `session.remoteExternalOwners`.
 *
 * Reading `remoteExternalOwners` here prevents the split-brain defect where
 * Host Brain silently wakes a paired external conversation on the wrong
 * (`builtin`) sidecar engine, and lets `host-delivery-lane.ts` wake both
 * locally-configured `external` sessions and Host-hosted `host` sessions on
 * their actual external harness.
 */

import type { ChatSession } from "@cognia/agent-config-types"
import type { UIMessage } from "ai"
import type { AgentRuntimeRef } from "@/lib/ai/agent/runtime-catalog/types"
import { externalLink, externalLinks } from "@/lib/chat/engine-session"

export type HostSessionRuntimeResolution =
  | { kind: "builtin" }
  | { kind: "external"; agentId: string; externalSessionId?: string }
  | {
      kind: "host"
      configId: string
      revision: string
      lifecycleGeneration: number
      externalSessionId?: string
    }
  | { kind: "unreachable"; reason: string }

export interface HostConfigSummary {
  id: string
  revision: string
  lifecycleGeneration: number
  enabled?: boolean
}

export interface HostSessionRuntimeDeps {
  sessionRuntimeRef: (session: ChatSession) => AgentRuntimeRef
  hasLocalExternalAgent: (agentId: string) => Promise<boolean> | boolean
  getHostConfig: (configId: string) => Promise<HostConfigSummary | undefined>
  latestBuiltinAssistantTimestamp: (sessionId: string) => Promise<number | undefined>
}

interface RemoteOwnerEntry {
  configId: string
  externalSessionId: string
  revision: string
  updatedAt: number
}

export type HostExternalSession = ChatSession & {
  remoteExternalOwners?: Record<string, { deviceId?: string; revision: string; updatedAt: number }>
}

function parseRemoteExternalOwners(
  owners: HostExternalSession["remoteExternalOwners"]
): RemoteOwnerEntry | undefined {
  if (!owners || typeof owners !== "object") return undefined
  let latest: RemoteOwnerEntry | undefined
  for (const [key, value] of Object.entries(owners)) {
    const sep = key.indexOf(":")
    if (sep <= 0 || sep === key.length - 1) continue
    const updatedAt = typeof value?.updatedAt === "number" ? value.updatedAt : 0
    if (!latest || updatedAt > latest.updatedAt) {
      latest = {
        configId: key.slice(0, sep),
        externalSessionId: key.slice(sep + 1),
        revision: typeof value?.revision === "string" ? value.revision : "",
        updatedAt,
      }
    }
  }
  return latest
}

function linkedExternalSessionId(session: ChatSession, agentId: string): string | undefined {
  const active = externalLink(session.engineSession)
  if (active && active.agentId === agentId && active.nativeId) return active.nativeId
  return externalLinks(session.engineSession).find((link) => link.agentId === agentId)?.nativeId
}

function builtinAssistantTimestampOf(messages: readonly UIMessage[]): number | undefined {
  let latest: number | undefined
  for (const message of messages) {
    if (message.role !== "assistant") continue
    const meta = message.metadata as
      | {
          run?: { providerId?: string; completedAt?: number; startedAt?: number }
          createdAt?: number
        }
      | undefined
    if (meta?.run?.providerId === "external") continue
    const ts = meta?.run?.completedAt ?? meta?.run?.startedAt ?? meta?.createdAt
    if (typeof ts === "number" && (latest === undefined || ts > latest)) {
      latest = ts
    }
  }
  return latest
}

async function defaultDeps(): Promise<HostSessionRuntimeDeps> {
  const [
    { sessionRuntimeRef },
    { getExternalAgentManager },
    { getExternalAgentConfig },
    { listMessages },
    { useExternalAgentStore },
  ] = await Promise.all([
    import("@/lib/agent/session-runtime-choice"),
    import("@/lib/ai/agent/external/manager"),
    import("@/lib/db/external-agent-configs"),
    import("@/lib/db/messages"),
    import("@/stores/agent/external-agent-store"),
  ])
  return {
    sessionRuntimeRef,
    hasLocalExternalAgent: (agentId) =>
      Boolean(
        getExternalAgentManager().getAgent(agentId) ||
        useExternalAgentStore.getState().agents[agentId]
      ),
    getHostConfig: async (configId) => {
      const record = await getExternalAgentConfig(configId).catch(() => undefined)
      if (!record || record.tombstonedAt !== undefined || record.lifecycleStatus !== "ready") {
        return undefined
      }
      return {
        id: record.configId,
        revision: record.revision,
        lifecycleGeneration: record.lifecycleGeneration,
        enabled: record.enabled !== false,
      }
    },
    latestBuiltinAssistantTimestamp: async (sessionId) =>
      builtinAssistantTimestampOf(await listMessages(sessionId).catch(() => [])),
  }
}

/**
 * Determine which runtime on this Host owns automated background wakes for
 * `session`. Never falls back to `builtin` when an external/host configuration
 * owns the session but is currently missing or disabled (fail-closed).
 */
export async function resolveHostSessionRuntime(
  session: HostExternalSession,
  overrides: Partial<HostSessionRuntimeDeps> = {}
): Promise<HostSessionRuntimeResolution> {
  const hasAll =
    overrides.sessionRuntimeRef !== undefined &&
    overrides.hasLocalExternalAgent !== undefined &&
    overrides.getHostConfig !== undefined &&
    overrides.latestBuiltinAssistantTimestamp !== undefined
  const deps: HostSessionRuntimeDeps = hasAll
    ? (overrides as HostSessionRuntimeDeps)
    : { ...(await defaultDeps()), ...overrides }

  const ref = deps.sessionRuntimeRef(session)
  if (ref.kind === "external") {
    const available = await deps.hasLocalExternalAgent(ref.agentId)
    if (!available) return { kind: "unreachable", reason: "external_agent_unavailable" }
    const externalSessionId = linkedExternalSessionId(session, ref.agentId)
    return {
      kind: "external",
      agentId: ref.agentId,
      ...(externalSessionId ? { externalSessionId } : {}),
    }
  }

  if (ref.kind === "host") {
    const config = await deps.getHostConfig(ref.configId)
    if (!config || config.enabled === false) {
      return { kind: "unreachable", reason: "host_external_config_unavailable" }
    }
    const externalSessionId = linkedExternalSessionId(session, ref.configId)
    return {
      kind: "host",
      configId: ref.configId,
      revision: config.revision,
      lifecycleGeneration: config.lifecycleGeneration,
      ...(externalSessionId ? { externalSessionId } : {}),
    }
  }

  // `ref.kind === "builtin"`: check whether a paired client actually ran this
  // session on a Host-owned external configuration (`deviceLane` keeps `host`
  // runtimeRef on the client, while the Host records `remoteExternalOwners`).
  const remoteOwner = parseRemoteExternalOwners(session.remoteExternalOwners)
  if (remoteOwner) {
    const latestBuiltinAt = await deps.latestBuiltinAssistantTimestamp(session.id)
    if (latestBuiltinAt === undefined || remoteOwner.updatedAt >= latestBuiltinAt) {
      const config = await deps.getHostConfig(remoteOwner.configId)
      if (!config || config.enabled === false) {
        return { kind: "unreachable", reason: "host_external_config_unavailable" }
      }
      return {
        kind: "host",
        configId: remoteOwner.configId,
        revision: config.revision,
        lifecycleGeneration: config.lifecycleGeneration,
        externalSessionId: remoteOwner.externalSessionId,
      }
    }
  }

  return { kind: "builtin" }
}
